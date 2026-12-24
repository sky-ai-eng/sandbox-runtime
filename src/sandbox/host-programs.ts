import * as fs from 'node:fs'
import { dirname, resolve } from 'node:path'
import { getPlatform } from '../utils/platform.js'
import { realPathOf, wayTo } from '../utils/real-path.js'
import { searchPath, whichSync } from '../utils/which.js'
import { writeRootsOf } from './path-entries.js'
import {
  containsGlobChars,
  globPatternBaseDir,
  isAtOrUnder,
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
 * Every path a command of this process may write, as spelled and as resolved.
 * All of them, not those of the wrap at hand: a command with a configuration
 * of its own leaves behind what it wrote. Undefined until one is known.
 */
let commandWrites: Set<string> | undefined

/** Adds what `config` lets a command write. Undefined is a wrap with no
 * write restrictions, which protects nothing from its command. */
export function noteCommandWrites(
  config: FsWriteRestrictionConfig | undefined,
): void {
  const roots = (config ? writeRootsOf(config) : []).flatMap(root =>
    // Only Seatbelt takes a pattern. It is judged by the directory it is in.
    getPlatform() === 'macos' && containsGlobChars(root)
      ? [globPatternBaseDir(normalizePathForSandbox(root)) || '/']
      : pathSpellings(normalizePathForSandbox(root, { literal: true })),
  )
  commandWrites = new Set([...(commandWrites ?? []), ...roots])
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

/** Whether a sandboxed command could have put `candidate` where it is, or
 * could put something else there. */
function commandCouldWrite(candidate: string): boolean {
  try {
    // Every link the kernel follows, each of which could be pointed elsewhere.
    const names: string[] = []
    wayTo(resolve(candidate), link => names.push(link))
    names.push(realPathOf(candidate))
    // Before any write path is known, that is anywhere this user can write.
    const roots = [...(commandWrites ?? ['/'])]
    return names.some(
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

/** `PATH` without the directories a sandboxed command could write, for a
 * program that looks others up. */
export function hostSearchPath(): string {
  return searchPath()
    .filter(dir => !commandCouldWrite(dir))
    .join(':')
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
  const there = commandWrites === undefined ? whichSync : findHostProgram
  return there(program.name) === null ? describeMissing(program) : null
}

/** The path of `program`, to start it by. Throws when there is none. */
export function hostProgram(program: NamedHostProgram): string {
  const found = findHostProgram(program.name)
  if (found === null) throw new Error(describeMissing(program))
  return found
}
