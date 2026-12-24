import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SandboxManager } from '../../src/sandbox/sandbox-manager.js'
import { isLinux, isMacOS } from '../helpers/platform.js'
import { spawnAsync } from '../helpers/spawn.js'

/**
 * What a sandboxed command can do with processes: signal only its own, and
 * with ps, pgrep, pkill, and killall list and stop only its own, on both
 * platforms. On macOS those tools are the runtime's (macos-process-tools.ts),
 * and it reads the arguments and environment only of its own processes.
 * docs/platforms/macos.md and docs/platforms/linux.md, under Processes,
 * state the same.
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

  // A process has its caller's name until it runs `sleep`, which takes a
  // while on a busy machine.
  const untilAsleep = (pid: string): string =>
    `until [ "$(ps -o comm= -p ${pid})" = sleep ]; do sleep 0.05; done`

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

  it('lists only its own processes', async () => {
    const result = await run(
      `sleep 60 >/dev/null 2>&1 & echo "own $!"
       ${untilAsleep('$!')}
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
  }, 30_000)

  it('stops only its own processes with pkill, and on macOS killall', async () => {
    const killall = isMacOS
      ? `sleep 60 >/dev/null 2>&1 & c=$!
       ${untilAsleep('$c')}
       killall sleep; echo "killall $?"
       wait $c 2>/dev/null; kill -0 $c 2>/dev/null || echo "c stopped"`
      : ''
    const result = await run(
      `sleep 60 >/dev/null 2>&1 & a=$!
       perl -MPOSIX -e 'setsid(); exec "sleep", "60"' >/dev/null 2>&1 & b=$!
       ${untilAsleep('$a')}
       ${untilAsleep('$b')}
       pkill -x sleep; echo "pkill $?"
       wait $a $b 2>/dev/null
       kill -0 $a 2>/dev/null || echo "a stopped"
       kill -0 $b 2>/dev/null || echo "b stopped"
       pkill -x sleep; echo "pkill again $?"
       ${killall}`,
    )

    const lines = result.stdout.trim().split('\n')
    expect(lines).toContain('pkill 0')
    expect(lines).toContain('a stopped')
    expect(lines).toContain('b stopped')
    // Nothing of its own left to match, and the process outside is not
    // one it can see.
    expect(lines).toContain('pkill again 1')
    if (isMacOS) {
      expect(lines).toContain('killall 0')
      expect(lines).toContain('c stopped')
    }
    expect(process.kill(outside.pid!, 0)).toBe(true)
  }, 30_000)

  it.if(isMacOS)(
    "runs the runtime's ps by name, and macOS's own by its full path still fails",
    async () => {
      const result = await run(
        `command -v ps pgrep pkill killall; /bin/ps -p $$`,
      )

      const found = result.stdout.trim().split('\n')
      expect(found).toHaveLength(4)
      for (const path of found) {
        expect(path).toContain('/vendor/macos-process-tools/bin/')
      }
      expect(result.status).toBe(126)
      expect(result.stderr).toContain('/bin/ps: Operation not permitted')
    },
    30_000,
  )

  it.if(isMacOS)(
    "cannot read another process's arguments or environment, even in its caller's process group, which it cannot join",
    async () => {
      const secret = 'srt-processes-secret'
      // bun, not a program of macOS's, whose environment macOS leaves out.
      const holder = (detached: boolean) =>
        spawn(
          process.execPath,
          ['-e', `setInterval(() => {}, 1e9) // ${secret}-arg`],
          {
            detached,
            stdio: 'ignore',
            env: { ...process.env, SRT_PROCESSES_SECRET: `${secret}-env` },
          },
        )
      // In a session of its own (Node's detached), as the user's other
      // programs are.
      const apart = holder(true)
      // In this process's group, the caller's. macOS leaves a process's own
      // group readable, and the command could join this group if it were in
      // this session.
      const grouped = holder(false)
      const callersGroup = spawnSync('/bin/ps', [
        '-o',
        'pgid=',
        '-p',
        String(process.pid),
      ])
        .stdout.toString()
        .trim()
      try {
        await new Promise(resolve => setTimeout(resolve, 300))
        // CTL_KERN, KERN_PROCARGS2: a process's arguments and environment.
        // Then setpgid into the caller's group, and the reads again.
        const read = `import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
def read(pid):
    mib = (ctypes.c_int * 3)(1, 49, pid)
    size = ctypes.c_size_t(1 << 20)
    buf = ctypes.create_string_buffer(size.value)
    if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0:
        print(pid, "refused", ctypes.get_errno())
    else:
        data = buf.raw[: size.value]
        print(pid, "read", b"${secret}-arg" in data, b"${secret}-env" in data, b"sleep" in data)
group, pids = int(sys.argv[1]), [int(p) for p in sys.argv[2:]]
for pid in pids:
    read(pid)
try:
    os.setpgid(0, group)
    print("joined")
except OSError as e:
    print("join refused", e.errno)
for pid in pids:
    read(pid)`
        const result = await run(
          `sleep 60 & python3 -c '${read}' ${callersGroup} ${apart.pid} ${grouped.pid} $!; kill $!`,
        )

        expect(result.stderr).toBe('')
        const lines = result.stdout.trim().split('\n')
        // EPERM for both, the caller's group included.
        expect(lines[0]).toBe(`${apart.pid} refused 1`)
        expect(lines[1]).toBe(`${grouped.pid} refused 1`)
        // Its own processes stay readable.
        expect(lines[2]).toMatch(/^\d+ read False False True$/)
        // The command runs in a session of its own, so setpgid refuses the
        // caller's group with EPERM, and the reads stay refused.
        expect(lines[3]).toBe('join refused 1')
        expect(lines[4]).toBe(`${apart.pid} refused 1`)
        expect(lines[5]).toBe(`${grouped.pid} refused 1`)
      } finally {
        apart.kill()
        grouped.kill()
      }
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
