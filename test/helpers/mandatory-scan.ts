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

/**
 * Holds the listings of the Linux scan for protected paths that `held`
 * names until `release()`, which comes back once they have: a listing a scan
 * gave up on is waited for by the next scan of that directory, so a test
 * must not leave one out. `listed` counts the listings asked for, by
 * directory.
 */
export function holdScanListings(held: (dir: string) => boolean = () => true): {
  listed: Map<string, number>
  release(): Promise<void>
  restore(): void
} {
  let open = (): void => {}
  const gate = new Promise<void>(resolve => {
    open = resolve
  })
  const listed = new Map<string, number>()
  const out = new Set<Promise<void>>()
  const scanning = beforeEachScanListing(dir => {
    listed.set(dir, (listed.get(dir) ?? 0) + 1)
    if (!held(dir)) return
    const waiting = gate.then(() => {
      out.delete(waiting)
    })
    out.add(waiting)
    return waiting
  })
  return {
    listed,
    release: async () => {
      open()
      await Promise.all(out)
      // The listings themselves, and what waited for them.
      await new Promise(resolve => setTimeout(resolve, 50))
    },
    restore: scanning.restore,
  }
}

/**
 * Has the Linux scan for protected paths list every directory without the
 * types of its entries, as some file systems do (some NFS and FUSE mounts,
 * XFS with ftype=0): every `is…()` of such an entry answers false.
 */
export function listScanWithoutTypes(): { restore(): void } {
  const readdir = fs.promises.readdir
  const no = (): boolean => false
  const spy = spyOn(fs.promises, 'readdir').mockImplementation((async (
    ...args: Parameters<typeof fs.promises.readdir>
  ) => {
    const entries = (await readdir(...args)) as unknown as fs.Dirent[]
    return entries.map(entry => ({
      name: entry.name,
      parentPath: entry.parentPath,
      isFile: no,
      isDirectory: no,
      isSymbolicLink: no,
      isFIFO: no,
      isSocket: no,
      isCharacterDevice: no,
      isBlockDevice: no,
    }))
  }) as unknown as typeof fs.promises.readdir)
  return { restore: () => spy.mockRestore() }
}
