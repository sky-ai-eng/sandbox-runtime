import { accessSync, constants, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

/** What the C library searches where there is no `PATH`. */
const DEFAULT_PATH = '/bin:/usr/bin'

/** The directories `PATH` names, in its order. A relative one, or an empty
 * one, is whatever directory the process happens to be in, and is left out. */
export function searchPath(): string[] {
  return (process.env.PATH ?? DEFAULT_PATH).split(':').filter(isAbsolute)
}

function isExecutableFile(p: string): boolean {
  try {
    accessSync(p, constants.X_OK)
    return statSync(p).isFile()
  } catch {
    return false
  }
}

/**
 * Find the path to an executable, as the `which` command does, but without
 * starting that command: it would itself be looked for on `PATH`. POSIX only.
 *
 * @param bin - The name of the executable, or a path (it holds a `/`), which
 *   is returned as it is when an executable is there
 * @param accept - Asked about each executable of that name in turn; the first
 *   it accepts is the answer
 * @returns The full path to the executable, or null if not found
 */
export function whichSync(
  bin: string,
  accept: (candidate: string) => boolean = () => true,
): string | null {
  if (bin.includes('/')) return isExecutableFile(bin) ? bin : null
  for (const dir of searchPath()) {
    const candidate = join(dir, bin)
    if (isExecutableFile(candidate) && accept(candidate)) return candidate
  }
  return null
}
