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
 * vendor/macos-session/bin/srt-session, or the one macosSessionHelperPath
 * names. The wrap refuses to run without it.
 *
 * THREAT: the helper runs outside the sandbox on every wrap, so a copy the
 * sandbox can write is an escape. Only this package's own copy is looked
 * for, never another install's (a global one may lie under an allowed write
 * path). The package's own copy is covered by the warning ownInstallWarning
 * gives when the package itself is writable, and a wrap whose write paths
 * reach the one macosSessionHelperPath names fails
 * (writableSessionHelperError, below).
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  containsGlobChars,
  globPatternBaseDir,
  isAtOrUnder,
  normalizePathForSandbox,
  pathSpellings,
} from './sandbox-utils.js'

const HELPER_REL = join('vendor', 'macos-session', 'bin', 'srt-session')

/** The error the wrap fails with when the helper is missing. */
export function missingSessionHelper(configured?: string): string {
  return configured === undefined
    ? 'srt-session, which starts a sandboxed command in a session of its ' +
        'own, was not found at vendor/macos-session/bin/srt-session. ' +
        'Reinstall the package, or in a checkout run ' +
        '`npm run build:macos-session`.'
    : `srt-session was not found at ${configured} (macosSessionHelperPath).`
}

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

/**
 * The helper at the configured path when one is given, else next to this
 * module (bundled), in the package root (a normal npm install), or in
 * dist/vendor (some bundlers); null when it is not there.
 */
export function findMacOSSessionHelper(configured?: string): string | null {
  if (configured !== undefined)
    return existsSync(configured) ? configured : null
  return localCandidates().find(existsSync) ?? null
}

/**
 * An error when a sandboxed command could write the srt-session that
 * `macosSessionHelperPath` names: when it lies at or under one of
 * `allowedWritePaths`, as spelled or where it really is. An allowed write
 * path that is a pattern counts from the folder its walk starts at, whether
 * or not it matches the file. Undefined otherwise.
 *
 * THREAT: srt-session runs outside the sandbox on every wrap, so a command
 * that can rewrite it runs what it likes outside on the next one.
 */
export function writableSessionHelperError(
  helper: string,
  allowedWritePaths: readonly string[],
): string | undefined {
  const writable = allowedWritePaths.flatMap(allowed => {
    const normalized = normalizePathForSandbox(allowed)
    return pathSpellings(
      containsGlobChars(normalized)
        ? globPatternBaseDir(normalized) || '/'
        : normalized,
    )
  })
  const covered = pathSpellings(helper).some(form =>
    writable.some(allowed => isAtOrUnder(form, allowed)),
  )
  return covered
    ? `macosSessionHelperPath names ${helper}, where a sandboxed command ` +
        `can write it, and srt-session runs outside the sandbox: move it ` +
        `outside the allowed write paths`
    : undefined
}
