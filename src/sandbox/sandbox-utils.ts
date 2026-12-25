import { homedir } from 'os'
import * as path from 'path'
import * as fs from 'fs'
import { getPlatform } from '../utils/platform.js'
import { logForDebugging } from '../utils/debug.js'
import { realPathOf, wayTo } from '../utils/real-path.js'
import { trimTrailingSeparators } from '../utils/trailing-separators.js'
import {
  denyGlobRegex,
  globToRegex,
  globTokenToRegex,
  GlobTokenKind,
  parseGlob,
  type GlobToken,
} from './glob-pattern.js'
import type { FilesystemPathEntry } from './sandbox-config.js'

/**
 * Dangerous files that should be protected from writes.
 * These files can be used for code execution or data exfiltration.
 */
export const DANGEROUS_FILES = [
  '.gitconfig',
  '.gitmodules',
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.bash_logout',
  '.zshenv',
  '.zshrc',
  '.zprofile',
  '.zlogin',
  '.zlogout',
  // zsh runs the compiled copy of a file in its place, unless it is older.
  '.zshenv.zwc',
  '.zshrc.zwc',
  '.zprofile.zwc',
  '.zlogin.zwc',
  '.zlogout.zwc',
  '.profile',
  '.ripgreprc',
  '.mcp.json',
] as const

/**
 * The dangerous files to deny writes to. `.gitmodules` is left out when the
 * caller allows it (`filesystem.allowGitmodules`).
 */
export function getDangerousFiles(allowGitmodules = false): string[] {
  return DANGEROUS_FILES.filter(f => !(allowGitmodules && f === '.gitmodules'))
}

/**
 * What a write deny on the single file `file` names, whether or not it is
 * there: `file` as spelled, which keeps a link on the way to it in place on
 * macOS, where that name is, and the file it leads to. Nothing if it is a
 * directory, below which everything would be denied, or a device or a pipe,
 * which has no content to keep. POSIX only.
 */
export function fileDenyPaths(file: string): string[] {
  try {
    const stat = fs.statSync(file)
    // A socket is the mount point of a command still running: the file is
    // absent, and denied like any other that is.
    if (!stat.isFile() && !stat.isSocket()) return []
  } catch {
    // Absent, or not to be looked at.
  }
  return [
    ...new Set([file, nameLocation(file, whereItLeads), whereItLeads(file)]),
  ]
}

/**
 * Where `p` leads: every link on the way resolved, and the names that are not
 * there yet put where they would be made. A path that cannot be followed is
 * given back as written.
 */
export function whereItLeads(p: string): string {
  try {
    return realPathOf(p)
  } catch {
    // Not all of it is there, or can be looked at.
  }
  try {
    const { real, rest } = wayTo(path.resolve(p))
    return path.resolve(realPathOf(real || '/'), ...rest)
  } catch {
    return p
  }
}

/**
 * The write denies for the config file that `RIPGREP_CONFIG_PATH` has ripgrep
 * read.
 *
 * THREAT: it can name a program for ripgrep to run (`--pre`), so a command
 * that writes it has one run at the user's next `rg`, outside the sandbox.
 */
export function ripgrepConfigDenyPaths(): string[] {
  const file = process.env.RIPGREP_CONFIG_PATH
  return file ? fileDenyPaths(path.resolve(file)) : []
}

/**
 * Dangerous directories that should be protected from writes.
 * These directories contain sensitive configuration or executable files.
 */
export const DANGEROUS_DIRECTORIES = ['.git', '.vscode', '.idea'] as const

/**
 * The directories an IDE keeps a project's settings in. A repository often
 * tracks files in them, so git writes there on a checkout, merge, or rebase.
 */
const IDE_DIRECTORIES: readonly string[] = ['.vscode', '.idea']

/**
 * Get the list of dangerous directories to deny writes to.
 * Excludes .git since we need it writable for git operations -
 * instead we block specific paths within .git (hooks and config).
 * `.vscode` and `.idea` are left out when the caller allows them
 * (`filesystem.allowIdeDirectories`).
 */
export function getDangerousDirectories(allowIdeDirectories = false): string[] {
  return [
    ...DANGEROUS_DIRECTORIES.filter(
      d =>
        d !== '.git' && !(allowIdeDirectories && IDE_DIRECTORIES.includes(d)),
    ),
    '.claude/commands',
    '.claude/agents',
  ]
}

/**
 * How many levels of directories {@link scanMandatoryDenyPaths} reads when
 * `mandatoryDenySearchDepth` is not set: the working directory and those up
 * to one level fewer below it, so a protected name is found down to
 * `a/b/.git` on Linux and `a/b/c/d/.git` on macOS.
 *
 * Linux reads fewer because each path found there costs mounts, and a profile
 * past bwrap's argument limit does not start. macOS falls back to patterns
 * past its limits, so it can afford to look further.
 */
export const DEFAULT_MANDATORY_DENY_SEARCH_DEPTH = 3
export const MACOS_DEFAULT_MANDATORY_DENY_SEARCH_DEPTH = 5

/**
 * How much of one repository's `modules` {@link submoduleRepositories} reads,
 * and how many repositories it reports there. Past either, the whole of it is
 * reported as one directory that could not be looked into, which the caller
 * denies whole: a sandboxed command can fill `modules` with directories,
 * which would otherwise slow every later wrap without bound, or with
 * directories that look like repositories, whose mounts would take the
 * profile past bwrap's argument limit and whose filters would slow
 * sandbox-exec's start.
 */
const SUBMODULE_WALK_MAX_DIRECTORIES = 10_000
const SUBMODULE_WALK_MAX_REPOSITORIES = 500

/**
 * What git keeps in a repository that the walk does not go into below one:
 * `hooks` is denied whole, and the others are large or hold files named after
 * refs, where a branch named `config` would be taken for a repository.
 */
const REPOSITORY_CONTENTS: ReadonlySet<string> = new Set([
  'hooks',
  'lfs',
  'logs',
  'objects',
  'refs',
  'rr-cache',
])

/**
 * The directory to deny whole for `unlisted`, one that could not be listed:
 * itself, when it is a directory of this user's own, and nothing otherwise.
 *
 * THREAT: what cannot be listed could hold a repository, and its mode is
 * this user's to give back from inside. Nobody else's can be given back from
 * there, and there can be thousands of those (`/home`). What cannot be looked
 * at, because what holds it cannot be searched, is stood in for by the
 * directory above it.
 */
function unlistedStandIn(unlisted: string): string | undefined {
  for (const dir of [unlisted, path.dirname(unlisted)]) {
    try {
      const stat = fs.lstatSync(dir)
      if (!stat.isDirectory() || stat.uid !== process.getuid?.()) {
        return undefined
      }
      // With no link on the way to it: a bind of `link/x` would bring what
      // the link leads to INTO the sandbox. Asked of the directory above,
      // since macOS gives no real path for a directory that cannot be read.
      const above = path.dirname(dir)
      return realPathOf(above) === above ? dir : undefined
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EACCES') return undefined
    }
  }
  return undefined
}

/**
 * What kind of thing the entry `entry` of `dir` is. Some file systems list
 * names without a type (some NFS and FUSE mounts, XFS with ftype=0), and
 * every `is…()` of such an entry answers false: taken at its word, a
 * repository would be passed over. So an entry with no type is asked for
 * one, at the cost of a call; a link is `other`, since none is followed.
 */
function kindOf(
  entry: fs.Dirent,
  dir: string,
): 'file' | 'directory' | 'socket' | 'other' {
  if (entry.isDirectory()) return 'directory'
  if (entry.isFile()) return 'file'
  if (entry.isSocket()) return 'socket'
  if (
    entry.isSymbolicLink() ||
    entry.isFIFO() ||
    entry.isCharacterDevice() ||
    entry.isBlockDevice()
  ) {
    return 'other'
  }
  try {
    const stat = fs.lstatSync(path.join(dir, entry.name))
    if (stat.isSocket()) return 'socket'
    return stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other'
  } catch {
    return 'other'
  }
}

/** Whether this process can look at what is in `dir`. */
function canEnter(dir: string): boolean {
  try {
    fs.accessSync(dir, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * The repositories git keeps for the submodules of the repository whose git
 * directory is `gitDir`, at any depth, and the directories of this user's own
 * among them that cannot be looked into, which the caller denies whole.
 *
 * A submodule's repository is `<gitDir>/modules/<name>`, where the name may
 * hold slashes, and its own submodules are in its `modules` in turn
 * (`modules/a/modules/b`). A directory there is taken for a repository when
 * it holds a file named `config`. Links are not followed, as the scan follows
 * none, but for one on the way to `<gitDir>/modules` itself. What is found is
 * spelled from `modulesDir`, which a caller gives as where that leads.
 *
 * THREAT: what a sandboxed command left there decides what the next wrap
 * finds. A repository is known by its config because that is the one file in
 * it the sandbox protects; its HEAD can be moved aside for a command and back
 * after. With `allowGitConfig` the config is not protected, but then it can
 * already point `core.hooksPath` anywhere. And the walk goes on below a
 * repository, since a directory on the way to one (`libs` of `libs/lib`) is
 * the command's to write a config into.
 */
export function submoduleRepositories(
  gitDir: string,
  budget: { directories: number } = {
    directories: SUBMODULE_WALK_MAX_DIRECTORIES,
  },
  modulesDir = path.join(gitDir, 'modules'),
): {
  repositories: string[]
  unreadable: string[]
} {
  const whole = { repositories: [], unreadable: [modulesDir] }
  const repositories: string[] = []
  const unreadable: string[] = []
  // Nothing left to read with: denied whole, if it is there to deny.
  if (budget.directories <= 0) {
    try {
      return fs.statSync(modulesDir).isDirectory()
        ? whole
        : { repositories, unreadable }
    } catch {
      return { repositories, unreadable }
    }
  }
  // A `modules` directory is never a repository itself; what is below it may be.
  const pending = [{ dir: modulesDir, modules: true }]
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (--budget.directories < 0) return whole
    const { dir, modules } = next
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EACCES') {
        const denied = unlistedStandIn(dir)
        if (denied !== undefined) unreadable.push(denied)
      }
      continue
    }
    const kinds = entries.map(entry => kindOf(entry, dir))
    const repository =
      !modules &&
      entries.some(
        (entry, index) =>
          kinds[index] !== 'directory' && entry.name === 'config',
      )
    if (repository) {
      repositories.push(dir)
      if (repositories.length > SUBMODULE_WALK_MAX_REPOSITORIES) return whole
    }
    for (const [index, entry] of entries.entries()) {
      if (kinds[index] !== 'directory') continue
      if (repository && REPOSITORY_CONTENTS.has(entry.name)) continue
      pending.push({
        dir: path.join(dir, entry.name),
        modules: repository && entry.name === 'modules',
      })
    }
  }
  return { repositories, unreadable }
}

/** A protected path the scan found: `name`, in the directory `holder`. */
export interface FoundMandatoryDenyPath {
  holder: string
  /** As spelled on disk: `.bashrc`, `.vscode`, `.git/hooks`, `hooks`. */
  name: string
}

/** What {@link scanMandatoryDenyPaths} found below a working directory. */
export interface MandatoryDenyScan {
  found: FoundMandatoryDenyPath[]
  /**
   * Directories of this user's own that could not be listed. What they hold
   * is not known, so the caller denies each whole.
   */
  unlisted: string[]
  /** False when the scan stopped before it had read every level. */
  complete: boolean
}

export interface MandatoryDenyScanOptions {
  /** The working directory, with no link on the way to it. */
  cwd: string
  /**
   * How many levels of directories are read: the working directory and
   * `depth - 1` levels below it. A protected name is found when it lies
   * directly in a directory that is read.
   */
  depth: number
  allowGitConfig?: boolean
  allowGitmodules?: boolean
  allowIdeDirectories?: boolean
  /**
   * Where the `modules` of a git directory is, for a caller that needs what
   * is found there without a link on the way.
   */
  modulesOf?: (gitDir: string) => string
}

/**
 * The part of a scan that does not depend on how directories are listed:
 * what a directory's entries hold, and which of them to read next.
 */
function mandatoryDenyScanner({
  cwd,
  allowGitConfig = false,
  allowGitmodules = false,
  allowIdeDirectories = false,
  modulesOf,
}: MandatoryDenyScanOptions): {
  visit(dir: string, entries: fs.Dirent[] | unknown, next: string[]): void
  finish(complete: boolean, submodules?: boolean): MandatoryDenyScan
} {
  // Names are compared without case: a repository on a filesystem that
  // ignores case is one to git however its `.git` is spelled. What is denied
  // is the name as it is on disk.
  const files = new Set(
    getDangerousFiles(allowGitmodules).map(normalizeCaseForComparison),
  )
  const directories = getDangerousDirectories(allowIdeDirectories).map(name =>
    normalizeCaseForComparison(name).split('/'),
  )
  const repositoryNames = ['hooks', ...(allowGitConfig ? [] : ['config'])]
  const found: FoundMandatoryDenyPath[] = []
  const unlisted: string[] = []
  // The working directory's own is looked into whatever the scan saw of it:
  // it may be a link to a directory, which the rest of the mandatory denies
  // take for a repository too, and the scan may have stopped before it.
  const gitDirs = new Set([path.join(cwd, '.git')])
  // A listing failed for a reason that says nothing of the directory.
  let failed = false

  /** The directory `names` spells below `dir`, as it is on disk, if there. */
  const directoryBelow = (
    dir: string,
    names: readonly string[],
  ): string[] | undefined => {
    const spelled: string[] = []
    let at = dir
    for (const name of names) {
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(at, { withFileTypes: true })
      } catch {
        return undefined
      }
      const holder = at
      const entry = entries.find(
        candidate =>
          normalizeCaseForComparison(candidate.name) === name &&
          kindOf(candidate, holder) === 'directory',
      )
      if (entry === undefined) return undefined
      spelled.push(entry.name)
      at = path.join(at, entry.name)
    }
    return spelled
  }

  return {
    visit(dir, entries, next) {
      // What can be listed and not entered is as little known: nothing in it
      // can be looked at, and on Linux nothing in it can be mounted over.
      if (!Array.isArray(entries) || !canEnter(dir)) {
        const code = Array.isArray(entries)
          ? 'EACCES'
          : (entries as NodeJS.ErrnoException | undefined)?.code
        if (code === 'EACCES' || code === 'EPERM') {
          const denied = unlistedStandIn(dir)
          // Never the directory above the working directory.
          if (
            denied !== undefined &&
            !path.relative(cwd, denied).startsWith('..')
          ) {
            unlisted.push(denied)
          }
        } else if (!isAbsenceErrno(entries)) {
          // Too many open files, an I/O error: what is in the directory is
          // not known, and it is not the directory's doing. Denying it whole
          // would make a working directory read-only for a passing reason,
          // so the scan says it did not see everything instead.
          failed = true
        }
        return
      }
      for (const entry of entries as fs.Dirent[]) {
        const name = normalizeCaseForComparison(entry.name)
        const kind = kindOf(entry, dir)
        // A link is not followed, and one at a protected name is not found.
        // THREAT: a socket at one, a directory's name too, is the mount point
        // of a command running in `dir`. Removing it ends that command's deny.
        if (
          (kind === 'file' && files.has(name)) ||
          (kind === 'socket' &&
            (files.has(name) || directories.some(d => d.join('/') === name)))
        ) {
          found.push({ holder: dir, name: entry.name })
        }
        if (kind !== 'directory') continue
        const at = path.join(dir, entry.name)
        if (name === '.git') {
          // A `.git` that is a file, a worktree's or a submodule's, holds
          // nothing. One that is a directory is taken for a repository
          // whatever it holds: its hooks are denied before there are any,
          // and nothing in it decides whether the next scan sees it.
          gitDirs.add(at)
          for (const leaf of repositoryNames) {
            found.push({ holder: dir, name: `${entry.name}/${leaf}` })
          }
          // Not read: what else it holds is git's, and its submodules'
          // repositories are looked for in `finish`.
          continue
        }
        let whole = false
        for (const [first, ...rest] of directories) {
          if (first !== name) continue
          const below = directoryBelow(at, rest)
          if (below === undefined) continue
          found.push({ holder: dir, name: [entry.name, ...below].join('/') })
          whole ||= rest.length === 0
        }
        // What is denied whole holds nothing more to find, and node_modules
        // is as large as the rest of a tree together.
        if (!whole && name !== 'node_modules') next.push(at)
      }
    },
    finish(complete, submodules = true) {
      // Not bounded by the depth, which bounds how much of the tree is read:
      // this reads only below each repository's `modules`, and a submodule's
      // repository lies three levels below its superproject's .git, or more.
      // One budget for them all: a command can leave any number of `.git`
      // directories, each with a `modules` to read.
      const budget = { directories: SUBMODULE_WALK_MAX_DIRECTORIES }
      for (const gitDir of submodules ? gitDirs : []) {
        const { repositories, unreadable } = submoduleRepositories(
          gitDir,
          budget,
          modulesOf?.(gitDir),
        )
        for (const dir of unreadable) unlisted.push(dir)
        for (const repository of repositories) {
          for (const leaf of repositoryNames) {
            found.push({ holder: repository, name: leaf })
          }
        }
      }
      // In one order whatever order the directories were listed in, so that
      // the same tree gives the same profile.
      const byPath = (a: string, b: string): number =>
        a < b ? -1 : a > b ? 1 : 0
      found.sort((a, b) => byPath(a.holder, b.holder) || byPath(a.name, b.name))
      return {
        found,
        unlisted: [...new Set(unlisted)].sort(byPath),
        complete: complete && !failed,
      }
    },
  }
}

/** How many directories {@link scanMandatoryDenyPaths} lists at a time. */
const SCAN_READS_AT_ONCE = 32

/**
 * The paths below a working directory that are always write-protected and
 * exist now: each dangerous file and directory, the hooks and config of each
 * repository, and those of each repository's submodules. Both the Linux and
 * the macOS backend deny what this finds, and keep the directories above it
 * in place; neither protects below the working directory what it does not
 * find.
 *
 * The tree is read level by level, the working directory first, so a scan
 * that stops early has read every level above the one it stopped in. Links
 * are not followed, and `node_modules` and `.git` directories are not read.
 * No file in the tree decides what is found: there is no ignore file to
 * honor.
 *
 * This form reads without blocking and stops after `timeoutMs`, with what it
 * found by then and `complete: false`. THREAT: a sandboxed command decides
 * how large the tree the next scan reads is. A caller that has nothing to
 * fall back on (Linux) leaves what was not reached unprotected.
 */
export async function scanMandatoryDenyPaths(
  options: MandatoryDenyScanOptions,
  { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal },
): Promise<MandatoryDenyScan> {
  const scanner = mandatoryDenyScanner(options)
  // A listing can take as long as the file system likes (a network mount
  // that does not answer), so the scan does not wait for one past its time
  // or past the caller's abort.
  const STOPPED = Symbol('stopped')
  let stop: () => void = () => {}
  const stopped = new Promise<typeof STOPPED>(resolve => {
    stop = () => resolve(STOPPED)
  })
  const timer = setTimeout(stop, timeoutMs)
  signal?.addEventListener('abort', stop, { once: true })
  try {
    let level = [options.cwd]
    for (let depth = 0; depth < options.depth && level.length > 0; depth++) {
      const next: string[] = []
      for (let from = 0; from < level.length; from += SCAN_READS_AT_ONCE) {
        signal?.throwIfAborted()
        const dirs = level.slice(from, from + SCAN_READS_AT_ONCE)
        const reads = dirs.map(listForScan)
        const listings = await Promise.race([Promise.all(reads), stopped])
        if (listings === STOPPED) {
          // A listing cannot be called off, and each one still out holds a
          // thread of the pool every file call of this process shares. The
          // next scan waits for these instead of asking again, so a
          // directory that never answers costs one thread, not one a scan.
          for (const [index, dir] of dirs.entries()) {
            const read = reads[index]!
            abandonedListings.set(dir, read)
            void read.finally(() => {
              if (abandonedListings.get(dir) === read) {
                abandonedListings.delete(dir)
              }
            })
          }
          // Stopped by the caller, it found nothing: the caller must not be
          // handed a command without the denies it would have found.
          signal?.throwIfAborted()
          return scanner.finish(false)
        }
        for (const [index, dir] of dirs.entries()) {
          scanner.visit(dir, listings[index], next)
        }
      }
      level = next
    }
    signal?.throwIfAborted()
    return scanner.finish(true)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
  }
}

/**
 * The listings a scan gave up waiting for that have not come back, by
 * directory. See {@link scanMandatoryDenyPaths}.
 */
const abandonedListings = new Map<string, Promise<fs.Dirent[] | unknown>>()

/** The entries of `dir`, or the error that listing it gave. */
function listForScan(dir: string): Promise<fs.Dirent[] | unknown> {
  return (
    abandonedListings.get(dir) ??
    fs.promises
      .readdir(dir, { withFileTypes: true })
      .catch((error: unknown) => error)
  )
}

/** The bounds of a {@link scanMandatoryDenyPathsSync}. */
export interface MandatoryDenyScanLimits {
  /** How many directories are listed. */
  maxDirectories: number
  /** How long the listing may take in all, checked between listings. */
  maxMs?: number
  /**
   * Directories below the working directory that must not be listed. Coming
   * to one ends the scan, since what is in it is then not known.
   */
  mustNotList?: (dir: string) => boolean
}

/**
 * {@link scanMandatoryDenyPaths} for a caller that cannot wait (the macOS
 * wrap is synchronous). It blocks, so it is bounded by how many directories
 * it reads and by time: past either it returns `complete: false`, having
 * looked for no submodule, and the caller must not use what was found as if
 * it were everything.
 *
 * The time is checked between listings. One listing that does not come back
 * (a network mount that has stopped answering) blocks the caller for as long.
 */
export function scanMandatoryDenyPathsSync(
  options: MandatoryDenyScanOptions,
  { maxDirectories, maxMs = Infinity, mustNotList }: MandatoryDenyScanLimits,
): MandatoryDenyScan {
  const scanner = mandatoryDenyScanner(options)
  const deadline = performance.now() + maxMs
  let read = 0
  let level = [options.cwd]
  for (let depth = 0; depth < options.depth && level.length > 0; depth++) {
    const next: string[] = []
    for (const dir of level) {
      if (
        ++read > maxDirectories ||
        performance.now() > deadline ||
        // The working directory is the caller's own to list.
        (depth > 0 && mustNotList?.(dir))
      ) {
        return scanner.finish(false, false)
      }
      let entries: fs.Dirent[] | unknown
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch (error) {
        entries = error
      }
      scanner.visit(dir, entries, next)
    }
    level = next
  }
  return scanner.finish(true)
}

/**
 * Normalizes a path for case-insensitive comparison.
 * This prevents bypassing security checks using mixed-case paths on case-insensitive
 * filesystems (macOS/Windows) like `.cLauDe/Settings.locaL.json`.
 *
 * We always normalize to lowercase regardless of platform for consistent security.
 * @param path The path to normalize
 * @returns The lowercase path for safe comparison
 */
export function normalizeCaseForComparison(pathStr: string): string {
  return pathStr.toLowerCase()
}

/**
 * `p` in a form that is the same for every spelling macOS takes for one path.
 * Its file systems tell names apart by neither letter case, by default, nor
 * Unicode form, and what is on the data volume is also at that volume's path.
 */
export function macOSPathKey(p: string): string {
  return normalizeCaseForComparison(p.normalize('NFD')).replace(
    /^\/system\/volumes\/data(?=\/)/,
    '',
  )
}

/**
 * `p` is `dir` itself or lies beneath it, by path segment ('/xy' is not under
 * '/x'); root-aware, since '/' + '/' is a prefix of nothing.
 */
export function isAtOrUnder(p: string, dir: string): boolean {
  return p === dir || p.startsWith(dir === '/' ? '/' : dir + '/')
}

/** `p` lies strictly beneath `dir` (isAtOrUnder, excluding `dir` itself). */
export function isStrictlyUnder(p: string, dir: string): boolean {
  return p !== dir && isAtOrUnder(p, dir)
}

/** The proper ancestors of an absolute POSIX path, nearest first, ending at '/'. */
export function* properAncestors(absolutePath: string): Generator<string> {
  for (
    let slash = absolutePath.lastIndexOf('/');
    slash > 0;
    slash = absolutePath.lastIndexOf('/', slash - 1)
  ) {
    yield absolutePath.slice(0, slash)
  }
  if (absolutePath !== '/') yield '/'
}

/**
 * The spellings that name `candidatePath` for a mount comparison: as spelled,
 * plus with every symlink resolved when that differs. A path that cannot be
 * resolved (dangling, vanished) is named by its spelling alone.
 */
export function pathSpellings(candidatePath: string): string[] {
  try {
    const resolved = realPathOf(candidatePath)
    if (resolved !== candidatePath) return [candidatePath, resolved]
  } catch {
    // Dangling or vanished: only the spelling names it.
  }
  return [candidatePath]
}

/**
 * Where the name `p` lives: its parent directories as `canonicalOf` resolves
 * them, its last component as written. An allowRead entry is read so: one
 * that is a symlink names the link, and nothing the link points at.
 */
export function nameLocation(
  p: string,
  canonicalOf: (dir: string) => string,
): string {
  if (p === '/') return p
  const parent = canonicalOf(path.dirname(p))
  return `${parent === '/' ? '' : parent}/${path.basename(p)}`
}

/**
 * The way to `p` for an allowRead entry, as {@link wayTo} has it and throwing
 * as it does; or `planted`, the first link on it that a sandboxed command can
 * have put there, as `canReplace` judges. POSIX only.
 *
 * THREAT: with `src` in an allowed write path, a command makes it a link to
 * a read-denied directory. Followed there, `allowRead: ["src/out"]` opens
 * whatever that directory has by the name `out` to the next command. A command
 * that still runs can do so between two looks at the path, so what is opened
 * has to be where this walk came to, and not looked up again.
 */
export function wayOfAllowed(
  p: string,
  canReplace: (link: string) => boolean,
): { planted: string } | (ReturnType<typeof wayTo> & { planted?: undefined }) {
  let planted: string | undefined
  try {
    const way = wayTo(path.resolve(p), undefined, link => {
      if (planted === undefined && canReplace(link)) planted = link
    })
    if (planted === undefined) return way
  } catch (err) {
    if (planted === undefined) throw err
  }
  return { planted }
}

/** Says that an allowRead entry is not followed, and what to write instead. */
export function warnOfPlantableLink(entry: string, link: string): void {
  logForDebugging(
    `[Sandbox] allowRead does not open ${entry}: ${link} is a symbolic link that a sandboxed command can replace. Name the path it leads to instead.`,
    { level: 'warn' },
  )
}

/** `process.cwd()`, or undefined where that throws: it has been removed. */
export function workingDirectory(): string | undefined {
  try {
    return process.cwd()
  } catch {
    return undefined
  }
}

/** An fs error that means the name resolves to no file — it is missing, or
 * the path cannot name one at all — as opposed to one that means a file is
 * there but could not be looked at (EACCES, EPERM, EIO, anything
 * unrecognised). */
export function isAbsenceErrno(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return (
    code === 'ENOENT' ||
    code === 'ENOTDIR' ||
    code === 'ELOOP' ||
    code === 'ENAMETOOLONG'
  )
}

/**
 * Check if a path pattern contains glob characters
 */
export function containsGlobChars(pathPattern: string): boolean {
  return (
    pathPattern.includes('*') ||
    pathPattern.includes('?') ||
    pathPattern.includes('[') ||
    pathPattern.includes(']')
  )
}

/**
 * Windows-specific glob-char check. `[` and `]` are NOT
 * metachars here — they are legal in Win32 filenames, so a
 * literal `C:\app\[prod].env` must route to the literal-path
 * branch, not glob expansion (where it would match nothing and
 * be silently dropped). Only `*` and `?` trigger expansion.
 */
export function containsGlobCharsWin(p: string): boolean {
  return p.includes('*') || p.includes('?')
}

/** Platform-appropriate glob-char check. */
export function containsGlobCharsForPlatform(p: string): boolean {
  return getPlatform() === 'windows'
    ? containsGlobCharsWin(p)
    : containsGlobChars(p)
}

/**
 * The path of an entry that is not a spelling. Throws unless the entry is
 * `{ path: string, literal: true }`: a config built in code skips the
 * schema, and reading `{ path }` either way would be a guess about a deny.
 */
export function markedLiteralPath(
  entry: Exclude<FilesystemPathEntry, string>,
): string {
  const candidate: { path?: unknown; literal?: unknown } | null = entry
  if (
    candidate === null ||
    typeof candidate !== 'object' ||
    typeof candidate.path !== 'string' ||
    candidate.path === '' ||
    candidate.literal !== true
  ) {
    throw new TypeError(
      'A filesystem path entry must be a path, or { path, literal: true }; ' +
        `got ${JSON.stringify(entry) ?? String(entry)}`,
    )
  }
  return candidate.path
}

/**
 * Strip the Win32 `\\?\` extended-path prefix so the residue is
 * a conventional absolute path (drive-letter or UNC) with no `?`
 * for the glob-char check to misclassify. `\\?\UNC\srv\share\f`
 * → `\\srv\share\f`; `\\?\C:\f` → `C:\f`; anything else → input.
 * The UNC marker is matched case-insensitively (Windows accepts
 * `\\?\unc\…` in any casing; a case-sensitive check would fall
 * through to the 4-char strip and yield a cwd-relative residue).
 */
export function stripExtendedPathPrefix(p: string): string {
  if (/^\\\\\?\\unc\\/i.test(p)) return '\\\\' + p.slice(8)
  if (p.startsWith('\\\\?\\')) return p.slice(4)
  return p
}

/**
 * True for a Windows UNC path in any spelling — `\\server\share\…`,
 * extended-length `\\?\UNC\server\share\…`, device-namespace
 * `\\.\UNC\server\share\…` (all any casing, either separator).
 * Delegates path-form normalization to
 * `path.win32.toNamespacedPath` — every UNC spelling canonicalizes
 * to `\\?\UNC\…` — so the check is "namespaced form starts with
 * `\\?\UNC\` (or `\\.\UNC\`)". Drive-local forms (`C:\…`,
 * `\\?\C:\…`), other device paths (`\\.\pipe\…`), relative paths
 * (resolved against a local cwd), and server-only `\\srv` (no
 * share) are all false.
 *
 * The broker uses this to skip `stat`/`realpath` on UNC **literals**
 * (see {@link normalizePathForSandbox}): any such call is an SMB
 * request carrying the **real user's** NTLM credentials to whatever
 * host the path names — a forced-auth / path-encoded-exfil channel
 * if the path is model-influenced. Literals pass through raw
 * (resolution failures surface at `srt-win` stamp/grant time); a
 * UNC **glob** still walks the share with real-user credentials —
 * the user consented by naming their own share in the config.
 * Defense-in-depth: the primary embedder already gates
 * model-provided cwd/paths upstream.
 */
export function isUncPath(p: string): boolean {
  const ns = path.win32.toNamespacedPath(p)
  // Already-namespaced input passes through `toNamespacedPath`
  // verbatim (casing and separators preserved), so match the UNC
  // marker case-insensitively with either separator. `[?.]` also
  // catches the device-namespace `\\.\UNC\…` form — that is a real
  // network access, not a local device.
  return /^[\\/]{2}[?.][\\/]unc[\\/]/i.test(ns)
}

/**
 * Remove trailing /** glob suffix from a path pattern
 * Used to normalize path patterns since /** just means "directory and everything under it"
 */
export function removeTrailingGlobSuffix(pathPattern: string): string {
  const stripped = pathPattern.replace(/\/\*\*$/, '')
  return stripped || '/'
}

/**
 * Check if a symlink resolution crosses expected path boundaries.
 *
 * When resolving symlinks for sandbox path normalization, we need to ensure
 * the resolved path doesn't unexpectedly broaden the scope. This function
 * returns true if the resolved path is an ancestor of the original path
 * or resolves to a system root, which would indicate the symlink points
 * outside expected boundaries.
 *
 * @param originalPath - The original path before symlink resolution
 * @param resolvedPath - The path after fs.realpathSync() resolution
 * @returns true if the resolved path is outside expected boundaries
 */
export function isSymlinkOutsideBoundary(
  originalPath: string,
  resolvedPath: string,
): boolean {
  const normalizedOriginal = path.normalize(originalPath)
  const normalizedResolved = path.normalize(resolvedPath)

  // Same path after normalization - OK
  if (normalizedResolved === normalizedOriginal) {
    return false
  }

  // Handle macOS /tmp -> /private/tmp canonical resolution
  // This is a legitimate system symlink that should be allowed
  // /tmp/claude -> /private/tmp/claude is OK
  // /var/folders/... -> /private/var/folders/... is OK
  if (
    normalizedOriginal.startsWith('/tmp/') &&
    normalizedResolved === '/private' + normalizedOriginal
  ) {
    return false
  }
  if (
    normalizedOriginal.startsWith('/var/') &&
    normalizedResolved === '/private' + normalizedOriginal
  ) {
    return false
  }

  // If resolved path is "/" it's outside expected boundaries
  if (normalizedResolved === '/') {
    return true
  }

  // If resolved path is very short (single component like /tmp, /usr, /var),
  // it's likely outside expected boundaries
  const resolvedParts = normalizedResolved.split('/').filter(Boolean)
  if (resolvedParts.length <= 1) {
    return true
  }

  // If original path starts with resolved path, the resolved path is an ancestor
  // e.g., /tmp/claude -> /tmp means the symlink points to a broader scope
  if (normalizedOriginal.startsWith(normalizedResolved + '/')) {
    return true
  }

  // Also check the canonical form of the original path for macOS
  // e.g., /tmp/claude should also be checked as /private/tmp/claude
  let canonicalOriginal = normalizedOriginal
  if (normalizedOriginal.startsWith('/tmp/')) {
    canonicalOriginal = '/private' + normalizedOriginal
  } else if (normalizedOriginal.startsWith('/var/')) {
    canonicalOriginal = '/private' + normalizedOriginal
  }

  if (
    canonicalOriginal !== normalizedOriginal &&
    canonicalOriginal.startsWith(normalizedResolved + '/')
  ) {
    return true
  }

  // STRICT CHECK: Only allow resolutions that stay within the expected path tree
  // The resolved path must either:
  // 1. Start with the original path (deeper/same) - already covered by returning false below
  // 2. Start with the canonical original (deeper/same under canonical form)
  // 3. BE the canonical form of the original (e.g., /tmp/x -> /private/tmp/x)
  // Any other resolution (e.g., /tmp/claude -> /Users/dworken) is outside expected bounds

  const resolvedStartsWithOriginal = normalizedResolved.startsWith(
    normalizedOriginal + '/',
  )
  const resolvedStartsWithCanonical =
    canonicalOriginal !== normalizedOriginal &&
    normalizedResolved.startsWith(canonicalOriginal + '/')
  const resolvedIsCanonical =
    canonicalOriginal !== normalizedOriginal &&
    normalizedResolved === canonicalOriginal

  // If resolved path is not within expected tree, it's outside boundary
  if (
    !resolvedIsCanonical &&
    !resolvedStartsWithOriginal &&
    !resolvedStartsWithCanonical
  ) {
    return true
  }

  // Allow resolution to same directory level or deeper within expected tree
  return false
}

/**
 * Expand a leading `~` to the home directory. Handles bare `~`,
 * `~/…`, and (on Windows only) the `~\…` form so callers don't each
 * open-code the variants. `~\` is gated to Windows because `\` is a
 * valid POSIX filename byte — `~\foo` is a legal relative filename
 * on Linux/macOS and must NOT tilde-expand there.
 */
export function expandTilde(p: string): string {
  if (p === '~') return homedir()
  if (
    p.startsWith('~/') ||
    (process.platform === 'win32' && p.startsWith('~\\'))
  ) {
    return homedir() + p.slice(1)
  }
  return p
}

/**
 * Expand Windows-style `%USERPROFILE%` / `%HOMEDRIVE%` / `%HOMEPATH%`
 * references to the real user's home directory. Case-insensitive;
 * idempotent. Applied by {@link normalizePathForSandbox}'s Windows
 * pre-processing so every filesystem-config path field
 * (`allowRead`/`allowWrite`/`denyRead`/`denyWrite`) accepts these
 * forms uniformly.
 *
 * `%HOMEPATH%` is drive-RELATIVE (`\Users\name`) and `%HOMEDRIVE%` is
 * the drive-only (`C:`) — the split matches how cmd.exe defines them,
 * so `%HOMEDRIVE%%HOMEPATH%` composes to the full home path.
 */
export function expandWindowsEnvRefs(p: string): string {
  const home = homedir()
  const drive = /^[A-Za-z]:/.test(home) ? home.slice(0, 2) : ''
  const homePath = drive ? home.slice(2) : home
  return p
    .replace(/%USERPROFILE%/gi, home)
    .replace(/%HOMEDRIVE%/gi, drive)
    .replace(/%HOMEPATH%/gi, homePath)
}

/**
 * Runs of `/` collapsed to one and `/./` components dropped, leaving the rest
 * of the spelling (a trailing `/` or `/.`, a `..`) to the caller. POSIX only.
 */
export function collapseInteriorSpellings(pathPattern: string): string {
  return pathPattern.replace(/\/{2,}/g, '/').replace(/\/\.(?=\/)/g, '')
}

/**
 * Says so when a `..` reaches a backend unfolded — realpath could not resolve
 * the path (absent, or unreadable), and folding `..` lexically here could aim
 * the rule past a symlink at a file the kernel would never reach. Debug-only
 * (`SRT_DEBUG`), so a rule that matches nothing is silent by default. Called
 * at every return of {@link normalizePathForSandbox} that can carry one, glob
 * spellings included.
 */
function warnIfParentRefUnfolded(normalizedPath: string): string {
  if (
    getPlatform() !== 'windows' &&
    /(?:^|\/)\.\.(?:\/|$)/.test(normalizedPath)
  ) {
    logForDebugging(
      `[Sandbox] "${normalizedPath}" could not be resolved and still contains ` +
        `a ".." component, so a rule spelled this way may not match.`,
      { level: 'warn' },
    )
  }
  return normalizedPath
}

/**
 * Normalize a path for use in sandbox configurations
 * Handles:
 * - Tilde (~) expansion for home directory
 * - Relative paths (./foo, ../foo, etc.) converted to absolute
 * - POSIX: '//' runs, '/./' components and a trailing '/' or '/.' collapsed
 * - Symlinks are resolved to their real paths for non-glob patterns
 * - Glob patterns preserve wildcards after path normalization
 *
 * Returns the absolute path with symlinks resolved (or normalized glob pattern)
 *
 * `opts.literal` marks a path that names one file or directory rather
 * than matching several: one the library computed itself, one the caller
 * marked literal, a caller spelling that carried no glob character —
 * resolving such a spelling can splice in a cwd or home directory whose own
 * name does — or the name a spelling with glob characters also is (see
 * path-entries.ts). The glob branches are skipped for it, so a component
 * like `a[b` is resolved and later compiled as the name it is. Without it,
 * a spelling with `*`, `?` or `[…]` in it keeps the character sniffing, its
 * pattern reading. The interior collapse below is not one of the glob
 * branches: `//` and `/./` are dead spellings either way.
 */
export function normalizePathForSandbox(
  pathPattern: string,
  opts?: { literal?: boolean },
): string {
  const isGlobSpelling = (p: string): boolean =>
    !opts?.literal && containsGlobCharsForPlatform(p)
  // Windows pre-processing: expand `%USERPROFILE%` / `%HOMEDRIVE%` /
  // `%HOMEPATH%`, strip the `\\?\` / `\\?\UNC\` extended prefix (its
  // `?` is a literal, not a glob char), and uppercase the drive
  // letter so `c:\…` and `C:\…` normalize identically.
  if (getPlatform() === 'windows') {
    pathPattern = stripExtendedPathPrefix(expandWindowsEnvRefs(pathPattern))
    if (/^[a-z]:/.test(pathPattern)) {
      pathPattern = pathPattern[0].toUpperCase() + pathPattern.slice(1)
    }
    // UNC literal: return as-is (separators normalised only) — no
    // stat/realpath. A UNC *glob* falls through to the glob walk
    // below (user-trusted share). See {@link isUncPath}.
    if (isUncPath(pathPattern) && !isGlobSpelling(pathPattern)) {
      return path.win32.normalize(pathPattern)
    }
  }
  // POSIX: strip trailing slashes from non-glob spellings before any
  // resolution. Consumers on the Linux and macOS paths compare spellings by
  // exact match and `path + '/'` prefixes — which a preserved slash silently
  // defeats ('<dir>//') — and the realpath-acceptance checks below treat a
  // slash-only difference as a mismatch. A Seatbelt `subpath` filter is the
  // one place the two spellings really are interchangeable: a `literal`
  // filter and a glob regex ending '/$' match nothing when the slash is
  // there, and a bwrap bind tolerates it only for a directory (a slashed
  // file path fails ENOTDIR at mount). Glob spellings are left untouched: a
  // slash after a glob segment is semantic ('/x/*/' compiles to a different
  // regex than '/x/*'). That regex matches nothing, which an allow may
  // harmlessly be — so an allow keeps the spelling, while the same spelling
  // as a deny is rejected at config validation (see sandbox-config.ts). On
  // Windows a trailing separator is the directory marker for absent deny
  // targets (srt#404) and must survive.
  if (
    getPlatform() !== 'windows' &&
    pathPattern.endsWith('/') &&
    !isGlobSpelling(pathPattern)
  ) {
    pathPattern = trimTrailingSeparators(pathPattern) || '/'
  }
  let normalizedPath = expandTilde(pathPattern)

  // A pattern with no tilde to expand and no root is resolved against the
  // working directory; path.resolve covers './', '../', '.' and a bare
  // relative name alike.
  if (normalizedPath === pathPattern && !path.isAbsolute(pathPattern)) {
    normalizedPath = path.resolve(process.cwd(), pathPattern)
  }

  // POSIX: collapse the interior spellings realpath would have removed, on the
  // EXPANDED path — the trailing strip above runs before expansion and only
  // ever touches a trailing run, and tilde expansion can put a run back
  // (HOME='/home/u/' turns '~/x' into '/home/u//x'). Glob spellings need it
  // for the same reason: '~/.aws//*.pem' compiles to a regex holding '//'.
  //
  // It matters on macOS: Seatbelt compares the kernel's canonical path, so a
  // filter spelled with '//' or '/./' matches nothing, silently — which for a
  // deny is exactly the absent-target case the deny exists for. bwrap
  // tolerates the spelling, and the Linux backend rebuilds its destinations
  // with path.dirname/join, so that argv was already right.
  //
  // Lexical only, and deliberately not path.normalize/path.resolve, which
  // also fold '..'. An absolute spelling's '..' is left to realPathOf below:
  // that folds it in text too, and answers only for a path that is there, so
  // one that is not keeps its '..' as written. A relative one was already
  // folded lexically by the path.resolve above (pre-existing).
  if (getPlatform() !== 'windows') {
    normalizedPath = collapseInteriorSpellings(normalizedPath)
  }

  // For glob patterns, resolve symlinks for the directory portion only
  if (isGlobSpelling(normalizedPath)) {
    // Extract the static directory prefix before glob characters
    // (on Windows, `[`/`]` are literal so only split on `*`/`?`).
    const splitRe = getPlatform() === 'windows' ? /[*?]/ : /[*?[\]]/
    const staticPrefix = normalizedPath.split(splitRe)[0]
    if (staticPrefix && staticPrefix !== '/') {
      // Get the directory containing the glob pattern
      // If staticPrefix ends with /, remove it to get the directory
      const baseDir = staticPrefix.endsWith('/')
        ? staticPrefix.slice(0, -1)
        : path.dirname(staticPrefix)

      // Try to resolve symlinks for the base directory
      try {
        const resolvedBaseDir = realPathOf(baseDir)
        // Validate that resolution stays within expected boundaries
        if (!isSymlinkOutsideBoundary(baseDir, resolvedBaseDir)) {
          // Reconstruct the pattern with the resolved directory
          const patternSuffix = normalizedPath.slice(baseDir.length)
          return warnIfParentRefUnfolded(resolvedBaseDir + patternSuffix)
        }
        // If resolution would broaden scope, keep original pattern
      } catch {
        // If directory doesn't exist or can't be resolved, keep the original pattern
      }
    }
    return warnIfParentRefUnfolded(normalizedPath)
  }

  // A trailing '/' or '/.' is not semantic outside a glob, and the empty
  // string is not the filesystem root: an empty HOME makes expandTilde('~')
  // empty, and '' || '/' would turn `allowWrite: ['~']` into a whole-
  // filesystem grant.
  if (getPlatform() !== 'windows' && normalizedPath !== '') {
    normalizedPath =
      trimTrailingSeparators(normalizedPath.replace(/\/\.$/, '')) || '/'
  }

  // Resolve symlinks to real paths to avoid bwrap issues
  // Validate that the resolution stays within expected boundaries
  try {
    const resolvedPath = realPathOf(normalizedPath)

    // A symlink pointing outside the expected boundaries (e.g. to a parent
    // directory) keeps the original path.
    if (!isSymlinkOutsideBoundary(normalizedPath, resolvedPath)) {
      normalizedPath = resolvedPath
    }
  } catch {
    // Absent, or unreadable: keep the normalized spelling.
  }

  return warnIfParentRefUnfolded(normalizedPath)
}

/**
 * What the sandbox itself needs writable: the child's stdio and the TMPDIR it
 * is handed (generateProxyEnvVars). Kept whatever is read-denied.
 */
const SANDBOX_OWN_WRITE_PATHS: readonly string[] = [
  '/dev/stdout',
  '/dev/stderr',
  '/dev/null',
  '/dev/tty',
  '/dev/dtracehelper',
  '/dev/autofs_nowait',
  '/tmp/claude',
  '/private/tmp/claude',
]

/**
 * Directories under the home directory made writable as a convenience the
 * caller never asked for. Every entry is subject to the read-rule check in
 * {@link getDefaultWritePaths}.
 */
const HOME_CONVENIENCE_WRITE_DIRS: readonly string[] = [
  '.npm/_logs',
  '.claude/debug',
]

/**
 * Get recommended system paths that should be writable for commands to work properly
 *
 * WARNING: These default paths are intentionally broad for compatibility but may
 * allow access to files from other processes. In highly security-sensitive
 * environments, you should configure more restrictive write paths.
 *
 * With no argument this is the whole list. Given the read rules of a
 * filesystem policy, a home convenience directory (~/.npm/_logs,
 * ~/.claude/debug) is left out when a `denyRead` entry names it or a
 * directory above it: kept, it would be bound back over that deny on Linux
 * (readable and writable again) and stay writable on macOS, so the explicit
 * denyRead wins over the implicit write allow. It is kept when an `allowRead`
 * entry beneath that deny re-opens it, because the caller has already made it
 * readable. A caller who wants it writable regardless lists it in
 * `allowWrite`. What the sandbox itself needs (stdio, /tmp/claude) is never
 * left out.
 *
 * Pass the entries as configured, not expanded. `dir/**` counts as `dir`,
 * and a glob covers a directory when it matches that directory or one above
 * it; nothing is listed from disk. On Linux, where the backend expands globs
 * against the disk, two things follow: a glob that matches nothing there
 * still counts (which only ever drops a convenience path), and a glob whose
 * match is a symlink to one of these directories is not seen. A glob
 * `allowRead` entry is not counted as re-opening anything.
 *
 * An entry marked `{ path, literal: true }` is a name whatever it holds. A
 * spelling is read by its characters alone: the name it also is when that
 * exists on disk is for the caller to add as a marked entry.
 */
export function getDefaultWritePaths(readRules?: {
  denyRead: readonly FilesystemPathEntry[]
  allowRead?: readonly FilesystemPathEntry[]
}): string[] {
  const home = homedir()
  const keptDirs =
    !readRules || readRules.denyRead.length === 0
      ? HOME_CONVENIENCE_WRITE_DIRS
      : homeDirsNotReadDenied(home, readRules.denyRead, readRules.allowRead)
  return [
    ...SANDBOX_OWN_WRITE_PATHS,
    ...keptDirs.map(rel => path.join(home, rel)),
  ]
}

/**
 * The {@link HOME_CONVENIENCE_WRITE_DIRS} no `denyRead` entry covers, or
 * that an `allowRead` entry beneath the covering deny re-opens.
 */
function homeDirsNotReadDenied(
  home: string,
  denyRead: readonly FilesystemPathEntry[],
  allowRead: readonly FilesystemPathEntry[] = [],
): readonly string[] {
  // Rules are compared as normalizePathForSandbox spells them, and on macOS
  // that resolves /tmp and /var to /private/... for a path that exists. A
  // convenience directory may not exist yet, so its second spelling is built
  // from the home directory, which does.
  const homes = [
    ...new Set([home, normalizePathForSandbox(home, { literal: true })]),
  ]
  const denies = denyRead.map(entry => readRuleCovers(entry))
  const reopened = allowRead
    .flatMap(entry => {
      if (typeof entry !== 'string') return [markedLiteralPath(entry)]
      const stripped = removeTrailingGlobSuffix(entry)
      return containsGlobCharsForPlatform(stripped) ? [] : [stripped]
    })
    .map(entry => normalizePathForSandbox(entry, { literal: true }))
  return HOME_CONVENIENCE_WRITE_DIRS.filter(rel => {
    const spellings = homes.map(h => path.join(h, rel))
    return !denies.some(
      denyCovers =>
        spellings.some(denyCovers) &&
        !reopened.some(
          allow =>
            denyCovers(allow) && spellings.some(s => isAtOrUnder(s, allow)),
        ),
    )
  })
}

/**
 * Whether a read rule covers a path: the path is the rule's own or lies
 * beneath it. `dir/**` is `dir`, and a glob covers whatever
 * {@link denyGlobRegex} matches.
 *
 * Pattern or name is decided on what the caller wrote, before the spelling
 * is resolved: `*`, `?` and `[…]` there are the syntax it asked for, while
 * resolving splices in a cwd or home directory that may carry those
 * characters in its own name. A spelling without them is normalized as the
 * name it is, and so is an entry marked literal, whatever it holds.
 */
function readRuleCovers(entry: FilesystemPathEntry): (p: string) => boolean {
  if (typeof entry !== 'string') {
    const rule = normalizePathForSandbox(markedLiteralPath(entry), {
      literal: true,
    })
    return p => isAtOrUnder(p, rule)
  }
  const stripped = removeTrailingGlobSuffix(entry)
  if (containsGlobCharsForPlatform(stripped)) {
    const regex = compiledDenyGlob(normalizePathForSandbox(stripped))
    // Too large to compile. What it covers cannot be told, so it covers.
    return regex === null ? () => true : p => regex.test(p)
  }
  const rule = normalizePathForSandbox(stripped, { literal: true })
  return p => isAtOrUnder(p, rule)
}

/**
 * {@link denyGlobRegex} compiled, or null for a pattern too large to compile.
 * Kept by the normalized pattern, which is all it depends on: these rules are
 * read for a getter that callers ask once a path. What is asked of the disk
 * on the way to the normalized pattern is asked every time.
 */
function compiledDenyGlob(normalizedGlob: string): RegExp | null {
  let regex = compiledDenyGlobs.get(normalizedGlob)
  if (regex === undefined) {
    try {
      regex = new RegExp(denyGlobRegex(normalizedGlob))
      // V8 finds a pattern too large only when it first runs it.
      regex.test('')
    } catch {
      regex = null
    }
    compiledDenyGlobChars += normalizedGlob.length
    if (compiledDenyGlobChars > MAX_COMPILED_DENY_GLOB_CHARS) {
      compiledDenyGlobs.clear()
      compiledDenyGlobChars = normalizedGlob.length
    }
    compiledDenyGlobs.set(normalizedGlob, regex)
  }
  return regex
}
const compiledDenyGlobs = new Map<string, RegExp | null>()
let compiledDenyGlobChars = 0
/** Past this much pattern text all that is kept is let go, to begin again. */
const MAX_COMPILED_DENY_GLOB_CHARS = 1 << 20

/**
 * Generate proxy environment variables for sandboxed processes
 */
/**
 * Per-tool trust-store env vars set to the TLS-termination CA cert path so
 * HTTPS clients in the sandboxed child accept proxy-minted certs.
 */
export const CA_TRUST_VARS = [
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'CURL_CA_BUNDLE',
  'REQUESTS_CA_BUNDLE',
  'PIP_CERT',
  'GIT_SSL_CAINFO',
  'AWS_CA_BUNDLE',
  'CARGO_HTTP_CAINFO',
  'DENO_CERT',
  // gcloud ignores SSL_CERT_FILE/REQUESTS_CA_BUNDLE; this is its dedicated
  // override (maps to core/custom_ca_certs_file).
  'CLOUDSDK_CORE_CUSTOM_CA_CERTS_FILE',
  // Nix-built binaries are patched to read this instead of SSL_CERT_FILE, and
  // it's typically pre-set to the Nix system bundle in the parent env, so we
  // must override it explicitly.
  'NIX_SSL_CERT_FILE',
] as const

export function generateProxyEnvVars(
  httpProxyPort?: number,
  socksProxyPort?: number,
  caCertPath?: string,
  proxyAuthToken?: string,
  skipTmpdir?: boolean,
  encodedCommand?: string,
): string[] {
  // When the proxy requires auth, embed the credential in the URL so clients
  // send Proxy-Authorization automatically. Only the sandbox child sees this
  // env, so the token never reaches host processes.
  //
  // The username carries the per-command encodedCommand so the proxy can
  // attribute denials to a specific invocation (see
  // SandboxViolationStore). Standard base64 is percent-encoded in the URL so
  // `+/=` survive userinfo parsing; clients URL-decode before building the
  // Basic header / RFC 1929 frame, so the proxy receives the raw base64.
  const userRaw = proxyUsernameFor(encodedCommand)
  const userPct =
    userRaw === PROXY_AUTH_USER ? userRaw : encodeURIComponent(userRaw)
  const auth = proxyAuthToken ? `${userPct}:${proxyAuthToken}@` : ''
  const envVars: string[] = [`SANDBOX_RUNTIME=1`]
  // TMPDIR is overridden so temp-file writers land in a path the FS sandbox
  // allows (getDefaultWritePaths). When filesystem policy is disabled
  // (writeConfig === undefined → skipTmpdir), the host TMPDIR is already
  // writable and /tmp/claude may not exist, so leave it untouched.
  // CLAUDE_CODE_TMPDIR is the current name; CLAUDE_TMPDIR is kept for
  // backwards compatibility (#141).
  if (!skipTmpdir) {
    const tmpdir =
      process.env.CLAUDE_CODE_TMPDIR ||
      process.env.CLAUDE_TMPDIR ||
      '/tmp/claude'
    envVars.push(`TMPDIR=${tmpdir}`)
  }

  // When TLS termination is configured, the child only ever sees proxy-minted
  // certs signed by the configured CA. Point the common per-tool trust-store
  // env vars at it so HTTPS clients accept those certs.
  if (caCertPath) {
    for (const v of CA_TRUST_VARS) {
      envVars.push(`${v}=${caCertPath}`)
    }
  }

  // If no proxy ports provided, return minimal env vars
  if (!httpProxyPort && !socksProxyPort) {
    return envVars
  }

  // Loopback is all the child can reach directly (bwrap --unshare-net on
  // Linux, seatbelt on macOS), so only it belongs in NO_PROXY. A client dials
  // whatever else the list names itself, and fails: *.local names, which the
  // parent resolves (e.g. Kubernetes *.svc.cluster.local), and private
  // addresses, which allowedDomains may list.
  const noProxyAddresses = 'localhost,127.0.0.1,::1'
  envVars.push(`NO_PROXY=${noProxyAddresses}`)
  envVars.push(`no_proxy=${noProxyAddresses}`)

  if (httpProxyPort) {
    envVars.push(`HTTP_PROXY=http://${auth}localhost:${httpProxyPort}`)
    envVars.push(`HTTPS_PROXY=http://${auth}localhost:${httpProxyPort}`)
    // Lowercase versions for compatibility with some tools
    envVars.push(`http_proxy=http://${auth}localhost:${httpProxyPort}`)
    envVars.push(`https_proxy=http://${auth}localhost:${httpProxyPort}`)
    if (proxyAuthToken) {
      // Pre-send Basic so git never gets a 407 and never asks a credential
      // helper about the proxy URL (Windows GCM intercepts the challenge and
      // the URL-embedded password doesn't survive it).
      //
      // After a request succeeds, git also has every helper store the
      // credential it used for the proxy. An empty helper clears the list,
      // here for the proxy's URL alone, spelled as in the variables above.
      // A helper added with `git -c` comes later in the list and still runs.
      envVars.push(
        `GIT_CONFIG_PARAMETERS='http.proxyAuthMethod=basic' ` +
          `'credential.http://localhost:${httpProxyPort}.helper='`,
      )
    }
  }

  // The URL to advertise to clients that need a general-purpose,
  // CONNECT-capable proxy. The mux serves HTTP CONNECT and SOCKS on the same
  // advertised port, so http:// works for everyone: clients that only speak
  // CONNECT get a URL they understand, and anything that actually speaks
  // SOCKS to it still reaches the SOCKS handler. Falls back to socks5h://
  // only when no HTTP proxy port exists, which no current caller configures.
  const connectProxyUrl = httpProxyPort
    ? `http://${auth}localhost:${httpProxyPort}`
    : `socks5h://${auth}localhost:${socksProxyPort}`

  // ALL_PROXY: prefer the HTTP proxy URL over SOCKS. httpx (and similar
  // Python clients) eagerly import `socksio` at client construction when
  // ALL_PROXY is a socks5h:// URL and crash with ImportError in envs that
  // lack the package — before any bytes hit the wire, so the mux's
  // protocol sniffing can't help.
  envVars.push(`ALL_PROXY=${connectProxyUrl}`)
  envVars.push(`all_proxy=${connectProxyUrl}`)

  // gRPC-based tools. gRPC C-core (every google-cloud-* Python client, and
  // grpc-js) only understands HTTP CONNECT proxies. Given a socks5h:// URL it
  // logs "'socks5h' scheme not supported in proxy URI", ignores the var, and
  // resolves the target directly via c-ares — which the sandbox blocks, so
  // the client dies with "address lookup failed / Could not contact DNS
  // servers" instead of falling back to https_proxy. Not gated on
  // socksProxyPort: the value no longer depends on it, and a gRPC client in
  // an HTTP-only sandbox needs this var just as much.
  envVars.push(`GRPC_PROXY=${connectProxyUrl}`)
  envVars.push(`grpc_proxy=${connectProxyUrl}`)

  if (socksProxyPort) {
    // Configure Git to use SSH through the proxy so DNS resolution happens outside the sandbox.
    // ControlMaster/ControlPath are disabled because SSH connection multiplexing breaks inside
    // the sandbox: the mux socket path from the user's ssh config (typically under ~/.ssh) is
    // not an allowed Unix socket path, and OpenSSH treats a mux listener bind failure as fatal
    // even with ControlMaster=auto — it exits right after authentication, before running the
    // git command. Command-line options take precedence over ssh_config, so this neutralizes
    // any user ControlMaster setup. ControlPath=none is needed in addition to ControlMaster=no:
    // with ControlMaster=no alone, ssh still tries to connect to an existing mux socket at the
    // configured ControlPath.
    const sshMuxOverride = '-o ControlMaster=no -o ControlPath=none'
    const platform = getPlatform()
    if (
      platform === 'macos' &&
      proxyAuthToken &&
      httpProxyPort === socksProxyPort
    ) {
      // macOS, and the SOCKS listener is the library's own, which serves both
      // protocols on one port and wants the token: BSD nc has no SOCKS
      // authentication to give it, and is refused. So an HTTP CONNECT with
      // the credential, as on Linux, from what macOS ships. The script
      // travels in a variable of its own: that keeps the token out of the
      // arguments of ssh and of what it starts, and the script out of git's
      // `sh -c`, ssh's % expansion and `$SHELL -c` (the user's shell, be it
      // fish or tcsh), which see plain and single-quoted words only.
      const basic = Buffer.from(`${userRaw}:${proxyAuthToken}`)
      envVars.push(
        `SRT_SSH_PROXY_COMMAND=${sshConnectScript(socksProxyPort, basic.toString('base64'))}`,
        `GIT_SSH_COMMAND=ssh ${sshMuxOverride} -o ProxyCommand="/bin/sh -c 'eval \\"\\\${SRT_SSH_PROXY_COMMAND:?unset, but GIT_SSH_COMMAND needs it}\\"' sh '%h' %p"`,
      )
    } else if (platform === 'macos') {
      // A SOCKS listener that wants no token of ours, an external one
      // included: BSD nc's SOCKS5 support (-X 5 -x).
      envVars.push(
        `GIT_SSH_COMMAND=ssh ${sshMuxOverride} -o ProxyCommand='nc -X 5 -x localhost:${socksProxyPort} %h %p'`,
      )
    } else if (platform === 'linux' && httpProxyPort) {
      // Linux: use socat HTTP CONNECT via the HTTP proxy bridge.
      // socat is already a required Linux sandbox dependency, and PROXY: is
      // portable across all socat versions (unlike SOCKS5-CONNECT which needs >= 1.8.0).
      const socatAuth = proxyAuthToken
        ? `,proxyauth=${userRaw}:${proxyAuthToken}`
        : ''
      envVars.push(
        `GIT_SSH_COMMAND=ssh ${sshMuxOverride} -o ProxyCommand='socat - PROXY:localhost:%h:%p,proxyport=${httpProxyPort}${socatAuth}'`,
      )
    }

    // FTP proxy support (use socks5h for DNS resolution through proxy).
    // Deliberately not connectProxyUrl: given an http:// ftp_proxy, curl does
    // not CONNECT-tunnel by default, it gateways the transfer as
    // `GET ftp://host/path HTTP/1.1` to the proxy — which the mux does not
    // implement, and an env var can't ask curl for --proxytunnel. socks5h is
    // transparent at the TCP layer, so it is the value that works here.
    envVars.push(`FTP_PROXY=socks5h://${auth}localhost:${socksProxyPort}`)
    envVars.push(`ftp_proxy=socks5h://${auth}localhost:${socksProxyPort}`)

    // rsync sends an HTTP CONNECT, so with a token it goes to the HTTP proxy,
    // whose token it is: an external SOCKS proxy would understand neither.
    // rsync decodes nothing and splits at the last `@` and the first `:`,
    // which neither the raw username nor the token holds.
    envVars.push(
      proxyAuthToken && httpProxyPort
        ? `RSYNC_PROXY=${userRaw}:${proxyAuthToken}@localhost:${httpProxyPort}`
        : `RSYNC_PROXY=localhost:${socksProxyPort}`,
    )

    // Database tools NOTE: Most database clients don't have built-in proxy support
    // You typically need to use SSH tunneling or a SOCKS wrapper like tsocks/proxychains

    // Docker CLI uses HTTP for the API
    // This makes Docker use the HTTP proxy for registry operations
    envVars.push(
      `DOCKER_HTTP_PROXY=http://${auth}localhost:${httpProxyPort || socksProxyPort}`,
    )
    envVars.push(
      `DOCKER_HTTPS_PROXY=http://${auth}localhost:${httpProxyPort || socksProxyPort}`,
    )

    // Google Cloud SDK - has specific proxy settings.
    // proxy/type names the protocol the *proxy* speaks, not the traffic it
    // tunnels. Our HTTP CONNECT proxy carries TLS to Google APIs, so the
    // correct value is "http" (gcloud only accepts http, http_no_tunnel,
    // socks4, socks5; "https" is rejected at startup).
    if (httpProxyPort) {
      envVars.push(`CLOUDSDK_PROXY_TYPE=http`)
      envVars.push(`CLOUDSDK_PROXY_ADDRESS=localhost`)
      envVars.push(`CLOUDSDK_PROXY_PORT=${httpProxyPort}`)
      if (proxyAuthToken) {
        envVars.push(`CLOUDSDK_PROXY_USERNAME=${userRaw}`)
        envVars.push(`CLOUDSDK_PROXY_PASSWORD=${proxyAuthToken}`)
      }
    }

    // kubectl, the AWS CLI, the Azure CLI, Terraform and gRPC read the
    // standard vars already emitted; nothing tool-specific is needed.
  }

  // Do not set HTTP_PROXY/HTTPS_PROXY to SOCKS URLs in the SOCKS-only path:
  // most HTTP clients reject socks*:// in those vars. ALL_PROXY (above)
  // already carries the route for clients that read it.

  return envVars
}

/**
 * A POSIX sh script for an ssh ProxyCommand (`$1` host, `$2` port): an HTTP
 * CONNECT through the proxy on 127.0.0.1:`proxyPort` with the Basic
 * credential `basic`, then stdin and stdout relayed by `nc`.
 *
 * The host comes from a git URL, which a repository chooses. It is never
 * script text or printf's format, and one that could end the request line is
 * refused before anything is sent.
 *
 * The response head is read here, so a refusal is one line on stderr, with
 * the status line's own words. The pipeline runs in the background (hence
 * stdin as fd 3) so that this shell can close its own copy of stdout: held,
 * it would keep an end of file from ssh.
 *
 * `nc` is the one macOS ships, by path: it leaves when the network side
 * ends, which is how ssh learns of it. Current OpenBSD and Debian ones stay
 * until their stdin ends too, and ssh would wait.
 */
export function sshConnectScript(
  proxyPort: number,
  basic: string,
  nc = '/usr/bin/nc',
): string {
  return (
    'LC_ALL=C; no() { printf "sandbox proxy: %s\\n" "$*" >&2; exit 1; }; ' +
    'case $1 in ""|*[!A-Za-z0-9._:-]*) no bad host;; *:*) set -- "[$1]" "$2";; esac; ' +
    'case $2 in ""|*[!0-9]*) no bad port;; esac; ' +
    'exec 3<&0; ' +
    `{ printf "CONNECT %s HTTP/1.1\\r\\nHost: %s\\r\\nProxy-Authorization: Basic ${basic}\\r\\n\\r\\n" "$1:$2" "$1:$2"; exec /bin/cat <&3; } | ` +
    `${nc} 127.0.0.1 ${proxyPort} | ` +
    '{ read -r v why; while read -r v; do case $v in ""|?) break;; esac; done; ' +
    'case $why in "200 "*) exec /bin/cat;; esac; ' +
    'why=${why%?}; no "$1:$2: ${why:-no answer}"; } & ' +
    'exec >&-; wait $!'
  )
}

/**
 * `safe.directory` entries above this count collapse to a single
 * `safe.directory=*`. Keeps `GIT_CONFIG_COUNT` (and the argv it rides
 * on) bounded when the safe-dir set is wide.
 */
const SAFE_DIRECTORY_WILDCARD_THRESHOLD = 8

/**
 * Build the `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_<n>` /
 * `GIT_CONFIG_VALUE_<n>` env-var set for the sandboxed child.
 *
 * Emits:
 *   - `safe.directory=<dir>` for each entry in `safeDirs` (or one
 *     `safe.directory=*` when the list is long) — inside the sandbox
 *     the working tree is owned by a different user (Windows: the
 *     real user vs `srt-sandbox`; Linux: unmapped uid under
 *     `bwrap --unshare-user`), so git refuses with "detected dubious
 *     ownership" without it.
 *   - `http.schannelUseSSLCAInfo=true` and
 *     `http.schannelCheckRevoke=false` when `schannelCa` (Windows
 *     only) — makes git's schannel backend honor `GIT_SSL_CAINFO`
 *     without `-c http.sslBackend=openssl`. Revocation is disabled
 *     because CryptoAPI CRL/OCSP fetches ignore proxy env and would
 *     be WFP-fenced.
 *   - `http.sslBackend=openssl` when `opensslBackend` — for a child
 *     whose token Schannel refuses (the write-restricted token).
 *
 * Composes with an existing `GIT_CONFIG_COUNT` in `baseEnv` by
 * continuing its numbering; the returned `GIT_CONFIG_COUNT` is the
 * new total. `baseEnv` should reflect what the child will actually
 * see: on Windows the two-hop launch means the broker's own
 * `process.env` never reaches the child, so `baseEnv` is the caller
 * overlay (`WindowsSandboxParams.setEnvVars`); on Linux/macOS the
 * child inherits `process.env`, so callers use
 * {@link buildPosixGitSafeDirEnv} (which folds in `process.env`,
 * `unsetEnvVars`, and `setEnvVars`).
 *
 * Paths are emitted with forward slashes so the value survives
 * msys2's env conversion untouched and native git accepts it (a
 * no-op on POSIX paths).
 */
export function buildGitConfigEnv(opts: {
  safeDirs: readonly string[]
  /** Windows-only schannel knobs; default false. */
  schannelCa?: boolean
  /** Windows-only: select git's OpenSSL TLS backend; default false. */
  opensslBackend?: boolean
  baseEnv?: Readonly<Record<string, string | undefined>>
}): Record<string, string> {
  // An explicit `GIT_CONFIG_COUNT=0` in baseEnv is an opt-out ("no
  // env-level git config") — respect it rather than overwriting.
  if (opts.baseEnv?.GIT_CONFIG_COUNT === '0') return {}
  const parsed = Number.parseInt(opts.baseEnv?.GIT_CONFIG_COUNT ?? '', 10)
  const start = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
  let n = start
  const out: Record<string, string> = {}
  const emit = (key: string, value: string) => {
    out[`GIT_CONFIG_KEY_${n}`] = key
    out[`GIT_CONFIG_VALUE_${n}`] = value
    n++
  }
  const dirs = [
    ...new Set(
      opts.safeDirs
        .filter((d): d is string => !!d)
        .map(d => {
          const fwd = d.replace(/\\/g, '/')
          const stripped = trimTrailingSeparators(fwd)
          // Don't strip the trailing slash off a bare root: `C:`
          // is drive-relative-cwd (git wants `C:/`), and `` is
          // git's list-reset sentinel for safe.directory (would
          // wipe preceding entries) — POSIX `/` must stay `/`.
          if (stripped === '' || /^[A-Za-z]:$/.test(stripped)) {
            return `${stripped}/`
          }
          return stripped
        }),
    ),
  ]
  if (dirs.length > SAFE_DIRECTORY_WILDCARD_THRESHOLD) {
    emit('safe.directory', '*')
  } else {
    // git matches safe.directory against the REPO TOP-LEVEL exactly,
    // so a workspace root doesn't cover a nested repo. Emit both the
    // exact path and the `<dir>/*` glob (git ≥2.46) so any repo
    // at-or-under a granted dir is trusted. Roots keep their trailing
    // `/`; don't double it in the glob (`//*` never wildmatches).
    for (const d of dirs) {
      emit('safe.directory', d)
      emit('safe.directory', d.endsWith('/') ? `${d}*` : `${d}/*`)
    }
  }
  if (opts.schannelCa) {
    emit('http.schannelUseSSLCAInfo', 'true')
    emit('http.schannelCheckRevoke', 'false')
  }
  if (opts.opensslBackend) {
    emit('http.sslBackend', 'openssl')
  }
  if (n === start) return {}
  out.GIT_CONFIG_COUNT = String(n)
  return out
}

/**
 * POSIX-side wrapper over {@link buildGitConfigEnv} that constructs
 * the correct `baseEnv` for a Linux/macOS sandbox: the child inherits
 * `process.env` under bwrap/sandbox-exec, then `unsetEnvVars` are
 * dropped and `setEnvVars` overlaid — so numbering must continue from
 * whatever `GIT_CONFIG_COUNT` survives that. Shared by
 * `wrapCommandWithSandbox{Linux,MacOS}`.
 */
export function buildPosixGitSafeDirEnv(opts: {
  safeDirs: readonly string[]
  unsetEnvVars?: readonly string[]
  setEnvVars?: Readonly<Record<string, string>>
}): Record<string, string> {
  const baseEnv: Record<string, string | undefined> = {
    GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT,
  }
  for (const k of opts.unsetEnvVars ?? []) delete baseEnv[k]
  Object.assign(baseEnv, opts.setEnvVars ?? {})
  return buildGitConfigEnv({ safeDirs: opts.safeDirs, baseEnv })
}

/**
 * How much of an attribution key rides the carriers. A key is cut to this
 * many characters before encoding, so two commands that share this much of
 * a prefix share a key.
 */
export const SANDBOXED_COMMAND_KEY_LENGTH = 100

/**
 * The attribution key for an invocation: the caller's `commandId`, or the
 * command itself when there is no usable id.
 */
export function attributionKeyFor(
  command: string,
  commandId: string | undefined,
): string {
  // Falsy, not `=== undefined`: every carrier drops an empty attribution, and
  // a JavaScript caller's `null` would throw in encodeSandboxedCommand.
  return !commandId ? command : commandId
}

/**
 * Encode a command for sandbox monitoring
 * Truncates to SANDBOXED_COMMAND_KEY_LENGTH chars and base64 encodes to
 * avoid parsing issues
 */
export function encodeSandboxedCommand(command: string): string {
  const truncatedCommand = command.slice(0, SANDBOXED_COMMAND_KEY_LENGTH)
  return Buffer.from(truncatedCommand).toString('base64')
}

/**
 * Decode a base64-encoded command from sandbox monitoring
 */
export function decodeSandboxedCommand(encodedCommand: string): string {
  return Buffer.from(encodedCommand, 'base64').toString('utf8')
}

/** Base proxy username; the auth token is the credential, this is a label. */
export const PROXY_AUTH_USER = 'srt'

/** RFC 1929 caps a SOCKS5 username at 255 bytes. */
const MAX_PROXY_USERNAME_BYTES = 255

/**
 * The longest encodedCommand a carrier this process mints can hold: what is
 * left of the username budget after `srt.`. Every carrier is bounded far more
 * loosely than that (an HTTP proxy header budget is kilobytes), so a longer
 * attribution field was not minted here and is stored by nobody.
 */
export const MAX_ENCODED_COMMAND_BYTES =
  MAX_PROXY_USERNAME_BYTES - Buffer.byteLength(`${PROXY_AUTH_USER}.`)

/**
 * Build the proxy username for a sandboxed command: `srt.<encodedCommand>`
 * so the proxy can attribute a denial to the invocation that triggered it,
 * or bare `srt` when there is nothing to attribute. A multibyte command whose
 * 100-code-unit truncation still base64s past the username budget would fail
 * the SOCKS handshake, so fall back to bare `srt` (attribution is lost,
 * connectivity is not).
 */
export function proxyUsernameFor(encodedCommand: string | undefined): string {
  if (!encodedCommand) return PROXY_AUTH_USER
  const user = `${PROXY_AUTH_USER}.${encodedCommand}`
  return Buffer.byteLength(user) <= MAX_PROXY_USERNAME_BYTES
    ? user
    : PROXY_AUTH_USER
}

/**
 * Inverse of {@link proxyUsernameFor}: extract the encodedCommand suffix
 * from `srt.<encodedCommand>`, or undefined for bare `srt` / anything else.
 * The username is presented by the client inside the sandbox. A forged
 * suffix cannot authenticate (the token does that), but it decides which
 * invocation a denial is attributed to in the violation report and which
 * registered network allow list applies to the connection: see
 * `SandboxManager.registerCommandNetworkLists` for what that asks of an id. A
 * suffix past {@link MAX_ENCODED_COMMAND_BYTES} is longer than this process
 * can mint, so it is dropped rather than stored: the denial is still
 * recorded, unattributed, and no registered list applies.
 */
export function encodedCommandFromProxyUser(
  username: string | undefined,
): string | undefined {
  if (!username || !username.startsWith(`${PROXY_AUTH_USER}.`)) return undefined
  const suffix = username.slice(PROXY_AUTH_USER.length + 1)
  if (!suffix || Buffer.byteLength(suffix) > MAX_ENCODED_COMMAND_BYTES) {
    return undefined
  }
  return suffix
}

export interface ExpandGlobOptions {
  /**
   * Match case-insensitively. Set this on Windows where the
   * pattern's static prefix may differ in case from what
   * `readdirSync` returns. Default: false (Linux/macOS callers
   * don't need it).
   */
  caseInsensitive?: boolean
  /**
   * A directory the pattern is walked beneath, taken as the name it is: a
   * leading run of `globPath` that exists on disk and may itself hold `[`,
   * `*` or `?`. Only what follows it is pattern. The glob dialect has no
   * escape, so this is the one way to say where such a name ends. A
   * `TypeError` is thrown for one that is empty or the root, or that
   * `globPath` does not start with, up to a separator.
   */
  anchor?: string
}

/** What the walk reads of a listed entry. */
type GlobWalkEntry = Pick<fs.Dirent, 'name' | 'isDirectory' | 'isSymbolicLink'>

/** What listing a real directory gave, its entries with their types or the
 *  error that has it denied whole: a second position, or a second pattern,
 *  reads the same answer. */
export type GlobWalkListings = Map<string, GlobWalkEntry[] | Error>

export type GlobWalkOptions = ExpandGlobOptions & {
  withDirectoryForm?: boolean
  followSymlinkedDirectories?: boolean
  /** Handed to every walk of one configuration, so that patterns with a
   *  base in common list each directory once between them. */
  listings?: GlobWalkListings
}

/** Work that can be left between two steps and taken up again. */
export type Steps<T> = Generator<undefined, T, undefined>

/** Runs `steps` to the end, on the spot. */
export function finish<T>(steps: Steps<T>): T {
  for (;;) {
    const step = steps.next()
    if (step.done) return step.value
  }
}

/** How long {@link finishInTurns} works before it lets others have a turn. */
const TURN_MS = 10

/**
 * Runs `steps` to the end, letting the event loop have a turn every
 * {@link TURN_MS}: a walk of a large tree takes seconds, and a caller whose
 * thread is held that long can neither draw nor hear that it should stop.
 * Rejects with `signal`'s reason once that is aborted, however far it got.
 */
export async function finishInTurns<T>(
  steps: Steps<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted()
  let since = performance.now()
  for (;;) {
    const step = steps.next()
    if (!step.done && performance.now() - since < TURN_MS) continue
    if (!step.done) await new Promise(resolve => setImmediate(resolve))
    signal?.throwIfAborted()
    if (step.done) return step.value
    since = performance.now()
  }
}

/** What one recursive walk of a glob's base directory found; see {@link walkGlobPattern}. */
export interface GlobWalk {
  /** Where the walk started, with symlinks resolved (the spelling itself
   *  when it could not be resolved); '' when the pattern had no literal
   *  directory to start from. */
  baseLocation: string
  /** Absolute paths matching the pattern, as spelled from the pattern's base.
   *  One found by listing through a symlinked directory is reported where it
   *  really lives instead. */
  matches: string[]
  /** With `withDirectoryForm`: directories (a symlink to one included)
   *  matching the pattern without its trailing `/**`. */
  directoryMatches: string[]
  /** Every visited entry that is a symbolic link, by full path. */
  symlinks: Set<string>
  /** Symbolic links whose target is there but could not be looked at, so
   *  `realOf` has no entry for them. Unreadable now is not absent: a deny
   *  expansion must cover such a link rather than drop it. */
  uninspectableLinks: Set<string>
  /** Directories the walk could not list (any error but absence) under a
   *  name it reached them by, each named once, and entries that may be one
   *  for all it could learn. What the pattern matches beneath one can be
   *  missing from `matches`; a deny expansion must cover them whole. */
  unlisted: string[]
  /** Where an entry of `matches`, `directoryMatches` or `unlisted` really
   *  lives, for each one that is a symlink or is spelled through one above
   *  the walk. A symlink that does not resolve has no entry, and neither has
   *  what was found through a symlinked directory, which is reported where
   *  it really lives to begin with. */
  realOf: Map<string, string>
}

/**
 * Expand a glob pattern into the concrete paths matching it.
 *
 * Used on Linux (where bubblewrap doesn't support glob patterns
 * natively) and Windows (point-in-time expansion before `srt-win
 * acl stamp`). A symlink is a match in its own right and is not
 * descended into; {@link walkGlobPattern} is the read-deny expansion's
 * richer view of the same walk.
 *
 * @param globPath - A path pattern containing glob characters (e.g., ~/test/*.env)
 * @returns Array of absolute paths matching the glob pattern
 */
export function expandGlobPattern(
  globPath: string,
  opts: ExpandGlobOptions = {},
): string[] {
  return walkGlobPattern(globPath, opts).matches
}

/**
 * A pattern as an automaton that takes a path one name at a time, which is
 * how a walk meets it. A position is a state of it: a place in the pattern
 * where a path component can start.
 *
 * What the pattern matches beneath a directory depends on the directory's
 * spelling only through the positions that spelling leads to, so the walk
 * lists a real directory once per position however many names lead to it,
 * and lists no directory that has none (`proj/*.pem` lists `proj` alone).
 * Beneath `**\/.env` every spelling has the same positions; beneath
 * `**\/secrets/*.pem` a directory named `secrets` has one more.
 *
 * {@link globToRegex} lets two things span a path separator, and each is a
 * choice between two readings that do not:
 *
 * - a `**` written against other text: `X**Y` is `X*Y`, or `X*` / `**` / `*Y`;
 *   and `X**` before a separator is `X` run into what follows, or
 *   `X*` / `**` / what follows;
 * - a bracket expression that can match `/`, such as `[+-9]`: the expression
 *   without the `/`, or a separator.
 *
 * A choice is a branch from the position it is met at, and the readings
 * after it are shared, so the automaton grows with the pattern's length and
 * not with the number of combinations.
 *
 * `splits` is false for a pattern this cannot be done for: one of thousands
 * of components, more than a path has. Its positions say nothing, so every
 * directory is listed, an entry is matched by its whole spelling, and
 * {@link walkGlobPattern} does not list such a pattern through symlinks.
 */
interface GlobPositions {
  splits: boolean
  /** The positions beneath the root directory. */
  start: readonly number[]
  next: (positions: readonly number[], name: string) => readonly number[]
  /** Whether the entry `name` of a directory with `positions` matches the
   *  pattern. Decided from the positions and the name alone, so the walk
   *  never matches anything against a spelling, which grows with every link
   *  it goes through. Only a pattern that does not split reads `spelled`,
   *  the entry's whole path, and that one is not listed through links. */
  matches: (
    positions: readonly number[],
    name: string,
    spelled: string,
  ) => boolean
  /** The same for the pattern without its trailing `/**`; never true for a
   *  pattern that has none. */
  matchesDirectoryForm: (
    positions: readonly number[],
    name: string,
    spelled: string,
  ) => boolean
}

function globPositions(
  normalizedPattern: string,
  flags: string,
): GlobPositions {
  const regex = new RegExp(globToRegex(normalizedPattern), flags)
  const directoryForm = removeTrailingGlobSuffix(normalizedPattern)
  const directoryRegex =
    directoryForm !== normalizedPattern
      ? new RegExp(globToRegex(directoryForm), flags)
      : undefined
  const unsplit: GlobPositions = {
    splits: false,
    start: [0],
    next: () => [0],
    matches: (_positions, _name, spelled) => regex.test(spelled),
    matchesDirectoryForm: (_positions, _name, spelled) =>
      directoryRegex?.test(spelled) === true,
  }

  // A `**`: any name leaves it where it is, and what follows it (`then`) can
  // start at once. With nothing after it, every name beneath it matches.
  type Globstar = { then: number | undefined }
  // A component: one name, matched by one of these. `to` is the position
  // after it, undefined where the pattern ends, which is a match.
  type Component = { edges: { regex: RegExp; to: number | undefined }[] }
  const states: (Globstar | Component)[] = []
  const star = globTokenToRegex({ kind: GlobTokenKind.Star })

  /** The automaton of one pattern, as the position it starts at. */
  const build = (pieces: readonly GlobToken[]): number => {
    const sources = pieces.map(globTokenToRegex)
    const memo = new Map<string, number>()
    const globstar = (then: number | undefined): number =>
      states.push({ then }) - 1
    /** The position of a component that starts at `pieces[i]`, after a
     *  `[^/]*` when `lead`. */
    const componentAt = (i: number, lead: boolean): number => {
      const key = `${i}${lead ? '*' : ''}`
      const known = memo.get(key)
      if (known !== undefined) return known
      if (!lead && pieces[i]?.kind === GlobTokenKind.GlobstarSlash) {
        const id = globstar(undefined)
        memo.set(key, id)
        ;(states[id] as Globstar).then = componentAt(i + 1, false)
        return id
      }
      if (
        !lead &&
        pieces[i]?.kind === GlobTokenKind.Globstar &&
        i === pieces.length - 1
      ) {
        const id = globstar(undefined)
        memo.set(key, id)
        return id
      }
      const component: Component = { edges: [] }
      const id = states.push(component) - 1
      memo.set(key, id)
      const endsWith = (source: string, to: number | undefined): void => {
        component.edges.push({ regex: new RegExp(`^${source}$`, flags), to })
      }
      let source = lead ? star : ''
      for (let j = i; ; j++) {
        const piece = pieces[j]
        if (piece === undefined) {
          endsWith(source, undefined)
          break
        }
        if (piece.kind === GlobTokenKind.Separator) {
          endsWith(source, componentAt(j + 1, false))
          break
        }
        if (piece.kind === GlobTokenKind.Globstar) {
          // Spanning separators: `X*` / `**` / `*Y`. Or not: `X*Y`.
          endsWith(source + star, globstar(componentAt(j + 1, true)))
          source += star
        } else if (piece.kind === GlobTokenKind.GlobstarSlash) {
          // Spanning: `X*` / `**` / what follows. Or X run into it.
          endsWith(source + star, globstar(componentAt(j + 1, false)))
        } else if (piece.kind === GlobTokenKind.Set && piece.matchesSeparator) {
          endsWith(source, componentAt(j + 1, false))
          source += `(?!/)${sources[j]}`
        } else {
          source += sources[j]
        }
      }
      return id
    }
    return componentAt(0, false)
  }

  let starts: number[]
  let firstOfDirectoryForm: number
  try {
    starts = [build(parseGlob(normalizedPattern))]
    firstOfDirectoryForm = states.length
    if (directoryRegex) starts.push(build(parseGlob(directoryForm)))
  } catch {
    // More components than the build can nest.
    return unsplit
  }

  const open = (into: Set<number>, position: number | undefined): void => {
    for (let p = position; p !== undefined && !into.has(p); ) {
      into.add(p)
      const state = states[p]!
      p = 'then' in state ? state.then : undefined
    }
  }
  const sorted = (positions: Set<number>): readonly number[] =>
    [...positions].sort((x, y) => x - y)
  const endsAt = (
    positions: readonly number[],
    name: string,
    ofDirectoryForm: boolean,
  ): boolean =>
    positions.some(p => {
      if (p >= firstOfDirectoryForm !== ofDirectoryForm) return false
      const state = states[p]!
      return 'then' in state
        ? state.then === undefined
        : state.edges.some(e => e.to === undefined && e.regex.test(name))
    })
  const start = new Set<number>()
  for (const p of starts) open(start, p)
  return {
    splits: true,
    start: sorted(start),
    next: (positions, name) => {
      const next = new Set<number>()
      for (const p of positions) {
        const state = states[p]!
        if ('then' in state) open(next, p)
        else {
          for (const edge of state.edges) {
            if (edge.to !== undefined && edge.regex.test(name)) {
              open(next, edge.to)
            }
          }
        }
      }
      return sorted(next)
    },
    matches: (positions, name) => endsAt(positions, name, false),
    matchesDirectoryForm: (positions, name) => endsAt(positions, name, true),
  }
}

/**
 * The literal directory a glob's walk starts from: the static prefix before
 * the pattern's first glob character, without its last path component when
 * that component is not a directory of its own. Split at its separators it
 * is the pattern's own leading components, the empty one of a doubled
 * separator ('C:/a//*.pem': 'C:/a/') included: the walk consumes them one by
 * one, and a base with one more or one fewer matches nothing. A drive root
 * comes back as 'C:', the root of a UNC share as '//server/share'. '/', and
 * '' for a pattern with a wildcard in its first path component, are what
 * {@link globBaseDirIsRoot} refuses.
 *
 * @param normalizedPattern - a pattern already through
 * {@link normalizePathForSandbox} (and, on Windows, {@link toForwardSlashes}),
 * or the tail of one that is walked beneath an anchor
 */
export function globPatternBaseDir(normalizedPattern: string): string {
  const staticPrefix = normalizedPattern.split(/[*?[\]]/)[0]
  if (!staticPrefix) return ''
  // The pattern is spelled with '/' on every host. Windows' own dirname keeps
  // the separator of a root it returns ('C:/'), which no component stands for.
  return staticPrefix.endsWith('/')
    ? staticPrefix.slice(0, -1)
    : path.posix.dirname(staticPrefix)
}

/**
 * Whether a base from {@link globPatternBaseDir} is one no walk starts from:
 * nothing at all, or the root, '/', from which a walk (`/**\/*.pem`) would
 * list every filesystem the machine has mounted. A drive root ('C:') and the
 * root of a UNC share ('//server/share') are bases like any other: each is
 * one volume, which the entry names itself. Refused, every such pattern
 * would go unenforced.
 */
export function globBaseDirIsRoot(baseDir: string): boolean {
  return baseDir === '' || baseDir === '/'
}

/**
 * Normalize to `/` separators so {@link globToRegex} (which treats `/` as the
 * segment boundary) and the static-prefix split work on Windows paths. Gated
 * to win32: `\` is a valid filename byte on POSIX, so rewriting it there
 * would change the path (e.g. a Linux directory literally named `app\creds`).
 */
export function toForwardSlashes(s: string): string {
  return process.platform === 'win32' ? s.replace(/\\/g, '/') : s
}

/**
 * The walk behind {@link expandGlobPattern}: one listing of the pattern's
 * static prefix, filtered by `globPath` and, with `withDirectoryForm`, by
 * `globPath` without its trailing `/**`, with the symlinks seen recorded.
 * With `followSymlinkedDirectories` it also lists through a symlinked
 * directory and reports every match where it really lives.
 */
export function walkGlobPattern(
  globPath: string,
  opts: GlobWalkOptions = {},
): GlobWalk {
  return finish(walkGlobPatternSteps(globPath, opts))
}

/** {@link walkGlobPattern}, a step to a directory. */
export function* walkGlobPatternSteps(
  globPath: string,
  opts: GlobWalkOptions = {},
): Steps<GlobWalk> {
  const walk: GlobWalk = {
    baseLocation: '',
    matches: [],
    directoryMatches: [],
    symlinks: new Set(),
    uninspectableLinks: new Set(),
    unlisted: [],
    realOf: new Map(),
  }

  // Beneath an anchor the pattern is the tail alone, so no character of the
  // anchor is compiled; the walk starts at the anchor plus the tail's base.
  const anchor =
    opts.anchor === undefined ? undefined : toForwardSlashes(opts.anchor)
  const normalizedPattern =
    anchor === undefined
      ? toForwardSlashes(normalizePathForSandbox(globPath))
      : toForwardSlashes(globPath).slice(anchor.length)
  // The tail is cut by length, so a wrong anchor would walk another directory
  // and hand back its matches. Thrown, not skipped: a skipped deny is lost.
  if (
    anchor !== undefined &&
    (!/[^/]/.test(anchor) ||
      !toForwardSlashes(globPath).startsWith(anchor) ||
      !(anchor.endsWith('/') || /^(\/|$)/.test(normalizedPattern)))
  ) {
    throw new TypeError(
      `Glob pattern ${globPath} does not lie beneath the anchor ${opts.anchor}`,
    )
  }
  const patternBaseDir = globPatternBaseDir(normalizedPattern)
  const baseDirBelowAnchor = patternBaseDir === '/' ? '' : patternBaseDir
  const baseDir =
    anchor === undefined ? patternBaseDir : anchor + baseDirBelowAnchor
  if (globBaseDirIsRoot(baseDir)) {
    logForDebugging(
      `[Sandbox] Glob pattern has no literal directory below the root to start from, skipping: ${globPath}`,
      { level: 'warn' },
    )
    return walk
  }

  // `s`: a name may hold a line terminator, which `.` alone does not match.
  const flags = opts.caseInsensitive ? 'is' : 's'
  const positions = globPositions(normalizedPattern, flags)
  if (opts.followSymlinkedDirectories && !positions.splits) {
    logForDebugging(
      `[Sandbox] Glob pattern ${globPath} cannot be followed one path component at a time, so it is matched against real paths only and not through symlinked directories`,
      { level: 'warn' },
    )
  }

  // A search of (directory, position): each real directory is listed once
  // for each position a spelling of it leads to. The names for one directory
  // are as many as the routes the links offer (n directories linking to each
  // other: about e*n!), and the sets of positions a tree can lead to are as
  // many as the subsets of them, while the positions are as many as the
  // pattern has, whatever the tree holds. So the work is the size of the tree
  // times the length of the pattern. One readdir per directory rather than
  // readdirSync's `recursive` option, so an unreadable subtree costs only
  // itself, not the whole pattern. A directory that is not there is not a
  // case of its own: the listing below tells an absent directory from one
  // that must be denied whole.
  //
  // Nothing here grows with the links a tree holds. An entry is matched from
  // its directory's positions and its own name, never against a spelling, and
  // a directory reached through a link is carried, and what it holds is
  // reported, by its real path, so no path gets longer than a real one.
  type Frame = {
    /** The directory as spelled from the pattern's base, or `real` for one
     *  reached through a link. */
    dir: string
    /** `dir` with every symlink resolved. */
    real: string
    /** The shortest name known for the directory, which a filesystem call
     *  falls back on: through a link it can be short enough to name where a
     *  real path near PATH_MAX is not. */
    short: string
    positions: readonly number[]
  }
  /**
   * What the walk knows about one real directory, whatever the names that
   * lead to it. A listing failure is not recorded against its positions: it
   * can belong to the name the listing was tried under (a real path too long
   * to name) while the directory is there under another, and letting that
   * name answer for the others would drop every match beneath it.
   */
  type DirectoryRecord = {
    /** The positions it has been listed for, each of them successfully. */
    listedFor: Set<number>
    /** Whether it is already in `walk.unlisted`, which names it once. */
    unlisted?: true
  }
  const records = new Map<string, DirectoryRecord>()
  const listings: GlobWalkListings = opts.listings ?? new Map()
  const pending: Frame[] = []
  const codeOf = (err: unknown): string | undefined =>
    (err as NodeJS.ErrnoException | undefined)?.code
  /**
   * A filesystem call on a real path and, when that fails, on a shorter name
   * for it. The real path crosses no link, so a long chain of them cannot fail
   * the call (ELOOP) and nothing can lead it elsewhere. It can still fail for
   * a reason that is not the object's: a path too long to name, a busy host,
   * a runtime whose call does not take the name. So the short name is asked
   * after every failure. But it crosses links a sandboxed command can repoint,
   * at an empty directory or at nothing, so what it says is only ever ADDED to
   * what the real path said:
   * - a real path that failed with anything but `absent` or ENAMETOOLONG says
   *   that something is there and was not read. `unread` is called, and the
   *   caller covers that whole whatever the short name answers;
   * - of two failures the one thrown is the one that is not `absent`, so
   *   "could not be read" never comes out as "is not there".
   */
  const onRealPath = <T>(
    real: string,
    short: string,
    call: (p: string) => T,
    absent: (err: unknown) => boolean,
    unread: () => void,
  ): T => {
    try {
      return call(real)
    } catch (first) {
      if (short === real) throw first
      let answer: T
      try {
        answer = call(short)
      } catch (second) {
        throw absent(first) && !absent(second) ? second : first
      }
      if (!absent(first) && codeOf(first) !== 'ENAMETOOLONG') {
        logForDebugging(
          `[Sandbox] ${real} could not be read for glob pattern ${globPath}, so it is covered whole, whatever ${short} leads to: ${first}`,
          { level: 'warn' },
        )
        unread()
      }
      return answer
    }
  }
  /** Where a symlink leads and whether that is a directory. 'absent' when
   *  nothing is there to descend into; 'uninspectable' when something is and
   *  it could not be looked at, which is not the same thing: a same-uid
   *  command can make a target unsearchable and undo that from inside the
   *  next sandbox, so a deny must still cover the link. `unread` when only the
   *  short name said where it leads: both, see {@link onRealPath}. */
  type LinkTarget =
    | { real: string; isDirectory: boolean; unread: boolean }
    | 'absent'
    | 'uninspectable'
  const linkTargets = new Map<string, LinkTarget>()
  const linkTargetOf = (linkPath: string, realLinkPath: string): LinkTarget => {
    const cached = linkTargets.get(realLinkPath)
    if (cached !== undefined) return cached
    let target: LinkTarget
    try {
      let unread = false
      const found = onRealPath(
        realLinkPath,
        linkPath,
        p => ({
          isDirectory: fs.statSync(p).isDirectory(),
          real: realPathOf(p),
        }),
        isAbsenceErrno,
        () => (unread = true),
      )
      target = { ...found, unread }
    } catch (err) {
      target = isAbsenceErrno(err) ? 'absent' : 'uninspectable'
    }
    linkTargets.set(realLinkPath, target)
    return target
  }
  /** An entry of the directory `real`, listed under the name `listedAs`, with
   *  its type. Some file systems list names without one (some NFS and FUSE
   *  mounts, XFS with ftype=0). Every `is…()` of such an entry answers false,
   *  and taken at its word a directory would be passed over with all the
   *  pattern matches beneath it. So it is asked for, at the cost of one call;
   *  an entry that was listed with a type costs none. */
  const withType = (
    entry: fs.Dirent,
    listedAs: string,
    real: string,
  ): GlobWalkEntry => {
    if (
      entry.isFile() ||
      entry.isDirectory() ||
      entry.isSymbolicLink() ||
      entry.isFIFO() ||
      entry.isSocket() ||
      entry.isCharacterDevice() ||
      entry.isBlockDevice()
    ) {
      return entry
    }
    const { name } = entry
    const spelled = path.join(listedAs, name)
    let type: 'directory' | 'link' | 'other' = 'other'
    try {
      const stats = fs.lstatSync(spelled)
      if (stats.isDirectory()) type = 'directory'
      else if (stats.isSymbolicLink()) type = 'link'
    } catch {
      try {
        // Where it leads can still tell: only a link leads away from its place.
        const isDirectory = fs.statSync(spelled).isDirectory()
        if (realPathOf(spelled) !== path.join(real, name)) type = 'link'
        else if (isDirectory) type = 'directory'
      } catch (err) {
        // Only links make a circle. One that is not there is gone since it was
        // listed, which leaves its name to be matched: kept, that denies no
        // less than a listing made a moment later. Any other may be a
        // directory, and is taken for one whose listing has failed: it is not
        // gone into, and is denied whole where the pattern reaches beneath it.
        const code = (err as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ELOOP') type = 'link'
        else if (code !== 'ENOENT') {
          type = 'directory'
          listings.set(
            path.join(real, name),
            err instanceof Error ? err : new Error(String(err)),
          )
        }
      }
    }
    return {
      name,
      isDirectory: () => type === 'directory',
      isSymbolicLink: () => type === 'link',
    }
  }

  // The base as the filesystem is asked about it: a drive root gets back its
  // separator, since 'C:' on its own names the drive's current directory.
  // The positions are still reached from the base without one.
  const baseSpelling = /^[A-Za-z]:$/.test(baseDir) ? `${baseDir}/` : baseDir
  let baseReal = baseSpelling
  try {
    baseReal = realPathOf(baseSpelling)
  } catch {
    // Not there, or a component of it cannot be resolved: list the spelling.
  }
  walk.baseLocation = baseReal
  pending.push({
    dir: baseSpelling,
    real: baseReal,
    short: baseSpelling.length < baseReal.length ? baseSpelling : baseReal,
    positions: (anchor === undefined ? baseDir : baseDirBelowAnchor)
      .split('/')
      .reduce(positions.next, positions.start),
  })
  for (let frame = pending.pop(); frame !== undefined; frame = pending.pop()) {
    const { dir, real } = frame
    const record: DirectoryRecord = records.get(real) ?? {
      listedFor: new Set(),
    }
    records.set(real, record)
    // What a position finds beneath a directory does not depend on the
    // others it came with, so only the ones new to this directory are taken.
    const fresh = frame.positions.filter(p => !record.listedFor.has(p))
    if (fresh.length === 0) continue
    yield
    // Once. What one pattern denies is denied for the whole configuration, so
    // what the short name listed is kept for the next pattern like any other.
    const denyWhole = (): void => {
      if (record.unlisted) return
      record.unlisted = true
      walk.unlisted.push(dir)
      if (real !== dir) walk.realOf.set(dir, real)
    }
    let entries: GlobWalkEntry[]
    try {
      const known = listings.get(real)
      if (known instanceof Error) throw known
      entries =
        known ??
        onRealPath(
          real,
          frame.short,
          p =>
            fs
              .readdirSync(p, { withFileTypes: true })
              .map(entry => withType(entry, p, real)),
          err => codeOf(err) === 'ENOENT',
          denyWhole,
        )
      listings.set(real, entries)
    } catch (err) {
      const errorCode = codeOf(err)
      logForDebugging(
        `[Sandbox] Error listing ${dir} for glob pattern ${globPath}: ${err}`,
        { level: errorCode === 'ENOENT' ? 'info' : 'warn' },
      )
      if (errorCode !== 'ENOENT') {
        // Kept, or every pattern would try the directory again: one that
        // would have cleared meanwhile hides more. An absence is not kept. It
        // is the one answer that denies nothing, so each pattern asks, under
        // each name. Nor is anything kept in a walk's own map: there a second
        // name for the directory still gets its try (see `listedFor`).
        if (opts.listings !== undefined) {
          listings.set(
            real,
            err instanceof Error ? err : new Error(String(err)),
          )
        }
        denyWhole()
      }
      continue
    }
    for (const p of fresh) record.listedFor.add(p)
    for (const entry of entries) {
      // Nearly every entry of a large tree: a plain file the pattern does not
      // match, which nothing below records. A pattern that splits is matched
      // by name, so no path need be spelled to find that out.
      if (
        positions.splits &&
        !entry.isDirectory() &&
        !entry.isSymbolicLink() &&
        !positions.matches(fresh, entry.name, '')
      ) {
        continue
      }
      const fullPath = path.join(dir, entry.name)
      const realPath = path.join(real, entry.name)
      // A pattern that does not split is matched by its whole spelling, and
      // beneath an anchor that is the spelling from the anchor on. It is never
      // listed through a link, so every path it sees starts with the anchor.
      const spelled = toForwardSlashes(fullPath)
      const candidate =
        anchor !== undefined && spelled.startsWith(anchor)
          ? spelled.slice(anchor.length)
          : spelled
      const isMatch = positions.matches(fresh, entry.name, candidate)
      if (isMatch) walk.matches.push(fullPath)
      if (entry.isDirectory()) {
        const beneath = positions.next(fresh, entry.name)
        const isDirectoryMatch =
          opts.withDirectoryForm === true &&
          positions.matchesDirectoryForm(fresh, entry.name, candidate)
        if (isDirectoryMatch) walk.directoryMatches.push(fullPath)
        if ((isMatch || isDirectoryMatch) && realPath !== fullPath) {
          walk.realOf.set(fullPath, realPath)
        }
        if (beneath.length > 0) {
          pending.push({
            dir: fullPath,
            real: realPath,
            short: path.join(frame.short, entry.name),
            positions: beneath,
          })
        }
        continue
      }
      if (!entry.isSymbolicLink()) {
        if (isMatch && realPath !== fullPath) {
          walk.realOf.set(fullPath, realPath)
        }
        continue
      }
      walk.symlinks.add(fullPath)
      // Only the read-deny expansion lists through a symlinked directory: it
      // has to cover what the pattern reaches by every name. The allowRead
      // expansion and the Windows ACL stamp take the link itself and stop
      // there, as the allow bind and the ACL they feed do — Windows does not
      // follow reparse points at all.
      if (!opts.followSymlinkedDirectories) continue
      const isDirectoryFormCandidate =
        opts.withDirectoryForm === true &&
        positions.matchesDirectoryForm(fresh, entry.name, candidate)
      // A pattern that does not split is not listed through a link: no two
      // names for a directory can be told apart, so none but its own is
      // listed. A link that is itself a match still denies what it leads to.
      const beneath = positions.splits ? positions.next(fresh, entry.name) : []
      if (!isMatch && !isDirectoryFormCandidate && beneath.length === 0) {
        continue
      }
      const shortPath = path.join(frame.short, entry.name)
      const target = linkTargetOf(shortPath, realPath)
      if (target === 'absent') continue
      const unread = target === 'uninspectable' || target.unread
      if (unread) {
        // Where it leads is unknown, or known from the short name alone, so it
        // gets no real location — but it is still a match, and a deny
        // expansion covers it under its own spelling.
        walk.uninspectableLinks.add(fullPath)
        if (isDirectoryFormCandidate) walk.directoryMatches.push(fullPath)
      }
      // Nothing is listed through a link that leads nobody knows where.
      if (target === 'uninspectable') continue
      // Where the short name alone says it leads is denied besides: for the
      // root, as for any link to it, the directory that holds the link.
      if (
        unread &&
        (isMatch || (isDirectoryFormCandidate && target.isDirectory))
      ) {
        walk.matches.push(target.real === '/' ? real : target.real)
      }
      if (isMatch && !unread) walk.realOf.set(fullPath, target.real)
      if (!target.isDirectory) continue
      if (isDirectoryFormCandidate && !unread) {
        walk.directoryMatches.push(fullPath)
        walk.realOf.set(fullPath, target.real)
      }
      if (beneath.length === 0) continue
      // A link that leads up — to this directory or above it, or to the
      // walk's base or above it — is not listed through: beneath it is a tree
      // the pattern was never aimed at (`/`, a home directory).
      if (
        isAtOrUnder(real, target.real) ||
        isAtOrUnder(baseReal, target.real)
      ) {
        logForDebugging(
          `[Sandbox] Not following symlink ${fullPath} -> ${target.real} for glob pattern ${globPath}: it leads back up the tree`,
        )
        continue
      }
      // The one line that names the link: matches are reported by real path.
      logForDebugging(
        `[Sandbox] Following symlink ${fullPath} -> ${target.real} for glob pattern ${globPath}`,
      )
      pending.push({
        dir: target.real,
        real: target.real,
        short: shortPath.length < target.real.length ? shortPath : target.real,
        positions: beneath,
      })
    }
  }

  return walk
}
