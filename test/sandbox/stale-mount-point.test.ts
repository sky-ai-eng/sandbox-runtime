import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import * as fs from 'fs'
import * as os from 'node:os'
import { tmpdir } from 'node:os'
import {
  wrapCommandWithSandboxLinux,
  cleanupBwrapMountPoints,
} from '../../src/sandbox/linux-sandbox-utils.js'
import { SandboxManager } from '../../src/sandbox/sandbox-manager.js'
import { isLinux } from '../helpers/platform.js'
import { countMounts, lastMountAt } from '../helpers/bwrap-argv.js'
import {
  bwrapCanNamespace,
  bwrapCanNamespaceNetwork,
} from '../helpers/bwrap-namespace.js'

/** Echoed first by every command that runs for real, so an assertion about
 *  what the command did cannot pass on a sandbox that never started. */
const BOOTED = 'BOOTED'

function run(
  command: string,
  cwd?: string,
): { status: number | null; stdout: string } {
  const r = spawnSync(command, {
    shell: true,
    encoding: 'utf8',
    timeout: 15000,
    cwd,
  })
  return { status: r.status, stdout: `${r.stdout}${r.stderr}` }
}

/**
 * A denyWrite path that does not exist gets `--ro-bind /dev/null <path>`, and
 * bwrap creates the mount point for it on the host: an empty file, mode 0444.
 * The wrapping process removes it after the command, from a set it keeps in
 * memory. A file that only looks like one is not in that set, and is not the
 * process's to remove: it may be the caller's own, or the mount point of
 * another process's sandbox that is still running, whose deny goes with it.
 */
describe.if(isLinux)('A file at a write-deny path', () => {
  const BWRAP_CAN_NAMESPACE = bwrapCanNamespace()
  let BASE: string
  let AREA: string // allowed write area
  let LOCK: string // the denyWrite path

  beforeEach(() => {
    BASE = realpathSync(mkdtempSync(join(tmpdir(), 'stale-mount-point-')))
    AREA = join(BASE, 'area')
    LOCK = join(AREA, 'repo', '.git', 'config.lock')
    mkdirSync(join(AREA, 'repo', '.git'), { recursive: true })
  })

  afterEach(() => {
    cleanupBwrapMountPoints({ force: true })
    rmSync(BASE, { recursive: true, force: true })
  })

  async function wrap(command = 'true'): Promise<string> {
    return wrapCommandWithSandboxLinux({
      command,
      needsNetworkRestriction: false,
      readConfig: { denyOnly: [] },
      writeConfig: { allowOnly: [AREA], denyWithinAllow: [LOCK] },
    })
  }

  // The chmod, so that it is the bind that refuses and not the file's mode.
  const WRITE = (): string =>
    `echo ${BOOTED}; chmod u+w ${LOCK}; echo x >> ${LOCK}; echo rc=$?`

  const FILES: Array<[string, number, string]> = [
    ['empty and read-only, like a mount point bwrap made', 0o444, ''],
    ['empty, with write bits', 0o644, ''],
    ['read-only, with content', 0o444, 'x'],
  ]

  function plant(mode: number, content: string): void {
    writeFileSync(LOCK, content)
    chmodSync(LOCK, mode)
  }

  it.each(FILES)(
    'is bound onto itself and is not among what the clean-up removes: %s',
    async (_what, mode, content) => {
      plant(mode, content)

      const command = await wrap()

      expect(lastMountAt(command, LOCK)).toBe(`--ro-bind ${LOCK} ${LOCK}`)
      expect(countMounts(command, '--ro-bind', '/dev/null', LOCK)).toBe(0)
      cleanupBwrapMountPoints()
      expect(existsSync(LOCK)).toBe(true)
      cleanupBwrapMountPoints({ force: true })
      expect(existsSync(LOCK)).toBe(true)
    },
  )

  it.if(bwrapCanNamespaceNetwork() && Bun.which('socat') !== null).each(FILES)(
    'cannot be written in the sandbox, and is as it was after the clean-up and after reset(): %s',
    async (_what, mode, content) => {
      plant(mode, content)
      await SandboxManager.initialize({
        network: { allowedDomains: [], deniedDomains: [] },
        filesystem: { denyRead: [], allowWrite: [AREA], denyWrite: [LOCK] },
      })
      try {
        const write = run(await SandboxManager.wrapWithSandbox(WRITE()))
        expect(write.stdout).toContain(BOOTED)
        expect(write.stdout).toMatch(/rc=[1-9]/)
        SandboxManager.cleanupAfterCommand()
        expect(readFileSync(LOCK, 'utf8')).toBe(content)
      } finally {
        await SandboxManager.reset()
      }
      expect(readFileSync(LOCK, 'utf8')).toBe(content)
      expect(lstatSync(LOCK).mode & 0o777).toBe(mode)
    },
  )

  it.if(BWRAP_CAN_NAMESPACE)(
    'is removed when this process had it made, though a later wrap found it there',
    async () => {
      expect(run(await wrap(`echo ${BOOTED}`)).stdout).toContain(BOOTED)
      expect(existsSync(LOCK)).toBe(true)

      expect(lastMountAt(await wrap(), LOCK)).toBe(`--ro-bind ${LOCK} ${LOCK}`)

      cleanupBwrapMountPoints()
      // Unlinking it now would detach the second sandbox's bind.
      expect(existsSync(LOCK)).toBe(true)
      cleanupBwrapMountPoints()
      expect(existsSync(LOCK)).toBe(false)
    },
  )

  // A real leftover, not a hand-made one: a process wraps a command against
  // the absent path, runs it, and is killed before it can clean up.
  it.if(BWRAP_CAN_NAMESPACE)(
    'stays when a killed process left it, and the next command starts with the path still denied',
    async () => {
      const script = join(BASE, 'killed-wrapper.ts')
      writeFileSync(
        script,
        [
          `import { spawnSync } from 'node:child_process'`,
          `import { wrapCommandWithSandboxLinux } from ${JSON.stringify(
            join(import.meta.dir, '../../src/sandbox/linux-sandbox-utils.ts'),
          )}`,
          `const command = await wrapCommandWithSandboxLinux({`,
          `  command: 'true',`,
          `  needsNetworkRestriction: false,`,
          `  readConfig: { denyOnly: [] },`,
          `  writeConfig: { allowOnly: [${JSON.stringify(AREA)}], denyWithinAllow: [${JSON.stringify(LOCK)}] },`,
          `})`,
          `const r = spawnSync(command, { shell: true, timeout: 15000 })`,
          `if (r.status !== 0) process.exit(3)`,
          `process.kill(process.pid, 'SIGKILL')`,
        ].join('\n'),
      )
      const killed = spawnSync(process.execPath, [script], {
        encoding: 'utf8',
        timeout: 30000,
      })
      expect(killed.signal).toBe('SIGKILL')
      expect(lstatSync(LOCK).isFile()).toBe(true)

      const command = await wrap(WRITE())
      expect(lastMountAt(command, LOCK)).toBe(`--ro-bind ${LOCK} ${LOCK}`)
      const after = run(command)
      expect(after.stdout).toContain(BOOTED)
      expect(after.stdout).toMatch(/rc=[1-9]/)
      cleanupBwrapMountPoints()
      expect(lstatSync(LOCK).size).toBe(0)
    },
  )
})

/**
 * A denyWrite path whose first MISSING component is an intermediate directory
 * is blocked by mounting a read-only empty directory over that component.
 */
describe.if(isLinux)(
  'Mount points for deny paths that do not exist yet',
  () => {
    const BWRAP_CAN_NAMESPACE = bwrapCanNamespace()
    let BASE: string
    let AREA: string // allowed write area
    let PROJ: string // a project with no .claude/, so two mandatory denies
    //                  (.claude/commands, .claude/agents) are absent under it
    let DOT_CLAUDE: string // the destination both of them land on

    const savedCwd = process.cwd()
    const SENTINEL = 'srt-524-written-through-the-source'

    beforeEach(() => {
      cleanupBwrapMountPoints({ force: true })
      BASE = realpathSync(mkdtempSync(join(tmpdir(), 'deny-placeholder-')))
      AREA = join(BASE, 'area')
      PROJ = join(AREA, 'proj')
      DOT_CLAUDE = join(PROJ, '.claude')
      mkdirSync(PROJ, { recursive: true })
      process.chdir(PROJ)
    })

    afterEach(() => {
      process.chdir(savedCwd)
      cleanupBwrapMountPoints({ force: true })
      // Takes away whatever a test planted under BASE, impostors included.
      rmSync(BASE, { recursive: true, force: true })
    })

    async function wrap(
      denyPaths: string[] = [],
      command = 'echo hello',
    ): Promise<string> {
      return wrapCommandWithSandboxLinux({
        command,
        needsNetworkRestriction: false,
        readConfig: { denyOnly: [] },
        writeConfig: { allowOnly: [AREA], denyWithinAllow: denyPaths },
      })
    }

    it('covers a missing directory with an empty one that is not on the host', async () => {
      // THREAT: what another sandbox writes into a directory on the host would
      // be in this one's .claude/.
      const command = await wrap()
      expect(lastMountAt(command, DOT_CLAUDE)).toBe(`--tmpfs ${DOT_CLAUDE}`)
      expect(countMounts(command, '--tmpfs', DOT_CLAUDE)).toBe(1)
      expect(command).toContain(
        `--tmpfs ${DOT_CLAUDE} --remount-ro ${DOT_CLAUDE} `,
      )
    })

    it.skipIf(!BWRAP_CAN_NAMESPACE)(
      'keeps that directory empty, whatever a command inside or a program beside it does',
      async () => {
        const inside = await wrap(
          [],
          `echo ${BOOTED}; exec 2>/dev/null
           until [ -e go ]; do sleep 0.05; done
           mkdir .claude/commands; echo ${SENTINEL} > .claude/x
           mount -o remount,rw .claude; umount .claude
           mv .claude aside; rmdir .claude
           echo "holds: $(ls -A .claude)."`,
        )
        const attempt = run(
          `( until [ -d .claude ]; do sleep 0.05; done
             mkdir .claude/commands; echo ${SENTINEL} > .claude/commands/x.md
             touch go ) & ${inside}; wait`,
          PROJ,
        )

        expect(attempt.stdout).toBe(`${BOOTED}\nholds: .\n`)
        expect(readFileSync(join(DOT_CLAUDE, 'commands', 'x.md'), 'utf8')).toBe(
          `${SENTINEL}\n`,
        )
        expect(readdirSync(DOT_CLAUDE)).toEqual(['commands'])
      },
    )

    it('emits one placeholder per destination, as a directory when the kinds collide', async () => {
      // denyWrite names the missing <cwd>/.claude itself, which asks for a
      // /dev/null placeholder, while the mandatory <cwd>/.claude/commands asks
      // for a directory at the same destination.
      const command = await wrap([DOT_CLAUDE])

      // One mount of the directory form, and no /dev/null one anywhere: the
      // last mount at the destination being the directory form is not on its
      // own enough, an earlier /dev/null bind there is the abort.
      expect(countMounts(command, '--tmpfs', DOT_CLAUDE)).toBe(1)
      expect(countMounts(command, '--ro-bind', '/dev/null', DOT_CLAUDE)).toBe(0)
    })

    it.skipIf(!BWRAP_CAN_NAMESPACE)(
      'starts the sandbox when a deny and a mandatory deny share one missing component',
      async () => {
        // Two binds at one destination made bwrap refuse to start with
        // "Can't mkdir <dest>: Not a directory".
        const started = run(await wrap([DOT_CLAUDE], `echo ${BOOTED}`), PROJ)
        expect(started.stdout).not.toMatch(/Not a directory/)
        expect(started.status).toBe(0)
        expect(started.stdout).toContain(BOOTED)

        // That run left the mount point on the host. Without taking it away
        // the next wrap sees an existing path and emits no placeholder at all,
        // so the deny below would not be the one this test is about.
        cleanupBwrapMountPoints({ force: true })
        expect(existsSync(DOT_CLAUDE)).toBe(false)

        const denyCommand = await wrap(
          [DOT_CLAUDE],
          `echo ${BOOTED}; mkdir -p ${join(DOT_CLAUDE, 'commands')}; echo rc=$?`,
        )
        expect(countMounts(denyCommand, '--tmpfs', DOT_CLAUDE)).toBe(1)

        // The deny still holds, and nothing is left on the host.
        const denied = run(denyCommand, PROJ)
        expect(denied.stdout).toContain(BOOTED)
        expect(denied.stdout).toMatch(/rc=[1-9]/)
        cleanupBwrapMountPoints({ force: true })
        expect(existsSync(DOT_CLAUDE)).toBe(false)
      },
    )

    describe('that open as an empty file, in the home directory', () => {
      let home: ReturnType<typeof spyOn>
      let BASHRC: string

      beforeEach(() => {
        // Bun reads HOME once, at start.
        home = spyOn(os, 'homedir').mockReturnValue(PROJ)
        BASHRC = join(PROJ, '.bashrc')
      })

      afterEach(() => {
        home.mockRestore()
      })

      // Not one file for all of them, which another sandbox could write into.
      it('are each bound over themselves, and go afterward', async () => {
        for (const _ of ['first', 'beside it']) {
          const command = await wrap()
          for (const dest of [BASHRC, join(PROJ, '.gitconfig')]) {
            expect(lastMountAt(command, dest)).toBe(`--ro-bind ${dest} ${dest}`)
            expect(countMounts(command, '--ro-bind', '/dev/null', dest)).toBe(0)
            expect(lstatSync(dest).mode & 0o777).toBe(0o444)
          }
        }

        cleanupBwrapMountPoints({ force: true })
        expect(readdirSync(PROJ)).toEqual([])
      })

      // THREAT: what a program on the host writes into the mount point would
      // otherwise be read in the sandbox, whatever denyRead says.
      it('are covered with /dev/null where denyRead names the file', async () => {
        const GITCONFIG = join(PROJ, '.gitconfig')
        const link = join(BASE, 'link')
        symlinkSync(PROJ, link)
        const command = await wrapCommandWithSandboxLinux({
          command: `until [ -e go ]; do sleep 0.05; done
                    cat .gitconfig .bashrc; echo rc=$?`,
          needsNetworkRestriction: false,
          readConfig: { denyOnly: [GITCONFIG, join(link, '.bashrc')] },
          writeConfig: { allowOnly: [AREA], denyWithinAllow: [] },
        })
        const PROFILE = join(PROJ, '.profile')
        expect(lastMountAt(command, PROFILE)).toBe(
          `--ro-bind ${PROFILE} ${PROFILE}`,
        )
        for (const dest of [GITCONFIG, BASHRC]) {
          expect(lastMountAt(command, dest)).toBe(`--ro-bind /dev/null ${dest}`)
        }

        if (!BWRAP_CAN_NAMESPACE) return
        const attempt = run(
          `( until [ -e .gitconfig ] && [ -e .bashrc ]; do sleep 0.05; done
             chmod 600 .gitconfig .bashrc
             echo ${SENTINEL} | tee .gitconfig > .bashrc; touch go ) & ${command}; wait`,
          PROJ,
        )
        expect(readFileSync(GITCONFIG, 'utf8')).toBe(`${SENTINEL}\n`)
        expect(attempt.stdout).toContain('rc=1')
        expect(attempt.stdout).not.toContain(SENTINEL)
      })

      it.each([
        [
          'the file cannot be made',
          (): never => {
            throw Object.assign(new Error('refused'), { code: 'EACCES' })
          },
        ],
        // THREAT: the bind would show the file the link leads to.
        [
          'a command still running put a link there',
          (open: () => number): number => {
            writeFileSync(join(BASE, 'secret'), SENTINEL)
            symlinkSync(join(BASE, 'secret'), BASHRC)
            return open()
          },
        ],
      ])('are covered with /dev/null where %s', async (_what, instead) => {
        const { openSync } = fs
        const opening = spyOn(fs, 'openSync').mockImplementation(((
          ...args: Parameters<typeof openSync>
        ) =>
          args[0] === BASHRC && args[1] === 'wx'
            ? instead(() => openSync(...args))
            : openSync(...args)) as typeof openSync)
        try {
          const command = await wrap()
          expect(lastMountAt(command, BASHRC)).toBe(
            `--ro-bind /dev/null ${BASHRC}`,
          )
        } finally {
          opening.mockRestore()
        }
      })
    })
  },
)
