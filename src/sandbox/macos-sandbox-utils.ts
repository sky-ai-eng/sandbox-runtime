import { quote } from '../utils/shell-quote.js'
import { spawn } from 'child_process'
import * as fs from 'fs'
import { homedir } from 'os'
import * as path from 'path'
import { logForDebugging } from '../utils/debug.js'
import { realPathOf, wayTo } from '../utils/real-path.js'
import { whichSync } from '../utils/which.js'
import { buildJavaToolOptions } from './java-proxy-agent.js'
import { pathWithProcessTools } from './macos-process-tools.js'
import {
  findMacOSSessionHelper,
  missingSessionHelper,
  packagedMacOSSessionHelper,
} from './macos-session.js'
import {
  createViolationLogReader,
  type LoggedDenial,
} from './macos-violation-log.js'
import {
  normalizePathForSandbox,
  generateProxyEnvVars,
  buildPosixGitSafeDirEnv,
  attributionKeyFor,
  encodeSandboxedCommand,
  decodeSandboxedCommand,
  containsGlobChars,
  isAtOrUnder,
  isStrictlyUnder as isPathStrictlyUnder,
  macOSPathKey,
  wayOfAllowed,
  warnOfPlantableLink,
  getDangerousFiles,
  getDangerousDirectories,
  ripgrepConfigDenyPaths,
  scanMandatoryDenyPathsSync,
  MACOS_DEFAULT_MANDATORY_DENY_SEARCH_DEPTH,
  type MandatoryDenyScan,
} from './sandbox-utils.js'
import {
  denyGlobRegex,
  escapeRegexLiteral,
  globToRegex,
  globTokenToRegex,
  GlobTokenKind,
  parseGlob,
} from './glob-pattern.js'
import { linkJudge, noteCommandWrites } from './host-programs.js'
import { shouldIgnoreViolation } from './sandbox-violation-store.js'
import { literalReadings, type PathListKind } from './path-entries.js'

import type {
  FsReadRestrictionConfig,
  FsWriteRestrictionConfig,
} from './sandbox-schemas.js'
import {
  APPLE_MACH_NAME_PREFIXES,
  type IgnoreViolationsConfig,
  PROCESS_ARGUMENTS_SYSCTL_PREFIX,
} from './sandbox-config.js'

export interface MacOSSandboxParams {
  command: string
  /**
   * Attribution key for this invocation: the string encoded into the
   * seatbelt log tag and the proxy username, and reported as the
   * violation's `command`. Defaults to `command`. Set it when the string
   * you execute differs from the one you will later look violations up by
   * (e.g. you wrap an assembled `source snapshot && eval '<cmd>'` but query
   * `getViolationsForCommand('<cmd>')`).
   */
  commandId?: string
  needsNetworkRestriction: boolean
  httpProxyPort?: number
  socksProxyPort?: number
  /** Per-session proxy auth token; embedded in proxy env URLs. */
  proxyAuthToken?: string
  /** Path to the TLS-termination CA cert; injected as trust env vars. */
  caCertPath?: string
  /** Path to the JVM proxy agent jar; injected via JAVA_TOOL_OPTIONS. */
  javaAgentJarPath?: string
  allowUnixSockets?: string[]
  allowAllUnixSockets?: boolean
  allowLocalBinding?: boolean
  allowLocalPorts?: number[]
  allowMachLookup?: string[]
  allowMachRegister?: string[]
  readConfig: FsReadRestrictionConfig | undefined
  writeConfig: FsWriteRestrictionConfig | undefined
  /**
   * The directory of the ps, pgrep, pkill, and killall that replace macOS's
   * own, which do not run in a sandbox (see macos-process-tools.ts). Put
   * first on the command's PATH.
   */
  processToolsDir?: string
  /**
   * srt-session, which starts the command in a session of its own (see
   * macos-session.ts). Found next to the package when left out; on macOS
   * the wrap fails when it is not found.
   */
  sessionHelperPath?: string
  /** Environment variable names to unset for the sandboxed child (env -u) */
  unsetEnvVars?: string[]
  /** Environment variables to set for the sandboxed child (env NAME=VALUE) */
  setEnvVars?: Record<string, string>
  /**
   * Whole-file credential masks. SBPL cannot redirect reads, so on macOS
   * these degrade to read-deny on realPath until the DYLD interposer
   * lands. fakePath is unused here.
   */
  maskedFileBinds?: Array<{ realPath: string; fakePath: string }>
  /**
   * Masked files that degraded to a read-deny because their extract
   * pattern matched nothing under `onExtractNoMatch: 'deny'`. Denied as
   * literals, like {@link maskedFileBinds}: each is a file the library
   * opened, not a spelling to match.
   */
  degradeToDenyPaths?: readonly string[]
  ignoreViolations?: IgnoreViolationsConfig | undefined
  allowPty?: boolean
  allowSysctlRead?: string[]
  allowGitConfig?: boolean
  allowGitmodules?: boolean
  allowIdeDirectories?: boolean
  /**
   * How many levels of directories are read for the protected paths that
   * exist below the working directory; see {@link scanMandatoryDenyPaths}.
   * Default: 5.
   */
  mandatoryDenySearchDepth?: number
  /**
   * Directories to emit as `safe.directory` via `GIT_CONFIG_*` env
   * vars — see {@link buildPosixGitSafeDirEnv}.
   */
  gitSafeDirectories?: readonly string[]
  enableWeakerNetworkIsolation?: boolean
  allowAppleEvents?: boolean
  binShell?: string
}

/**
 * The mandatory write denies for the working directory itself: each
 * dangerous name directly in it, there or not, so that the working directory
 * cannot be made a repository, or given an IDE's or Claude's directory, by a
 * command. What is protected below the working directory is what exists
 * there when the command is wrapped; see {@link foundMandatoryDenies}.
 * ripgrep's config file is denied too, wherever it is.
 *
 * Each is a literal entry: the cwd is a name on disk that may contain `[`,
 * `*` or `?`.
 */
export function macGetMandatoryDenyEntries(
  allowGitConfig = false,
  allowGitmodules = false,
  allowIdeDirectories = false,
): PathEntry[] {
  const cwd = normalizePathForSandbox(process.cwd(), { literal: true })
  const literal = (relativePath: string): PathEntry =>
    toLiteralPathEntry(path.resolve(cwd, relativePath))
  return [
    ...getDangerousFiles(allowGitmodules).map(literal),
    ...getDangerousDirectories(allowIdeDirectories).map(literal),
    // Git hooks are always blocked for security
    literal('.git/hooks'),
    // Git config - conditionally blocked based on allowGitConfig setting
    ...(allowGitConfig ? [] : [literal('.git/config')]),
    ...ripgrepConfigDenyPaths().map(toLiteralPathEntry),
  ]
}

/**
 * The mandatory write denies as patterns: each dangerous name anywhere
 * below the working directory, whether it exists or not. Used in place of
 * what the scan found when there is too much to scan or to name in one
 * profile ({@link foundMandatoryDenies}).
 *
 * A pattern covers a path that does not exist yet, so under these no
 * repository can be made below the working directory (`git init`,
 * `git clone` and `git submodule add` fail there), and no `.vscode`, `.idea`
 * or `.claude/commands`.
 *
 * Each is anchored at the cwd, a name on disk that may contain `[`, `*` or
 * `?`: only the `**\/<name>` tail is pattern. Compiled as one glob, a cwd
 * like `a[b/c]d` would turn into a character class and every one of these
 * denies would match nothing.
 *
 * `modules` is where the working directory's `.git/modules` leads.
 */
export function macGetMandatoryDenyPatterns(
  allowGitConfig = false,
  allowGitmodules = false,
  allowIdeDirectories = false,
  modules = path.join(
    normalizePathForSandbox(process.cwd(), { literal: true }),
    '.git/modules',
  ),
): PathEntry[] {
  const cwd = normalizePathForSandbox(process.cwd(), { literal: true })
  const beneathCwd = (pattern: string): PathEntry =>
    anchoredGlobEntry(cwd, pattern)
  // A pattern goes through no link. The working directory's `.git` can be one,
  // or the `modules` in it: its submodules' repositories are where that leads.
  const beneathEachModules = (pattern: string): PathEntry[] => [
    beneathCwd(`**/.git/modules/${pattern}`),
    ...(modules === path.join(cwd, '.git/modules')
      ? []
      : [anchoredGlobEntry(modules, pattern)]),
  ]
  return [
    ...getDangerousFiles(allowGitmodules).map(name => beneathCwd(`**/${name}`)),
    ...getDangerousDirectories(allowIdeDirectories).map(name =>
      beneathCwd(`**/${name}/**`),
    ),
    beneathCwd('**/.git/hooks/**'),
    // Git keeps a submodule's repository at <gitdir>/modules/<name>, where
    // the name may hold slashes, and that repository's own submodules in its
    // `modules` in turn. Which directory there is a repository is not known
    // without looking, so every `hooks` and `config` below a `modules/<name>`
    // is taken for one's: the patterns also cover a ref, or a submodule, of
    // that name in there. The deny covers the directory itself too, so that
    // an absent or emptied one cannot be made a link to somewhere writable.
    ...beneathEachModules('*/**/hooks'),
    ...(allowGitConfig
      ? []
      : [beneathCwd('**/.git/config'), ...beneathEachModules('*/**/config')]),
  ]
}

export interface SandboxViolationEvent {
  line: string
  command?: string
  encodedCommand?: string
  timestamp: Date
}

export type SandboxViolationCallback = (
  violation: SandboxViolationEvent,
) => void

const sessionSuffix = `_${Math.random().toString(36).slice(2, 11)}_SBX`

/**
 * Generate a unique log tag for sandbox monitoring
 * @param command - The command being executed (will be base64 encoded)
 */
function generateLogTag(command: string): string {
  const encodedCommand = encodeSandboxedCommand(command)
  return `CMD64_${encodedCommand}_END_${sessionSuffix}`
}

/**
 * SBPL path filter for a normalized entry: `regex` for glob patterns,
 * `subpath` (the path and everything beneath it) otherwise.
 */
function pathFilter(entry: PathEntry): string {
  return entry.glob
    ? `(regex ${escapePath(globRegex(entry))})`
    : `(subpath ${escapePath(entry.path)})`
}

/**
 * Compiles `entry`'s pattern with one of the shared string compilers in
 * `sandbox-utils.ts`. An entry anchored at a directory
 * (`anchor`) keeps that directory as a literal — it is a name on disk
 * and may itself contain `[`, `*` or `?` — so only the tail below it goes
 * through the compiler, and the anchor is spliced back in escaped. Every
 * compiler there returns '^…$'.
 *
 * This is the whole difference between the entry-taking wrappers here and
 * the string-taking compilers they call: those see a spelling in which
 * every character is glob syntax, which is right for what a caller wrote
 * as a pattern and wrong for a name on disk.
 */
function anchorRegex(
  entry: GlobPathEntry,
  compile: (glob: string) => string,
): string {
  if (entry.anchor === undefined) return compile(entry.path)
  const pattern = entry.path.slice(entry.anchor.length)
  return `^${escapeRegexLiteral(entry.anchor)}${compile(pattern).slice(1)}`
}

/** The regex for a glob entry: {@link globToRegex}, anchor respected. */
function globRegex(entry: GlobPathEntry): string {
  return anchorRegex(entry, globToRegex)
}

/**
 * The regex for a glob entry used in a DENY rule: {@link denyGlobRegex},
 * anchor respected. That is {@link globToRegex} plus an optional `/…` tail,
 * so the deny covers everything beneath each match the way `subpath` does
 * for literals. Callers strip a trailing `/**` before the pattern gets here
 * (removeTrailingGlobSuffix), so `**\/secrets/**` arrives as `**\/secrets`
 * and, matched exactly, would deny only the directory vnode while
 * `secrets/key` stayed readable. This is what the Linux backend already
 * does (a deny masks the whole subtree). Only ever widens a deny.
 */
function denyGlobEntryRegex(entry: GlobPathEntry): string {
  return anchorRegex(entry, denyGlobRegex)
}

/** {@link pathFilter} for deny rules: globs get {@link denyGlobEntryRegex}. */
function denyPathFilter(entry: PathEntry): string {
  return entry.glob
    ? `(regex ${escapePath(denyGlobEntryRegex(entry))})`
    : `(subpath ${escapePath(entry.path)})`
}

/**
 * A concrete path shaped like the ones `entry` matches (every glob segment
 * replaced by a literal `x`), used to test whether a deny regex covers the
 * region an allow / write root points at. An anchored glob's anchor, and a
 * literal entry's whole path, are names on disk and stay as they are.
 */
function entrySamplePath(entry: PathEntry): string {
  if (!entry.glob) return entry.path
  const anchor = entry.anchor ?? ''
  return (
    anchor + entry.path.slice(anchor.length).replace(/\[[^\]]*\]|[*?]+/g, 'x')
  )
}

/**
 * Narrow `filter` so it no longer matches anything covered by `carveOuts`
 * (each an SBPL path filter). Used to re-emit a deny after the allows it
 * would otherwise clobber, minus exactly the allow entries it overlaps —
 * a deny minus carve-outs never matches anything the un-carved deny did
 * not, so this stays deny-only.
 */
function carveFilter(filter: string, carveOuts: readonly string[]): string {
  // Dedupe: the project dir is routinely both an allowRead entry and a
  // write root.
  const unique = [...new Set(carveOuts)]
  if (unique.length === 0) return filter
  const nots = unique.map(c => `(require-not ${c})`).join(' ')
  return `(require-all ${filter} ${nots})`
}

/**
 * One denyOnly / allowWithinDeny / allowWrite entry after normalization.
 * Whether `path` is a pattern or a name on disk is decided once, by
 * whoever produced the spelling — a caller's pattern or a path the library
 * resolved — and is never re-derived from the characters in `path`: a
 * resolved name may itself contain `[`, `*` or `?`.
 */
export type PathEntry =
  | { glob: false; path: string }
  | {
      glob: true
      path: string
      /**
       * Set when this glob is anchored at a directory that is a name on
       * disk (the cwd, for the mandatory `**\/<name>` patterns, or an
       * existing one that holds glob characters): the prefix of
       * `path` that is a literal path rather than part of the pattern.
       */
      anchor?: string
    }

/** The {@link PathEntry} members that carry a pattern. */
type GlobPathEntry = Extract<PathEntry, { glob: true }>

/** A pattern the library joined onto a literal directory of its own. */
function anchoredGlobEntry(anchor: string, pattern: string): PathEntry {
  return { glob: true, path: path.join(anchor, pattern), anchor }
}

/**
 * A spelling that came from the caller's config: `*`, `?` and `[…]` in
 * what the caller wrote are read as glob syntax here. The decision is
 * made on that raw spelling, because resolving a relative or `~` path can
 * splice in a cwd or home directory whose own name contains those
 * characters — read back, they would turn the caller's `secrets` into a
 * pattern that never matches the directory it was resolved to.
 * {@link alsoReadAs} gives the readings this one leaves out.
 */
function toPathEntry(pathPattern: string): PathEntry {
  return containsGlobChars(pathPattern)
    ? { glob: true, path: normalizePathForSandbox(pathPattern) }
    : {
        glob: false,
        path: normalizePathForSandbox(pathPattern, { literal: true }),
      }
}

/**
 * A path the library itself produced: joined onto the cwd, or resolved to
 * a file it opened. It names one file or directory, so it compiles to a
 * `subpath` filter whatever characters it contains — sniffed as a pattern,
 * a component like `a[b` would become a character class and the filter
 * would no longer match the path it was built from (the rule would be
 * inert). Never use this for a spelling the caller did not mark literal.
 */
function toLiteralPathEntry(literalPath: string): PathEntry {
  return {
    path: normalizePathForSandbox(literalPath, { literal: true }),
    glob: false,
  }
}

/**
 * The readings a caller's spellings have beside {@link toPathEntry}'s; see
 * {@link literalReadings}.
 */
function alsoReadAs(
  spellings: readonly string[] | undefined,
  kind: PathListKind,
): PathEntry[] {
  return (spellings ?? []).flatMap(spelling => literalReadings(spelling, kind))
}

/** One of the caller's lists as entries, in every reading each has. */
function callerEntries(
  kind: PathListKind,
  spellings: readonly string[] | undefined,
  literalPaths: readonly string[] | undefined,
): PathEntry[] {
  return [
    ...(spellings ?? []).map(toPathEntry),
    ...alsoReadAs(spellings, kind),
    ...(literalPaths ?? []).map(toLiteralPathEntry),
  ]
}

/** Does a subtree-extended deny glob regex cover `entry`'s region? */
function denyGlobCovers(denyRegex: RegExp, entry: PathEntry): boolean {
  return denyRegex.test(entrySamplePath(entry))
}

/** Is `entry`'s region strictly inside the literal directory `dir`? */
function isStrictlyUnder(entry: PathEntry, dir: string): boolean {
  return isPathStrictlyUnder(entrySamplePath(entry), dir)
}

/**
 * The read config with every entry normalized once, shared by the read
 * section ({@link generateReadRules}) and the trailing unlink re-denies
 * ({@link generateReadDenyUnlinkRules}) so both reason about the same
 * spellings.
 */
interface ResolvedReadConfig {
  denies: PathEntry[]
  /** Those of `denies` whose only exceptions are `ownAllows`. */
  credentialDenies: ReadonlySet<PathEntry>
  allows: PathEntry[]
  /** Those of `allows` the library adds for files of its own. */
  ownAllows: PathEntry[]
  writeRoots: PathEntry[]
}

/** Where a path leads; see {@link follow}. */
interface Way {
  /** Its end, with no link on the way and the names that are not there yet. */
  to: string
  /**
   * What the way depends on beside the directories above `to`: each link, and
   * each directory a link's target enters and leaves again by `..`.
   */
  turns: string[]
  /** The directory it stops at, where nobody can look for the next name. */
  shut?: string
}

/**
 * Follows `p` as the kernel does. Throws where that cannot be done; what is
 * known by then of the turns is in `turns`.
 */
function follow(p: string, turns: string[]): Way {
  return endOf(
    wayTo(path.resolve(p), at => turns.push(at)),
    turns,
  )
}

/** Where a way ends that {@link wayTo} has walked, with the turns it took. */
function endOf(
  { real, rest, notThere }: ReturnType<typeof wayTo>,
  turns: string[],
): Way {
  let to = real || '/'
  try {
    // In the letter case it has on disk.
    to = realPathOf(to)
  } catch {
    // Some runtimes give no real path for a directory that cannot be read.
  }
  const shut =
    (notThere as NodeJS.ErrnoException | undefined)?.code === 'EACCES'
      ? to
      : undefined
  for (const name of rest) {
    if (name === '..') turns.push(to)
    to = path.join(to, name)
  }
  return { to, turns, shut }
}

/** `entry` with `base` in place of the directory it starts from. */
function startingFrom(base: string, entry: PathEntry): PathEntry {
  return entry.glob
    ? {
        glob: true,
        path: path.join(base, entry.path.slice(entryBaseDir(entry).length)),
        anchor: base,
      }
    : { glob: false, path: base }
}

/**
 * A deny as entries that name what it leads to: the path itself, or of a
 * pattern, the directory it starts from. `turns` gains what the way there
 * depends on, for {@link generateTurnRules} to keep in place.
 *
 * THREAT: Seatbelt judges the path a file is really at, so a filter spelled
 * through a link matches nothing: with the spelling alone, a command writes
 * what `denyWrite: ["/tmp/x"]` names, /tmp being a link to /private/tmp, and
 * plants a hook where the project's `.git` is a link.
 *
 * It is followed wherever it leads, without the boundary that
 * {@link normalizePathForSandbox} sets: that one keeps an allow from being
 * widened by a link, and a deny only takes access away. Two ends are left
 * out, and only the link denied: the root, and what is among the devices,
 * since a rule on a name blanked with a link to /dev/null would be one on
 * /dev/null for every command.
 */
function followDeny(entry: PathEntry, turns: Set<string>): PathEntry[] {
  const base = entryBaseDir(entry)
  const passed: string[] = []
  let way: Way
  try {
    way = follow(base, passed)
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException
    // Nothing is reached through a cycle, or by the `..` of a file, for as
    // long as the turns stay. And what macOS keeps from this process it keeps
    // from the command as well.
    if (code !== 'ELOOP' && code !== 'ENOTDIR' && code !== 'EPERM') {
      throw new Error(
        `Cannot deny access to ${base}: where it leads cannot be told (${(err as Error).message}).`,
        { cause: err },
      )
    }
    logForDebugging(
      `[Sandbox macOS] ${base} cannot be followed (${code}): it is denied as spelled.`,
      { level: 'warn' },
    )
    for (const turn of passed) turns.add(turn)
    return [entry]
  }
  for (const turn of way.turns) turns.add(turn)
  if (way.to === base) return [...shutDirectory(way, base), entry]

  const isLeftOut = way.to === '/' || isAtOrUnder(way.to, '/dev')
  if (way.to === '/') {
    logForDebugging(
      `[Sandbox macOS] ${base} leads to /: only the link is denied.`,
      { level: 'warn' },
    )
  }
  return [
    ...shutDirectory(way, base),
    // Spelled as written it matches nothing with a link before its last name.
    ...(isLeftOut || (!entry.glob && way.turns[0] === base) ? [entry] : []),
    ...(isLeftOut ? [] : [startingFrom(way.to, entry)]),
  ]
}

/**
 * The directory `way` stops at, to be denied whole if it is this user's own.
 *
 * THREAT: a command takes away the mode of a directory, so that the next wrap
 * cannot see the links in it, and gives it back in the next command. It can
 * do that to no other user's.
 */
function shutDirectory({ shut }: Way, denied: string): PathEntry[] {
  if (shut === undefined) return []
  if (fs.lstatSync(shut).uid !== process.getuid?.()) return []
  logForDebugging(
    `[Sandbox macOS] ${shut} cannot be searched, so it is denied whole for ${denied}.`,
    { level: 'warn' },
  )
  return [{ glob: false, path: shut }]
}

/**
 * An allowRead entry under both spellings of its path: as written, and with
 * the links on the way resolved. It is a name, so its last component stays as
 * written. Of a pattern, the directory it starts from is what is resolved.
 * As written alone, it opens nothing that a link on the way leads to: so
 * where `canReplace` says that a command can have put that link there.
 */
function allowInBothSpellings(
  entry: PathEntry,
  canReplace: (link: string) => boolean,
): PathEntry[] {
  const base = entryBaseDir(entry)
  const from = path.resolve(base)
  let to: string
  try {
    const way = wayOfAllowed(entry.glob ? from : path.dirname(from), canReplace)
    if (way.planted !== undefined) {
      warnOfPlantableLink(entry.path, way.planted)
      return [entry]
    }
    const end = endOf(way, [])
    if (end.shut !== undefined) return [entry]
    // `end` comes of a second look. It gives the letter case on disk, and must
    // not lead through a link that was put there since.
    const walked = path.join('/', way.real, ...way.rest)
    to = macOSPathKey(end.to) === macOSPathKey(walked) ? end.to : walked
  } catch {
    return [entry]
  }
  if (!entry.glob) to = path.join(to, path.basename(from))
  return to === base || to === '/' || isAtOrUnder(to, '/dev')
    ? [entry]
    : [entry, startingFrom(to, entry)]
}

/**
 * Keeps in place what the ways to the denied paths depend on (see
 * {@link Way}), and the directories above that. Last in the profile, so that
 * no allow of a write root opens it again.
 *
 * THREAT: a command that may write where a link is can put a folder of its
 * own there, and make the denied path anew. Or it removes the link, or takes
 * away the mode of a directory above it: the next wrap then follows the path
 * elsewhere, or not to its end, and leaves what the link led to open.
 */
function generateTurnRules(
  turns: ReadonlySet<string>,
  logTag: string,
): string[] {
  const literal = (p: string): string => `(literal ${escapePath(p)})`
  const above = new Set([...turns].flatMap(getAncestorDirectories))
  return [
    ...renderRule(
      'deny',
      ['file-write-unlink', 'file-write-create'],
      new Set([...turns].map(literal)),
      logTag,
    ),
    ...renderRule(
      'deny',
      ['file-write-unlink', 'file-write-mode', 'file-write-acl'],
      new Set([...above].map(literal)),
      logTag,
    ),
  ]
}

function resolveReadConfig(
  config: FsReadRestrictionConfig,
  writeRoots: readonly PathEntry[],
  /**
   * Read denies the library resolved itself — the masked credential files,
   * which macOS degrades to a deny. Already literal: each names the file
   * that was found, not a pattern to match.
   */
  libraryDenies: readonly PathEntry[],
  turns: Set<string>,
  writeConfig: FsWriteRestrictionConfig | undefined,
): ResolvedReadConfig {
  const credentialDenies = [
    ...callerEntries('deny', config.credentialDenyOnly, undefined),
    ...libraryDenies,
  ].flatMap(entry => followDeny(entry, turns))
  const canReplace = linkJudge(writeConfig)
  const own = config.ownAllowWithinDeny ?? []
  const ownAllows = own
    .map(toLiteralPathEntry)
    .flatMap(entry => allowInBothSpellings(entry, canReplace))
  return {
    denies: [
      ...callerEntries(
        'deny',
        config.denyOnly.filter(p => !config.credentialDenyOnly?.includes(p)),
        config.literalDenyOnly,
      ).flatMap(entry => followDeny(entry, turns)),
      ...credentialDenies,
    ],
    credentialDenies: new Set(credentialDenies),
    ownAllows,
    // Non-glob spellings arrive slash-free from normalizePathForSandbox —
    // the nested-deny re-emit matches by `path + '/'` prefix, which a
    // preserved trailing slash would defeat ('<dir>//').
    allows: [
      ...callerEntries(
        'allow',
        config.allowWithinDeny?.filter(p => !own.includes(p)),
        config.literalAllowWithinDeny,
      ).flatMap(entry => allowInBothSpellings(entry, canReplace)),
      ...ownAllows,
    ],
    writeRoots: [...writeRoots],
  }
}

/**
 * The denies that must land AFTER the allowWithinDeny allows, because
 * Seatbelt is last-match-wins and the allow block would otherwise re-open
 * them. Each comes back as the SBPL filter to emit:
 *
 * - A literal deny nested inside a literal allow (`~/proj/secrets` under
 *   `~/proj`), re-emitted as-is.
 * - Every glob deny, minus (`require-not`) each allow entry the glob's own
 *   regex covers. A leaf-shaped glob (`**\/.env`, `/**\/*.key`) covers no
 *   directory allow, so it comes back whole and beats the directory allows
 *   it lands inside — the fix for globs being silently re-allowed. A
 *   region-shaped glob (`~/**\/*` with allowRead carve-outs) covers its
 *   carve-outs, so they are subtracted and its behavior is unchanged. A
 *   glob that covers a specific FILE allow (a user carve-out, or the
 *   TLS-termination trust bundle sandbox-manager adds to allowWithinDeny,
 *   which a `/**\/*.crt` deny would otherwise sever) keeps that one file
 *   readable without any allow being emitted after the denies.
 * - Every credential deny, literal or glob, minus the library's own files
 *   that it covers.
 *
 * Every filter here is a deny or a narrower deny: nothing this function
 * produces can make a path readable that is not readable today. Keep it
 * that way — the moment an `(allow file-read* …)` is appended after this
 * block, every deny above it has to be re-audited against it.
 *
 * The coverage test (denyGlobCovers) fails closed by construction: every
 * carve-out is an entry the allow block above already allows, so an
 * unnecessary carve-out only reproduces today's behavior for that entry,
 * and a missed one (e.g. a glob allow whose sample path the deny regex
 * happens not to match) leaves the deny wider — never opens anything.
 */
function lateReadDenyFilters(resolved: ResolvedReadConfig): {
  filters: string[]
  /** Some emitted glob deny matches "/" itself (a `/*`-shaped pattern). */
  coversRoot: boolean
} {
  const filters: string[] = []
  let coversRoot = false
  const literalAllowDirs = resolved.allows.filter(a => !a.glob).map(a => a.path)
  for (const deny of resolved.denies) {
    const isCredential = resolved.credentialDenies.has(deny)
    if (!deny.glob) {
      if (isCredential) {
        const carveOuts = resolved.ownAllows
          .filter(a => isAtOrUnder(a.path, deny.path))
          .map(a => pathFilter(a))
        filters.push(carveFilter(denyPathFilter(deny), carveOuts))
      } else if (literalAllowDirs.some(a => isStrictlyUnder(deny, a))) {
        filters.push(denyPathFilter(deny))
      }
      continue
    }
    const denyRegex = new RegExp(denyGlobEntryRegex(deny))
    if (denyRegex.test('/')) coversRoot = true
    const carveOuts = (isCredential ? resolved.ownAllows : resolved.allows)
      .filter(a => denyGlobCovers(denyRegex, a))
      .map(a => pathFilter(a))
    filters.push(carveFilter(denyPathFilter(deny), carveOuts))
  }
  return { filters, coversRoot }
}

/**
 * Directory that bounds where a glob can match: its static prefix, or "/"
 * for a root-anchored pattern like `/**\/*.key`.
 */
function globBaseDir(normalizedGlob: string): string {
  const staticPrefix = normalizedGlob.split(/[*?[\]]/)[0]
  if (!staticPrefix || staticPrefix === '/') return '/'
  return staticPrefix.endsWith('/')
    ? staticPrefix.slice(0, -1)
    : path.dirname(staticPrefix)
}

/**
 * Directory that bounds where `entry` can match: the anchor the library
 * set, the static prefix of a pattern, or the path itself when it names
 * one file or directory.
 */
function entryBaseDir(entry: PathEntry): string {
  if (!entry.glob) return entry.path
  return entry.anchor ?? globBaseDir(entry.path)
}

/**
 * Trailing `(deny file-write-unlink …)` for read-denied paths that the
 * write section may have re-opened. Emitted at the very end of the profile.
 *
 * generateReadRules() blocks moving a read-denied path (and its ancestors)
 * out from under its deny, but then re-allows file-write-unlink /
 * file-write-create for every allowWrite root so `rm` works inside the
 * project (#171). Any read-denied path INSIDE a write root is therefore
 * movable again: `mv .env x; cat x`, or `mv secrets s2; cat s2/key`,
 * defeats both glob and literal denies. This re-denies unlink (rename
 * source / rm) — not create, so new files can still be made; a new `.env`
 * is still read-denied by name — for:
 *
 * - every glob deny whose region intersects a write root, minus the allow
 *   entries and write roots the glob itself covers (a region glob like
 *   `~/**\/*` must not re-block `rm` inside carve-outs it was already
 *   subtracting; a leaf glob like `**\/.env` covers none of them);
 * - every literal deny strictly below a write root, minus any allow entry
 *   or write root nested strictly inside it;
 * - the literal ancestor directories of each of those (for a glob, its
 *   static-prefix directory and that directory's ancestors) that sit
 *   strictly below a write root — the directory vnodes only, so `rm` of
 *   unrelated siblings still works but the enclosing directory cannot be
 *   renamed out from under the deny. Ancestors at or above a write root
 *   are left alone: the deny above already covers them, and re-denying the
 *   root itself would block unrelated `rm`s.
 *
 * A literal deny not below any write root needs nothing: the read
 * section's move-blocking deny still holds for it. Deny-only, like the
 * rest of this file's read handling.
 *
 * A credential deny is emitted wherever it lies and with nothing subtracted,
 * and a write root among its ancestors is kept in place with them.
 */
function generateReadDenyUnlinkRules(
  resolved: ResolvedReadConfig,
  logTag: string,
): string[] {
  const { denies, credentialDenies, writeRoots } = resolved
  if (writeRoots.length === 0) return []

  const writeRootRegexes = writeRoots
    .filter((w): w is GlobPathEntry => w.glob)
    .map(w => new RegExp(globRegex(w)))
  const literalWriteRoots = writeRoots.filter(w => !w.glob).map(w => w.path)
  const strictlyBelowWriteRoot = (p: string): boolean =>
    literalWriteRoots.some(w => isStrictlyUnder({ path: p, glob: false }, w)) ||
    writeRootRegexes.some(re => re.test(p))

  const filters = new Set<string>()
  const protectDirs = (dirs: string[], withWriteRoots: boolean): void => {
    for (const dir of dirs) {
      if (
        strictlyBelowWriteRoot(dir) ||
        (withWriteRoots && literalWriteRoots.includes(dir))
      ) {
        filters.add(`(literal ${escapePath(dir)})`)
      }
    }
  }

  for (const deny of denies) {
    const isCredential = credentialDenies.has(deny)
    const exceptions = isCredential ? [] : [...resolved.allows, ...writeRoots]
    if (deny.glob) {
      const baseDir = entryBaseDir(deny)
      const intersectsWriteRoot =
        writeRootRegexes.length > 0 ||
        literalWriteRoots.some(
          w =>
            baseDir === w ||
            isStrictlyUnder({ path: baseDir, glob: false }, w) ||
            isStrictlyUnder({ path: w, glob: false }, baseDir),
        )
      if (!intersectsWriteRoot) continue
      const denyRegex = new RegExp(denyGlobEntryRegex(deny))
      const carveOuts = exceptions
        .filter(e => denyGlobCovers(denyRegex, e))
        .map(e => pathFilter(e))
      filters.add(carveFilter(denyPathFilter(deny), carveOuts))
      if (baseDir !== '/') {
        protectDirs([baseDir, ...getAncestorDirectories(baseDir)], isCredential)
      }
    } else {
      if (!isCredential && !strictlyBelowWriteRoot(deny.path)) continue
      const carveOuts = exceptions
        .filter(e => isStrictlyUnder(e, deny.path))
        .map(e => pathFilter(e))
      filters.add(carveFilter(denyPathFilter(deny), carveOuts))
      protectDirs(getAncestorDirectories(deny.path), isCredential)
    }
  }

  // TODO(#25): the directory levels a glob runs through below its static
  // prefix are not re-denied, so renaming one inside a write root moves the
  // denied path out of the pattern (`**/.aws/credentials`: `mv x/.aws x/a`).
  return renderRule('deny', ['file-write-unlink'], filters, logTag)
}

/**
 * Render one SBPL rule applying `action` for each of `operations` to any
 * path matching one of `filters`, reporting `logTag` on a match. Emits
 * nothing for an empty filter set: a rule with no filter would match every
 * path.
 */
function renderRule(
  action: 'allow' | 'deny',
  operations: readonly string[],
  filters: ReadonlySet<string>,
  logTag: string,
): string[] {
  if (filters.size === 0) return []
  return [
    `(${action} ${operations.join(' ')}`,
    ...[...filters].map(f => `  ${f}`),
    `  (with message "${logTag}"))`,
  ]
}

/**
 * Get all ancestor directories for a path, up to (but not including) root
 * Example: /private/tmp/test/file.txt -> ["/private/tmp/test", "/private/tmp", "/private"]
 */
function getAncestorDirectories(pathStr: string): string[] {
  const ancestors: string[] = []
  let currentPath = path.dirname(pathStr)

  // Walk up the directory tree until we reach root
  while (currentPath !== '/' && currentPath !== '.') {
    ancestors.push(currentPath)
    const parentPath = path.dirname(currentPath)
    // Break if we've reached the top (path.dirname returns the same path for root)
    if (parentPath === currentPath) {
      break
    }
    currentPath = parentPath
  }

  return ancestors
}

/**
 * sandbox-exec rejects a string literal longer than 1025 bytes ("Error
 * reading string"); the regexes built below stay well under that, since
 * one oversized string invalidates the whole profile.
 */
const SBPL_STRING_MAX_BYTES = 900

/**
 * Below this many names, one regex is not shorter than the literal filters
 * it would replace.
 */
const MIN_DENY_GROUP_SIZE = 4

/**
 * Literal deny paths of the shape `<dir>/<name>/<leaf>` that share `dir` and
 * the same set of leaves, e.g. git's per-worktree registry
 * `<gitdir>/worktrees/<name>/{commondir,config.worktree}` for every
 * registered worktree.
 */
interface LiteralDenyGroup {
  dir: string
  names: string[]
  leaves: string[]
}

/**
 * Fold literal deny paths into {@link LiteralDenyGroup}s. Each group renders
 * as one anchored regex per chunk of names instead of one `subpath` filter
 * per path, so a directory with many same-shaped children costs bytes and
 * profile compile time proportional to the names, not to the repeated
 * absolute prefix (sandbox-exec compiles a few thousand path filters in
 * seconds; a few dozen regexes in milliseconds). Globs, paths that do not
 * fit a group of at least {@link MIN_DENY_GROUP_SIZE} names, and names too
 * long for one regex are returned in `rest` unchanged.
 */
function groupLiteralDenyPaths(entries: readonly PathEntry[]): {
  groups: LiteralDenyGroup[]
  rest: PathEntry[]
} {
  const byDir = new Map<string, Map<string, Set<string>>>()
  for (const entry of entries) {
    if (entry.glob) continue
    const entryPath = entry.path
    const parent = path.dirname(entryPath)
    const dir = path.dirname(parent)
    if (dir === parent || parent === entryPath || dir === '/') continue
    let names = byDir.get(dir)
    if (!names) {
      names = new Map()
      byDir.set(dir, names)
    }
    const name = path.basename(parent)
    let leaves = names.get(name)
    if (!leaves) {
      leaves = new Set()
      names.set(name, leaves)
    }
    leaves.add(path.basename(entryPath))
  }
  const grouped = new Set<string>()
  const groups: LiteralDenyGroup[] = []
  for (const [dir, names] of byDir) {
    const bySignature = new Map<string, LiteralDenyGroup>()
    for (const [name, leafSet] of names) {
      const leaves = [...leafSet].sort()
      const signature = leaves.join('\0')
      let group = bySignature.get(signature)
      if (!group) {
        group = { dir, names: [], leaves }
        bySignature.set(signature, group)
      }
      group.names.push(name)
    }
    for (const group of bySignature.values()) {
      const fixedLength =
        regexLength(groupRegexPrefix(group)) + regexLength(groupDenyTail(group))
      group.names = group.names.filter(
        name =>
          fixedLength + regexLength(escapeRegexLiteral(name)) <=
          SBPL_STRING_MAX_BYTES,
      )
      if (group.names.length < MIN_DENY_GROUP_SIZE) continue
      groups.push(group)
      for (const name of group.names) {
        for (const leaf of group.leaves) {
          grouped.add(path.join(dir, name, leaf))
        }
      }
    }
  }
  return {
    groups,
    rest: entries.filter(e => !grouped.has(e.path)),
  }
}

/** Bytes a regex fragment occupies inside an SBPL string literal. */
function regexLength(fragment: string): number {
  return Buffer.byteLength(escapePath(fragment)) - 2
}

function groupRegexPrefix(group: LiteralDenyGroup): string {
  return `^${escapeRegexLiteral(group.dir)}/(`
}

function groupDenyTail(group: LiteralDenyGroup): string {
  return `)/(${group.leaves.map(escapeRegexLiteral).join('|')})(/.*)?$`
}

/**
 * `names` as regex alternations (`a|b|c`), split so that none, with
 * `fixedLength` bytes of regex around it, exceeds
 * {@link SBPL_STRING_MAX_BYTES}.
 */
function nameAlternations(
  names: readonly string[],
  fixedLength: number,
): string[] {
  const chunks: string[][] = []
  let chunk: string[] = []
  let chunkLength = 0
  for (const name of names.map(escapeRegexLiteral)) {
    const nameLength = regexLength(name) + (chunk.length === 0 ? 0 : 1)
    if (
      chunk.length > 0 &&
      fixedLength + chunkLength + nameLength > SBPL_STRING_MAX_BYTES
    ) {
      chunks.push(chunk)
      chunk = []
      chunkLength = 0
    }
    chunk.push(name)
    chunkLength += chunk.length === 1 ? regexLength(name) : nameLength
  }
  chunks.push(chunk)
  return chunks.map(chunkNames => chunkNames.join('|'))
}

/**
 * Regex filters for a {@link LiteralDenyGroup}, chunked so no regex exceeds
 * {@link SBPL_STRING_MAX_BYTES}. `deny` matches each `<dir>/<name>/<leaf>`
 * and everything beneath it (the `subpath` semantics of a literal deny);
 * `pins` match each `<dir>/<name>` directory itself, the move-blocking
 * literal a per-path deny would have added for its parent, and for a leaf
 * of more than one component (`.git/hooks`) each directory on the way to it
 * (`<dir>/<name>/.git`).
 */
function literalDenyGroupFilters(group: LiteralDenyGroup): {
  deny: string[]
  pins: string[]
} {
  const prefix = groupRegexPrefix(group)
  const denyTail = groupDenyTail(group)
  const pinTail = ')$'
  const alternations = nameAlternations(
    group.names,
    regexLength(prefix) + regexLength(denyTail),
  )
  // Shorter than the deny tail, each being the start of a leaf.
  const pinTails = new Set([pinTail])
  for (const leaf of group.leaves) {
    const parts = leaf.split('/')
    for (let length = 1; length < parts.length; length++) {
      const onTheWay = escapeRegexLiteral(parts.slice(0, length).join('/'))
      pinTails.add(`)/${onTheWay}$`)
    }
  }
  return {
    deny: alternations.map(
      names => `(regex ${escapePath(prefix + names + denyTail)})`,
    ),
    pins: alternations.flatMap(names =>
      [...pinTails].map(tail => `(regex ${escapePath(prefix + names + tail)})`),
    ),
  }
}

/** A filter that holds for the directories among what `regex` matches. */
function directoryFilter(regex: string): string {
  return `(require-all (regex ${escapePath(regex)}) (vnode-type DIRECTORY))`
}

/**
 * How many directories the scan for {@link foundMandatoryDenies} reads, and
 * how much what it found may add to a profile. Each bounds what every
 * command pays. A read is tens of microseconds. sandbox-exec's start grows
 * faster than the number of filters it compiles, and with the length of the
 * regexes among them. Measured on macOS 27, arm64, over a start of 16 ms:
 *
 * - repositories each alone in its parent, seven filters apiece: 50 add
 *   45 ms, 100 add 170 ms, 200 add 640 ms, 800 add 10 s;
 * - repositories side by side in one directory, folded into regexes: 1000
 *   (140 KB) add 110 ms, 3000 (440 KB) add 590 ms, and 10 000 no longer fit
 *   in ARG_MAX.
 *
 * The limits allow about 80 of the first kind or 1000 of the second, near
 * 100 ms. Past any of the three, the patterns stand in.
 */
const FOUND_SCAN_MAX_DIRECTORIES = 3_000
/**
 * How long the scan may take: the wrap is synchronous, so the caller waits.
 * 3000 directories take about 90 ms on a local disk; a slow file system
 * comes to this first.
 */
const FOUND_SCAN_MAX_MS = 500
const FOUND_MAX_FILTERS = 600
const FOUND_MAX_FILTER_BYTES = 128 * 1024

/** The denies for what a scan found below the working directory. */
interface FoundMandatoryDenies {
  /** One literal each, and one for each directory that could not be listed. */
  entries: PathEntry[]
  /**
   * The same name in many directories of one parent, the repositories of a
   * workspace or the packages of a monorepo, in one regex per chunk of
   * directory names: sandbox-exec's start follows the number of filters far
   * more than their length.
   */
  groups: LiteralDenyGroup[]
}

/**
 * The mandatory write denies below the working directory: a literal for each
 * protected path that exists there now, as Linux has a mount for each
 * ({@link scanMandatoryDenyPathsSync}). A literal holds whether or not its
 * path exists, so a repository's hooks are denied before it has any, and
 * {@link moveBlockingFilters} keeps each directory above it in place: `r`,
 * of `r/.git/hooks`, cannot be moved to another write path, given a hook
 * there, and moved back.
 *
 * What does not exist yet is not denied, so a command can make a repository
 * (`git init`, `git clone`), and write a hook in it in the same command. The
 * next wrap finds it.
 *
 * Returns `undefined` when the working directory has more in it than the
 * scan reads, or more protected paths than a profile carries. THREAT: a
 * sandboxed command decides both for the next wrap, so neither may leave a
 * path unprotected; the caller uses {@link macGetMandatoryDenyPatterns}
 * and {@link everyHolderLevelFilters} then.
 */
function foundMandatoryDenies(
  depth: number,
  allowGitConfig: boolean,
  allowGitmodules: boolean,
  allowIdeDirectories: boolean,
  modulesOf: (gitDir: string) => string,
): FoundMandatoryDenies | undefined {
  const scan = scanMandatoryDenyPathsSync(
    {
      cwd: normalizePathForSandbox(process.cwd(), { literal: true }),
      depth,
      allowGitConfig,
      allowGitmodules,
      allowIdeDirectories,
      modulesOf,
    },
    {
      maxDirectories: FOUND_SCAN_MAX_DIRECTORIES,
      maxMs: FOUND_SCAN_MAX_MS,
      mustNotList: promptsWhenListed(),
    },
  )
  let reason: string
  if (!scan.complete) {
    reason = `The first ${depth} levels of the working directory hold more than ${FOUND_SCAN_MAX_DIRECTORIES} directories, took more than ${FOUND_SCAN_MAX_MS} ms to read, or reach a folder that macOS asks the user about`
  } else if (!canName(scan)) {
    reason =
      'A protected path below the working directory has a name that a profile cannot spell (too long, or with a control character)'
  } else {
    const denies = groupFoundPaths(scan)
    const size = foundFilterSize(denies)
    if (
      size.filters <= FOUND_MAX_FILTERS &&
      size.bytes <= FOUND_MAX_FILTER_BYTES
    ) {
      return denies
    }
    reason = `The protected paths below the working directory take ${size.filters} profile filters of ${size.bytes} bytes, more than ${FOUND_MAX_FILTERS} or ${FOUND_MAX_FILTER_BYTES}`
  }
  logForDebugging(
    `[Sandbox macOS] ${reason}: protecting by pattern instead, under which no repository can be made below the working directory and no directory at those levels renamed or removed. A lower mandatoryDenySearchDepth reads fewer levels and leaves the deeper paths unprotected.`,
    { level: 'warn' },
  )
  return undefined
}

/**
 * The folders whose listing makes macOS ask the user whether this process
 * may see them (Desktop, Documents and Downloads, and what is on a removable
 * or network volume), or lists what the user keeps for other applications
 * (Library). The command being wrapped may never go near them, so the scan
 * does not either: it ends where it would have to, and the patterns stand
 * in. Only a working directory at or above the home directory comes to one.
 */
function promptsWhenListed(): (dir: string) => boolean {
  const home = normalizePathForSandbox(homedir(), { literal: true })
  const folders = new Set([
    ...['Desktop', 'Documents', 'Downloads', 'Library'].map(name =>
      path.join(home, name),
    ),
    '/Volumes',
    '/Network',
  ])
  return dir => folders.has(dir)
}

/**
 * Whether a profile can spell every path of `scan`. A string of a profile
 * has a length limit, past which sandbox-exec starts nothing; and
 * {@link escapePath} writes a control character as an escape that Seatbelt
 * does not read back, so the filter would match nothing. U+FFFD is in a name
 * that was not text, and spells another file or none. THREAT: a sandboxed
 * command chooses the names below the working directory.
 */
function canName(scan: MandatoryDenyScan): boolean {
  const nameable = (literalPath: string): boolean =>
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f�]/.test(literalPath) &&
    Buffer.byteLength(escapePath(literalPath)) <= SBPL_STRING_MAX_BYTES
  return (
    scan.unlisted.every(nameable) &&
    scan.found.every(({ holder, name }) => nameable(path.join(holder, name)))
  )
}

/** A scan's result as entries and {@link LiteralDenyGroup}s. */
function groupFoundPaths(scan: MandatoryDenyScan): FoundMandatoryDenies {
  // The names are on disk, with no link on the way (see modulesOf): they are
  // taken as they are, and what a protected name links to is not followed.
  const entry = (literalPath: string): PathEntry => ({
    glob: false,
    path: literalPath,
  })
  const entries = scan.unlisted.map(entry)
  const groups: LiteralDenyGroup[] = []
  const byParent = new Map<string, Map<string, string[]>>()
  for (const { holder, name } of scan.found) {
    const parent = path.dirname(holder)
    // A group's regex is spelled `<dir>/<name>/<leaf>`.
    if (parent === '/' || parent === holder) {
      entries.push(entry(path.join(holder, name)))
      continue
    }
    let byName = byParent.get(parent)
    if (!byName) {
      byName = new Map()
      byParent.set(parent, byName)
    }
    const holders = byName.get(name)
    if (holders) holders.push(path.basename(holder))
    else byName.set(name, [path.basename(holder)])
  }
  for (const [dir, byName] of byParent) {
    // The names held by the same directories, a repository's hooks and its
    // config, share a regex.
    const byHolders = new Map<string, { holders: string[]; leaves: string[] }>()
    for (const [leaf, holders] of byName) {
      const key = holders.join('/')
      const same = byHolders.get(key)
      if (same) same.leaves.push(leaf)
      else byHolders.set(key, { holders, leaves: [leaf] })
    }
    for (const { holders, leaves } of byHolders.values()) {
      const group: LiteralDenyGroup = { dir, names: [], leaves }
      const fixedLength =
        regexLength(groupRegexPrefix(group)) + regexLength(groupDenyTail(group))
      const names = holders.filter(
        name =>
          fixedLength + regexLength(escapeRegexLiteral(name)) <=
          SBPL_STRING_MAX_BYTES,
      )
      if (names.length >= MIN_DENY_GROUP_SIZE) {
        group.names = names
        groups.push(group)
      }
      for (const name of holders) {
        if (group.names.includes(name)) continue
        for (const leaf of leaves) {
          entries.push(entry(path.join(dir, name, leaf)))
        }
      }
    }
  }
  return { entries, groups }
}

/** What `denies` adds to a profile's two write-deny rules. */
function foundFilterSize(denies: FoundMandatoryDenies): {
  filters: number
  bytes: number
} {
  const move = moveBlockingFilters(denies.entries)
  const deny = denies.entries.map(denyPathFilter)
  for (const group of denies.groups) {
    const filters = literalDenyGroupFilters(group)
    deny.push(...filters.deny)
    for (const filter of [...filters.deny, ...filters.pins]) move.add(filter)
    for (const dir of [group.dir, ...getAncestorDirectories(group.dir)]) {
      move.add(`(literal ${escapePath(dir)})`)
    }
  }
  const all = [...deny, ...move]
  return {
    filters: all.length,
    bytes: all.reduce((sum, filter) => sum + Buffer.byteLength(filter), 0),
  }
}

/**
 * The move blocks that go with {@link macGetMandatoryDenyPatterns}. A
 * pattern reaches the directories that hold a protected path through a `**`,
 * which matches every directory, so it cannot keep the ones that matter in
 * place ({@link globLevelFilters}); and which those are is what the scan did
 * not get to say. So every directory at the levels the scan reads is kept in
 * place, and every directory below a `.git/modules`, the working directory's
 * own being where `cwdModules` says: none can be moved to
 * another write path, given a hook there, and moved back. They block unlink
 * only, which refuses the rename, the removal and the swap (`renamex_np`
 * with `RENAME_SWAP` asks for unlink on both names) of a directory that is
 * there; a directory can still be made.
 */
function everyHolderLevelFilters(
  maxDepth: number,
  cwdModules: string,
): string[] {
  const cwd = normalizePathForSandbox(process.cwd(), { literal: true })
  const prefix = `^${escapeRegexLiteral(cwd === '/' ? '' : cwd)}`
  const modules = escapeRegexLiteral('.git/modules')
  const filters = [
    directoryFilter(`${prefix}/(.*/)?${modules}/.*$`),
    ...(cwdModules === path.join(cwd, '.git/modules')
      ? []
      : [directoryFilter(`^${escapeRegexLiteral(cwdModules)}/.*$`)]),
  ]
  // No `{1,n}`: Seatbelt compiles one and then does not repeat by it (under
  // `(/[^/]+){1,2}$` a directory one level down was renamed). So one
  // optional group inside the other, per level.
  let levels = ''
  for (let level = 1; level < maxDepth; level++) {
    levels = levels === '' ? '/[^/]+' : `/[^/]+(${levels})?`
  }
  if (levels !== '') {
    // Not what the scan would not have read either: a `node_modules`, and
    // what is in a `.git`, where git makes and removes directories of its
    // own (`rebase-merge`). The `.git` itself, its `hooks` and its `modules`
    // are kept in place by the patterns and the filter above.
    const unread = `${prefix}/(.*/)?(${escapeRegexLiteral('.git')}|node_modules)(/.*)?$`
    filters.push(
      `(require-all (regex ${escapePath(`${prefix}${levels}$`)}) (vnode-type DIRECTORY) (require-not (regex ${escapePath(unread)})))`,
    )
  }
  return filters
}

/**
 * Generate deny rules for file movement (file-write-unlink) and creation
 * (file-write-create) to protect paths. This prevents bypassing read or write
 * restrictions by moving files/directories, and prevents replacing a
 * not-yet-existing protected path (or one of its ancestors) with an
 * attacker-controlled symlink.
 *
 * Emitted as a single rule whose filters are the union over all patterns:
 * protected paths commonly share most of their ancestors, and each distinct
 * filter both costs argv bytes and adds to sandbox-exec's compile time.
 *
 * @param entries - Normalized entries to protect (literals and globs)
 * @param logTag - Log tag for sandbox violations
 * @returns Array of sandbox profile rule lines
 */
function generateMoveBlockingRules(
  entries: readonly PathEntry[],
  logTag: string,
): string[] {
  return renderRule(
    'deny',
    ['file-write-unlink', 'file-write-create'],
    moveBlockingFilters(entries),
    logTag,
  )
}

/** The filters {@link generateMoveBlockingRules} emits, for normalized entries. */
function moveBlockingFilters(entries: readonly PathEntry[]): Set<string> {
  const filters = new Set<string>()

  for (const entry of entries) {
    // Block moving/renaming the denied path itself (or files matching the
    // pattern, and anything beneath them)
    filters.add(denyPathFilter(entry))

    const baseDir = entryBaseDir(entry)
    if (entry.glob) {
      // For glob patterns, block moves of the directory the pattern is
      // bounded by, then of its ancestors
      if (baseDir === '/') continue
      filters.add(`(literal ${escapePath(baseDir)})`)
    }

    // Block moves of ancestor directories
    for (const ancestorDir of getAncestorDirectories(baseDir)) {
      filters.add(`(literal ${escapePath(ancestorDir)})`)
    }
  }

  return filters
}

/** Tokens that narrow which names a path segment matches. */
const NAME_TOKENS: ReadonlySet<GlobTokenKind> = new Set([
  GlobTokenKind.Text,
  GlobTokenKind.AnyChar,
  GlobTokenKind.Set,
])

/**
 * Move blocks for the directories a deny glob runs through below the
 * directory that bounds it ({@link entryBaseDir}): at each `/` of the
 * pattern past that directory, the directories the pattern before the `/`
 * matches. For `<cwd>/**\/.git/hooks/**` those are every `.git` and every
 * `.git/hooks` below the cwd. The deny regex matches neither directory
 * itself, so without these `mv r/.git r/.git-old` moves a repository's hooks
 * out of the pattern, where they can be written, and back.
 *
 * Unlink keeps such a directory in place; create keeps another from being
 * renamed into its place, and so refuses making one there at all. Both
 * apply to directories only: a `.git` that is a file (a worktree's, a
 * submodule's) holds nothing, and git rewrites and removes it.
 *
 * The levels a `**` spans, up to the next name it constrains, are left
 * movable. Their pattern matches every directory beneath the part before
 * the `**` (for the mandatory denies, every directory in the cwd), so
 * blocking them would refuse every rename there, and a rename that stays
 * in that region keeps the path inside the pattern. Moving one of those
 * directories out of the region and back is not stopped by these; for the
 * mandatory patterns {@link everyHolderLevelFilters} stops it, and for a
 * caller's own `denyWrite` pattern nothing does.
 */
function globLevelFilters(entry: GlobPathEntry): string[] {
  const baseDir = entryBaseDir(entry)
  // The bounding directory is a name on disk, as an anchor is, or the
  // static prefix of the pattern, which holds no glob syntax.
  const literal = baseDir === '/' ? '' : baseDir
  const prefix = `^${escapeRegexLiteral(literal)}`
  const filters: string[] = []
  let level = ''
  let spannedByGlobstar = false
  for (const token of parseGlob(entry.path.slice(literal.length))) {
    // An empty level is the bounding directory, which moveBlockingFilters
    // already pins by name.
    if (
      token.kind === GlobTokenKind.Separator &&
      level !== '' &&
      !spannedByGlobstar
    ) {
      const regex = escapePath(`${prefix}${level}$`)
      filters.push(`(require-all (regex ${regex}) (vnode-type DIRECTORY))`)
    }
    level += globTokenToRegex(token)
    if (
      token.kind === GlobTokenKind.Globstar ||
      token.kind === GlobTokenKind.GlobstarSlash
    ) {
      spannedByGlobstar = true
    } else if (NAME_TOKENS.has(token.kind)) {
      spannedByGlobstar = false
    }
  }
  return filters
}

/**
 * Generate filesystem read rules for sandbox profile
 *
 * Supports two layers:
 * 1. denyOnly: deny reads from these paths (broad regions like /Users)
 * 2. allowWithinDeny: re-allow reads within denied regions (like CWD)
 *    allowWithinDeny takes precedence over denyOnly.
 *
 * In Seatbelt profiles, later rules take precedence, so we emit:
 *   (allow file-read*)        ← default: allow everything
 *   (deny file-read* ...)     ← deny everything in denyOnly
 *   (allow file-read* ...)    ← re-allow allowWithinDeny
 *   (deny file-read* ...)     ← re-emit the denies the allows would clobber:
 *                               literal denies nested in an allow, and every
 *                               glob deny minus the allows it covers
 *                               (see lateReadDenyFilters)
 *   (allow file-read* (literal "/"))  ← only if a deny covers "/" itself
 *
 * REVIEW INVARIANT: after the allowWithinDeny block, this function only
 * ever adds denies (or narrows one with require-not). The one exception is
 * the pre-existing literal-"/" re-allow, which matches exactly one vnode.
 * Do not append another `(allow file-read* …)` layer here — every deny
 * above it would then need re-auditing for re-open bypasses.
 */
function generateReadRules(
  resolved: ResolvedReadConfig | undefined,
  logTag: string,
): string[] {
  if (!resolved) {
    return [`(allow file-read*)`]
  }

  const rules: string[] = []

  // Start by allowing everything
  rules.push(`(allow file-read*)`)

  // Then deny specific paths
  const deniesRoot = resolved.denies.some(d => d.path === '/')
  const denyFilters = new Set(resolved.denies.map(denyPathFilter))
  rules.push(...renderRule('deny', ['file-read*'], denyFilters, logTag))

  // Re-allow specific paths within denied regions (allowWithinDeny takes precedence)
  const allowFilters = new Set(resolved.allows.map(a => pathFilter(a)))
  rules.push(...renderRule('allow', ['file-read*'], allowFilters, logTag))

  // Denies the allow block would otherwise win over (last-match-wins) land
  // here, after it. Must stay ahead of the file-read-metadata allow below.
  const late = lateReadDenyFilters(resolved)
  rules.push(
    ...renderRule('deny', ['file-read*'], new Set(late.filters), logTag),
  )

  // (subpath "/") — or a re-emitted `/*`-shaped glob — denies the root inode
  // itself; no allowWithinDeny entry covers "/", so dyld aborts before exec
  // (#190). Re-allow the literal root, after the re-emitted denies so a
  // glob landing later can't take it away again. This exposes `ls /` dirent
  // names but no subtree contents.
  if (deniesRoot || late.coversRoot) {
    rules.push(`(allow file-read* (literal "/"))`)
  }

  // Allow stat/lstat on all directories so that realpath() can traverse
  // path components within denied regions. Without this, C realpath() fails
  // when resolving symlinks because it needs to lstat every intermediate
  // directory (e.g. /Users, /Users/chris) even if only a subdirectory like
  // ~/.local is in allowWithinDeny. This only allows metadata reads on
  // directories — not listing contents (readdir) or reading files.
  if (resolved.denies.length > 0) {
    rules.push(`(allow file-read-metadata`, `  (vnode-type DIRECTORY))`)
  }

  // Block file movement to prevent bypass via mv/rename
  rules.push(...generateMoveBlockingRules(resolved.denies, logTag))

  // Re-allow file-write-unlink / file-write-create for paths that are explicitly
  // write-allowed. The move-blocking rules above emit broad
  // (deny file-write-unlink (subpath "/Users")) to prevent bypassing read
  // restrictions by moving files out of denied regions.
  // However, in macOS Seatbelt, a specific (deny file-write-unlink) is not overridden
  // by a later (allow file-write*) wildcard — the specific operation deny wins.
  // This means file deletions are blocked even in write-allowed directories like
  // the project directory. We fix this by explicitly re-allowing file-write-unlink
  // and file-write-create for write-allowed paths after the move-blocking deny rules.
  //
  // Note: denyWithinAllow paths are not excluded here because the write section's
  // generateMoveBlockingRules() runs later in the profile and re-denies
  // file-write-unlink for those paths (Seatbelt uses last-match-wins). This
  // depends on read rules being emitted before write rules in generateSandboxProfile().
  //
  // This re-allow also re-opens rename/rm of read-denied paths that sit
  // INSIDE a write root; generateReadDenyUnlinkRules(), emitted at the end
  // of the profile, takes those back.
  const writeAllowFilters = new Set(resolved.writeRoots.map(pathFilter))
  rules.push(
    ...renderRule(
      'allow',
      ['file-write-unlink', 'file-write-create'],
      writeAllowFilters,
      logTag,
    ),
  )

  return rules
}

/**
 * What a write config allows, as entries. Decided once per profile and
 * handed to the read and the write section, so the two see the same answer.
 */
function writeRootEntries(
  config: FsWriteRestrictionConfig | undefined,
): PathEntry[] {
  return callerEntries('allow', config?.allowOnly, config?.literalAllowOnly)
}

/**
 * Generate filesystem write rules for sandbox profile
 */
function generateWriteRules(
  config: FsWriteRestrictionConfig | undefined,
  logTag: string,
  allowGitConfig: boolean,
  allowGitmodules: boolean,
  allowIdeDirectories: boolean,
  writeRoots: readonly PathEntry[],
  mandatoryDenySearchDepth: number,
  turns: Set<string>,
): string[] {
  if (!config) {
    return [`(allow file-write*)`]
  }

  const rules: string[] = []

  // Generate allow rules
  const allowFilters = new Set<string>()
  for (const entry of writeRoots) {
    allowFilters.add(pathFilter(entry))
  }
  rules.push(...renderRule('allow', ['file-write*'], allowFilters, logTag))

  // Combine user-specified and mandatory denies. The caller's spellings are
  // patterns when they read as patterns; the mandatory entries carry their
  // own literal/glob split. Below the working directory the mandatory ones
  // are what exists there now, or patterns when that is too much to name;
  // no link is followed there, while one in the working directory itself is,
  // and one on the way to a repository's `modules`.
  const besideModules: PathEntry[] = []
  const modulesOf = (gitDir: string): string => {
    const modules = path.join(gitDir, 'modules')
    const denied = followDeny({ glob: false, path: modules }, turns)
    // What stands before the last is the link itself, and a directory on the
    // way that could not be searched.
    besideModules.push(...denied.slice(0, -1))
    return denied.at(-1)?.path ?? modules
  }
  const found = foundMandatoryDenies(
    mandatoryDenySearchDepth,
    allowGitConfig,
    allowGitmodules,
    allowIdeDirectories,
    modulesOf,
  )
  const cwdModules = modulesOf(
    path.join(
      normalizePathForSandbox(process.cwd(), { literal: true }),
      '.git',
    ),
  )
  const lifted = [allowGitConfig, allowGitmodules, allowIdeDirectories] as const
  const denyEntries = [
    ...[
      ...callerEntries(
        'deny',
        config.denyWithinAllow,
        config.literalDenyWithinAllow,
      ),
      ...macGetMandatoryDenyEntries(...lifted),
    ].flatMap(entry => followDeny(entry, turns)),
    ...besideModules,
    ...(found
      ? found.entries
      : macGetMandatoryDenyPatterns(...lifted, cwdModules)),
  ]

  const { groups, rest: ungrouped } = groupLiteralDenyPaths(denyEntries)
  if (found) groups.push(...found.groups)
  const groupFilters = groups.map(literalDenyGroupFilters)

  const denyFilters = new Set<string>()
  for (const { deny } of groupFilters) {
    for (const filter of deny) denyFilters.add(filter)
  }
  for (const entry of ungrouped) {
    denyFilters.add(denyPathFilter(entry))
  }
  rules.push(...renderRule('deny', ['file-write*'], denyFilters, logTag))

  // Block file movement to prevent bypass via mv/rename. A grouped path
  // contributes its regex, the pin for its parent directory, and the
  // literals for the group directory and its ancestors — the same set a
  // per-path filter would add. A glob also pins the directories it runs
  // through below the one that bounds it.
  const moveFilters = moveBlockingFilters(ungrouped)
  for (const entry of ungrouped) {
    if (!entry.glob) continue
    for (const filter of globLevelFilters(entry)) moveFilters.add(filter)
  }
  for (const [index, { deny, pins }] of groupFilters.entries()) {
    for (const filter of [...deny, ...pins]) moveFilters.add(filter)
    const { dir } = groups[index]
    for (const ancestorDir of [dir, ...getAncestorDirectories(dir)]) {
      moveFilters.add(`(literal ${escapePath(ancestorDir)})`)
    }
  }
  rules.push(
    ...renderRule(
      'deny',
      ['file-write-unlink', 'file-write-create'],
      moveFilters,
      logTag,
    ),
  )

  if (!found) {
    rules.push(
      ...renderRule(
        'deny',
        ['file-write-unlink'],
        new Set(everyHolderLevelFilters(mandatoryDenySearchDepth, cwdModules)),
        logTag,
      ),
    )
  }

  return rules
}

/** The filter for a Mach service name, or for a prefix that ends in `*`. */
function machNameFilter(name: string): string {
  return name.endsWith('*')
    ? `(global-name-prefix ${escapePath(name.slice(0, -1))})`
    : `(global-name ${escapePath(name)})`
}

type MachNames = Pick<
  MacOSSandboxParams,
  'allowMachLookup' | 'allowMachRegister'
>

/** The names a command may register and that no lookup entry covers. */
function machNamesWithoutLookup({
  allowMachLookup = [],
  allowMachRegister = [],
}: MachNames): string[] {
  return allowMachRegister.filter(name => {
    const text = name.endsWith('*') ? name.slice(0, -1) : name
    return !allowMachLookup.some(
      entry =>
        entry === name ||
        (entry.endsWith('*') && text.startsWith(entry.slice(0, -1))),
    )
  })
}

/**
 * Warns about names a command may register but not look up. That is a valid
 * configuration, for a service that only programs outside the sandbox use,
 * but Chromium under it starts child processes without end and never answers.
 * With `previous`, warns only about names it did not already have.
 */
export function warnMachNamesWithoutLookup(
  network: MachNames,
  previous: MachNames = {},
): void {
  const known = new Set(machNamesWithoutLookup(previous))
  const names = machNamesWithoutLookup(network).filter(n => !known.has(n))
  if (names.length === 0) return
  const msg =
    `[sandbox-runtime] WARNING: network.allowMachRegister lists ` +
    `${names.map(n => `"${n}"`).join(', ')}, which no entry of ` +
    `network.allowMachLookup covers. Commands can register such a name but ` +
    `not look it up, and a program whose processes find each other by name, ` +
    `such as Chromium, hangs. If the command needs that, list the name in ` +
    `network.allowMachLookup too.`
  console.warn(msg)
  logForDebugging(msg, { level: 'warn' })
}

/**
 * Generate complete sandbox profile
 */
function generateSandboxProfile({
  readConfig,
  libraryDenyEntries,
  writeConfig,
  httpProxyPort,
  socksProxyPort,
  needsNetworkRestriction,
  allowUnixSockets,
  allowAllUnixSockets,
  allowLocalBinding,
  allowLocalPorts = [],
  allowMachLookup,
  allowMachRegister,
  allowPty,
  allowSysctlRead,
  allowGitConfig = false,
  allowGitmodules = false,
  allowIdeDirectories = false,
  mandatoryDenySearchDepth = MACOS_DEFAULT_MANDATORY_DENY_SEARCH_DEPTH,
  enableWeakerNetworkIsolation = false,
  allowAppleEvents = false,
  logTag,
}: {
  readConfig: FsReadRestrictionConfig | undefined
  /** Library-resolved read denies; see {@link resolveReadConfig}. */
  libraryDenyEntries: readonly PathEntry[]
  writeConfig: FsWriteRestrictionConfig | undefined
  httpProxyPort?: number
  socksProxyPort?: number
  needsNetworkRestriction: boolean
  allowUnixSockets?: string[]
  allowAllUnixSockets?: boolean
  allowLocalBinding?: boolean
  allowLocalPorts?: number[]
  allowMachLookup?: string[]
  allowMachRegister?: string[]
  allowPty?: boolean
  allowSysctlRead?: string[]
  allowGitConfig?: boolean
  allowGitmodules?: boolean
  allowIdeDirectories?: boolean
  mandatoryDenySearchDepth?: number
  enableWeakerNetworkIsolation?: boolean
  allowAppleEvents?: boolean
  logTag: string
}): string {
  const profile: string[] = [
    '(version 1)',
    `(deny default (with message "${logTag}"))`,
    '',
    `; LogTag: ${logTag}`,
    '',
    '; Essential permissions - based on Chrome sandbox policy',
    '; Process permissions',
    '(allow process-exec)',
    '(allow process-fork)',
    // THREAT: `(deny default)` does not cover process-info. Without this
    // deny, a command reads the arguments and environment of every process
    // its user runs (kern.procargs2 is checked as process-info), and with
    // them any secret one was started with, such as an exported API key. It
    // also refuses another process's path, task information, and working
    // directory. kern.proc.all still gives every process's pid, parent, uid,
    // and 16-character name. macOS does not apply it to the processes of the
    // command's own process group, and the command can join any other group
    // of its session with setpgid, so the wrap starts the command in a
    // session of its own (macos-session.ts); measured on macOS 27.
    // docs/platforms/macos.md#processes says what it sees. It
    // carries no log tag, so the violation monitor does not report it: one
    // `lsof -i` is refused once for every process the user runs, which would
    // push every other violation out of the store.
    '(deny process-info* (target others))',
    '(allow process-info* (target same-sandbox))',
    '(allow signal (target same-sandbox))',
    '(allow mach-priv-task-port (target same-sandbox))',
    '',
    '; User preferences',
    '(allow user-preference-read)',
    '',
    '; Mach IPC - specific services only (no wildcard)',
    '(allow mach-lookup',
    '  (global-name "com.apple.audio.systemsoundserver")',
    '  (global-name "com.apple.distributed_notifications@Uv3")',
    '  (global-name "com.apple.FontObjectsServer")',
    '  (global-name "com.apple.fonts")',
    '  (global-name "com.apple.logd")',
    '  (global-name "com.apple.lsd.mapdb")',
    '  (global-name "com.apple.PowerManagement.control")',
    '  (global-name "com.apple.system.logger")',
    '  (global-name "com.apple.system.notification_center")',
    '  (global-name "com.apple.system.opendirectoryd.libinfo")',
    '  (global-name "com.apple.system.opendirectoryd.membership")',
    '  (global-name "com.apple.bsd.dirhelper")',
    '  (global-name "com.apple.securityd.xpc")',
    '  (global-name "com.apple.coreservices.launchservicesd")',
    ')',
    '',
    ...(enableWeakerNetworkIsolation
      ? [
          '; trustd.agent - needed for Go TLS certificate verification (weaker network isolation)',
          '(allow mach-lookup (global-name "com.apple.trustd.agent"))',
        ]
      : []),
    ...(allowAppleEvents
      ? [
          '; Apple Events - opt-in; needed for open/osascript to talk to other apps (appleeventsd)',
          '(allow appleevent-send)',
          '(allow mach-lookup (global-name "com.apple.coreservices.appleevents"))',
          '; Launch Services open requests need the lsopen operation plus, on',
          '; macOS 14/15, coreservicesd and the quarantine resolver - without',
          '; these open fails with -10822 kLSServerCommunicationErr or -54',
          '(allow lsopen)',
          '(allow mach-lookup (global-name "com.apple.CoreServices.coreservicesd"))',
          '(allow mach-lookup (global-name "com.apple.coreservices.quarantine-resolver"))',
        ]
      : []),
    ...(allowMachLookup && allowMachLookup.length > 0
      ? [
          '; User-specified XPC/Mach services',
          ...allowMachLookup.map(
            name => `(allow mach-lookup ${machNameFilter(name)})`,
          ),
        ]
      : []),
    ...(allowMachRegister && allowMachRegister.length > 0
      ? [
          '; User-specified Mach services the command may offer',
          ...allowMachRegister.map(
            name => `(allow mach-register ${machNameFilter(name)})`,
          ),
          // THREAT: a command could otherwise offer a service under the name
          // of one of macOS's own, for the user's other programs to find. On
          // macOS 27.0 the login session lets a process register
          // com.apple.SecurityServer, although the system has a service of
          // that name. The configuration schema refuses these names, but
          // initialize() does not run it.
          ...APPLE_MACH_NAME_PREFIXES.map(
            prefix =>
              `(deny mach-register (global-name-prefix ${escapePath(prefix)}) (with message "${logTag}"))`,
          ),
        ]
      : []),
    '',
    '; POSIX IPC - shared memory',
    '(allow ipc-posix-shm)',
    '',
    '; POSIX IPC - semaphores for Python multiprocessing',
    '(allow ipc-posix-sem)',
    '',
    '; IOKit - specific operations only',
    '(allow iokit-open',
    '  (iokit-registry-entry-class "IOSurfaceRootUserClient")',
    '  (iokit-registry-entry-class "RootDomainUserClient")',
    '  (iokit-user-client-class "IOSurfaceSendRight")',
    ')',
    '',
    '; IOKit properties',
    '(allow iokit-get-properties)',
    '',
    "; Specific safe system-sockets, doesn't allow network access",
    '(allow system-socket (require-all (socket-domain AF_SYSTEM) (socket-protocol 2)))',
    '',
    '; sysctl - specific sysctls only',
    '(allow sysctl-read',
    '  (sysctl-name "hw.activecpu")',
    '  (sysctl-name "hw.busfrequency_compat")',
    '  (sysctl-name "hw.byteorder")',
    '  (sysctl-name "hw.cacheconfig")',
    '  (sysctl-name "hw.cachelinesize_compat")',
    '  (sysctl-name "hw.cpufamily")',
    '  (sysctl-name "hw.cpufrequency")',
    '  (sysctl-name "hw.cpufrequency_compat")',
    '  (sysctl-name "hw.cputype")',
    '  (sysctl-name "hw.l1dcachesize_compat")',
    '  (sysctl-name "hw.l1icachesize_compat")',
    '  (sysctl-name "hw.l2cachesize_compat")',
    '  (sysctl-name "hw.l3cachesize_compat")',
    '  (sysctl-name "hw.logicalcpu")',
    '  (sysctl-name "hw.logicalcpu_max")',
    '  (sysctl-name "hw.machine")',
    '  (sysctl-name "hw.memsize")',
    '  (sysctl-name "hw.ncpu")',
    '  (sysctl-name "hw.nperflevels")',
    // Whether the CPU has NEON. Qt 6.2 to 6.8 ends at startup on Apple Silicon
    // when the read is refused, according to its source (qsimd.cpp).
    '  (sysctl-name "hw.optional.neon")',
    '  (sysctl-name "hw.packages")',
    '  (sysctl-name "hw.pagesize_compat")',
    '  (sysctl-name "hw.pagesize")',
    '  (sysctl-name "hw.physicalcpu")',
    '  (sysctl-name "hw.physicalcpu_max")',
    '  (sysctl-name "hw.tbfrequency_compat")',
    '  (sysctl-name "hw.vectorunit")',
    '  (sysctl-name "kern.argmax")',
    '  (sysctl-name "kern.bootargs")',
    '  (sysctl-name "kern.clockrate")',
    '  (sysctl-name "kern.hostname")',
    // Whether the machine is a virtual one. Chrome ends at startup when the
    // read is refused.
    '  (sysctl-name "kern.hv_vmm_present")',
    '  (sysctl-name "kern.maxfiles")',
    '  (sysctl-name "kern.maxfilesperproc")',
    '  (sysctl-name "kern.maxproc")',
    // How much of the machine's memory is free, in percent. A command can also
    // see free memory with vm_stat. .NET 9 and later take a refused read for
    // full memory, and then run more full garbage collections (measured on
    // macOS 27.0, arm64).
    '  (sysctl-name "kern.memorystatus_level")',
    '  (sysctl-name "kern.ngroups")',
    // The name getdomainname(3) returns, empty where NIS is not in use.
    // Every HttpClient request of .NET 6, 8, and 9 throws when the read is
    // refused (measured on macOS 27.0, arm64).
    '  (sysctl-name "kern.nisdomainname")',
    '  (sysctl-name "kern.osproductversion")',
    '  (sysctl-name "kern.osrelease")',
    '  (sysctl-name "kern.ostype")',
    '  (sysctl-name "kern.osvariant_status")',
    '  (sysctl-name "kern.osversion")',
    '  (sysctl-name "kern.secure_kernel")',
    '  (sysctl-name "kern.tcsm_available")',
    '  (sysctl-name "kern.tcsm_enable")',
    '  (sysctl-name "kern.usrstack64")',
    '  (sysctl-name "kern.version")',
    '  (sysctl-name "kern.willshutdown")',
    '  (sysctl-name "machdep.cpu.brand_string")',
    '  (sysctl-name "machdep.ptrauth_enabled")',
    '  (sysctl-name "security.mac.lockdown_mode_state")',
    // The suffix macOS gives the temporary file of an atomic save, the same
    // for every process. .NET cannot use a certificate that has a private key
    // when the read is refused. The value opens nothing: a write to a name
    // that ends in it is held to the rules for that name (measured on macOS
    // 27.0, arm64).
    '  (sysctl-name "security.mac.sandbox.sentinel")',
    '  (sysctl-name "sysctl.proc_cputype")',
    // Whether this process runs under Rosetta. An x86-64 .NET program takes
    // Apple Silicon for an Intel Mac when the read is refused (measured on
    // macOS 27.0).
    '  (sysctl-name "sysctl.proc_translated")',
    '  (sysctl-name "vm.loadavg")',
    '  (sysctl-name-prefix "hw.optional.arm")',
    '  (sysctl-name-prefix "hw.optional.arm.")',
    '  (sysctl-name-prefix "hw.optional.armv8_")',
    '  (sysctl-name-prefix "hw.perflevel")',
    '  (sysctl-name-prefix "kern.proc.all")',
    '  (sysctl-name-prefix "kern.proc.pgrp.")',
    '  (sysctl-name-prefix "kern.proc.pid.")',
    '  (sysctl-name-prefix "machdep.cpu.")',
    '  (sysctl-name-prefix "net.routetable.")',
    ')',
    ...(allowSysctlRead && allowSysctlRead.length > 0
      ? [
          '; User-specified sysctls, by exact name',
          ...allowSysctlRead.map(
            name => `(allow sysctl-read (sysctl-name ${escapePath(name)}))`,
          ),
          // THREAT: another process's arguments and environment can hold a
          // secret, such as an exported API key. The process-info deny above
          // is what refuses that read. This is a second layer, for names that
          // the configuration schema refuses and initialize(), which does not
          // run it, lets through.
          `(deny sysctl-read (sysctl-name-prefix ${escapePath(PROCESS_ARGUMENTS_SYSCTL_PREFIX)}) (with message "${logTag}"))`,
        ]
      : []),
    '',
    '; V8 thread calculations',
    '(allow sysctl-write',
    '  (sysctl-name "kern.tcsm_enable")',
    ')',
    '',
    '; Distributed notifications',
    '(allow distributed-notification-post)',
    '',
    '; Specific mach-lookup permissions for security operations',
    '(allow mach-lookup (global-name "com.apple.SecurityServer"))',
    '',
    '; File I/O on device files',
    '(allow file-ioctl (literal "/dev/null"))',
    '(allow file-ioctl (literal "/dev/zero"))',
    '(allow file-ioctl (literal "/dev/random"))',
    '(allow file-ioctl (literal "/dev/urandom"))',
    '(allow file-ioctl (literal "/dev/dtracehelper"))',
    '(allow file-ioctl (literal "/dev/tty"))',
    '',
    '(allow file-ioctl file-read-data file-write-data',
    '  (require-all',
    '    (literal "/dev/null")',
    '    (vnode-type CHARACTER-DEVICE)',
    '  )',
    ')',
    '',
  ]

  // Network rules
  profile.push('; Network')
  if (!needsNetworkRestriction) {
    profile.push('(allow network*)')
  } else {
    // getaddrinfo asks this kernel control which local address each of its
    // results would be reached from, and sorts them by the answer. The control
    // sends nothing. When the connect is refused, a lookup still succeeds, but
    // records a violation that names no destination.
    profile.push('(allow network-outbound (control-name "com.apple.netsrc"))')

    // The kernel checks sendfile(2) as network-outbound with no peer address,
    // which no (remote ...) filter matches. It sends only on a connected
    // socket, so the peer is one the other rules let through.
    //
    // THREAT: socket-domain and socket-type scope this allow to sendfile.
    // Drop either, and the same (require-not (remote ip "*:*")) also admits
    // an ordinary connect() or sendto() on any IPv4 TCP socket whose
    // destination Seatbelt does not classify as an IP address -- full
    // outbound access, not just sendfile.
    //
    // require-not comes first in the require-all. Measured on macOS 27.0
    // (arm64) and macOS 15 (arm64, x86-64): with socket-domain or socket-type
    // listed first instead, this rule also silently denies about half of
    // the ports a sibling (allow network-outbound (remote ip
    // "localhost:N")) would otherwise admit, which ports depending on the
    // exact number. Reordering removes it. The profile allows the same
    // calls either way.
    profile.push(
      '(allow network-outbound',
      '  (require-all',
      '    (require-not (remote ip "*:*"))',
      '    (socket-domain AF_INET)',
      '    (socket-type SOCK_STREAM)))',
    )

    // Allow local binding if requested.
    //
    // bind/inbound use (local ip "*:*") instead of "localhost:*" because modern
    // runtimes (Java, etc.) create IPv6 dual-stack sockets by default; binding
    // such a socket to 127.0.0.1 is represented in the kernel as
    // ::ffff:127.0.0.1, which Seatbelt's "localhost" filter does not match.
    // Seatbelt only accepts "localhost" or "*" as the host token, so "*:*" is
    // the only way to admit the IPv4-mapped form. bind/inbound are local
    // operations (no remote endpoint), so wildcarding them does not grant
    // egress.
    //
    // outbound uses (remote ip "localhost:*") so the egress allowlist remains
    // enforced when allowLocalBinding is set (#225, #88). A (local ip ...)
    // filter on network-outbound is evaluated against the source address,
    // which for an unbound socket is INADDR_ANY (0.0.0.0 / ::) at connect()
    // time — Seatbelt's "localhost" matches the any-address, so any
    // (local ip ...) host value admits every outbound connection. (remote ip
    // "localhost:*") matches connect() to 127.0.0.1 and ::1 but not
    // ::ffff:127.0.0.1; runtimes that connect to loopback via dual-stack
    // sockets need to use AF_INET (see JAVA_TOOL_OPTIONS injection below).
    if (allowLocalBinding) {
      profile.push('(allow network-bind (local ip "*:*"))')
      profile.push('(allow network-inbound (local ip "*:*"))')
      profile.push('(allow network-outbound (remote ip "localhost:*"))')
    }
    for (const port of allowLocalPorts) {
      profile.push(`(allow network-outbound (remote ip "localhost:${port}"))`)
    }
    // Unix domain sockets for local IPC (SSH agent, Docker, Gradle, etc.)
    // Three separate operations must be allowed:
    // 1. system-socket: socket(AF_UNIX, ...) syscall — creates the socket fd (no path context)
    // 2. network-bind: bind() to a local Unix socket path
    // 3. network-outbound: connect() to a remote Unix socket path
    // Note: (subpath ...) and (path-regex ...) are path-based filters that can only match
    // bind/connect operations — socket() creation has no path, so it requires system-socket.
    if (allowAllUnixSockets) {
      // Allow creating AF_UNIX sockets and all Unix socket paths
      profile.push('(allow system-socket (socket-domain AF_UNIX))')
      profile.push(
        '(allow network-bind (local unix-socket (path-regex #"^/")))',
      )
      profile.push(
        '(allow network-outbound (remote unix-socket (path-regex #"^/")))',
      )
    } else if (allowUnixSockets && allowUnixSockets.length > 0) {
      // Allow creating AF_UNIX sockets (required for any Unix socket use)
      profile.push('(allow system-socket (socket-domain AF_UNIX))')
      // Allow specific Unix socket paths
      for (const socketPath of allowUnixSockets) {
        const normalizedPath = normalizePathForSandbox(socketPath)
        profile.push(
          `(allow network-bind (local unix-socket (subpath ${escapePath(normalizedPath)})))`,
        )
        profile.push(
          `(allow network-outbound (remote unix-socket (subpath ${escapePath(normalizedPath)})))`,
        )
      }
    }
    // If both allowAllUnixSockets and allowUnixSockets are false/undefined/empty, Unix sockets are blocked by default

    // Allow localhost TCP operations for the HTTP proxy
    if (httpProxyPort !== undefined) {
      profile.push(
        `(allow network-bind (local ip "localhost:${httpProxyPort}"))`,
      )
      profile.push(
        `(allow network-inbound (local ip "localhost:${httpProxyPort}"))`,
      )
      profile.push(
        `(allow network-outbound (remote ip "localhost:${httpProxyPort}"))`,
      )
    }

    // Allow localhost TCP operations for the SOCKS proxy. Skip when it's
    // the same port as the HTTP proxy (the mux serves both on one port);
    // SBPL accepts duplicate allow clauses but there's no need to emit them.
    if (socksProxyPort !== undefined && socksProxyPort !== httpProxyPort) {
      profile.push(
        `(allow network-bind (local ip "localhost:${socksProxyPort}"))`,
      )
      profile.push(
        `(allow network-inbound (local ip "localhost:${socksProxyPort}"))`,
      )
      profile.push(
        `(allow network-outbound (remote ip "localhost:${socksProxyPort}"))`,
      )
    }
  }
  profile.push('')

  const writeRoots = writeRootEntries(writeConfig)
  const turns = new Set<string>()
  // Read rules
  // Pass write-allowed paths so that move-blocking deny rules in the read section
  // can be overridden for paths where file deletion should be permitted.
  const resolvedRead =
    readConfig || libraryDenyEntries.length > 0
      ? resolveReadConfig(
          readConfig ?? { denyOnly: [] },
          writeRoots,
          libraryDenyEntries,
          turns,
          writeConfig,
        )
      : undefined
  profile.push('; File read')
  profile.push(...generateReadRules(resolvedRead, logTag))
  profile.push('')

  // Write rules
  profile.push('; File write')
  profile.push(
    ...generateWriteRules(
      writeConfig,
      logTag,
      allowGitConfig,
      allowGitmodules,
      allowIdeDirectories,
      writeRoots,
      mandatoryDenySearchDepth,
      turns,
    ),
  )

  // Read-denied paths inside write roots: the read section's unlink/create
  // re-allow for write roots (and the write section's file-write* allows)
  // must not leave them renameable. Last in the profile so nothing above
  // can re-open them.
  if (resolvedRead) {
    const unlinkRules = generateReadDenyUnlinkRules(resolvedRead, logTag)
    if (unlinkRules.length > 0) {
      profile.push('')
      profile.push(
        '; File read: keep read-denied paths inside write roots in place',
      )
      profile.push(...unlinkRules)
    }
  }
  const turnRules = generateTurnRules(turns, logTag)
  if (turnRules.length > 0) {
    profile.push('')
    profile.push('; Keep in place the links that denied paths go through')
    profile.push(...turnRules)
  }

  // Pseudo-terminal (pty) support
  if (allowPty) {
    profile.push('')
    profile.push('; Pseudo-terminal (pty) support')
    profile.push('(allow pseudo-tty)')
    profile.push('(allow file-ioctl')
    profile.push('  (literal "/dev/ptmx")')
    profile.push('  (regex #"^/dev/ttys")')
    profile.push(')')
    profile.push('(allow file-read* file-write*')
    profile.push('  (literal "/dev/ptmx")')
    profile.push('  (regex #"^/dev/ttys")')
    profile.push(')')
  }

  return profile.join('\n')
}

/**
 * Escape path for sandbox profile using JSON.stringify for proper escaping
 */
function escapePath(pathStr: string): string {
  return JSON.stringify(pathStr)
}

/**
 * Wrap command with macOS sandbox
 */
export function wrapCommandWithSandboxMacOS(
  params: MacOSSandboxParams,
): string {
  const {
    command,
    commandId,
    needsNetworkRestriction,
    httpProxyPort,
    socksProxyPort,
    proxyAuthToken,
    caCertPath,
    javaAgentJarPath,
    processToolsDir,
    sessionHelperPath,
    allowUnixSockets,
    allowAllUnixSockets,
    allowLocalBinding,
    allowLocalPorts,
    allowMachLookup,
    allowMachRegister,
    readConfig,
    writeConfig,
    unsetEnvVars,
    setEnvVars,
    maskedFileBinds,
    degradeToDenyPaths,
    allowPty,
    allowSysctlRead,
    allowGitConfig = false,
    allowGitmodules = false,
    allowIdeDirectories = false,
    mandatoryDenySearchDepth,
    gitSafeDirectories,
    enableWeakerNetworkIsolation = false,
    allowAppleEvents = false,
    binShell,
  } = params

  // SBPL cannot redirect a read to different bytes, so whole-file masking
  // degrades to read-deny on macOS: the sandboxed process gets EPERM
  // instead of the sentinel. The DYLD interposer (a later step) lifts
  // this. The paths go to generateReadRules() as LITERAL denies — each is
  // a credential file the library located, not a spelling the caller wrote
  // — and the existing (deny file-read* …) rule is emitted unchanged.
  const maskedDenyPaths = maskedFileBinds?.map(b => b.realPath) ?? []
  if (maskedDenyPaths.length > 0) {
    logForDebugging(
      '[Sandbox macOS] file mask degrades to deny on macOS until the ' +
        'interposer lands',
    )
  }
  // A masked file whose extract pattern stopped matching is denied the
  // same way: the library opened both, so both are literals.
  const libraryDenyEntries = [
    ...maskedDenyPaths,
    ...(degradeToDenyPaths ?? []),
  ].map(toLiteralPathEntry)

  // Determine if we have restrictions to apply
  // Read: denyOnly pattern - empty array means no restrictions
  // Write: allowOnly pattern - undefined means no restrictions, any config means restrictions
  const hasReadRestrictions =
    (readConfig &&
      (readConfig.denyOnly.length > 0 ||
        (readConfig.literalDenyOnly?.length ?? 0) > 0)) ||
    libraryDenyEntries.length > 0
  const hasWriteRestrictions = writeConfig !== undefined
  const hasEnvRestrictions =
    (unsetEnvVars !== undefined && unsetEnvVars.length > 0) ||
    (setEnvVars !== undefined && Object.keys(setEnvVars).length > 0)
  const hasGitConfig = (gitSafeDirectories?.length ?? 0) > 0

  // No sandboxing needed
  if (
    !needsNetworkRestriction &&
    !hasReadRestrictions &&
    !hasWriteRestrictions &&
    !hasEnvRestrictions &&
    !hasGitConfig
  ) {
    return command
  }

  // Both correlation carriers (seatbelt log tag, proxy username) encode
  // the attribution key, which is the caller's commandId when the
  // executed string differs from the one violations are looked up by.
  const attributionCommand = attributionKeyFor(command, commandId)
  const logTag = generateLogTag(attributionCommand)

  const profile = generateSandboxProfile({
    readConfig,
    libraryDenyEntries,
    writeConfig,
    httpProxyPort,
    socksProxyPort,
    needsNetworkRestriction,
    allowUnixSockets,
    allowAllUnixSockets,
    allowLocalBinding,
    allowLocalPorts,
    allowMachLookup,
    allowMachRegister,
    allowPty,
    allowSysctlRead,
    allowGitConfig,
    allowGitmodules,
    allowIdeDirectories,
    mandatoryDenySearchDepth,
    enableWeakerNetworkIsolation,
    allowAppleEvents,
    logTag,
  })

  // Generate proxy environment variables using shared utility
  const proxyEnvArgs = generateProxyEnvVars(
    httpProxyPort,
    socksProxyPort,
    caCertPath,
    proxyAuthToken,
    writeConfig === undefined,
    encodeSandboxedCommand(attributionCommand),
  )

  // JAVA_TOOL_OPTIONS carries two things for JVMs in the sandbox:
  //
  // - The proxy agent jar (see java-proxy-agent.ts): JVMs ignore the proxy
  //   env vars above, so the agent translates them into system properties
  //   plus an Authenticator for the proxy credential at JVM start.
  // - -Djava.net.preferIPv4Stack=true whenever the profile lets the child
  //   reach loopback at all (the proxy ports, allowLocalPorts, or
  //   allowLocalBinding's localhost:*): Seatbelt's (remote ip "localhost:N")
  //   filter matches 127.0.0.1 and ::1 but not the IPv4-mapped IPv6 form
  //   ::ffff:127.0.0.1.
  //   Modern Java defaults to AF_INET6 dual-stack sockets, so a Java client
  //   connecting to 127.0.0.1 reaches the kernel as ::ffff:127.0.0.1 and is
  //   denied ("Operation not permitted") — including its connect to the
  //   proxy the agent just pointed it at. Forcing the IPv4 stack makes Java
  //   open AF_INET sockets so loopback connect matches the filter.
  //
  // Both are composed with any inherited JAVA_TOOL_OPTIONS unless that var
  // is on the credential-deny list, in which case the inherited value is
  // dropped so the deny holds. A masked one is composed as masked, since
  // this assignment comes after setEnvArgs and replaces it.
  const loopbackReachable =
    needsNetworkRestriction &&
    (allowLocalBinding ||
      (allowLocalPorts?.length ?? 0) > 0 ||
      httpProxyPort !== undefined ||
      socksProxyPort !== undefined)
  const javaToolOptions = buildJavaToolOptions({
    agentJarPath: javaAgentJarPath,
    flags: loopbackReachable ? ['-Djava.net.preferIPv4Stack=true'] : [],
    unsetEnvVars,
    inherited: setEnvVars?.JAVA_TOOL_OPTIONS ?? process.env.JAVA_TOOL_OPTIONS,
  })
  if (javaToolOptions !== undefined) {
    proxyEnvArgs.push(`JAVA_TOOL_OPTIONS=${javaToolOptions}`)
  }

  // env applies its assignments in order, so this one, after setEnvArgs,
  // wins; it keeps a PATH the caller set, after the tools.
  if (processToolsDir) {
    const inherited =
      setEnvVars?.PATH ??
      (unsetEnvVars?.includes('PATH') ? undefined : process.env.PATH)
    proxyEnvArgs.push(
      `PATH=${pathWithProcessTools(processToolsDir, inherited)}`,
    )
  }

  // safe.directory (dubious-ownership) — `buildPosixGitSafeDirEnv`
  // composes against the child's actual starting env (process.env
  // inherited under sandbox-exec, unsetEnvVars dropped, setEnvVars
  // overlaid) so an ambient GIT_CONFIG_COUNT is continued, not
  // clobbered.
  if (gitSafeDirectories && gitSafeDirectories.length > 0) {
    const gitCfg = buildPosixGitSafeDirEnv({
      safeDirs: gitSafeDirectories,
      unsetEnvVars,
      setEnvVars,
    })
    for (const [name, value] of Object.entries(gitCfg)) {
      proxyEnvArgs.push(`${name}=${value}`)
    }
  }

  // Use the user's shell (zsh, bash, etc.) to ensure aliases/snapshots work
  // Resolve the full path to the shell binary
  const shellName = binShell || 'bash'
  const shell = whichSync(shellName)
  if (!shell) {
    throw new Error(`Shell '${shellName}' not found in PATH`)
  }

  // Drop denied credential env vars from the inherited environment. The -u
  // flags must precede the VAR=VALUE assignments so SRT's own proxy plumbing
  // vars survive even if a caller lists one of them as a denied credential.
  const unsetEnvArgs = (unsetEnvVars ?? []).flatMap(name => ['-u', name])
  // Masked credentials override the inherited real value with a sentinel.
  // Placed before the proxy plumbing assignments for the same precedence
  // reason as the -u flags.
  const setEnvArgs = Object.entries(setEnvVars ?? {}).map(
    ([name, value]) => `${name}=${value}`,
  )

  // After env, so srt-session starts with the environment the command
  // gets, withheld credentials already dropped: the command can read its
  // monitor's environment, the one process of its session outside the
  // sandbox.
  // On another platform a macOS wrap is never run, only read by the tests
  // that check the profile on every host, so it names the helper where a
  // package holds it.
  const sessionHelper =
    sessionHelperPath ??
    findMacOSSessionHelper() ??
    (process.platform === 'darwin' ? null : packagedMacOSSessionHelper())
  if (sessionHelper === null) {
    throw new Error(missingSessionHelper(sessionHelperPath))
  }
  // THREAT: env reads an operand holding '=' as a variable to set, so it
  // would skip the helper and run sandbox-exec in the caller's session,
  // where the command can read srt's environment.
  if (sessionHelper.includes('=')) {
    throw new Error(
      `srt-session's path, ${sessionHelper}, contains '=', which env would ` +
        "read as a variable: install the package under a path without '='.",
    )
  }

  // Use `env` command to set environment variables - each VAR=value is a separate
  // argument that quote() escapes properly, avoiding shell quoting issues.
  // THREAT: env runs outside the sandbox. By its bare name it is whatever a
  // command left on PATH as `env`, in a project's node_modules/.bin say.
  const wrappedCommand = quote([
    '/usr/bin/env',
    ...unsetEnvArgs,
    ...setEnvArgs,
    ...proxyEnvArgs,
    sessionHelper,
    '/usr/bin/sandbox-exec',
    '-p',
    profile,
    shell,
    '-c',
    command,
  ])

  logForDebugging(
    `[Sandbox macOS] Applied restrictions - network: ${!!(httpProxyPort || socksProxyPort)}, read: ${
      hasReadRestrictions
        ? readConfig && 'allowAllExcept' in readConfig
          ? 'allowAllExcept'
          : 'denyAllExcept'
        : 'none'
    }, write: ${
      writeConfig
        ? 'allowAllExcept' in writeConfig
          ? 'allowAllExcept'
          : 'denyAllExcept'
        : 'none'
    }`,
  )

  // Last: a wrap that throws has no command to write anything.
  noteCommandWrites(writeConfig)
  return wrappedCommand
}

/**
 * Whether a denial is one that ordinary programs cause many times over and run
 * on without. Recorded, they would push every other violation out of the
 * store: each process that starts is refused kern.iossupportversion, and one
 * start of headless Chromium recorded 122 reads of a volume's free space and
 * of network hardware addresses among its 160 violations (measured on macOS
 * 27.0).
 *
 * THREAT: the patterns match the operation and its whole target, taken from
 * after the first `deny(N)`. A command chooses the paths it is denied, and
 * could otherwise keep a denied write out of the store by putting one of these
 * texts in the file's name.
 */
function isRepeatedDenial(details: string): boolean {
  const verdict = /\(\d+\) deny\(\d+\) /.exec(details)
  if (!verdict) return false
  const operation = details.slice(verdict.index + verdict[0].length)
  return REPEATED_DENIALS.some(pattern => pattern.test(operation))
}

const REPEATED_DENIALS = [
  /^sysctl-read kern\.iossupportversion$/,
  /^system-info (vfs\.disk-space|net\.link\.addr)$/,
  /^mach-lookup com\.apple\.(diagnosticd|analyticsd|mDNSResponder)[\w.]*$/,
  /^network-outbound \/private\/var\/run\/mDNSResponder$/,
]

/**
 * Start monitoring macOS system logs for sandbox violations
 * Look for sandbox-related kernel deny events ending in {logTag}
 */
export function startMacOSSandboxLogMonitor(
  callback: SandboxViolationCallback,
  ignoreViolations: IgnoreViolationsConfig | undefined,
  /** Map a decoded attribution key to the command text it represents, before
   *  ignoreViolations matching and before the event's `command` is set. Only
   *  the manager holds the registry that can do that, so it is required
   *  rather than defaulted: a caller with no registry passes
   *  `sanitizeUnregisteredCommandKey`, which treats the key as the untrusted
   *  bytes it arrived as. */
  resolveCommandText: (decodedKey: string) => string,
): () => void {
  // Stream and filter kernel logs for all sandbox violations
  // We can't filter by specific logTag since it's dynamic per command
  // THREAT: a sandboxed command can write a `log` of its own into a directory
  // on the caller's PATH, such as node_modules/.bin. Looked up by name, it
  // would run here, outside the sandbox.
  const logProcess = spawn('/usr/bin/log', [
    'stream',
    '--predicate',
    `(eventMessage ENDSWITH "${sessionSuffix}")`,
    '--style',
    'ndjson',
  ])

  const report = ({ details, encodedCommand }: LoggedDenial): void => {
    let command: string | undefined
    if (encodedCommand) {
      try {
        command = resolveCommandText(decodeSandboxedCommand(encodedCommand))
      } catch {
        // Failed to decode, continue without command
      }
    }

    if (isRepeatedDenial(details)) {
      return
    }

    // Check if we should ignore this violation
    if (shouldIgnoreViolation(details, command, ignoreViolations)) {
      return
    }

    // Not ignored - report the violation
    callback({
      line: details,
      command,
      encodedCommand,
      timestamp: new Date(), // We could parse the timestamp from the log but this feels more reliable
    })
  }

  logProcess.stdout?.on('data', createViolationLogReader(sessionSuffix, report))

  logProcess.stderr?.on('data', (data: Buffer) => {
    logForDebugging(`[Sandbox Monitor] Log stream stderr: ${data.toString()}`)
  })

  logProcess.on('error', (error: Error) => {
    logForDebugging(
      `[Sandbox Monitor] Failed to start log stream: ${error.message}`,
    )
  })

  logProcess.on('exit', (code: number | null) => {
    logForDebugging(`[Sandbox Monitor] Log stream exited with code: ${code}`)
  })

  return () => {
    logForDebugging('[Sandbox Monitor] Stopping log monitor')
    logProcess.kill('SIGTERM')
  }
}
