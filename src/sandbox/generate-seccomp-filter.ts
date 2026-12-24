import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as fs from 'node:fs'
import { exec, execSync } from 'node:child_process'
import { homedir } from 'node:os'
import { logForDebugging } from '../utils/debug.js'
import { getPlatform } from '../utils/platform.js'
import { quote } from '../utils/shell-quote.js'
import {
  findHostProgram,
  refusedNpm,
  searchPathForNpm,
} from './host-programs.js'

// Cache for path lookups (key: explicit path or empty string, value: resolved path or null).
// A path that took npm to find is not kept: see globalNpmPaths.
const applySeccompPathCache = new Map<string, string | null>()

// What npm answered, by the npm and the PATH it was asked with (NpmQuestion's
// key). Both change with what commands may write: the npm asked before that is
// known, or under another configuration, can be another one, with another root.
const globalNpmPaths = new Map<string, string[]>()
const pendingGlobalNpmPaths = new Map<string, Promise<string[]>>()

const NPM_ROOT_TIMEOUT_MS = 5000

interface NpmQuestion {
  command: string
  options: { cwd?: string; env?: NodeJS.ProcessEnv }
  key: string
}

/**
 * The shell command that asks npm for its global root, and what to run it
 * with. Undefined where there is no npm but one a sandboxed command could have
 * put on `PATH`.
 *
 * THREAT: npm is a script whose interpreter is looked for on `PATH` too, and
 * the npm of a version manager reads which npm to run from the directory it
 * starts in. A command could have written both in the project.
 */
function npmRootCommand(): NpmQuestion | undefined {
  if (getPlatform() === 'windows') {
    return { command: 'npm root -g', options: {}, key: '' }
  }
  const npm = findHostProgram('npm')
  if (npm === null) return undefined
  const PATH = searchPathForNpm()
  return {
    command: quote([npm, 'root', '-g']),
    options: { cwd: '/', env: { ...process.env, PATH } },
    key: `${npm}:${PATH}`,
  }
}

/**
 * Get paths to check for globally installed @sky-ai-eng/sandbox-runtime package.
 * This is used as a fallback when the binaries aren't bundled (e.g., native builds).
 *
 * Blocks the event loop on `npm root -g` (~100 ms) the first time it is
 * called in a process unless {@link getGlobalNpmPathsAsync} has already
 * filled the cache; initialize() goes through the async variant.
 */
export function getGlobalNpmPaths(): string[] {
  const npm = npmRootCommand()
  if (!npm) return buildGlobalNpmPaths(undefined)
  const cached = globalNpmPaths.get(npm.key)
  if (cached) return cached

  let npmRoot: string | undefined
  try {
    npmRoot = execSync(npm.command, {
      ...npm.options,
      encoding: 'utf8',
      timeout: NPM_ROOT_TIMEOUT_MS,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
  } catch {
    // npm not available or failed
  }
  const paths = buildGlobalNpmPaths(npmRoot)
  globalNpmPaths.set(npm.key, paths)
  return paths
}

/**
 * Async variant of {@link getGlobalNpmPaths}: runs `npm root -g` without
 * blocking the event loop and shares the same per-process cache, so a
 * later sync call returns immediately. Never rejects — a failed or
 * timed-out npm yields just the static fallback locations, as the sync
 * variant does.
 */
export function getGlobalNpmPathsAsync(): Promise<string[]> {
  const npm = npmRootCommand()
  if (!npm) return Promise.resolve(buildGlobalNpmPaths(undefined))
  const known = globalNpmPaths.get(npm.key)
  if (known) return Promise.resolve(known)
  const asked = pendingGlobalNpmPaths.get(npm.key)
  if (asked) return asked

  const pending = new Promise<string | undefined>(resolve => {
    try {
      const child = exec(
        npm.command,
        { ...npm.options, encoding: 'utf8', timeout: NPM_ROOT_TIMEOUT_MS },
        (err, stdout) => resolve(err ? undefined : stdout),
      )
      // Match execSync's closed stdin: npm never waits on it.
      child.stdin?.end()
    } catch {
      resolve(undefined)
    }
  }).then(npmRoot => {
    // A sync call that ran while npm was in flight already filled the cache;
    // keep its array so every caller sees the same one.
    const paths = globalNpmPaths.get(npm.key) ?? buildGlobalNpmPaths(npmRoot)
    globalNpmPaths.set(npm.key, paths)
    pendingGlobalNpmPaths.delete(npm.key)
    return paths
  })
  pendingGlobalNpmPaths.set(npm.key, pending)
  return pending
}

function buildGlobalNpmPaths(npmRootOutput: string | undefined): string[] {
  const paths: string[] = []

  // The actual global npm root, when npm answered
  const npmRoot = npmRootOutput?.trim()
  if (npmRoot) {
    paths.push(join(npmRoot, '@sky-ai-eng', 'sandbox-runtime'))
  }

  // Common global npm locations as fallbacks
  const home = homedir()
  paths.push(
    // npm global (Linux/macOS)
    join('/usr', 'lib', 'node_modules', '@sky-ai-eng', 'sandbox-runtime'),
    join(
      '/usr',
      'local',
      'lib',
      'node_modules',
      '@sky-ai-eng',
      'sandbox-runtime',
    ),
    // npm global with prefix (common on macOS with homebrew)
    join(
      '/opt',
      'homebrew',
      'lib',
      'node_modules',
      '@sky-ai-eng',
      'sandbox-runtime',
    ),
    // User-local npm global
    join(home, '.npm', 'lib', 'node_modules', '@sky-ai-eng', 'sandbox-runtime'),
    join(
      home,
      '.npm-global',
      'lib',
      'node_modules',
      '@sky-ai-eng',
      'sandbox-runtime',
    ),
  )

  return paths
}

/**
 * Map Node.js process.arch to our vendor directory architecture names
 * Returns null for unsupported architectures
 */
function getVendorArchitecture(): string | null {
  const arch = process.arch
  switch (arch) {
    case 'x64':
      return 'x64'
    case 'arm64':
      return 'arm64'
    case 'ia32':
      // ia32 multiplexes every socket operation through socketcall(), whose
      // sub-function argument the filter cannot inspect, so AF_UNIX is not
      // blockable there. vendor/seccomp-src/seccomp-unix-block.c carries what
      // supporting it would take.
      logForDebugging(
        `[SeccompFilter] 32-bit x86 (ia32) is not currently supported due to missing socketcall() syscall blocking. ` +
          `The current seccomp filter only blocks socket(AF_UNIX, ...), but on 32-bit x86, socketcall() can be used to bypass this.`,
        { level: 'error' },
      )
      return null
    default:
      logForDebugging(
        `[SeccompFilter] Unsupported architecture: ${arch}. Only x64 and arm64 are supported.`,
      )
      return null
  }
}

/**
 * Get local paths to check for seccomp files (bundled or package installs).
 */
function getLocalSeccompPaths(filename: string): string[] {
  const arch = getVendorArchitecture()
  if (!arch) return []

  const baseDir = dirname(fileURLToPath(import.meta.url))
  const relativePath = join('vendor', 'seccomp', arch, filename)

  return [
    join(baseDir, relativePath), // bundled: same directory as bundle (e.g., when bundled into claude-cli)
    join(baseDir, '..', '..', relativePath), // package root: vendor/seccomp/...
    join(baseDir, '..', relativePath), // dist: dist/vendor/seccomp/...
  ]
}

/**
 * Get the path to the apply-seccomp binary from the vendor directory
 * Returns the path if it exists, null otherwise
 *
 * Pre-built apply-seccomp binaries are organized by architecture:
 * - vendor/seccomp/{x64,arm64}/apply-seccomp
 *
 * Tries multiple paths for resilience:
 * 0. Explicit path provided via parameter (checked first if provided)
 * 1. vendor/seccomp/{arch}/apply-seccomp (bundled - when bundled into consuming packages)
 * 2. ../../vendor/seccomp/{arch}/apply-seccomp (package root - standard npm installs)
 * 3. ../vendor/seccomp/{arch}/apply-seccomp (dist/vendor - for bundlers)
 * 4. Global npm install (if seccompBinaryPath not provided) - for native builds
 *
 * @param seccompBinaryPath - Optional explicit path to the apply-seccomp binary. If provided
 *   and exists, it will be used. If not provided, falls back to searching local paths and
 *   then global npm install (for native builds where vendor directory isn't bundled).
 */
export function getApplySeccompBinaryPath(
  seccompBinaryPath?: string,
): string | null {
  const cacheKey = seccompBinaryPath ?? ''
  if (applySeccompPathCache.has(cacheKey)) {
    return applySeccompPathCache.get(cacheKey)!
  }

  const local = findLocalApplySeccompPath(seccompBinaryPath)
  if (local === undefined)
    return findGlobalApplySeccompPath(getGlobalNpmPaths())
  applySeccompPathCache.set(cacheKey, local)
  return local
}

/**
 * Async variant of {@link getApplySeccompBinaryPath}: same lookup order and
 * shared cache, but the global-npm fallback resolves `npm root -g` without
 * blocking the event loop. Resolving once through here (as
 * checkDependenciesAsync does) makes later sync calls cache hits.
 */
export async function getApplySeccompBinaryPathAsync(
  seccompBinaryPath?: string,
): Promise<string | null> {
  const cacheKey = seccompBinaryPath ?? ''
  if (applySeccompPathCache.has(cacheKey)) {
    return applySeccompPathCache.get(cacheKey)!
  }

  const local = findLocalApplySeccompPath(seccompBinaryPath)
  if (local === undefined) {
    return findGlobalApplySeccompPath(await getGlobalNpmPathsAsync())
  }
  applySeccompPathCache.set(cacheKey, local)
  return local
}

/**
 * Why there is no helper, where the npm that may know of one was not asked, or
 * had no `node` to answer with, for fear of what a command wrote. Null where
 * the helper is found, and where there is no npm, or no helper for this
 * architecture.
 *
 * THREAT: without the helper a command can open the host's Unix sockets. A
 * configuration that lets it write npm must not be what takes the helper away.
 */
export function applySeccompRefusal(seccompBinaryPath?: string): string | null {
  if (getApplySeccompBinaryPath(seccompBinaryPath) !== null) return null
  const refused = refusedNpm()
  if (refused === null || getVendorArchitecture() === null) return null
  return (
    `apply-seccomp, which blocks Unix sockets, was not found, and npm could ` +
    `not be asked for it, because a sandboxed command can write ${refused}: ` +
    `set seccomp.applyPath to it, or network.allowAllUnixSockets to do ` +
    `without it`
  )
}

/**
 * Explicit path, then bundled/package locations. Returns the path when
 * found, null when there is nothing to look for (unsupported architecture),
 * or undefined to fall through to the global npm install.
 */
function findLocalApplySeccompPath(
  seccompBinaryPath?: string,
): string | null | undefined {
  // Check explicit path first (highest priority)
  if (seccompBinaryPath) {
    if (fs.existsSync(seccompBinaryPath)) {
      logForDebugging(
        `[SeccompFilter] Using apply-seccomp binary from explicit path: ${seccompBinaryPath}`,
      )
      return seccompBinaryPath
    }
    logForDebugging(
      `[SeccompFilter] Explicit path provided but file not found: ${seccompBinaryPath}`,
    )
  }

  const arch = getVendorArchitecture()
  if (!arch) {
    logForDebugging(
      `[SeccompFilter] Cannot find apply-seccomp binary: unsupported architecture ${process.arch}`,
    )
    return null
  }

  logForDebugging(
    `[SeccompFilter] Looking for apply-seccomp binary for architecture: ${arch}`,
  )

  // Check local paths first (bundled or package install)
  for (const binaryPath of getLocalSeccompPaths('apply-seccomp')) {
    if (fs.existsSync(binaryPath)) {
      logForDebugging(
        `[SeccompFilter] Found apply-seccomp binary: ${binaryPath} (${arch})`,
      )
      return binaryPath
    }
  }

  return undefined
}

/**
 * Fallback: check global npm install (for native builds without bundled vendor)
 */
function findGlobalApplySeccompPath(globalBases: string[]): string | null {
  const arch = getVendorArchitecture()
  if (!arch) return null

  for (const globalBase of globalBases) {
    const binaryPath = join(
      globalBase,
      'vendor',
      'seccomp',
      arch,
      'apply-seccomp',
    )
    if (fs.existsSync(binaryPath)) {
      logForDebugging(
        `[SeccompFilter] Found apply-seccomp binary in global install: ${binaryPath} (${arch})`,
      )
      return binaryPath
    }
  }

  logForDebugging(
    `[SeccompFilter] apply-seccomp binary not found in any expected location (${arch})`,
  )
  return null
}
