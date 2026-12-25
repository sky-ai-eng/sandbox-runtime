import * as fs from 'node:fs'
import * as path from 'node:path'

/**
 * As many links as Linux follows on the way to one path. macOS stops after 32,
 * so a deny there can cover more than it has to, and never less.
 */
const MAX_LINKS = 40

/**
 * What `ask` says of `at`. U+FFFD in it stands for itself, or for bytes that
 * are no text: the string made of those names another file or none, so it is
 * refused.
 */
function textOf(ask: typeof fs.readlinkSync, at: string): string {
  const text = ask(at)
  if (text.includes('\uFFFD') && !ask(at, 'buffer').equals(Buffer.from(text))) {
    throw Object.assign(new Error(`EILSEQ: illegal byte sequence, '${at}'`), {
      code: 'EILSEQ',
    })
  }
  return text
}

/**
 * `p` with every symbolic link on the way to it resolved. The real path is
 * the kernel's on every runtime, whatever characters its names hold.
 *
 * Off Windows a backslash is a character of a name like any other, and
 * runtimes differ in what `realpathSync` does with one. So the real path of a
 * name is asked of the file system component by component, split at `/`
 * alone, where the name holds a backslash. Every other name is asked of
 * `realpathSync.native`, since runtimes differ in how they read a link's
 * target too. On Windows `realpathSync` is asked, of `p` as it is.
 *
 * A `.`, `..` or `//` in `p` itself, and a `/` at its end, is folded in text
 * before anything is looked at: `link/..` is the directory that holds the
 * link. In a link's target they are read as the kernel reads them, `..` being
 * the parent of the real directory reached.
 *
 * An error carries the `code` the kernel gave the call that failed, ELOOP
 * past the number of links followed here, and EILSEQ where the way leads
 * through a name that is no text.
 */
export function realPathOf(p: string): string {
  if (process.platform === 'win32') return fs.realpathSync(p)
  // What a relative `p` is resolved against is part of the name.
  const from = path.isAbsolute(p) ? '' : process.cwd()
  const folded = path.resolve(from, p)
  if (!(from + p).includes('\\')) return textOf(fs.realpathSync.native, folded)
  const { real, notThere } = wayTo(folded)
  if (notThere !== undefined) throw notThere
  return real || '/'
}

/**
 * The kernel's way to `folded`, an absolute path with no `.`, `..` or `//` of
 * its own: name by name, split at `/` alone, every link followed. `real` is
 * as far as it leads, '' being the root. `rest` is what it has not come to:
 * nothing, or first the name that is not there, or that `real` lets nobody
 * look for (EACCES), with what the kernel said of it. Whatever else stops the
 * way is thrown. POSIX only.
 *
 * `onLink` is told of each link, before it is followed.
 *
 * `onTurn` is told of each place where the way turns: a link, before it is
 * followed, what a `..` leaves, and the file that stops the way at a `/`, `.`
 * or `..` after it.
 */
export function wayTo(
  folded: string,
  onTurn?: (at: string) => void,
  onLink?: (link: string) => void,
): {
  real: string
  rest: string[]
  notThere?: unknown
} {
  let real = ''
  let links = 0
  const rest = folded.split('/')
  for (let name = rest.shift(); name !== undefined; name = rest.shift()) {
    if (name === '' || name === '.' || name === '..') {
      if (name === '..') onTurn?.(real)
      // Only a directory that can be searched has them: ENOTDIR, EACCES.
      try {
        fs.lstatSync(`${real}/.`)
      } catch (notThere) {
        if ((notThere as NodeJS.ErrnoException).code !== 'EACCES') {
          if (name !== '..') onTurn?.(real)
          throw notThere
        }
        return { real, rest: [name, ...rest], notThere }
      }
      if (name === '..') real = real.slice(0, real.lastIndexOf('/'))
      continue
    }
    const next = `${real}/${name}`
    let isLink: boolean
    try {
      isLink = fs.lstatSync(next).isSymbolicLink()
    } catch (notThere) {
      const { code } = notThere as NodeJS.ErrnoException
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') {
        throw notThere
      }
      return { real, rest: [name, ...rest], notThere }
    }
    if (!isLink) {
      real = next
      continue
    }
    onLink?.(next)
    if (++links > MAX_LINKS) {
      throw Object.assign(
        new Error(
          `ELOOP: too many symbolic links encountered, realpath '${folded}'`,
        ),
        { code: 'ELOOP', syscall: 'realpath', path: folded },
      )
    }
    onTurn?.(next)
    // THREAT: macOS 15 drops a slash at the end if a link is before it. With
    // `a` a link to `b/`, and `b` one to a file, it opens the file at `a`, and
    // a deny on `a` that stopped at the slash would leave that file open.
    // macOS 26 opens nothing there, and the deny then covers more than it has to.
    if (process.platform === 'darwin' && rest.every(left => left === '')) {
      rest.length = 0
    }
    const target = textOf(fs.readlinkSync, next)
    if (target.startsWith('/')) real = ''
    rest.unshift(...target.split('/'))
  }
  return { real, rest }
}
