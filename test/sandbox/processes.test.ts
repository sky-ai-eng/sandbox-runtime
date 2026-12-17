import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SandboxManager } from '../../src/sandbox/sandbox-manager.js'
import { isLinux, isMacOS } from '../helpers/platform.js'
import { spawnAsync } from '../helpers/spawn.js'

/**
 * What a sandboxed command can do with processes: signal only its own, on
 * both platforms, and on Linux see only its own. docs/platforms/macos.md
 * and docs/platforms/linux.md, under Processes, state the same.
 */
describe.if(isLinux || isMacOS)('Processes', () => {
  let dir: string
  // In a session of its own and in no sandbox, as the user's other programs
  // are.
  let outside: ChildProcess

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'srt-processes-'))
    outside = spawn('sleep', ['120'], { detached: true, stdio: 'ignore' })
    await SandboxManager.reset()
    await SandboxManager.initialize({
      network: { allowedDomains: [], deniedDomains: [] },
      filesystem: { denyRead: [], allowWrite: [dir], denyWrite: [] },
    })
  })

  afterAll(async () => {
    outside.kill()
    await SandboxManager.reset()
    rmSync(dir, { recursive: true, force: true })
  })

  async function run(command: string) {
    const wrapped = await SandboxManager.wrapWithSandbox(command)
    expect(wrapped).not.toBe(command)
    return spawnAsync(wrapped, {
      shell: true,
      encoding: 'utf8',
      timeout: 20_000,
    })
  }

  it('cannot signal a process outside the sandbox', async () => {
    const result = await run(`kill -TERM ${outside.pid}`)

    expect(result.status).not.toBe(0)
    // macOS refuses the signal. On Linux the process is not in the
    // sandbox's PID namespace, so its number names nothing there.
    expect(result.stderr).toContain(
      isMacOS ? 'Operation not permitted' : 'No such process',
    )
    expect(outside.exitCode).toBeNull()
    expect(process.kill(outside.pid!, 0)).toBe(true)
  }, 30_000)

  it('signals a process it started, also in a session of its own', async () => {
    const result = await run(
      `perl -MPOSIX -e 'setsid(); sleep 60' >/dev/null 2>&1 & p=$!
       sleep 0.3
       kill -0 "$p" && kill "$p" && echo signalled`,
    )

    expect(result.stderr).toBe('')
    expect(result.stdout.trim()).toBe('signalled')
  }, 30_000)

  it.if(isLinux)(
    'lists only its own processes',
    async () => {
      const result = await run(
        `sleep 60 >/dev/null 2>&1 & echo "own $!"
       echo "pgrep $(pgrep -x sleep)"
       ps -e -o pid=
       kill $!`,
      )

      expect(result.status).toBe(0)
      const lines = result.stdout.trim().split('\n')
      const own = lines.find(l => l.startsWith('own '))?.slice(4)
      expect(own).toBeTruthy()
      expect(lines).toContain(`pgrep ${own}`)
      const listed = lines
        .filter(l => /^\s*\d+$/.test(l))
        .map(l => parseInt(l, 10))
      expect(listed).toContain(parseInt(own!, 10))
      expect(listed).not.toContain(outside.pid)
    },
    30_000,
  )

  it.if(isMacOS)(
    'lists every process with kern.proc.all, as psutil does',
    async () => {
      // CTL_KERN, KERN_PROC, KERN_PROC_ALL: the size of the process table.
      const result = await run(
        `python3 -c 'import ctypes; n = ctypes.c_size_t(); mib = (ctypes.c_int * 3)(1, 14, 0); print(ctypes.CDLL(None).sysctl(mib, 3, None, ctypes.byref(n), None, 0), n.value)'`,
      )

      expect(result.stderr).toBe('')
      const [status, size] = result.stdout.trim().split(' ').map(Number)
      expect(status).toBe(0)
      expect(size).toBeGreaterThan(0)
    },
    30_000,
  )

  it.if(isMacOS)(
    '/usr/bin/time -l reports what the command used',
    async () => {
      const result = await run('/usr/bin/time -l true')

      expect(result.stderr).not.toContain('Operation not permitted')
      expect(result.stderr).toContain('maximum resident set size')
      expect(result.status).toBe(0)
    },
    30_000,
  )
})
