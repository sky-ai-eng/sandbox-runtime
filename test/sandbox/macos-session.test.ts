import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { wrapCommandWithSandboxMacOS } from '../../src/sandbox/macos-sandbox-utils.js'
import { quote } from '../../src/utils/shell-quote.js'
import { isMacOS } from '../helpers/platform.js'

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
      intr: [
        '/bin/sh',
        '-c',
        'trap "echo got INT; exit 4" INT; echo ready; sleep 30 & wait',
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
      'ok raw mode',
      'ok terminal mode restored on exit',
      'ok terminal mode restored when the relay is killed',
    ])
  }, 180_000)
})
