import { describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  type LineKind,
  classifyPath,
  classifyText,
  count,
  langFor,
  langForContent,
  parseUnifiedDiff,
  pathOf,
  renderTable,
  scanFile,
} from '../../scripts/prlines/lines.js'

const script = join(import.meta.dir, '../../scripts/pr-lines.ts')

function kinds(path: string, src: string): LineKind[] {
  return scanFile(langForContent(path, src), src)
}

describe('classifyPath', () => {
  it.each([
    ['src/sandbox/sandbox-manager.ts', 'code'],
    ['scripts/pr-lines.ts', 'code'],
    ['vendor/srt-win-src/src/acl.rs', 'code'],
    ['vendor/seccomp-src/apply-seccomp.c', 'code'],
    ['.github/workflows/release.yml', 'code'],
    ['test/sandbox/integration.test.ts', 'tests'],
    ['test/helpers/platform.ts', 'tests'],
    ['vendor/srt-win-src/tests/acl.rs', 'tests'],
    ['vendor/srt-win-src/ci/smoke-exec.ps1', 'tests'],
    ['src/utils/which.test.ts', 'tests'],
    ['README.md', 'documentation'],
    ['docs/users/filesystem.md', 'documentation'],
    ['.github/pull_request_template.md', 'documentation'],
    ['LICENSE', 'documentation'],
    ['package-lock.json', 'generated'],
    ['vendor/srt-win-src/Cargo.lock', 'generated'],
    ['CHANGELOG.md', 'generated'],
    ['.github/release-please-manifest.json', 'generated'],
    ['dist/cli.js', 'generated'],
    ['vendor/srt-win-src/target/release/build.rs', 'generated'],
  ])('%s is %s', (path, want) => {
    expect(classifyPath(path)).toBe(want as ReturnType<typeof classifyPath>)
  })
})

describe('scanFile', () => {
  it('calls a line a comment only when it carries no code', () => {
    expect(
      kinds(
        'a.ts',
        [
          '// one',
          'const x = 1 // two',
          '',
          '  /* three */',
          'x /* four */',
        ].join('\n'),
      ),
    ).toEqual(['comment', 'code', 'blank', 'comment', 'code'])
  })

  it('follows a block comment across lines', () => {
    expect(
      kinds('a.ts', ['/**', ' * text', '', ' */', 'run()'].join('\n')),
    ).toEqual(['comment', 'comment', 'blank', 'comment', 'code'])
  })

  it('does not read comment markers inside strings', () => {
    expect(
      kinds(
        'a.ts',
        [
          "const a = 'https://example.com'",
          'const b = "/* not a comment"',
          'const c = `',
          '// inside a template',
          '`',
          '// outside',
        ].join('\n'),
      ),
    ).toEqual(['code', 'code', 'code', 'code', 'code', 'comment'])
  })

  it('treats the braces of a JSX comment as part of it', () => {
    expect(
      kinds('a.tsx', ['{/* one', 'two */}', '{x /* three */}'].join('\n')),
    ).toEqual(['comment', 'comment', 'code'])
  })

  it('handles Rust nested comments, raw strings, and lifetimes', () => {
    expect(
      kinds(
        'a.rs',
        [
          '/* a /* b */',
          'still comment */',
          "fn f<'a>(x: &'a str) {} // tick",
          'let s = r#"',
          '// inside a raw string',
          '"#;',
          "let c = '\\''; // char",
          '// last',
        ].join('\n'),
      ),
    ).toEqual([
      'comment',
      'comment',
      'code',
      'code',
      'code',
      'code',
      'code',
      'comment',
    ])
  })

  it('handles PowerShell block comments and here-strings', () => {
    expect(
      kinds(
        'a.ps1',
        [
          '<#',
          '  help text',
          '#>',
          '$src = @"',
          '# inside a here-string',
          '  "@ is not the end here',
          '"@',
          '# after',
          '$p = "C:\\dir\\" # trailing',
        ].join('\n'),
      ),
    ).toEqual([
      'comment',
      'comment',
      'comment',
      'code',
      'code',
      'code',
      'code',
      'comment',
      'code',
    ])
  })

  it('reads hash comments in YAML and shell', () => {
    expect(kinds('a.yml', ['# note', 'key: value # why'].join('\n'))).toEqual([
      'comment',
      'code',
    ])
    expect(kinds('a.sh', ['#!/bin/sh', 'echo "# no"'].join('\n'))).toEqual([
      'comment',
      'code',
    ])
  })

  it('finds a script with no extension by its first line', () => {
    expect(langFor('.husky/pre-commit').name).toBe('none')
    expect(
      kinds('.husky/pre-commit', '#!/usr/bin/env sh\n# note\nnpx x\n'),
    ).toEqual(['comment', 'comment', 'code'])
  })

  it('reports every non-blank line of a format with no comments as code', () => {
    expect(kinds('a.json', '{\n  "// x": 1\n}\n')).toEqual([
      'code',
      'code',
      'code',
    ])
  })

  it('keeps line numbers aligned for CRLF files', () => {
    expect(kinds('a.ts', '// a\r\n\r\nx()\r\n')).toEqual([
      'comment',
      'blank',
      'code',
    ])
  })
})

describe('classifyText', () => {
  it('goes by the shape of one line', () => {
    const ts = langFor('a.ts')
    expect(classifyText(ts, '  // x')).toBe('comment')
    expect(classifyText(ts, '   * continued')).toBe('comment')
    expect(classifyText(ts, 'x()')).toBe('code')
    expect(classifyText(ts, '   ')).toBe('blank')
    expect(classifyText(langFor('a.json'), '// x')).toBe('code')
  })
})

describe('parseUnifiedDiff', () => {
  it('reads paths, line numbers, and both sides', () => {
    const [f] = parseUnifiedDiff(
      [
        'diff --git a/src/a.ts b/src/a.ts',
        'index 111..222 100644',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -3 +3,2 @@ function f() {',
        '-old',
        '+new',
        '+newer',
        '@@ -10,0 +12 @@',
        '+tail',
        '',
      ].join('\n'),
    )
    expect(f).toEqual({
      oldPath: 'src/a.ts',
      newPath: 'src/a.ts',
      binary: false,
      removed: [{ no: 3, text: 'old' }],
      added: [
        { no: 3, text: 'new' },
        { no: 4, text: 'newer' },
        { no: 12, text: 'tail' },
      ],
    })
  })

  it('does not read a removed "--" line as a file header', () => {
    const [f] = parseUnifiedDiff(
      [
        'diff --git a/a.md b/a.md',
        '--- a/a.md',
        '+++ b/a.md',
        '@@ -1,2 +1,2 @@',
        '--- a rule',
        '-- another',
        '+++ added rule',
        '+x',
      ].join('\n'),
    )
    expect(f!.oldPath).toBe('a.md')
    expect(f!.removed.map(l => l.text)).toEqual(['-- a rule', '- another'])
    expect(f!.added.map(l => l.text)).toEqual(['++ added rule', 'x'])
  })

  it('reads added, deleted, renamed, and binary files', () => {
    const files = parseUnifiedDiff(
      [
        'diff --git a/new.ts b/new.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/new.ts',
        '@@ -0,0 +1 @@',
        '+x',
        '\\ No newline at end of file',
        'diff --git a/gone.ts b/gone.ts',
        'deleted file mode 100644',
        '--- a/gone.ts',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-x',
        'diff --git a/old name.ts b/test/new.test.ts',
        'similarity index 90%',
        'rename from old name.ts',
        'rename to test/new.test.ts',
        '--- a/old name.ts\t',
        '+++ b/test/new.test.ts',
        '@@ -1 +1 @@',
        '-a',
        '+b',
        'diff --git a/x.jar b/x.jar',
        'Binary files a/x.jar and b/x.jar differ',
      ].join('\n'),
    )
    expect(files.map(f => [f.oldPath, f.newPath, f.binary])).toEqual([
      ['', 'new.ts', false],
      ['gone.ts', '', false],
      ['old name.ts', 'test/new.test.ts', false],
      ['', '', true],
    ])
    expect(files[0]!.added).toEqual([{ no: 1, text: 'x' }])
    expect(pathOf(files[1]!)).toBe('gone.ts')
    expect(pathOf(files[2]!)).toBe('test/new.test.ts')
  })

  it('refuses a malformed hunk header', () => {
    expect(() =>
      parseUnifiedDiff('diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ nonsense @@'),
    ).toThrow('malformed hunk header')
  })
})

describe('count', () => {
  const diff = (path: string, added: string[], removed: string[] = []) => ({
    oldPath: removed.length > 0 ? path : '',
    newPath: path,
    binary: false,
    added: added.map((text, i) => ({ no: i + 1, text })),
    removed: removed.map((text, i) => ({ no: i + 1, text })),
  })

  it('puts each line in one bucket: documentation, comments, tests, code', () => {
    const blobs: Record<string, string> = {
      'new:src/a.ts': '// why\nconst a = 1\n\n',
      'new:test/a.test.ts': '// what\nexpect(a).toBe(1)\n',
      'old:test/a.test.ts': '/* old */\nold()\n',
    }
    const res = count(
      [
        diff('src/a.ts', ['// why', 'const a = 1', '']),
        diff(
          'test/a.test.ts',
          ['// what', 'expect(a).toBe(1)'],
          ['/* old */', 'old()'],
        ),
        diff('docs/a.md', ['# Title', '', '// not a comment here']),
        diff('package-lock.json', ['{', '}']),
        { ...diff('x.jar', []), binary: true },
      ],
      (side, path) => {
        const src = blobs[`${side}:${path}`]
        if (src === undefined) throw new Error('no such blob')
        return src
      },
      false,
    )
    expect(res.buckets).toEqual({
      code: { added: 1, removed: 0 },
      tests: { added: 1, removed: 1 },
      documentation: { added: 2, removed: 0 },
      codeComments: { added: 1, removed: 0 },
      testComments: { added: 1, removed: 1 },
    })
    expect(res.blank).toEqual({ added: 2, removed: 0 })
    expect(res.generated).toEqual({ added: 2, removed: 0 })
    expect(res.binaryFiles).toBe(1)
    expect(res.fileCount).toBe(5)
    expect(res.warnings).toEqual([])
  })

  it('counts generated files as code when asked to', () => {
    const res = count([diff('package-lock.json', ['{', '}'])], () => '', true)
    expect(res.buckets.code).toEqual({ added: 2, removed: 0 })
    expect(res.generated).toEqual({ added: 0, removed: 0 })
  })

  it('falls back to the text of a line when the file cannot be read', () => {
    const res = count(
      [diff('src/a.ts', ['// c', ' * c', 'x()'])],
      () => {
        throw new Error('gone')
      },
      false,
    )
    expect(res.buckets.codeComments.added).toBe(2)
    expect(res.buckets.code.added).toBe(1)
    expect(res.warnings).toHaveLength(1)
  })
})

describe('renderTable', () => {
  it('prints the table in the template’s widths', () => {
    expect(
      renderTable({
        code: { added: 12, removed: 3 },
        tests: { added: 0, removed: 0 },
        documentation: { added: 123456, removed: 0 },
        codeComments: { added: 1, removed: 12345678 },
        testComments: { added: 0, removed: 0 },
      }),
    ).toBe(
      [
        '| Kind          | Added  | Removed  |',
        '| ------------- | ------ | -------- |',
        '| Code          |     12 |        3 |',
        '| Tests         |      0 |        0 |',
        '| Documentation | 123456 |        0 |',
        '| Code comments |      1 | 12345678 |',
        '| Test comments |      0 |        0 |',
        '',
      ].join('\n'),
    )
  })
})

describe.skipIf(process.platform === 'win32')('pr-lines', () => {
  function git(cwd: string, ...args: string[]): void {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
  }

  function write(root: string, path: string, content: string): void {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }

  function prLines(cwd: string, ...args: string[]) {
    return spawnSync(process.execPath, [script, '--no-gh', ...args], {
      cwd,
      encoding: 'utf8',
    })
  }

  /** A repository with a base branch that moved on after `feature` was cut. */
  function fixture(): string {
    const root = mkdtempSync(join(tmpdir(), 'pr-lines-'))
    git(root, 'init', '--quiet', '--initial-branch=main')
    git(root, 'config', 'user.email', 'test@example.com')
    git(root, 'config', 'user.name', 'Test')
    git(root, 'config', 'commit.gpgsign', 'false')
    git(root, 'remote', 'add', 'origin', root)
    write(root, 'src/a.ts', '// header\nexport const a = 1\n')
    git(root, 'add', '.')
    git(root, 'commit', '--quiet', '-m', 'first')

    git(root, 'checkout', '--quiet', '-b', 'feature')
    write(
      root,
      'src/a.ts',
      '// header\n// second line\nexport const a = 2\n\nexport const b = 3\n',
    )
    write(root, 'test/a.test.ts', '// checks a\nexpect(a).toBe(2)\n')
    write(root, 'docs/a.md', '# A\n\nText.\n')
    write(root, 'package-lock.json', '{}\n')
    git(root, 'add', '.')
    git(root, 'commit', '--quiet', '-m', 'feature')

    git(root, 'checkout', '--quiet', 'main')
    write(root, 'src/unrelated.ts', 'export const later = true\n')
    git(root, 'add', '.')
    git(root, 'commit', '--quiet', '-m', 'main moved on')
    git(root, 'checkout', '--quiet', 'feature')
    return root
  }

  it('counts a branch from its merge base and prints the table', () => {
    const root = fixture()
    try {
      const r = prLines(root, '--base', 'main', '--explain')
      expect(r.status).toBe(0)
      expect(r.stdout).toBe(
        [
          '| Kind          | Added | Removed |',
          '| ------------- | ----- | ------- |',
          '| Code          |     2 |       1 |',
          '| Tests         |     1 |       0 |',
          '| Documentation |     2 |       0 |',
          '| Code comments |     1 |       0 |',
          '| Test comments |     1 |       0 |',
          '',
        ].join('\n'),
      )
      expect(r.stderr).toContain('base        main  (--base)')
      expect(r.stderr).toContain(
        '4 file(s) changed; excluded: generated +1/-0, blank +2/-0',
      )
      expect(r.stderr).toContain('[generated, excluded]')
      expect(r.stderr).not.toContain('unrelated.ts')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('reads the base from branch.<name>.prBase, and counts the working tree on request', () => {
    const root = fixture()
    try {
      git(root, 'config', 'branch.feature.prBase', 'main')
      write(root, 'src/a.ts', '// header\nexport const a = 1\n// uncommitted\n')

      const committed = prLines(root, '--json')
      expect(committed.status).toBe(0)
      const first = JSON.parse(committed.stdout)
      expect(first.base).toEqual({
        ref: 'main',
        source: 'branch.feature.prBase',
      })
      expect(first.buckets.code).toEqual({ added: 2, removed: 1 })
      expect(first.files).toBeUndefined()
      expect(first.warnings.join('\n')).toContain('NOT counted')

      const worktree = prLines(root, '--json', '--worktree', '--explain')
      expect(worktree.status).toBe(0)
      const second = JSON.parse(worktree.stdout)
      expect(second.worktree).toBe(true)
      expect(second.buckets.code).toEqual({ added: 0, removed: 0 })
      expect(second.buckets.codeComments).toEqual({ added: 1, removed: 0 })
      expect(second.files.map((f: { path: string }) => f.path)).toContain(
        'src/a.ts',
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses a branch with nothing to count, and an unknown flag', () => {
    const root = fixture()
    try {
      git(root, 'checkout', '--quiet', 'main')
      const same = prLines(root, '--base', 'main')
      expect(same.status).toBe(1)
      expect(same.stderr).toContain('nothing to count')

      const bad = prLines(root, '--nope')
      expect(bad.status).toBe(2)
      expect(bad.stderr).toContain('unknown argument "--nope"')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
