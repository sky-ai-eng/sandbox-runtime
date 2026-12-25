import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createViolationLogReader,
  type LoggedDenial,
} from '../../src/sandbox/macos-violation-log.js'
import { startMacOSSandboxLogMonitor } from '../../src/sandbox/macos-sandbox-utils.js'
import { SandboxManager } from '../../src/sandbox/sandbox-manager.js'
import {
  decodeSandboxedCommand,
  encodeSandboxedCommand,
} from '../../src/sandbox/sandbox-utils.js'
import { isMacOS } from '../helpers/platform.js'

const SUFFIX = '_k3j9x2_SBX'

const tagFor = (command: string, suffix = SUFFIX): string =>
  `CMD64_${encodeSandboxedCommand(command)}_END_${suffix}`

/** A line as `log stream --style ndjson` writes one, less the unread keys. */
const eventLine = (denial: string, tag: string): string =>
  JSON.stringify({
    eventType: 'logEvent',
    processImagePath: '/kernel',
    eventMessage: `Sandbox: ${denial}\n${tag}`,
  }) + '\n'

/** What a reader given `chunks` reports, as [command, denial] pairs. */
function read(...chunks: (string | Buffer)[]): [string, string][] {
  const denials: LoggedDenial[] = []
  const reader = createViolationLogReader(SUFFIX, d => denials.push(d))
  for (const chunk of chunks) reader(Buffer.from(chunk))
  return denials.map(d => [
    decodeSandboxedCommand(d.encodedCommand ?? ''),
    d.details,
  ])
}

describe('the macOS violation log reader', () => {
  const one = 'touch(11) deny(1) file-write-create /private/etc/one'
  const two = 'cat(12) deny(1) file-read-data /private/etc/two'

  it('reports every denial in a chunk, each with its own command', () => {
    expect(
      read(
        eventLine(one, tagFor('first command')) +
          eventLine(two, tagFor('second command')),
      ),
    ).toEqual([
      ['first command', one],
      ['second command', two],
    ])
  })

  it('reports a denial split across two chunks, wherever the split falls', () => {
    const denial = 'touch(11) deny(1) file-write-create /private/etc/漢字'
    const line = Buffer.from(eventLine(denial, tagFor('split')))
    for (let at = 0; at <= line.length; at++) {
      expect(read(line.subarray(0, at), line.subarray(at))).toEqual([
        ['split', denial],
      ])
    }
  })

  it('takes the tag from the end of the message, not from a denied path', () => {
    const denial = `touch(11) deny(1) file-write-create /tmp/a\n${tagFor('someone else')}\nb`
    expect(read(eventLine(denial, tagFor('the writer')))).toEqual([
      ['the writer', denial],
    ])
  })

  it('reads a path that holds a Unicode line separator', () => {
    const denial = 'touch(11) deny(1) file-write-create /tmp/a\u2028b'
    expect(read(eventLine(denial, tagFor('separator')))).toEqual([
      ['separator', denial],
    ])
  })

  it('passes over what is not a denial of this session', () => {
    expect(
      read(
        `Filtering the log data using "composedMessage ENDSWITH[cd] "${SUFFIX}""\n`,
        '\nnull\n{"eventType":"logEvent"}\n',
        eventLine(one, tagFor('another session', '_other_SBX')),
        eventLine(two, tagFor('ours')),
      ),
    ).toEqual([['ours', two]])
  })
})

describe.if(isMacOS)('the macOS violation monitor, on the live log', () => {
  let outside: string

  const violationsOf = (commandId: string): string[] =>
    SandboxManager.getSandboxViolationStore()
      .getViolationsForCommand(commandId)
      .map(v => v.line)

  async function runDenied(
    commandId: string,
    script: string,
    edit = (wrapped: string): string => wrapped,
  ): Promise<string> {
    const wrapped = await SandboxManager.wrapWithSandbox(
      script,
      undefined,
      undefined,
      undefined,
      { commandId },
    )
    let out = ''
    await new Promise<void>((resolve, reject) => {
      const child = spawn(edit(wrapped), { shell: true, stdio: 'pipe' })
      child.stdout.on('data', d => (out += String(d)))
      child.stderr.on('data', d => (out += String(d)))
      child.on('error', reject).on('exit', () => resolve())
    })
    return out
  }

  async function until(done: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + 10_000
    while (!done()) {
      if (Date.now() > deadline) throw new Error(`timed out: ${what}`)
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }

  // `log stream` reports nothing logged before it attached, and does not say
  // when it has.
  async function untilAttached(seen: () => boolean): Promise<void> {
    for (let i = 0; i < 40 && !seen(); i++) {
      await runDenied('attached', `: > '${outside}/attached-${i}'`)
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    expect(seen()).toBe(true)
  }

  beforeAll(async () => {
    outside = realpathSync(mkdtempSync(join(tmpdir(), 'srt-violation-log-')))
    await SandboxManager.initialize(
      {
        network: { allowedDomains: [], deniedDomains: [] },
        filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
      },
      undefined,
      true,
    )
    await untilAttached(() => violationsOf('attached').length > 0)
  }, 30_000)

  afterAll(async () => {
    await SandboxManager.reset()
    rmSync(outside, { recursive: true, force: true })
  })

  it('stores every denial of commands that run at once, under its own command', async () => {
    const commands = ['left', 'right']
    const numbers = Array.from({ length: 15 }, (_, i) => i)
    await Promise.all(
      commands.map(id =>
        runDenied(
          id,
          `for i in ${numbers.join(' ')}; do : > "${outside}/${id}-$i."; done`,
        ),
      ),
    )

    const missing = (id: string): number[] =>
      numbers.filter(
        i => !violationsOf(id).some(l => l.endsWith(`${outside}/${id}-${i}.`)),
      )
    await until(
      () => commands.every(id => missing(id).length === 0),
      'every denied write in the store',
    )
    expect(violationsOf('left').join('\n')).not.toContain(`${outside}/right-`)
    expect(violationsOf('right').join('\n')).not.toContain(`${outside}/left-`)
  }, 20_000)

  it('does not let a denied path name another command', async () => {
    const forged = `CMD64_${encodeSandboxedCommand('victim')}_END_x`
    await runDenied('forger', `: > '${outside}/a\n${forged}'`)
    await until(
      () => violationsOf('forger').some(l => l.includes(forged)),
      'the denial under the command that caused it',
    )
    expect(violationsOf('victim')).toEqual([])
  }, 20_000)

  it('keeps the denial of a command that then starts more processes than the store holds', async () => {
    await runDenied(
      'busy',
      `: > '${outside}/first'; for i in $(seq 1 120); do /usr/bin/true & done; wait`,
    )
    // Logged after everything `busy` was denied.
    await runDenied('after', `: > '${outside}/after'`)
    await until(
      () => violationsOf('after').some(l => l.endsWith('/after')),
      'the denial of the command that ran last',
    )
    expect(violationsOf('busy').filter(l => l.endsWith('/first'))).toHaveLength(
      1,
    )
  }, 20_000)

  // `df` is refused vfs.disk-space, and `ifconfig` net.link.addr.
  it('leaves out reads that programs are refused over and over', async () => {
    await runDenied('reader', `df /; ifconfig; : > '${outside}/read'`)
    await until(
      () => violationsOf('reader').some(l => l.endsWith('/read')),
      'the denied write that follows the reads',
    )
    expect(
      violationsOf('reader').filter(l => l.includes('system-info')),
    ).toEqual([])
  }, 20_000)

  it('records nothing for a name lookup', async () => {
    const rule = '(allow network-outbound (control-name "com.apple.netsrc"))'
    const lookUp = async (
      id: string,
      edit?: (wrapped: string) => string,
    ): Promise<string[]> => {
      const script = `python3 -c 'import socket
try:
    socket.getaddrinfo("localhost", 80)
    print("getaddrinfo-ok")
except OSError as e:
    print("getaddrinfo-errno-" + str(e.errno))
'; : > '${outside}/${id}'`
      const out = await runDenied(id, script, edit)
      await until(
        () => violationsOf(id).some(l => l.endsWith(`/${id}`)),
        'the denied write that follows the lookup',
      )
      console.error(`DIAGNOSTIC ${id} child output:`, JSON.stringify(out))
      return violationsOf(id).filter(l => l.includes('network-outbound'))
    }
    expect(await lookUp('lookup')).toEqual([])
    // The same lookup is recorded when the profile lacks the rule. Its
    // violation is logged before the write that follows it, but the log
    // stream can deliver the two out of order, so the write showing up does
    // not mean this one already has; wait for it on its own.
    const id = 'refused-lookup'
    await lookUp(id, wrapped => {
      expect(wrapped).toContain(rule)
      return wrapped.replace(rule, '')
    })
    try {
      await until(
        () => violationsOf(id).some(l => l.includes('network-outbound')),
        'the network-outbound violation from the refused lookup',
      )
    } catch (e) {
      console.error(
        `DIAGNOSTIC all violations for ${id}:`,
        JSON.stringify(violationsOf(id)),
      )
      throw e
    }
    const refused = violationsOf(id).filter(l => l.includes('network-outbound'))
    expect(refused.join('\n')).toMatch(/deny\(1\) network-outbound$/m)
  }, 45_000)

  it('records a denied write to a file named like such a read', async () => {
    const names = [
      'system-info vfs.disk-space',
      'a(1) deny(1) system-info net.link.addr',
      'mDNSResponder',
      'sysctl-read kern.iossupportversion',
    ]
    await runDenied(
      'named',
      names.map(name => `: > '${outside}/${name}'`).join('; '),
    )
    await until(
      () =>
        names.every(name =>
          violationsOf('named').some(l => l.endsWith(`${outside}/${name}`)),
        ),
      'every denied write in the store',
    )
  }, 20_000)

  it('runs the log of macOS, not one that is first on PATH', async () => {
    const planted = join(outside, 'planted')
    const ran = join(outside, 'planted-log-ran')
    mkdirSync(planted)
    writeFileSync(join(planted, 'log'), `#!/bin/sh\n: > '${ran}'\n`, {
      mode: 0o755,
    })
    const reported: string[] = []
    const path = process.env.PATH
    process.env.PATH = `${planted}:${path}`
    let stop: () => void
    try {
      stop = startMacOSSandboxLogMonitor(
        v => reported.push(v.line),
        undefined,
        key => key,
      )
    } finally {
      process.env.PATH = path
    }
    try {
      await untilAttached(() => reported.length > 0)
    } finally {
      stop()
    }
    expect(existsSync(ran)).toBe(false)
  }, 30_000)
})
