import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import { wrapCommandWithSandboxMacOS } from '../../src/sandbox/macos-sandbox-utils.js'
import { floodPastMacScan } from '../helpers/mandatory-scan.js'
import { isMacOS } from '../helpers/platform.js'

/**
 * Seatbelt judges the path a file is really at. A deny spelled through a link
 * (every path in /tmp is one) has to hold where it leads, there or not, and
 * for as long as the command runs, whatever it does to the links.
 */
describe.if(isMacOS)('macOS: denies through links', () => {
  const cwd = process.cwd()
  /** The write root, and the same directory spelled through the link /tmp. */
  let root: string
  let viaTmp: string
  /** A directory in the write root that `<root>/link` leads to. */
  let real: string
  let link: string

  beforeEach(() => {
    root = mkdtempSync('/private/tmp/srt-deny-links-')
    viaTmp = root.slice('/private'.length)
    real = join(root, 'real')
    link = join(root, 'link')
    mkdirSync(real)
    symlinkSync(real, link)
  })

  afterEach(() => {
    process.chdir(cwd)
    rmSync(root, { recursive: true, force: true })
  })

  interface Rules {
    denyWrite?: string[]
    literalDenyWrite?: string[]
    denyRead?: string[]
    credentialDenies?: string[]
    allowRead?: string[]
  }

  function run(command: string, rules: Rules = {}): string {
    const credentials = rules.credentialDenies ?? []
    const result = spawnSync(
      wrapCommandWithSandboxMacOS({
        command,
        needsNetworkRestriction: false,
        readConfig: {
          denyOnly: [...(rules.denyRead ?? []), ...credentials],
          credentialDenyOnly: credentials,
          allowWithinDeny: rules.allowRead,
        },
        writeConfig: {
          allowOnly: [root],
          denyWithinAllow: rules.denyWrite ?? [],
          literalDenyWithinAllow: rules.literalDenyWrite,
        },
      }),
      { shell: true, encoding: 'utf8' },
    )
    return result.stdout
  }

  /** Whether a command could write `file`, making the directories above it. */
  function canWrite(file: string, rules: Rules): boolean {
    run(`mkdir -p "$(dirname '${file}')"; echo written > '${file}'`, rules)
    return existsSync(file) && readFileSync(file, 'utf8') === 'written\n'
  }

  /** Whether a command could read `file` back, having written it. */
  function canRead(file: string, rules: Rules): boolean {
    const out = run(
      `mkdir -p "$(dirname '${file}')"; echo secret > '${file}'; cat '${file}'`,
      rules,
    )
    // The write is allowed, so a refusal is the read's.
    expect(readFileSync(file, 'utf8')).toBe('secret\n')
    return out === 'secret\n'
  }

  /** Undoes a write to `name` in the root, the directories it made included. */
  const forget = (name: string): void =>
    rmSync(join(root, name.startsWith('a/') ? 'a' : name), { recursive: true })

  describe('denyWrite', () => {
    it.each([
      ['a path that is not there', 'x', 'x'],
      ['one whose directories are not there', 'a/b/x', 'a/b/x'],
      ['a pattern in a directory that is not there', 'a/*.pem', 'a/k.pem'],
      ['a pattern in a directory that is there', '*.pem', 'k.pem'],
      ['a path through a second link', 'link/x', 'link/x'],
      ['a pattern through a second link', 'link/*.pem', 'link/k.pem'],
    ])('holds in /tmp for %s', (_, entry, file) => {
      expect(canWrite(join(viaTmp, file), {})).toBe(true)
      forget(file)

      const denyWrite = [join(viaTmp, entry)]
      expect(canWrite(join(viaTmp, file), { denyWrite })).toBe(false)
    })

    it('holds for a marked name with pattern characters', () => {
      const literalDenyWrite = [join(viaTmp, '[x]*')]
      expect(canWrite(join(viaTmp, '[x]*'), { literalDenyWrite })).toBe(false)
    })

    it('holds for a file that is there', () => {
      writeFileSync(join(real, 'x'), '')
      expect(canWrite(join(link, 'x'), { denyWrite: [join(link, 'x')] })).toBe(
        false,
      )
    })

    it.each([true, false])(
      'holds for what a link names, there: %p',
      isThere => {
        const target = join(root, 'target')
        if (isThere) writeFileSync(target, '')
        symlinkSync(target, join(root, 'name'))
        const denyWrite = [join(root, 'name')]
        expect(canWrite(join(root, 'name'), { denyWrite })).toBe(false)
        expect(canWrite(target, { denyWrite })).toBe(false)
      },
    )

    it('leaves the names beside it writable', () => {
      const denyWrite = [join(viaTmp, 'x'), join(viaTmp, 'link', 'x')]
      expect(canWrite(join(viaTmp, 'xy'), { denyWrite })).toBe(true)
      expect(canWrite(join(link, 'y'), { denyWrite })).toBe(true)
    })
  })

  describe('denyRead', () => {
    it.each([
      ['a path that is not there', 'x', 'x'],
      ['one whose directories are not there', 'a/b/x', 'a/b/x'],
      ['a pattern in a directory that is not there', 'a/*.pem', 'a/k.pem'],
      ['a path through a second link', 'link/x', 'link/x'],
    ])('holds in /tmp for %s', (_, entry, name) => {
      const file = join(viaTmp, name)
      const spelled = join(viaTmp, entry)
      expect(canRead(file, {})).toBe(true)
      forget(name)
      expect(canRead(file, { denyRead: [spelled] })).toBe(false)
      forget(name)
      expect(canRead(file, { credentialDenies: [spelled] })).toBe(false)
    })

    it.each([
      ['a name', 'x/open'],
      ['a pattern', 'x/*en'],
    ])('leaves %s that allowRead opens in it readable', (_, allowed) => {
      const rules = {
        denyRead: [join(viaTmp, 'x')],
        allowRead: [join(viaTmp, allowed)],
      }
      expect(canRead(join(viaTmp, 'x', 'open'), rules)).toBe(true)
      expect(canRead(join(viaTmp, 'x', 'shut'), rules)).toBe(false)
    })
  })

  describe('a command that moves what a deny leads through', () => {
    /** A folder of the command's own in the place of `at`. */
    const replace = (at: string): string =>
      `rm '${at}'; mkdir '${at}'; echo evil > '${at}/x'`

    beforeEach(() => writeFileSync(join(real, 'x'), 'safe'))

    it('cannot put a folder in the place of the link', () => {
      for (const spelled of [link, join(viaTmp, 'link')]) {
        run(replace(link), { denyWrite: [join(spelled, 'x')] })
        expect(readFileSync(join(link, 'x'), 'utf8')).toBe('safe')
        run(replace(link), { denyWrite: [join(spelled, '*')] })
        expect(readFileSync(join(link, 'x'), 'utf8')).toBe('safe')
      }
    })

    it('cannot put one in the place of a link that the link leads to', () => {
      const first = join(root, 'first')
      symlinkSync('link', first)
      run(replace(link), { denyWrite: [join(first, 'x')] })
      expect(readFileSync(join(first, 'x'), 'utf8')).toBe('safe')
    })

    it('cannot move the folder it leads to, to write or to read there', () => {
      const away = (then: string): string =>
        `mv '${real}' '${real}2'; ${then}; mv '${real}2' '${real}'`
      run(away(`echo evil > '${real}2/x'`), { denyWrite: [join(link, 'x')] })
      expect(readFileSync(join(link, 'x'), 'utf8')).toBe('safe')

      const read = away(`cat '${real}2/x'`)
      expect(run(read)).toBe('safe')
      expect(run(read, { denyRead: [join(viaTmp, 'link', 'x')] })).toBe('')
    })
  })

  describe('the protected names of a working directory', () => {
    let project: string

    beforeEach(() => {
      project = join(root, 'project')
      mkdirSync(project)
      process.chdir(project)
    })

    it.each([
      ['.claude', 'commands/x.md'],
      ['.vscode', 'tasks.json'],
      ['.git', 'hooks/pre-commit'],
      ['.git', 'config'],
    ])('are protected where %s is a link: %s', (name, inside) => {
      symlinkSync('../link', join(project, name))
      const file = join(name, inside)
      expect(canWrite(file, {})).toBe(false)

      const folder = join(link, inside, '..')
      run(`rm '${link}'; mkdir -p '${folder}'; echo x > '${link}/${inside}'`)
      expect(existsSync(file)).toBe(false)
      expect(canWrite(join(name, 'other'), {})).toBe(name !== '.vscode')
    })

    it.each([
      ['found by the scan', false],
      ['protected by pattern, with too much to scan', true],
    ])(
      "are protected in a submodule's repository where .git is a link: %s",
      (_, tooMuch) => {
        symlinkSync('../link', join(project, '.git'))
        const names = ['a', 'b', 'c', 'd', 'nested/e']
        for (const name of names) {
          mkdirSync(join(real, 'modules', name, 'hooks'), { recursive: true })
          writeFileSync(join(real, 'modules', name, 'config'), '')
        }
        if (tooMuch) floodPastMacScan(project)

        for (const name of names) {
          const repository = join('.git', 'modules', name)
          expect(canWrite(join(repository, 'hooks', 'x'), {})).toBe(false)
          expect(canWrite(join(repository, 'config'), {})).toBe(false)
          expect(canWrite(join(repository, 'index'), {})).toBe(true)
        }

        const a = join(real, 'modules', 'a')
        run(`mv '${a}' '${root}/a'; echo x > '${root}/a/hooks/x'; \
          mv '${root}/a' '${a}'`)
        expect(existsSync(join(a, 'hooks', 'x'))).toBe(false)
      },
      20_000,
    )

    it('leave /dev/null writable where one is a link to it', () => {
      symlinkSync('/dev/null', join(project, '.mcp.json'))
      expect(run('echo x > /dev/null && echo written')).toBe('written\n')
    })

    it('leave everything else writable where one is a link to /', () => {
      symlinkSync('/', join(project, '.vscode'))
      expect(canWrite(join(root, 'x'), {})).toBe(true)
    })
  })
})
