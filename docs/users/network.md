# Network rules

A sandboxed command has no network access unless the configuration allows it. An empty `allowedDomains` list means no network access.

Allowed traffic uses two proxies that `srt` runs on the host: an HTTP proxy for HTTP and HTTPS, and a SOCKS5 proxy for other TCP connections. They apply the rules on this page. [How the sandbox works](../security/how-it-works.md) covers how each platform blocks other routes.

## Allow and deny lists

| Option                        | Type                    | Default | Meaning                                                                                                                       |
| ----------------------------- | ----------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `network.allowedDomains`      | string array            | `[]`    | Domains the command may reach. Wildcards such as `*.example.com` are allowed.                                                 |
| `network.deniedDomains`       | string array            | none    | Domains the command may not reach. Checked first, so it wins over `allowedDomains`. A bare `*` (or `*:22`) denies everything. |
| `network.deniedDomainReasons` | map of string to string | none    | A reason for each `deniedDomains` entry, matched by exact string.                                                             |
| `network.allowLocalBinding`   | boolean                 | `false` | Let the command use local ports directly.                                                                                     |
| `network.allowLocalPorts`     | number array            | `[]`    | macOS only: `localhost` ports the command may connect to directly.                                                            |

An entry may end in `:port` (`api.example.com:443`, `*.example.com:8443`) to match only that destination port. Without a port, an entry matches any port. IPv6 literals must be bracketed (`[::1]`, `[2001:db8::1]:443`). An unbracketed entry with several colons is rejected. A private address, such as `10.0.0.5:8080`, is allowed or refused like any other host.

Entries and destinations are compared as hosts, not as text: case, `bücher.example` for `xn--bcher-kva.example`, `127.1` for `127.0.0.1`, and a dot at the end of the destination make no difference. The same goes for `tlsTerminate.excludeDomains`, `mitmProxy.domains`, and `injectHosts`. An entry no host can match (`evil.com,other.com`) is rejected, and a destination that is not a valid host (`evil.com..`) is refused.

`deniedDomainReasons` says what is blocked and what to use instead, as in `{"github.com:22": "SSH pushes to GitHub are blocked; use an https:// remote"}`. The reason appears in the `<sandbox_violations>` line when the entry denies a connection. An SSH client on port 22 and a client that authenticates to the proxy (as the `GIT_SSH_COMMAND` that `srt` sets does) both receive it, the second as the status phrase of the `403`. Keep reasons under 400 ASCII characters.

`allowLocalBinding` differs by platform:

- **macOS:** bind and accept on any local port, and connect to `localhost` on any port.
- **Windows:** connect to loopback addresses on any TCP or UDP port. See [Local servers on Windows](../platforms/windows/configuration.md#local-servers).
- **Linux:** ignored. The sandbox has its own loopback, which is always usable and is not the host's.

`allowLocalPorts` opens connecting to the listed ports, and not binding or accepting. What listens there runs outside the sandbox, so a proxy or forwarder on a listed port carries traffic past `allowedDomains`. Windows and Linux ignore the setting.

## Resolved-address check

Whoever controls the DNS of a permitted name controls where it points. Before dialing an allowed hostname directly, the proxy resolves it once and drops addresses in a denied set. It dials one of the remaining addresses, with no second lookup. If none remain, the connection is refused:

- HTTP and CONNECT get `403` with `X-Proxy-Error: blocked-by-sandbox-runtime`.
- SOCKS gets "connection not allowed by ruleset".
- A violation line such as `deny network-outbound host:port (resolved to a loopback address)` names the class of address, not the address.

The denied set:

- Loopback (`127.0.0.0/8`, `::1`), unspecified (`0.0.0.0/8`, `::`), link-local (`169.254.0.0/16`, `fe80::/10`), multicast (`224.0.0.0/4`, `ff00::/8`), and broadcast.
- Cloud metadata endpoints: `100.100.100.200`, `168.63.129.16`, `192.0.0.192`, `fd00:ec2::/32`, `fd20:ce::254`, `fd00:c1::a9fe:a9fe`, `fd00:42::42`.
- Every address assigned to one of this host's network interfaces.
- Every IP literal in `deniedDomains`.
- Everything in `deniedResolvedAddresses`.

IPv4 entries also match the IPv6 forms that embed an IPv4 address (including NAT64 `64:ff9b::/96` and 6to4 `2002::/16`). The local-use NAT64 prefix `64:ff9b:1::/48` and network-specific prefixes are not decoded, so list their translations of the ranges you deny, for example `<prefix>::a00:0/104` for `10.0.0.0/8`. Addresses that reach this host without being assigned to it (a NAT public address, a port-forward, a host-gateway alias) must be listed in `deniedResolvedAddresses`.

`network.deniedResolvedAddresses` is a string array of IP addresses and CIDR ranges (IPv4 or IPv6, unbracketed, any port) that allowed hostnames must not resolve to. Private-use space is not denied by default, since intranet hostnames may be allowed on purpose. To deny it, list `["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fc00::/7"]`. List IPv4 and IPv6 ranges separately. Do not rely on `::/0` to deny IPv4, because runtimes differ on IPv4-mapped answers.

The check does not cover:

- Allowlist entries that are IP literals. A hostname may resolve to an otherwise denied address when that literal, on that port, is in `allowedDomains`. For `myapp.test` mapped to a local server, use `["myapp.test", "127.0.0.1:3000"]`. A literal in `deniedDomains` still wins.
- Connections through `parentProxy` (including one from `HTTP_PROXY` or `HTTPS_PROXY`) or `mitmProxy`. That hop owns its address policy.
- Connections that bypass the proxy, such as loopback connections under `allowLocalBinding` or `allowLocalPorts` on macOS.

`localhost` and names under `.localhost` resolve to loopback (or an allow-listed literal) and nothing else.

## TLS termination options

`network.tlsTerminate` is experimental. It terminates HTTPS CONNECTs in the proxy so that `network.filterRequest` can see decrypted requests. It needs Node or Bun 1.4 or later. `SandboxManager.initialize` throws on an older Bun. See [TLS termination](../security/tls-termination.md).

| Option                                    | Type                   | Default | Meaning                                                                 |
| ----------------------------------------- | ---------------------- | ------- | ----------------------------------------------------------------------- |
| `network.tlsTerminate.caCertPath`         | string                 | none    | PEM certificate of the CA to sign with, in place of one `srt` makes.    |
| `network.tlsTerminate.caKeyPath`          | string                 | none    | PEM private key of `caCertPath`. Set both or neither.                   |
| `network.tlsTerminate.excludeDomains`     | string array           | none    | Patterns, with the syntax of `allowedDomains`, that are not terminated. |
| `network.tlsTerminate.extraCaCertPaths`   | string array           | none    | PEM files added to the trust bundle.                                    |
| `network.tlsTerminate.maxTunnels`         | integer, 1 to 65536    | 256     | The most CONNECT tunnels terminated at once.                            |
| `network.tlsTerminate.handshakeTimeoutMs` | integer, 100 to 600000 | 10000   | Time a tunnel has to finish its TLS handshake.                          |

- **`caKeyPath`:** Commands cannot read this file, whatever `allowRead` and `filesystem.disabled` say.
- **`excludeDomains`:** Matching CONNECTs are not decrypted. They obey the allowlist, but `filterRequest` and credential injection do not apply. Use it for mTLS and pinning clients.
- **`extraCaCertPaths`:** The trust variables `srt` sets (`SSL_CERT_FILE`, and others) replace each tool's own trust configuration, so list site-local roots here. Only `CERTIFICATE` blocks are copied, and unreadable files are skipped.
- **`maxTunnels`:** Past the limit, a CONNECT gets `503` with `X-Proxy-Error: too-many-tunnels`. Idle keep-alive tunnels count until they close. Excluded hosts do not count.
- **`handshakeTimeoutMs`:** A tunnel that misses the deadline, or whose client sends nothing, is closed. It does not apply after the handshake.

`updateConfig` changes `maxTunnels` and `handshakeTimeoutMs` for later tunnels.

```json
{
  "network": {
    "allowedDomains": ["*.example.com", "internal-mtls.example.net"],
    "deniedDomains": [],
    "tlsTerminate": {
      "excludeDomains": ["internal-mtls.example.net"],
      "extraCaCertPaths": ["/etc/internal-mtls-roots.pem"]
    }
  }
}
```

## Request rewriting

A program that embeds the library sets `network.filterRequest`. Its decision may edit headers (`removeHeaders`, `setHeaders`), observe the response (`onResponse`), or deny with a status (403 by default). The options below are read when the proxy starts, and `updateConfig` does not change them.

| Option                            | Type                                        | Default    | Meaning                                                                                                                                                                                    |
| --------------------------------- | ------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `network.allowPlaintextHeaderSet` | boolean                                     | `false`    | Let an allow decision set headers on plain-HTTP requests. Otherwise `setHeaders` on a cleartext request, including an absolute `https://` URI, is refused with 403. Removals always apply. |
| `network.stripResponseHeaders`    | string array                                | none       | Response headers never passed to the client. Names match case-insensitively with `-`, `_`, and `.` folded, such as `["set-cookie"]`.                                                       |
| `network.refuseOpaqueTunnels`     | boolean                                     | off        | Refuse every tunnel `filterRequest` cannot see into: a CONNECT not terminated or without TLS, and every SOCKS CONNECT. This stops SSH through the proxy, such as `GIT_SSH_COMMAND`.        |
| `network.requireHostMatch`        | boolean                                     | off        | Answer 421 when the Host header, TLS server name, or absolute-form authority does not name the host and port the request is sent to.                                                       |
| `network.ambiguousRequestTarget`  | `"refuse"`, `"asSpelled"`, or `"normalize"` | `"refuse"` | What happens to an ambiguous request target.                                                                                                                                               |

### Ambiguous request targets

A target is ambiguous when normalizing it (resolving dot segments including `%2e`, reading `\` as `/`, collapsing leading slashes) names another path, such as `/public/../admin` or `/a\b/../admin`. Upstreams read them differently, so a policy can be bypassed.

| Value         | Behavior                                                                                                                                                          |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"refuse"`    | Answered 400 with `X-Proxy-Error: ambiguous-request-target` before `filterRequest` is asked.                                                                      |
| `"asSpelled"` | Forwarded as spelled. Your `filterRequest` must hold for every reading. Needs Node or Bun 1.4 or later.                                                           |
| `"normalize"` | Forwarded normalized. A signature over the path stops verifying, and an upstream that takes paths literally (an object store key `a/../b`) gets another resource. |

The callback's second argument carries `requestTarget` (as spelled), `normalizedRequestTarget`, and `requestTargetIsAmbiguous`, so under `"asSpelled"` it can refuse a target. `request.url` is already normalized. A `#` fragment is always cut off. Spellings such as `%2F` and `;` parameters are not ambiguous.

### Refused requests

| Status | Cause                                                                                                                                                                                                                                                                                            | Header                                    |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| 400    | Ambiguous target under `"refuse"`                                                                                                                                                                                                                                                                | `X-Proxy-Error: ambiguous-request-target` |
| 400    | A target that is none of origin form, an absolute `http(s)` URI, or `*` for `OPTIONS`. A target with bytes that are not UTF-8. Inside a terminated tunnel, a request the runtime's HTTP parser refuses (a raw non-ASCII byte in the target, a space, a malformed header), which ends the tunnel. | none                                      |
| 403    | `setHeaders` on a cleartext request without `allowPlaintextHeaderSet`                                                                                                                                                                                                                            | none                                      |
| 405    | `TRACE` and `TRACK` while `filterRequest` is set                                                                                                                                                                                                                                                 | none                                      |
| 421    | Host mismatch with `requireHostMatch`                                                                                                                                                                                                                                                            | none                                      |
| 503    | More than `maxTunnels` tunnels                                                                                                                                                                                                                                                                   | `X-Proxy-Error: too-many-tunnels`         |

Refusals are recorded as violations.

## Unix sockets

| Setting                        | macOS                     | Linux                                   |
| ------------------------------ | ------------------------- | --------------------------------------- |
| `allowUnixSockets: string[]`   | Allowlist of socket paths | Ignored (seccomp cannot filter by path) |
| `allowAllUnixSockets: boolean` | Allow all sockets         | Disable seccomp blocking                |

Unix sockets are blocked by default. On Linux, blocking uses seccomp (x64 and arm64 only). Without it, sockets are unrestricted, with a warning. See [Unix socket blocking](../platforms/linux.md#unix-socket-blocking) for what the filter does not cover.

## Mach services (macOS)

| Setting                       | Meaning                                                                  |
| ----------------------------- | ------------------------------------------------------------------------ |
| `allowMachLookup: string[]`   | Services the command may look up by name, and so send messages to        |
| `allowMachRegister: string[]` | Names the command may register, to offer a service that others can reach |

macOS programs reach each other's services by name. By default a command can look up only the few services of macOS that common tools need, and can register no name. An entry is a name, or a prefix that ends in `*`, such as `com.example.*`. Linux and Windows ignore both settings.

Neither setting includes the other. A program whose processes find each other by name, such as [Chromium](../platforms/macos.md#chromium-playwright-and-puppeteer), needs the name in both. `srt` prints a warning when a name in `allowMachRegister` is not covered by `allowMachLookup`.

`allowMachRegister` refuses names under `com.apple.` and `org.h5l.`, the prefixes of macOS's own services. An entry that starts with one, or a wildcard that covers one, such as `com.*` or `*`, fails validation. For what a listed name gives a command, see [Limitations](../security/limitations.md#mach-services-macos).

## git over SSH (macOS and Linux)

`ssh` reads no proxy variable, so `srt` sets `GIT_SSH_COMMAND` to an `ssh` whose `ProxyCommand` opens an HTTP CONNECT through the proxy (`socat` on Linux, a `/bin/sh` script around `/usr/bin/nc` on macOS). The destination is held to `allowedDomains` and `deniedDomains` like any other: `github.com` admits port 22, and `github.com:443` does not. On macOS, a refusal prints one line before the output of `ssh`, such as `sandbox proxy: github.com:22: 403 host is not on the allow list`. On Linux, `socat` 1.8.1 prints the reason and 1.8.0 prints nothing. To authenticate, `ssh` needs its agent's socket in `allowUnixSockets` and its keys readable. An `ssh` that git does not start is not covered.

## JVM tools (macOS and Linux)

The JVM ignores `HTTPS_PROXY`, so tools such as Bazel, Gradle, and Maven would dial directly or get a 407. `srt` injects a `-javaagent` through `JAVA_TOOL_OPTIONS`, which sets the JVM's proxy properties and supplies the proxy credential from the environment. Explicit `-D` proxy properties win, and an inherited `JAVA_TOOL_OPTIONS` is kept. Every JVM prints a `Picked up JAVA_TOOL_OPTIONS: …` line to stderr. A jlink'd runtime without the `java.instrument` module cannot load agents and refuses to start, so unset `JAVA_TOOL_OPTIONS` in the command for such a tool. The jar is `vendor/java-proxy-agent/srt-proxy-agent.jar` in the npm package (build it with `npm run build:java-agent`, JDK 17 or later). If it is not found, JVMs run without the agent, and bundlers can point at their own copy with `javaAgentJarPath`.
