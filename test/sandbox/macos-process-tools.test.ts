import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import {
  getMacOSProcessToolsDirAsync,
  pathWithProcessTools,
} from '../../src/sandbox/macos-process-tools.js'
import { wrapCommandWithSandboxMacOS } from '../../src/sandbox/macos-sandbox-utils.js'
import { isMacOS } from '../helpers/platform.js'

/**
 * The ps, pgrep, pkill, and killall the runtime puts in place of macOS's own
 * in a sandbox (macos-process-tools.ts). Run here outside a sandbox, where
 * they keep every process of the user, so that each can be held to what
 * macOS's own prints for the same process. test/sandbox/processes.test.ts
 * runs them in a sandbox.
 */
describe.if(isMacOS)('macOS process tools', () => {
  let tools: string
  let plain: ChildProcess
  let niced: ChildProcess

  beforeAll(async () => {
    const dir = await getMacOSProcessToolsDirAsync()
    if (!dir) {
      throw new Error(
        'vendor/macos-process-tools/bin is missing: run `npm run build:macos-process-tools`',
      )
    }
    tools = dir
    plain = spawn('sleep', ['120'], { stdio: 'ignore' })
    niced = spawn('nice', ['-n', '10', '/usr/bin/perl', '-e', 'sleep 120'], {
      stdio: 'ignore',
    })
    await new Promise(resolve => setTimeout(resolve, 300))
  })

  afterAll(() => {
    plain.kill()
    niced.kill()
  })

  const tool = (name: string, args: string[]) =>
    spawnSync(join(tools, name), args, { encoding: 'utf8' })
  const real = (args: string[]) =>
    spawnSync('/bin/ps', args, { encoding: 'utf8' })
  const words = (line: string | undefined) => (line ?? '').trim().split(/\s+/)

  // Every keyword but the ones that move while the test runs: CPU time and
  // its share, elapsed time, and resident memory.
  const steady = [
    'pid',
    'ppid',
    'pgid',
    'sess',
    'jobc',
    'uid',
    'ruid',
    'user',
    'ruser',
    'comm',
    'ucomm',
    'command',
    'args',
    'stat',
    'tty',
    'tt',
    'nice',
    'ni',
    'pri',
    'tpgid',
    'start',
    'lstart',
    'vsz',
  ]

  it.each(steady)('prints %s as macOS ps does', keyword => {
    for (const p of [plain, niced]) {
      const args = ['-o', `${keyword}=`, '-p', String(p.pid)]
      expect(tool('ps', args).stdout.trim()).toBe(real(args).stdout.trim())
    }
  })

  it.each([
    { args: [] as string[] },
    { args: ['-f'] },
    { args: ['-j'] },
    { args: ['-O', 'ppid'] },
    { args: ['-o', 'pid,ppid,user,stat,etime,time,%cpu,%mem,rss,vsz,start'] },
    { args: ['-o', 'pid,comm=NAME'] },
  ])('prints the header of ps $args as macOS ps does', ({ args }) => {
    const all = [...args, '-p', String(plain.pid)]
    expect(words(tool('ps', all).stdout.split('\n')[0])).toEqual(
      words(real(all).stdout.split('\n')[0]),
    )
  })

  it('ends an -o header at the next comma or space, as macOS ps does', () => {
    for (const format of [
      'pid=,ppid=,comm=',
      'pid,comm=NAME,ppid',
      'comm=,pid',
    ]) {
      const args = ['-o', format, '-p', String(plain.pid)]
      expect(tool('ps', args).stdout).toBe(real(args).stdout)
    }
  })

  it('prints the header of ps aux as macOS ps does', () => {
    expect(words(tool('ps', ['aux']).stdout.split('\n')[0])).toEqual(
      words(real(['aux']).stdout.split('\n')[0]),
    )
  })

  it('exits 1 when -p names no process it can see, and prints the header', () => {
    const gone = spawnSync('true').pid
    const result = tool('ps', ['-p', String(gone)])
    expect(result.status).toBe(1)
    expect(result.stdout.trim()).toBe('PID TTY           TIME CMD')
  })

  it('refuses a keyword it does not know, and an option it does not offer', () => {
    const keyword = tool('ps', ['-o', 'nosuch'])
    expect(keyword.status).toBe(1)
    expect(keyword.stderr).toContain('ps: nosuch: keyword not found')

    // As macOS ps does, it prints the columns it knows and exits 1.
    const mixed = tool('ps', ['-o', 'pid,nosuch', '-p', String(plain.pid)])
    expect(mixed.status).toBe(1)
    expect(mixed.stdout.trim().split('\n')[0]?.trim()).toBe('PID')

    const option = tool('ps', ['-M'])
    expect(option.status).toBe(1)
    expect(option.stderr).toContain(
      'ps: option -M is not supported in this sandbox',
    )
  })

  it('pgrep matches the name, or with -f the command line', () => {
    const byName = tool('pgrep', ['-x', 'sleep'])
    expect(byName.status).toBe(0)
    expect(byName.stdout.split('\n')).toContain(String(plain.pid))

    const full = tool('pgrep', ['-lf', '^sleep 120$'])
    expect(full.stdout.split('\n')).toContain(`${plain.pid} sleep 120`)

    const none = tool('pgrep', ['-x', 'no-such-process'])
    expect(none.status).toBe(1)
    expect(none.stdout).toBe('')
  })

  it('pgrep and pkill exit 2 on bad usage, as macOS pgrep does', () => {
    expect(tool('pgrep', []).status).toBe(2)
    const option = tool('pgrep', ['-Z', 'x'])
    expect(option.status).toBe(2)
    expect(option.stderr).toContain(
      'pgrep: option -Z is not supported in this sandbox',
    )
    expect(tool('pkill', []).status).toBe(2)
  })

  it('pkill sends the signal it is given', async () => {
    const target = spawn('sleep', ['121'], { stdio: 'ignore' })
    await new Promise(resolve => setTimeout(resolve, 200))
    const exited = new Promise<NodeJS.Signals | null>(resolve =>
      target.on('exit', (_code, signal) => resolve(signal)),
    )

    expect(tool('pkill', ['-0', '-f', '^sleep 121$']).status).toBe(0)
    expect(tool('pkill', ['-KILL', '-f', '^sleep 121$']).status).toBe(0)
    expect(await exited).toBe('SIGKILL')
  })

  it('killall -s shows what it would signal and signals nothing', () => {
    const result = tool('killall', ['-s', 'sleep'])
    expect(result.status).toBe(0)
    expect(result.stdout.split('\n')).toContain(`kill -TERM ${plain.pid}`)
    expect(process.kill(plain.pid!, 0)).toBe(true)

    const none = tool('killall', ['no-such-process'])
    expect(none.status).toBe(1)
    expect(none.stderr).toContain(
      'No matching processes belonging to you were found',
    )
  })

  it("puts the tools first on the command's PATH, before the caller's own", () => {
    const wrapped = wrapCommandWithSandboxMacOS({
      command: 'echo "$PATH"',
      needsNetworkRestriction: false,
      readConfig: undefined,
      writeConfig: { allowOnly: [], denyWithinAllow: [] },
      processToolsDir: tools,
      setEnvVars: { PATH: '/opt/example/bin:/usr/bin' },
    })
    const result = spawnSync(wrapped, { shell: true, encoding: 'utf8' })
    expect(result.stdout.trim()).toBe(`${tools}:/opt/example/bin:/usr/bin`)
  })

  it('falls back to the system folders when the command would inherit no PATH', () => {
    expect(pathWithProcessTools('/t', undefined)).toBe(
      '/t:/usr/bin:/bin:/usr/sbin:/sbin',
    )
    expect(pathWithProcessTools('/t', '')).toBe(
      '/t:/usr/bin:/bin:/usr/sbin:/sbin',
    )
  })
})
