import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  cpSync,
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
import { basename, dirname, join } from 'node:path'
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
  src = SRC,
): Promise<RunResult> {
  const prelude = `
    const { SandboxManager } = await import(${JSON.stringify(join(src, 'sandbox/sandbox-manager.ts'))})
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

/** A directory with links to the real `programs` and nothing else. */
function onlyThese(...programs: string[]): string {
  const dir = join(base, `only-${programs.join('-')}`)
  mkdirSync(dir)
  for (const program of programs) {
    const at = spawnSync('which', [program], { encoding: 'utf8' })
    symlinkSync(at.stdout.trim(), join(dir, program))
  }
  return dir
}

/** A `name` in `dir` that is the real one, started by a script. */
function standIn(name: string, dir: string): string {
  const real = spawnSync('which', [name], { encoding: 'utf8' })
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, name),
    `#!/bin/sh\nexec ${real.stdout.trim()} "$@"\n`,
    { mode: 0o755 },
  )
  return join(dir, name)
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
        standIn(name, bin)
        const others = ['bwrap', 'socat', 'bash'].filter(
          other => other !== name,
        )
        const env = { ...process.env, PATH: `${bin}:${onlyThese(...others)}` }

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

  it.if(isLinux && canWrap)(
    'is judged by the configuration there is, and by those that wrapped a command',
    async () => {
      const brew = join(base, 'brew')
      const bwrap = standIn('bwrap', brew)
      const { stdout, stderr } = await inProcess(
        `const attempt = async (what, steps) => console.log(what, await steps().then(
          answer => answer ?? 'ok', error => /is only at/.test(error.message) ? 'refused' : error.message))
        const brew = ${JSON.stringify(brew)}
        const custom = { filesystem: { denyRead: [], allowWrite: [brew], denyWrite: [] } }
        await attempt('writable:', () => start([brew]))
        await SandboxManager.reset()
        await attempt('narrowed:', () => start())
        await attempt('run:', () => run('echo ran'))
        await attempt('writable for one command:', () => run('echo ran', undefined, custom))
        await attempt('run:', () => run('echo ran'))
        await SandboxManager.reset()
        await attempt('writable, and named:', () => start([brew], { bwrapPath: ${JSON.stringify(bwrap)} }))
        SandboxManager.updateConfig({
          network: { allowedDomains: [], deniedDomains: [] },
          filesystem: { denyRead: [], allowWrite: ['.'], denyWrite: [] },
        })
        await attempt('run after no command had it to write:', () => run('echo ran'))
        await SandboxManager.reset()
        await start([brew], { bwrapPath: ${JSON.stringify(bwrap)} })
        await attempt('writable to a command:', () => run('echo ran'))
        await SandboxManager.reset()
        await attempt('narrowed too late:', () => start())`,
        { ...process.env, PATH: `${brew}:${onlyThese('socat', 'bash')}` },
      )
      expect(stderr).toBe('')
      expect(stdout.trim().split('\n')).toEqual([
        'writable: refused',
        'narrowed: ok',
        'run: ran',
        'writable for one command: refused',
        'run: ran',
        'writable, and named: ok',
        'run after no command had it to write: ran',
        'writable to a command: ran',
        'narrowed too late: refused',
      ])
    },
    60_000,
  )
})

describe('npm', () => {
  /** An npm that says its global packages are in `root`. */
  function npmIn(dir: string, root: string): void {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'npm'), `#!/bin/sh\necho ${root}\n`, {
      mode: 0o755,
    })
  }

  it.skipIf(!isLinux && !isMacOS)(
    'is run by no node that a command could have written',
    async () => {
      const opt = join(base, 'opt')
      const own = join(base, 'own')
      mkdirSync(opt)
      mkdirSync(own)
      writeFileSync(join(opt, 'npm'), '#!/usr/bin/env node\n', { mode: 0o755 })
      writeFileSync(join(own, 'node'), '#!/bin/sh\necho /own\n', {
        mode: 0o755,
      })
      // The directory is out of a command's reach, and what the link in it
      // leads to is not.
      writeFileSync(join(project, 'node'), '#!/bin/sh\necho /planted\n', {
        mode: 0o755,
      })
      symlinkSync(join(project, 'node'), join(opt, 'node'))
      const { stdout, stderr } = await inProcess(
        `const h = await import(${JSON.stringify(join(SRC, 'sandbox/host-programs.ts'))})
        const npm = await import(${JSON.stringify(join(SRC, 'sandbox/generate-seccomp-filter.ts'))})
        h.noteCommandWrites({ allowOnly: ['.'], denyWithinAllow: [] })
        console.log((await npm.getGlobalNpmPathsAsync())[0])`,
        { ...process.env, PATH: `${opt}:${own}:${process.env.PATH}` },
      )
      expect(stderr).toBe('')
      expect(stdout.trim()).toBe('/own/@sky-ai-eng/sandbox-runtime')
    },
  )

  describe.if(isLinux && getApplySeccompBinaryPath() !== null)(
    'where the package has no seccomp helper beside it',
    () => {
      let src: string
      let nvm: string
      let helper: string

      beforeEach(() => {
        const pkg = join(base, 'pkg')
        src = join(pkg, 'src')
        cpSync(SRC, src, { recursive: true })
        copyFileSync(join(SRC, '../package.json'), join(pkg, 'package.json'))
        symlinkSync(join(SRC, '../node_modules'), join(pkg, 'node_modules'))
        const real = getApplySeccompBinaryPath()!
        const arch = basename(dirname(real))
        nvm = join(base, 'nvm')
        npmIn(join(nvm, 'bin'), join(nvm, 'lib'))
        helper = join(
          nvm,
          'lib/@sky-ai-eng/sandbox-runtime/vendor/seccomp',
          arch,
          'apply-seccomp',
        )
        mkdirSync(dirname(helper), { recursive: true })
        copyFileSync(real, helper)
        chmodSync(helper, 0o755)
      })

      /** With no npm but the one in `nvm`, and none of a user's own. */
      const env = (...path: string[]): NodeJS.ProcessEnv => ({
        ...process.env,
        HOME: base,
        PATH: [...path, onlyThese('bwrap', 'socat', 'bash')].join(':'),
      })

      it.each(['getApplySeccompBinaryPath', 'getApplySeccompBinaryPathAsync'])(
        'is asked again when another one may be, by %s',
        async lookUp => {
          npmIn(join(base, 'other'), join(base, 'nowhere'))
          const { stdout, stderr } = await inProcess(
            `const h = await import(${JSON.stringify(join(src, 'sandbox/host-programs.ts'))})
            const { ${lookUp}: lookUp } = await import(${JSON.stringify(join(src, 'sandbox/generate-seccomp-filter.ts'))})
            console.log(await lookUp())
            h.noteSessionWrites({ allowOnly: [${JSON.stringify(nvm)}], denyWithinAllow: [] })
            console.log(await lookUp())
            h.noteSessionWrites({ allowOnly: ['.'], denyWithinAllow: [] })
            console.log(await lookUp())`,
            env(join(nvm, 'bin'), join(base, 'other')),
            src,
          )
          expect(stderr).toBe('')
          expect(stdout.trim().split('\n')).toEqual(['null', 'null', helper])
        },
      )

      it.if(canWrap)(
        'does not take the Unix socket block away by being refused',
        async () => {
          const custom = `{ filesystem: { denyRead: [], allowWrite: [${JSON.stringify(nvm)}], denyWrite: [] } }`
          const script = `
            const attempt = async (what, steps) => console.log(what, await steps().catch(error => error.message))
            const wraps = async custom => (await SandboxManager.wrapWithSandbox('true', undefined, custom)).includes('apply-seccomp')
            const nvm = [${JSON.stringify(nvm)}]
            await attempt('refused:', () => start(nvm).then(() => wraps()))
            await SandboxManager.reset()
            await attempt('asked:', () => start().then(() => wraps()))
            await attempt('refused for one command:', () => wraps(${custom}))
            await SandboxManager.reset()
            await attempt('named:', () => start(nvm, { seccomp: { applyPath: ${JSON.stringify(helper)} } }).then(() => wraps()))
            await SandboxManager.reset()
            const network = { allowedDomains: [], deniedDomains: [], allowAllUnixSockets: true }
            await attempt('not needed:', () => start(nvm, { network }).then(() => wraps()))`
          const { stdout, stderr } = await inProcess(
            script,
            env(join(nvm, 'bin')),
            src,
          )
          expect(stderr).toBe('')
          const refusal = new RegExp(
            `^refused.*: .*a sandboxed command can write ${join(nvm, 'bin/npm')}: set seccomp\\.applyPath`,
          )
          expect(stdout.trim().split('\n')).toEqual([
            expect.stringMatching(refusal),
            'asked: true',
            expect.stringMatching(refusal),
            'named: true',
            'not needed: false',
          ])
        },
        60_000,
      )

      it.if(canWrap)(
        'is not missed where there is none',
        async () => {
          const { stdout } = await inProcess(
            `await start(); console.log(await run('echo ran'))`,
            env(),
            src,
          )
          expect(stdout.trim()).toBe('ran')
        },
        30_000,
      )
    },
  )
})

describe.if(canWrap)('the shell that starts the sandbox', () => {
  it('passes on every variable, whatever its name, and the options exported to it', async () => {
    const masked = 'npm_config_//registry.example.com/:_authToken'
    const { stdout, stderr } = await inProcess(
      `await start(['.'], { credentials: {
        envVars: [{ name: ${JSON.stringify(masked)}, mode: 'mask', injectHosts: ['allowed.invalid'] }],
        allowPlaintextInject: true,
      } })
      // The bash here exports the function, which it does under a name of its own.
      const command = "env | grep -E '^(INPUT_REPO-TOKEN|A[.]B|npm_config_//.*)=' | sed 's/fake_value.*/masked/'; greet; false | true || echo pipefail"
      const call = shell => ['-c', 'greet() { echo hello; }; export -f greet; set -o pipefail; export SHELLOPTS; exec env INPUT_REPO-TOKEN=1 A.B=2 "$@"', 'bash', ...shell]
      const outside = async shell => {
        const { stdout, stderr } = await spawnAsync('bash', call(shell))
        console.log(JSON.stringify((stdout + stderr).trim().split('\\n').sort()))
      }
      await outside(['bash', '-c', await SandboxManager.wrapWithSandbox(command, 'bash')])
      await outside((await SandboxManager.wrapWithSandboxArgv(command, 'bash')).argv)
      if (process.platform === 'linux') {
        const { wrapCommandWithSandboxLinux } = await import(${JSON.stringify(join(SRC, 'sandbox/linux-sandbox-utils.ts'))})
        await outside(['bash', '-c', await wrapCommandWithSandboxLinux({
          command, needsNetworkRestriction: false, setEnvVars: { ${JSON.stringify(masked)}: 'fake_value' },
        })])
      }`,
      { ...process.env, [masked]: 'a-real-token' },
    )
    expect(stderr).toBe('')
    const all = [
      'A.B=2',
      'INPUT_REPO-TOKEN=1',
      'hello',
      `${masked}=masked`,
      'pipefail',
    ]
    expect(
      stdout
        .trim()
        .split('\n')
        .map(line => JSON.parse(line)),
    ).toEqual(Array.from({ length: isLinux ? 3 : 2 }, () => all))
  }, 30_000)

  it('reads no start-up file on the host', async () => {
    // The command's own shell reads them as well, and cannot write there.
    for (const name of ['bash-env', '.bashrc']) {
      writeFileSync(
        join(project, name),
        `echo ${name} >> ${base}/ON_HOST 2>/dev/null\n`,
      )
    }
    for (const more of [{}, { SSH_CLIENT: 'x', SHLVL: '0' }]) {
      const { stdout, stderr } = await inProcess(
        `await start()
        const { argv, env } = await SandboxManager.wrapWithSandboxArgv('echo ran')
        console.log((await spawnAsync(argv[0], argv.slice(1), { env })).stdout.trim())`,
        {
          ...process.env,
          HOME: project,
          BASH_ENV: join(project, 'bash-env'),
          ...more,
        },
      )
      expect(stderr).toBe('')
      expect(stdout.trim()).toBe('ran')
    }
    expect(existsSync(join(base, 'ON_HOST'))).toBe(false)
  }, 30_000)

  it.if(isLinux)(
    'need not be one the command may read, and is named where neither may be',
    async () => {
      // By the name it has in its real directory.
      const at = (program: string): string => {
        const found = spawnSync('which', [program], { encoding: 'utf8' })
        const file = found.stdout.trim()
        return join(realpathSync(dirname(file)), basename(file))
      }
      const [bash, sh, socat] = [at('bash'), at('/bin/sh'), at('socat')]
      const rules = (allowRead: string[]): string =>
        JSON.stringify({
          denyRead: [...new Set([bash, sh, socat].map(dirname))],
          allowRead,
          allowWrite: ['.'],
          denyWrite: [],
        })
      const { stdout, stderr } = await inProcess(
        `await start(['.'], { filesystem: ${rules([bash, socat])} })
        console.log(await run('echo with bash alone', 'bash'))
        SandboxManager.updateConfig({ ...SandboxManager.getConfig(), filesystem: ${rules([sh, socat])} })
        console.log(await run('echo with sh alone', ${JSON.stringify(sh)}))
        SandboxManager.updateConfig({ ...SandboxManager.getConfig(), filesystem: ${rules([socat])} })
        console.log(await run('echo with neither').catch(error => error.message))`,
      )
      expect(stderr).toBe('')
      const [withBash, withSh, withNeither] = stdout.trim().split('\n')
      expect(withBash).toBe('with bash alone')
      expect(withSh).toBe('with sh alone')
      expect(withNeither).toMatch(
        /denies reading \S+bash and \/bin\/sh: add one to filesystem\.allowRead/,
      )
    },
    30_000,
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
      for (const name of ['.zshenv', '.bashrc', 'bash-env', 'env']) {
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
              // By which a bash takes itself for one that sshd started, and
              // reads .bashrc for a script.
              HOME: project,
              SSH_CLIENT: '192.0.2.1 1 22',
              SHLVL: '0',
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

  it.each([
    ['', 'await start(allowWrite)\nconst wrapped = await wrap()'],
    [
      ', nor by one wrapped while they were made',
      'const starting = start(allowWrite)\nconst wrapped = await wrap()\nawait starting',
    ],
  ])(
    'cannot be replaced by a command that may write the temp directory%s',
    async (_when, steps) => {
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
          `const allowWrite = [${JSON.stringify(base)}]
        const wrap = () => SandboxManager.wrapWithSandbox(${JSON.stringify(replace)})
        ${steps}
        console.log((await spawnAsync(wrapped)).stdout.trim())
        console.log(await run(${JSON.stringify(ASK)}))`,
          { ...process.env, TMPDIR: temp },
        )
        // The mux's, and on Linux the bridge's.
        expect(stdout.trim().split('\n')).toEqual([isLinux ? '2' : '1', '403'])
        expect(connections).toBe(0)
      } finally {
        server.close()
      }
    },
    30_000,
  )
})
