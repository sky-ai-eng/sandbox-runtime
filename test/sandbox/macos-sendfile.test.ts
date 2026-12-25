import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { type AddressInfo, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  type MacOSSandboxParams,
  wrapCommandWithSandboxMacOS,
} from '../../src/sandbox/macos-sandbox-utils.js'
import { quote } from '../../src/utils/shell-quote.js'
import { isMacOS } from '../helpers/platform.js'
import { spawnAsync } from '../helpers/spawn.js'

const CALLS = join(import.meta.dir, '..', 'fixtures', 'macos-network.py')

type Results = Record<string, string>

describe.if(isMacOS)('sendfile under network restriction on macOS', () => {
  let dir: string

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'srt-sendfile-'))
    mkdirSync(join(dir, 'allowed'))
  })

  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  async function run(command: string): Promise<Results> {
    const { stdout, stderr } = await spawnAsync(command, { timeout: 20_000 })
    if (stdout === '') throw new Error(`no results: ${stderr}`)
    return JSON.parse(stdout) as Results
  }

  const inSandbox = (
    args: string[],
    network: Partial<MacOSSandboxParams>,
  ): Promise<Results> =>
    run(
      wrapCommandWithSandboxMacOS({
        command: quote(['python3', CALLS, ...args]),
        needsNetworkRestriction: true,
        readConfig: undefined,
        writeConfig: undefined,
        ...network,
      }),
    )

  /** Uploads to a server outside: the call's result, and what arrived. */
  async function upload(host: string): Promise<[string, string]> {
    let arrived = ''
    const server = createServer(socket => {
      socket.setEncoding('utf8').on('data', data => (arrived += data))
    }).listen(0, host)
    await once(server, 'listening')
    try {
      const { port } = server.address() as AddressInfo
      const results = await inSandbox(['upload', host, String(port)], {
        allowLocalPorts: [port],
      })
      return [results.upload!, arrived]
    } finally {
      const closed = once(server, 'close')
      server.close()
      await closed
    }
  }

  it('sends a file to a port the settings allow', async () => {
    expect(await upload('127.0.0.1')).toEqual([
      'ok',
      readFileSync(CALLS, 'utf8'),
    ])
  }, 30_000)

  it('sends a file from a server the command runs', async () => {
    expect(
      await inSandbox(['serve', '127.0.0.1'], { allowLocalBinding: true }),
    ).toEqual({ serve: 'ok' })
  }, 30_000)

  it('is refused on an IPv6 socket, one with an IPv4 client included', async () => {
    expect(await upload('::1')).toEqual(['EPERM', ''])
    expect(
      await inSandbox(['serve', '::'], { allowLocalBinding: true }),
    ).toEqual({ serve: 'EPERM' })
  }, 30_000)

  describe('the calls that reach out', () => {
    const server = createServer()
    let reach: string[]

    beforeAll(async () => {
      reach = ['reach', join(dir, 'other.sock')]
      server.listen(reach[1])
      await once(server, 'listening')
    })

    afterAll(() => void server.close())

    it('are not refused outside the sandbox', async () => {
      const results = await run(quote(['python3', CALLS, ...reach]))
      expect(Object.keys(results).length).toBeGreaterThan(0)
      expect(Object.values(results)).not.toContain('EPERM')
    }, 30_000)

    it.each<Partial<MacOSSandboxParams>>([
      { allowLocalPorts: [443] },
      { allowLocalBinding: true },
      { httpProxyPort: 443 },
    ])(
      'are refused with %j',
      async network => {
        const results = await inSandbox(reach, {
          ...network,
          allowUnixSockets: [join(dir, 'allowed')],
        })
        // The sandbox lets these through. The kernel refuses the first two,
        // which name no IPv4 address. netsrc sends nothing. The last two are
        // not particular to this profile: the platform issue below ("get out
        // under a rule for every IP socket") reproduces them under no
        // network-outbound allow rule at all.
        const passed = {
          'tcp4 family unset': 'EAFNOSUPPORT',
          'tcp4 other family': 'EAFNOSUPPORT',
          'netsrc control': 'ok',
          'tcp6 to v4 family unset': 'EINPROGRESS',
          'udp6 to v4 family unset': 'ok',
        }
        expect(results).toEqual({
          ...Object.fromEntries(Object.keys(results).map(c => [c, 'EPERM'])),
          ...passed,
        })
      },
      30_000,
    )

    it('get out under a rule for every IP socket', async () => {
      const profile = `(version 1)(allow default)(deny network-outbound)
        (allow network-outbound (require-all
          (require-any (socket-domain AF_INET) (socket-domain AF_INET6))
          (require-not (remote ip "*:*"))))`
      const results = await run(
        quote(['sandbox-exec', '-p', profile, 'python3', CALLS, ...reach]),
      )
      expect(results).toMatchObject({
        tcp4: 'EPERM',
        tcp6: 'EPERM',
        'tcp6 to v4': 'EPERM',
        'tcp6 to v4 family unset': 'EINPROGRESS',
        'udp6 to v4 family unset': 'ok',
        'icmp other family': 'ok',
      })
    }, 30_000)
  })
})
