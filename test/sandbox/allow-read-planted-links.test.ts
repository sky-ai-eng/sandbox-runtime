import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { spawnSync } from 'node:child_process'
// The namespace the library binds, so a spy on it is seen by the code under
// test.
import * as fs from 'fs'
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  forgetCommandWrites,
  linkJudge,
  noteCommandWrites,
} from '../../src/sandbox/host-programs.js'
import { wrapCommandWithSandboxLinux } from '../../src/sandbox/linux-sandbox-utils.js'
import { wrapCommandWithSandboxMacOS } from '../../src/sandbox/macos-sandbox-utils.js'
import type {
  FilesystemPathEntry,
  SandboxRuntimeConfig,
} from '../../src/sandbox/sandbox-config.js'
import { SandboxManager } from '../../src/sandbox/sandbox-manager.js'
import { wayOfAllowed } from '../../src/sandbox/sandbox-utils.js'
import { bwrapCanNamespaceNetwork } from '../helpers/bwrap-namespace.js'
import { withCapturedWarnings } from '../helpers/captured-warnings.js'
import { isLinux, isMacOS } from '../helpers/platform.js'

/**
 * An allowRead entry is a path the user chose. Where it goes through a
 * directory that a command can write, a command can put a link on it, and
 * the next one must not read what that link leads to.
 */
const savedCwd = process.cwd()
const CA_FILES = join(import.meta.dir, '..', 'fixtures', 'tls-terminate')
/** Denied reading, with a project in it that can be written. */
let home: string
let project: string
let secret: string

beforeEach(() => {
  forgetCommandWrites()
  home = realpathSync(mkdtempSync(join(tmpdir(), 'planted-links-')))
  project = join(home, 'project')
  secret = join(home, 'secret')
  mkdirSync(join(project, 'src', 'out'), { recursive: true })
  mkdirSync(join(secret, 'out'), { recursive: true })
  writeFileSync(join(project, 'src', 'out', 'f'), 'mine')
  writeFileSync(join(secret, 'f'), 'secret')
  writeFileSync(join(secret, 'out', 'f'), 'secret')
  process.chdir(project)
})

afterEach(async () => {
  process.chdir(savedCwd)
  await SandboxManager.reset()
  rmSync(home, { recursive: true, force: true })
})

/** In place of `src`, which is kept as `old`. */
const plantLink = (): void => {
  renameSync(join(project, 'src'), join(project, 'old'))
  symlinkSync(secret, join(project, 'src'))
}

describe.if(isMacOS || (isLinux && bwrapCanNamespaceNetwork()))(
  'allowRead through a link that a command can replace',
  () => {
    /** What `command` prints, wrapped anew, after a line that says it ran. */
    async function run(
      command: string,
      allowRead: FilesystemPathEntry[],
      allowWrite = ['.'],
      settings: Partial<SandboxRuntimeConfig> = {},
    ): Promise<string> {
      await SandboxManager.reset()
      await SandboxManager.initialize(
        {
          network: { allowedDomains: [], deniedDomains: [] },
          filesystem: {
            denyRead: [home],
            allowRead,
            allowWrite,
            denyWrite: [],
          },
          ...settings,
        },
        undefined,
        false,
      )
      const wrapped = await SandboxManager.wrapWithSandbox(
        `echo BOOTED; ${command}`,
      )
      const { stdout } = spawnSync(wrapped, {
        shell: true,
        encoding: 'utf8',
        timeout: 15_000,
      })
      SandboxManager.cleanupAfterCommand()
      expect(stdout).toStartWith('BOOTED\n')
      return stdout.slice('BOOTED\n'.length)
    }

    const readAll = (): string =>
      `cat '${secret}/f' '${secret}/out/f' src/f src/out/f`

    it.each([['src/out'], ['src/*'], ['src/**/*'], ['src/*/f']])(
      'opens nothing by a link planted on the way to %s',
      async entry => {
        await run(`mv src old; ln -s '${secret}' src`, [entry])
        expect(await run(readAll(), [entry])).toBe('')
      },
    )

    it('opens nothing by one behind a `..` that leaves what is not there', async () => {
      const entry = `${project}/gone/../src/out`
      await run(`mv src old; ln -s '${secret}' src`, [entry])
      for (const spelled of [
        entry,
        `${entry}/**`,
        { path: entry, literal: true as const },
      ]) {
        expect(await run(readAll(), [spelled])).toBe('')
      }
    })

    it('opens nothing by a link planted while more could be written', async () => {
      const entries = ['src/out', 'whole']
      await run(
        `mv src old; ln -s '${secret}' src; ln -s '${secret}' whole`,
        entries,
      )
      for (const allowWrite of [[], ['old']]) {
        expect(
          await run(`${readAll()} whole/f whole/out/f`, entries, allowWrite),
        ).toBe('')
      }
    })

    it('opens nothing by a link planted on the way to a file that another setting names', async () => {
      for (const dir of [join(project, 'src'), secret]) {
        cpSync(CA_FILES, dir, { recursive: true })
      }
      const settings = {
        javaAgentJarPath: join(project, 'src', 'out', 'f'),
        network: {
          allowedDomains: [],
          deniedDomains: [],
          tlsTerminate: {
            caCertPath: join(project, 'src', 'ca.crt'),
            caKeyPath: join(project, 'src', 'ca.key'),
          },
        },
      }
      plantLink()
      const read = `cat '${secret}/ca.crt' '${secret}/out/f'`
      expect(await run(read, [], ['.'], settings)).toBe('')
      forgetCommandWrites()
      expect(await run(read, [], ['old'], settings)).toEndWith('secret')
    })

    it.if(isMacOS)(
      'opens nothing by a link in a directory that a pattern lets a command replace',
      async () => {
        symlinkSync(secret, join(project, 'src', 'a'))
        const read = `cat '${secret}/out/f' src/a/out/f`
        expect(await run(read, ['src/a/out'], ['./*'])).toBe('')
      },
    )

    it.if(isMacOS)(
      'opens nothing by a link that the lists spell in another letter case',
      async () => {
        plantLink()
        expect(await run(readAll(), ['SRC/out'], ['src'])).toBe('')
        expect(await run(readAll(), ['src/out'], ['SRC'])).toBe('')
      },
    )

    it('opens nothing by a link further on, or one that leads through another', async () => {
      const entry = ['src/out/deep/f']
      mkdirSync(join(secret, 'deep'))
      writeFileSync(join(secret, 'deep', 'f'), 'secret')
      const read = `cat '${secret}/deep/f' src/out/deep/f`
      await run(`mv src old; mkdir src; ln -s ../hop src/out`, entry)
      await run(`ln -s '${secret}' hop`, entry)
      expect(await run(read, entry)).toBe('')
    })

    it('says of each entry it does not open why', async () => {
      symlinkSync(secret, join(project, 'data'))
      const { warnings } = await withCapturedWarnings(() =>
        run('true', ['data/out', 'data/f']),
      )
      const link = join(project, 'data')
      expect(
        warnings
          .filter(warning => warning.includes('allowRead does not open'))
          .map(warning => warning.replace(/^.*(?=allowRead)/, '')),
      ).toEqual(
        ['out', 'f'].map(
          name =>
            `allowRead does not open ${link}/${name}: ${link} is a symbolic link that a sandboxed command can replace. Name the path it leads to instead.`,
        ),
      )
    })

    it('opens the entry where there is no link', async () => {
      expect(await run('cat src/out/f', ['src/out'])).toBe('mine')
    })

    it('opens what a link in a writable directory leads to, named itself', async () => {
      symlinkSync(secret, join(project, 'data'))
      const entry = join(secret, 'out')
      expect(await run(`cat '${entry}/f'`, [entry])).toBe('secret')
    })

    it.each([
      ['', ''],
      [
        ', with more `..` than there are directories to leave',
        '/..'.repeat(40),
      ],
    ])('follows a link that no command can replace%s', async (_, up) => {
      symlinkSync(`${up && home}${up}${secret}`, join(home, 'data'))
      const entry = join(home, 'data', 'out')
      expect(await run(`cat '${secret}/out/f'`, [entry])).toBe('secret')
    })
  },
)

/** A profile is written on any host, but the helper is built on macOS alone. */
const sessionHelperPath = '/usr/bin/true'

describe.if(isMacOS || isLinux)(
  'allowRead as a command swaps a link in',
  () => {
    const src = (): string => join(project, 'src')
    const spies: { mockRestore: () => void }[] = []

    afterEach(() => {
      for (const spy of spies.splice(0)) spy.mockRestore()
    })

    /** Calls `before` ahead of each look at `src` or at what is in it. */
    function onLook(before: () => void): void {
      type Call = (p: unknown, ...rest: unknown[]) => unknown
      const spy = (on: unknown, name: string): void => {
        const calls = on as Record<string, Call>
        const real = calls[name]!
        spies.push(
          spyOn(calls, name).mockImplementation((p, ...rest) => {
            if (`${String(p)}/`.startsWith(`${src()}/`)) before()
            return real(p, ...rest)
          }),
        )
      }
      spy(fs.realpathSync, 'native')
      for (const name of [
        'lstatSync',
        'statSync',
        'readlinkSync',
        'readdirSync',
        'existsSync',
        'accessSync',
      ]) {
        spy(fs, name)
      }
    }

    const rules = (writable: string) => ({
      command: 'true',
      needsNetworkRestriction: false,
      readConfig: { denyOnly: [home], allowWithinDeny: [join(src(), 'out')] },
      writeConfig: { allowOnly: [writable], denyWithinAllow: [] },
    })

    /** Holds `wrap` to never naming what the link leads to, whenever it is
     * there: it comes, or goes, or both, ahead of every look. */
    async function expectNeverFollowed(
      wrap: (writable: string) => string | Promise<string>,
    ): Promise<void> {
      let looks = 0
      let swapAt: number[] = []
      let planted = false
      const swap = (): void => {
        if (planted) {
          unlinkSync(src())
          renameSync(join(project, 'old'), src())
        } else {
          plantLink()
        }
        planted = !planted
      }
      onLook(() => {
        if (swapAt.includes(looks++)) swap()
      })
      const wrapped = async (
        at: number[],
        writable: string,
      ): Promise<string> => {
        looks = 0
        swapAt = at
        const text = await wrap(writable)
        if (planted) swap()
        return text
      }
      // The swap is seen: a link that no command can replace is followed.
      const elsewhere = join(home, 'elsewhere')
      expect(await wrapped([0], elsewhere)).toContain(join(secret, 'out'))
      for (let first = 0; first === 0 || first < looks; first++) {
        for (let second = first; second <= looks; second++) {
          const text = await wrapped([first, second], project)
          expect(text).toContain(home)
          expect(text).not.toContain(secret)
        }
      }
    }

    it.if(isLinux)('mounts nothing that it leads to', () =>
      expectNeverFollowed(writable =>
        wrapCommandWithSandboxLinux(rules(writable)),
      ),
    )

    it('writes no rule for what it leads to', () =>
      expectNeverFollowed(writable =>
        wrapCommandWithSandboxMacOS({ ...rules(writable), sessionHelperPath }),
      ))
  },
)

describe.if(isMacOS || isLinux)('the Seatbelt profile', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'darwin' })
  })
  afterEach(() => Object.defineProperty(process, 'platform', platform))

  const profile = (entry: string, writable: string): string =>
    wrapCommandWithSandboxMacOS({
      command: 'true',
      needsNetworkRestriction: false,
      readConfig: { denyOnly: [home], allowWithinDeny: [entry] },
      writeConfig: { allowOnly: [writable], denyWithinAllow: [] },
      sessionHelperPath,
    })

  it('does not follow a link in a directory that a pattern covers', () => {
    symlinkSync(secret, join(project, 'src', 'a'))
    expect(profile('./src/a/out', './old/*')).toContain(join(secret, 'out'))
    for (const writable of ['./*', './s*', './**/*.log']) {
      expect(profile('./src/a/out', writable)).not.toContain(secret)
    }
  })

  it('does not follow a link that a write path names in another way', () => {
    plantLink()
    expect(profile('./src/out', './SRC2')).toContain(join(secret, 'out'))
    const name = 'é'.normalize('NFC')
    symlinkSync(secret, join(project, name))
    for (const [entry, writable] of [
      ['./src/out', './SRC'],
      ['./src/out', join('/System/Volumes/Data', project, 'src')],
      [`./${name}/out`, `./${name.normalize('NFD')}`],
    ] as const) {
      expect(profile(entry, writable)).not.toContain(secret)
    }
  })
})

describe.if(isMacOS || isLinux)('wayOfAllowed', () => {
  let link: string

  beforeEach(() => {
    link = join(home, 'link')
    symlinkSync('secret', link)
  })

  it('names a link that can be replaced, there or not beyond it', () => {
    const planted = (p: string, can = true): string | undefined =>
      wayOfAllowed(p, () => can).planted
    expect(planted(join(link, 'not', 'there'))).toBe(link)
    expect(planted(link)).toBe(link)
    expect(planted(link, false)).toBeUndefined()
    expect(planted(secret)).toBeUndefined()
  })

  it('asks where the link really is', () => {
    symlinkSync('secret', join(home, 'way'))
    symlinkSync(home, join(secret, 'back'))
    const asked: string[] = []
    wayOfAllowed(join(home, 'way', 'back', 'link'), at => {
      asked.push(at)
      return false
    })
    expect(asked).toEqual([join(home, 'way'), join(secret, 'back'), link])
  })

  it('names a link in a loop', () => {
    const loop = join(home, 'loop')
    symlinkSync('loop', loop)
    expect(wayOfAllowed(join(loop, 'x'), () => true)).toEqual({ planted: loop })
  })
})

describe.if(isMacOS || isLinux)('linkJudge', () => {
  const canReplace = (link: string, allowOnly: string[]): boolean =>
    linkJudge({ allowOnly, denyWithinAllow: [] })(link)

  it('counts what this wrap and those before it let a command write', () => {
    const link = join(project, 'link')
    symlinkSync(secret, link)
    expect(canReplace(link, [secret])).toBe(false)
    expect(canReplace(link, [project])).toBe(true)
    expect(linkJudge(undefined)(link)).toBe(true)
    noteCommandWrites({ allowOnly: [project], denyWithinAllow: [] })
    expect(canReplace(link, [secret])).toBe(true)
  })

  it('counts a write path that is a link itself where it can be replaced', () => {
    const link = join(project, 'link')
    symlinkSync(secret, link)
    expect(canReplace(link, [link])).toBe(isMacOS)
  })

  it.skipIf(process.getuid?.() === 0)(
    "passes over a system's own link, with writes allowed everywhere",
    () => {
      expect(canReplace(isMacOS ? '/tmp' : '/proc/self', ['/'])).toBe(false)
    },
  )

  it("counts a directory of this user's own that is read-only for now", () => {
    const link = join(home, 'link')
    symlinkSync(secret, link)
    chmodSync(home, 0o555)
    const counts = canReplace(link, ['/'])
    chmodSync(home, 0o755)
    expect(counts).toBe(true)
  })
})
