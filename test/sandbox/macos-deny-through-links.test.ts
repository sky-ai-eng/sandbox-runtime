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

  describe('one command that prepares the next', () => {
    /** What the second of two commands prints, each wrapped on its own. */
    const both = (first: string, second: string, rules: Rules): string => {
      run(first, rules)
      return run(second, rules)
    }

    beforeEach(() => writeFileSync(join(real, 'x'), 'safe'))

    it.each(['denyRead', 'credentialDenies'] as const)(
      'cannot remove a link that a %s entry goes through',
      list => {
        const rules = { [list]: [join(viaTmp, 'link', 'x')] }
        expect(both(`rm '${link}'`, `cat '${real}/x'`, rules)).toBe('')
        const over = `ln -s other '${root}/l'; mv -fh '${root}/l' '${link}'`
        expect(both(over, `cat '${real}/x'`, rules)).toBe('')
      },
    )

    it('cannot remove an entry that is a link, or a link further on', () => {
      const name = join(root, 'name')
      symlinkSync('link/x', name)
      const rules = { denyRead: [join(viaTmp, 'name')] }
      expect(both(`rm '${name}'`, `cat '${real}/x'`, rules)).toBe('')
      expect(both(`rm '${link}'`, `cat '${real}/x'`, rules)).toBe('')
    })

    it.each(['chmod 000', 'chmod +a "everyone deny search"'])(
      'cannot shut a directory above a link: %s',
      shut => {
        const holder = join(root, 'holder')
        mkdirSync(join(holder, 'in'), { recursive: true })
        symlinkSync(real, join(holder, 'in', 'link'))
        const entry = join(holder, 'in', 'link', 'x')
        const first = `${shut} '${holder}'`

        const read = both(first, `cat '${real}/x'`, { denyRead: [entry] })
        both(first, `echo evil > '${real}/x'`, { denyWrite: [entry] })
        spawnSync('chmod', ['-N', holder])
        spawnSync('chmod', ['755', holder])
        expect(read).toBe('')
        expect(readFileSync(join(real, 'x'), 'utf8')).toBe('safe')
      },
    )

    it('gains nothing by shutting the directory of a denied file', () => {
      const first = `chmod 000 '${real}'`
      const file = join(viaTmp, 'real', 'x')
      const open = `chmod 755 '${real}'`
      const read = both(first, `${open}; cat '${file}'`, { denyRead: [file] })
      expect(read).toBe('')
      both(first, `${open}; echo evil > '${file}'`, { denyWrite: [file] })
      spawnSync('chmod', ['755', real])
      expect(readFileSync(file, 'utf8')).toBe('safe')
    })

    it.each([true, false])(
      'cannot turn a link that leads through d/../real, d there: %p',
      isThere => {
        const through = join(root, 'through')
        if (isThere) mkdirSync(join(root, 'd'))
        symlinkSync('d/../real', through)
        const first = `cd '${root}'; rmdir d; mkdir -p evil/sub evil/real
          ln -s evil/sub d; echo evil > evil/real/x`

        const rules = { denyRead: [join(through, 'x')] }
        expect(both(first, `cat '${real}/x'`, rules)).toBe('')
        run(first, { denyWrite: [join(through, 'x')] })
        // With no `d` the link leads nowhere, and has to stay so.
        expect(existsSync(join(through, 'x'))).toBe(isThere)
        expect(readFileSync(join(real, 'x'), 'utf8')).toBe('safe')
      },
    )

    it('can still use what is beside the link', () => {
      const other = join(root, 'other')
      mkdirSync(other)
      const command = `cat '${link}/y'; chmod 700 '${other}' &&
        echo x > '${root}/new' && rm '${root}/new' && rmdir '${other}'`
      writeFileSync(join(real, 'y'), 'open')
      const rules = { denyRead: [join(link, 'x')] }
      expect(run(command, rules)).toBe('open')
      expect(existsSync(other)).toBe(false)
    })
  })

  it('holds for a link to a link, spelled with a slash at its end', () => {
    const file = join(root, 'file')
    const entry = join(root, 'entry')
    writeFileSync(file, 'secret\n')
    symlinkSync('file', join(root, 'to-file'))
    symlinkSync('to-file/', entry)
    // macOS 26 opens nothing at `entry`, and macOS 15 the file.
    expect(run(`cat '${entry}'`)).toBe(existsSync(entry) ? 'secret\n' : '')

    expect(run(`cat '${entry}'`, { denyRead: [entry] })).toBe('')
    expect(run(`cat '${file}'`, { denyRead: [entry] })).toBe('')
    expect(canWrite(file, { denyWrite: [entry] })).toBe(false)
  })

  it('keeps an entry that another, through a link, would fold onto', () => {
    // `y/../z` in the place of `z`: five names with the leaf `z` make a group.
    mkdirSync(join(root, 'q', 't'), { recursive: true })
    symlinkSync('q/t', join(root, 'y'))
    symlinkSync('y/../z', join(root, 'l'))
    writeFileSync(join(root, 'z'), 'safe')
    const grouped = ['a', 'b', 'c', 'e'].map(name => join(root, 'y', name, 'z'))
    run(`echo evil > '${root}/z'`, {
      denyWrite: [join(root, 'z'), ...grouped, join(root, 'l')],
    })
    expect(readFileSync(join(root, 'z'), 'utf8')).toBe('safe')
  })

  it('keeps a link that leads nowhere from leading somewhere', () => {
    writeFileSync(join(root, 'file'), '')
    writeFileSync(join(real, 'x'), 'safe')
    symlinkSync('file/../real', join(root, 'broken'))
    symlinkSync('loop', join(root, 'loop'))
    const rules = {
      denyWrite: [join(root, 'broken', 'x'), join(root, 'loop', 'x')],
    }
    run(`cd '${root}'; rm file && mkdir file; ln -sfn real loop`, rules)
    run(`cd '${root}'; echo evil > broken/x; echo evil > loop/x`, rules)
    expect(readFileSync(join(real, 'x'), 'utf8')).toBe('safe')
  })

  it.each(['file/', 'file/.'])(
    'keeps the file in place that stops a link to %s',
    target => {
      const [file, entry] = [join(root, 'file'), join(root, 'entry')]
      writeFileSync(file, '')
      symlinkSync(target, entry)

      run(`rm '${file}' && mkdir '${file}' && echo evil > '${entry}/x'`, {
        denyWrite: [entry],
      })
      expect(existsSync(join(entry, 'x'))).toBe(false)
    },
  )

  it('fails the wrap where it cannot tell what a deny leads to', () => {
    symlinkSync('n'.repeat(300), join(root, 'broken'))
    const denied = join(root, 'broken', 'x')
    for (const rules of [{ denyRead: [denied] }, { denyWrite: [denied] }]) {
      expect(() => run('true', rules)).toThrow(
        `Cannot deny access to ${denied}: where it leads cannot be told`,
      )
    }
  })

  it('names each path once, whatever links lead to it', () => {
    const denied = join(viaTmp, 'a', 'x')
    const profile = wrapCommandWithSandboxMacOS({
      command: 'true',
      needsNetworkRestriction: false,
      readConfig: { denyOnly: [denied] },
      writeConfig: undefined,
    })
    expect(profile).toContain(`(subpath "${join(root, 'a', 'x')}")`)
    expect(profile).not.toContain(`"${denied}"`)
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

        for (const name of ['a', 'nested/e']) {
          const at = join(real, 'modules', name)
          run(`mv '${at}' '${root}/r'; echo x > '${root}/r/hooks/x'; \
            mv '${root}/r' '${at}'`)
          expect(existsSync(join(at, 'hooks', 'x'))).toBe(false)
        }
      },
      20_000,
    )

    it.each([
      ['found by the scan', false],
      ['protected by pattern, with too much to scan', true],
    ])(
      'are protected where .git/modules is a link: %s',
      (_, tooMuch) => {
        mkdirSync(join(project, '.git'))
        const modules = join('.git', 'modules')
        symlinkSync(real, join(project, modules))
        mkdirSync(join(real, 'a', 'hooks'), { recursive: true })
        writeFileSync(join(real, 'a', 'config'), '')
        if (tooMuch) floodPastMacScan(project)

        const hook = join(modules, 'a', 'hooks', 'x')
        expect(canWrite(hook, {})).toBe(false)
        run(`rm ${modules}`)
        expect(canWrite(hook, {})).toBe(false)
      },
      20_000,
    )

    it.each(['.git', 'nested/.git'])(
      'are protected where %s/modules is a link into a directory shut first',
      git => {
        const outer = join(root, 'outer')
        const repository = join(outer, 'in', 'modules', 'a')
        mkdirSync(join(project, git), { recursive: true })
        mkdirSync(join(repository, 'hooks'), { recursive: true })
        writeFileSync(join(repository, 'config'), '')
        symlinkSync(join(outer, 'in', 'modules'), join(project, git, 'modules'))

        run(`chmod 000 '${outer}'`)
        run(`chmod 755 '${outer}'; echo x > '${repository}/hooks/x'`)
        spawnSync('chmod', ['755', outer])
        expect(existsSync(join(repository, 'hooks', 'x'))).toBe(false)
      },
    )

    it('leave the next command working when .git/modules leads nowhere', () => {
      mkdirSync(join(project, '.git'))
      writeFileSync(join(project, 'file'), '')
      run('ln -s ../file/../x .git/modules')
      expect(run('echo works', {})).toContain('works')
    })

    it.each(['modules/a', 'modules', '.'])(
      "are protected after a command shuts the linked .git's %s",
      shut => {
        symlinkSync('../real', join(project, '.git'))
        mkdirSync(join(real, 'modules', 'a', 'hooks'), { recursive: true })
        writeFileSync(join(real, 'modules', 'a', 'config'), '')

        run(`chmod 000 .git/${shut}`)
        run(`chmod 755 .git/${shut}; echo x > .git/modules/a/hooks/x`)
        spawnSync('chmod', ['755', join(real, shut)])
        expect(existsSync(join(real, 'modules', 'a', 'hooks', 'x'))).toBe(false)
      },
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
