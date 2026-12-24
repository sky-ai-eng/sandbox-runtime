import { describe, it, expect, spyOn, beforeAll, afterAll } from 'bun:test'
import { spawn } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { connect, createServer as createTcpServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  generateProxyEnvVars,
  CA_TRUST_VARS,
} from '../../src/sandbox/sandbox-utils.js'
import * as platform from '../../src/utils/platform.js'
import { SandboxManager } from '../../src/sandbox/sandbox-manager.js'
import type { SandboxRuntimeConfig } from '../../src/sandbox/sandbox-config.js'
import { spawnAsync } from '../helpers/spawn.js'
import { whichSync } from '../../src/utils/which.js'
import { isLinux, isMacOS, isWindows } from '../helpers/platform.js'

describe('generateProxyEnvVars', () => {
  it('sets CLOUDSDK_PROXY_TYPE to http (gcloud rejects "https")', () => {
    // gcloud's proxy/type only accepts http, http_no_tunnel, socks4, socks5.
    // Our local proxy is an HTTP CONNECT proxy regardless of the traffic it
    // tunnels, so the value must be "http" — see issue #151.
    const env = generateProxyEnvVars(3128, 1080)

    expect(env).toContain('CLOUDSDK_PROXY_TYPE=http')
    expect(env).toContain('CLOUDSDK_PROXY_ADDRESS=localhost')
    expect(env).toContain('CLOUDSDK_PROXY_PORT=3128')
    expect(env).not.toContain('CLOUDSDK_PROXY_TYPE=https')
  })

  it('omits CLOUDSDK_PROXY_* when no HTTP proxy port is configured', () => {
    const env = generateProxyEnvVars(undefined, 1080)

    expect(env.some(v => v.startsWith('CLOUDSDK_PROXY_'))).toBe(false)
  })

  describe('GRPC_PROXY', () => {
    const grpcNames = ['GRPC_PROXY', 'grpc_proxy']

    it('advertises the HTTP CONNECT proxy, and never SOCKS alongside it', () => {
      // gRPC C-core rejects socks5h:// ("scheme not supported in proxy URI"),
      // ignores the var, and resolves directly via c-ares — which the sandbox
      // blocks. It must get an http:// URL, and must not also get a socks one:
      // two values for the same var in the child env is a coin flip.
      const env = generateProxyEnvVars(3128, 1080)

      for (const name of grpcNames) {
        expect(env).toContain(`${name}=http://localhost:3128`)
        expect(env.filter(v => v.startsWith(`${name}=`))).toHaveLength(1)
      }
    })

    it('carries proxy credentials in the URL', () => {
      const env = generateProxyEnvVars(3128, 1080, undefined, 'tok')

      for (const name of grpcNames) {
        expect(env).toContain(`${name}=http://srt:tok@localhost:3128`)
      }
    })

    it('is emitted when only an HTTP proxy port is configured', () => {
      // The value does not depend on the SOCKS port, and a gRPC client in an
      // HTTP-only sandbox needs it just as much.
      const env = generateProxyEnvVars(3128, undefined)

      for (const name of grpcNames) {
        expect(env).toContain(`${name}=http://localhost:3128`)
      }
    })

    it('falls back to SOCKS when no HTTP proxy port is configured', () => {
      const env = generateProxyEnvVars(undefined, 1080)

      for (const name of grpcNames) {
        expect(env).toContain(`${name}=socks5h://localhost:1080`)
      }
    })
  })

  describe('caCertPath', () => {
    it('sets all trust env vars to the CA path when provided', () => {
      const env = generateProxyEnvVars(3128, 1080, '/etc/srt/ca.crt')
      for (const v of CA_TRUST_VARS) {
        expect(env).toContain(`${v}=/etc/srt/ca.crt`)
      }
    })

    it('sets trust env vars even when no proxy ports are configured', () => {
      // tlsTerminate implies network restriction in practice, but the env-var
      // helper should not couple the two.
      const env = generateProxyEnvVars(undefined, undefined, '/etc/srt/ca.crt')
      for (const v of CA_TRUST_VARS) {
        expect(env).toContain(`${v}=/etc/srt/ca.crt`)
      }
    })

    it('omits trust env vars when caCertPath is not provided', () => {
      const env = generateProxyEnvVars(3128, 1080)
      for (const v of CA_TRUST_VARS) {
        expect(env.some(e => e.startsWith(`${v}=`))).toBe(false)
      }
    })
  })

  describe('NO_PROXY', () => {
    it('names loopback and nothing else', () => {
      // Under network restriction the child has no usable resolver and no
      // route but loopback, so a NO_PROXY match on anything else, such as
      // *.local (e.g. k8s *.svc.cluster.local) or a private address, makes a
      // client fail before any request is sent.
      const env = generateProxyEnvVars(3128, 1080)
      for (const name of ['NO_PROXY', 'no_proxy']) {
        expect(env).toContain(`${name}=localhost,127.0.0.1,::1`)
      }
    })

    it.if(isLinux).each(['srt-test.local', '10.9.8.7', '169.254.9.9'])(
      'sandboxed curl to %s reaches the parent proxy',
      async host => {
        let proxy: Server | undefined
        const received: string[] = []
        try {
          proxy = createServer((req, res) => {
            received.push(req.url ?? '')
            res.writeHead(200)
            res.end('ok')
          })
          proxy.on('connect', (req, sock) => {
            received.push(req.url ?? '')
            sock.end('HTTP/1.1 200 OK\r\n\r\n')
          })
          const proxyPort = await new Promise<number>((resolve, reject) => {
            proxy!.on('error', reject)
            proxy!.listen(0, '127.0.0.1', () =>
              resolve((proxy!.address() as AddressInfo).port),
            )
          })

          const config: SandboxRuntimeConfig = {
            network: {
              allowedDomains: [host],
              deniedDomains: [],
              httpProxyPort: proxyPort,
            },
            filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
          }
          await SandboxManager.initialize(config)
          expect(SandboxManager.getProxyPort()).toBe(proxyPort)

          const wrapped = await SandboxManager.wrapWithSandbox(
            `curl -s --max-time 5 http://${host}:8080/`,
          )
          const result = await spawnAsync(wrapped, {
            shell: true,
            encoding: 'utf8',
            timeout: 10000,
          })

          expect(result.status).toBe(0)
          // Plain HTTP via proxy → absolute-form request line.
          expect(received).toContain(`http://${host}:8080/`)
        } finally {
          await SandboxManager.reset()
          if (proxy) {
            await new Promise<void>(r => proxy!.close(() => r()))
          }
        }
      },
    )
  })

  describe('RSYNC_PROXY', () => {
    const rsyncProxy = (...args: Parameters<typeof generateProxyEnvVars>) =>
      generateProxyEnvVars(...args).filter(v => v.startsWith('RSYNC_PROXY='))

    it('gives the HTTP proxy its token, with the username as it is', () => {
      expect(
        rsyncProxy(3128, 1080, undefined, 'tok', false, 'Zm9v+/8='),
      ).toEqual(['RSYNC_PROXY=srt.Zm9v+/8=:tok@localhost:3128'])
    })

    it('is the SOCKS port alone without a token', () => {
      expect(rsyncProxy(3128, 1080)).toEqual(['RSYNC_PROXY=localhost:1080'])
    })
  })

  describe.if(isLinux || isMacOS)('used by a sandboxed command', () => {
    const REFS = `${'a'.repeat(40)}\trefs/heads/main\n`
    const RSYNC = isLinux ? whichSync('rsync') : null
    let dir: string
    let home: string
    let origin: Server
    let originPort: number
    let rsyncPort: number
    let rsyncd: ReturnType<typeof spawn> | undefined

    const run = async (command: string) =>
      spawnAsync(await SandboxManager.wrapWithSandbox(command), {
        timeout: 15000,
      })

    beforeAll(async () => {
      dir = realpathSync(mkdtempSync(join(tmpdir(), 'srt-proxy-env-')))
      home = join(dir, 'home')
      mkdirSync(home)
      // A git remote over the dumb HTTP protocol, which asks for a password.
      const password = Buffer.from('me:pw').toString('base64')
      origin = createServer((req, res) => {
        if (req.headers.authorization !== `Basic ${password}`) {
          res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' }).end()
        } else {
          res.writeHead(200, { 'Content-Type': 'text/plain' }).end(REFS)
        }
      })
      await new Promise<void>(r => origin.listen(0, '127.0.0.1', r))
      originPort = (origin.address() as AddressInfo).port
      if (RSYNC) {
        rsyncPort = await startRsyncDaemon(RSYNC)
      }
      await SandboxManager.initialize({
        network: { allowedDomains: ['127.0.0.1'], deniedDomains: [] },
        filesystem: { denyRead: [], allowWrite: [home], denyWrite: [] },
      })
    }, 30000)

    afterAll(async () => {
      await SandboxManager.reset()
      rsyncd?.kill()
      origin?.close()
      origin?.closeAllConnections()
      if (dir) rmSync(dir, { recursive: true, force: true })
    })

    /** A daemon with one module, `files`, that holds `listed.txt`. */
    async function startRsyncDaemon(rsync: string): Promise<number> {
      const probe = createTcpServer()
      await new Promise<void>(r => probe.listen(0, '127.0.0.1', r))
      const { port } = probe.address() as AddressInfo
      await new Promise(r => probe.close(r))
      mkdirSync(join(dir, 'files'))
      writeFileSync(join(dir, 'files', 'listed.txt'), 'x')
      const conf = join(dir, 'rsyncd.conf')
      writeFileSync(
        conf,
        `use chroot = no\nlog file = ${dir}/rsyncd.log\n[files]\npath = ${dir}/files\n`,
      )
      // Without a stdin: given a socket there, rsync serves that instead of
      // the port.
      rsyncd = spawn(
        rsync,
        [
          '--daemon',
          '--no-detach',
          `--config=${conf}`,
          '--address=127.0.0.1',
          `--port=${port}`,
        ],
        { stdio: 'ignore' },
      )
      const deadline = Date.now() + 10000
      for (;;) {
        const up = await new Promise<boolean>(resolve => {
          const sock = connect(port, '127.0.0.1', () => {
            sock.destroy()
            resolve(true)
          })
          sock.on('error', () => resolve(false))
        })
        if (up) return port
        if (Date.now() > deadline) throw new Error('rsync daemon is not up')
        await new Promise(r => setTimeout(r, 50))
      }
    }

    it('a private address that is not allowed is refused by the proxy, which says why', async () => {
      const http = await run('curl -sS --max-time 5 http://10.9.8.7/')
      expect(http.stdout).toContain('Connection blocked by network allowlist')
      const https = await run('curl -sSv --max-time 5 https://10.9.8.7/')
      expect(https.status).not.toBe(0)
      expect(https.stderr).toContain('403 host is not on the allow list')
    }, 30000)

    /**
     * What git's `store` helper holds after an `ls-remote` through the proxy,
     * for which it had the remote's password. `ambient` is git configuration
     * the caller's own environment carries.
     */
    async function storedAfterLsRemote(
      git: string,
      gitconfig: string,
      ambient: Array<[key: string, value: string]> = [],
    ): Promise<string> {
      const store = join(home, '.git-credentials')
      writeFileSync(store, `http://me:pw@127.0.0.1%3a${originPort}\n`)
      writeFileSync(join(home, '.gitconfig'), gitconfig)
      const env = Object.fromEntries([
        ['GIT_CONFIG_COUNT', ambient.length ? `${ambient.length}` : undefined],
        ...ambient.flatMap(([key, value], i) => [
          [`GIT_CONFIG_KEY_${i}`, key],
          [`GIT_CONFIG_VALUE_${i}`, value],
        ]),
      ]) as Record<string, string | undefined>
      const saved = Object.keys(env).map(k => [k, process.env[k]] as const)
      const set = (name: string, value: string | undefined): void => {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      try {
        for (const [name, value] of Object.entries(env)) set(name, value)
        // The empty lists send git through the proxy to loopback.
        const r = await run(
          `export HOME=${home} GIT_TERMINAL_PROMPT=0 NO_PROXY= no_proxy=; ${git} ls-remote http://127.0.0.1:${originPort}/repo.git`,
        )
        expect(r.stdout, r.stderr).toBe(REFS)
      } finally {
        for (const [name, value] of saved) set(name, value)
      }
      return readFileSync(store, 'utf8')
    }
    // The empty entry drops a helper of the host's own system-wide config.
    const STORE = '[credential]\n\thelper =\n\thelper = store\n'

    it.each([
      ['as it is', 'git'],
      [
        'without GIT_CONFIG_PARAMETERS, as pre-commit runs it',
        'env -u GIT_CONFIG_PARAMETERS git',
      ],
      [
        'with a GIT_CONFIG_COUNT of its own',
        'env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=color.ui GIT_CONFIG_VALUE_0=never git',
      ],
    ])(
      "git %s: its credential helper serves the remote and is not given the proxy's credential",
      async (_, git) => {
        const stored = await storedAfterLsRemote(git, STORE)
        expect(stored).toContain('me:pw@')
        expect(stored).not.toContain(SandboxManager.getProxyAuthToken()!)
      },
      30000,
    )

    it("a helper the caller's GIT_CONFIG_COUNT sets still serves the remote, and is not given the proxy's credential either", async () => {
      const stored = await storedAfterLsRemote(
        'env -u GIT_CONFIG_PARAMETERS git',
        '',
        [
          ['credential.helper', ''],
          ['credential.helper', 'store'],
        ],
      )
      expect(stored).toContain('me:pw@')
      expect(stored).not.toContain(SandboxManager.getProxyAuthToken()!)
    }, 30000)

    it.if(RSYNC !== null)(
      'rsync lists a daemon through the proxy, and says why another is refused',
      async () => {
        const listed = await run(`rsync rsync://127.0.0.1:${rsyncPort}/files/`)
        expect(listed.stderr).toBe('')
        expect(listed.stdout).toContain('listed.txt')
        const refused = await run('rsync rsync://denied.example/files/')
        expect(refused.stderr).toContain('403 host is not on the allow list')
      },
      30000,
    )
  })

  describe('GIT_SSH_COMMAND', () => {
    const MUX_OFF = 'ssh -o ControlMaster=no -o ControlPath=none'
    const NC_SOCKS = `${MUX_OFF} -o ProxyCommand='nc -X 5 -x localhost:1080 %h %p'`

    /** The ssh variables `generateProxyEnvVars` emits on `os`, by name. */
    function sshVars(
      os: platform.Platform,
      ...args: Parameters<typeof generateProxyEnvVars>
    ): Record<string, string> {
      const spy = spyOn(platform, 'getPlatform').mockReturnValue(os)
      try {
        return Object.fromEntries(
          generateProxyEnvVars(...args)
            .filter(v => /^(GIT_SSH_COMMAND|SRT_SSH_PROXY_COMMAND)=/.test(v))
            .map(v => [
              v.slice(0, v.indexOf('=')),
              v.slice(v.indexOf('=') + 1),
            ]),
        )
      } finally {
        spy.mockRestore()
      }
    }

    it('macOS, one port for both protocols and a token: an authenticated CONNECT, the credential in a variable of its own', () => {
      for (const [encodedCommand, user] of [
        [undefined, 'srt'],
        ['Zm9v+/8=', 'srt.Zm9v+/8='],
      ] as const) {
        const basic = Buffer.from(`${user}:tok`).toString('base64')
        const vars = sshVars(
          'macos',
          3128,
          3128,
          undefined,
          'tok',
          false,
          encodedCommand,
        )
        expect(vars).toEqual({
          SRT_SSH_PROXY_COMMAND:
            'LC_ALL=C; no() { printf "sandbox proxy: %s\\n" "$*" >&2; exit 1; }; ' +
            'case $1 in ""|*[!A-Za-z0-9._:-]*) no bad host;; *:*) set -- "[$1]" "$2";; esac; ' +
            'case $2 in ""|*[!0-9]*) no bad port;; esac; ' +
            'exec 3<&0; ' +
            `{ printf "CONNECT %s HTTP/1.1\\r\\nHost: %s\\r\\nProxy-Authorization: Basic ${basic}\\r\\n\\r\\n" "$1:$2" "$1:$2"; exec /bin/cat <&3; } | ` +
            '/usr/bin/nc 127.0.0.1 3128 | ' +
            '{ read -r v why; while read -r v; do case $v in ""|?) break;; esac; done; ' +
            'case $why in "200 "*) exec /bin/cat;; esac; ' +
            'why=${why%?}; no "$1:$2: ${why:-no answer}"; } & ' +
            'exec >&-; wait $!',
          GIT_SSH_COMMAND: `${MUX_OFF} -o ProxyCommand="/bin/sh -c 'eval \\"\\\${SRT_SSH_PROXY_COMMAND:?unset, but GIT_SSH_COMMAND needs it}\\"' sh '%h' %p"`,
        })
        // What ends up in arguments names neither the token nor its encoding.
        expect(vars.GIT_SSH_COMMAND).not.toContain('tok')
        expect(vars.GIT_SSH_COMMAND).not.toContain(basic)
      }
    })

    it('macOS without a token, with a SOCKS port of its own, or without an HTTP port: nc over SOCKS, as before', () => {
      const cases: Array<Parameters<typeof generateProxyEnvVars>> = [
        [1080, 1080],
        [3128, 1080],
        [3128, 1080, undefined, 'tok'],
        [undefined, 1080, undefined, 'tok'],
      ]
      for (const args of cases) {
        expect(sshVars('macos', ...args)).toEqual({ GIT_SSH_COMMAND: NC_SOCKS })
      }
    })

    // The ports and the token are the manager's own, on any host: what macOS
    // would be given for them follows from those three alone.
    it.skipIf(isWindows)(
      'macOS: ssh leaves nc over SOCKS only for the listener nc cannot use, the one of the library',
      async () => {
        for (const [httpProxyPort, socksProxyPort] of [
          [undefined, undefined],
          [undefined, 41080],
          [43128, undefined],
          [43128, 41080],
        ]) {
          try {
            await SandboxManager.initialize({
              network: {
                allowedDomains: ['example.com'],
                deniedDomains: [],
                httpProxyPort,
                socksProxyPort,
              },
              filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
            })
            const socks = SandboxManager.getSocksProxyPort()!
            const vars = sshVars(
              'macos',
              SandboxManager.getProxyPort(),
              socks,
              undefined,
              SandboxManager.getProxyAuthToken(),
            )
            if (httpProxyPort === undefined && socksProxyPort === undefined) {
              expect(vars.SRT_SSH_PROXY_COMMAND).toContain(
                `| /usr/bin/nc 127.0.0.1 ${socks} |`,
              )
              expect(vars.GIT_SSH_COMMAND).toContain('SRT_SSH_PROXY_COMMAND')
            } else {
              expect(socks).toBe(socksProxyPort ?? socks)
              expect(vars).toEqual({
                GIT_SSH_COMMAND: `${MUX_OFF} -o ProxyCommand='nc -X 5 -x localhost:${socks} %h %p'`,
              })
            }
          } finally {
            await SandboxManager.reset()
          }
        }
      },
    )

    it('Linux: socat, unchanged', () => {
      expect(sshVars('linux', 3128, 1080)).toEqual({
        GIT_SSH_COMMAND: `${MUX_OFF} -o ProxyCommand='socat - PROXY:localhost:%h:%p,proxyport=3128'`,
      })
      expect(
        sshVars('linux', 3128, 1080, undefined, 'tok', false, 'Zm9v'),
      ).toEqual({
        GIT_SSH_COMMAND: `${MUX_OFF} -o ProxyCommand='socat - PROXY:localhost:%h:%p,proxyport=3128,proxyauth=srt.Zm9v:tok'`,
      })
      expect(sshVars('linux', undefined, 1080, undefined, 'tok')).toEqual({})
    })

    it('Windows, and no SOCKS port: not set', () => {
      expect(sshVars('windows', 3128, 3128, undefined, 'tok')).toEqual({})
      expect(sshVars('macos', 3128, undefined, undefined, 'tok')).toEqual({})
    })
  })
})
