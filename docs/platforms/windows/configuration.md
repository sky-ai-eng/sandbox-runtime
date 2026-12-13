# Windows configuration

The cross-platform `filesystem` and `network` blocks apply as described in [Configuration](../../users/configuration.md). Windows-only settings live under `windows`:

| Setting                  | Meaning                                                                                                                                                                                                                                                                |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `windows.backend`        | `'mxc'` or `'srt-win'`. Default `'srt-win'`. `initialize()` throws a `WindowsSandboxError` with code `backend_unsupported` when `'mxc'` cannot run the configuration on this host. Nothing falls back to the other backend.                                            |
| `windows.proxyPortRange` | `[low, high]` inclusive port range the JS proxies bind inside. **Must match** `windows-install --proxy-port-range` (default `[60080, 60089]`), because the WFP loopback PERMIT only covers that range.                                                                 |
| `windows.sublayerGuid`   | WFP sublayer GUID the filters were installed under. Omit to use the compile-time default. Set it only when enterprise tooling installed the filters under a custom sublayer.                                                                                           |
| `windows.srtWin.path`    | Path to the `srt-win` binary. Omit to use the packaged `vendor/srt-win/<arch>/srt-win.exe`. Set it when embedding `srt-win`'s CLI in a multicall binary. Spawns then pass `--srt-win` as `argv[1]` so the embedder's dispatcher can route to `srt_win::run_from_args`. |

## TLS termination

`network.tlsTerminate` does not need the MITM CA in the sandbox user's certificate store. Only Schannel clients read that store, and they do not run inside the sandbox ([Security model](security-model.md#the-child-token-and-kept-write-grants)). `windowsTrustCa()` and `srt-win user trust-ca` are available, but `initialize()` does not check for them.

Clients with their own TLS stack (msys2 `curl`, git on OpenSSL, Node, Python) trust the CA through the same bundle as on macOS and Linux, passed in `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `CURL_CA_BUNDLE`, `GIT_SSL_CAINFO`, `CARGO_HTTP_CAINFO`, and others. The bundle path is added to the session's `allowRead` grant.

The MXC backend does not support `network.tlsTerminate`: `initialize()` refuses that combination.

## Local servers

By default a sandboxed command cannot connect to anything on `localhost` except the sandbox's own proxies. `network.allowLocalBinding` opens loopback, and it is a property of the install:

```powershell
npx @sky-ai-eng/sandbox-runtime windows-install --allow-loopback
```

```json
{ "network": { "allowLocalBinding": true } }
```

### Effect

Sandboxed commands can reach any service on the machine's loopback (`127.0.0.0/8` and `::1`, every TCP and UDP port), including a local proxy that carries traffic off the machine, which the domain allowlist does not cover. Non-loopback addresses, the LAN address included, stay blocked. Loopback port `1` also stays blocked so the sandbox can check its own fence.

### Changing the mode

Run `windows-install` again, elevated, with `--force`. Omit `--allow-loopback` to close loopback. `srt-win status` reports `wfp.allow_loopback`, with a `loopback_notice` when it is open. The fence probe and dependency check warn with `WINDOWS_ALLOW_LOOPBACK_EFFECT`.

### Sessions that ask for the other mode

The mode belongs to the machine, so every session of every application on it must ask for the installed mode. Otherwise `initialize()` rejects with a `WindowsSandboxError` with code `wfp_loopback_mismatch`, `srt-win exec` exits 19 with the same code, and the dependency check reports an error. `updateConfig()` and per-command changes are refused the same way. Two applications that need different values cannot share a machine.

### Source of the setting

An embedding application should take `network.allowLocalBinding`, and decide whether to install with `--allow-loopback`, only from a source the machine's user or administrator controls, never from a project's own files. The library cannot tell where its configuration came from.

### `no_proxy`

With loopback closed, no `no_proxy` is set, so `localhost` requests go to the proxy and the domain allowlist decides them. With loopback open, `no_proxy=localhost,127.0.0.1,::1` is set (lower case only), and proxy-aware clients reach local servers directly, bypassing the filtering proxy.

## Proxy environment variables

Variables such as `HTTP_PROXY` point tools at the proxies, but the WFP filter is the boundary: a process that ignores or unsets them is still fenced. Each is set under one name only, because two spellings break every process start made through .NET:

- Lower case: `http_proxy`, `https_proxy`, `ftp_proxy`, `all_proxy`, `no_proxy`, `grpc_proxy`.
- Upper case: `RSYNC_PROXY`.

Any other `*_PROXY` variable keeps the spelling it arrives with. Native Windows programs ignore case and find either spelling. A case-sensitive reader of the upper-case name finds nothing: `$HTTPS_PROXY` is empty in Git Bash, and `{...process.env}.HTTPS_PROXY` is `undefined` in Node.

## Node.js

srt sets `NODE_USE_ENV_PROXY=1` so that Node's `fetch`, `http`, and `https` use the proxy variables (Node 22.21+ and 24.5+ read it; older releases connect directly and are refused). `fetch` opens a CONNECT tunnel even for an `http://` URL, so the proxy filters only the host and port. A library that does its own proxying through Node's default agent has its requests proxied twice and fails. To opt out, clear the variable in the command, for example in `cmd`: `set "NODE_USE_ENV_PROXY=" & set "node_use_env_proxy=" & node app.js`. Or pass your own value in the sandboxed command's environment, which replaces the generated one. macOS and Linux do not set it.
