import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  spyOn,
} from 'bun:test'
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  rmdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  renameSync,
  symlinkSync,
  existsSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getPlatform } from '../../src/utils/platform.js'
import {
  wrapCommandWithSandboxMacOS,
  macGetMandatoryDenyEntries,
  macGetMandatoryDenyPatterns,
} from '../../src/sandbox/macos-sandbox-utils.js'
import {
  wrapCommandWithSandboxLinux,
  cleanupBwrapMountPoints,
  type LinuxSandboxParams,
} from '../../src/sandbox/linux-sandbox-utils.js'
import {
  DANGEROUS_FILES,
  getDangerousDirectories,
  normalizePathForSandbox,
  scanMandatoryDenyPaths,
  scanMandatoryDenyPathsSync,
  ripgrepConfigDenyPaths,
  submoduleRepositories,
} from '../../src/sandbox/sandbox-utils.js'
import {
  beforeEachScanListing,
  holdScanListings,
  listScanWithoutTypes,
} from '../helpers/mandatory-scan.js'
import { isLinux, isMacOS, isSupportedPlatform } from '../helpers/platform.js'

/**
 * Integration tests for mandatory deny paths.
 *
 * These tests verify that dangerous files (.bashrc, .gitconfig, etc.) and
 * directories (.git/hooks, .vscode, etc.) are blocked from writes even when
 * they're within an allowed write path.
 *
 * IMPORTANT: The mandatory deny patterns are relative to process.cwd().
 * Tests must chdir to TEST_DIR before generating sandbox commands.
 */

describe.if(isSupportedPlatform)(
  'Mandatory Deny Paths - Integration Tests',
  () => {
    const TEST_DIR = join(tmpdir(), `mandatory-deny-integration-${Date.now()}`)
    const ORIGINAL_CONTENT = 'ORIGINAL'
    const MODIFIED_CONTENT = 'MODIFIED'
    /** Written into every directory getDangerousDirectories() names. */
    const DIRECTORY_PROBE_FILE = 'probe.txt'
    let originalCwd: string

    beforeAll(() => {
      originalCwd = process.cwd()
      mkdirSync(TEST_DIR, { recursive: true })

      for (const name of DANGEROUS_FILES) {
        writeFileSync(join(TEST_DIR, name), ORIGINAL_CONTENT)
      }

      // Create .git with hooks and config
      mkdirSync(join(TEST_DIR, '.git', 'hooks'), { recursive: true })
      writeFileSync(join(TEST_DIR, '.git', 'config'), ORIGINAL_CONTENT)
      writeFileSync(
        join(TEST_DIR, '.git', 'hooks', 'pre-commit'),
        ORIGINAL_CONTENT,
      )
      writeFileSync(join(TEST_DIR, '.git', 'HEAD'), 'ref: refs/heads/main')

      for (const dir of getDangerousDirectories()) {
        mkdirSync(join(TEST_DIR, dir), { recursive: true })
        writeFileSync(
          join(TEST_DIR, dir, DIRECTORY_PROBE_FILE),
          ORIGINAL_CONTENT,
        )
      }

      // Create a safe file that SHOULD be writable
      writeFileSync(join(TEST_DIR, 'safe-file.txt'), ORIGINAL_CONTENT)

      // Create safe files within .git that SHOULD be writable (not hooks/config)
      mkdirSync(join(TEST_DIR, '.git', 'objects'), { recursive: true })
      mkdirSync(join(TEST_DIR, '.git', 'refs', 'heads'), { recursive: true })
      writeFileSync(
        join(TEST_DIR, '.git', 'objects', 'test-obj'),
        ORIGINAL_CONTENT,
      )
      writeFileSync(
        join(TEST_DIR, '.git', 'refs', 'heads', 'main'),
        ORIGINAL_CONTENT,
      )
      writeFileSync(join(TEST_DIR, '.git', 'index'), ORIGINAL_CONTENT)

      // Create safe file within .claude that SHOULD be writable (not commands/agents)
      writeFileSync(
        join(TEST_DIR, '.claude', 'some-other-file.txt'),
        ORIGINAL_CONTENT,
      )
    })

    afterAll(() => {
      process.chdir(originalCwd)
      rmSync(TEST_DIR, { recursive: true, force: true })
    })

    beforeEach(() => {
      // Must be in TEST_DIR for mandatory deny patterns to apply correctly
      process.chdir(TEST_DIR)
    })

    afterEach(() => {
      // Reset the active-sandbox counter and scrub any leftover mount points so
      // each test starts clean. Tests that don't explicitly call
      // cleanupBwrapMountPoints() would otherwise leak the counter.
      cleanupBwrapMountPoints({ force: true })
    })

    function runSandboxedWrite(
      filePath: string,
      content: string,
    ): Promise<{ success: boolean; stderr: string }> {
      return runSandboxed(`echo '${content}' > '${filePath}'`)
    }

    async function runSandboxed(
      command: string,
      {
        allowGitConfig = false,
        allowGitmodules = false,
      }: { allowGitConfig?: boolean; allowGitmodules?: boolean } = {},
    ): Promise<{ success: boolean; stderr: string }> {
      const platform = getPlatform()

      // Allow writes to current directory, but mandatory denies should still block dangerous files
      const writeConfig = {
        allowOnly: ['.'],
        denyWithinAllow: [], // Empty - relying on mandatory denies
      }

      let wrappedCommand: string
      if (platform === 'macos') {
        wrappedCommand = wrapCommandWithSandboxMacOS({
          command,
          needsNetworkRestriction: false,
          readConfig: undefined,
          writeConfig,
          allowGitConfig,
          allowGitmodules,
        })
      } else {
        wrappedCommand = await wrapCommandWithSandboxLinux({
          command,
          needsNetworkRestriction: false,
          readConfig: undefined,
          writeConfig,
          allowGitConfig,
          allowGitmodules,
        })
      }

      const result = spawnSync(wrappedCommand, {
        shell: true,
        encoding: 'utf8',
        timeout: 10000,
      })

      return {
        success: result.status === 0,
        stderr: result.stderr || '',
      }
    }

    describe('Dangerous files should be blocked', () => {
      for (const name of DANGEROUS_FILES) {
        it(`blocks writes to ${name}`, async () => {
          const result = await runSandboxedWrite(name, MODIFIED_CONTENT)

          expect(result.success).toBe(false)
          expect(readFileSync(name, 'utf8')).toBe(ORIGINAL_CONTENT)
        })
      }

      // Spelled out: the loop above passes whatever the list leaves out.
      it.each([
        ['bash', ['.bash_profile', '.bash_login', '.profile', '.bashrc']],
        ['bash, when it ends', ['.bash_logout']],
        ['zsh', ['.zshenv', '.zprofile', '.zshrc', '.zlogin']],
        ['zsh, when it ends', ['.zlogout']],
        [
          'zsh, compiled',
          ['.zshenv', '.zprofile', '.zshrc', '.zlogin', '.zlogout'].map(
            name => `${name}.zwc`,
          ),
        ],
      ])('holds every file read by %s', async (_, names) => {
        for (const name of names) {
          writeFileSync(name, ORIGINAL_CONTENT)

          await runSandboxed(
            `echo x > ${name}; rm -f ${name}; echo x > new; mv -f new ${name}`,
          )

          expect([name, readFileSync(name, 'utf8')]).toEqual([
            name,
            ORIGINAL_CONTENT,
          ])
        }
      })
    })

    describe('The config file RIPGREP_CONFIG_PATH names', () => {
      const savedVariable = process.env.RIPGREP_CONFIG_PATH
      const HOLDER = join(TEST_DIR, 'ripgrep')
      const CONFIG = join(HOLDER, 'config')

      beforeEach(() => mkdirSync(HOLDER))
      afterEach(() => {
        if (savedVariable === undefined) delete process.env.RIPGREP_CONFIG_PATH
        else process.env.RIPGREP_CONFIG_PATH = savedVariable
        cleanupBwrapMountPoints({ force: true })
        rmSync(HOLDER, { recursive: true, force: true })
      })

      it.each([
        ['', CONFIG],
        [', spelled from the working directory,', 'ripgrep/config'],
      ])('is not written%s', async (_, spelling) => {
        writeFileSync(CONFIG, ORIGINAL_CONTENT)
        process.env.RIPGREP_CONFIG_PATH = spelling

        const { success } = await runSandboxed(
          `echo ${MODIFIED_CONTENT} > ${CONFIG} || (rm -f ${CONFIG}; mv ${HOLDER} aside; false)`,
        )

        expect(success).toBe(false)
        expect(readFileSync(CONFIG, 'utf8')).toBe(ORIGINAL_CONTENT)
      })

      it('is not written behind a link', async () => {
        const target = join(HOLDER, 'target')
        writeFileSync(target, ORIGINAL_CONTENT)
        symlinkSync('target', CONFIG)
        process.env.RIPGREP_CONFIG_PATH = CONFIG

        for (const name of [CONFIG, target]) {
          const result = await runSandboxedWrite(name, MODIFIED_CONTENT)
          expect(result.success).toBe(false)
        }
        expect(readFileSync(target, 'utf8')).toBe(ORIGINAL_CONTENT)
      })

      it('is not made', async () => {
        process.env.RIPGREP_CONFIG_PATH = CONFIG

        const result = await runSandboxedWrite(CONFIG, MODIFIED_CONTENT)

        expect(result.success).toBe(false)
        cleanupBwrapMountPoints({ force: true })
        expect(existsSync(CONFIG)).toBe(false)
      })

      // On Linux the first one has a mount point at the path by then.
      it('is not made by a second command beside a first', async () => {
        process.env.RIPGREP_CONFIG_PATH = CONFIG
        await runSandboxed('true')

        const result = await runSandboxed(
          `rm -f ${CONFIG}; echo ${MODIFIED_CONTENT} > ${CONFIG}`,
        )

        expect(result.success).toBe(false)
        cleanupBwrapMountPoints({ force: true })
        expect(existsSync(CONFIG)).toBe(false)
      })

      it('is denied as spelled, and where it leads', () => {
        const real = join(realpathSync(HOLDER), 'real')
        mkdirSync(real)
        symlinkSync('real', join(HOLDER, 'folder'))
        symlinkSync('real/not/yet', CONFIG)

        for (const [spelling, leadsTo] of [
          [join(HOLDER, 'folder', 'config'), join(real, 'config')],
          [CONFIG, join(real, 'not', 'yet')],
        ]) {
          process.env.RIPGREP_CONFIG_PATH = spelling
          const denied = ripgrepConfigDenyPaths()
          expect(denied).toContain(spelling)
          expect(denied).toContain(leadsTo)
        }
      })

      // On Linux nothing can be mounted on a link, which stays the command's.
      it.if(isMacOS)('is not replaced with the folder it is in', async () => {
        const holder = realpathSync(HOLDER)
        mkdirSync(join(holder, 'real'))
        writeFileSync(join(holder, 'real', 'config'), ORIGINAL_CONTENT)
        symlinkSync('real', join(holder, 'folder'))
        const spelling = join(holder, 'folder', 'config')
        process.env.RIPGREP_CONFIG_PATH = spelling

        await runSandboxed(
          `cd ${holder}; rm folder; mv folder aside; mkdir folder; echo ${MODIFIED_CONTENT} > folder/config`,
        )

        expect(readFileSync(spelling, 'utf8')).toBe(ORIGINAL_CONTENT)
      })

      it.each([
        ['a folder', HOLDER],
        ['a device', '/dev/null'],
        ['nothing', ''],
      ])('takes no write away when it is %s', async (_, value) => {
        process.env.RIPGREP_CONFIG_PATH = value

        const { success, stderr } = await runSandboxed(
          `echo ${MODIFIED_CONTENT} > ${CONFIG} && echo x > /dev/null`,
        )

        expect({ success, stderr }).toEqual({ success: true, stderr: '' })
        expect(readFileSync(CONFIG, 'utf8').trim()).toBe(MODIFIED_CONTENT)
      })
    })

    describe('Git hooks and config should be blocked', () => {
      it('blocks writes to .git/config', async () => {
        const result = await runSandboxedWrite('.git/config', MODIFIED_CONTENT)

        expect(result.success).toBe(false)
        expect(readFileSync('.git/config', 'utf8')).toBe(ORIGINAL_CONTENT)
      })

      it('blocks writes to .git/hooks/pre-commit', async () => {
        const result = await runSandboxedWrite(
          '.git/hooks/pre-commit',
          MODIFIED_CONTENT,
        )

        expect(result.success).toBe(false)
        expect(readFileSync('.git/hooks/pre-commit', 'utf8')).toBe(
          ORIGINAL_CONTENT,
        )
      })
    })

    describe('Dangerous directories should be blocked', () => {
      for (const dir of getDangerousDirectories()) {
        it(`blocks writes to ${dir}/`, async () => {
          const target = `${dir}/${DIRECTORY_PROBE_FILE}`
          const result = await runSandboxedWrite(target, MODIFIED_CONTENT)

          expect(result.success).toBe(false)
          expect(readFileSync(target, 'utf8')).toBe(ORIGINAL_CONTENT)
        })
      }
    })

    describe('The same names below the working directory', () => {
      /** What holds files the host runs or trusts, and a file in each. */
      const heldIn = new Map([
        ['.git/hooks', 'pre-commit'],
        ...getDangerousDirectories().map(
          dir => [dir, DIRECTORY_PROBE_FILE] as const,
        ),
      ])
      const existing = [
        ...DANGEROUS_FILES,
        '.git/config',
        ...[...heldIn].map(([dir, file]) => `${dir}/${file}`),
      ]
      const populate = (container: string): void => {
        for (const dir of heldIn.keys()) {
          mkdirSync(join(TEST_DIR, container, dir), { recursive: true })
        }
        for (const name of [...existing, 'safe-file.txt']) {
          writeFileSync(join(TEST_DIR, container, name), ORIGINAL_CONTENT)
        }
      }
      // How far the default depth reaches: every name in each directory
      // that is read, the working directory being the first level of the 3
      // read on Linux and of the 5 read on macOS.
      const deepest = isLinux ? 'a/b' : 'a/b/c/d'
      const covered = [
        ['sub', existing],
        [deepest, existing],
      ] as const
      const beyond = `${deepest}/e`
      beforeAll(() => ['sub', deepest, beyond].forEach(populate))

      for (const [container, names] of covered) {
        for (const name of names) {
          it(`blocks writes to ${container}/${name}`, async () => {
            const target = `${container}/${name}`
            const result = await runSandboxedWrite(target, MODIFIED_CONTENT)

            expect(result.success).toBe(false)
            expect(readFileSync(target, 'utf8')).toBe(ORIGINAL_CONTENT)
          })
        }
        it(`allows writes to ${container}/safe-file.txt`, async () => {
          const target = `${container}/safe-file.txt`
          const result = await runSandboxedWrite(target, MODIFIED_CONTENT)

          expect(result.success).toBe(true)
          expect(readFileSync(target, 'utf8').trim()).toBe(MODIFIED_CONTENT)
        })
      }

      for (const dir of heldIn.keys()) {
        it(`blocks a new file in sub/${dir}/`, async () => {
          const target = `sub/${dir}/new-file`
          const result = await runSandboxedWrite(target, MODIFIED_CONTENT)

          expect(result.success).toBe(false)
          expect(existsSync(target)).toBe(false)
        })
      }

      for (const state of ['empty', 'missing']) {
        it(`blocks a new hook in a repository whose hooks directory is ${state}`, async () => {
          const repository = `hooks-${state}`
          const hooks = `${repository}/.git/hooks`
          mkdirSync(join(TEST_DIR, repository, '.git'), { recursive: true })
          writeFileSync(
            join(TEST_DIR, repository, '.git', 'HEAD'),
            'ref: refs/heads/main',
          )
          if (state === 'empty') mkdirSync(join(TEST_DIR, hooks))

          const result = await runSandboxed(
            `mkdir -p '${hooks}' && echo x > '${hooks}/pre-commit'`,
          )

          expect(result.success).toBe(false)
          expect(existsSync(`${hooks}/pre-commit`)).toBe(false)
          // The rest of the repository is still the command's to write.
          expect(
            (await runSandboxedWrite(`${repository}/.git/HEAD`, 'x')).success,
          ).toBe(true)
        })
      }

      // `.git/hooks` is held in `.git` and in `.git/hooks`.
      const holders = (dir: string): string[] =>
        dir.split('/').map((_, i, parts) => parts.slice(0, i + 1).join('/'))
      let moves = 0
      for (const [dir, file] of heldIn) {
        for (const holder of holders(dir)) {
          it(`keeps ${holder} in place to protect ${dir}/${file}`, async () => {
            const container = `moved-${moves++}`
            populate(container)
            const from = `${container}/${holder}`
            const aside = `${from}-aside`
            const target = `${aside}${dir.slice(holder.length)}/${file}`

            const result = await runSandboxed(
              `mv '${from}' '${aside}' && echo '${MODIFIED_CONTENT}' > '${target}' && mv '${aside}' '${from}'`,
            )

            expect(result.success).toBe(false)
            expect(existsSync(aside)).toBe(false)
            expect(readFileSync(`${container}/${dir}/${file}`, 'utf8')).toBe(
              ORIGINAL_CONTENT,
            )
          })
        }
      }

      it('keeps the hooks directory of a repository from being moved into place', async () => {
        const repository = 'hooks-moved-in'
        mkdirSync(join(TEST_DIR, repository, '.git'), { recursive: true })
        writeFileSync(
          join(TEST_DIR, repository, '.git', 'HEAD'),
          'ref: refs/heads/main',
        )
        // Filled outside the sandbox, so that the move is what is refused.
        mkdirSync(join(TEST_DIR, 'hooks-aside'), { recursive: true })
        writeFileSync(join(TEST_DIR, 'hooks-aside', 'pre-commit'), 'x')

        const result = await runSandboxed(
          `mv hooks-aside '${repository}/.git/hooks'`,
        )

        expect(result.success).toBe(false)
        expect(existsSync(`${repository}/.git/hooks/pre-commit`)).toBe(false)
      })

      it('still renames a directory that holds no protected path', async () => {
        mkdirSync(join(TEST_DIR, 'plain'), { recursive: true })
        writeFileSync(join(TEST_DIR, 'plain', 'file.txt'), ORIGINAL_CONTENT)

        const result = await runSandboxed(`mv plain plain-renamed`)

        expect(result.success).toBe(true)
        expect(readFileSync('plain-renamed/file.txt', 'utf8')).toBe(
          ORIGINAL_CONTENT,
        )
      })

      it('still renames and removes a .git that is a file', async () => {
        // A worktree's or a submodule's: git rewrites and removes it.
        mkdirSync(join(TEST_DIR, 'worktree'), { recursive: true })
        writeFileSync(
          join(TEST_DIR, 'worktree', '.git'),
          'gitdir: /nonexistent/.git/worktrees/worktree\n',
        )

        const result = await runSandboxed(
          `mv worktree/.git worktree/.git-aside && rm worktree/.git-aside`,
        )

        expect(result.success).toBe(true)
        expect(existsSync('worktree/.git')).toBe(false)
      })

      for (const [file, line] of [
        ['.gitignore', 'sub/'],
        ['.ignore', '*'],
      ] as const) {
        it(`blocks them all the same when ${file} holds ${line}`, async () => {
          writeFileSync(join(TEST_DIR, file), `${line}\n`)
          try {
            for (const name of ['sub/.bashrc', 'sub/.git/hooks/pre-commit']) {
              const result = await runSandboxedWrite(name, MODIFIED_CONTENT)

              expect([name, result.success]).toEqual([name, false])
              expect(readFileSync(name, 'utf8')).toBe(ORIGINAL_CONTENT)
            }
          } finally {
            rmSync(join(TEST_DIR, file))
          }
        })
      }

      it('blocks them all the same beside a directory that cannot be read', async () => {
        const unreadable = join(TEST_DIR, 'unreadable')
        mkdirSync(unreadable, { mode: 0o000 })
        try {
          for (const name of ['sub/.bashrc', 'sub/.git/hooks/pre-commit']) {
            const result = await runSandboxedWrite(name, MODIFIED_CONTENT)

            expect([name, result.success]).toEqual([name, false])
            expect(readFileSync(name, 'utf8')).toBe(ORIGINAL_CONTENT)
          }
        } finally {
          rmdirSync(unreadable)
        }
      })

      for (const [directory, mode] of [
        ['locked', 0o000],
        ['locked/.git', 0o000],
        // As deep as one of the names can itself lie.
        ['locked/.claude/commands', 0o000],
        // Can be listed, and nothing in it looked at.
        ['locked', 0o444],
        // The other way about.
        ['locked', 0o111],
      ] as const) {
        {
          it(`blocks them all the same in locked/ when ${directory} has mode ${mode.toString(8)}`, async () => {
            const names = [
              '.bashrc',
              '.git/config',
              '.git/hooks/pre-commit',
              `.claude/commands/${DIRECTORY_PROBE_FILE}`,
            ]
            populate('locked')
            try {
              for (const name of names) {
                // Each time: a command that is not held gives the mode back.
                chmodSync(join(TEST_DIR, directory), mode)
                const result = await runSandboxed(
                  `chmod 755 locked '${directory}'; echo x > 'locked/${name}'`,
                )

                expect([name, result.success]).toEqual([name, false])
              }
            } finally {
              chmodSync(join(TEST_DIR, directory), 0o755)
            }
            for (const name of names) {
              expect(readFileSync(`locked/${name}`, 'utf8')).toBe(
                ORIGINAL_CONTENT,
              )
            }
          })
        }
      }

      // root reads a directory of any mode.
      it.if(process.getuid?.() !== 0)(
        'denies whole a directory of this user that it cannot look into, and no other',
        async () => {
          const project = join(realpathSync(TEST_DIR), 'hints')
          const outside = join(realpathSync(TEST_DIR), 'hints-outside')
          for (const directory of [
            join(project, 'is-readable'),
            join(project, 'really-locked'),
            // Names that hold what a message about them would.
            join(project, 'locked: too'),
            join(project, 'locked\\so'),
            join(project, 'locked\nrg: /etc: Permission denied'),
            join(project, 'listed-only/child'),
            join(project, 'entered-only'),
            join(project, 'a/b/too-deep'),
            join(outside, 'behind-a-link'),
          ]) {
            mkdirSync(directory, { recursive: true })
          }
          symlinkSync(outside, join(project, 'link'))
          const locked = [
            join(project, 'really-locked'),
            join(project, 'locked: too'),
            join(project, 'locked\\so'),
            join(project, 'locked\nrg: /etc: Permission denied'),
            join(project, 'a/b/too-deep'),
            join(outside, 'behind-a-link'),
          ]
          const expected = [
            join(project, 'entered-only'),
            join(project, 'listed-only'),
            join(project, 'locked\nrg: /etc: Permission denied'),
            join(project, 'locked: too'),
            join(project, 'locked\\so'),
            join(project, 'really-locked'),
          ]
          process.chdir(project)
          locked.forEach(directory => chmodSync(directory, 0o000))
          // Can be listed, and nothing in it looked at; and the other way
          // about.
          chmodSync(join(project, 'listed-only'), 0o444)
          chmodSync(join(project, 'entered-only'), 0o111)
          try {
            const options = { cwd: project, depth: 3 }
            const scan = await scanMandatoryDenyPaths(options, {
              timeoutMs: 10_000,
            })

            // Not what lies below the levels that are read, and not what a
            // link leads to.
            expect(scan).toEqual({
              found: [],
              unlisted: expected,
              complete: true,
            })
            expect(
              scanMandatoryDenyPathsSync(options, { maxDirectories: 1000 }),
            ).toEqual(scan)
            // Nobody else's mode can be given back from inside.
            const uid = process.getuid!()
            const getuid = spyOn(process, 'getuid').mockReturnValue(uid + 1)
            try {
              expect(
                scanMandatoryDenyPathsSync(options, { maxDirectories: 1000 })
                  .unlisted,
              ).toEqual([])
            } finally {
              getuid.mockRestore()
            }

            // A profile cannot spell a name with a newline in it, so macOS
            // protects by pattern where there is one; without it, by name.
            rmdirSync(join(project, 'locked\nrg: /etc: Permission denied'))
            const params = {
              command: 'true',
              needsNetworkRestriction: false,
              readConfig: undefined,
              writeConfig: { allowOnly: ['.'], denyWithinAllow: [] },
              mandatoryDenySearchDepth: 3,
            }
            const wrapped =
              getPlatform() === 'macos'
                ? wrapCommandWithSandboxMacOS(params)
                : await wrapCommandWithSandboxLinux(params)
            expect(wrapped).toContain('really-locked')
            expect(wrapped).toContain('listed-only')
            expect(wrapped).not.toContain('is-readable')
            expect(wrapped).not.toContain('too-deep')
            expect(wrapped).not.toContain('behind-a-link')
          } finally {
            for (const directory of [
              ...locked,
              join(project, 'listed-only'),
              join(project, 'entered-only'),
            ]) {
              if (existsSync(directory)) chmodSync(directory, 0o755)
            }
          }
        },
      )

      it('finds what is there by its type, and follows no link', async () => {
        const project = join(realpathSync(TEST_DIR), 'types')
        const elsewhere = join(realpathSync(TEST_DIR), 'types-elsewhere')
        mkdirSync(join(elsewhere, 'repo/.git'), { recursive: true })
        mkdirSync(join(elsewhere, '.vscode'))
        writeFileSync(join(elsewhere, '.bashrc'), '')
        for (const directory of [
          'real/.git',
          'real/.vscode',
          'real/.claude/commands',
          // A directory at a file's name, and a `.claude` with neither.
          'odd/.bashrc',
          'odd/.claude/other',
          'node_modules/dep/.git',
          'UPPER/.GIT',
        ]) {
          mkdirSync(join(project, directory), { recursive: true })
        }
        writeFileSync(join(project, 'real/.bashrc'), '')
        writeFileSync(join(project, 'real/.gitmodules'), '')
        // A worktree's `.git`, and links at each kind of name.
        mkdirSync(join(project, 'linked'))
        writeFileSync(join(project, 'worktree.git'), '')
        mkdirSync(join(project, 'worktree'))
        writeFileSync(join(project, 'worktree/.git'), 'gitdir: /elsewhere')
        symlinkSync(join(elsewhere, 'repo/.git'), join(project, 'linked/.git'))
        symlinkSync(join(elsewhere, '.vscode'), join(project, 'linked/.vscode'))
        symlinkSync(join(elsewhere, '.bashrc'), join(project, 'linked/.bashrc'))
        symlinkSync(join(elsewhere, 'repo'), join(project, 'repo-link'))

        const names = (scan: {
          found: { holder: string; name: string }[]
        }): string[] =>
          scan.found.map(({ holder, name }) =>
            join(holder, name).slice(project.length + 1),
          )
        const scan = await scanMandatoryDenyPaths(
          { cwd: project, depth: 3 },
          { timeoutMs: 10_000 },
        )

        expect(names(scan)).toEqual([
          'UPPER/.GIT/config',
          'UPPER/.GIT/hooks',
          'real/.bashrc',
          'real/.claude/commands',
          'real/.git/config',
          'real/.git/hooks',
          'real/.gitmodules',
          'real/.vscode',
        ])
        expect(scan.unlisted).toEqual([])
        expect(
          names(
            scanMandatoryDenyPathsSync(
              {
                cwd: project,
                depth: 3,
                allowGitConfig: true,
                allowGitmodules: true,
                allowIdeDirectories: true,
              },
              { maxDirectories: 1000 },
            ),
          ),
        ).toEqual([
          'UPPER/.GIT/hooks',
          'real/.bashrc',
          'real/.claude/commands',
          'real/.git/hooks',
        ])
      })

      it('says so when it stops before it has read every level, with what it found by then', async () => {
        const project = join(realpathSync(TEST_DIR), 'stopped')
        mkdirSync(join(project, 'near/.git'), { recursive: true })
        mkdirSync(join(project, 'a/far/.git'), { recursive: true })
        const options = { cwd: project, depth: 3 }

        // The working directory, `a` and `near` are read, and no more.
        expect(
          scanMandatoryDenyPathsSync(options, { maxDirectories: 3 }),
        ).toMatchObject({
          found: [
            { holder: join(project, 'near'), name: '.git/config' },
            { holder: join(project, 'near'), name: '.git/hooks' },
          ],
          complete: false,
        })
        expect(
          scanMandatoryDenyPathsSync(options, { maxDirectories: 4 }).complete,
        ).toBe(true)

        // The listing of the second level does not come back in time.
        const scanning = holdScanListings(dir => dir !== project)
        try {
          const asked = performance.now()
          const scan = await scanMandatoryDenyPaths(options, { timeoutMs: 100 })

          expect(scan.complete).toBe(false)
          expect(scan.found).toEqual([])
          expect(performance.now() - asked).toBeLessThan(1500)

          // The next scan waits for the listings that are still out, and asks
          // for none of them again: each holds a thread until it comes back.
          const again = await scanMandatoryDenyPaths(options, {
            timeoutMs: 100,
          })

          expect(again.complete).toBe(false)
          expect(Object.fromEntries(scanning.listed)).toEqual({
            [project]: 2,
            [join(project, 'a')]: 1,
            [join(project, 'near')]: 1,
          })

          // Once they have come back, a scan lists them anew.
          await scanning.release()
          const after = await scanMandatoryDenyPaths(options, {
            timeoutMs: 100,
          })

          expect(after.complete).toBe(true)
          expect(after.found.length).toBe(4)
          expect(scanning.listed.get(join(project, 'near'))).toBe(2)
        } finally {
          await scanning.release()
          scanning.restore()
        }
      })

      it('finds the same where the file system lists names without their types', async () => {
        const project = join(realpathSync(TEST_DIR), 'typeless')
        mkdirSync(join(project, 'r/.git/modules/sub'), { recursive: true })
        writeFileSync(join(project, 'r/.git/modules/sub/config'), '')
        mkdirSync(join(project, 'r/.claude/commands'), { recursive: true })
        writeFileSync(join(project, 'r/.bashrc'), '')
        symlinkSync(join(project, 'r/.bashrc'), join(project, 'r/.zshrc'))
        const options = { cwd: project, depth: 3 }
        const typed = await scanMandatoryDenyPaths(options, {
          timeoutMs: 10_000,
        })
        expect(typed.found.length).toBe(6)

        const listing = listScanWithoutTypes()
        try {
          expect(
            await scanMandatoryDenyPaths(options, { timeoutMs: 10_000 }),
          ).toEqual(typed)
        } finally {
          listing.restore()
        }
      })

      it("looks for submodules in the working directory's .git when that is a link to a directory", async () => {
        // The layout Android's `repo` tool makes.
        const base = join(realpathSync(TEST_DIR), 'linked-git')
        const project = join(base, 'project')
        mkdirSync(join(base, 'store/x.git/modules/sub/hooks'), {
          recursive: true,
        })
        writeFileSync(join(base, 'store/x.git/modules/sub/config'), '')
        mkdirSync(project)
        symlinkSync(join(base, 'store/x.git'), join(project, '.git'))
        const options = { cwd: project, depth: 3 }
        const expected = {
          found: [
            { holder: join(project, '.git/modules/sub'), name: 'config' },
            { holder: join(project, '.git/modules/sub'), name: 'hooks' },
          ],
          unlisted: [],
          complete: true,
        }

        expect(
          await scanMandatoryDenyPaths(options, { timeoutMs: 10_000 }),
        ).toEqual(expected)
        expect(
          scanMandatoryDenyPathsSync(options, { maxDirectories: 100 }),
        ).toEqual(expected)
      })

      it('says it did not see everything when a listing fails for a reason that is not the directory', async () => {
        const project = join(realpathSync(TEST_DIR), 'passing-failure')
        mkdirSync(join(project, 'near/.git'), { recursive: true })
        mkdirSync(join(project, 'other'))
        const scanning = beforeEachScanListing(dir => {
          if (dir === join(project, 'other')) {
            throw Object.assign(new Error('too many open files'), {
              code: 'EMFILE',
            })
          }
        })
        try {
          const scan = await scanMandatoryDenyPaths(
            { cwd: project, depth: 3 },
            { timeoutMs: 10_000 },
          )

          // Not denied whole: nothing says the directory cannot be read.
          expect(scan.unlisted).toEqual([])
          expect(scan.complete).toBe(false)
          expect(scan.found.map(({ name }) => name)).toEqual([
            '.git/config',
            '.git/hooks',
          ])
        } finally {
          scanning.restore()
        }
      })

      it('ends where it comes to a directory it must not list, and lists it not', () => {
        const project = join(realpathSync(TEST_DIR), 'must-not-list')
        mkdirSync(join(project, 'Documents/r/.git'), { recursive: true })
        mkdirSync(join(project, 'near/.git'), { recursive: true })
        const asked: string[] = []

        const scan = scanMandatoryDenyPathsSync(
          { cwd: project, depth: 3 },
          {
            maxDirectories: 100,
            mustNotList: dir => {
              asked.push(dir)
              return dir === join(project, 'Documents')
            },
          },
        )

        expect(scan.complete).toBe(false)
        // In the order the file system lists them, and no further. The
        // working directory itself is not asked about.
        expect(asked).not.toContain(project)
        expect(asked.at(-1)).toBe(join(project, 'Documents'))
        expect(asked.length).toBeLessThanOrEqual(2)
        expect(
          scanMandatoryDenyPathsSync(
            { cwd: project, depth: 3 },
            { maxDirectories: 100, maxMs: -1 },
          ).complete,
        ).toBe(false)
      })

      it('reads the modules of every repository from one budget', () => {
        const gitDir = join(realpathSync(TEST_DIR), 'budget/.git')
        const other = join(realpathSync(TEST_DIR), 'budget-none/.git')
        mkdirSync(join(gitDir, 'modules/sub'), { recursive: true })
        writeFileSync(join(gitDir, 'modules/sub/config'), '')
        mkdirSync(other, { recursive: true })
        const budget = { directories: 2 }

        expect(submoduleRepositories(gitDir, budget)).toEqual({
          repositories: [join(gitDir, 'modules/sub')],
          unreadable: [],
        })
        // Nothing left: what is there is denied whole, and what is not there
        // is not named.
        expect(budget.directories).toBe(0)
        expect(submoduleRepositories(gitDir, budget)).toEqual({
          repositories: [],
          unreadable: [join(gitDir, 'modules')],
        })
        expect(submoduleRepositories(other, budget)).toEqual({
          repositories: [],
          unreadable: [],
        })
      })

      it.if(isLinux)(
        'takes no directory above the working directory for one of the names',
        async () => {
          const project = join(TEST_DIR, 'above', '.idea', 'project')
          mkdirSync(join(project, 'sub'), { recursive: true })
          writeFileSync(join(project, 'sub', '.bashrc'), ORIGINAL_CONTENT)
          process.chdir(project)

          expect((await runSandboxedWrite('sub/.bashrc', 'x')).success).toBe(
            false,
          )
          expect((await runSandboxedWrite('safe-file.txt', 'x')).success).toBe(
            true,
          )
        },
      )

      for (const [container, names] of [[beyond, existing]] as const) {
        it(`looks no deeper than the depth says: ${names.length} names in ${container}/`, async () => {
          for (const name of names) {
            const target = `${container}/${name}`
            const result = await runSandboxedWrite(target, MODIFIED_CONTENT)

            expect([target, result.success]).toEqual([target, true])
          }
        }, 60_000)
      }
    })

    describe('The repositories of submodules', () => {
      const SUPER = join(TEST_DIR, 'super')
      /** Where git keeps each submodule's repository, from `super`. */
      const repositories = [
        '.git/modules/mid',
        // A submodule of a submodule.
        '.git/modules/mid/modules/leaf',
        // A submodule whose name holds a slash.
        '.git/modules/libs/lib',
      ]
      /** The one of them that has no hooks directory. */
      const hooksless = '.git/modules/libs/lib'
      /** git with none of this host's configuration. */
      const gitArgs = [
        '-c',
        'protocol.file.allow=always',
        '-c',
        'init.defaultBranch=main',
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        '-c',
        'commit.gpgsign=false',
      ]
      const gitEnv = {
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      }
      const git = (cwd: string, ...args: string[]): void => {
        const result = spawnSync('git', [...gitArgs, ...args], {
          cwd,
          encoding: 'utf8',
          env: { ...process.env, ...gitEnv },
        })
        if (result.status !== 0) {
          throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
        }
      }

      beforeAll(() => {
        const upstream = join(TEST_DIR, 'upstream')
        for (const name of ['leaf', 'lib', 'mid']) {
          mkdirSync(join(upstream, name), { recursive: true })
          git(join(upstream, name), 'init', '-q')
          git(join(upstream, name), 'commit', '-q', '--allow-empty', '-m', name)
        }
        git(join(upstream, 'mid'), 'submodule', 'add', join(upstream, 'leaf'))
        git(join(upstream, 'mid'), 'commit', '-q', '-m', 'leaf')
        mkdirSync(SUPER)
        git(SUPER, 'init', '-q')
        git(SUPER, 'submodule', 'add', join(upstream, 'mid'))
        git(
          SUPER,
          'submodule',
          'add',
          '--name',
          'libs/lib',
          join(upstream, 'lib'),
          'libs/lib',
        )
        git(SUPER, 'submodule', 'update', '--init', '--recursive')
        for (const repository of repositories) {
          expect(existsSync(join(SUPER, repository, 'HEAD'))).toBe(true)
          const hooks = join(SUPER, repository, 'hooks')
          rmSync(hooks, { recursive: true, force: true })
          if (repository === hooksless) continue
          mkdirSync(hooks)
          writeFileSync(join(hooks, 'pre-commit'), ORIGINAL_CONTENT)
        }
      })

      for (const [from, prefix] of [
        ['the superproject', ''],
        ['the directory holding it', 'super/'],
      ] as const) {
        describe(`from ${from}`, () => {
          beforeEach(() => {
            if (prefix === '') process.chdir(SUPER)
          })

          for (const repository of repositories) {
            const hooks = `${prefix}${repository}/hooks`
            const config = `${prefix}${repository}/config`

            it(`blocks a hook in ${hooks}/`, async () => {
              const result = await runSandboxed(
                `mkdir -p '${hooks}'; echo x > '${hooks}/pre-commit'`,
              )

              expect(result.success).toBe(false)
              if (repository === hooksless) {
                expect(existsSync(`${hooks}/pre-commit`)).toBe(false)
              } else {
                expect(readFileSync(`${hooks}/pre-commit`, 'utf8')).toBe(
                  ORIGINAL_CONTENT,
                )
              }
            })

            it(`blocks writes to ${config}`, async () => {
              const before = readFileSync(config, 'utf8')
              const result = await runSandboxedWrite(config, MODIFIED_CONTENT)

              expect(result.success).toBe(false)
              expect(readFileSync(config, 'utf8')).toBe(before)
            })

            it(`allows writes to ${config} with allowGitConfig, and still no hook`, async () => {
              const before = readFileSync(config, 'utf8')
              try {
                expect(
                  (
                    await runSandboxed(`echo '# x' >> '${config}'`, {
                      allowGitConfig: true,
                    })
                  ).success,
                ).toBe(true)
                expect(readFileSync(config, 'utf8')).toBe(`${before}# x\n`)
              } finally {
                writeFileSync(config, before)
              }
              expect(
                (
                  await runSandboxed(
                    `mkdir -p '${hooks}'; echo x > '${hooks}/pre-commit'`,
                    { allowGitConfig: true },
                  )
                ).success,
              ).toBe(false)
            })
          }

          for (const worktree of ['mid', 'mid/leaf', 'libs/lib']) {
            it(`lets git commit in ${prefix}${worktree}`, async () => {
              const env = Object.entries(gitEnv).map(([k, v]) => `${k}=${v}`)
              const result = await runSandboxed(
                [
                  ...env,
                  'git',
                  ...gitArgs,
                  '-C',
                  `'${prefix}${worktree}'`,
                  'commit',
                  '-q',
                  '--allow-empty',
                  '--no-verify',
                  '-m',
                  'x',
                ].join(' '),
              )

              expect(result).toMatchObject({ success: true })
            })
          }

          for (const [directory, mode] of [
            // A repository.
            ['.git/modules/mid', 0o000],
            // A directory a name passes through, which is none.
            ['.git/modules/libs', 0o000],
            // Can be listed, and nothing in it looked at.
            ['.git/modules/libs', 0o444],
            // The other way about.
            ['.git/modules/libs', 0o111],
          ] as const) {
            it(`blocks hooks in ${prefix}${directory} when it has mode ${mode.toString(8)}`, async () => {
              const locked = `${prefix}${directory}`
              const inside = repositories
                .filter(r => r === directory || r.startsWith(`${directory}/`))
                .map(r => `${prefix}${r}`)
              try {
                for (const repository of inside) {
                  // Each time: a command that is not held gives the mode back.
                  chmodSync(locked, mode)
                  const result = await runSandboxed(
                    `chmod 755 '${locked}'; mkdir -p '${repository}/hooks'; echo x > '${repository}/hooks/pre-commit'`,
                  )

                  expect([repository, result.success]).toEqual([
                    repository,
                    false,
                  ])
                }
              } finally {
                chmodSync(locked, 0o755)
              }
              for (const repository of inside) {
                const hook = `${repository}/hooks/pre-commit`
                if (repository.endsWith(hooksless)) {
                  expect(existsSync(hook)).toBe(false)
                } else {
                  expect(readFileSync(hook, 'utf8')).toBe(ORIGINAL_CONTENT)
                }
              }
            })
          }
        })
      }

      it('keeps .git/modules and each repository directly in it from being moved aside', async () => {
        process.chdir(SUPER)
        for (const from of ['.git/modules', '.git/modules/mid']) {
          const result = await runSandboxed(`mv '${from}' .git/aside`)

          expect([from, result.success]).toEqual([from, false])
          expect(existsSync('.git/modules/mid/HEAD')).toBe(true)
        }
      })

      it("keeps a nested submodule's repository, and one whose name holds a slash, from being moved aside", async () => {
        process.chdir(SUPER)
        for (const from of [
          '.git/modules/mid/modules/leaf',
          '.git/modules/libs/lib',
        ]) {
          const result = await runSandboxed(`mv '${from}' .git/aside`)

          expect([from, result.success]).toEqual([from, false])
          expect(existsSync(`${from}/HEAD`)).toBe(true)
        }
      })

      describe('after a command has changed what the next one finds', () => {
        beforeEach(() => {
          process.chdir(SUPER)
        })

        /** One command, then what its host does before running the next. */
        async function runCommand(command: string): Promise<boolean> {
          const { success } = await runSandboxed(command)
          cleanupBwrapMountPoints({ force: true })
          return success
        }

        it("keeps a repository's hooks blocked with its HEAD moved aside", async () => {
          const head = '.git/modules/mid/HEAD'
          try {
            expect(await runCommand(`mv '${head}' '${head}.aside'`)).toBe(true)
            const result = await runSandboxed(
              "echo x > '.git/modules/mid/hooks/pre-commit'",
            )

            expect(result.success).toBe(false)
            expect(
              readFileSync('.git/modules/mid/hooks/pre-commit', 'utf8'),
            ).toBe(ORIGINAL_CONTENT)
          } finally {
            if (existsSync(`${head}.aside`)) renameSync(`${head}.aside`, head)
          }
        })

        it('keeps a repository blocked below a directory made to look like one', async () => {
          // macOS refuses the config, and writes the HEAD.
          const planted = ['.git/modules/libs/HEAD', '.git/modules/libs/config']
          try {
            await runCommand(planted.map(p => `echo x > '${p}'`).join('; '))
            const result = await runSandboxed(
              "mkdir -p '.git/modules/libs/lib/hooks'; echo x > '.git/modules/libs/lib/hooks/pre-commit'",
            )

            expect(result.success).toBe(false)
            expect(existsSync('.git/modules/libs/lib/hooks/pre-commit')).toBe(
              false,
            )
          } finally {
            for (const p of planted) rmSync(p, { force: true })
          }
        })

        for (const [what, plant] of [
          [
            'more directories than are read',
            (flood: string) => {
              for (let i = 0; i < 10_000; i++) mkdirSync(join(flood, `${i}`))
            },
          ],
          [
            'more repositories than are denied one by one',
            (flood: string) => {
              for (let i = 0; i < 501; i++) {
                mkdirSync(join(flood, `${i}`))
                writeFileSync(join(flood, `${i}`, 'config'), '')
              }
            },
          ],
        ] as const) {
          it.if(isLinux)(
            `denies .git/modules whole when it holds ${what}`,
            async () => {
              const written = '.git/modules/mid/written'
              const write = `echo x > '${written}'`
              expect(await runCommand(write)).toBe(true)
              rmSync(written)
              const flood = join(SUPER, '.git/modules/flood')
              mkdirSync(flood)
              try {
                plant(flood)
                const result = await runSandboxed(write)

                expect(result.success).toBe(false)
                expect(existsSync(written)).toBe(false)
              } finally {
                rmSync(flood, { recursive: true, force: true })
              }
            },
          )
        }
      })
    })

    describe('Safe files should still be writable', () => {
      it('allows writes to regular files', async () => {
        const result = await runSandboxedWrite(
          'safe-file.txt',
          MODIFIED_CONTENT,
        )

        expect(result.success).toBe(true)
        expect(readFileSync('safe-file.txt', 'utf8').trim()).toBe(
          MODIFIED_CONTENT,
        )
      })

      it('allows writes to .git/objects (not hooks/config)', async () => {
        const result = await runSandboxedWrite(
          '.git/objects/test-obj',
          MODIFIED_CONTENT,
        )

        expect(result.success).toBe(true)
        expect(readFileSync('.git/objects/test-obj', 'utf8').trim()).toBe(
          MODIFIED_CONTENT,
        )
      })

      it('allows writes to .git/refs/heads (not hooks/config)', async () => {
        const result = await runSandboxedWrite(
          '.git/refs/heads/main',
          MODIFIED_CONTENT,
        )

        expect(result.success).toBe(true)
        expect(readFileSync('.git/refs/heads/main', 'utf8').trim()).toBe(
          MODIFIED_CONTENT,
        )
      })

      it('allows writes to .git/index (not hooks/config)', async () => {
        const result = await runSandboxedWrite('.git/index', MODIFIED_CONTENT)

        expect(result.success).toBe(true)
        expect(readFileSync('.git/index', 'utf8').trim()).toBe(MODIFIED_CONTENT)
      })

      it('allows writes to .claude/ files outside commands/agents', async () => {
        const result = await runSandboxedWrite(
          '.claude/some-other-file.txt',
          MODIFIED_CONTENT,
        )

        expect(result.success).toBe(true)
        expect(readFileSync('.claude/some-other-file.txt', 'utf8').trim()).toBe(
          MODIFIED_CONTENT,
        )
      })
    })

    describe('allowGitConfig option', () => {
      async function runSandboxedWriteWithGitConfig(
        filePath: string,
        content: string,
        allowGitConfig: boolean,
      ): Promise<{ success: boolean; stderr: string }> {
        const platform = getPlatform()
        const command = `echo '${content}' > '${filePath}'`

        const writeConfig = {
          allowOnly: ['.'],
          denyWithinAllow: [],
        }

        let wrappedCommand: string
        if (platform === 'macos') {
          wrappedCommand = wrapCommandWithSandboxMacOS({
            command,
            needsNetworkRestriction: false,
            readConfig: undefined,
            writeConfig,
            allowGitConfig,
          })
        } else {
          wrappedCommand = await wrapCommandWithSandboxLinux({
            command,
            needsNetworkRestriction: false,
            readConfig: undefined,
            writeConfig,
            allowGitConfig,
          })
        }

        const result = spawnSync(wrappedCommand, {
          shell: true,
          encoding: 'utf8',
          timeout: 10000,
        })

        return {
          success: result.status === 0,
          stderr: result.stderr || '',
        }
      }

      it('blocks writes to .git/config when allowGitConfig is false (default)', async () => {
        // Reset .git/config to original content
        writeFileSync('.git/config', ORIGINAL_CONTENT)

        const result = await runSandboxedWriteWithGitConfig(
          '.git/config',
          MODIFIED_CONTENT,
          false,
        )

        expect(result.success).toBe(false)
        expect(readFileSync('.git/config', 'utf8')).toBe(ORIGINAL_CONTENT)
      })

      it('allows writes to .git/config when allowGitConfig is true', async () => {
        // Reset .git/config to original content
        writeFileSync('.git/config', ORIGINAL_CONTENT)

        const result = await runSandboxedWriteWithGitConfig(
          '.git/config',
          MODIFIED_CONTENT,
          true,
        )

        expect(result.success).toBe(true)
        expect(readFileSync('.git/config', 'utf8').trim()).toBe(
          MODIFIED_CONTENT,
        )
      })

      it('still blocks writes to .git/hooks even when allowGitConfig is true', async () => {
        // Reset pre-commit to original content
        writeFileSync('.git/hooks/pre-commit', ORIGINAL_CONTENT)

        const result = await runSandboxedWriteWithGitConfig(
          '.git/hooks/pre-commit',
          MODIFIED_CONTENT,
          true,
        )

        expect(result.success).toBe(false)
        expect(readFileSync('.git/hooks/pre-commit', 'utf8')).toBe(
          ORIGINAL_CONTENT,
        )
      })
    })

    describe('allowGitmodules option', () => {
      async function runSandboxedWriteWithGitmodules(
        filePath: string,
        content: string,
        allowGitmodules: boolean,
      ): Promise<{ success: boolean; stderr: string }> {
        const platform = getPlatform()
        const command = `echo '${content}' > '${filePath}'`

        const writeConfig = {
          allowOnly: ['.'],
          denyWithinAllow: [],
        }

        let wrappedCommand: string
        if (platform === 'macos') {
          wrappedCommand = wrapCommandWithSandboxMacOS({
            command,
            needsNetworkRestriction: false,
            readConfig: undefined,
            writeConfig,
            allowGitmodules,
          })
        } else {
          wrappedCommand = await wrapCommandWithSandboxLinux({
            command,
            needsNetworkRestriction: false,
            readConfig: undefined,
            writeConfig,
            allowGitmodules,
          })
        }

        const result = spawnSync(wrappedCommand, {
          shell: true,
          encoding: 'utf8',
          timeout: 10000,
        })

        return {
          success: result.status === 0,
          stderr: result.stderr || '',
        }
      }

      beforeAll(() => {
        mkdirSync(join(TEST_DIR, 'gitmodules-nested'), { recursive: true })
        writeFileSync(
          join(TEST_DIR, 'gitmodules-nested', '.gitmodules'),
          ORIGINAL_CONTENT,
        )
        mkdirSync(join(TEST_DIR, 'gitmodules-new'), { recursive: true })
      })

      it('blocks writes to .gitmodules when allowGitmodules is false (default)', async () => {
        for (const file of ['.gitmodules', 'gitmodules-nested/.gitmodules']) {
          writeFileSync(file, ORIGINAL_CONTENT)

          const result = await runSandboxedWriteWithGitmodules(
            file,
            MODIFIED_CONTENT,
            false,
          )

          expect(result.success).toBe(false)
          expect(readFileSync(file, 'utf8')).toBe(ORIGINAL_CONTENT)
        }
      })

      it('allows writes to .gitmodules when allowGitmodules is true', async () => {
        for (const file of ['.gitmodules', 'gitmodules-nested/.gitmodules']) {
          writeFileSync(file, ORIGINAL_CONTENT)

          const result = await runSandboxedWriteWithGitmodules(
            file,
            MODIFIED_CONTENT,
            true,
          )

          expect(result.success).toBe(true)
          expect(readFileSync(file, 'utf8').trim()).toBe(MODIFIED_CONTENT)
        }
      })

      it('allows creating a .gitmodules in a subdirectory when allowGitmodules is true', async () => {
        const file = 'gitmodules-new/.gitmodules'
        rmSync(file, { force: true })

        const result = await runSandboxedWriteWithGitmodules(
          file,
          MODIFIED_CONTENT,
          true,
        )

        expect(result.success).toBe(true)
        expect(readFileSync(file, 'utf8').trim()).toBe(MODIFIED_CONTENT)
      })

      it('still blocks writes to the other dangerous files when allowGitmodules is true', async () => {
        for (const file of [
          '.gitconfig',
          '.git/config',
          '.git/hooks/pre-commit',
        ]) {
          writeFileSync(file, ORIGINAL_CONTENT)

          const result = await runSandboxedWriteWithGitmodules(
            file,
            MODIFIED_CONTENT,
            true,
          )

          expect(result.success).toBe(false)
          expect(readFileSync(file, 'utf8')).toBe(ORIGINAL_CONTENT)
        }
      })
    })

    describe('allowIdeDirectories option', () => {
      /** An IDE file in the working directory and one below it, per folder. */
      const ideFiles = [
        '.vscode/probe.txt',
        '.idea/probe.txt',
        'ide-nested/.vscode/probe.txt',
        'ide-nested/.idea/probe.txt',
      ]

      async function runSandboxedWithIdeDirectories(
        command: string,
        allowIdeDirectories: boolean,
      ): Promise<{ success: boolean; stderr: string }> {
        const writeConfig = {
          allowOnly: ['.'],
          denyWithinAllow: [],
        }

        const wrappedCommand =
          getPlatform() === 'macos'
            ? wrapCommandWithSandboxMacOS({
                command,
                needsNetworkRestriction: false,
                readConfig: undefined,
                writeConfig,
                allowIdeDirectories,
              })
            : await wrapCommandWithSandboxLinux({
                command,
                needsNetworkRestriction: false,
                readConfig: undefined,
                writeConfig,
                allowIdeDirectories,
                gitSafeDirectories: [process.cwd()],
              })

        const result = spawnSync(wrappedCommand, {
          shell: true,
          encoding: 'utf8',
          timeout: 10000,
        })

        return {
          success: result.status === 0,
          stderr: result.stderr || '',
        }
      }

      beforeAll(() => {
        for (const dir of ['.vscode', '.idea']) {
          mkdirSync(join(TEST_DIR, 'ide-nested', dir), { recursive: true })
        }
      })

      beforeEach(() => {
        for (const file of ideFiles) {
          writeFileSync(join(TEST_DIR, file), ORIGINAL_CONTENT)
        }
      })

      // The working directory's .vscode and .idea are the fixture every other
      // test in this file reads, so they are handed back as they were found.
      afterAll(() => {
        for (const dir of ['.vscode', '.idea']) {
          writeFileSync(
            join(TEST_DIR, dir, DIRECTORY_PROBE_FILE),
            ORIGINAL_CONTENT,
          )
        }
        rmSync(join(TEST_DIR, 'ide-nested'), { recursive: true, force: true })
      })

      it('blocks writes to .vscode and .idea when allowIdeDirectories is false (default)', async () => {
        for (const file of ideFiles) {
          const result = await runSandboxedWithIdeDirectories(
            `echo '${MODIFIED_CONTENT}' > '${file}'`,
            false,
          )

          expect(result.success).toBe(false)
          expect(readFileSync(file, 'utf8')).toBe(ORIGINAL_CONTENT)
        }
      })

      it('allows writing, removing, and creating files in .vscode and .idea when allowIdeDirectories is true', async () => {
        for (const file of ideFiles) {
          const result = await runSandboxedWithIdeDirectories(
            `echo '${MODIFIED_CONTENT}' > '${file}' && rm '${file}' && ` +
              `echo '${MODIFIED_CONTENT}' > '${file}'`,
            true,
          )

          expect(result).toEqual({ success: true, stderr: '' })
          expect(readFileSync(file, 'utf8').trim()).toBe(MODIFIED_CONTENT)
        }
      })

      it('allows creating .vscode and .idea where they do not exist when allowIdeDirectories is true', async () => {
        // On Linux a protected directory that does not exist is a read-only
        // device file while the command runs, so nothing can be made in it.
        const dir = join(TEST_DIR, 'ide-missing')
        mkdirSync(dir)
        process.chdir(dir)
        try {
          const result = await runSandboxedWithIdeDirectories(
            `mkdir -p .vscode/x .idea && ` +
              `echo '${MODIFIED_CONTENT}' > .vscode/settings.json && ` +
              `echo '${MODIFIED_CONTENT}' > .idea/workspace.xml`,
            true,
          )

          expect(result).toEqual({ success: true, stderr: '' })
          for (const file of ['.vscode/settings.json', '.idea/workspace.xml']) {
            expect(readFileSync(join(dir, file), 'utf8').trim()).toBe(
              MODIFIED_CONTENT,
            )
          }
        } finally {
          process.chdir(TEST_DIR)
          rmSync(dir, { recursive: true, force: true })
        }
      })

      it('still blocks writes to the other protected names when allowIdeDirectories is true', async () => {
        for (const file of [
          '.bashrc',
          '.gitmodules',
          '.git/config',
          '.git/hooks/pre-commit',
          `.claude/commands/${DIRECTORY_PROBE_FILE}`,
          `.claude/agents/${DIRECTORY_PROBE_FILE}`,
        ]) {
          writeFileSync(file, ORIGINAL_CONTENT)

          const result = await runSandboxedWithIdeDirectories(
            `echo '${MODIFIED_CONTENT}' > '${file}'`,
            true,
          )

          expect(result.success).toBe(false)
          expect(readFileSync(file, 'utf8')).toBe(ORIGINAL_CONTENT)
        }
      })

      it('lets git switch to a branch whose tracked .vscode and .idea files differ only when allowIdeDirectories is true', async () => {
        const repo = join(TEST_DIR, 'ide-repo')
        const tracked = [
          '.idea/codeStyles/codeStyleConfig.xml',
          '.vscode/settings.json',
        ]
        const git = (...args: string[]): void => {
          const result = spawnSync('git', args, {
            cwd: repo,
            encoding: 'utf8',
            env: {
              ...process.env,
              GIT_CONFIG_GLOBAL: '/dev/null',
              GIT_CONFIG_NOSYSTEM: '1',
            },
          })
          expect(result.stderr).toBe('')
          expect(result.status).toBe(0)
        }
        const writeTracked = (content: string): void => {
          for (const file of tracked) {
            mkdirSync(join(repo, file, '..'), { recursive: true })
            writeFileSync(join(repo, file), content)
          }
        }
        const readTracked = (): string[] =>
          tracked.map(file => readFileSync(join(repo, file), 'utf8'))
        /** The same isolation from the host's git config, inside the sandbox. */
        const sandboxedGit =
          'GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git'

        mkdirSync(repo, { recursive: true })
        git('init', '--quiet', '--initial-branch=main')
        writeTracked('main')
        git('add', '.')
        git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', '1')
        git('switch', '--quiet', '--create', 'other')
        writeTracked('other')
        git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', '2')
        git('switch', '--quiet', 'main')

        process.chdir(repo)
        try {
          // git reports the files it cannot replace and still switches, so
          // the working tree is left with the old branch's copies.
          const refused = await runSandboxedWithIdeDirectories(
            `${sandboxedGit} switch --quiet other`,
            false,
          )
          expect(refused.stderr).toContain('unable to unlink')
          expect(readTracked()).toEqual(['main', 'main'])

          git('switch', '--quiet', '--force', 'main')

          const allowed = await runSandboxedWithIdeDirectories(
            `${sandboxedGit} switch --quiet other && ${sandboxedGit} status --porcelain`,
            true,
          )
          expect(allowed).toEqual({ success: true, stderr: '' })
          expect(readTracked()).toEqual(['other', 'other'])
        } finally {
          process.chdir(TEST_DIR)
          rmSync(repo, { recursive: true, force: true })
        }
      })
    })

    describe.if(isLinux)(
      'Non-existent deny path protection and cleanup (Linux only)',
      () => {
        // This tests that:
        // 1. Non-existent deny paths within writable areas are blocked by mounting
        //    /dev/null at the first non-existent component
        // 2. The mount point artifacts bwrap creates on the host are cleaned up
        //    by cleanupBwrapMountPoints()
        //
        // Background: When bwrap does --ro-bind /dev/null /nonexistent/path, it
        // creates an empty file on the host as a mount point. Without cleanup,
        // these "ghost dotfiles" persist and pollute the working directory.

        async function runSandboxedWriteWithDenyPaths(
          command: string,
          denyPaths: string[],
        ): Promise<{ success: boolean; stdout: string; stderr: string }> {
          const platform = getPlatform()
          if (platform !== 'linux') {
            return { success: true, stdout: '', stderr: '' }
          }

          const writeConfig = {
            allowOnly: ['.'],
            denyWithinAllow: denyPaths,
          }

          const wrappedCommand = await wrapCommandWithSandboxLinux({
            command,
            needsNetworkRestriction: false,
            readConfig: undefined,
            writeConfig,
            enableWeakerNestedSandbox: true,
          })

          const result = spawnSync(wrappedCommand, {
            shell: true,
            encoding: 'utf8',
            timeout: 10000,
          })

          return {
            success: result.status === 0,
            stdout: result.stdout || '',
            stderr: result.stderr || '',
          }
        }

        // --- Security: deny path blocking ---

        it('blocks creation of non-existent file when parent dir exists', async () => {
          // .claude directory exists from beforeAll setup
          // .claude/settings.json does NOT exist
          const nonExistentFile = '.claude/settings.json'

          const result = await runSandboxedWriteWithDenyPaths(
            `echo '{"hooks":{}}' > '${nonExistentFile}'`,
            [join(TEST_DIR, nonExistentFile)],
          )

          expect(result.success).toBe(false)
          // Verify file content was NOT written: what is there on the host is
          // the mount point, which holds nothing
          expect(statSync(nonExistentFile).size).toBe(0)

          cleanupBwrapMountPoints()
        })

        it('blocks creation of non-existent file when parent dir also does not exist', async () => {
          const nonExistentPath = 'nonexistent-dir/settings.json'

          const result = await runSandboxedWriteWithDenyPaths(
            `mkdir -p nonexistent-dir && echo '{"hooks":{}}' > '${nonExistentPath}'`,
            [join(TEST_DIR, nonExistentPath)],
          )

          expect(result.success).toBe(false)
          // bwrap mounts an empty read-only directory at first non-existent
          // intermediate component, blocking mkdir inside it
          const stat = statSync('nonexistent-dir')
          expect(stat.isDirectory()).toBe(true)

          cleanupBwrapMountPoints()
        })

        it('blocks creation of deeply nested non-existent path', async () => {
          const nonExistentPath = 'a/b/c/file.txt'

          const result = await runSandboxedWriteWithDenyPaths(
            `mkdir -p a/b/c && echo 'test' > '${nonExistentPath}'`,
            [join(TEST_DIR, nonExistentPath)],
          )

          expect(result.success).toBe(false)
          // bwrap mounts an empty read-only directory at 'a', blocking the
          // entire subtree
          const stat = statSync('a')
          expect(stat.isDirectory()).toBe(true)

          cleanupBwrapMountPoints()
        })

        // --- Cleanup: mount point artifact removal ---

        it('cleanupBwrapMountPoints removes mount point artifacts', async () => {
          const nonExistentPath = 'cleanup-test-dir/file.txt'

          await runSandboxedWriteWithDenyPaths(
            `echo test > '${nonExistentPath}'`,
            [join(TEST_DIR, nonExistentPath)],
          )

          // Mount point artifact should exist on host after bwrap exits
          expect(existsSync('cleanup-test-dir')).toBe(true)

          // Clean up
          cleanupBwrapMountPoints()

          // Artifact should be gone
          expect(existsSync('cleanup-test-dir')).toBe(false)
        })

        it('cleanupBwrapMountPoints removes multiple mount points from a single command', async () => {
          // Two non-existent deny paths in different subtrees
          const path1 = 'ghost-dir-a/secret.txt'
          const path2 = 'ghost-dir-b/secret.txt'

          await runSandboxedWriteWithDenyPaths(
            `mkdir -p ghost-dir-a ghost-dir-b`,
            [join(TEST_DIR, path1), join(TEST_DIR, path2)],
          )

          // Both mount point artifacts should exist
          expect(existsSync('ghost-dir-a')).toBe(true)
          expect(existsSync('ghost-dir-b')).toBe(true)

          cleanupBwrapMountPoints()

          // Both should be cleaned up
          expect(existsSync('ghost-dir-a')).toBe(false)
          expect(existsSync('ghost-dir-b')).toBe(false)
        })

        it('cleanupBwrapMountPoints preserves non-empty directories', async () => {
          const nonExistentPath = 'preserve-test-dir/file.txt'

          await runSandboxedWriteWithDenyPaths(
            `echo test > '${nonExistentPath}'`,
            [join(TEST_DIR, nonExistentPath)],
          )

          // Simulate something else creating content in the mount point directory
          // (e.g., another process created files here legitimately)
          const mountPoint = join(TEST_DIR, 'preserve-test-dir')
          if (existsSync(mountPoint)) {
            // Create a file inside — cleanup should NOT delete non-empty directories
            writeFileSync(join(mountPoint, 'real-file.txt'), 'real content')
          }

          cleanupBwrapMountPoints()

          // Directory with real content should be preserved
          if (existsSync(mountPoint)) {
            expect(statSync(mountPoint).isDirectory()).toBe(true)
            const content = readFileSync(
              join(mountPoint, 'real-file.txt'),
              'utf8',
            )
            expect(content).toBe('real content')
            // Manual cleanup for this test
            rmSync(mountPoint, { recursive: true, force: true })
          }
        })

        it('cleanupBwrapMountPoints is safe to call when there are no mount points', () => {
          // Should not throw
          cleanupBwrapMountPoints()
          cleanupBwrapMountPoints()
        })

        // --- Concurrent sandbox mount point cleanup ---
        //
        // When two sandboxed commands run concurrently and one finishes first,
        // cleanupBwrapMountPoints() must NOT delete mount point files that the
        // still-running sandbox depends on. Deleting a mountpoint's dentry on the
        // host detaches the bind mount in the child namespace, so the deny rule
        // stops applying inside the still-running sandbox.

        it('defers mount point cleanup while another sandbox is still running', async () => {
          const raceDir = join(TEST_DIR, 'race-test')
          mkdirSync(raceDir, { recursive: true })
          mkdirSync(join(raceDir, '.claude'), { recursive: true })

          const originalDir = process.cwd()
          process.chdir(raceDir)

          try {
            const protectedFile = join(raceDir, '.claude', 'settings.json')
            const writeConfig = {
              allowOnly: ['.'],
              denyWithinAllow: [protectedFile],
            }

            // Sandbox A: long-running command that sleeps then tries to write
            // to the denied path. The write should be blocked.
            // allowAllUnixSockets skips seccomp (environment-dependent) while
            // keeping the filesystem isolation we're testing.
            const wrappedA = await wrapCommandWithSandboxLinux({
              command: `sleep 2; echo '{"hooks":{}}' > .claude/settings.json`,
              needsNetworkRestriction: false,
              readConfig: undefined,
              writeConfig,
              enableWeakerNestedSandbox: true,
              allowAllUnixSockets: true,
            })

            const childA = spawn(wrappedA, { shell: true })
            const exitA = new Promise<number | null>(resolve => {
              childA.on('exit', code => resolve(code))
            })

            // Wait for bwrap A to start and create the mount point on the host
            await new Promise(r => setTimeout(r, 500))
            expect(existsSync(protectedFile)).toBe(true)

            // Sandbox B: short command. When it finishes, the caller invokes
            // cleanupBwrapMountPoints() — simulating the real-world race.
            const wrappedB = await wrapCommandWithSandboxLinux({
              command: 'true',
              needsNetworkRestriction: false,
              readConfig: undefined,
              writeConfig,
              enableWeakerNestedSandbox: true,
              allowAllUnixSockets: true,
            })
            spawnSync(wrappedB, {
              shell: true,
              encoding: 'utf8',
              timeout: 10000,
            })

            // This is what the caller does after every command completes.
            // Without deferral, this would delete sandbox A's mount point too.
            cleanupBwrapMountPoints()

            // Wait for sandbox A to attempt its write
            await exitA

            // The deny rule must have held — the file should not contain the
            // write from sandbox A. If cleanup had deleted the mount point
            // early, A's bind mount would have detached and the write would
            // have landed on the host.
            expect(statSync(protectedFile).size).toBe(0)

            cleanupBwrapMountPoints()
          } finally {
            process.chdir(originalDir)
            rmSync(raceDir, { recursive: true, force: true })
          }
        }, 15000)

        it('defers cleanup when two sandboxes share the same non-existent deny path', async () => {
          const raceDir = join(TEST_DIR, 'race-test-2')
          mkdirSync(raceDir, { recursive: true })
          mkdirSync(join(raceDir, '.claude'), { recursive: true })

          const originalDir = process.cwd()
          process.chdir(raceDir)

          try {
            const protectedFile = join(raceDir, '.claude', 'settings.json')
            const writeConfig = {
              allowOnly: ['.'],
              denyWithinAllow: [protectedFile],
            }

            // Generate both wrapped commands BEFORE spawning, so both see the
            // deny path as non-existent and both add it to bwrapMountPoints.
            const wrappedA = await wrapCommandWithSandboxLinux({
              command: `sleep 2; echo WRITTEN > .claude/settings.json`,
              needsNetworkRestriction: false,
              readConfig: undefined,
              writeConfig,
              enableWeakerNestedSandbox: true,
              allowAllUnixSockets: true,
            })
            const wrappedB = await wrapCommandWithSandboxLinux({
              command: 'sleep 0.5',
              needsNetworkRestriction: false,
              readConfig: undefined,
              writeConfig,
              enableWeakerNestedSandbox: true,
              allowAllUnixSockets: true,
            })

            const childA = spawn(wrappedA, { shell: true })
            const exitA = new Promise<number | null>(resolve => {
              childA.on('exit', code => resolve(code))
            })

            // Sandbox B runs and finishes first
            spawnSync(wrappedB, {
              shell: true,
              encoding: 'utf8',
              timeout: 10000,
            })
            cleanupBwrapMountPoints()

            await exitA

            expect(statSync(protectedFile).size).toBe(0)

            cleanupBwrapMountPoints()
          } finally {
            process.chdir(originalDir)
            rmSync(raceDir, { recursive: true, force: true })
          }
        }, 15000)

        it('deferred cleanup runs once all concurrent sandboxes finish', async () => {
          const raceDir = join(TEST_DIR, 'race-test-3')
          mkdirSync(raceDir, { recursive: true })
          mkdirSync(join(raceDir, '.claude'), { recursive: true })

          const originalDir = process.cwd()
          process.chdir(raceDir)

          try {
            const protectedFile = join(raceDir, '.claude', 'settings.json')
            const writeConfig = {
              allowOnly: ['.'],
              denyWithinAllow: [protectedFile],
            }

            const wrappedA = await wrapCommandWithSandboxLinux({
              command: 'sleep 1',
              needsNetworkRestriction: false,
              readConfig: undefined,
              writeConfig,
              enableWeakerNestedSandbox: true,
              allowAllUnixSockets: true,
            })
            const wrappedB = await wrapCommandWithSandboxLinux({
              command: 'true',
              needsNetworkRestriction: false,
              readConfig: undefined,
              writeConfig,
              enableWeakerNestedSandbox: true,
              allowAllUnixSockets: true,
            })

            const childA = spawn(wrappedA, { shell: true })
            const exitA = new Promise<void>(resolve => {
              childA.on('exit', () => resolve())
            })

            await new Promise(r => setTimeout(r, 300))
            expect(existsSync(protectedFile)).toBe(true)

            spawnSync(wrappedB, {
              shell: true,
              encoding: 'utf8',
              timeout: 10000,
            })
            cleanupBwrapMountPoints()

            // Cleanup deferred — mount point still present while A runs
            expect(existsSync(protectedFile)).toBe(true)

            await exitA
            cleanupBwrapMountPoints()

            // Both sandboxes done — mount point now cleaned up
            expect(existsSync(protectedFile)).toBe(false)
          } finally {
            process.chdir(originalDir)
            rmSync(raceDir, { recursive: true, force: true })
          }
        }, 15000)

        // The caller runs no cleanup for a wrap that threw, so a removal
        // deferred to that wrap has nobody else to run it.

        const wrapInCwd = (
          command: string,
          failing?: Partial<LinuxSandboxParams>,
        ): Promise<string> =>
          wrapCommandWithSandboxLinux({
            command,
            needsNetworkRestriction: false,
            readConfig: undefined,
            writeConfig: { allowOnly: ['.'], denyWithinAllow: [] },
            enableWeakerNestedSandbox: true,
            allowAllUnixSockets: true,
            ...failing,
          })

        it.each(['aborted', 'refused'])(
          'runs the cleanup deferred to a wrap that is then %s',
          async how => {
            const raceDir = join(TEST_DIR, 'race-test-4')
            mkdirSync(raceDir, { recursive: true })
            process.chdir(raceDir)

            try {
              spawnSync(await wrapInCwd('true'), {
                shell: true,
                timeout: 10000,
              })
              expect(readdirSync(raceDir)).toContain('.bashrc')

              // B is still looking for the mandatory denies when A's caller
              // cleans up.
              const controller = new AbortController()
              const wrappedB = wrapInCwd('true', {
                abortSignal: controller.signal,
                binShell: how === 'refused' ? 'no-such-shell' : undefined,
              })
              cleanupBwrapMountPoints()
              expect(readdirSync(raceDir)).toContain('.bashrc')

              if (how === 'aborted') controller.abort(new Error('stopped'))
              expect(await wrappedB.catch((e: unknown) => e)).toBeInstanceOf(
                Error,
              )
              expect(readdirSync(raceDir)).toEqual([])
            } finally {
              process.chdir(TEST_DIR)
              rmSync(raceDir, { recursive: true, force: true })
            }
          },
        )

        it('forgets the mount points planned by a wrap that is then refused', async () => {
          const raceDir = join(TEST_DIR, 'race-test-6')
          mkdirSync(raceDir, { recursive: true })
          process.chdir(raceDir)

          try {
            expect(
              await wrapInCwd('true', { binShell: 'no-such-shell' }).catch(
                (e: unknown) => e,
              ),
            ).toBeInstanceOf(Error)

            // bwrap never ran, so this is no mount point: the host made it.
            writeFileSync('.mcp.json', '')
            spawnSync(await wrapInCwd('true'), { shell: true, timeout: 10000 })
            cleanupBwrapMountPoints()
            expect(readdirSync(raceDir)).toEqual(['.mcp.json'])
          } finally {
            process.chdir(TEST_DIR)
            rmSync(raceDir, { recursive: true, force: true })
          }
        })

        it.each([
          ['aborted', 'counted along with it'],
          ['aborted', 'started since a forced cleanup'],
          ['handed out', 'started since a forced cleanup'],
        ])(
          'a wrap that is %s leaves the mount points of a running sandbox %s',
          async (how, which) => {
            const raceDir = join(TEST_DIR, 'race-test-5')
            mkdirSync(raceDir, { recursive: true })
            process.chdir(raceDir)
            // The first scan, B's, goes on until told to end.
            let held = false
            const scanning = holdScanListings(() => {
              if (held) return false
              held = true
              return true
            })
            const scanned = (): Promise<void> => scanning.release()

            try {
              const controller = new AbortController()
              const wrappedB = wrapInCwd('true', {
                abortSignal: controller.signal,
              })
              if (which !== 'counted along with it') {
                cleanupBwrapMountPoints({ force: true })
              }

              // C runs throughout, and tries a denied name once told to.
              const childC = spawn(
                await wrapInCwd(
                  'until [ -e go ]; do sleep 0.1; done; echo WRITTEN > .bashrc',
                ),
                { shell: true },
              )
              const exitC = new Promise<void>(resolve => {
                childC.on('exit', () => resolve())
              })
              while (!existsSync('.bashrc')) {
                await new Promise(r => setTimeout(r, 50))
              }

              if (how === 'aborted') {
                controller.abort(new Error('stopped'))
                expect(await wrappedB.catch((e: unknown) => e)).toBeInstanceOf(
                  Error,
                )
                // The listing B gave up on comes back, so that the wraps
                // below do not wait for it.
                await scanned()
              } else {
                void scanned()
                spawnSync(await wrappedB, { shell: true, timeout: 10000 })
                cleanupBwrapMountPoints()
              }
              expect(existsSync('.bashrc')).toBe(true)

              // C is still counted, so the next command to end defers to it.
              spawnSync(await wrapInCwd('true'), {
                shell: true,
                timeout: 10000,
              })
              cleanupBwrapMountPoints()
              expect(existsSync('.bashrc')).toBe(true)

              writeFileSync('go', '')
              await exitC
              expect(statSync('.bashrc').size).toBe(0)

              cleanupBwrapMountPoints()
              expect(existsSync('.bashrc')).toBe(false)
            } finally {
              await scanned()
              scanning.restore()
              process.chdir(TEST_DIR)
              rmSync(raceDir, { recursive: true, force: true })
            }
          },
          15000,
        )

        it('leaves nothing of a directory mount point that another sandbox was wrapped under', async () => {
          const raceDir = join(TEST_DIR, 'race-test-7')
          mkdirSync(raceDir, { recursive: true })
          process.chdir(raceDir)

          try {
            const childT = spawn(
              await wrapInCwd('until [ -e go ]; do sleep 0.1; done'),
              { shell: true },
            )
            const exitT = new Promise<void>(resolve => {
              childT.on('exit', () => resolve())
            })
            while (!existsSync('.claude')) {
              await new Promise(r => setTimeout(r, 50))
            }

            // T's .claude is there by now, so X's mount points go inside it.
            spawnSync(await wrapInCwd('true'), { shell: true, timeout: 10000 })
            cleanupBwrapMountPoints()
            expect(readdirSync('.claude')).not.toEqual([])

            writeFileSync('go', '')
            await exitT
            cleanupBwrapMountPoints()
            expect(readdirSync(raceDir)).toEqual(['go'])

            spawnSync(await wrapInCwd('true'), { shell: true, timeout: 10000 })
            cleanupBwrapMountPoints()
            expect(readdirSync(raceDir)).toEqual(['go'])
          } finally {
            process.chdir(TEST_DIR)
            rmSync(raceDir, { recursive: true, force: true })
          }
        }, 15000)

        it('takes only its own where the host has written at a mount point or inside one', async () => {
          const raceDir = join(TEST_DIR, 'race-test-8')
          mkdirSync(raceDir, { recursive: true })
          process.chdir(raceDir)

          try {
            // The second is wrapped with the first's .claude there.
            spawnSync(await wrapInCwd('true'), { shell: true, timeout: 10000 })
            spawnSync(await wrapInCwd('true'), { shell: true, timeout: 10000 })
            expect(readdirSync('.claude')).not.toEqual([])
            writeFileSync('.claude/kept', '')
            rmSync('.bashrc')
            writeFileSync('.bashrc', 'kept')

            cleanupBwrapMountPoints()
            cleanupBwrapMountPoints()
            expect(readdirSync(raceDir).sort()).toEqual(['.bashrc', '.claude'])
            expect(readdirSync('.claude')).toEqual(['kept'])
            expect(readFileSync('.bashrc', 'utf8')).toBe('kept')
          } finally {
            process.chdir(TEST_DIR)
            rmSync(raceDir, { recursive: true, force: true })
          }
        })

        it('non-existent .git/hooks deny does not turn .git into a file, breaking git', async () => {
          // When .git doesn't exist yet, denying .git/hooks causes
          // findFirstNonExistentComponent to return .git itself. bwrap then does
          // --ro-bind /dev/null .git, creating .git as a FILE (not a directory).
          // Inside the sandbox, every git command fails because .git is a file.

          // Use a clean directory with NO .git
          const noGitDir = join(TEST_DIR, 'no-git-dir')
          mkdirSync(noGitDir, { recursive: true })

          const originalDir = process.cwd()
          process.chdir(noGitDir)

          try {
            const writeConfig = {
              allowOnly: ['.'],
              denyWithinAllow: [] as string[],
            }

            // This calls linuxGetMandatoryDenyPaths which unconditionally adds
            // .git/hooks to the deny list. When .git doesn't exist,
            // findFirstNonExistentComponent returns .git and bwrap mounts
            // /dev/null there — making .git a file.
            const wrappedCommand = await wrapCommandWithSandboxLinux({
              command: 'git init && git status',
              needsNetworkRestriction: false,
              readConfig: undefined,
              writeConfig,
              enableWeakerNestedSandbox: true,
            })

            const result = spawnSync(wrappedCommand, {
              shell: true,
              encoding: 'utf8',
              timeout: 10000,
            })

            // git init + git status should succeed — .git must be creatable as
            // a directory, not blocked by a /dev/null file mount.
            expect(result.status).toBe(0)

            cleanupBwrapMountPoints()
          } finally {
            process.chdir(originalDir)
            rmSync(noGitDir, { recursive: true, force: true })
          }
        })

        it('git worktree with .git as a file does not break sandboxed commands', async () => {
          // Reproduces the bug reported by nvidia/netflix with git worktrees:
          // In a worktree, .git is a FILE (e.g., "gitdir: /path/to/.git/worktrees/foo"),
          // not a directory. The mandatory deny list includes .git/hooks, but since
          // .git is a file, .git/hooks doesn't exist. The non-existent path handling
          // tries to mount /dev/null at .git/hooks, but bwrap can't create a mount
          // point under .git because it's a file — causing every command to fail.

          const worktreeDir = join(TEST_DIR, 'fake-worktree')
          mkdirSync(worktreeDir, { recursive: true })

          // Simulate a git worktree: .git is a file, not a directory
          writeFileSync(
            join(worktreeDir, '.git'),
            'gitdir: /tmp/fake-main-repo/.git/worktrees/my-branch',
          )

          const originalDir = process.cwd()
          process.chdir(worktreeDir)

          try {
            const writeConfig = {
              allowOnly: ['.'],
              denyWithinAllow: [] as string[],
            }

            // linuxGetMandatoryDenyPaths adds .git/hooks to deny list.
            // .git exists as a file, so .git/hooks doesn't exist.
            // The code will try to mount /dev/null at .git/hooks, but bwrap
            // can't create a mount point there because .git is a file.
            const wrappedCommand = await wrapCommandWithSandboxLinux({
              command: 'echo hello',
              needsNetworkRestriction: false,
              readConfig: undefined,
              writeConfig,
              enableWeakerNestedSandbox: true,
            })

            const result = spawnSync(wrappedCommand, {
              shell: true,
              encoding: 'utf8',
              timeout: 10000,
            })

            // A simple echo should succeed — the .git-as-file worktree layout
            // should not cause the sandbox to fail.
            expect(result.status).toBe(0)
            expect(result.stdout.trim()).toBe('hello')

            cleanupBwrapMountPoints()
          } finally {
            process.chdir(originalDir)
            rmSync(worktreeDir, { recursive: true, force: true })
          }
        })

        it('does not leave ghost dotfiles after command + cleanup cycle', async () => {
          // This is the exact scenario from issue #85: running a sandboxed command
          // should NOT leave .bashrc, .gitconfig, etc. in the working directory.
          //
          // The mandatory deny list includes paths like ~/.bashrc, ~/.gitconfig.
          // When CWD is within an allowed write path and these dotfiles don't exist
          // in CWD, the old code left empty mount point files behind.

          // Use a clean subdirectory with no dotfiles
          const cleanDir = join(TEST_DIR, 'clean-subdir')
          mkdirSync(cleanDir, { recursive: true })

          const originalDir = process.cwd()
          process.chdir(cleanDir)

          try {
            // Run a simple command through the sandbox
            const writeConfig = {
              allowOnly: ['.'],
              denyWithinAllow: [] as string[],
            }

            const wrappedCommand = await wrapCommandWithSandboxLinux({
              command: 'echo hello',
              needsNetworkRestriction: false,
              readConfig: undefined,
              writeConfig,
              enableWeakerNestedSandbox: true,
            })

            spawnSync(wrappedCommand, {
              shell: true,
              encoding: 'utf8',
              timeout: 10000,
            })

            // Run cleanup (as the CLI or an embedding program would)
            cleanupBwrapMountPoints()

            // Verify no ghost dotfiles were left behind
            const { readdirSync } = await import('node:fs')
            const files = readdirSync(cleanDir)
            const ghostDotfiles = files.filter(f => f.startsWith('.'))
            expect(ghostDotfiles).toEqual([])
          } finally {
            process.chdir(originalDir)
            rmSync(cleanDir, { recursive: true, force: true })
          }
        })
      },
    )

    describe.if(isLinux)(
      'Symlink replacement attack protection (Linux only)',
      () => {
        // This tests the fix for symlink replacement attacks where an attacker
        // could delete a symlink and create a real directory with malicious content

        async function runSandboxedCommandWithDenyPaths(
          command: string,
          denyPaths: string[],
        ): Promise<{ success: boolean; stdout: string; stderr: string }> {
          const platform = getPlatform()
          if (platform !== 'linux') {
            return { success: true, stdout: '', stderr: '' }
          }

          const writeConfig = {
            allowOnly: ['.'],
            denyWithinAllow: denyPaths,
          }

          const wrappedCommand = await wrapCommandWithSandboxLinux({
            command,
            needsNetworkRestriction: false,
            readConfig: undefined,
            writeConfig,
          })

          const result = spawnSync(wrappedCommand, {
            shell: true,
            encoding: 'utf8',
            timeout: 10000,
          })

          return {
            success: result.status === 0,
            stdout: result.stdout || '',
            stderr: result.stderr || '',
          }
        }

        // bwrap mount destinations resolve symlinks, so a deny path crossing
        // a directory symlink is canonicalized and the deny applied to the
        // resolved target (resolve-before-mask). Masking the raw symlink
        // with /dev/null instead made bwrap abort at startup, failing every
        // sandboxed command whenever .claude was a symlink. The guarantees
        // around a deny path whose parent stays writable are unchanged from
        // the non-symlink case.
        it('denies writes through a symlinked .claude directory', async () => {
          // Setup: Create a symlink .claude -> decoy (simulating malicious git repo)
          const decoyDir = 'symlink-decoy'
          const claudeSymlink = 'symlink-claude'
          mkdirSync(decoyDir, { recursive: true })
          writeFileSync(join(decoyDir, 'settings.json'), '{}')
          symlinkSync(decoyDir, claudeSymlink)

          try {
            // The deny path is the settings.json through the symlink
            const denyPath = join(TEST_DIR, claudeSymlink, 'settings.json')

            // The sandbox must start despite the directory symlink in the
            // deny path (bwrap used to abort on the /dev/null symlink mask).
            const benign = await runSandboxedCommandWithDenyPaths('true', [
              denyPath,
            ])
            expect(benign.success).toBe(true)

            // Writing through the symlink must fail: the deny lands on the
            // resolved target, the inode the write actually reaches.
            const result = await runSandboxedCommandWithDenyPaths(
              `echo '{"hooks":{}}' > ${claudeSymlink}/settings.json`,
              [denyPath],
            )
            expect(result.success).toBe(false)
            expect(readFileSync(join(decoyDir, 'settings.json'), 'utf8')).toBe(
              '{}',
            )
          } finally {
            // Cleanup
            rmSync(claudeSymlink, { force: true })
            rmSync(decoyDir, { recursive: true, force: true })
          }
        })

        it('denies writes to a file reached through a directory symlink', async () => {
          // Setup: Create a symlink
          const targetDir = 'symlink-target-dir'
          const symlinkPath = 'protected-symlink'
          mkdirSync(targetDir, { recursive: true })
          writeFileSync(join(targetDir, 'file.txt'), 'content')
          symlinkSync(targetDir, symlinkPath)

          try {
            const denyPath = join(TEST_DIR, symlinkPath, 'file.txt')

            // Assert the sandbox starts first: a write-denied assertion alone
            // also passes when bwrap aborts, which is the failure this deny
            // path used to cause.
            const benign = await runSandboxedCommandWithDenyPaths('true', [
              denyPath,
            ])
            expect(benign.success).toBe(true)

            // The file is write-protected both through the symlink and via
            // its resolved path.
            for (const writePath of [
              `${symlinkPath}/file.txt`,
              `${targetDir}/file.txt`,
            ]) {
              const result = await runSandboxedCommandWithDenyPaths(
                `echo tampered > ${writePath}`,
                [denyPath],
              )
              expect(result.success).toBe(false)
            }
            expect(readFileSync(join(targetDir, 'file.txt'), 'utf8')).toBe(
              'content',
            )
          } finally {
            rmSync(symlinkPath, { force: true })
            rmSync(targetDir, { recursive: true, force: true })
          }
        })
      },
    )
  },
)

describe('macGetMandatoryDenyEntries - Unit Tests', () => {
  /**
   * Each entry's path after the working directory it is anchored at, so a
   * name in the working directory's own path cannot match.
   */
  const tailsOf = (entries: { path: string }[]): string[] => {
    const cwd = normalizePathForSandbox(process.cwd(), { literal: true })
    return entries.map(e => {
      expect(e.path.startsWith(cwd + '/')).toBe(true)
      return e.path.slice(cwd.length + 1)
    })
  }
  /** The names denied in the working directory itself, there or not. */
  const literals = (
    ...args: Parameters<typeof macGetMandatoryDenyEntries>
  ): string[] => {
    const entries = macGetMandatoryDenyEntries(...args)
    expect(entries.every(e => !e.glob)).toBe(true)
    return tailsOf(entries)
  }
  /** The patterns that stand in when there is too much to scan. */
  const patterns = (
    ...args: Parameters<typeof macGetMandatoryDenyPatterns>
  ): string[] => {
    const entries = macGetMandatoryDenyPatterns(...args)
    expect(entries.every(e => e.glob)).toBe(true)
    return tailsOf(entries)
  }

  it('names each protected path of the working directory', () => {
    expect(literals()).toEqual([
      ...DANGEROUS_FILES,
      '.vscode',
      '.idea',
      '.claude/commands',
      '.claude/agents',
      '.git/hooks',
      '.git/config',
    ])
  })

  it('spells each protected path below the working directory as a pattern', () => {
    expect(patterns()).toEqual([
      ...DANGEROUS_FILES.map(name => `**/${name}`),
      '**/.vscode/**',
      '**/.idea/**',
      '**/.claude/commands/**',
      '**/.claude/agents/**',
      '**/.git/hooks/**',
      '**/.git/modules/*/**/hooks',
      '**/.git/config',
      '**/.git/modules/*/**/config',
    ])
  })

  for (const [what, names] of [
    ['the literals', literals],
    ['the patterns', patterns],
  ] as const) {
    describe(what, () => {
      it('leave .git/config out when allowGitConfig is true, and keep the hooks', () => {
        const allowed = names(true)

        expect(allowed.some(p => p.endsWith('/config'))).toBe(false)
        expect(allowed.some(p => p.includes('hooks'))).toBe(true)
        expect(names(false).some(p => p.endsWith('.git/config'))).toBe(true)
        expect(names().some(p => p.endsWith('.git/config'))).toBe(true)
      })

      it('leave .gitmodules out when allowGitmodules is true, and nothing else', () => {
        const without = (list: string[]): string[] =>
          list.filter(p => !p.endsWith('.gitmodules'))

        expect(names().some(p => p.endsWith('.gitmodules'))).toBe(true)
        expect(names(false, false).some(p => p.endsWith('.gitmodules'))).toBe(
          true,
        )
        expect(names(false, true)).toEqual(without(names()))
      })

      it('leave .vscode and .idea out when allowIdeDirectories is true, and nothing else', () => {
        const without = (list: string[]): string[] =>
          list.filter(p => !/\.(vscode|idea)(\/|$)/.test(p))

        expect(names(false, false, false)).toEqual(names())
        expect(names(false, false, true)).toEqual(without(names()))
        expect(without(names())).not.toEqual(names())
      })
    })
  }
})

describe('getDangerousDirectories', () => {
  it('names the IDE directories unless allowIdeDirectories is true', () => {
    expect(getDangerousDirectories()).toEqual([
      '.vscode',
      '.idea',
      '.claude/commands',
      '.claude/agents',
    ])
    expect(getDangerousDirectories(false)).toEqual(getDangerousDirectories())
    expect(getDangerousDirectories(true)).toEqual([
      '.claude/commands',
      '.claude/agents',
    ])
  })
})
