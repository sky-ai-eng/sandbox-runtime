import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { wrapCommandWithSandboxMacOS } from '../../src/sandbox/macos-sandbox-utils.js'
import { findMacOSSessionHelper } from '../../src/sandbox/macos-session.js'
import { SandboxManager } from '../../src/sandbox/sandbox-manager.js'
import { quote } from '../../src/utils/shell-quote.js'
import { isMacOS, isWindows } from '../helpers/platform.js'

/**
 * srt-session, which every macOS wrap starts its command through
 * (macos-session.ts): the command keeps the caller's exit status, signals,
 * and descriptors, ends with the process that started it, and at a terminal
 * gets one of its own that behaves as the caller's does.
 * test/sandbox/processes.test.ts checks what the session keeps out of the
 * command's reach.
 */
describe.if(isMacOS)('macOS session helper', () => {
  let dir: string

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'srt-session-test-'))
  })

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function wrap(command: string, allowPty = false): string {
    return wrapCommandWithSandboxMacOS({
      command,
      needsNetworkRestriction: false,
      readConfig: undefined,
      writeConfig: { allowOnly: [dir], denyWithinAllow: [] },
      allowPty,
    })
  }

  function alive(pid: number): boolean {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  async function until(
    done: () => boolean,
    timeoutMs = 10_000,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (done()) return true
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    return done()
  }

  it("returns the command's exit status", () => {
    const result = spawnSync(wrap('exit 7'), { shell: true, timeout: 10_000 })
    expect(result.status).toBe(7)
  })

  it('ends by the signal that ended the command', () => {
    const result = spawnSync(wrap('kill -TERM $$'), {
      shell: true,
      timeout: 10_000,
    })
    expect(result.signal).toBe('SIGTERM')
  })

  it('keeps standard input, output, and error apart', () => {
    const result = spawnSync(
      wrap('read line; echo "out $line"; echo err >&2'),
      { shell: true, input: 'piped\n', encoding: 'utf8', timeout: 10_000 },
    )
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('out piped\n')
    expect(result.stderr).toBe('err\n')
  })

  it('passes a signal sent to it on to the command', async () => {
    const child = spawn(
      wrap('trap "echo got TERM; exit 3" TERM; echo ready; sleep 30 & wait'),
      { shell: true, stdio: ['ignore', 'pipe', 'inherit'] },
    )
    let out = ''
    child.stdout.on('data', d => (out += d))
    const exited = new Promise<number | null>(resolve =>
      child.on('exit', code => resolve(code)),
    )
    expect(await until(() => out.includes('ready'))).toBe(true)
    child.kill('SIGTERM')
    expect(await exited).toBe(3)
    expect(out).toContain('got TERM')
  }, 20_000)

  it('passes on all of what the command printed before it exited, to a non-blocking terminal', () => {
    // The caller's terminal is non-blocking and not read until the command
    // has printed 8000 bytes and exited, so they wait in srt-session.
    const caller = join(dir, 'nonblock-caller.py')
    writeFileSync(
      caller,
      `import fcntl, os, pty, sys, time
pid, fd = pty.fork()
if pid == 0:
    fl = fcntl.fcntl(1, fcntl.F_GETFL)
    fcntl.fcntl(1, fcntl.F_SETFL, fl | os.O_NONBLOCK)
    os.execv("/bin/sh", ["sh", "-c", sys.argv[1]])
time.sleep(2)
out = b""
while True:
    try:
        chunk = os.read(fd, 65536)
    except OSError:
        break
    if not chunk:
        break
    out += chunk
os.waitpid(pid, 0)
print(out.count(b"x"), b"END" in out)
`,
    )
    const result = spawnSync(
      '/usr/bin/python3',
      ['-I', caller, wrap("head -c 8000 /dev/zero | tr '\\0' x; echo END")],
      { encoding: 'utf8', timeout: 20_000 },
    )
    expect(result.stdout.trim()).toBe('8000 True')
  }, 30_000)

  it('stops only itself and the command when it is sent SIGTSTP', () => {
    // The caller, B, leads a process group of a session whose leader, A, is
    // B's parent, so a stop sent to B's group would stop B. B starts the
    // wrap in its own group, stops it, and reports what stopped.
    const caller = join(dir, 'tstp-caller.py')
    writeFileSync(
      caller,
      `import os, shlex, signal, subprocess, sys
os.setsid()
b = os.fork()
if b == 0:
    os.setpgid(0, 0)
    p = subprocess.Popen(shlex.split(sys.argv[1]), stdout=subprocess.PIPE, text=True)
    p.stdout.readline()
    os.kill(p.pid, signal.SIGTSTP)
    _, st = os.waitpid(p.pid, os.WUNTRACED)
    print("relay stopped" if os.WIFSTOPPED(st) else "relay status %d" % st, flush=True)
    print("caller still running", flush=True)
    os.kill(p.pid, signal.SIGCONT)
    print("relay exit", p.wait(), flush=True)
    os._exit(0)
_, st = os.waitpid(b, os.WUNTRACED)
if os.WIFSTOPPED(st):
    print("caller stopped", flush=True)
    os.kill(b, signal.SIGKILL)
    os.waitpid(b, 0)
`,
    )
    const result = spawnSync(
      '/usr/bin/python3',
      ['-I', caller, wrap('echo ready; sleep 1; echo done')],
      { encoding: 'utf8', timeout: 20_000 },
    )
    expect(result.stdout.trim().split('\n')).toEqual([
      'relay stopped',
      'caller still running',
      'relay exit 0',
    ])
  }, 30_000)

  it('ends the command when it is killed', async () => {
    const pidFile = join(dir, 'killed.pid')
    const child = spawn(wrap(`echo $$ > ${pidFile}; exec sleep 60`), {
      shell: true,
      stdio: 'ignore',
    })
    expect(await until(() => existsSync(pidFile))).toBe(true)
    const command = Number(readFileSync(pidFile, 'utf8'))
    expect(alive(command)).toBe(true)
    child.kill('SIGKILL')
    expect(await until(() => !alive(command))).toBe(true)
  }, 20_000)

  it('ends the command when the process that started it exits', async () => {
    const pidFile = join(dir, 'orphaned.pid')
    // The trailing `true` keeps sh from exec'ing the wrap, so sh is its
    // parent.
    const parent = spawn(
      '/bin/sh',
      ['-c', `${wrap(`echo $$ > ${pidFile}; exec sleep 60`)}; true`],
      { stdio: 'ignore' },
    )
    expect(await until(() => existsSync(pidFile))).toBe(true)
    const command = Number(readFileSync(pidFile, 'utf8'))
    parent.kill('SIGKILL')
    expect(await until(() => !alive(command))).toBe(true)
  }, 20_000)

  it("gives the command a terminal of its own that behaves as the caller's", () => {
    // One script per scenario of test/fixtures/terminal-driver.py, which
    // runs them from an interactive bash on a terminal it plays.
    const py = '/usr/bin/python3'
    const scenarios: Record<string, string[]> = {
      tty: [
        py,
        '-c',
        "import os,getpass; print('isatty', os.isatty(0), os.isatty(1)); s=os.get_terminal_size(0); print('size', s.columns, s.lines); print('secret length', len(getpass.getpass('Password: ')))",
      ],
      // Short sleeps, not one `wait`: a signal that arrives just before bash
      // 3.2 starts to wait runs its trap only when the wait is over.
      intr: [
        '/bin/sh',
        '-c',
        'trap "echo got INT; exit 4" INT; echo ready; while :; do sleep 0.1; done',
      ],
      suspend: ['/bin/sh', '-c', 'echo ready; read line; echo "read: $line"'],
      resize: [
        py,
        '-c',
        "import os,signal; signal.signal(signal.SIGWINCH, lambda *a: print('resized', *os.get_terminal_size(0), flush=True)); print('ready', flush=True); signal.pause()",
      ],
      pipe: [
        py,
        '-c',
        "import os; print('isatty', os.isatty(0), os.isatty(1))",
      ],
      exit: ['/bin/sh', '-c', 'echo ready; read line'],
      notty: ['/bin/sh', '-c', 'echo ready; read line; echo "got: $line"'],
      killrelay: [
        '/bin/sh',
        '-c',
        'echo "monitor=$PPID cmd=$$ END"; exec sleep 30',
      ],
    }
    const scripts = join(dir, 'terminal')
    spawnSync('mkdir', ['-p', scripts])
    for (const [name, argv] of Object.entries(scenarios)) {
      // Run alone on a terminal, these keep its session open after the
      // command, so the driver can read the mode it was left in.
      const keep = name === 'exit' || name === 'killrelay'
      writeFileSync(
        join(scripts, `${name}.sh`),
        `${wrap(quote(argv))}\n${keep ? 'echo AFTER; sleep 2\n' : ''}`,
      )
    }
    // Raw mode needs allowPty: the profile otherwise refuses the command a
    // change to its terminal's mode, as it does without srt-session.
    const raw = [
      py,
      '-c',
      "import os,termios,tty; old=termios.tcgetattr(0); tty.setraw(0); os.write(1, b'raw ready\\r\\n'); got=b''\nwhile len(got) < 3: got += os.read(0, 3 - len(got))\ntermios.tcsetattr(0, termios.TCSADRAIN, old); print('got', got)",
    ]
    writeFileSync(join(scripts, 'raw.sh'), `${wrap(quote(raw), true)}\n`)

    const driver = join(import.meta.dir, '..', 'fixtures', 'terminal-driver.py')
    const result = spawnSync(py, ['-I', driver, scripts], {
      encoding: 'utf8',
      timeout: 150_000,
    })
    expect(result.stderr).toBe('')
    expect(result.stdout.trim().split('\n')).toEqual([
      'ok terminal of its own',
      'ok Ctrl-C',
      'ok Ctrl-Z and fg',
      'ok resize',
      'ok pipeline without a terminal',
      'ok a terminal that is not the controlling one',
      'ok raw mode',
      'ok terminal mode restored on exit',
      'ok terminal mode restored when the relay is killed',
    ])
  }, 180_000)
})

describe.if(isMacOS)('macOS session helper: where it is found', () => {
  let dir: string
  const config = (macosSessionHelperPath?: string) => ({
    network: { allowedDomains: [], deniedDomains: [] },
    // Not the helper's folder: it runs outside the sandbox.
    filesystem: {
      denyRead: [],
      allowWrite: [join(dir, 'work')],
      denyWrite: [],
    },
    ...(macosSessionHelperPath !== undefined && { macosSessionHelperPath }),
  })

  let shipped: string

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'srt-session-path-'))
    mkdirSync(join(dir, 'work'))
    mkdirSync(join(dir, 'shipped'))
    shipped = join(dir, 'shipped', 'srt-session')
    const bundled = findMacOSSessionHelper()
    expect(bundled).not.toBeNull()
    copyFileSync(bundled!, shipped)
  })

  afterAll(async () => {
    await SandboxManager.reset()
    rmSync(dir, { recursive: true, force: true })
  })

  it('fails to initialize when macosSessionHelperPath names no file', async () => {
    const missing = join(dir, 'missing', 'srt-session')
    await SandboxManager.reset()
    const err = await SandboxManager.initialize(config(missing)).catch(
      e => e as Error,
    )
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain(
      `srt-session was not found at ${missing} (macosSessionHelperPath).`,
    )
  })

  it('starts the command through the helper macosSessionHelperPath names', async () => {
    await SandboxManager.reset()
    await SandboxManager.initialize(config(shipped))
    const wrapped = await SandboxManager.wrapWithSandbox('echo via-shipped')
    expect(wrapped).toContain(`${shipped} /usr/bin/sandbox-exec`)
    const result = spawnSync(wrapped, {
      shell: true,
      encoding: 'utf8',
      timeout: 10_000,
    })
    expect(result.stdout).toBe('via-shipped\n')
  })

  // THREAT: the helper runs outside the sandbox, so one the command can
  // rewrite runs what it likes there on the next wrap.
  it.each([
    ['in an allowed write path', () => join(dir, 'work', 'srt-session')],
    [
      'through a link to an allowed write path',
      () => join(dir, 'shipped', 'link-to-work'),
    ],
  ])(
    'fails to initialize when macosSessionHelperPath names a helper %s',
    async (_, helperPath) => {
      const inWork = join(dir, 'work', 'srt-session')
      copyFileSync(shipped, inWork)
      symlinkSync(inWork, join(dir, 'shipped', 'link-to-work'))
      try {
        const helper = helperPath()
        await SandboxManager.reset()
        const err = await SandboxManager.initialize(config(helper)).catch(
          e => e as Error,
        )
        expect(err).toBeInstanceOf(Error)
        expect((err as Error).message).toContain(
          `macosSessionHelperPath names ${helper}, where a sandboxed command can write it`,
        )
      } finally {
        rmSync(inWork)
        rmSync(join(dir, 'shipped', 'link-to-work'))
      }
    },
  )

  it("refuses a wrap whose write paths reach the helper, a pattern's from the folder it starts at", async () => {
    await SandboxManager.reset()
    await SandboxManager.initialize(config(shipped))
    const err = await SandboxManager.wrapWithSandbox('true', undefined, {
      filesystem: {
        denyRead: [],
        allowWrite: [join(dir, 'ship*', 'out')],
        denyWrite: [],
      },
    }).catch(e => e as Error)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain(
      `macosSessionHelperPath names ${shipped}, where a sandboxed command can write it`,
    )
  })
})

describe.if(!isWindows)('macOS wrap: the session helper path', () => {
  // env reads an operand holding '=' as a variable to set, and would run
  // sandbox-exec without the helper.
  it("refuses a helper path that holds '='", () => {
    expect(() =>
      wrapCommandWithSandboxMacOS({
        command: 'true',
        needsNetworkRestriction: false,
        readConfig: undefined,
        writeConfig: { allowOnly: ['/tmp'], denyWithinAllow: [] },
        sessionHelperPath: '/opt/a=b/srt-session',
      }),
    ).toThrow("srt-session's path, /opt/a=b/srt-session, contains '='")
  })
})
