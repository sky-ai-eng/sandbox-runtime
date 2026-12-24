import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cleanupBwrapMountPoints,
  wrapCommandWithSandboxLinux,
} from '../../src/sandbox/linux-sandbox-utils.js'
import { whichSync } from '../../src/utils/which.js'
import { isLinux } from '../helpers/platform.js'
import { bwrapCanNamespaceNetwork } from '../helpers/bwrap-namespace.js'

const has = (program: string): boolean =>
  spawnSync('which', [program]).status === 0

/**
 * The two relays inside the sandbox are started in the background. Here a
 * stand-in for socat starts them late, not at all, or without ever listening,
 * and the command's first action is to connect to both ports.
 */
describe.if(isLinux && bwrapCanNamespaceNetwork() && has('socat'))(
  'the relays listen before the command starts',
  () => {
    let dir: string
    let connectFirst: string

    beforeAll(() => {
      dir = realpathSync(mkdtempSync(join(tmpdir(), 'relays-listen-')))
      for (const socket of ['http.sock', 'socks.sock']) {
        writeFileSync(join(dir, socket), '')
      }
      connectFirst = join(dir, 'connect-first.sh')
      writeFileSync(
        connectFirst,
        'for p in 3128 1080; do\n' +
          '  (exec 3<>/dev/tcp/127.0.0.1/$p) 2>/dev/null && echo "$p up" || echo "$p refused"\n' +
          'done\n',
      )
    })

    afterAll(() => {
      cleanupBwrapMountPoints({ force: true })
      rmSync(dir, { recursive: true, force: true })
    })

    /** `shell` under the name `sh`, by which it knows to behave as one. */
    function asSh(shell: string): string {
      const link = join(dir, `as-${shell}`, 'sh')
      if (!existsSync(link)) {
        mkdirSync(join(dir, `as-${shell}`))
        symlinkSync(whichSync(shell)!, link)
      }
      return link
    }

    /** Runs `command` wrapped, with `script` standing in for socat. */
    async function run(
      script: string,
      {
        sh,
        command = `bash ${connectFirst}`,
        firstOnPath,
        uptime = '/proc/uptime',
        ...rest
      }: {
        /** The shell that is `/bin/sh` on a host with no bash to use. */
        sh?: string
        command?: string
        /** A directory put first on the PATH the sandbox starts with. */
        firstOnPath?: string
        /** The file the wait reads the time from. */
        uptime?: string
        allowAllUnixSockets?: boolean
      } = {},
    ): Promise<{ lines: string[]; ms: number }> {
      const socatPath = join(dir, 'socat-stand-in')
      writeFileSync(socatPath, `#!/bin/sh\n${script}\n`, { mode: 0o755 })
      const wrapped = await wrapCommandWithSandboxLinux({
        command,
        needsNetworkRestriction: true,
        httpSocketPath: join(dir, 'http.sock'),
        socksSocketPath: join(dir, 'socks.sock'),
        readConfig: { denyOnly: [] },
        writeConfig: { allowOnly: [dir], denyWithinAllow: [] },
        socatPath,
        ...rest,
      })
      const started = performance.now()
      const relayShell = / -- \S+bash --norc --posix -c /
      expect(wrapped).toMatch(relayShell)
      const line = wrapped
        .replace(relayShell, found => (sh ? ` -- ${asSh(sh)} -c ` : found))
        .replace(/\/proc\/uptime/g, uptime)
      const result = spawnSync(line, {
        shell: true,
        encoding: 'utf8',
        timeout: 30000,
        env: firstOnPath
          ? { ...process.env, PATH: `${firstOnPath}:${process.env.PATH}` }
          : process.env,
      })
      expect(result.stderr ?? '').not.toContain('bwrap:')
      return {
        lines: result.stdout.trim().split('\n'),
        ms: performance.now() - started,
      }
    }

    // Later than a command needs to get to its first connection, and well
    // within the wait's patience of 0.3 s.
    const late = 'sleep 0.1\nexec socat "$@"'
    // Each is /bin/sh on some distribution, or could be.
    const shells = ['bash', 'dash', 'zsh'].filter(has)
    for (const sh of shells) {
      it(`finds both relays listening when they start late, with ${sh} as sh`, async () => {
        expect((await run(late, { sh })).lines).toEqual(['3128 up', '1080 up'])
      })
    }

    for (const port of [3128, 1080]) {
      it(`waits for the relay on ${port} when it is the later one`, async () => {
        const later = `case "$1" in *:${port},*) sleep 0.15 ;; esac\nexec socat "$@"`
        expect((await run(later)).lines).toEqual(['3128 up', '1080 up'])
      })
    }

    for (const sh of shells) {
      it(`keeps waiting when the uptime gains a digit, with ${sh} as sh`, async () => {
        const uptime = join(dir, 'uptime')
        writeFileSync(uptime, '99.99 1.00\n')
        writeFileSync(`${uptime}.next`, '100.00 1.00\n')
        const later =
          'case "$1" in *:3128,*)\n' +
          `  sleep 0.1; mv ${uptime}.next ${uptime}; sleep 0.1 ;;\n` +
          'esac\nexec socat "$@"'
        expect((await run(later, { sh, uptime })).lines).toEqual([
          '3128 up',
          '1080 up',
        ])
      })
    }

    // Which family a plain TCP-LISTEN takes is socat's choice, and differs by
    // version. These two stand-ins make it, so that the socat here does not.
    it('listens on IPv4 where socat cannot on IPv6, and would', async () => {
      const noIPv6 =
        'case "$1" in TCP-LISTEN:* | TCP6-LISTEN:*) exit 1 ;; esac\nexec socat "$@"'
      expect((await run(noIPv6)).lines).toEqual(['3128 up', '1080 up'])
    })

    it.if(existsSync('/proc/net/if_inet6'))(
      'serves ::1 as well as 127.0.0.1, whatever socat would take',
      async () => {
        const { lines } = await run('exec socat -4 "$@"', {
          command:
            'for at in 127.0.0.1/3128 127.0.0.1/1080 ::1/3128 ::1/1080; do\n' +
            '  (exec 3<>/dev/tcp/$at) 2>/dev/null && echo "$at up" || echo "$at refused"\n' +
            'done',
        })
        expect(lines).toEqual([
          '127.0.0.1/3128 up',
          '127.0.0.1/1080 up',
          '::1/3128 up',
          '::1/1080 up',
        ])
      },
    )

    // There, and never listening.
    const stopped = 'kill -STOP $$'

    it('runs out of patience only with a relay that is there and never listens', async () => {
      const stuck = await run(stopped)
      expect(stuck.lines).toEqual(['3128 refused', '1080 refused'])
      // One that has exited is not waited for.
      const exited = await run('exit 1')
      expect(exited.lines).toEqual(['3128 refused', '1080 refused'])
      expect(stuck.ms - exited.ms).toBeGreaterThan(150)
      expect(stuck.ms - exited.ms).toBeLessThan(1500)
      // And the wait ends when both listen, which every shell has to see.
      for (const sh of shells) {
        const listening = await run('exec socat "$@"', { sh })
        expect(listening.lines).toEqual(['3128 up', '1080 up'])
        expect(stuck.ms - listening.ms).toBeGreaterThan(150)
      }
    })

    it('starts no program of its own, which would run before the seccomp filter is on', async () => {
      // What a wait might reach for is planted first on PATH, and the relays
      // stand still, so the wait goes on to the end of its patience.
      const planted = join(dir, 'planted')
      const marker = join(planted, 'RAN')
      mkdirSync(planted)
      for (const name of [
        'sleep',
        'cat',
        'grep',
        'sed',
        'awk',
        'cut',
        'date',
      ]) {
        writeFileSync(
          join(planted, name),
          `#!/bin/sh\necho ${name} >> ${marker}\nexit 1\n`,
          { mode: 0o755 },
        )
      }
      for (const sh of shells) {
        const { lines } = await run(stopped, {
          sh,
          command: 'echo ran',
          firstOnPath: planted,
        })
        expect(lines).toEqual(['ran'])
        expect(existsSync(marker)).toBe(false)
      }
    }, 20000)

    it('leaves no variable of its own to a command, with no seccomp helper either', async () => {
      const { lines } = await run(late, {
        command: `set | grep -c '^_srt_'; bash ${connectFirst}`,
        allowAllUnixSockets: true,
      })
      expect(lines).toEqual(['0', '3128 up', '1080 up'])
    })
  },
)
