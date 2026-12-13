# TLS termination

With `network.tlsTerminate`, the proxy decrypts HTTPS so that each request can be filtered. It works like this:

1. A CONNECT to an allowed host that is not in `excludeDomains` is answered `200`, and the client's first bytes are read.
2. If they are a TLS ClientHello, the TLS is terminated in the SRT process, on the tunnel's own socket. The leaf certificate is minted for the server name in the ClientHello. It is minted for the CONNECT target when there is no server name, and always with `requireHostMatch`.
3. Each decrypted request goes through `filterRequest` and the credential hooks, then is forwarded upstream over a separate, certificate-verified TLS connection.

The decrypted traffic, and the credentials injected into it, stay inside the SRT process and leave it only re-encrypted, to that verified upstream. Nothing is opened that another process could connect to: there is no per-tunnel listener and no per-tunnel socket file.

A CONNECT whose first bytes are not TLS is tunnelled opaquely, or refused with `refuseOpaqueTunnels`.

## Runtime requirement

TLS termination needs Node, or Bun 1.4 or later. On an older Bun, `SandboxManager.initialize` with `network.tlsTerminate` set throws before it starts anything, with an error that names the runtime found:

```
tlsTerminate needs Node, or Bun 1.4 or later (this is Bun 1.3.13)
```

A program built with `bun build --compile` runs on the Bun that built it, so build it with Bun 1.4 or later. Without `tlsTerminate`, there is no runtime requirement. If a tunnel still reaches the proxy on an older runtime, it is closed.

## Limits

At most `maxTunnels` tunnels (default 256) are terminated at once. Each must finish its handshake within `handshakeTimeoutMs` (default 10 s) of its CONNECT. Both options are described in [Network rules](../users/network.md#tls-termination-options).

After the handshake, a tunnel is closed and its slot freed when it reaches one of these timeouts:

| Situation                                                                                                                                        | Closed after                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| No whole request head has arrived                                                                                                                | 10 s after the ClientHello                                                         |
| Idle after a response, with no further request                                                                                                   | 6 s after the response (1 s past the `Keep-Alive: timeout=5` that responses carry) |
| A request that is not all in, a request held back for an upstream that takes no more of it, or a client that does not take what is queued for it | 300 to 360 s after anything last moved                                             |

A client that does not answer a close is cut off after the same time again.

A whole request may wait for its response without limit.

A client that keeps reading, slowly or in bursts, loses nothing. A client that takes less than about 5 KB/s of a response larger than the kernel's buffers hold counts as one that has stopped.

Leaf certificates share one key per CA. The proxy keeps the certificates of the 256 most recently used host names.

## Memory held for slow peers

A response to a client that is not reading waits once about 1 MiB is queued for that client, or once all tunnels together have 256 MiB queued. This holds on Node and Bun alike.

A request body to an upstream that is not reading is handled differently by runtime:

- **Node**: the runtime holds the body back.
- **Bun**: the proxy holds it back itself, pausing a tunnel once 4 MiB of its request body is buffered or once the shared 256 MiB is used. That works only on a connection the proxy is handed by its host. The proxy that `SandboxManager` runs accepts its own connections, and Bun keeps reading such a tunnel while it is paused.

So under Bun, an upload to an upstream that has stopped reading is buffered in the SRT process without bound. This is a limitation of the runtime. Use Node where a sandboxed process may upload more than the host can hold.

## Other behavior

- Past `maxTunnels`, a CONNECT is answered `503` (`X-Proxy-Error: too-many-tunnels`), whether or not it would have carried TLS.
- The server name passed to `filterRequest` (`sni`) is lower-cased.
- With `requireHostMatch`, the leaf certificate is always the CONNECT target's, whatever server name the client asks for. A name that does not match gets `421`.
- A ClientHello whose server name cannot be read as a plain DNS name gets the CONNECT target's leaf certificate instead of one minted for that name. A plain DNS name is letters, digits, and inner hyphens in dot-separated labels, with no trailing dot; a name with an underscore is not one. With `requireHostMatch`, requests on such a tunnel are answered `421`.
- An HTTP/1.1 request without a `Host` header inside a tunnel is answered `400`.

## Options and platforms

- [TLS termination options](../users/network.md#tls-termination-options) lists `excludeDomains`, `extraCaCertPaths`, `maxTunnels`, and `handshakeTimeoutMs`.
- On Windows, see [TLS termination](../platforms/windows/configuration.md#tls-termination). The MXC backend does not support it.
