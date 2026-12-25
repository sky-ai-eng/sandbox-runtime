/**
 * The scenarios of opaque-tunnels.test.ts, run as a child under Node and
 * under Bun against dist/: argv[2] names the way in to the proxy, and one
 * JSON object of the outcomes is printed. Each scenario fills the proxy's
 * queues to a known point by watching its own two sockets, not by timing.
 */
import { once } from 'node:events'
import { connect, createServer } from 'node:net'

const dist = f => new URL(`../../dist/sandbox/${f}.js`, import.meta.url).href
const { createHttpProxyServer } = await import(dist('http-proxy'))
const { createMuxProxyServer } = await import(dist('mux-proxy'))
const { createSocksProxyServer } = await import(dist('socks-proxy'))
const { HALF_CLOSED, TUNNEL_TIMEOUTS } = await import(
  dist('tls-terminate-proxy')
)

const ROUTE = process.argv[2]
/** Small beside a socket's own queue, so that no write goes far past a mark. */
const CHUNK = Buffer.alloc(16 << 10, 7)
/** What counts as never. */
const GIVE_UP_MS = 5_000
const sleep = ms => new Promise(r => setTimeout(r, ms))
const until = async (what, met) => {
  for (const began = Date.now(); !met(); await sleep(0))
    if (Date.now() - began > GIVE_UP_MS) throw new Error(`never: ${what}`)
}
const listen = server =>
  new Promise(r =>
    server.listen(0, '127.0.0.1', () => r(server.address().port)),
  )

const http = createHttpProxyServer({ filter: () => true })
const socks = createSocksProxyServer({ filter: () => true })
const mux = createMuxProxyServer({
  httpServer: http,
  handleSocksConnection: s => socks.handleConnection(s),
})
const front = {
  http,
  socks: createServer(s => socks.handleConnection(s)),
  mux: mux.server,
}[ROUTE]
if (ROUTE === 'mux') await mux.listenHttpBackend()
const proxyPort = await listen(front)

/** An open tunnel: its two ends, and between them the proxy's two sockets. */
async function openTunnel() {
  const proxy = {}
  const seen = socket => {
    const { pipe } = socket
    proxy.client = socket
    socket.pipe = (to, ...rest) => {
      proxy.upstream = to
      return pipe.call(socket, to, ...rest)
    }
  }
  if (ROUTE === 'http') front.prependOnceListener('connect', (_, s) => seen(s))
  else front.prependOnceListener('connection', seen)

  const listener = createServer()
  const port = await listen(listener)
  const accepted = once(listener, 'connection')
  const client = connect(proxyPort, '127.0.0.1')
  client.on('error', () => {})
  const reply = async bytes => {
    client.write(bytes)
    await once(client, 'data')
  }
  if (ROUTE === 'socks') {
    await reply(Buffer.from([5, 1, 0]))
    await reply(Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, port >> 8, port & 255]))
  } else await reply(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\n\r\n`)
  client.pause()
  const [origin] = await accepted
  listener.close()
  origin.on('error', () => {})
  origin.pause()
  await until('the relay', () => proxy.upstream)
  return { client, origin, proxy }
}

/** Write to `from` until `met`, each chunk once the last has gone on. */
async function fill(from, met) {
  let sent = 0
  while (!met()) {
    if (sent > 16 << 20) throw new Error('never: a queue')
    let gone = false
    from.write(CHUNK, () => (gone = true))
    sent += CHUNK.length
    await until('a chunk', () => gone || met())
    await sleep(0)
  }
  return sent
}

/** How many of `sent` bytes `socket` is short of when it closes. */
async function missing(socket, sent) {
  let read = 0
  socket.on('data', d => (read += d.length))
  socket.resume()
  const closed = new Promise(r => socket.once('close', r))
  await Promise.race([closed, sleep(GIVE_UP_MS)])
  return socket.destroyed ? sent - read : 'open'
}

const allClosed = async (...sockets) => {
  await until('closed', () => sockets.every(s => s.destroyed))
  return 'closed'
}

const scenarios = {
  async 'the origin closes on a slow client'() {
    const { client, origin, proxy } = await openTunnel()
    const sent = await fill(origin, () => proxy.client.writableLength > 0)
    origin.end()
    await until('the end', () => proxy.upstream.destroyed)
    return missing(client, sent)
  },
  async 'the origin closes on a slow client that is still sending'() {
    const { client, origin, proxy } = await openTunnel()
    const sent = await fill(origin, () => proxy.upstream.readableLength > 0)
    origin.destroy()
    // The first write is answered with a reset, and the later ones fail.
    for (let i = 0; i < 5; i++) {
      client.write('more')
      await sleep(20)
    }
    return missing(client, sent)
  },
  async 'the origin refuses an upload, and the client sends it all before it reads'() {
    const { client, origin, proxy } = await openTunnel()
    const sent = await fill(origin, () => proxy.upstream.readableLength > 0)
    let uploaded = false
    client.write(Buffer.alloc(32 << 20), () => (uploaded = true))
    await until('an upload', () => proxy.upstream.writableLength > 0)
    origin.destroy()
    await until('the upload', () => uploaded)
    return missing(client, sent)
  },
  async 'the client closes on a slow origin'() {
    HALF_CLOSED.silentMs = 200
    const { client, origin, proxy } = await openTunnel()
    const sent = await fill(client, () => proxy.upstream.writableLength > 0)
    client.end()
    await until('the end', () => proxy.client.readableEnded)
    // What is queued for the origin has longer than a silent tunnel.
    await sleep(600)
    return missing(origin, sent)
  },
  async 'the client is gone, with an answer queued for it'() {
    const { client, origin, proxy } = await openTunnel()
    await fill(origin, () => proxy.client.writableLength > 0)
    client.destroy()
    origin.resume()
    return allClosed(origin, proxy.client, proxy.upstream)
  },
  async 'the origin fails'() {
    const { client, origin, proxy } = await openTunnel()
    client.resume()
    origin.resetAndDestroy()
    return allClosed(client, proxy.client, proxy.upstream)
  },
  async 'the origin fails, and the client never reads'() {
    TUNNEL_TIMEOUTS.stalledMs = 200
    const { origin, proxy } = await openTunnel()
    await fill(origin, () => proxy.upstream.readableLength > 0)
    origin.resetAndDestroy()
    return allClosed(proxy.client, proxy.upstream)
  },
  async 'the client has ended, and never reads its answer'() {
    TUNNEL_TIMEOUTS.stalledMs = 200
    const { client, origin, proxy } = await openTunnel()
    await fill(origin, () => proxy.client.writableLength > 0)
    client.end()
    origin.end()
    return allClosed(proxy.client, proxy.upstream)
  },
  async 'the client has ended, and the origin answers bit by bit'() {
    TUNNEL_TIMEOUTS.stalledMs = HALF_CLOSED.silentMs = 1_000
    const { client, origin } = await openTunnel()
    origin.allowHalfOpen = true
    origin.resume()
    client.end('request')
    await once(origin, 'end')
    // Each just within the limit, which is on silence.
    for (let i = 0; i < 4; i++) {
      await sleep(900)
      origin.write(CHUNK)
    }
    origin.end()
    return missing(client, 4 * CHUNK.length)
  },
  async 'the client has ended, and the origin never answers'() {
    TUNNEL_TIMEOUTS.stalledMs = HALF_CLOSED.silentMs = 200
    const { client, origin, proxy } = await openTunnel()
    origin.allowHalfOpen = true
    origin.resume()
    client.resume().end('request')
    return allClosed(client, proxy.client, proxy.upstream)
  },
  async 'the client has ended, and the origin takes nothing'() {
    TUNNEL_TIMEOUTS.stalledMs = HALF_CLOSED.silentMs = 200
    const { client, proxy } = await openTunnel()
    await fill(client, () => proxy.upstream.writableLength > 0)
    client.end()
    return allClosed(proxy.client, proxy.upstream)
  },
  // The last, since it closes the proxy.
  async 'the client has ended on a slow origin, and the proxy closes'() {
    TUNNEL_TIMEOUTS.stalledMs = 300_000
    const { client, proxy } = await openTunnel()
    await fill(client, () => proxy.upstream.writableLength > 0)
    client.end()
    await until('the end', () => proxy.client.readableEnded)
    let closed = false
    if (ROUTE === 'http') {
      proxy.client.destroy()
      front.close(() => (closed = true))
    } else ({ socks, mux })[ROUTE].close().then(() => (closed = true))
    await until('the proxy closed', () => closed)
    return allClosed(proxy.client, proxy.upstream)
  },
}

const outcomes = {}
for (const [name, scenario] of Object.entries(scenarios))
  outcomes[name] = await scenario().catch(err => err.message)
mux.removeBackendSocketSync()
console.log(JSON.stringify(outcomes))
process.exit(0)
