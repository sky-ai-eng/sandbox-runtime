# srt-proxy: SRT's HTTP proxy with an external decider

`srt-proxy` (also `srt proxy`) runs SRT's HTTP proxy on its own, with no
sandboxed child. The embedding host runs the workload elsewhere (a VM, a
container, another sandbox) and points the workload's traffic at the proxy.

The proxy holds no policy. It asks a separate process, the **decider**, about
every request it would forward, and forwards the request only if the decider
allows it. The host runs the decider too.

This page covers the command line, the decider protocol (version 1), and the
security model.

## Command line

The host starts the proxy with every resource it needs already open, as
inherited file descriptors.

| Flag                                      | Meaning                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--listen-fd <fd>`                        | A listening socket the host bound (a unix socket in a directory only the host can reach, or a TCP socket). The proxy accepts on it.                                                                                                                                                                                                                                                            |
| `--decider-fd <fd>`                       | A bidirectional stream (a socket) to the decider.                                                                                                                                                                                                                                                                                                                                              |
| `--decider-in <fd>`, `--decider-out <fd>` | The same stream as a pair of pipes: decider-to-proxy and proxy-to-decider.                                                                                                                                                                                                                                                                                                                     |
| `--lifeline-fd <fd>`                      | The read end of a pipe the host holds. When it ends, the proxy shuts down.                                                                                                                                                                                                                                                                                                                     |
| `--ca-fd <fd>`                            | The TLS-termination CA (PEM private key and certificate), read to EOF. Without it, every CONNECT is refused.                                                                                                                                                                                                                                                                                   |
| `--strip-response-header <names...>`      | Response headers never passed back to the client (for example `set-cookie`).                                                                                                                                                                                                                                                                                                                   |
| `--plaintext-header-set`                  | Let allow verdicts set headers on plain-HTTP requests. Off by default, so a credential never travels in cleartext.                                                                                                                                                                                                                                                                             |
| `--listen <host:port>`                    | Bind a loopback address (`127.0.0.0/8`, `[::1]`, or `localhost`) instead of using `--listen-fd`. For development and tests. Any other address, including an empty host (`:PORT`), is refused at start-up unless `--listen-any-interface` is also given. The listener has no authentication, so with that flag anything that can reach the port can use the proxy. A warning on stderr says so. |
| `--listen-any-interface`                  | Let `--listen` bind a non-loopback address. No effect on `--listen-fd`, because the host owns that socket.                                                                                                                                                                                                                                                                                     |
| `--basic-credential-class <name...>`      | Credential classes sent as HTTP Basic. Their values are the base64 of `user:password`.                                                                                                                                                                                                                                                                                                         |
| `--parent-proxy <url>`                    | Send every allowed request through this `http://` or `https://` proxy, and none directly. See [Behind another proxy](#behind-another-proxy).                                                                                                                                                                                                                                                   |
| `--parent-proxy-token-file <path>`        | A regular file holding a bearer token for the parent proxy, which must then be `https://` or on loopback.                                                                                                                                                                                                                                                                                      |
| `--debug`                                 | Log to stderr.                                                                                                                                                                                                                                                                                                                                                                                 |
| `--version`                               | Print `srt-proxy <version>` (the package version, such as `1.2.3`) on stdout and exit 0. Given anywhere on the command line, it is all that happens: no other flag is read, no descriptor is opened, and nothing is bound.                                                                                                                                                                     |

A typical host:

```sh
# fd 3: lifeline, fd 4: listening socket, fd 5: decider socket, fd 6: CA pipe
srt-proxy --lifeline-fd 3 --listen-fd 4 --decider-fd 5 --ca-fd 6 \
  --strip-response-header set-cookie set-cookie2
```

### Building and runtime requirements

`bun run build:srt-proxy` compiles a single executable, with `.env`,
`bunfig.toml`, `tsconfig.json`, and `package.json` autoloading off.
`bun run build:srt-proxy-node` builds a single-file Node bundle.

The proxy needs Node 22.12 or later (the package's `engines` floor), or Bun 1.4
or later (1.4.4 with `--parent-proxy`). An older Bun cannot take a handed listening socket and cannot
terminate TLS in-process. With `--ca-fd` on an older Bun, the proxy refuses to
start, prints
`srt proxy: tlsTerminate needs Node, or Bun 1.4 or later (this is Bun <version>)`
on stderr, and exits with code 2. Without `--ca-fd`, on a loopback `--listen`,
it serves plain HTTP only and refuses every CONNECT.

Under Node, the two-stream form (`--decider-in`/`--decider-out`) fails at start
on pipes, anonymous or named, with `decider unavailable: write error: read
ENOTCONN` and exit code 2. Hand Node a socket pair, or use `--decider-fd`. Bun
and the compiled binary take pipes in either form.

### Lifecycle

The proxy serves the listener only after the decider's hello has arrived. It
exits when the lifeline ends, when the decider's stream ends or breaks the
protocol, or when the listener fails.

Setting `SRT_PROXY_REPORT_RSS_MS` to a positive integer N makes the proxy write
a line `srt-proxy rss <bytes>` (its resident set size) to stderr every N
milliseconds. Use it when the host cannot read another process's memory use.

### Methods the proxy refuses itself

The proxy refuses `TRACE` and `TRACK` requests with `405` (deny code
`method_refused`), on plain HTTP and inside a terminated tunnel, without asking
the decider. A `TRACE` response echoes the request, which would return a
decider-supplied credential to the client.

A `TRACK` request usually never reaches that check. The HTTP parser of Node and
of Bun 1.4 rejects it as an unknown method and answers `400` with no deny code.
Under Bun 1.3 the connection is closed without an answer.

A `need_body` for a `GET`, `HEAD`, or `OPTIONS` request that carries a body (a
non-zero `Content-Length`, or any chunked content) is refused with `403` (deny
code `bodyless_method_body`), and nothing is sent upstream. Those methods are
judged without their body, so the proxy does not show the decider an empty body
and then forward the real one.

### Behind another proxy

With `--parent-proxy`, each allowed request leaves in a CONNECT tunnel through
that proxy, with the decider's header edits and credential applied.

- **Nothing goes around the parent.** There is no fallback when it is down,
  `NO_PROXY` is ignored, and plain HTTP is refused.
- **The parent must block private addresses.** It is given the host's name,
  which `srt-proxy` does not resolve or check.
- **Certificates are verified on both hops.** `NODE_EXTRA_CA_CERTS` must hold
  any private authority the parent uses, for its own listener or to decrypt
  traffic. A parent that decrypts sees the decider's credentials.
- **The token is read for each tunnel**, so it can be renewed while the proxy
  runs. Rename a new file over the old one: a request that reads a half-written
  file fails.
- **It needs `--ca-fd`**, and on Bun, 1.4.4 or later. Without either, the proxy
  exits with code 2. For a compiled executable, that is the Bun that built it.
- **On macOS with an `http:` parent, use Bun 1.5.0 or later, or Node.** When the
  host or the parent refuses an upload, and the connection closes before all of
  it was read, an older Bun can lose the answer. The client then gets a `502`
  with `parent_unavailable` and `(EPIPE)` or `(ECONNRESET)`, not the real
  status, such as `413`. If the upload was not the first request on its
  connection, the connection can also close with no answer.

## Decider protocol, version 1

### Framing

Each message is a **frame**: a 4-byte big-endian length, then exactly that many
bytes of one UTF-8 JSON object. The object's `t` field names the message.

Every frame is at most 1 MiB, except `body`. A `body` frame carries up to 32 MiB
of request body as base64, so it can reach 44 739 302 bytes (about 42.7 MiB).

Frames are read strictly. Any of these breaks the protocol:

- bytes that are not UTF-8, or a string with a lone surrogate;
- anything but a single JSON object;
- a `null` anywhere, or a duplicate key;
- a field the message does not have;
- an optional field sent empty (`false`, `""`, `{}`, or `[]`): leave optional
  fields out instead;
- a header name that is not a lower-case token;
- a control character (other than tab, and including C1 controls) in a header
  value or a reason.

### Hello

The proxy speaks first, with exactly:

```json
{ "t": "hello", "proto": 1 }
```

The decider answers with the same version and the egress lists the proxy holds
requests to:

```json
{
  "t": "hello",
  "proto": 1,
  "allowedDomains": ["api.example.com", "*.example.org"],
  "deniedDomains": []
}
```

List entries are lower-case DNS names, `*.` wildcards of two labels or more, or
IP literals, each with an optional `:port`. A CONNECT to a host outside the
lists, or on the denied list, is refused with 403 without asking the decider. A
denied entry no host can match (`xn--a.example.com`) fails the start.
The hello carries nothing else.

### Requests and verdicts

For each request the proxy sends a `req` and waits for a verdict. Request ids
start at 1 and strictly increase.

```json
{
  "t": "req",
  "id": 7,
  "method": "POST",
  "host": "api.example.com",
  "port": 443,
  "hostHeader": "api.example.com",
  "sni": "api.example.com",
  "path": "/v1/things",
  "query": "limit=10",
  "headers": { "content-type": ["application/json"], "accept": ["*/*"] }
}
```

- `host` and `port` are the CONNECT target (or the absolute URI's, on the plain
  path). They are canonical: lower-case, with no trailing dot.
- `hostHeader` and `sni` are present when the client sent them. `sni` is sent
  only for a request inside a terminated tunnel whose client sent a server
  name. A frame without `sni` is either a plain-HTTP request or a TLS request
  whose client sent no server name (a client that connected by IP address, for
  example). The frame has no scheme field, so only `port` can tell the two
  apart. A missing `sni` is not proof of plain HTTP.
- `path` and `query` are the request target **as the client spelled it**. Dot
  segments and percent escapes are not resolved. A decider that matches paths
  exactly therefore refuses an unusual spelling of an allowed path. A decider
  that matches by prefix has to refuse dot segments (`..`, `%2e%2e`) itself:
  `/public/../admin` begins with `/public/`, and the upstream may resolve it.
  `query` is left out when there is none.
- `headers` maps each lower-case header name to its values, in order, with
  `Host` apart.
- An allow that sets headers on a plain-HTTP request (one not read inside a
  TLS-terminated tunnel) is refused. The client gets 403 with
  `X-Deny-Reason: plaintext_header_set`, and nothing is sent upstream. That way
  a credential never travels in cleartext, and a request never goes out without
  a header its allow relied on. Allow such a request without sets, or start the
  proxy with `--plaintext-header-set`.

The decider answers with one of:

```json
{"t":"verdict","id":7,"action":"allow",
 "setHeaders":{"x-tenant":["a"]},"removeHeaders":["x-api-key"],
 "cred":"api","credential":"<1-8 KiB of printable ASCII, no spaces>"}
{"t":"verdict","id":7,"action":"deny","status":451,"reason":"not here"}
{"t":"verdict","id":7,"action":"need_body","max":1048576}
```

- **allow**: forward the request after removing `removeHeaders` and setting
  `setHeaders`. Names match case-insensitively, with `-`, `_`, and `.` treated
  as one character, so every spelling the client sent is removed. An allow may
  not set or remove a framing header (`host`, `content-length`,
  `transfer-encoding`, `connection`, `upgrade`, `te`, `trailer`, `keep-alive`,
  `proxy-connection`). It may not set a credential header except through
  `cred` and `credential`.
- **cred / credential**: a credential for this one request. `cred` names its
  class and `credential` carries the value. Send both or neither. The proxy
  first removes every credential header the client sent (`authorization`,
  `proxy-authorization`, `cookie`, `x-api-key`, in any spelling). The value
  then goes as `Authorization: Bearer <value>`. A class named in
  `--basic-credential-class` goes as `Authorization: Basic <value>`. Any other
  value of class `github` for `github.com` goes as HTTP Basic with the user
  `x-access-token`.
- **deny**: answer the client with `status` (400 to 599) and the optional
  `reason`. Nothing is dialled.
- **need_body**: the decider wants the request body before deciding. The proxy
  sends up to `max` bytes (1 byte to 32 MiB):

  ```json
  { "t": "body", "id": 7, "data": "<base64>", "cut": true }
  ```

  `cut` is present when the body was longer than `max`. The decider then
  answers with an allow or a deny. A request gets one `need_body`, and a second
  breaks the protocol. While the proxy is reading the body, the decider may end
  the request with a deny and nothing else.

### Limits

The proxy never sends a request the decider could not read. A request past
these limits is answered 400 (`X-Deny-Reason: bad_request`) without asking:

| Item                                                             | Limit  |
| ---------------------------------------------------------------- | ------ |
| Header values (`Host` apart; a name with no value counts as one) | 190    |
| Header names and values                                          | 64 KiB |
| `host`, `hostHeader`, `sni`, `path`, each                        | 8 KiB  |
| The whole `req` frame                                            | 1 MiB  |

The same limits apply to an allow's `setHeaders`. An allow's `removeHeaders` is
at most 190 names and 64 KiB, and a reason is at most 1 KiB. A verdict past any
limit breaks the protocol. Sizes are counted in UTF-8 bytes.

### Timeouts and failure

The proxy fails closed. It forwards a request only if a well-formed allow for
its id arrives in time. Everything else refuses it.

- **Verdict timeout.** The proxy waits 5 seconds for each verdict, then answers
  the client 503 (`X-Deny-Reason: decider_unavailable`). A late verdict for
  that id is dropped without effect. The proxy owns this timer.
- **Protocol violation.** A violation in either direction kills the link. That
  covers a malformed frame, a verdict for an id nothing waits on, and a second
  `need_body`. Every pending and later request is answered 503, and the proxy
  shuts down.
- **Decider death.** When the decider's stream ends, pending requests get 503
  and the proxy exits. It never forwards a request with no decider.
- **Old ids.** Ids more than 4096 below the newest are forgotten, and late
  messages for them are dropped.

### Refusal codes

After a refusal it generates itself, the proxy closes the client connection once
the response is written, although the response still carries
`Connection: keep-alive`. The parent proxy's own refusals and `tunnel_required`
can leave it open. A client should not reuse the connection after a response
with `X-Deny-Reason`.

In proxy-only mode, every refusal the proxy answers itself carries
`X-Deny-Reason`:

| Code                   | Status        | When                                                                                                                                |
| ---------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `host_not_allowed`     | 403           | A CONNECT or request to a host outside the decider's lists, or one the parent proxy answered with `403 unlisted`.                   |
| `decider`              | the decider's | The decider denied the request.                                                                                                     |
| `decider_unavailable`  | 503           | No verdict in time, or the decider is gone.                                                                                         |
| `bad_request`          | 400           | A request the decider cannot be asked about, a malformed request target, an HTTP/1.1 request without Host, or a head past 2 MiB.    |
| `misdirected`          | 421           | The Host header, the TLS server name, or an absolute-form authority does not name the target, or the server name could not be read. |
| `opaque_tunnel`        | 403           | A CONNECT that would not be TLS-terminated (proxy-only mode refuses opaque tunnels).                                                |
| `plaintext_header_set` | 403           | The decider allowed a plain-HTTP request with header sets and `--plaintext-header-set` is off.                                      |
| `bodyless_method_body` | 403           | The decider asked for the body of a `GET`, `HEAD`, or `OPTIONS` request that has one.                                               |
| `address_not_allowed`  | 403           | The target resolves only to addresses the proxy may not dial.                                                                       |
| `parent_refused`       | 403           | The parent proxy answered the CONNECT with 407 or any other 403.                                                                    |
| `parent_unavailable`   | 502           | The tunnel did not open for another reason, or failed before a response. The request may have been sent.                            |
| `tunnel_required`      | 403           | With `--parent-proxy`, a request sent without a CONNECT.                                                                            |
| `too_many_tunnels`     | 503           | More TLS-terminated tunnels than the limit are open.                                                                                |
| `method_refused`       | 405           | A `TRACE` or `TRACK` request, on plain HTTP or inside a terminated tunnel. The decider is not asked.                                |

## Security model

### Local access

The proxy accepts only on the socket the host handed in. TLS termination opens
nothing else. A CONNECT tunnel's TLS runs in the proxy process, on the tunnel's
own socket, and the decrypted connection goes to an HTTP server that never
listens. No other process on the host can connect to a tunnel or reach its
decider, credentials, or TLS state.

### Dialling

The proxy resolves and connects to an upstream only after an allow. A denied,
refused, timed-out, or malformed request causes no DNS query and no connection.

Before dialling an allowed hostname, the proxy resolves it once and drops these
addresses: loopback, link-local, metadata, this host's own addresses, and the
private ranges (`10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `fc00::/7`). It
then dials the address that passed the check. With `--parent-proxy`, this check
is the parent's to make.

### Client restrictions

- **No opaque tunnels.** Every CONNECT is TLS-terminated, so the decider sees
  every request.
- **Pinned names.** The Host header and the TLS server name must name the
  CONNECT target.
- **Refused spellings.** Non-ASCII hosts and unusual request targets are
  refused before the decider is asked. They are not normalized.
- **Clean upstream requests.** Hop-by-hop headers (in any spelling) and request
  trailers never reach the upstream.
- **Replaced credential headers.** When the decider places a credential, the
  client's own credential headers are removed first.

### Resource limits

These limits bound the memory and CPU a client can make the proxy spend. They
also bound the time a tunnel holds its slot with no request moving on it.

Plain connections are different. They have no request-head deadline, no idle
deadline, and no cap on their number, so a client can hold one open
indefinitely by sending nothing or half a request head. The proxy serves a
single sandboxed client, so a client that exhausts its slots denies service
only to itself.

| Resource                                                           | Limit                                                                                                             |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| TLS-terminated tunnels at once                                     | 256. Past it, 503 before the 200.                                                                                 |
| Time to finish a tunnel's TLS handshake                            | 10 s after the CONNECT. Then the tunnel is closed and its slot freed.                                             |
| A tunnel with no request on it and nothing queued for its client   | Closed 10 s after its ClientHello, or 6 s after its last response (`Keep-Alive: timeout=5`, and 1 s).             |
| A request not all in or held back, a response its client leaves    | The tunnel is closed 300 to 360 s after anything last moved. A whole request may wait for its response.           |
| Request head                                                       | 2 MiB                                                                                                             |
| Request body the decider sees (`need_body`)                        | `max`, at most 32 MiB                                                                                             |
| Request bodies held for the decider at once                        | 64 MiB, counting each at its Content-Length or else at `max`. Past it, 503 `decider_unavailable`.                 |
| Frames written to the decider and not yet read by it               | About 117 MiB. Past it, the decider counts as dead.                                                               |
| Buffered request bodies and response queues across all connections | 256 MiB together                                                                                                  |
| Per connection                                                     | 1 MiB queued for the client. Under Bun, also 4 MiB of request body (Node's own backpressure bounds it otherwise). |
| Leaf certificates                                                  | The 256 most recently used names. All share one key, so a new name costs a signature, not a key generation.       |

These limits are fixed in srt-proxy. In SRT's full sandbox mode, the tunnel cap
and the handshake deadline are set with `network.tlsTerminate.maxTunnels` and
`handshakeTimeoutMs` (see
[TLS termination options](network.md#tls-termination-options)).

A slow upstream holds back the client's upload, and a slow client holds back
the upstream's response. The proxy does not buffer either. Under Bun, the HTTP
server for a handed-in connection keeps reading a paused request and reports
room to write while its socket's queue grows, so the proxy pauses the socket
and watches the queue itself.

Known limitation: a `body` frame is not chunked. One frame carries the whole
body, up to the largest `max` of 32 MiB (about 43 MiB as base64). The proxy
holds the body and its frame until the decider has read it, which is why the
bodies held at once are bounded. A `need_body` that would take them past that
budget is refused (`503`, `decider_unavailable`), not queued.

### Decider failure

Pending requests get 503 and the proxy exits. The host notices through the
proxy's exit and through its own end of the lifeline and decider streams.
