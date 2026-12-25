import * as fs from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { getPlatform } from '../utils/platform.js'
import { realPathOf, wayTo } from '../utils/real-path.js'
import { searchPath, whichSync } from '../utils/which.js'
import { writeRootsOf } from './path-entries.js'
import {
  containsGlobChars,
  globPatternBaseDir,
  isAtOrUnder,
  isStrictlyUnder,
  macOSPathKey,
  normalizePathForSandbox,
  pathSpellings,
} from './sandbox-utils.js'
import type { FsWriteRestrictionConfig } from './sandbox-schemas.js'

/**
 * The programs this package finds on `PATH` and starts outside the sandbox,
 * or inside it before the seccomp filter is on.
 *
 * THREAT: `npm run` and `npx` put `<project>/node_modules/.bin` first on
 * `PATH`, and the project is what a sandboxed command may write. A `bwrap` it
 * leaves there would be started by the next wrap, on the host. So a program
 * is taken only from where no command could have put it.
 */

/**
 * Every path a command of this process may write, as spelled and as resolved,
 * with how many of the configurations that count let it. All of them, not only
 * that of the wrap at hand: a command with a configuration of its own leaves
 * behind what it wrote.
 */
const commandWrites = new Map<string, number>()

/** How many configurations count. With none, no write path is known. */
let configsNoted = 0

/** What `config` lets a command write, as {@link commandWrites} has it. */
function writePathsOf(config: FsWriteRestrictionConfig): Set<string> {
  return new Set(
    writeRootsOf(config).flatMap(root =>
      // Only Seatbelt takes a pattern. It is judged by the directory it is in.
      getPlatform() === 'macos' && containsGlobChars(root)
        ? [globPatternBaseDir(normalizePathForSandbox(root)) || '/']
        : pathSpellings(normalizePathForSandbox(root, { literal: true })),
    ),
  )
}

/**
 * Counts what `config` lets a command write, until the function it returns is
 * called. For a configuration that has wrapped a command that is never.
 * Undefined is a wrap with no write restrictions, which protects nothing from
 * its command.
 */
export function noteCommandWrites(
  config: FsWriteRestrictionConfig | undefined,
): () => void {
  const roots = config ? writePathsOf(config) : []
  const count = (by: 1 | -1): void => {
    configsNoted += by
    for (const root of roots) {
      const left = (commandWrites.get(root) ?? 0) + by
      if (left > 0) commandWrites.set(root, left)
      else commandWrites.delete(root)
    }
  }
  count(1)
  return () => count(-1)
}

let dropSessionWrites = (): void => {}

/** Counts what the session's configuration lets a command write, in place of
 * the one before it, which may never have wrapped a command. */
export function noteSessionWrites(
  config: FsWriteRestrictionConfig | undefined,
): void {
  const drop = noteCommandWrites(config)
  dropSessionWrites()
  dropSessionWrites = drop
}

/** Forgets what commands were let write. For tests alone, which share a
 * process: a command that ran can have left a link wherever it could write. */
export function forgetCommandWrites(): void {
  commandWrites.clear()
  configsNoted = 0
  dropSessionWrites = () => {}
}

/** Where the system keeps its programs. A command that may write these has
 * every program of the host to replace, so they are not refused. */
const SYSTEM_PROGRAM_DIRS = ['/usr/bin', '/bin', '/usr/sbin', '/sbin']

/** Whether this user, and so a command, could change what `name` stands for:
 * the file, or a directory on the way to it from `root`, the path a command
 * may write. */
function changeable(name: string, root: string): boolean {
  for (let at = name; ; at = dirname(at)) {
    const stats = fs.lstatSync(at)
    if (stats.uid === process.geteuid?.()) return true
    if (!stats.isSymbolicLink()) {
      try {
        fs.accessSync(at, fs.constants.W_OK)
        return true
      } catch {
        // Not this one.
      }
    }
    if (at === root || at === '/') return false
  }
}

/**
 * Judges whether a command could have put a link where it is, or could put
 * another there: one wrapped with `config`, or any wrapped before. With no
 * `config` nothing is kept from a command. A link is named by its real
 * directory and its name, as {@link wayTo} names it.
 */
export function linkJudge(
  config: FsWriteRestrictionConfig | undefined,
): (link: string) => boolean {
  const onMacOS = getPlatform() === 'macos'
  // What bubblewrap binds writable cannot itself be replaced.
  const covers = onMacOS
    ? (root: string, link: string): boolean =>
        isAtOrUnder(macOSPathKey(link), macOSPathKey(root))
    : (root: string, link: string): boolean => isStrictlyUnder(link, root)
  let roots: string[] | undefined
  return link => {
    roots ??= config
      ? [...writePathsOf(config), ...commandWrites.keys()]
      : ['/']
    try {
      return roots.some(root => covers(root, link) && changeable(link, root))
    } catch {
      return true
    }
  }
}

/** Every name the kernel goes through to `program`: each link on the way, each
 * directory that a link's target leaves by `..`, and the real path. */
export function namesOnTheWay(program: string): string[] {
  const names: string[] = []
  wayTo(resolve(program), at => names.push(at || '/'))
  names.push(realPathOf(program))
  return names
}

/** Whether a sandboxed command could have put `candidate` where it is, or
 * could put something else there. */
function commandCouldWrite(candidate: string): boolean {
  try {
    // Before any write path is known, that is anywhere this user can write.
    const roots = configsNoted > 0 ? [...commandWrites.keys()] : ['/']
    // A link could be pointed elsewhere.
    return namesOnTheWay(candidate).some(
      name =>
        !SYSTEM_PROGRAM_DIRS.some(
          dir => name === dir || dirname(name) === dir,
        ) &&
        roots.some(root => isAtOrUnder(name, root) && changeable(name, root)),
    )
  } catch {
    return true
  }
}

/** The first program called `name` on `PATH` that no sandboxed command could
 * have put there, or null. */
export function findHostProgram(name: string): string | null {
  return whichSync(name, candidate => !commandCouldWrite(candidate))
}

/** What npm, or the version manager that stands in for it, is run by, and
 * which npm it goes on to. */
const NPM_NEEDS = ['npm', 'node', 'bash', 'sh']

/**
 * `PATH` for npm, which looks others up on it: without the directories a
 * sandboxed command could write, or whose `node` it could have written. A
 * directory it cannot write can hold a link into one it can.
 */
export function searchPathForNpm(): string {
  return searchPath()
    .filter(
      dir =>
        !commandCouldWrite(dir) &&
        NPM_NEEDS.map(name => whichSync(join(dir, name))).every(
          program => program === null || !commandCouldWrite(program),
        ),
    )
    .join(':')
}

/**
 * The npm, or the `node` it needs, that is on `PATH` and is not used because a
 * sandboxed command could have written it. Null where there is none, and before
 * the write paths are known.
 */
export function refusedNpm(): string | null {
  if (configsNoted === 0) return null
  const npm = whichSync('npm')
  if (npm === null) return null
  if (findHostProgram('npm') !== npm) return npm
  return findHostProgram('node') === null ? whichSync('node') : null
}

/**
 * The shells for a script of this package's own, best first, each with the
 * arguments its script goes after. They read no start-up file.
 *
 * THREAT: what these run is outside the sandbox, or inside it before the
 * seccomp filter is on, and a command may have written the start-up files.
 * bash reads `$BASH_ENV`, which `--posix` ends, and `~/.bashrc` where its
 * input is a socket, as a child of Node's has, or `$SSH_CLIENT` is set, which
 * takes `--norc`.
 *
 * bash is preferred because a dash passes on no variable whose name is not an
 * identifier of the shell's: `INPUT_REPO-TOKEN`, an exported function. Not
 * `bash -p`, which drops the options of an exported `SHELLOPTS`. macOS's bash,
 * 3.2, drops them with `--posix` too, but not as `/bin/sh`, which it is there.
 */
export function plainShells(): string[][] {
  const bash = process.platform === 'darwin' ? null : findHostProgram('bash')
  return [
    ...(bash === null ? [] : [[bash, '--norc', '--posix', '-c']]),
    ['/bin/sh', '-c'],
  ]
}

/** A program {@link findHostProgram} looks for, and the setting that names it. */
interface NamedHostProgram {
  name: string
  label: string
  setting: string
}

export const BWRAP: NamedHostProgram = {
  name: 'bwrap',
  label: 'bubblewrap (bwrap)',
  setting: 'bwrapPath',
}

export const SOCAT: NamedHostProgram = {
  name: 'socat',
  label: 'socat',
  setting: 'socatPath',
}

/** Why {@link hostProgram} throws. */
function describeMissing({ name, label, setting }: NamedHostProgram): string {
  const refused = whichSync(name)
  if (refused === null) return `${label} not installed`
  return (
    `${label} is only at ${refused}, where a sandboxed command can write: ` +
    `install it outside the allowed write paths, or set ${setting} to use ` +
    `it all the same`
  )
}

/** What is wrong with `program`, or null. One that is there is not refused
 * before the write paths are known, though it is not started either. */
export function hostProgramError(program: NamedHostProgram): string | null {
  const there = configsNoted === 0 ? whichSync : findHostProgram
  return there(program.name) === null ? describeMissing(program) : null
}

/** The path of `program`, to start it by. Throws when there is none. */
export function hostProgram(program: NamedHostProgram): string {
  const found = findHostProgram(program.name)
  if (found === null) throw new Error(describeMissing(program))
  return found
}
