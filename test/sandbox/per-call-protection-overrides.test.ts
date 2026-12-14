import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SandboxManager } from '../../src/sandbox/sandbox-manager.js'
import type {
  FilesystemConfig,
  SandboxRuntimeConfig,
} from '../../src/sandbox/sandbox-config.js'
import { isSupportedPlatform } from '../helpers/platform.js'

/**
 * The options that lift a mandatory write protection, given in
 * wrapWithSandbox()'s per-call config: a per-call value replaces the
 * session's, and without one the session's applies.
 */

type Option = 'allowGitConfig' | 'allowGitmodules' | 'allowIdeDirectories'

/** The protected files each option makes writable, relative to the working directory. */
const PROTECTED: Record<Option, string[]> = {
  allowGitConfig: ['.git/config'],
  allowGitmodules: ['.gitmodules'],
  allowIdeDirectories: ['.vscode/probe.txt', '.idea/probe.txt'],
}
const OPTIONS = Object.keys(PROTECTED) as Option[]
const ALL_FILES = OPTIONS.flatMap(option => PROTECTED[option])

const ORIGINAL = 'ORIGINAL'
const MODIFIED = 'MODIFIED'

function filesystem(
  lifted: Partial<Record<Option, boolean>> = {},
): FilesystemConfig {
  return { denyRead: [], allowWrite: ['.'], denyWrite: [], ...lifted }
}

function session(
  lifted: Partial<Record<Option, boolean>> = {},
): SandboxRuntimeConfig {
  return {
    network: { allowedDomains: [], deniedDomains: [] },
    filesystem: filesystem(lifted),
  }
}

describe.if(isSupportedPlatform)(
  'Per-call values of the options that lift a write protection',
  () => {
    const TEST_DIR = join(tmpdir(), `srt-per-call-protections-${Date.now()}`)
    let originalCwd: string

    /** Whether the sandboxed command could overwrite `file`. */
    async function writes(
      file: string,
      customConfig?: Partial<SandboxRuntimeConfig>,
    ): Promise<boolean> {
      const wrapped = await SandboxManager.wrapWithSandbox(
        `echo '${MODIFIED}' > '${file}'`,
        undefined,
        customConfig,
      )
      const result = spawnSync(wrapped, {
        shell: true,
        encoding: 'utf8',
        timeout: 10000,
      })
      SandboxManager.cleanupAfterCommand()
      const changed = readFileSync(file, 'utf8').trim() === MODIFIED
      expect(changed).toBe(result.status === 0)
      writeFileSync(file, ORIGINAL)
      return changed
    }

    beforeAll(() => {
      originalCwd = process.cwd()
      mkdirSync(join(TEST_DIR, '.git', 'hooks'), { recursive: true })
      writeFileSync(join(TEST_DIR, '.git', 'HEAD'), 'ref: refs/heads/main')
      for (const dir of ['.vscode', '.idea']) {
        mkdirSync(join(TEST_DIR, dir))
      }
      // The protections are on names relative to the working directory.
      process.chdir(TEST_DIR)
    })

    beforeEach(() => {
      for (const file of ALL_FILES) {
        writeFileSync(file, ORIGINAL)
      }
    })

    afterAll(async () => {
      await SandboxManager.reset()
      process.chdir(originalCwd)
      rmSync(TEST_DIR, { recursive: true, force: true })
    })

    for (const option of OPTIONS) {
      const others = ALL_FILES.filter(f => !PROTECTED[option].includes(f))

      describe(option, () => {
        it('a per-call true lifts the protection for that command where the session keeps it', async () => {
          await SandboxManager.reset()
          await SandboxManager.initialize(session())

          for (const file of PROTECTED[option]) {
            expect(await writes(file)).toBe(false)
            expect(await writes(file, { filesystem: filesystem() })).toBe(false)
            expect(
              await writes(file, {
                filesystem: filesystem({ [option]: true }),
              }),
            ).toBe(true)
          }
          for (const file of others) {
            expect(
              await writes(file, {
                filesystem: filesystem({ [option]: true }),
              }),
            ).toBe(false)
          }
        })

        it('a per-call false keeps the protection for that command where the session lifts it', async () => {
          await SandboxManager.reset()
          await SandboxManager.initialize(session({ [option]: true }))

          for (const file of PROTECTED[option]) {
            expect(await writes(file)).toBe(true)
            expect(await writes(file, { filesystem: filesystem() })).toBe(true)
            expect(
              await writes(file, {
                filesystem: filesystem({ [option]: false }),
              }),
            ).toBe(false)
          }
        })
      })
    }
  },
)
