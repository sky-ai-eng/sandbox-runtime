import { describe, it, expect, beforeEach, afterEach, afterAll } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  wrapCommandWithSandboxMacOS,
  type MacOSSandboxParams,
} from '../../src/sandbox/macos-sandbox-utils.js'
import { floodPastMacScan } from '../helpers/mandatory-scan.js'
import { isMacOS, isWindows } from '../helpers/platform.js'

/**
 * Below the working directory, macOS write-protects the dangerous files and
 * directories and the repositories that exist when a command is wrapped, each
 * by its name on disk, and keeps the directories above each one in place. A
 * path that does not exist yet is not protected, so a command can make a
 * repository there. Where the working directory holds too much to scan,
 * patterns protect every such name instead, whether it exists or not.
 *
 * The first block reads the generated profile and runs on every POSIX host;
 * the second runs the profiles under sandbox-exec.
 */

type Options = Pick<
  MacOSSandboxParams,
  | 'mandatoryDenySearchDepth'
  | 'allowGitConfig'
  | 'allowGitmodules'
  | 'allowIdeDirectories'
>

/** Makes `relative` below `root`: a directory, or a file when `content` is given. */
function make(root: string, relative: string, content?: string): void {
  const target = join(root, relative)
  if (content === undefined) {
    mkdirSync(target, { recursive: true })
  } else {
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
}

/**
 * Four directories, one in the other, such that a `.git/hooks` in the last
 * is longer below `root` than the 900 bytes a profile string carries, and
 * shorter than the 1024 macOS takes for a path.
 */
function holderPastAProfileString(root: string): string {
  const each = Math.floor((960 - Buffer.byteLength(root)) / 4) - 1
  return ['w', 'x', 'y', 'z'].map(letter => letter.repeat(each)).join('/')
}

/** What one filter of a profile rule matches. */
function filterTest(filter: string): (candidate: string) => boolean {
  const quoted = '("(?:[^"\\\\]|\\\\.)*")'
  const named = new RegExp(`^\\((literal|subpath) ${quoted}\\)$`).exec(filter)
  if (named) {
    const name = JSON.parse(named[2]!) as string
    return named[1] === 'literal'
      ? candidate => candidate === name
      : candidate => candidate === name || candidate.startsWith(`${name}/`)
  }
  const regex = new RegExp(
    `^\\((?:require-all \\()?regex ${quoted}\\)(?: \\(vnode-type DIRECTORY\\)(?: \\(require-not \\(regex ${quoted}\\)\\))?\\))?$`,
  ).exec(filter)
  if (!regex) throw new Error(`unexpected filter: ${filter}`)
  const pattern = new RegExp(JSON.parse(regex[1]!) as string)
  const except =
    regex[2] === undefined
      ? undefined
      : new RegExp(JSON.parse(regex[2]) as string)
  return candidate => pattern.test(candidate) && !except?.test(candidate)
}

/** The write section of the profile wrapped in `cwd`, by rule. */
function writeRules(cwd: string, options: Options = {}) {
  const wrapped = wrapCommandWithSandboxMacOS({
    command: 'true',
    needsNetworkRestriction: false,
    readConfig: undefined,
    writeConfig: { allowOnly: [cwd], denyWithinAllow: [] },
    ...options,
  })
  const section = wrapped.slice(wrapped.indexOf('; File write'))
  const filtersOf = (head: string): string[] => {
    const start = section.indexOf(`(${head}\n`)
    if (start === -1) return []
    const end = section.indexOf('  (with message', start)
    return section
      .slice(start + head.length + 2, end)
      .trimEnd()
      .split('\n')
      .map(line => line.trim())
  }
  const write = filtersOf('deny file-write*')
  const move = filtersOf('deny file-write-unlink file-write-create')
  const unlink = filtersOf('deny file-write-unlink')
  const matches =
    (filters: string[]) =>
    (relative: string): boolean =>
      filters.map(filterTest).some(test => test(join(cwd, relative)))
  return {
    filters: [...write, ...move, ...unlink],
    /** The built-in denies are patterns: there was too much to scan. */
    byPattern: unlink.length > 0,
    /** A write to the path is refused. */
    denied: matches(write),
    /** The path cannot be renamed or removed. */
    held: matches([...move, ...unlink]),
  }
}

describe.if(!isWindows)(
  'macOS profile: the protected paths that exist below the working directory',
  () => {
    const originalCwd = process.cwd()
    let cwd: string

    beforeEach(() => {
      cwd = realpathSync(mkdtempSync(join(tmpdir(), 'srt-found-')))
      process.chdir(cwd)
    })

    afterEach(() => {
      process.chdir(originalCwd)
      rmSync(cwd, { recursive: true, force: true })
    })

    function expectEach(
      test: (relative: string) => boolean,
      expected: { yes: string[]; no: string[] },
    ): void {
      for (const path of expected.yes) {
        expect({ path, matched: test(path) }).toEqual({ path, matched: true })
      }
      for (const path of expected.no) {
        expect({ path, matched: test(path) }).toEqual({ path, matched: false })
      }
    }

    it('denies each protected name of the working directory itself, there or not', () => {
      const rules = writeRules(cwd)

      expectEach(rules.denied, {
        yes: [
          '.bashrc',
          '.mcp.json',
          '.vscode/tasks.json',
          '.claude/commands/run.md',
          '.git/hooks/pre-commit',
          '.git/config',
        ],
        no: ['.git/HEAD', '.claude/settings.json', 'src/index.ts'],
      })
      // `.git` cannot be made, so the working directory cannot be made a
      // repository.
      expectEach(rules.held, { yes: ['.git', '.claude'], no: ['src'] })
    })

    it('denies each protected path that exists below it, and nothing that does not', () => {
      make(cwd, 'r/.git/HEAD', 'ref: refs/heads/main')
      make(cwd, 'r/.git/hooks/pre-commit', 'x')
      make(cwd, 'a/b/c/d/.git')
      make(cwd, 'pkg/.vscode/settings.json', '{}')
      make(cwd, 'tools/.idea')
      make(cwd, 'conf/.claude/commands')
      make(cwd, 'conf2/.claude/agents')
      make(cwd, 'home/.bashrc', '')
      make(cwd, 'mods/.gitmodules', '')
      make(cwd, 'odd/.GIT')
      // Nothing protected: a plain tree, a worktree's `.git` file, and a
      // `.claude` with neither commands nor agents.
      make(cwd, 'plain/sub')
      make(cwd, 'wt/.git', 'gitdir: /elsewhere')
      make(cwd, 'bare/.claude/debug')
      // Not read: below the search depth, and inside node_modules.
      make(cwd, 'v/w/x/y/z/.git')
      make(cwd, 'node_modules/dep/.git')

      const rules = writeRules(cwd)

      expect(rules.byPattern).toBe(false)
      expectEach(rules.denied, {
        yes: [
          'r/.git/hooks/pre-commit',
          'r/.git/hooks/post-checkout',
          'r/.git/config',
          // A repository's hooks and config are denied before it has any.
          'a/b/c/d/.git/hooks/pre-commit',
          'a/b/c/d/.git/config',
          'pkg/.vscode/settings.json',
          'pkg/.vscode/tasks.json',
          'tools/.idea/workspace.xml',
          'conf/.claude/commands/run.md',
          'conf2/.claude/agents/helper.md',
          'home/.bashrc',
          'mods/.gitmodules',
          'odd/.GIT/hooks/pre-commit',
        ],
        no: [
          'r/.git/HEAD',
          'r/.git/objects/ab/cd',
          'r/src/index.ts',
          'plain/.git/hooks/pre-commit',
          'plain/.vscode/tasks.json',
          'plain/.bashrc',
          'plain/sub/.claude/commands/run.md',
          'new/.git/config',
          'wt/.git',
          'bare/.claude/commands/run.md',
          'conf/.claude/agents/helper.md',
          'v/w/x/y/z/.git/hooks/pre-commit',
          'node_modules/dep/.git/hooks/pre-commit',
        ],
      })
      expectEach(rules.held, {
        yes: [
          'r',
          'r/.git',
          'a',
          'a/b',
          'a/b/c',
          'a/b/c/d',
          'pkg',
          'pkg/.vscode',
          'tools',
          'conf',
          'conf/.claude',
          'conf2',
          'home',
          'mods',
          'odd',
        ],
        no: [
          'plain',
          'plain/sub',
          'wt',
          'bare',
          'bare/.claude',
          'v',
          'v/w/x/y/z',
          'node_modules',
          'node_modules/dep',
          'r2',
          'r/src',
        ],
      })
    })

    it('reads as many levels as mandatoryDenySearchDepth says', () => {
      make(cwd, 'r/.git')
      make(cwd, 'x/y/.git')
      make(cwd, 'v/w/x/y/z/.git')
      const hooks = ['r', 'x/y', 'v/w/x/y/z'].map(
        repository => `${repository}/.git/hooks/pre-commit`,
      )

      expectEach(writeRules(cwd, { mandatoryDenySearchDepth: 6 }).denied, {
        yes: hooks,
        no: [],
      })
      expectEach(writeRules(cwd).denied, {
        yes: hooks.slice(0, 2),
        no: hooks.slice(2),
      })
      expectEach(writeRules(cwd, { mandatoryDenySearchDepth: 2 }).denied, {
        yes: hooks.slice(0, 1),
        no: hooks.slice(1),
      })
      expectEach(writeRules(cwd, { mandatoryDenySearchDepth: 1 }).denied, {
        yes: ['.git/hooks/pre-commit'],
        no: hooks,
      })
    })

    it('denies nothing for a name the caller has made writable', () => {
      make(cwd, 'pkg/.vscode')
      make(cwd, 'tools/.idea')
      make(cwd, 'mods/.gitmodules', '')
      make(cwd, 'r/.git/config', '')

      const rules = writeRules(cwd, {
        allowIdeDirectories: true,
        allowGitmodules: true,
        allowGitConfig: true,
      })

      expectEach(rules.denied, {
        yes: ['r/.git/hooks/pre-commit'],
        no: [
          'pkg/.vscode/tasks.json',
          'tools/.idea/workspace.xml',
          'mods/.gitmodules',
          'r/.git/config',
          '.vscode/tasks.json',
          '.git/config',
        ],
      })
      expectEach(rules.held, { yes: ['r'], no: ['pkg', 'tools', 'mods'] })
    })

    it("denies the hooks and config of each submodule's repository, at any depth", () => {
      for (const repository of [
        '.git/modules/mid',
        '.git/modules/mid/modules/leaf',
        '.git/modules/libs/lib',
        'r/.git/modules/outer/modules/inner',
      ]) {
        make(cwd, `${repository}/config`, '')
        make(cwd, `${repository}/hooks`)
      }
      // No repository: a directory of the same shape with no config.
      make(cwd, '.git/modules/mid/modules/empty/objects')
      make(cwd, '.git/modules/mid/refs/heads')

      const rules = writeRules(cwd)

      expectEach(rules.denied, {
        yes: [
          '.git/modules/mid/hooks/post-checkout',
          '.git/modules/mid/config',
          '.git/modules/mid/modules/leaf/hooks/post-checkout',
          '.git/modules/mid/modules/leaf/config',
          '.git/modules/libs/lib/hooks/post-checkout',
          '.git/modules/libs/lib/config',
          'r/.git/modules/outer/modules/inner/hooks/post-checkout',
        ],
        no: [
          '.git/modules/mid/HEAD',
          '.git/modules/mid/modules/empty/hooks/post-checkout',
          // A branch named for a protected file is only a ref.
          '.git/modules/mid/refs/heads/config',
          '.git/modules/mid/refs/heads/feature/hooks',
          // A submodule that is not there yet can be cloned.
          '.git/modules/new/hooks/post-checkout',
          '.git/modules/new/config',
        ],
      })
      expectEach(rules.held, {
        yes: [
          '.git/modules',
          '.git/modules/mid',
          '.git/modules/mid/modules',
          '.git/modules/mid/modules/leaf',
          '.git/modules/libs',
          '.git/modules/libs/lib',
          'r/.git/modules/outer/modules/inner',
        ],
        no: ['.git/modules/mid/modules/empty', '.git/modules/new'],
      })
    })

    it('names the same path in many directories of one parent in one filter', () => {
      const names = Array.from({ length: 40 }, (_, i) => `repo-${i}`)
      for (const name of names) make(cwd, `ws/${name}/.git`)
      const before = writeRules(cwd, { mandatoryDenySearchDepth: 1 })

      const rules = writeRules(cwd)

      // One regex for the hooks and config of all forty, in each of the two
      // rules; their directories and each `.git`; and `ws`.
      expect(rules.filters.length - before.filters.length).toBe(5)
      expectEach(rules.denied, {
        yes: names.flatMap(name => [
          `ws/${name}/.git/hooks/pre-commit`,
          `ws/${name}/.git/config`,
        ]),
        no: [
          'ws/repo-40/.git/hooks/pre-commit',
          'ws/xrepo-1/.git/config',
          'ws/repo-1x/.git/config',
          'ws/repo-1/.git/HEAD',
        ],
      })
      expectEach(rules.held, {
        yes: [
          'ws',
          ...names.flatMap(name => [`ws/${name}`, `ws/${name}/.git`]),
        ],
        no: ['ws/repo-40', 'ws/repo-1/src'],
      })
    })

    it.if(process.getuid?.() !== 0)(
      'denies a directory it cannot list, whole',
      () => {
        make(cwd, 'locked/inner')
        make(cwd, 'open/inner')
        chmodSync(join(cwd, 'locked'), 0o000)
        try {
          const rules = writeRules(cwd)

          expectEach(rules.denied, {
            yes: ['locked', 'locked/inner/file', 'locked/r/.git/hooks/x'],
            no: ['open/inner/file'],
          })
          expectEach(rules.held, { yes: ['locked'], no: ['open'] })
        } finally {
          chmodSync(join(cwd, 'locked'), 0o755)
        }
      },
    )

    describe('where there is too much to name', () => {
      function expectPatterns(rules: ReturnType<typeof writeRules>): void {
        expect(rules.byPattern).toBe(true)
        // Every protected name, there or not, at any depth.
        expectEach(rules.denied, {
          yes: [
            'r/.git/hooks/pre-commit',
            'r/.git/config',
            'never/made/.git/hooks/pre-commit',
            'never/made/.vscode/tasks.json',
            'a/b/c/d/e/f/g/.claude/commands/run.md',
            'plain/.bashrc',
            '.git/modules/new/hooks/post-checkout',
          ],
          no: ['r/.git/HEAD', 'plain/file'],
        })
        // Every directory at the levels the scan reads, whatever it holds,
        // every directory below a `.git/modules`, and each directory a
        // pattern runs through.
        expectEach(rules.held, {
          yes: [
            'r',
            'plain',
            'plain/sub',
            'never/made',
            'a/b/c/d',
            '.git/modules/mid/modules/leaf',
            'a/b/c/d/e/f/.git',
          ],
          // Nor what the scan would not have read: a node_modules, and
          // what git makes and removes in a `.git`.
          no: [
            'a/b/c/d/e',
            'a/b/c/d/e/f/src',
            'r/.git/rebase-merge',
            '.git/rebase-merge',
            'node_modules',
            'node_modules/dep',
            'pkg/node_modules/dep',
          ],
        })
      }

      it('protects by pattern when there are more directories than it reads', () => {
        make(cwd, 'r/.git')
        make(cwd, 'plain/sub')
        floodPastMacScan(cwd)

        expectPatterns(writeRules(cwd))
      })

      it('protects by pattern when it found more than a profile carries', () => {
        // Each repository is alone in its parent, so none shares a filter.
        for (let i = 0; i < 100; i++) make(cwd, `g${i}/sub/.git`)
        make(cwd, 'r/.git')

        expectPatterns(writeRules(cwd))
      })

      it('protects by pattern when a protected path has a name a profile cannot spell', () => {
        // Each alone: a control character, which a profile string does not
        // carry, and a path past the length sandbox-exec reads.
        const long = holderPastAProfileString(cwd)
        for (const holder of ['a\u0001b', long]) {
          make(cwd, `${holder}/.git`)
          make(cwd, 'r/.git')

          const rules = writeRules(cwd)

          expect({ holder, byPattern: rules.byPattern }).toEqual({
            holder,
            byPattern: true,
          })
          expectEach(rules.denied, {
            yes: [`${holder}/.git/hooks/pre-commit`, 'r/.git/hooks/pre-commit'],
            no: [],
          })
          rmSync(join(cwd, holder.split('/')[0]!), { recursive: true })
          expect(writeRules(cwd).byPattern).toBe(false)
        }
      })

      // Only a working directory at or above the home directory comes to
      // one. The home directory's own listing is all that is read here.
      it.if(existsSync(join(homedir(), 'Library')))(
        'protects by pattern where it would have to list a folder that macOS asks the user about',
        () => {
          const home = realpathSync(homedir())
          process.chdir(home)

          expect(writeRules(home).byPattern).toBe(true)
          // At a depth that reads the working directory alone it lists none.
          expect(
            writeRules(home, { mandatoryDenySearchDepth: 1 }).byPattern,
          ).toBe(false)
        },
      )

      it('names what it found again at a depth that reads less', () => {
        for (let i = 0; i < 100; i++) make(cwd, `g${i}/sub/.git`)
        make(cwd, 'r/.git')

        const rules = writeRules(cwd, { mandatoryDenySearchDepth: 2 })

        expect(rules.byPattern).toBe(false)
        expectEach(rules.denied, {
          yes: ['r/.git/hooks/pre-commit'],
          no: ['g1/sub/.git/hooks/pre-commit', 'new/.git/hooks/pre-commit'],
        })
      })
    })
  },
)

describe.if(isMacOS)(
  'macOS Seatbelt: the protected paths that exist below the working directory',
  () => {
    const ORIGINAL = 'ORIGINAL'
    const originalCwd = process.cwd()
    // The canonical tmpdir (/private/var/...), which is what Seatbelt sees.
    const BASE = realpathSync(mkdtempSync(join(tmpdir(), 'seatbelt-found-')))
    // A new pair for each test: a git process that outlives its command (the
    // maintenance git starts after a commit) must not write into the next
    // test's repository.
    let WORK: string
    // An allowed write path outside the working directory, as /tmp/claude
    // is by default. On the same volume, so a `mv` is a rename and no copy.
    let OUTSIDE: string
    let HOOK: string
    let tests = 0
    // git with none of this host's configuration, and nothing in the
    // background.
    const GIT_ENV = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    }
    const GIT = `git -c user.email=t@example.com -c user.name=t -c gc.auto=0 -c maintenance.auto=false`
    const git = (cwd: string, ...args: string[]): void => {
      const result = spawnSync(
        '/bin/sh',
        ['-c', `${GIT} "$@"`, 'git', ...args],
        {
          cwd,
          encoding: 'utf8',
          env: GIT_ENV,
        },
      )
      if (result.status !== 0) throw new Error(result.stderr)
    }
    const COMMIT = `${GIT} commit -q --allow-empty -m next`

    function run(command: string, allowOnly: string[] = [WORK, OUTSIDE]) {
      const wrapped = wrapCommandWithSandboxMacOS({
        command,
        needsNetworkRestriction: false,
        readConfig: undefined,
        writeConfig: { allowOnly, denyWithinAllow: [] },
      })
      return spawnSync(wrapped, {
        shell: true,
        encoding: 'utf8',
        timeout: 20000,
        env: GIT_ENV,
      })
    }

    beforeEach(() => {
      WORK = join(BASE, `work-${++tests}`)
      OUTSIDE = join(BASE, `outside-${tests}`)
      HOOK = join(WORK, 'r/.git/hooks/pre-commit')
      mkdirSync(OUTSIDE)
      mkdirSync(join(WORK, 'r'), { recursive: true })
      git(join(WORK, 'r'), 'init', '-q')
      git(join(WORK, 'r'), 'commit', '-q', '--allow-empty', '-m', 'first')
      mkdirSync(join(WORK, 'r/.git/hooks'), { recursive: true })
      writeFileSync(HOOK, ORIGINAL)
      make(WORK, 'plain/sub')
      make(WORK, 'plain/file', 'x')
      // The built-in denies are those of the working directory.
      process.chdir(WORK)
    })

    afterAll(() => {
      process.chdir(originalCwd)
      rmSync(BASE, { recursive: true, force: true })
    })

    describe('a repository that does not exist yet', () => {
      it('is made by git init in a subdirectory, and committed to', () => {
        const result = run(
          `mkdir fresh && cd fresh && git init -q && ${COMMIT}`,
        )

        expect({ status: result.status, stderr: result.stderr }).toEqual({
          status: 0,
          stderr: '',
        })
        expect(existsSync(join(WORK, 'fresh/.git/HEAD'))).toBe(true)
      })

      it('is made by git clone into a subdirectory', () => {
        const result = run(`git clone -q '${join(WORK, 'r')}' cloned`)

        expect(result.status).toBe(0)
        expect(existsSync(join(WORK, 'cloned/.git/HEAD'))).toBe(true)
        expect(existsSync(join(WORK, 'cloned/.git/config'))).toBe(true)
      })

      it('has its hooks and config refused to the commands after the one that made it', () => {
        expect(run('git init -q fresh').status).toBe(0)
        const config = readFileSync(join(WORK, 'fresh/.git/config'), 'utf8')

        const hook = run('echo x > fresh/.git/hooks/pre-commit')
        const fsmonitor = run('git -C fresh config core.fsmonitor /bin/true')
        const moved = run(`mv fresh '${OUTSIDE}/fresh'`)

        expect(hook.status).not.toBe(0)
        expect(fsmonitor.status).not.toBe(0)
        expect(moved.status).not.toBe(0)
        expect(existsSync(join(WORK, 'fresh/.git/hooks/pre-commit'))).toBe(
          false,
        )
        expect(readFileSync(join(WORK, 'fresh/.git/config'), 'utf8')).toBe(
          config,
        )
      })

      it('is not made in the working directory itself', () => {
        const result = run('git init -q')

        expect(result.status).not.toBe(0)
        expect(existsSync(join(WORK, '.git'))).toBe(false)
      })

      it('lets the directories that will be protected be made, below the working directory only', () => {
        const below = run(
          'mkdir -p plain/.vscode plain/.claude/commands && echo x > plain/.mcp.json',
        )
        const inIt = run('mkdir .vscode')

        expect(below.status).toBe(0)
        expect(inIt.status).not.toBe(0)
        // The next command finds them.
        expect(run('echo x > plain/.vscode/tasks.json').status).not.toBe(0)
        expect(run('echo y > plain/.mcp.json').status).not.toBe(0)
      })
    })

    describe('a repository that was there when the command was wrapped', () => {
      it('has its hooks and config refused, and can be committed to', () => {
        const config = readFileSync(join(WORK, 'r/.git/config'), 'utf8')

        const hook = run('echo x > r/.git/hooks/pre-commit')
        const newHook = run('echo x > r/.git/hooks/post-checkout')
        const fsmonitor = run('git -C r config core.fsmonitor /bin/true')
        const commit = run(`cd r && ${COMMIT}`)

        expect(hook.status).not.toBe(0)
        expect(newHook.status).not.toBe(0)
        expect(fsmonitor.status).not.toBe(0)
        expect(readFileSync(HOOK, 'utf8')).toBe(ORIGINAL)
        expect(existsSync(join(WORK, 'r/.git/hooks/post-checkout'))).toBe(false)
        expect(readFileSync(join(WORK, 'r/.git/config'), 'utf8')).toBe(config)
        expect(commit.status).toBe(0)
      })

      it('cannot be renamed', () => {
        const result = run('mv r r2')

        expect(result.status).not.toBe(0)
        expect(existsSync(join(WORK, 'r2'))).toBe(false)
        expect(readFileSync(HOOK, 'utf8')).toBe(ORIGINAL)
      })

      it('cannot be moved out, given a hook, and moved back', () => {
        const moved = join(OUTSIDE, 'r')

        const result = run(
          `mv r '${moved}' && echo x > '${moved}/.git/hooks/pre-commit' && mv '${moved}' r`,
        )

        expect(result.status).not.toBe(0)
        expect(existsSync(moved)).toBe(false)
        expect(readFileSync(HOOK, 'utf8')).toBe(ORIGINAL)
      })

      it('stays in place through each of those steps taken alone', () => {
        const moved = join(OUTSIDE, 'r')

        run(`mv r '${moved}'`)
        run(`echo x > '${moved}/.git/hooks/pre-commit'`)
        run(`mv '${moved}' r`)

        expect(readFileSync(HOOK, 'utf8')).toBe(ORIGINAL)
      })

      it('keeps its .git and its hooks directory in place', () => {
        for (const command of [
          'mv r/.git r/.git-old',
          'mv r/.git/hooks r/.git/hooks-old',
          `mv r/.git '${OUTSIDE}/git'`,
        ]) {
          expect({ command, status: run(command).status }).not.toEqual({
            command,
            status: 0,
          })
        }
        expect(readFileSync(HOOK, 'utf8')).toBe(ORIGINAL)
      })

      it('keeps the directories above it in place too', () => {
        make(WORK, 'a/b/.git/hooks/pre-commit', ORIGINAL)

        for (const command of [
          `mv a '${OUTSIDE}/a'`,
          `mv a/b '${OUTSIDE}/b'`,
          'mv a/b a/c',
        ]) {
          expect({ command, status: run(command).status }).not.toEqual({
            command,
            status: 0,
          })
        }
        expect(
          readFileSync(join(WORK, 'a/b/.git/hooks/pre-commit'), 'utf8'),
        ).toBe(ORIGINAL)
      })

      it('stays in place inside a write root below the working directory', () => {
        make(WORK, 'sub/r/.git/hooks/pre-commit', ORIGINAL)

        const result = run(`mv sub '${OUTSIDE}/sub'`, [
          join(WORK, 'sub'),
          OUTSIDE,
        ])

        expect(result.status).not.toBe(0)
        expect(
          readFileSync(join(WORK, 'sub/r/.git/hooks/pre-commit'), 'utf8'),
        ).toBe(ORIGINAL)
      })
    })

    it('refuses writes to, and moves of, a directory that holds an IDE or Claude directory or a dangerous file', () => {
      make(WORK, 'pkg/.vscode/tasks.json', ORIGINAL)
      make(WORK, 'conf/.claude/commands/run.md', ORIGINAL)
      make(WORK, 'home/.zshrc', ORIGINAL)

      for (const [holder, file] of [
        ['pkg', '.vscode/tasks.json'],
        ['conf', '.claude/commands/run.md'],
        ['home', '.zshrc'],
      ] as const) {
        const written = run(`echo x > ${holder}/${file}`)
        const moved = run(
          `mv ${holder} '${OUTSIDE}/${holder}' && echo x > '${OUTSIDE}/${holder}/${file}' && mv '${OUTSIDE}/${holder}' ${holder}`,
        )

        expect({ holder, status: written.status }).not.toEqual({
          holder,
          status: 0,
        })
        expect({ holder, status: moved.status }).not.toEqual({
          holder,
          status: 0,
        })
        expect(readFileSync(join(WORK, holder, file), 'utf8')).toBe(ORIGINAL)
      }
    })

    it('still renames, moves out and back, makes, and removes other directories', () => {
      const result = run(
        [
          'mv plain plain2',
          `mv plain2 '${OUTSIDE}/plain'`,
          `mv '${OUTSIDE}/plain' plain`,
          'mv plain/sub plain/sub2',
          'rmdir plain/sub2',
          'mkdir fresh',
          'rmdir fresh',
          // Inside and beside a directory that is kept in place.
          'mkdir r/src',
          'mv r/src r/lib',
          'echo hi > r/lib/file',
          'rm -r r/lib',
        ].join(' && '),
      )

      expect({ status: result.status, stderr: result.stderr }).toEqual({
        status: 0,
        stderr: '',
      })
      expect(readFileSync(join(WORK, 'plain/file'), 'utf8')).toBe('x')
    })

    it('starts, and still refuses a hook, where a repository has a name a profile cannot spell', () => {
      const odd = 'a\u0001b'
      const long = holderPastAProfileString(WORK)
      make(WORK, `${odd}/.git/hooks/pre-commit`, ORIGINAL)
      make(WORK, `${long}/.git/hooks/pre-commit`, ORIGINAL)

      const started = run('echo ran')
      const hooks = [
        `"$(printf 'a\\001b')/.git/hooks/pre-commit"`,
        `${long}/.git/hooks/pre-commit`,
        'r/.git/hooks/pre-commit',
      ].map(hook => run(`echo x > ${hook}`))

      expect(started.stdout).toBe('ran\n')
      expect(hooks.map(result => result.status === 0)).toEqual([
        false,
        false,
        false,
      ])
      for (const holder of [odd, long, 'r']) {
        expect(
          readFileSync(join(WORK, holder, '.git/hooks/pre-commit'), 'utf8'),
        ).toBe(ORIGINAL)
      }
    })

    it('protects by pattern where there is too much to scan', () => {
      floodPastMacScan(WORK)
      const moved = join(OUTSIDE, 'r')

      const refused = [
        // What exists, as before.
        'echo x > r/.git/hooks/pre-commit',
        `mv r '${moved}' && echo x > '${moved}/.git/hooks/pre-commit' && mv '${moved}' r`,
        // And what does not: no repository can be made, and no directory at
        // the levels the scan reads renamed, whatever it holds.
        'git init -q fresh',
        'mkdir plain/.vscode',
        'mv plain plain2',
        'mv plain/sub plain/sub2',
      ]
      const others = run(
        [
          'mkdir fresh',
          'mkdir -p plain/sub/a/b/c/d',
          'mv plain/sub/a/b/c/d plain/sub/a/b/c/e',
          'mv plain/file plain/file2',
          'rm plain/file2',
          // What git makes and removes in a `.git`, and a node_modules.
          'mkdir r/.git/rebase-merge',
          'rmdir r/.git/rebase-merge',
          'mkdir -p node_modules/dep/lib',
          'mv node_modules/dep node_modules/dep2',
          'rm -r node_modules',
          `cd r && ${COMMIT}`,
        ].join(' && '),
      )

      for (const command of refused) {
        expect({ command, status: run(command).status }).not.toEqual({
          command,
          status: 0,
        })
      }
      expect(readFileSync(HOOK, 'utf8')).toBe(ORIGINAL)
      expect(existsSync(join(WORK, 'fresh/.git'))).toBe(false)
      expect(others.status).toBe(0)
    })
  },
)
