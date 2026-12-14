import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { wrapCommandWithSandboxMacOS } from '../../src/sandbox/macos-sandbox-utils.js'
import type { FsWriteRestrictionConfig } from '../../src/sandbox/sandbox-schemas.js'
import { isMacOS, isWindows } from '../helpers/platform.js'

/**
 * The directories a write-deny pattern runs through, below the directory that
 * bounds it, are kept in place on macOS: a command cannot rename one out of the
 * pattern, write what the pattern denies, and rename it back, nor rename a
 * directory it filled into one's place. The first block reads the generated
 * profile and runs on every POSIX host; the second runs the profiles under
 * sandbox-exec.
 */

function writeProfile(writeConfig: FsWriteRestrictionConfig): string {
  const wrapped = wrapCommandWithSandboxMacOS({
    command: 'true',
    needsNetworkRestriction: false,
    readConfig: undefined,
    writeConfig,
  })
  return wrapped.slice(wrapped.indexOf('; File write'))
}

/** The regexes of the profile's move blocks that hold for directories only. */
function directoryPins(profile: string): RegExp[] {
  return [
    ...profile.matchAll(
      /\(require-all \(regex ("(?:[^"\\]|\\.)*")\) \(vnode-type DIRECTORY\)\)/g,
    ),
  ].map(match => new RegExp(JSON.parse(match[1]!) as string))
}

describe.if(!isWindows)(
  'macOS profile: directories a deny pattern runs through',
  () => {
    let originalCwd: string
    let cwd: string

    beforeAll(() => {
      originalCwd = process.cwd()
      cwd = realpathSync(mkdtempSync(join(tmpdir(), 'srt-pattern-dirs-')))
      process.chdir(cwd)
    })

    afterAll(() => {
      process.chdir(originalCwd)
      rmSync(cwd, { recursive: true, force: true })
    })

    const pinnedIn =
      (pins: RegExp[]) =>
      (relative: string): boolean =>
        pins.some(pin => pin.test(join(cwd, relative)))

    it('pins the directories holding each protected path below the working directory', () => {
      const pinned = pinnedIn(
        directoryPins(writeProfile({ allowOnly: [cwd], denyWithinAllow: [] })),
      )

      for (const holder of [
        '.git',
        'r/.git',
        'r/.git/hooks',
        'a/b/.git',
        'a/b/.git/hooks',
        'sub/.claude',
        'sub/.claude/commands',
        'sub/.claude/agents',
        'sub/.vscode',
        'sub/.idea',
        '.git/modules',
        '.git/modules/m',
        '.git/modules/libs',
        'r/.git/modules',
        'r/.git/modules/m',
      ]) {
        expect({ holder, pinned: pinned(holder) }).toEqual({
          holder,
          pinned: true,
        })
      }
      // What a `**` spans, and what holds no protected path, stays movable.
      for (const free of [
        'r',
        'a/b',
        'r/.git/objects',
        'r/.git-old',
        'r/x.git',
        'sub/.claude/debug',
        '.git/modules/m/objects',
        '.git/modules/m/modules',
        '.git/modules/m/modules/leaf',
        '.git/modules/libs/lib',
      ]) {
        expect({ free, pinned: pinned(free) }).toEqual({ free, pinned: false })
      }
    })

    it('pins the directories a denyWrite pattern runs through', () => {
      const data = join(cwd, 'data')
      const pinned = pinnedIn(
        directoryPins(
          writeProfile({
            allowOnly: [cwd],
            denyWithinAllow: [`${data}/*/secrets`, `${data}/config-*/keys/**`],
          }),
        ),
      )

      for (const holder of [
        'data/app',
        'data/config-a',
        'data/config-a/keys',
      ]) {
        expect({ holder, pinned: pinned(holder) }).toEqual({
          holder,
          pinned: true,
        })
      }
      for (const free of [
        'data/app/other',
        'data/config-a/other',
        'data/a/b',
      ]) {
        expect({ free, pinned: pinned(free) }).toEqual({ free, pinned: false })
      }
    })

    it('pins nothing a ** spans in a denyWrite pattern', () => {
      const data = join(cwd, 'data')
      const pinned = pinnedIn(
        directoryPins(
          writeProfile({
            allowOnly: [cwd],
            denyWithinAllow: [`${data}/**/*/secrets`],
          }),
        ),
      )

      for (const free of ['data/a', 'data/a/b', 'data/a/b/c']) {
        expect({ free, pinned: pinned(free) }).toEqual({ free, pinned: false })
      }
    })
  },
)

describe.if(isMacOS)(
  'macOS Seatbelt: directories a deny pattern runs through',
  () => {
    const ORIGINAL = 'ORIGINAL'
    // The canonical tmpdir (/private/var/...), so the rules for paths that do
    // not exist yet match the paths Seatbelt evaluates.
    const BASE = join(
      realpathSync(tmpdir()),
      `seatbelt-pattern-dirs-${Date.now()}`,
    )
    const ALLOWED = join(BASE, 'allowed')
    const DATA = join(ALLOWED, 'data')
    const OUTSIDE = join(ALLOWED, 'outside')
    const KEY = join(DATA, 'app', 'secrets', 'key')
    const writeConfig: FsWriteRestrictionConfig = {
      allowOnly: [ALLOWED],
      denyWithinAllow: [`${DATA}/*/secrets`],
    }
    let originalCwd: string

    function run(command: string): number | null {
      const wrapped = wrapCommandWithSandboxMacOS({
        command,
        needsNetworkRestriction: false,
        readConfig: undefined,
        writeConfig,
      })
      return spawnSync(wrapped, {
        shell: true,
        encoding: 'utf8',
        timeout: 10000,
      }).status
    }

    beforeAll(() => {
      originalCwd = process.cwd()
    })

    beforeEach(() => {
      rmSync(ALLOWED, { recursive: true, force: true })
      mkdirSync(join(DATA, 'app', 'secrets'), { recursive: true })
      mkdirSync(OUTSIDE, { recursive: true })
      writeFileSync(KEY, ORIGINAL)
      // The mandatory denies are anchored at the working directory.
      process.chdir(ALLOWED)
    })

    afterAll(() => {
      process.chdir(originalCwd)
      rmSync(BASE, { recursive: true, force: true })
    })

    it('keeps a directory the pattern runs through from being moved out of it', () => {
      const moved = join(OUTSIDE, 'app')

      const status = run(
        `mv '${join(DATA, 'app')}' '${moved}' && echo x > '${moved}/secrets/key' && mv '${moved}' '${join(DATA, 'app')}'`,
      )

      expect(status).not.toBe(0)
      expect(existsSync(moved)).toBe(false)
      expect(readFileSync(KEY, 'utf8')).toBe(ORIGINAL)
    })

    it('keeps a directory from being moved into the place of one', () => {
      // Filled outside the sandbox, so that the move is what is refused.
      const filled = join(OUTSIDE, 'new')
      mkdirSync(join(filled, 'secrets'), { recursive: true })
      writeFileSync(join(filled, 'secrets', 'key'), 'x')

      const status = run(`mv '${filled}' '${join(DATA, 'new')}'`)

      expect(status).not.toBe(0)
      expect(existsSync(join(DATA, 'new'))).toBe(false)
    })

    it('still writes, renames, and removes files beside and inside those directories', () => {
      const status = run(
        [
          `echo hi > '${DATA}/notes'`,
          `mv '${DATA}/notes' '${DATA}/notes2'`,
          `rm '${DATA}/notes2'`,
          `echo hi > '${DATA}/app/readme'`,
          `mv '${DATA}/app/readme' '${DATA}/app/readme2'`,
        ].join(' && '),
      )

      expect(status).toBe(0)
      expect(readFileSync(join(DATA, 'app', 'readme2'), 'utf8').trim()).toBe(
        'hi',
      )
    })

    it('keeps a .git from being moved into the place of one in a directory that has none', () => {
      mkdirSync(join(ALLOWED, 'plain'))
      mkdirSync(join(ALLOWED, 'gitdir', 'hooks'), { recursive: true })
      writeFileSync(join(ALLOWED, 'gitdir', 'hooks', 'pre-commit'), 'x')

      const status = run(`mv gitdir plain/.git`)

      expect(status).not.toBe(0)
      expect(existsSync(join(ALLOWED, 'plain', '.git'))).toBe(false)
    })

    it('refuses making a directory the patterns run through, and makes any other', () => {
      mkdirSync(join(ALLOWED, 'plain'))

      for (const dir of [
        'plain/.git',
        'plain/.claude',
        'plain/.vscode',
        join(DATA, 'new'),
      ]) {
        expect({ dir, status: run(`mkdir '${dir}'`) }).not.toEqual({
          dir,
          status: 0,
        })
        expect(existsSync(resolve(ALLOWED, dir))).toBe(false)
      }
      expect(run(`mkdir plain/other '${DATA}/app/other'`)).toBe(0)
    })

    it('still makes a .git that is a file', () => {
      mkdirSync(join(ALLOWED, 'worktree'))

      const status = run(`echo 'gitdir: /nonexistent' > worktree/.git`)

      expect(status).toBe(0)
      expect(existsSync(join(ALLOWED, 'worktree', '.git'))).toBe(true)
    })
  },
)
