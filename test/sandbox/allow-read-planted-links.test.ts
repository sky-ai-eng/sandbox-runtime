import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SandboxManager } from '../../src/sandbox/sandbox-manager.js'
import { plantableLinkTo } from '../../src/sandbox/sandbox-utils.js'
import { bwrapCanNamespaceNetwork } from '../helpers/bwrap-namespace.js'
import { withCapturedWarnings } from '../helpers/captured-warnings.js'
import { isLinux, isMacOS } from '../helpers/platform.js'

/**
 * An allowRead entry is a path the user chose. Where it goes through a
 * directory that a command can write, a command can put a link on it, and
 * the next one must not read what that link leads to.
 */
describe.if(isMacOS || (isLinux && bwrapCanNamespaceNetwork()))(
  'allowRead through a link that a command can replace',
  () => {
    const savedCwd = process.cwd()
    /** Denied reading, with a project in it that can be written. */
    let home: string
    let project: string
    let secret: string

    beforeEach(() => {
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

    /** What `command` prints, wrapped anew, after a line that says it ran. */
    async function run(
      command: string,
      allowRead: string[],
      allowWrite = ['.'],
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

    it('opens nothing by a link further on, or one that leads through another', async () => {
      const entry = ['src/out/deep/f']
      mkdirSync(join(secret, 'deep'))
      writeFileSync(join(secret, 'deep', 'f'), 'secret')
      const read = `cat '${secret}/deep/f' src/out/deep/f`
      await run(`mv src old; mkdir src; ln -s ../hop src/out`, entry)
      await run(`ln -s '${secret}' hop`, entry)
      expect(await run(read, entry)).toBe('')
    })

    it('says which entry it does not open, and why', async () => {
      symlinkSync(secret, join(project, 'data'))
      const { warnings } = await withCapturedWarnings(() =>
        run('true', ['data/out']),
      )
      const link = join(project, 'data')
      expect(warnings.join('\n')).toContain(
        `allowRead does not open ${link}/out: ${link} is a symbolic link that a sandboxed command can replace.`,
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

    it('follows a link that no command can replace', async () => {
      symlinkSync(secret, join(home, 'data'))
      const entry = join(home, 'data', 'out')
      expect(await run(`cat '${secret}/out/f'`, [entry])).toBe('secret')
    })
  },
)

describe.if(isMacOS || isLinux)('plantableLinkTo', () => {
  let root: string

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'plantable-')))
    mkdirSync(join(root, 'real'))
    symlinkSync('real', join(root, 'link'))
  })

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('names a link where writes are allowed, there or not beyond it', () => {
    const link = join(root, 'link')
    expect(plantableLinkTo(join(link, 'not', 'there'), () => true)).toBe(link)
    expect(plantableLinkTo(link, () => true)).toBe(link)
    expect(plantableLinkTo(link, () => false)).toBeUndefined()
    expect(plantableLinkTo(join(root, 'real'), () => true)).toBeUndefined()
  })

  it('asks where the link really is', () => {
    symlinkSync('real', join(root, 'way'))
    symlinkSync(root, join(root, 'real', 'back'))
    const asked: string[] = []
    plantableLinkTo(join(root, 'way', 'back', 'link'), link => {
      asked.push(link)
      return false
    })
    expect(asked).toEqual([
      join(root, 'way'),
      join(root, 'real', 'back'),
      join(root, 'link'),
    ])
  })

  it('names a link in a loop', () => {
    symlinkSync('loop', join(root, 'loop'))
    expect(plantableLinkTo(join(root, 'loop', 'x'), () => true)).toBe(
      join(root, 'loop'),
    )
  })

  it.skipIf(process.getuid?.() === 0)(
    "passes over a system's own link, with writes allowed everywhere",
    () => {
      const link = isMacOS ? '/tmp' : '/proc/self'
      expect(plantableLinkTo(join(link, 'x'), () => true)).toBeUndefined()
    },
  )

  it("counts a directory of this user's own that is read-only for now", () => {
    spawnSync('chmod', ['555', root])
    const link = plantableLinkTo(join(root, 'link'), () => true)
    spawnSync('chmod', ['755', root])
    expect(link).toBe(join(root, 'link'))
  })
})
