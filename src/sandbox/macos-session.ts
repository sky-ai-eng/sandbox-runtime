/**
 * srt-session, which every macOS wrap starts its command through.
 *
 * THREAT: macOS lets a process read the arguments and environment of the
 * processes of its own process group, and a process can move itself into
 * any other group of its session with setpgid. A command left in its
 * caller's session reads srt's environment, which holds the real value of
 * every withheld or masked credential, and that of the caller and of the
 * terminal's other jobs. srt-session (vendor/macos-session-src/session.c)
 * starts the command in a session of its own, which setpgid cannot leave,
 * and gives it a terminal of its own when it runs at one.
 *
 * This module finds the binary the release workflow installs at
 * vendor/macos-session/bin/srt-session, by the same lookup as the process
 * tools. The wrap refuses to run without it.
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getGlobalNpmPathsAsync } from './generate-seccomp-filter.js'

const HELPER_REL = join('vendor', 'macos-session', 'bin', 'srt-session')

/** The error the wrap fails with when the helper is missing. */
export const MISSING_SESSION_HELPER =
  'srt-session, which starts a sandboxed command in a session of its own, ' +
  'was not found at vendor/macos-session/bin/srt-session. Reinstall the ' +
  'package, or in a checkout run `npm run build:macos-session`.'

function localCandidates(): string[] {
  const baseDir = dirname(fileURLToPath(import.meta.url))
  return [
    join(baseDir, HELPER_REL),
    join(baseDir, '..', '..', HELPER_REL),
    join(baseDir, '..', HELPER_REL),
  ]
}

/** Where a package install holds the helper, whether or not it is there. */
export function packagedMacOSSessionHelper(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..', HELPER_REL)
}

/** The helper next to this module or in the package root, or null. */
export function findMacOSSessionHelper(): string | null {
  return localCandidates().find(existsSync) ?? null
}

let helperCache: string | null | undefined

/**
 * The helper, or null when none is found. Order: next to this module
 * (bundled), the package root (a normal npm install), dist/vendor (some
 * bundlers), and a global npm install of the package.
 */
export async function getMacOSSessionHelperAsync(): Promise<string | null> {
  if (helperCache !== undefined) return helperCache
  // The global lookup spawns `npm root -g`, so it runs only when needed.
  helperCache =
    findMacOSSessionHelper() ??
    (await getGlobalNpmPathsAsync())
      .map(base => join(base, HELPER_REL))
      .find(existsSync) ??
    null
  return helperCache
}
