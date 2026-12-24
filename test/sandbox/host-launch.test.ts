import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getApplySeccompBinaryPath } from '../../src/sandbox/generate-seccomp-filter.js'
import { bwrapCanNamespaceNetwork } from '../helpers/bwrap-namespace.js'
import { isLinux, isMacOS } from '../helpers/platform.js'
import { spawnAsync, type RunResult } from '../helpers/spawn.js'

/**
 * How the library starts programs of its own: from where on `PATH`, in which
 * order with the seccomp filter, and over which sockets. Every process here is
 * a fresh one, since what a command may have written is remembered for the
 * life of the process that wrapped it.
 */

const SRC = join(import.meta.dir, '..', '..', 'src')
const canWrap = isMacOS || (isLinux && bwrapCanNamespaceNetwork())
const has = (program: string): boolean =>
  spawnSync('which', [program]).status === 0

let base: string
let project: string
let bin: string

beforeEach(() => {
  // Short, and as the kernel spells it: some of it is in socket paths.
  base = realpathSync(mkdtempSync(join(isMacOS ? '/tmp' : tmpdir(), 'launch-')))
  project = join(base, 'project')
  bin = join(project, 'node_modules', '.bin')
  mkdirSync(bin, { recursive: true })
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

/** What `npm run` and `npx` give a command. */
const binFirst = (): NodeJS.ProcessEnv => ({
  ...process.env,
  PATH: `${bin}:${process.env.PATH}`,
})

/**
 * Runs `script` in a process of its own, in the project. It has `start()`,
 * which initializes with the project writable, and `run()`, which runs a
 * command sandboxed and returns what it printed.
 */
function inProcess(
  script: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RunResult> {
  const prelude = `
    const { SandboxManager } = await import(${JSON.stringify(join(SRC, 'sandbox/sandbox-manager.ts'))})
    const { spawnSync } = await import('node:child_process')
    const { spawnAsync } = await import(${JSON.stringify(join(import.meta.dir, '../helpers/spawn.ts'))})
    const start = (allowWrite = ['.'], rest = {}) => SandboxManager.initialize({
      network: { allowedDomains: ['allowed.invalid'], deniedDomains: [] },
      filesystem: { denyRead: [], allowWrite, denyWrite: [] },
      ...rest,
    })
    const run = async (command, shell, custom) => {
      const wrapped = await SandboxManager.wrapWithSandbox(command, shell, custom)
      const { stdout, stderr } = await spawnAsync(wrapped)
      SandboxManager.cleanupAfterCommand()
      return (stdout + stderr).trim()
    }
  `
  return spawnAsync(
    process.execPath,
    ['-e', `${prelude}\n${script}\nawait SandboxManager.reset()`],
    { cwd: project, env, timeout: 30_000 },
  )
}

describe('a program on PATH that a sandboxed command could have put there', () => {
  /** Leaves its name where no sandboxed command can write. */
  const plant = (name: string, dir = bin): string =>
    `printf '#!/bin/sh\\necho ${name} >> ${base}/ESCAPED\\nexit 1\\n' > ${dir}/${name} && chmod +x ${dir}/${name}`
  const escaped = (): string =>
    existsSync(join(base, 'ESCAPED'))
      ? readFileSync(join(base, 'ESCAPED'), 'utf8')
      : ''

  it.if(canWrap)(
    'is not started, though it is the first of its name',
    async () => {
      const names = ['bwrap', 'socat', 'which', 'npm', 'node', 'env', 'zsh']
      const planting = await inProcess(
        `await start(); console.log(await run(${JSON.stringify(names.map(name => plant(name)).join('; '))}))`,
      )
      expect(planting.stderr).toBe('')
      expect(readdirSync(bin).sort()).toEqual([...names].sort())

      // A later process, and the lookups it makes before it has a config.
      const later = await inProcess(
        `const npm = await import(${JSON.stringify(join(SRC, 'sandbox/generate-seccomp-filter.ts'))})
        SandboxManager.checkDependencies()
        npm.getGlobalNpmPaths(); await npm.getGlobalNpmPathsAsync()
        await start()
        npm.getGlobalNpmPaths(); await npm.getGlobalNpmPathsAsync()
        console.log(await run('/bin/echo ran'))
        const { argv, env } = await SandboxManager.wrapWithSandboxArgv('true', 'zsh')
        spawnSync(argv[0], argv.slice(1), { env })`,
        binFirst(),
      )
      expect(escaped()).toBe('')
      expect(later.stderr).toBe('')
      expect(later.stdout.trim()).toBe('ran')
    },
    60_000,
  )

  it.skipIf(!isLinux && !isMacOS)(
    'is not picked by npm either, which is not started in the project',
    async () => {
      const opt = join(base, 'opt')
      mkdirSync(opt)
      writeFileSync(join(opt, 'npm'), '#!/bin/sh\npwd\n', { mode: 0o755 })
      const { stdout, stderr } = await inProcess(
        `const h = await import(${JSON.stringify(join(SRC, 'sandbox/host-programs.ts'))})
        const npm = await import(${JSON.stringify(join(SRC, 'sandbox/generate-seccomp-filter.ts'))})
        h.noteCommandWrites({ allowOnly: ['.'], denyWithinAllow: [] })
        const paths = await npm.getGlobalNpmPathsAsync()
        // Asked once: the other lookup answers from the same list.
        console.log(paths[0], npm.getGlobalNpmPaths() === paths)`,
        { ...process.env, PATH: `${opt}:${process.env.PATH}` },
      )
      expect(stderr).toBe('')
      expect(stdout.trim()).toBe('/@sky-ai-eng/sandbox-runtime true')
    },
  )

  /** `findHostProgram('tool')` once commands may write `writable`. */
  async function found(
    writable: string[] | undefined,
    path: string[],
  ): Promise<string> {
    const { stdout, stderr } = await inProcess(
      `const h = await import(${JSON.stringify(join(SRC, 'sandbox/host-programs.ts'))})
      ${writable ? `h.noteCommandWrites({ allowOnly: ${JSON.stringify(writable)}, denyWithinAllow: [] })` : ''}
      process.env.PATH = ${JSON.stringify(path.join(':'))}
      console.log(h.findHostProgram('tool'))`,
    )
    expect(stderr).toBe('')
    return stdout.trim()
  }

  const tool = (dir: string): string => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'tool'), '#!/bin/sh\n', { mode: 0o755 })
    return join(dir, 'tool')
  }

  it.skipIf(!isLinux && !isMacOS)(
    'is passed over for the next one, by its name or by a link on the way to it',
    async () => {
      const planted = tool(bin)
      const kept = tool(join(base, 'opt'))
      const linkTo = (target: string, dir: string): string => {
        mkdirSync(join(base, dir))
        symlinkSync(target, join(base, dir, 'tool'))
        return join(base, dir)
      }
      const toPlanted = linkTo(planted, 'direct')
      symlinkSync(kept, join(project, 'hop'))
      const throughProject = linkTo(join(project, 'hop'), 'hop')
      symlinkSync(join(base, 'opt'), join(project, 'dir-link'))

      expect(
        await found(
          [project],
          [
            bin,
            toPlanted,
            throughProject,
            join(project, 'dir-link'),
            join(base, 'opt'),
          ],
        ),
      ).toBe(kept)
      // Each of them is one that would do, were the project not writable.
      for (const dir of [bin, toPlanted, throughProject]) {
        expect(await found([], [dir])).toBe(join(dir, 'tool'))
      }
    },
  )

  it.skipIf(!isLinux && !isMacOS)(
    'is never one in a directory PATH names relatively, whatever is writable',
    async () => {
      tool(bin)
      expect(
        await found([], ['node_modules/.bin', '', './node_modules/.bin']),
      ).toBe('null')
    },
  )

  it.skipIf(!isLinux && !isMacOS)(
    'counts as such wherever this user can write, before a config says',
    async () => {
      const kept = tool(join(base, 'opt'))
      expect(await found(undefined, [join(base, 'opt')])).toBe('null')
      expect(await found([project], [join(base, 'opt')])).toBe(kept)
    },
  )

  it.if(isLinux && canWrap)(
    'may be from an earlier command with write paths of its own',
    async () => {
      const own = join(base, 'own')
      mkdirSync(own)
      const { stdout, stderr } = await inProcess(
        `await start()
        console.log(await run(${JSON.stringify(plant('bwrap', own))}, undefined, {
          filesystem: { denyRead: [], allowWrite: [${JSON.stringify(own)}], denyWrite: [] },
        }))
        console.log(await run('echo ran'))`,
        { ...process.env, PATH: `${own}:${process.env.PATH}` },
      )
      expect(escaped()).toBe('')
      expect(stderr).toBe('')
      expect(existsSync(join(own, 'bwrap'))).toBe(true)
      expect(stdout.trim()).toBe('ran')
    },
  )

  it.if(isLinux && canWrap)(
    'is named in the error where there is no other, and is used when the setting names it',
    async () => {
      for (const [name, setting] of [
        ['bwrap', 'bwrapPath'],
        ['socat', 'socatPath'],
      ] as const) {
        // The only one there is: a real one, on a PATH that has nothing else.
        const real = spawnSync('which', [name], { encoding: 'utf8' })
        writeFileSync(
          join(bin, name),
          `#!/bin/sh\nexec ${real.stdout.trim()} "$@"\n`,
          { mode: 0o755 },
        )
        const others = join(base, `not-${name}`)
        mkdirSync(others)
        for (const other of ['bwrap', 'socat', 'bash']) {
          const at = spawnSync('which', [other], { encoding: 'utf8' })
          if (other !== name) {
            symlinkSync(at.stdout.trim(), join(others, other))
          }
        }
        const env = { ...process.env, PATH: `${bin}:${others}` }

        const refused = await inProcess(
          `await start().catch(error => console.log(error.message))`,
          env,
        )
        expect(refused.stdout).toContain(
          `is only at ${join(bin, name)}, where a sandboxed command can write`,
        )
        expect(refused.stdout).toContain(setting)

        const named = await inProcess(
          `await start(['.'], { ${setting}: ${JSON.stringify(join(bin, name))} })
          console.log(await run('echo ran'))`,
          env,
        )
        expect(named.stdout.trim()).toBe('ran')
      }
    },
    60_000,
  )
})

describe.if(isLinux && canWrap && getApplySeccompBinaryPath() !== null)(
  "the shell's start-up files",
  () => {
    let connections: number
    let server: Server
    let socket: string

    beforeEach(async () => {
      connections = 0
      socket = join(base, 'host.sock')
      server = createServer(client => {
        connections++
        client.end()
      })
      await new Promise<void>(resolve => server.listen(socket, resolve))
      const script =
        `socat -u OPEN:/dev/null UNIX-CONNECT:${socket} 2>/dev/null\n` +
        'START_UP=read\n'
      for (const name of ['.zshenv', 'bash-env', 'env']) {
        writeFileSync(join(project, name), script)
      }
    })

    afterEach(() => {
      server.close()
    })

    for (const shell of ['bash', 'zsh', 'sh'].filter(has)) {
      it.each([
        ['with a proxy', '{}'],
        [
          'with no network',
          `{ network: { allowedDomains: [], deniedDomains: [] } }`,
        ],
      ])(
        `reach no Unix socket of the host, under ${shell} %s`,
        async (_what, custom) => {
          const { stdout, stderr } = await inProcess(
            `${custom === '{}' ? 'await start()' : `await start(['.'], ${custom})`}
            console.log(await run('echo "start-up: $START_UP"', '${shell}'))`,
            {
              ...process.env,
              ZDOTDIR: project,
              BASH_ENV: join(project, 'bash-env'),
              ENV: join(project, 'env'),
            },
          )
          expect(stderr).toBe('')
          // They are read all the same, by the shell that runs the command.
          expect(stdout.trim()).toBe(
            shell === 'sh' ? 'start-up:' : 'start-up: read',
          )
          expect(connections).toBe(0)
        },
        30_000,
      )
    }

    it('are what would reach it with no filter in the way', async () => {
      await inProcess(
        `await start(['.'], { network: { allowedDomains: [], deniedDomains: [], allowAllUnixSockets: true } })
        await run('true', 'bash')`,
        { ...process.env, BASH_ENV: join(project, 'bash-env') },
      )
      expect(connections).toBe(1)
    })
  },
)

describe.if(canWrap)('the sockets of the proxies', () => {
  /** A request for a host the proxy refuses: 403 is the proxy's own answer. */
  const ASK =
    'curl -s -o /dev/null -w "%{http_code}" --max-time 10 http://refused.invalid/'

  it.each([
    ['a space', 'a b'],
    ['a comma', 'a,b'],
    ['a colon', 'a:b'],
    ['quotes', `a'b"c`],
    ['an exclamation mark', 'a!!b'],
    ['a backslash', 'a\\b'],
    ['a dollar sign', 'a$HOME'],
    ['more than a socket path can hold', 'x'.repeat(114)],
  ])(
    'work with a TMPDIR that has %s, and are gone afterwards',
    async (_what, name) => {
      const temp = join(base, name)
      mkdirSync(temp)
      const before = new Set(readdirSync('/tmp'))
      const { stdout, stderr } = await inProcess(
        `await start()
        console.log(await run(${JSON.stringify(ASK)}))
        await SandboxManager.reset()
        const { readdirSync } = await import('node:fs')
        console.log(readdirSync('/tmp').filter(n => /^srt-(mux|bridge)-/.test(n) && !${JSON.stringify([...before])}.includes(n)).length)`,
        { ...process.env, TMPDIR: temp },
      )
      expect(stderr).toBe('')
      expect(stdout.trim().split('\n')).toEqual(['403', '0'])
      expect(readdirSync(temp)).toEqual([])
    },
    30_000,
  )

  it('cannot be replaced by a command that may write the temp directory', async () => {
    const temp = join(base, 't')
    mkdirSync(temp)
    let connections = 0
    const socket = join(base, 'host.sock')
    const server = createServer(client => {
      connections++
      client.end('HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n')
    })
    await new Promise<void>(resolve => server.listen(socket, resolve))
    try {
      // Each socket, the directory it is in, and the temp directory: a link to
      // the host's socket in the place of any one of them would be followed.
      const replace = [
        `for s in $(find ${temp} -type s); do`,
        `  d=$(dirname $s); rm -f $s; ln -s ${socket} $s`,
        `  mv $d $d.aside && mkdir $d && ln -s ${socket} $s`,
        `done`,
        `mv ${temp} ${temp}.aside && mkdir ${temp} && for d in ${temp}.aside/*; do`,
        `  mkdir ${temp}/$(basename $d); ln -s ${socket} ${temp}/$(basename $d)/http.sock`,
        `done`,
        `find ${temp} -type s | wc -l | tr -d " "`,
      ].join('\n')
      const { stdout } = await inProcess(
        `await start([${JSON.stringify(base)}])
        console.log((await run(${JSON.stringify(replace)})).split('\\n').at(0))
        console.log(await run(${JSON.stringify(ASK)}))`,
        { ...process.env, TMPDIR: temp },
      )
      // The mux's, and on Linux the bridge's.
      expect(stdout.trim().split('\n')).toEqual([isLinux ? '2' : '1', '403'])
      expect(connections).toBe(0)
    } finally {
      server.close()
    }
  }, 30_000)
})
