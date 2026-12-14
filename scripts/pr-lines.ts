// Counts the lines a pull request changes, split into the Code / Tests /
// Documentation / Code comments / Test comments rows that
// .github/pull_request_template.md asks for, and prints them as a markdown
// table to paste into it.
//
//   npm run pr-lines                       # HEAD against the resolved base
//   npm run --silent pr-lines | pbcopy     # the table only; the rest is on stderr
//   npm run pr-lines -- --worktree         # include uncommitted tracked changes
//   npm run pr-lines -- --base origin/x    # stacked on another branch
//   npm run pr-lines -- --explain          # how each file was bucketed
//   npm run pr-lines -- --json             # machine-readable
//   npm run pr-lines -- --help             # every flag
//
// The counts come from the diff GitHub shows under "Files changed": head
// against the merge base of head and the pull request's base branch. Diffing
// against the base branch's tip would also count every commit that landed on
// it after this branch was cut.
//
// The base is the first of these that answers:
//
//   1. --base
//   2. the pull request for this branch, read with gh when it is installed
//   3. git config branch.<name>.prBase, for a stacked branch with no pull
//      request yet
//   4. the repository's default branch

import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import {
  type Pair,
  type Result,
  count,
  isEmpty,
  parseUnifiedDiff,
  renderTable,
} from './prlines/lines.js'

type Options = {
  base: string
  head: string
  remote: string
  worktree: boolean
  noFetch: boolean
  noGH: boolean
  includeGenerated: boolean
  json: boolean
  explain: boolean
}

const usage = `Count a pull request's changed lines by kind, for the template's table.

Flags:
  --base <ref>          base ref to diff from (skips base resolution)
  --head <ref>          head ref to diff to (default HEAD)
  --remote <name>       remote holding the base branch (default: origin, or the only remote)
  --worktree            compare the working tree, tracked files only, in place of a commit
  --no-fetch            do not refresh the base's remote-tracking ref
  --no-gh               do not ask gh for the pull request or the default branch
  --include-generated   count lock files and generated files as Code
  --json                print JSON in place of the markdown table
  --explain             print the per-file breakdown to stderr
`

class UsageError extends Error {}

function parseArgs(argv: string[]): Options | 'help' {
  const o: Options = {
    base: '',
    head: 'HEAD',
    remote: '',
    worktree: false,
    noFetch: false,
    noGH: false,
    includeGenerated: false,
    json: false,
    explain: false,
  }
  const flags: Record<string, keyof Options> = {
    '--worktree': 'worktree',
    '--no-fetch': 'noFetch',
    '--no-gh': 'noGH',
    '--include-generated': 'includeGenerated',
    '--json': 'json',
    '--explain': 'explain',
  }
  const values: Record<string, 'base' | 'head' | 'remote'> = {
    '--base': 'base',
    '--head': 'head',
    '--remote': 'remote',
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--help' || arg === '-h') return 'help'
    const eq = arg.indexOf('=')
    const name = eq >= 0 ? arg.slice(0, eq) : arg
    const flag = flags[name]
    const value = values[name]
    if (flag && eq < 0) {
      ;(o[flag] as boolean) = true
    } else if (value) {
      const v = eq >= 0 ? arg.slice(eq + 1) : argv[++i]
      if (v === undefined || v === '') {
        throw new UsageError(`${name} needs a value`)
      }
      o[value] = v
    } else {
      throw new UsageError(`unknown argument ${JSON.stringify(arg)}`)
    }
  }
  return o
}

// ---------------------------------------------------------------------------
// git and gh
// ---------------------------------------------------------------------------

function runCommand(
  cwd: string | undefined,
  timeoutSec: number,
  name: string,
  args: string[],
): string {
  const r = spawnSync(name, args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutSec * 1000,
    maxBuffer: 1024 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const what = `${name} ${args.join(' ')}`
  if (r.error) {
    const timedOut = (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT'
    throw new Error(
      timedOut
        ? `${what}: timed out after ${timeoutSec}s`
        : `${what}: ${r.error.message}`,
    )
  }
  if (r.status !== 0) {
    const msg = r.stderr.trim()
    throw new Error(`${what}: ${msg !== '' ? msg : `exit status ${r.status}`}`)
  }
  return r.stdout
}

function hasCommand(name: string): boolean {
  const r = spawnSync(name, ['--version'], { stdio: 'ignore' })
  return !r.error
}

class Repo {
  constructor(readonly root: string) {}

  static open(): Repo {
    try {
      return new Repo(
        runCommand(undefined, 15, 'git', [
          'rev-parse',
          '--show-toplevel',
        ]).trim(),
      )
    } catch (e) {
      throw new Error(`not inside a git work tree: ${text(e)}`)
    }
  }

  git(args: string[], timeoutSec = 60): string {
    return runCommand(this.root, timeoutSec, 'git', args)
  }

  /** Whether a git command succeeds, for probes whose failure is an answer. */
  ok(args: string[]): boolean {
    try {
      this.git(args)
      return true
    } catch {
      return false
    }
  }

  isCommit(ref: string): boolean {
    return this.ok(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
  }

  remoteRef(remote: string, branch: string): string | null {
    const ref = `${remote}/${branch}`
    return this.isCommit(ref) ? ref : null
  }

  remotes(): string[] {
    return this.git(['remote'])
      .split('\n')
      .map(l => l.trim())
      .filter(l => l !== '')
  }

  /** The requested remote, else origin, else the only remote. */
  resolveRemote(requested: string): string {
    const remotes = this.remotes()
    if (requested !== '') {
      if (remotes.includes(requested)) return requested
      throw new Error(
        `no remote named ${JSON.stringify(requested)} (have: ${remotes.join(', ')})`,
      )
    }
    if (remotes.includes('origin')) return 'origin'
    if (remotes.length === 1) return remotes[0]!
    if (remotes.length === 0) {
      throw new Error('this clone has no remotes; pass --base with a local ref')
    }
    throw new Error(
      `several remotes and none named origin (${remotes.join(', ')}); pass --remote`,
    )
  }

  currentBranch(): string {
    try {
      return this.git(['symbolic-ref', '--quiet', '--short', 'HEAD']).trim()
    } catch {
      return '' // detached HEAD
    }
  }

  /**
   * The local branch a head ref names, which the pull request and prBase
   * lookups key on. Empty for a detached HEAD, a sha, a remote-tracking ref,
   * or a revision expression: none names a branch to look up, so base
   * resolution falls through to the default branch.
   */
  branchForRef(ref: string): string {
    if (ref === '' || ref === 'HEAD') return this.currentBranch()
    return this.ok(['show-ref', '--verify', '--quiet', `refs/heads/${ref}`])
      ? ref
      : ''
  }

  resolveCommit(rev: string): string {
    return this.git(['rev-parse', '--verify', `${rev}^{commit}`]).trim()
  }

  describe(rev: string): string {
    try {
      return this.git([
        'show',
        '--no-patch',
        '--format=%h %ad %s',
        '--date=short',
        rev,
      ]).trim()
    } catch {
      return rev
    }
  }

  isDirty(): boolean {
    try {
      return (
        this.git(['status', '--porcelain', '--untracked-files=no']).trim() !==
        ''
      )
    } catch {
      return false
    }
  }

  /**
   * Refreshes the base's remote-tracking ref. With a stale one, a branch cut
   * from a commit this clone has not seen on the base gets an older merge
   * base, and the diff takes in other people's work.
   */
  fetchBase(ref: string): void {
    const remote = this.remotes().find(
      name =>
        ref.startsWith(`${name}/`) &&
        this.ok(['show-ref', '--verify', '--quiet', `refs/remotes/${ref}`]),
    )
    if (remote === undefined) return // a local ref or a sha
    this.git(
      ['fetch', '--quiet', '--no-tags', remote, ref.slice(remote.length + 1)],
      30,
    )
  }

  /** The commit GitHub's "Files changed" view diffs from. */
  mergeBase(base: string, head: string): { commit: string; count: number } {
    let out: string
    try {
      out = this.git(['merge-base', '--all', base, head])
    } catch (e) {
      throw new Error(
        `no common ancestor between ${base} and ${head}: ${text(e)}`,
      )
    }
    const bases = out
      .split('\n')
      .map(l => l.trim())
      .filter(l => l !== '')
    if (bases.length === 0) {
      throw new Error(`no common ancestor between ${base} and ${head}`)
    }
    return { commit: bases[0]!, count: bases.length }
  }

  /**
   * The comparison the counts are built from. The settings a user's git
   * config most often changes are fixed on the command line, so two people
   * get the same table from the same commits.
   */
  diff(from: string, to: string): string {
    const args = [
      '-c',
      'core.quotepath=false',
      '-c',
      'diff.renameLimit=1000',
      'diff',
      '--unified=0',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      '--find-renames',
      '--submodule=short',
      '--ignore-submodules=none',
      '--diff-algorithm=myers',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      from,
    ]
    if (to !== '') args.push(to)
    // A ref that is also a path is read as the ref.
    args.push('--')
    return this.git(args, 120)
  }

  /**
   * A file at a revision, or in the working tree when rev is empty. A
   * symbolic link's content is its target, as git stores it.
   */
  blob(rev: string, path: string): string {
    if (rev === '') {
      const file = join(this.root, path)
      return lstatSync(file).isSymbolicLink()
        ? readlinkSync(file)
        : readFileSync(file, 'utf8')
    }
    return this.git(['show', `${rev}:${path}`], 30)
  }
}

type PullRequest = {
  number: number
  baseRefName: string
  state: string
  isCrossRepository: boolean
}

/**
 * The pull request for a branch, or null when there is none or gh is not
 * installed. The branch is named, because gh's default is the checked-out one.
 */
function lookupPullRequest(r: Repo, branch: string): PullRequest | null {
  if (!hasCommand('gh')) return null
  let out: string
  try {
    out = runCommand(r.root, 20, 'gh', [
      'pr',
      'view',
      branch,
      '--json',
      'number,baseRefName,state,isCrossRepository',
    ])
  } catch (e) {
    const msg = text(e)
    if (
      msg.includes('no pull requests found') ||
      msg.includes('no open pull requests')
    ) {
      return null
    }
    throw e
  }
  const pr = JSON.parse(out) as PullRequest
  return pr.baseRefName ? pr : null
}

function ghDefaultBranch(r: Repo): string {
  if (!hasCommand('gh')) return ''
  try {
    return runCommand(r.root, 20, 'gh', [
      'repo',
      'view',
      '--json',
      'defaultBranchRef',
      '--jq',
      '.defaultBranchRef.name',
    ]).trim()
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------------------
// Base resolution
// ---------------------------------------------------------------------------

type BaseRef = {
  /** A ref this clone can resolve, such as "origin/main". */
  ref: string
  /** How it was chosen, for the run header. */
  source: string
}

function resolveBase(
  r: Repo,
  o: Options,
  branch: string,
  warns: string[],
): BaseRef {
  if (o.base !== '') {
    if (!r.isCommit(o.base)) {
      throw new Error(
        `--base ${JSON.stringify(o.base)} does not resolve to a commit`,
      )
    }
    return { ref: o.base, source: '--base' }
  }

  let configured = ''
  if (branch !== '') {
    try {
      configured = r.git(['config', '--get', `branch.${branch}.prBase`]).trim()
    } catch {
      // Not set.
    }
  }

  if (branch !== '' && !o.noGH) {
    let pr: PullRequest | null = null
    try {
      pr = lookupPullRequest(r, branch)
    } catch (e) {
      warns.push(`gh pull request lookup failed (${text(e)}); falling back`)
    }
    if (pr) {
      const ref = r.remoteRef(o.remote, pr.baseRefName)
      if (ref === null) {
        warns.push(
          `PR #${pr.number} bases on ${JSON.stringify(pr.baseRefName)}, which this clone has no ref for; falling back`,
        )
      } else {
        if (pr.isCrossRepository) {
          warns.push(
            `PR #${pr.number} is from a fork; ${ref} is this clone's copy of the base branch and may differ from the pull request's. Pass --base if the counts look wrong`,
          )
        }
        if (configured !== '' && configured !== ref) {
          warns.push(
            `branch.${branch}.prBase is ${JSON.stringify(configured)} but PR #${pr.number} bases on ${JSON.stringify(ref)}; using the pull request`,
          )
        }
        const source =
          pr.state !== '' && pr.state !== 'OPEN'
            ? `PR #${pr.number} (${pr.state.toLowerCase()})`
            : `open PR #${pr.number}`
        return { ref, source }
      }
    }
  }

  if (configured !== '') {
    if (!r.isCommit(configured)) {
      throw new Error(
        `branch.${branch}.prBase is ${JSON.stringify(configured)}, which does not resolve to a commit`,
      )
    }
    return { ref: configured, source: `branch.${branch}.prBase` }
  }

  return defaultBranch(r, o)
}

/**
 * The fallback base. refs/remotes/<remote>/HEAD is the only local answer, and
 * many clones do not have it set, so conventional names are probed last. Two
 * candidates are an error: the tool does not pick between them.
 */
function defaultBranch(r: Repo, o: Options): BaseRef {
  try {
    const ref = r
      .git([
        'symbolic-ref',
        '--quiet',
        '--short',
        `refs/remotes/${o.remote}/HEAD`,
      ])
      .trim()
    if (ref !== '') {
      return {
        ref,
        source: `default branch via refs/remotes/${o.remote}/HEAD`,
      }
    }
  } catch {
    // Not set.
  }

  if (!o.noGH) {
    const name = ghDefaultBranch(r)
    const ref = name !== '' ? r.remoteRef(o.remote, name) : null
    if (ref !== null) {
      return {
        ref,
        source: `default branch via gh (run \`git remote set-head ${o.remote} -a\` to cache it)`,
      }
    }
  }

  const found = ['main', 'master', 'trunk', 'develop']
    .map(name => r.remoteRef(o.remote, name))
    .filter((ref): ref is string => ref !== null)
  if (found.length === 1) {
    return {
      ref: found[0]!,
      source: 'only conventional default branch present',
    }
  }
  if (found.length === 0) {
    throw new Error(
      `cannot determine the base branch: ${o.remote} has no HEAD and no conventional default branch; pass --base`,
    )
  }
  throw new Error(
    `cannot determine the base branch: ${o.remote} has several candidates (${found.join(', ')}); run \`git remote set-head ${o.remote} -a\` or pass --base`,
  )
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

const show = (p: Pair): string => `+${p.added}/-${p.removed}`

const short = (sha: string): string => sha.slice(0, 12)

function printHeader(
  r: Repo,
  base: BaseRef,
  mergeBase: string,
  headCommit: string,
  headLabel: string,
  res: Result,
  o: Options,
): void {
  const head = o.worktree ? `${headLabel} + working tree` : headLabel
  const excluded: string[] = []
  if (!isEmpty(res.generated)) excluded.push(`generated ${show(res.generated)}`)
  if (res.binaryFiles > 0) excluded.push(`${res.binaryFiles} binary file(s)`)
  if (!isEmpty(res.blank)) excluded.push(`blank ${show(res.blank)}`)

  const lines = [
    `base        ${base.ref}  (${base.source})`,
    `merge-base  ${r.describe(mergeBase)}`,
    `head        ${short(headCommit)}  ${head}`,
    `diff        ${res.fileCount} file(s) changed` +
      (excluded.length > 0 ? `; excluded: ${excluded.join(', ')}` : ''),
    'buckets     documentation > comments (split by code vs test file) > tests > code (per line, first match wins)',
    ...res.warnings.map(w => `warning     ${w}`),
    '',
  ]
  process.stderr.write(lines.join('\n') + '\n')
}

function printPerFile(res: Result): void {
  const width = Math.max(0, ...res.files.map(f => f.path.length))
  for (const f of res.files) {
    const parts: string[] = []
    if (f.excluded) {
      parts.push(`[${f.class}, excluded]`)
      if (!isEmpty(f.buckets.code)) parts.push(show(f.buckets.code))
    } else {
      const named: [string, Pair][] = [
        ['code', f.buckets.code],
        ['tests', f.buckets.tests],
        ['documentation', f.buckets.documentation],
        ['code comments', f.buckets.codeComments],
        ['test comments', f.buckets.testComments],
      ]
      for (const [name, p] of named) {
        if (!isEmpty(p)) parts.push(`${name} ${show(p)}`)
      }
    }
    process.stderr.write(`  ${f.path.padEnd(width)}  ${parts.join('  ')}\n`)
  }
  process.stderr.write('\n')
}

// ---------------------------------------------------------------------------

function main(argv: string[]): void {
  const o = parseArgs(argv)
  if (o === 'help') {
    process.stderr.write(usage)
    return
  }

  const r = Repo.open()
  const warns: string[] = []
  try {
    o.remote = r.resolveRemote(o.remote)
  } catch (e) {
    // A clone with no usable remote can still count against a local --base.
    if (o.base === '' || o.remote !== '') throw e
  }

  // --worktree counts what is on disk, which cannot also be another ref.
  if (o.worktree && o.head !== 'HEAD') {
    throw new Error(
      `--worktree compares the working tree against its own branch point, so --head ${o.head} cannot also apply; drop one`,
    )
  }

  const headBranch = r.branchForRef(o.head)
  const headLabel =
    o.head !== 'HEAD'
      ? o.head
      : headBranch !== ''
        ? headBranch
        : 'detached HEAD'

  const base = resolveBase(r, o, headBranch, warns)

  // The pull request lookup and the default branch both read o.remote. A
  // branch that tracks another remote may have its pull request there.
  if (
    o.base === '' &&
    headBranch !== '' &&
    !base.source.startsWith('branch.')
  ) {
    let tracked = ''
    try {
      tracked = r.git(['config', '--get', `branch.${headBranch}.remote`]).trim()
    } catch {
      // Not set.
    }
    if (tracked !== '' && tracked !== '.' && tracked !== o.remote) {
      warns.push(
        `${headBranch} tracks the remote ${JSON.stringify(tracked)}, but the base was read from ${JSON.stringify(o.remote)}; pass --remote ${tracked} if the pull request is there`,
      )
    }
  }

  if (!o.noFetch) {
    try {
      r.fetchBase(base.ref)
    } catch (e) {
      warns.push(
        `could not refresh ${base.ref} (${text(e)}); counting against this clone's copy, which may be behind`,
      )
    }
  }

  const headRev = o.worktree ? '' : o.head
  if (o.worktree) {
    warns.push(
      '--worktree counts uncommitted changes to tracked files; run `git add -N .` first if new files should be included',
    )
  } else if (r.isDirty()) {
    warns.push(
      'working tree has uncommitted changes, which are NOT counted; pass --worktree to include them',
    )
  }

  let headCommit: string
  try {
    headCommit = r.resolveCommit(o.head)
  } catch (e) {
    throw new Error(
      `head ${JSON.stringify(o.head)} does not resolve to a commit: ${text(e)}`,
    )
  }
  const mb = r.mergeBase(base.ref, o.head)
  if (mb.count > 1) {
    warns.push(
      `${base.ref} and ${o.head} have ${mb.count} merge bases (criss-cross history); using ${short(mb.commit)}, as git's three-dot diff does`,
    )
  }
  // With --worktree an empty commit range is the state of a branch whose
  // first commit is not made yet.
  if (mb.commit === headCommit && !o.worktree) {
    throw new Error(
      `${headLabel} is an ancestor of ${base.ref}, so there is nothing to count; is this branch the base?`,
    )
  }

  const files = parseUnifiedDiff(r.diff(mb.commit, headRev))
  const res = count(
    files,
    (side, path) => r.blob(side === 'old' ? mb.commit : headRev, path),
    o.includeGenerated,
  )
  res.warnings = [...warns, ...res.warnings]

  if (o.json) {
    const { files: perFile, ...totals } = res
    const payload = {
      base: { ref: base.ref, source: base.source },
      head: { ref: headLabel, commit: headCommit },
      mergeBase: mb.commit,
      worktree: o.worktree,
      ...totals,
      ...(o.explain ? { files: perFile } : {}),
    }
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n')
    return
  }

  printHeader(r, base, mb.commit, headCommit, headLabel, res, o)
  if (o.explain) printPerFile(res)
  process.stdout.write(renderTable(res.buckets))
}

function text(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

try {
  main(process.argv.slice(2))
} catch (e) {
  process.stderr.write(`pr-lines: ${text(e)}\n`)
  if (e instanceof UsageError) process.stderr.write('\n' + usage)
  process.exitCode = e instanceof UsageError ? 2 : 1
}
