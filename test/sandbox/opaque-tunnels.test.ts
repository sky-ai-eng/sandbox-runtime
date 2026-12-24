import { afterEach, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readSync } from 'node:fs'
import { connect, createServer, type AddressInfo, type Socket } from 'node:net'
import { text } from 'node:stream/consumers'
import { join } from 'node:path'
import { readBeforeClosing } from '../../src/sandbox/parent-tunnel.js'

// What one side of an opaque tunnel sent before it closed reaches the other.
// The runtimes' sockets differ, so the scenarios (fixtures/opaque-tunnels.mjs)
// run as children, under Node and under Bun, against dist/.

const FIXTURE = join(import.meta.dir, '..', 'fixtures', 'opaque-tunnels.mjs')

const RUNS = ['http', 'socks', 'mux'].flatMap(route =>
  [
    { name: 'Node', bin: 'node' },
    { name: 'Bun', bin: process.execPath },
  ].map(runtime => ({ route, ...runtime })),
)

type Outcomes = Record<string, number | string>
/** The children run side by side, from the first that is asked for. */
let runs: Map<object, Promise<Outcomes>> | undefined
function outcomesOf(run: (typeof RUNS)[number]): Promise<Outcomes> {
  runs ??= new Map(
    RUNS.map(r => {
      const child = spawn(r.bin, [FIXTURE, r.route], {
        stdio: ['ignore', 'pipe', 'inherit'],
      })
      return [r, text(child.stdout).then(out => JSON.parse(out) as Outcomes)]
    }),
  )
  return runs.get(run)!
}

describe.each(RUNS.map(run => ({ ...run, run })))(
  'an opaque tunnel through $route, under $name',
  ({ route, name, run }) => {
    const outcome = async (scenario: string): Promise<number | string> =>
      (await outcomesOf(run))[scenario]!

    test('an origin that answers and closes: a slow client gets every byte', async () => {
      expect(await outcome('the origin closes on a slow client')).toBe(0)
    }, 60_000)

    test('the same for a client that sends on after the origin has closed', async () => {
      expect(
        await outcome(
          'the origin closes on a slow client that is still sending',
        ),
      ).toBe(0)
    }, 60_000)

    test('an origin that refuses an upload: a client that sends it all before it reads can, and then gets every byte', async () => {
      expect(
        await outcome(
          'the origin refuses an upload, and the client sends it all before it reads',
        ),
      ).toBe(0)
    }, 60_000)

    // Under Bun 1.4.2 the HTTP proxy behind the mux takes in all that a
    // client sends, so nothing is left in the mux to lose.
    const queuesNoUpload =
      route === 'mux' &&
      name === 'Bun' &&
      Bun.semver.order(Bun.version, '1.4.4') < 0

    test.skipIf(queuesNoUpload)(
      'a client that sends and closes: a slow origin gets every byte',
      async () => {
        expect(await outcome('the client closes on a slow origin')).toBe(0)
      },
      60_000,
    )

    test('a client that ends its side and waits: it gets the whole answer', async () => {
      expect(
        await outcome(
          'the client has ended, and the origin answers bit by bit',
        ),
      ).toBe(0)
    }, 60_000)

    test.each([
      'the client is gone, with an answer queued for it',
      'the origin fails',
      'the origin fails, and the client never reads',
      'the client has ended, and never reads its answer',
      'the client has ended, and the origin never answers',
    ])(
      '%s: both sides are closed',
      async scenario => {
        expect(await outcome(scenario)).toBe('closed')
      },
      60_000,
    )

    test.skipIf(queuesNoUpload)(
      'the client has ended, and the origin takes nothing: both sides are closed',
      async () => {
        expect(
          await outcome('the client has ended, and the origin takes nothing'),
        ).toBe('closed')
      },
      60_000,
    )

    test.skipIf(queuesNoUpload)(
      'nothing is left open once the proxy has closed',
      async () => {
        expect(
          await outcome(
            'the client has ended on a slow origin, and the proxy closes',
          ),
        ).toBe('closed')
      },
      60_000,
    )
  },
)

describe('a write that fails because the other side has hung up', () => {
  const sockets: Socket[] = []
  afterEach(() => sockets.splice(0).forEach(socket => socket.destroy()))

  /** Both ends of a connection. */
  async function pair(): Promise<[Socket, Socket]> {
    const server = createServer({ noDelay: true, pauseOnConnect: true })
    await once(server.listen(0, '127.0.0.1'), 'listening')
    const accepted = once(server, 'connection')
    const near = connect((server.address() as AddressInfo).port, '127.0.0.1')
    const [far] = (await accepted) as [Socket]
    server.close()
    for (const socket of [near, far]) sockets.push(socket.on('error', () => {}))
    return [near, far]
  }

  // Bun closes the descriptor when the rest of a write that was taken in part
  // fails. It is made to fail each time: the event loop hands out what was
  // ready when it looked, so the reset can arrive between "the socket takes
  // more" and the write.
  test.skipIf(process.platform === 'win32').each(['reading', 'paused'])(
    'does not lose the answer that came first, for a %s reader',
    async reader => {
      const [near, far] = await pair()
      const [bell, ringer] = await pair()
      readBeforeClosing(near)
      let answer = ''
      near.on('data', (chunk: Buffer) => (answer += chunk.toString()))
      const closed = new Promise(resolve => near.once('close', resolve))
      near.write(Buffer.alloc(32 << 20))
      await new Promise(resolve => setTimeout(resolve, 20))
      if (reader === 'paused') near.pause()

      bell.once('data', () => {
        far.write('refused')
        far.resetAndDestroy()
      })
      ringer.write('now')
      const { fd } = (far as unknown as { _handle: { fd: number } })._handle
      const taken = Buffer.alloc(1 << 20)
      try {
        while (readSync(fd, taken) > 0);
      } catch {
        // Emptied, so `near` can write again.
      }

      if (reader === 'paused') setTimeout(() => near.resume(), 50)
      await closed
      expect(answer).toBe('refused')
    },
  )
})
