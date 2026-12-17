/**
 * ps, pgrep, pkill, and killall for a command in a macOS sandbox.
 *
 * macOS's own copies do not run under Seatbelt: ps and top are setuid root,
 * and macOS refuses to execute a setuid program in a sandbox; pgrep and
 * pkill read the process list from sysmond, and killall reads the
 * kern.proc.uid sysctl, neither of which the profile allows, and allowing
 * either would list every process on the machine. A program built from
 * vendor/macos-process-tools-src replaces all four for the sandboxed
 * command. It reads the process table through kern.proc.all, which the
 * profile allows, and keeps the processes kill(pid, 0) succeeds on, which
 * under `(allow signal (target same-sandbox))` are the sandbox's own.
 *
 * This module finds the directory the release workflow installs it in,
 * vendor/macos-process-tools/bin, by the same lookup as the JVM proxy
 * agent's jar. The wrap puts that directory first on the command's PATH.
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { logForDebugging } from '../utils/debug.js'
import { getGlobalNpmPathsAsync } from './generate-seccomp-filter.js'

const TOOLS_REL_DIR = join('vendor', 'macos-process-tools', 'bin')

let toolsDirCache: string | null | undefined

/**
 * The directory that holds the tools, or null when none is found. Order:
 * 1. vendor/macos-process-tools/bin next to this module (bundled),
 * 2. ../../vendor/macos-process-tools/bin (package root, a normal npm
 *    install),
 * 3. ../vendor/macos-process-tools/bin (dist/vendor, some bundlers),
 * 4. a global npm install of the package.
 * A directory counts when `ps` is in it.
 */
export async function getMacOSProcessToolsDirAsync(): Promise<string | null> {
  if (toolsDirCache !== undefined) return toolsDirCache
  const baseDir = dirname(fileURLToPath(import.meta.url))
  const holdsTools = (dir: string) => existsSync(join(dir, 'ps'))
  const local = [
    join(baseDir, TOOLS_REL_DIR),
    join(baseDir, '..', '..', TOOLS_REL_DIR),
    join(baseDir, '..', TOOLS_REL_DIR),
  ].find(holdsTools)
  // The global lookup spawns `npm root -g`, so it runs only when needed.
  const found =
    local ??
    (await getGlobalNpmPathsAsync())
      .map(base => join(base, TOOLS_REL_DIR))
      .find(holdsTools) ??
    null
  if (!found) {
    logForDebugging(
      '[macos-process-tools] vendor/macos-process-tools/bin not found; ps, ' +
        'pgrep, pkill, and killall will not run in the sandbox (run `npm run ' +
        'build:macos-process-tools`)',
      { level: 'warn' },
    )
  }
  toolsDirCache = found
  return found
}

/**
 * The PATH a sandboxed command starts with: the tools' directory, then the
 * PATH it would otherwise inherit, or the system's folders when it would
 * inherit none.
 */
export function pathWithProcessTools(
  toolsDir: string,
  inherited: string | undefined,
): string {
  const rest =
    inherited !== undefined && inherited !== ''
      ? inherited
      : '/usr/bin:/bin:/usr/sbin:/sbin'
  return `${toolsDir}:${rest}`
}
