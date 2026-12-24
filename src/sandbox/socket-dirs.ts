import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** The longest path a socket can have on macOS, in bytes. Linux allows 107. */
const LONGEST_SOCKET_PATH = 103

/** The longest of what follows the temp directory in such a path. */
const LONGEST_REST = '/srt-bridge-XXXXXX/socks.sock'.length

/** A path that holds none of the characters socat reads as part of an
 * address, such as a comma, a colon, or a quote. */
const PLAIN_PATH = /^\/[\p{L}\p{N}./@+_-]*$/u

const dirs = new Set<string>()

/**
 * A new directory for sockets, which only this user can enter. In `/tmp` where
 * `TMPDIR` is too long for a socket, or no socat address can name it.
 */
export function makeSocketDir(prefix: string): string {
  const temp = tmpdir()
  const usable =
    PLAIN_PATH.test(temp) &&
    Buffer.byteLength(temp) + LONGEST_REST <= LONGEST_SOCKET_PATH
  const dir = mkdtempSync(join(usable ? temp : '/tmp', prefix))
  dirs.add(dir)
  return dir
}

/** Removes a directory of {@link makeSocketDir}, and what is in it. Best
 * effort: it runs in 'exit' handlers. */
export function removeSocketDir(dir: string): void {
  dirs.delete(dir)
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // Left behind, with nothing listening in it.
  }
}

/**
 * The directories there are now, which no command may write.
 *
 * THREAT: a proxy outside the sandbox connects to these sockets by their
 * paths. A command that may write the temp directory could put a link to
 * another socket of the host in the place of one, and talk to that.
 */
export function socketDirs(): string[] {
  return [...dirs]
}
