# Windows configuration

The cross-platform `filesystem` and `network` blocks apply as described in [Configuration](../../users/configuration.md). Windows-only settings live under `windows`:

- `windows.backend` — `'mxc'` or `'srt-win'`. Defaults to `'srt-win'`. `initialize()` throws a `WindowsSandboxError` with code `backend_unsupported` when `'mxc'` cannot run the configuration on this host. Nothing falls back from one backend to the other, so the caller decides what to try next.
- `windows.proxyPortRange` — `[low, high]` inclusive port range the JS proxies bind inside. **Must match** the range passed to `windows-install --proxy-port-range` (default `[60080, 60089]`) — the WFP loopback PERMIT only covers that range.
- `windows.sublayerGuid` — WFP sublayer GUID under which the filters were installed. Omit to use the compile-time default; set only when enterprise tooling installed the filters under a custom sublayer.
- `windows.srtWin.path` — path to the `srt-win` binary. Omit to resolve the packaged `vendor/srt-win/<arch>/srt-win.exe`. Set when embedding `srt-win`'s CLI into a multicall binary; spawns then pass `--srt-win` as `argv[1]` so the embedder's dispatcher can route to `srt_win::run_from_args`.

## TLS termination

`network.tlsTerminate` does not need the MITM CA in the sandbox user's certificate store. Only Schannel clients read that store, and they do not run inside the sandbox ([Security model](security-model.md#the-child-token-and-kept-write-grants)); `windowsTrustCa()` / `srt-win user trust-ca` are available, and `initialize()` does not check for them.

Clients with their own TLS stack (msys2 `curl`, git on its OpenSSL backend, Node, Python) are covered by the env-var trust layer: the same trust bundle used on macOS/Linux is passed into the sandbox via `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `CURL_CA_BUNDLE`, `GIT_SSL_CAINFO`, `CARGO_HTTP_CAINFO`, etc., and the bundle path is added to the session's `allowRead` grant so the sandbox account can open it.

The MXC backend does not support `network.tlsTerminate`: `initialize()` refuses that combination.

## Local servers

By default a sandboxed command cannot connect to anything on `localhost` except the sandbox's own proxies: not a development server, not a database, not a server another sandboxed command started. `network.allowLocalBinding` — the same setting that opens local ports on macOS — opens loopback on Windows. It is off by default, and it is a property of the install:

```powershell
npx @sky-ai-eng/sandbox-runtime windows-install --allow-loopback
```

```json
{ "network": { "allowLocalBinding": true } }
```

**What it opens.** Any service listening on the machine's loopback (`127.0.0.0/8` and `::1`, every TCP and UDP port) becomes reachable by sandboxed commands, whoever started it and whenever — including a local proxy or forwarder that carries traffic off the machine, which the domain allowlist does not cover. This is the same as on macOS with the setting on; Linux gives the sandbox its own loopback instead. Connections to any non-loopback address, the machine's own LAN address included, stay blocked. One loopback port, `1`, stays blocked as well, so that the sandbox can check its own fence.

**Set at install time, machine-wide.** The filters need an administrator, so the mode changes only by running `windows-install` again, elevated — with `--force`, as for any other change to an existing install (omit `--allow-loopback` to close loopback again). `srt-win status` reports it as `wfp.allow_loopback`, with a `loopback_notice` when it is open, and the fence probe and the dependency check say so in their warnings (`WINDOWS_ALLOW_LOOPBACK_EFFECT`).

**One mode per machine, not per session.** The key is written per session, but the mode it names belongs to the machine: every session on the machine, of every application that uses this install, must ask for the installed mode. A session that asks for the other one — in either direction — does not start: `initialize()` rejects with a `WindowsSandboxError` whose code is `wfp_loopback_mismatch`, `srt-win exec` exits 19 with the same code on its error line and launches nothing, and the dependency check reports it as an error when it is given the configuration, each naming the one install command to run. The mode cannot change for one command or through `updateConfig()`: those are refused the same way, and `reset()` then `initialize()` re-checks. Two applications that need different values therefore cannot share a machine; an embedder that offers the setting should say so where it offers it, and treat this error as "the machine is installed the other way", not as a broken install.

**Where the setting may come from.** Because it decides what sandboxed code can reach, an application embedding this library should take `network.allowLocalBinding` — and decide whether to install with `--allow-loopback` — only from a source the machine's user or administrator controls, never from a project's own files. The library cannot tell where its configuration came from; that is the embedder's duty.

**`no_proxy`.** With loopback closed the sandbox sets no `no_proxy`, so HTTP clients send `localhost` requests to the proxy like any other, where the domain allowlist decides them. With loopback open, the sandbox sets `no_proxy=localhost,127.0.0.1,::1` (in lower case only, like the other proxy variables) so that proxy-aware clients connect to local servers directly: those requests bypass the filtering proxy.

## Proxy environment variables

Environment variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, …) point tools at the proxies, but the WFP filter is the boundary — a process that ignores or unsets them is still fenced. Each proxy variable is in the sandboxed command's environment under one name only (two spellings of one name break every process start made through .NET): `http_proxy`, `https_proxy`, `ftp_proxy`, `all_proxy`, `no_proxy` and `grpc_proxy` in lower case and `RSYNC_PROXY` in upper case, the spellings the case-sensitive Cygwin/MSYS2 tools read. Native Windows programs look names up ignoring case and find them under either spelling. A case-sensitive reader of the upper-case name does not: in Git Bash `$HTTPS_PROXY` expands to nothing (`$https_proxy` has the value), and code that reads the upper-case key from a copy of the environment (`{...process.env}.HTTPS_PROXY` in Node) gets `undefined`. Any other `*_PROXY` variable keeps the one spelling it arrives with.

## Node.js

Node's built-in `fetch`, `http` and `https` clients read `HTTP_PROXY`/`HTTPS_PROXY` only when asked to, so on Windows srt sets `NODE_USE_ENV_PROXY=1` alongside them (read by Node 22.21+ and 24.5+; on older releases those clients still connect directly and are refused). The two do not use the proxy the same way: `http.get` to an `http://` URL sends the request to the proxy, while `fetch` opens a CONNECT tunnel even for an `http://` URL, so for `fetch` the proxy sees and filters the host and port and nothing of the request inside the tunnel. With the variable set, Node's default agent proxies every request, so a library that already does its own proxying through that agent (it is handed the proxy's address and sends its requests there) has those requests proxied a second time and fails. To opt out, clear the variable in the command (in `cmd`, `set "NODE_USE_ENV_PROXY=" & set "node_use_env_proxy=" & node app.js`: a `*_PROXY` name is in the environment in both cases, and `set` removes one entry at a time), or give it a value of your own in the environment variables you pass for the sandboxed command: a caller's value replaces the generated one. On macOS and Linux srt does not set it.
