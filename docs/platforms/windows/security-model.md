# Windows security model

The sandboxed command runs as the `srt-sandbox` account, not as the calling user. The `srt-win.exe` helper starts a runner as that account with `CreateProcessWithLogonW`, and the runner starts the target under a restricted token inside a job object. The target gets the account's own profile and a fresh environment with only the broker's `PATH` and the generated proxy variables.

A process the command starts out-of-band (Task Scheduler, BITS, out-of-process COM) still carries the `srt-sandbox` SID. Its own connections stay fenced and it has no rights on your files. Traffic a system service carries for it is not fenced ([limitations](limitations.md)).

## Network isolation

Two WFP filters, and optionally a third, are installed machine-wide at `FWPM_LAYER_ALE_AUTH_CONNECT_V4` and `FWPM_LAYER_ALE_AUTH_CONNECT_V6`:

- A PERMIT for loopback destinations in the proxy port range (default `60080–60089`).
- Optionally, a PERMIT for loopback destinations on every port but one. It exists only if the install used `--allow-loopback` (see [Local servers on Windows](configuration.md#local-servers)).
- A BLOCK for any connect made under the `srt-sandbox` account, including an AppContainer process started under it.

The BLOCK is keyed on the sandbox account alone, so no other process on the machine is restricted. A sandboxed process reaches the internet only through the HTTP and SOCKS5 proxies in the permitted range. One that strips its proxy environment and connects directly is blocked by the kernel.

### Startup check

Each session, `initialize()` makes connects as the sandbox account, with its own token and with lowered-integrity copies of it, and refuses to start if any gets out. A lowered copy that the token cannot assume is reported as the `lowered-integrity-unprobed` residual, not as a failure. The anonymous-token and deny-only probes also connect without being fenced. They are reported, not refused (see [Known limitations](limitations.md)).

## Filesystem isolation

NTFS ACLs control file access. The account has no inherent rights on your files. At `initialize()` the sandbox adds inheriting explicit ACEs and never rewrites a path's existing security descriptor. For `allowWrite` roots the ACEs name the sandbox group and an identifier of the root's own (see [below](#the-child-token-and-kept-write-grants)).

| Setting                                       | ACE added                                                                                                                                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `filesystem.allowWrite`                       | `MODIFY` ALLOW (`READ\|WRITE\|EXECUTE\|DELETE`, `FILE_DELETE_CHILD` withheld).                                                                                                                          |
| `filesystem.allowRead`                        | `READ\|EXECUTE` ALLOW.                                                                                                                                                                                  |
| `filesystem.denyRead`, `filesystem.denyWrite` | DENY on the target, plus a `FILE_DELETE_CHILD` DENY on its parent. With `FILE_DELETE_CHILD` withheld from the `allowWrite` grant, this stops a denied path being renamed or deleted through its parent. |
| `credentials.files`, `tlsTerminate.caKeyPath` | The `denyRead` DENY, for `mode: "deny"` and `mode: "mask"` alike. An ACL cannot redirect a read, so a masked file is unreadable, as on macOS.                                                           |

Precedence matches the other platforms. An `allowRead` beneath a `denyRead` directory is readable. An `allowWrite` at or beneath a `denyWrite` path grants `READ|EXECUTE` only, and an `allowRead` or `allowWrite` at or beneath a `credentials.files` entry grants nothing. Paths are compared as they resolve on disk, so links, junctions, 8.3 names, and case make no difference (a UNC path is compared as spelled). A deny in a command's `customConfig` ranks the same way.

`reset()` removes the session's ACEs, except write grants on `allowWrite` roots and the denies beneath them ([below](#the-child-token-and-kept-write-grants)). The next `initialize()` cleans up after an unclean exit.

### Glob patterns

Globs are expanded to concrete paths at `initialize()`, so a matching path that appears later is not covered. A pattern is walked from the literal directory it starts with, and a `**` directly below a drive or share root lists the whole volume. In an entry without `*` or `?`, `[` and `]` are literal characters. In a pattern they form a character class.

## The child token and kept write grants

The sandbox account belongs to `BUILTIN\Users`, so an ordinary token for it can write wherever `Users` or `Authenticated Users` hold write access, such as directories under `C:\`. The sandboxed process therefore runs under a write-restricted token and can write only the session's `allowWrite` roots, the account's own profile, and locations writable by `Everyone`. Reads are unaffected.

The library always passes `--write-restricted-token` to `srt-win exec`, and no setting uses the ordinary token. `srt-win` itself refuses a call without the flag while a kept grant exists. `initialize()` verifies the fence under this token and fails if the probe is not blocked. If the token cannot be created or a command fails under it, the failure is reported and nothing retries under another token.

### Tools that do not work

Windows does not hand TLS credentials to a restricted token, so clients on the operating system's TLS stack cannot complete an HTTPS handshake:

- `System32\curl.exe`
- PowerShell `Invoke-WebRequest` and `Invoke-RestMethod`
- .NET `HttpClient`, and with it `dotnet restore` and NuGet
- `winget`
- Any other tool built on WinHTTP, WinINet, or Schannel, including git with `http.sslBackend=schannel` and cargo, whose bundled libcurl uses Schannel on Windows

There is no workaround. Run such a tool outside the sandbox.

### Tools that work

Clients with their own TLS stack work:

- Node, Python, Java, and Go programs
- msys2 and Git for Windows `curl` built with OpenSSL
- Git for Windows, for which the sandbox sets `http.sslBackend=openssl`

They take trust roots from the variables described under [TLS termination](configuration.md#tls-termination). git on OpenSSL reads a PEM bundle, not the Windows certificate store. If your network path needs a root that exists only in the store (a TLS-inspecting corporate proxy, say) and the host does not terminate TLS itself, set `GIT_SSL_CAINFO` to a PEM bundle containing it.

### Kept write grants

Granting a directory takes time proportional to its tree, and as long again to remove. So an `allowWrite` root is granted the first time it is used and kept between sessions.

- A session can write only the roots in its own `allowWrite`.
- Any sandboxed session can read a kept root until the grant is removed, including sessions of other users of the computer. They cannot write it.
- `denyRead` and `denyWrite` entries beneath a kept root are kept with it. Later sessions add to them and do not remove them.
- Sandboxed programs cannot change permissions on files they create under a kept root.

Commands:

- `srt-win user status` lists kept grants.
- `srt-win acl forget <root>` removes one.
- `srt-win acl forget --all` removes all of the running user's grants.
- `srt-win acl forget --all --force` also drops the record of a root that can no longer be located (one on a removed drive, say) and reports it.
- `windows-uninstall` removes them too.
