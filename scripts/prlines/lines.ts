// The counting behind scripts/pr-lines.ts: which bucket a file belongs to,
// which of its lines are comments, and how a unified diff becomes the five
// rows of the pull request template's table. Nothing here runs git.

// ---------------------------------------------------------------------------
// File classes
// ---------------------------------------------------------------------------

export type FileClass = 'code' | 'tests' | 'documentation' | 'generated'

// The rules are a plain table of this repository's layout. The fix for a
// misfiled path is an edit here; `--explain` shows what every changed file was
// classed as. A Rust unit test inside a source file counts as code, because
// a file has one class.
const generatedBases = [
  'package-lock.json',
  'bun.lock',
  'bun.lockb',
  'yarn.lock',
  'pnpm-lock.yaml',
  'Cargo.lock',
]
const generatedSuffixes = ['.min.js', '.min.css', '.snap']
const generatedDirs = ['node_modules', 'dist', 'target', 'third_party']
// Whole paths a tool writes: release-please owns the changelog and its
// manifest.
const generatedPaths = ['CHANGELOG.md', '.github/release-please-manifest.json']

const docExts = ['.md', '.mdx']
const docBases = ['LICENSE', 'NOTICE', 'AUTHORS']

const testDirs = [
  'test',
  'tests',
  'testdata',
  '__tests__',
  '__mocks__',
  'testutil',
]
// The Windows helper's smoke scripts: they run in CI only and hold no product
// behavior.
const testPrefixes = ['vendor/srt-win-src/ci/']
const testSuffixes = ['_test.rs', '_test.py']
const testInfixes = ['.test.', '.spec.']

export function classifyPath(p: string): FileClass {
  const base = baseName(p)
  const ext = extOf(p)

  if (generatedBases.includes(base)) return 'generated'
  if (generatedSuffixes.some(s => base.endsWith(s))) return 'generated'
  if (generatedDirs.some(d => hasSegment(p, d))) return 'generated'
  if (generatedPaths.includes(p)) return 'generated'

  if (p.startsWith('docs/') || hasSegment(p, 'docs')) return 'documentation'
  // A fixture is test data whatever its extension.
  if (testDirs.some(d => hasSegment(p, d))) return 'tests'
  if (testPrefixes.some(d => p.startsWith(d))) return 'tests'
  if (docExts.includes(ext)) return 'documentation'
  if (
    docBases.some(
      b => base === b || base.startsWith(b + '.') || base.startsWith(b + '-'),
    )
  ) {
    return 'documentation'
  }

  // tsconfig.test.json configures the type check and tests nothing.
  if (isTsconfig(base)) return 'code'
  if (testSuffixes.some(s => base.endsWith(s))) return 'tests'
  if (testInfixes.some(s => base.includes(s))) return 'tests'
  if (base.startsWith('test_') && (ext === '.py' || ext === '.rs')) {
    return 'tests'
  }

  return 'code'
}

function isTsconfig(base: string): boolean {
  return /^tsconfig(\..+)?\.json$/.test(base)
}

function hasSegment(p: string, seg: string): boolean {
  return p.split('/').includes(seg)
}

function baseName(p: string): string {
  const i = p.lastIndexOf('/')
  return i >= 0 ? p.slice(i + 1) : p
}

export function extOf(p: string): string {
  const b = baseName(p)
  const i = b.lastIndexOf('.')
  return i > 0 ? b.slice(i) : ''
}

// ---------------------------------------------------------------------------
// Comment detection
// ---------------------------------------------------------------------------

// Each file is scanned from its first byte, because whether a line is a
// comment depends on the state it sits in: the middle line of a block comment,
// a line inside a multi-line string that starts with "//", and a URL in a
// string literal all read the same on their own.
//
// A line is a comment only when it carries no code, so `x = 1 // why` is a
// code line.
//
// The scan follows each language's strings and comments and nothing else of
// its grammar. A shell here-document and a Python docstring are read as
// code, so a line in one that starts with `#` counts as a comment, and so
// does what follows `/*` in an unquoted CSS `url()`.

export type LineKind = 'blank' | 'comment' | 'code'

// What a single quote means in a language: a string delimiter (TypeScript), a
// character literal (Rust, C, Java; in Rust also a lifetime tick), or nothing.
type QuoteMode = 'none' | 'string' | 'char'

export type Lang = {
  name: string
  lineComment: string[]
  blockOpen: string
  blockClose: string
  /** Rust nests block comments. */
  nestedBlock: boolean
  doubleQuote: boolean
  singleQuote: QuoteMode
  /** A double-quoted string can run over several lines. */
  multilineString: boolean
  /** Java's """ text block. */
  tripleQuote: boolean
  /** Rust r"..." and r#"..."#. */
  rawHash: boolean
  /**
   * JavaScript's template literals, with `${}` holding code, and its regular
   * expression literals, where a quote or a comment marker is neither.
   */
  templatesAndRegex: boolean
  /** The braces of JSX's {/* ... *\/} belong to the comment. */
  jsxBraces: boolean
  /** PowerShell @" ... "@ and @' ... '@, closed at the start of a line. */
  hereString: boolean
  /** A C `#include <a/*.h>` line opens no comment. */
  includeLines: boolean
  /** The character that escapes a quote inside a string. */
  escape: string
}

const base: Lang = {
  name: 'none',
  lineComment: [],
  blockOpen: '',
  blockClose: '',
  nestedBlock: false,
  doubleQuote: false,
  singleQuote: 'none',
  multilineString: false,
  tripleQuote: false,
  rawHash: false,
  templatesAndRegex: false,
  jsxBraces: false,
  hereString: false,
  includeLines: false,
  escape: '\\',
}

const slashes = { lineComment: ['//'], blockOpen: '/*', blockClose: '*/' }

const langNone = base
const langJS: Lang = {
  ...base,
  ...slashes,
  name: 'js',
  doubleQuote: true,
  singleQuote: 'string',
  templatesAndRegex: true,
  jsxBraces: true,
}
// tsconfig files: JSON with comments.
const langJSONC: Lang = {
  ...base,
  ...slashes,
  name: 'jsonc',
  doubleQuote: true,
}
const langRust: Lang = {
  ...base,
  ...slashes,
  name: 'rust',
  nestedBlock: true,
  doubleQuote: true,
  singleQuote: 'char',
  multilineString: true,
  rawHash: true,
}
const langC: Lang = {
  ...base,
  ...slashes,
  name: 'c',
  doubleQuote: true,
  singleQuote: 'char',
  includeLines: true,
}
const langJava: Lang = { ...langC, name: 'java', tripleQuote: true }
const langCSS: Lang = {
  ...base,
  name: 'css',
  blockOpen: '/*',
  blockClose: '*/',
  doubleQuote: true,
  singleQuote: 'string',
}
const langHash: Lang = {
  ...base,
  name: 'hash',
  lineComment: ['#'],
  doubleQuote: true,
  singleQuote: 'string',
}
const langPowerShell: Lang = {
  ...base,
  name: 'powershell',
  lineComment: ['#'],
  blockOpen: '<#',
  blockClose: '#>',
  doubleQuote: true,
  singleQuote: 'string',
  multilineString: true,
  hereString: true,
  escape: '`',
}
const langMarkup: Lang = {
  ...base,
  name: 'markup',
  blockOpen: '<!--',
  blockClose: '-->',
}

// An extension that is absent gets langNone, which reports every non-blank
// line as code: right for JSON and other formats with no comment form.
const langByExt: Record<string, Lang> = {
  '.ts': langJS,
  '.tsx': langJS,
  '.js': langJS,
  '.jsx': langJS,
  '.mjs': langJS,
  '.cjs': langJS,
  '.rs': langRust,
  '.c': langC,
  '.h': langC,
  '.java': langJava,
  '.css': langCSS,
  '.sh': langHash,
  '.bash': langHash,
  '.zsh': langHash,
  '.yml': langHash,
  '.yaml': langHash,
  '.toml': langHash,
  '.py': langHash,
  '.ps1': langPowerShell,
  '.psm1': langPowerShell,
  '.html': langMarkup,
  '.xml': langMarkup,
  '.svg': langMarkup,
}

const langByBase: Record<string, Lang> = {
  Dockerfile: langHash,
  Makefile: langHash,
  '.gitignore': langHash,
  '.gitattributes': langHash,
  '.dockerignore': langHash,
  '.prettierignore': langHash,
  '.npmrc': langHash,
  CODEOWNERS: langHash,
}

/** The grammar a path's name implies. */
export function langFor(p: string): Lang {
  const name = baseName(p)
  if (isTsconfig(name)) return langJSONC
  return langByBase[name] ?? langByExt[extOf(p)] ?? langNone
}

/**
 * The grammar for a file whose content is in hand. A file with no known
 * grammar that starts with `#!` is a script: git hooks have no extension.
 */
export function langForContent(p: string, src: string): Lang {
  const l = langFor(p)
  return l.name === 'none' && stripBOM(src).startsWith('#!') ? langHash : l
}

export function hasComments(l: Lang): boolean {
  return l.lineComment.length > 0 || l.blockOpen !== ''
}

function stripBOM(s: string): string {
  return s.startsWith('﻿') ? s.slice(1) : s
}

type ScanState = {
  blockDepth: number
  /** The delimiter that closes an open multi-line string. */
  raw: string
  /** That delimiter closes only at the start of a line. */
  rawAtLineStart: boolean
  /** The escape character inside that string, or '' when it has none. */
  rawEscape: string
  /**
   * One entry per open template literal: -1 while the scan is in its text, and
   * otherwise the depth of braces inside its open `${`.
   */
  templates: number[]
}

/** One LineKind per line of `src`, index 0 for line 1. */
export function scanFile(l: Lang, src: string): LineKind[] {
  const lines = stripBOM(src).split('\n')
  // A trailing newline leaves an empty last element that is no line of the
  // file.
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const st: ScanState = {
    blockDepth: 0,
    raw: '',
    rawAtLineStart: false,
    rawEscape: '',
    templates: [],
  }
  return lines.map((ln, n) => {
    const s = ln.endsWith('\r') ? ln.slice(0, -1) : ln
    // An interpreter line is no code of the file's own language.
    if (n === 0 && s.startsWith('#!')) return 'comment'
    return scanLine(l, s, st)
  })
}

/** Whether a scan of `src` ends inside a comment or a string. */
export function endsOpen(l: Lang, src: string): boolean {
  const st: ScanState = {
    blockDepth: 0,
    raw: '',
    rawAtLineStart: false,
    rawEscape: '',
    templates: [],
  }
  for (const ln of stripBOM(src).split('\n')) {
    scanLine(l, ln.endsWith('\r') ? ln.slice(0, -1) : ln, st)
  }
  return st.blockDepth > 0 || st.raw !== '' || st.templates.length > 0
}

function scanLine(l: Lang, s: string, st: ScanState): LineKind {
  let hasCode = false
  let hasComment = false
  let i = 0

  const inside = st.blockDepth > 0 || st.raw !== '' || st.templates.length > 0
  if (l.includeLines && !inside && s.trimStart().startsWith('#include')) {
    return 'code'
  }

  while (i < s.length) {
    if (st.blockDepth > 0) {
      if (l.nestedBlock && s.startsWith(l.blockOpen, i)) {
        st.blockDepth++
        hasComment = true
        i += l.blockOpen.length
        continue
      }
      if (s.startsWith(l.blockClose, i)) {
        st.blockDepth--
        hasComment = true
        i += l.blockClose.length
        if (l.jsxBraces && st.blockDepth === 0 && s[i] === '}') {
          i++
          const t = st.templates.length - 1
          if (t >= 0 && st.templates[t]! > 0) st.templates[t]!--
        }
        continue
      }
      if (!isSpace(s[i]!)) hasComment = true
      i++
      continue
    }

    if (st.raw !== '') {
      const closes = st.rawAtLineStart
        ? i === 0 && s.startsWith(st.raw)
        : s.startsWith(st.raw, i)
      if (closes) {
        hasCode = true
        i += st.raw.length
        st.raw = ''
        st.rawAtLineStart = false
        st.rawEscape = ''
        continue
      }
      if (st.rawEscape !== '' && s[i] === st.rawEscape) {
        hasCode = true
        i += 2
        continue
      }
      if (!isSpace(s[i]!)) hasCode = true
      i++
      continue
    }

    const top = st.templates.length - 1
    if (top >= 0 && st.templates[top] === -1) {
      // The text of a template literal.
      if (s[i] === '\\') {
        hasCode = true
        i += 2
        continue
      }
      if (s[i] === '`') {
        st.templates.pop()
      } else if (s[i] === '$' && s[i + 1] === '{') {
        st.templates[top] = 0
        i++
      }
      if (!isSpace(s[i]!)) hasCode = true
      i++
      continue
    }

    if (l.lineComment.some(m => s.startsWith(m, i))) {
      hasComment = true
      break
    }
    if (l.jsxBraces && s[i] === '{' && s.startsWith(l.blockOpen, i + 1)) {
      if (top >= 0) st.templates[top]!++
      i++
      continue
    }
    if (l.blockOpen !== '' && s.startsWith(l.blockOpen, i)) {
      st.blockDepth = 1
      hasComment = true
      i += l.blockOpen.length
      continue
    }
    if (
      l.rawHash &&
      (s[i] === 'r' || s[i] === 'b' || s[i] === 'c') &&
      !(i > 0 && isIdentChar(s[i - 1]!))
    ) {
      const raw = rustRawStart(s.slice(i))
      if (raw) {
        st.raw = raw.closer
        hasCode = true
        i += raw.length
        continue
      }
    }
    if (
      l.hereString &&
      s[i] === '@' &&
      (s[i + 1] === '"' || s[i + 1] === "'") &&
      s.slice(i + 2).trim() === ''
    ) {
      st.raw = s[i + 1] + '@'
      st.rawAtLineStart = true
      hasCode = true
      break
    }
    if (l.templatesAndRegex) {
      if (s[i] === '`') {
        st.templates.push(-1)
        hasCode = true
        i++
        continue
      }
      if (top >= 0 && s[i] === '{') {
        st.templates[top]!++
      } else if (top >= 0 && s[i] === '}') {
        // The brace that closes `${` returns the scan to the template's text.
        st.templates[top]!--
      } else if (s[i] === '/' && regexCanStartAt(s, i)) {
        const n = regexLiteralLength(s.slice(i))
        if (n > 0) {
          hasCode = true
          i += n
          continue
        }
      }
    }
    if (l.tripleQuote && s.startsWith('"""', i)) {
      st.raw = '"""'
      st.rawEscape = l.escape
      hasCode = true
      i += 3
      continue
    }
    if (l.doubleQuote && s[i] === '"') {
      hasCode = true
      const n = quotedLength(s.slice(i), '"', l.escape)
      if (n > 0) {
        i += n
        continue
      }
      if (l.multilineString) {
        st.raw = '"'
        st.rawEscape = l.escape
      }
      break
    }
    if (s[i] === "'") {
      if (l.singleQuote === 'string') {
        hasCode = true
        // An unterminated single quote is usually an apostrophe in prose, and
        // takes only itself.
        i += quotedLength(s.slice(i), "'", l.escape) || 1
        continue
      }
      if (l.singleQuote === 'char') {
        const n = charLiteralLength(s.slice(i))
        if (n > 0) {
          hasCode = true
          i += n
          continue
        }
      }
    }
    if (!isSpace(s[i]!)) hasCode = true
    i++
  }

  if (hasCode) return 'code'
  if (hasComment) return 'comment'
  return 'blank'
}

/**
 * The kind of one line with no file around it, for a file whose content could
 * not be read. It goes by the shape of the text, including a leading `*`,
 * which is how formatters continue a block comment.
 */
export function classifyText(l: Lang, s: string): LineKind {
  const t = s.trim()
  if (t === '') return 'blank'
  if (!hasComments(l)) return 'code'
  if (l.lineComment.some(m => t.startsWith(m))) return 'comment'
  if (
    l.blockOpen !== '' &&
    (t.startsWith(l.blockOpen) || t.startsWith(l.blockClose))
  ) {
    return 'comment'
  }
  if (l.blockOpen === '/*' && t.startsWith('*')) return 'comment'
  return 'code'
}

/**
 * The length of the string literal that opens at s[0], or 0 when it does not
 * close on this line.
 */
function quotedLength(s: string, q: string, escape: string): number {
  for (let i = 1; i < s.length; i++) {
    if (s[i] === escape) {
      i++
      continue
    }
    if (s[i] === q) return i + 1
  }
  return 0
}

const regexPrefixChars = '(,=:[!&|?{};+-*%~^'
const regexPrefixWords = new Set([
  'return',
  'typeof',
  'instanceof',
  'case',
  'in',
  'of',
  'delete',
  'void',
  'throw',
  'new',
  'do',
  'else',
  'yield',
  'await',
])

/**
 * Whether a `/` at s[i] can open a regular expression: nothing comes before
 * it on the line, or what does is an operator or a keyword. After a value it
 * is a division.
 */
function regexCanStartAt(s: string, i: number): boolean {
  let j = i - 1
  while (j >= 0 && isSpace(s[j]!)) j--
  if (j < 0) return true
  if (regexPrefixChars.includes(s[j]!)) return true
  if (!isIdentChar(s[j]!)) return false
  let k = j
  while (k >= 0 && isIdentChar(s[k]!)) k--
  return regexPrefixWords.has(s.slice(k + 1, j + 1))
}

/**
 * The length of the regular expression literal at s[0], flags included, or 0
 * when no `/` closes it on this line. A `/` inside a character class does not
 * close it.
 */
function regexLiteralLength(s: string): number {
  let inClass = false
  for (let i = 1; i < s.length; i++) {
    const c = s[i]
    if (c === '\\') i++
    else if (c === '[') inClass = true
    else if (c === ']') inClass = false
    else if (c === '/' && !inClass) {
      let end = i + 1
      while (end < s.length && /[a-z]/.test(s[end]!)) end++
      return end
    }
  }
  return 0
}

/**
 * The length of the character literal at s[0], or 0 when the quote is a Rust
 * lifetime tick. A literal closes within a few characters and a lifetime never
 * closes, so the search is bounded.
 */
function charLiteralLength(s: string): number {
  if (s.length < 3 || s[0] !== "'") return 0
  if (s[1] === '\\') {
    // The character after the backslash is escaped, so the search for the
    // closing quote starts past it.
    for (let j = 3; j < s.length && j < 16; j++) {
      if (s[j] === "'") return j + 1
    }
    return 0
  }
  const size = s.codePointAt(1)! > 0xffff ? 2 : 1
  return s[1 + size] === "'" ? 1 + size + 1 : 0
}

/** Matches r"…", r#"…"#, br#"…"#, and cr#"…"# at s[0]. */
function rustRawStart(s: string): { length: number; closer: string } | null {
  let i = 0
  if (s[i] === 'b' || s[i] === 'c') i++
  if (s[i] !== 'r') return null
  i++
  let hashes = 0
  while (s[i] === '#') {
    hashes++
    i++
  }
  if (s[i] !== '"') return null
  return { length: i + 1, closer: '"' + '#'.repeat(hashes) }
}

function isIdentChar(c: string): boolean {
  return /[A-Za-z0-9_]/.test(c)
}

function isSpace(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\r' || c === '\v' || c === '\f'
}

function isBlankText(s: string): boolean {
  for (const c of s) {
    if (!isSpace(c)) return false
  }
  return true
}

// ---------------------------------------------------------------------------
// Diff parsing
// ---------------------------------------------------------------------------

export type ChangedLine = {
  /** The line's number in the file on its side of the diff. */
  no: number
  text: string
}

export type FileDiff = {
  /** Empty when the file was added. */
  oldPath: string
  /** Empty when the file was deleted. */
  newPath: string
  binary: boolean
  added: ChangedLine[]
  removed: ChangedLine[]
}

/** The name a file is classified under: where a rename ended up. */
export function pathOf(f: FileDiff): string {
  return f.newPath !== '' ? f.newPath : f.oldPath
}

/**
 * Reads `git diff --unified=0` output.
 *
 * A removed line whose content begins with "--" renders as "---…", the same
 * bytes as a file header. Headers appear only before a file's first hunk, so
 * the parser tracks that boundary.
 */
export function parseUnifiedDiff(out: string): FileDiff[] {
  const files: FileDiff[] = []
  let cur: FileDiff | null = null
  let inHunk = false
  let oldLine = 0
  let newLine = 0

  for (const line of out.split('\n')) {
    if (line.startsWith('diff --git ')) {
      if (cur) files.push(cur)
      // A binary file, a rename with no change, a mode change, and an empty
      // new file have no "---" and "+++" lines, so the path starts here.
      const path = gitLinePath(line.slice('diff --git '.length))
      cur = {
        oldPath: path,
        newPath: path,
        binary: false,
        added: [],
        removed: [],
      }
      inHunk = false
    } else if (!cur) {
      // Preamble or a trailing blank line.
    } else if (!inHunk && line.startsWith('--- ')) {
      cur.oldPath = headerPath(line.slice(4))
    } else if (!inHunk && line.startsWith('+++ ')) {
      cur.newPath = headerPath(line.slice(4))
    } else if (
      !inHunk &&
      (line.startsWith('Binary files ') || line.startsWith('GIT binary patch'))
    ) {
      cur.binary = true
    } else if (line.startsWith('@@')) {
      ;[oldLine, newLine] = parseHunkHeader(line)
      inHunk = true
    } else if (!inHunk && line.startsWith('new file mode ')) {
      cur.oldPath = ''
    } else if (!inHunk && line.startsWith('deleted file mode ')) {
      cur.newPath = ''
    } else if (!inHunk && line.startsWith('rename from ')) {
      cur.oldPath = unquotePath(line.slice('rename from '.length))
    } else if (!inHunk && line.startsWith('rename to ')) {
      cur.newPath = unquotePath(line.slice('rename to '.length))
    } else if (!inHunk) {
      // Mode changes and the similarity index.
    } else if (line.startsWith('+')) {
      cur.added.push({ no: newLine, text: line.slice(1) })
      newLine++
    } else if (line.startsWith('-')) {
      cur.removed.push({ no: oldLine, text: line.slice(1) })
      oldLine++
    } else if (line.startsWith('\\')) {
      // "\ No newline at end of file" is a line of neither file.
    } else {
      // Context, which --unified=0 does not emit.
      oldLine++
      newLine++
    }
  }
  if (cur) files.push(cur)
  return files
}

/**
 * The path of a "diff --git a/<path> b/<path>" line whose two paths are the
 * same, or '' when they differ: a rename names its paths on lines of their
 * own.
 */
function gitLinePath(rest: string): string {
  if (rest.startsWith('"')) {
    const m = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/.exec(rest)
    if (!m) return ''
    const a = headerPath(m[1]!)
    return a === headerPath(m[2]!) ? a : ''
  }
  const half = (rest.length - 1) / 2
  const a = rest.slice(0, half)
  const b = rest.slice(half + 1)
  return rest[half] === ' ' &&
    a.startsWith('a/') &&
    b.startsWith('b/') &&
    a.slice(2) === b.slice(2)
    ? a.slice(2)
    : ''
}

const cEscapes: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  '\\': 92,
}

/**
 * Undoes git's quoting of a path: double quotes around it, C escapes, and
 * three-digit octal escapes for other bytes.
 */
function unquotePath(s: string): string {
  if (!s.startsWith('"') || !s.endsWith('"') || s.length < 2) return s
  const bytes: number[] = []
  const body = Buffer.from(s.slice(1, -1), 'utf8')
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== 92) {
      bytes.push(body[i]!)
      continue
    }
    const next = String.fromCharCode(body[++i] ?? 92)
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(body.toString('latin1', i, i + 3), 8))
      i += 2
    } else {
      bytes.push(cEscapes[next] ?? next.charCodeAt(0))
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

/** Strips the a/ or b/ prefix of a diff header path, unquoting it first. */
function headerPath(raw: string): string {
  const s = unquotePath(raw.endsWith('\t') ? raw.slice(0, -1) : raw)
  if (s === '/dev/null') return ''
  if (s.length > 2 && (s.startsWith('a/') || s.startsWith('b/'))) {
    return s.slice(2)
  }
  return s
}

/** The first line number on each side of "@@ -old[,n] +new[,n] @@". */
function parseHunkHeader(line: string): [number, number] {
  const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
  if (!m) throw new Error(`malformed hunk header: ${JSON.stringify(line)}`)
  return [Number(m[1]), Number(m[2])]
}

// ---------------------------------------------------------------------------
// Counting
// ---------------------------------------------------------------------------

export type Pair = { added: number; removed: number }

/** The five rows of the pull request template's table. */
export type Buckets = {
  code: Pair
  tests: Pair
  documentation: Pair
  codeComments: Pair
  testComments: Pair
}

export type FileResult = {
  path: string
  class: FileClass | 'binary'
  excluded: boolean
  buckets: Buckets
  blank: Pair
}

export type Result = {
  buckets: Buckets
  blank: Pair
  generated: Pair
  binaryFiles: number
  fileCount: number
  files: FileResult[]
  warnings: string[]
}

const pair = (): Pair => ({ added: 0, removed: 0 })

export const emptyBuckets = (): Buckets => ({
  code: pair(),
  tests: pair(),
  documentation: pair(),
  codeComments: pair(),
  testComments: pair(),
})

export const isEmpty = (p: Pair): boolean => p.added === 0 && p.removed === 0

/**
 * The bucket one changed line lands in. The buckets are exclusive, in the
 * order documentation > comments > tests > code. Comments outrank tests
 * because the rows answer how much of a diff is prose, and a comment is prose
 * in any file; it is then split by the kind of file it sits in. Blank lines
 * belong to no bucket.
 */
function route(
  b: Buckets,
  blank: Pair,
  cls: FileClass,
  kind: LineKind,
  side: keyof Pair,
): void {
  if (kind === 'blank') blank[side]++
  else if (cls === 'documentation') b.documentation[side]++
  else if (kind === 'comment' && cls === 'tests') b.testComments[side]++
  else if (kind === 'comment') b.codeComments[side]++
  else if (cls === 'tests') b.tests[side]++
  else b.code[side]++
}

/** Reads a file on one side of the diff, or throws. */
export type ReadBlob = (side: 'old' | 'new', path: string) => string

/** Turns a parsed diff into the table. */
export function count(
  files: FileDiff[],
  readBlob: ReadBlob,
  includeGenerated: boolean,
): Result {
  const res: Result = {
    buckets: emptyBuckets(),
    blank: pair(),
    generated: pair(),
    binaryFiles: 0,
    fileCount: 0,
    files: [],
    warnings: [],
  }

  for (const f of files) {
    const path = pathOf(f)
    if (path === '') continue
    res.fileCount++

    const fr: FileResult = {
      path,
      class: 'code',
      excluded: false,
      buckets: emptyBuckets(),
      blank: pair(),
    }

    if (f.binary) {
      res.binaryFiles++
      fr.class = 'binary'
      fr.excluded = true
      res.files.push(fr)
      continue
    }

    let cls = classifyPath(path)
    let lang = langFor(path)

    // A file with no extension is read even though its guessed grammar has no
    // comments: it is usually a script, and only its first line says so.
    const scan =
      cls !== 'documentation' &&
      cls !== 'generated' &&
      (hasComments(lang) || extOf(path) === '')

    let newMask: LineKind[] | null = null
    let oldMask: LineKind[] | null = null
    if (scan && f.added.length > 0 && f.newPath !== '') {
      try {
        const src = readBlob('new', f.newPath)
        lang = langForContent(f.newPath, src)
        newMask = scanFile(lang, src)
      } catch (e) {
        res.warnings.push(
          `${f.newPath}: could not read the new content (${errorText(e)}); added lines are judged by their own text`,
        )
      }
    }
    if (scan && f.removed.length > 0 && f.oldPath !== '') {
      try {
        const src = readBlob('old', f.oldPath)
        oldMask = scanFile(langForContent(f.oldPath, src), src)
      } catch (e) {
        res.warnings.push(
          `${f.oldPath}: could not read the old content (${errorText(e)}); removed lines are judged by their own text`,
        )
      }
    }

    if (cls === 'generated' && !includeGenerated) {
      res.generated.added += f.added.length
      res.generated.removed += f.removed.length
      fr.class = 'generated'
      fr.excluded = true
      fr.buckets.code = { added: f.added.length, removed: f.removed.length }
      res.files.push(fr)
      continue
    }
    if (cls === 'generated') cls = 'code'
    fr.class = cls

    for (const cl of f.added) {
      route(fr.buckets, fr.blank, cls, kindOf(newMask, cl, lang), 'added')
    }
    for (const cl of f.removed) {
      route(fr.buckets, fr.blank, cls, kindOf(oldMask, cl, lang), 'removed')
    }

    for (const k of Object.keys(fr.buckets) as (keyof Buckets)[]) {
      res.buckets[k].added += fr.buckets[k].added
      res.buckets[k].removed += fr.buckets[k].removed
    }
    res.blank.added += fr.blank.added
    res.blank.removed += fr.blank.removed
    res.files.push(fr)
  }
  return res
}

/**
 * The whole-file scan's answer for a line, or the line's own text when the
 * file could not be read. Blankness always comes from the diff.
 */
function kindOf(mask: LineKind[] | null, cl: ChangedLine, l: Lang): LineKind {
  if (isBlankText(cl.text)) return 'blank'
  return mask?.[cl.no - 1] ?? classifyText(l, cl.text)
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

/** The markdown table, in the widths of the template's own placeholder. */
export function renderTable(b: Buckets): string {
  const rows: [string, Pair][] = [
    ['Code', b.code],
    ['Tests', b.tests],
    ['Documentation', b.documentation],
    ['Code comments', b.codeComments],
    ['Test comments', b.testComments],
  ]
  const kindW = 'Documentation'.length
  const addW = Math.max(5, ...rows.map(([, p]) => String(p.added).length))
  const remW = Math.max(7, ...rows.map(([, p]) => String(p.removed).length))

  const out = [
    `| ${'Kind'.padEnd(kindW)} | ${'Added'.padEnd(addW)} | ${'Removed'.padEnd(remW)} |`,
    `| ${'-'.repeat(kindW)} | ${'-'.repeat(addW)} | ${'-'.repeat(remW)} |`,
  ]
  for (const [name, p] of rows) {
    out.push(
      `| ${name.padEnd(kindW)} | ${String(p.added).padStart(addW)} | ${String(p.removed).padStart(remW)} |`,
    )
  }
  return out.join('\n') + '\n'
}
