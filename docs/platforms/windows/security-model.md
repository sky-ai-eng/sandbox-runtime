# Windows security model

The sandboxed command runs **as the `srt-sandbox` account**, not as the calling user. The bundled `srt-win.exe` helper does a two-hop launch: the broker calls `CreateProcessWithLogonW` to start a runner as `srt-sandbox`, and the runner spawns the target under a restricted token inside a job object. The child inherits the sandbox account's isolated profile (`%USERPROFILE%`, `%TEMP%`, `HKCU`) and a fresh environment overlaid with only the broker's `PATH` and the generated proxy variables.

Running under a distinct user SID structurally closes the surrogate-spawn class of escape (Task Scheduler, `PROC_THREAD_ATTRIBUTE_PARENT_PROCESS` onto a broker-owned process, BITS, out-of-process COM with `RunAs="Interactive User"`): any process the child manages to spawn out-of-band still carries the `srt-sandbox` SID, so the connections it makes itself remain subject to the WFP egress fence and it has no rights on the calling user's files. Traffic a system service carries for such a process is a separate matter (see [Known limitations](limitations.md)).

**Network isolation** is a set of two WFP filters, optionally three, at each of `FWPM_LAYER_ALE_AUTH_CONNECT_V4/V6`, installed machine-wide:

- a PERMIT for loopback destinations inside the configured proxy port range (default `60080–60089`);
- optionally, a second PERMIT for loopback destinations on every port but one — absent unless installed with `--allow-loopback` (see [Local servers on Windows](configuration.md#local-servers));
- a BLOCK for any connect whose token is the `srt-sandbox` account — including an AppContainer process started under that account;

The BLOCK is keyed on the sandbox account alone, so no other process on the machine is restricted. The filtering engine attributes a connect to the token that was in effect when its socket was created; a sandboxed thread that puts another token on itself before creating a socket is therefore not recognised as `srt-sandbox`. Traffic that a system service carries on the process's behalf is not matched by these filters either (see [Known limitations](limitations.md)).

A connection the sandboxed process makes itself reaches the internet only via the JS HTTP/SOCKS5 proxies listening in that range; a process that strips its proxy environment and connects directly is blocked at the kernel. `initialize()` proves this each session by running connects as the sandbox account — with its own token and under copies of its token with the integrity level lowered, each of the latter on a socket created before the token is assumed and on one created after — and refuses to start if any of them gets out. The connects are made under the token a sandboxed command gets; where that token does not let a lowered copy be assumed, the attempt is reported as not made (the `lowered-integrity-unprobed` residual), not as a failure. The same probe connects while impersonating the anonymous token and under a deny-only copy of its token; those are not fenced, and are reported, not refused (see [Known limitations](limitations.md)). With loopback open, the connects that must be blocked go to the one loopback port that stays blocked (see [Local servers on Windows](configuration.md#local-servers)), and one more connect, to a loopback listener the library binds for the probe, must succeed.

The fence blocks the identities it can name and lets everything else through, which leaves two gaps for tokens a sandboxed process can put on a thread, beside the traffic that system services carry (see [Known limitations](limitations.md)).

**Filesystem isolation** is enforced by NTFS discretionary ACLs. The `srt-sandbox` account has no inherent rights on the calling user's files, so at `initialize()` the sandbox writes **additive, inheriting explicit ACEs** — for the sandbox account, and for `allowWrite` roots for the sandbox group and an identifier of the root's own ([below](#the-child-token-and-kept-write-grants)) — and never rewrites or replaces a path's existing security descriptor:

- `filesystem.allowWrite` → an inheriting `MODIFY` ALLOW ACE (`READ|WRITE|EXECUTE|DELETE`, with `FILE_DELETE_CHILD` withheld). The sandboxed process can create, modify, and delete files inside the working tree; withholding `FILE_DELETE_CHILD` from the grant is defense-in-depth for the deny stamps below, not a guard on the tree root.
- `filesystem.allowRead` → an inheriting `READ|EXECUTE` ALLOW ACE
- `filesystem.denyRead` / `filesystem.denyWrite` → an inheriting DENY ACE on the target, plus an inheriting `FILE_DELETE_CHILD` DENY on its parent — together with the withheld `FILE_DELETE_CHILD` on the working-tree grant, this stops the sandboxed process from renaming or deleting a denied path via its parent directory
- `credentials.files` → the DENY of `denyRead`, for `mode: "deny"` and `mode: "mask"` alike: an ACL cannot redirect a read, so a masked file is unreadable inside the sandbox, as on macOS

The lists rank as on the other platforms. The ACEs set on an object come before the ones it inherits, so an `allowRead` beneath a `denyRead` directory is readable. An `allowWrite` at or beneath a `denyWrite` path grants `READ|EXECUTE` only, and an `allowRead` or `allowWrite` at or beneath a `credentials.files` entry grants nothing. "Beneath" is decided on the paths as they resolve on disk: links, junctions, 8.3 names and letter case make no difference (a UNC path is compared as spelled, whatever its case). A deny that one command brings in its `customConfig` ranks the same way against the session's grants.

`reset()` removes the ACEs this session added, except the write grants on `allowWrite` roots and the denies beneath them, which are kept for the next session ([below](#the-child-token-and-kept-write-grants)). What is removed is refcounted across this user's concurrent hosts via the per-user session DB; a crash-recovery pass on the next `initialize()` cleans up after an unclean exit. Directory targets are supported (the ACEs inherit to the whole subtree). Glob patterns are expanded to concrete paths at `initialize()` time — a matching path that appears later is not covered. A pattern is walked from the literal directory it starts with, a drive root or the root of a share included (`C:\Users*\.ssh\*`, `\\server\share\*.pem`); a `**` right below such a root lists the whole volume. In an entry without `*` or `?`, `[` and `]` are characters of the name. In a pattern they are read as a character class, as on the other platforms, and the pattern is also expanded beneath a folder that has them in its name.

## The child token and kept write grants

The sandbox account is a member of `BUILTIN\Users`, so an ordinary token for it can write wherever `Users` / `Authenticated Users` hold write access, whatever `filesystem.allowWrite` says: directories created under `C:\`, trees on data drives, `PATH` directories outside `Program Files`. The sandboxed process therefore runs under a **write-restricted token**. Its restricting SIDs are the sandbox account, `Everyone`, `RESTRICTED`, and one identifier per `allowWrite` root of the session, so those group-held write rights do not apply: only the session's `allowWrite` roots, the sandbox account's own profile, and locations writable by `Everyone` are writable. Reads are unaffected by the token.

**What does not work inside the sandbox: Schannel.** Windows does not hand TLS credentials to a restricted token, so a client that uses the operating system's TLS stack cannot complete an HTTPS handshake:

- `System32\curl.exe`
- PowerShell `Invoke-WebRequest` / `Invoke-RestMethod`
- .NET `HttpClient`, and with it `dotnet restore` / NuGet
- `winget`
- any other tool built on WinHTTP, WinINet or Schannel, including git with `http.sslBackend=schannel` and cargo, whose bundled libcurl uses Schannel on Windows

There is no workaround for these inside the sandbox: run such a tool outside it.

**What keeps working:** clients that bring their own TLS stack — Node, Python, Java, Go programs, msys2 / Git for Windows `curl` built with OpenSSL, and Git for Windows itself, which the sandbox steers to its OpenSSL backend (`http.sslBackend=openssl` in the injected git config). They take their trust roots from the environment variables described under [TLS termination](configuration.md#tls-termination). git on its OpenSSL backend reads a PEM bundle, not the Windows certificate store: a host that does not terminate TLS itself and whose network path needs a root that exists only in the store (a TLS-inspecting corporate proxy, say) must supply it by setting `GIT_SSL_CAINFO` to a PEM bundle that contains it.

**Write grants on `allowWrite` roots are kept between sessions.** Granting a directory means writing an access entry that Windows copies to every file below it, which takes time proportional to the tree — and as long again to take back. So a root is granted the first time it is used; afterwards `initialize()` reads one access list per root, and `reset()` leaves the grant in place.

- A session can write only the roots in its own `allowWrite`. Each kept root is tied to an identifier of its own, which only a session given that root carries in its token, so a session in one project cannot write another project's kept root.
- **Reads are not separated this way: any sandboxed session can read a kept root**, whether or not the root is in its lists, until the grant is removed. That includes sandboxed sessions started by other users of the same computer: the sandbox account and group are one per machine. They can read a kept root; they cannot write it.
- `denyRead` / `denyWrite` entries beneath a kept root are kept with it, and are added to but not removed by later sessions.
- Sandboxed programs cannot change the permissions of files they create under a kept root.
- The kept grants are removed by `windows-uninstall`, and by `srt-win acl forget <root>` or `srt-win acl forget --all`. `srt-win user status` lists them. For a kept root that can no longer be located (one on a removed drive, say), `srt-win acl forget --all --force` drops its record and reports it.

The library always passes `--write-restricted-token` to `srt-win exec`: there is no setting that runs a sandboxed command under the sandbox account's ordinary token. `srt-win` itself still accepts a call without the flag, and refuses it while a kept grant exists or its absence cannot be established.

`initialize()` verifies the egress fence under the write-restricted token and fails if the probe is not blocked; a passed check is remembered for the rest of the process, until the sandbox account changes (a re-install) or a session asks for the other loopback mode (`network.allowLocalBinding`). If the token cannot be created, or a command fails under it, the failure is reported: nothing retries under another token.
