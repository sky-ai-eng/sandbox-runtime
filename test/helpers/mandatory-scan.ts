import { spyOn } from 'bun:test'
import fs, { mkdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Puts more directories into `cwd` than the macOS scan for protected paths
 * reads (3,000), so that a profile wrapped there protects by pattern, as it
 * does for any working directory too large to scan. Returns the directory
 * that holds them.
 */
export function floodPastMacScan(cwd: string): string {
  const flood = join(cwd, 'flood')
  mkdirSync(flood)
  for (let i = 0; i <= 3_000; i++) mkdirSync(join(flood, `${i}`))
  return flood
}

/**
 * Runs `before` ahead of each directory the Linux scan for protected paths
 * lists, and waits for it: the scan starts with the working directory, and
 * is the one part of a wrap that lists through `fs.promises`. A test uses it
 * to count scans, to make one take long, to hold one until told, or to
 * change the disk while one runs.
 */
export function beforeEachScanListing(
  before: (dir: string) => void | Promise<void>,
): { restore(): void } {
  const readdir = fs.promises.readdir
  const spy = spyOn(fs.promises, 'readdir').mockImplementation((async (
    ...args: Parameters<typeof fs.promises.readdir>
  ) => {
    await before(String(args[0]))
    return readdir(...args)
  }) as typeof fs.promises.readdir)
  return { restore: () => spy.mockRestore() }
}
