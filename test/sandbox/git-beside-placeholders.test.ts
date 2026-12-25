import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cleanupBwrapMountPoints,
  wrapCommandWithSandboxLinux,
  type LinuxSandboxParams,
} from '../../src/sandbox/linux-sandbox-utils.js'
import { DANGEROUS_FILES } from '../../src/sandbox/sandbox-utils.js'
import {
  bwrapCanNamespace,
  bwrapCanNamespaceNetwork,
} from '../helpers/bwrap-namespace.js'
import { isLinux } from '../helpers/platform.js'

const CLI_PATH = join(process.cwd(), 'dist', 'cli.js')

/**
 * An absent write-denied path is covered with /dev/null, or an empty file in
 * the home directory, on a mount point that is there on the host for as long
 * as the command runs. git lists a directory by its mount points, so what they
 * are decides what `git status` shows and what `git add -A` tries to add.
 */
describe.if(isLinux && bwrapCanNamespace())(
  'git in a directory with placeholders',
  () => {
    const savedCwd = process.cwd()
    let BASE: string
    let REPO: string
    let env: NodeJS.ProcessEnv

    beforeEach(() => {
      BASE = realpathSync(mkdtempSync(join(tmpdir(), 'git-placeholders-')))
      REPO = join(BASE, 'repo')
      mkdirSync(join(REPO, 'sub'), { recursive: true })
      const config = join(BASE, 'gitconfig')
      writeFileSync(config, '[user]\nname = a\nemail = a@example.com\n')
      env = {
        ...process.env,
        GIT_CONFIG_GLOBAL: config,
        GIT_CONFIG_NOSYSTEM: '1',
      }
      writeFileSync(join(REPO, 'sub', 'tracked'), 'x')
      git('init -q -b main && git add . && git commit -qm first')
      process.chdir(REPO)
    })

    afterEach(() => {
      process.chdir(savedCwd)
      cleanupBwrapMountPoints({ force: true })
      rmSync(BASE, { recursive: true, force: true })
    })

    /** Runs `git <args>` outside the sandbox, in REPO. */
    function git(args: string): string {
      const { status, stdout, stderr } = spawnSync(`git ${args}`, {
        shell: true,
        encoding: 'utf8',
        cwd: REPO,
        env,
      })
      expect({ args, status, stderr }).toEqual({ args, status: 0, stderr: '' })
      return stdout
    }

    const wrap = (
      command: string,
      params?: Partial<LinuxSandboxParams>,
    ): Promise<string> =>
      wrapCommandWithSandboxLinux({
        command,
        needsNetworkRestriction: false,
        writeConfig: {
          allowOnly: [BASE],
          denyWithinAllow: ['.env', 'config/secrets/key', 'sub/.env'],
        },
        ...params,
      })

    /** Runs `command` in the sandbox, in the working directory. */
    async function sandboxed(
      command: string,
      params?: Partial<LinuxSandboxParams>,
    ): Promise<{ status: number | null; stdout: string; stderr: string }> {
      const { status, stdout, stderr } = spawnSync(
        await wrap(command, params),
        { shell: true, encoding: 'utf8', timeout: 15_000, env },
      )
      return { status, stdout, stderr }
    }

    const quietly = (stdout: string) => ({ status: 0, stdout, stderr: '' })

    it.each([
      ['the root of the repository', '.'],
      ['a folder of the repository', 'sub'],
      ['a linked worktree', '../linked'],
    ])('shows and adds only the files of the user, in %s', async (_, cwd) => {
      git('worktree add -q ../linked')
      process.chdir(cwd)
      writeFileSync('new', 'x')

      expect(
        await sandboxed(
          'git status --short . && git add -A && git diff --cached --name-only --relative',
        ),
      ).toEqual(quietly('?? new\nnew\n'))
    })

    it('adds only the files of the user in a repository the command makes', async () => {
      const made = join(BASE, 'made')
      mkdirSync(made)
      process.chdir(made)

      expect(
        await sandboxed(
          'git init -q && echo x > new && git add -A && git commit -qm x && git ls-files',
        ),
      ).toEqual(quietly('new\n'))
    })

    it('holds every protected name, and leaves none behind', async () => {
      const names = [...DANGEROUS_FILES, '.vscode', '.idea', '.env', 'sub/.env']
      const { status, stdout } = await sandboxed(
        `for name in ${names.join(' ')}; do
           (echo x > $name) 2>/dev/null && echo wrote $name
           rm -f $name 2>/dev/null && echo removed $name
           (mkdir $name && echo x > $name/x) 2>/dev/null && echo made $name
         done; echo done`,
      )

      expect({ status, stdout }).toEqual({ status: 0, stdout: 'done\n' })
      cleanupBwrapMountPoints()
      expect(readdirSync('.').sort()).toEqual(['.git', 'sub'])
      expect(readdirSync('sub')).toEqual(['tracked'])
    })

    it('changes nothing git reads to ignore a file', async () => {
      const read = () =>
        ['.git/config', '.git/info/exclude', env.GIT_CONFIG_GLOBAL!].map(file =>
          readFileSync(file, 'utf8'),
        )
      const before = read()

      expect(
        await sandboxed(
          'git check-ignore -v .bashrc .vscode; echo rc=$?; echo ignored >> .git/info/exclude; touch ignored new; git status --short',
        ),
      ).toEqual(quietly('rc=1\n?? new\n'))
      const after = read()
      expect(after[1]).toBe(before[1] + 'ignored\n')
      expect([after[0], after[2]]).toEqual([before[0], before[2]])
    })

    it.each(['git clean -fdxq', 'git stash -uq'])(
      'lets %s take the files of the user alone',
      async command => {
        // Where a folder above a denied path is absent, an empty one is
        // mounted, which git cannot remove.
        for (const folder of ['.claude', 'config/secrets']) {
          mkdirSync(folder, { recursive: true })
          writeFileSync(join(folder, 'tracked'), 'x')
        }
        git('add . && git commit -qm second')
        writeFileSync('new', 'x')

        expect(await sandboxed(`${command} && git ls-files --others`)).toEqual(
          quietly(''),
        )
        expect(existsSync('new')).toBe(false)
      },
    )

    it('keeps a protected file that is tracked as it is', async () => {
      writeFileSync('.mcp.json', '{}')
      git('add . && git commit -qm second')

      const { stdout } = await sandboxed(
        'echo x > .mcp.json; git status --short; git add -A; git diff --cached --name-only; cat .mcp.json',
      )

      expect(stdout).toBe('{}')
    })

    it('has a checkout that would write a protected name refused before it starts', async () => {
      git('checkout -qb other')
      writeFileSync('.mcp.json', '{}')
      writeFileSync('sub/tracked', 'other')
      git('add . && git commit -qm second && git checkout -q main')

      const { status, stderr } = await sandboxed('git checkout -q other')

      expect(status).toBe(1)
      expect(stderr).toContain(
        'untracked working tree files would be overwritten by checkout:\n\t.mcp.json\n',
      )
      expect(git('status --short --branch')).toBe('## main\n')
    })

    it('shows none to git beside the sandbox, nor to another sandbox', async () => {
      writeFileSync('new', 'x')
      const running = spawn(
        await wrap('echo BOOTED; until [ -e done ]; do sleep 0.05; done'),
        { shell: true, env },
      )
      const ended = new Promise(resolve => running.on('exit', resolve))
      try {
        await new Promise(resolve => running.stdout.once('data', resolve))
        expect(existsSync('.bashrc')).toBe(true)

        expect(git('status --short')).toBe('?? new\n')
        expect(await sandboxed('git add -A && git status --short')).toEqual(
          quietly('A  new\n'),
        )
        cleanupBwrapMountPoints()
      } finally {
        writeFileSync('done', '')
        await ended
      }
      cleanupBwrapMountPoints()
      expect(readdirSync('.').sort()).toEqual(['.git', 'done', 'new', 'sub'])
    })

    // A mount point that goes takes the mount with it, in every sandbox.
    it('are held by a sandbox above against its command', async () => {
      process.chdir('sub')
      const running = spawn(
        await wrap(
          `echo BOOTED; until [ -e done ]; do sleep 0.05; done
           for name in .bashrc .vscode; do echo x > $name; done`,
        ),
        { shell: true, env },
      )
      const ended = new Promise(resolve => running.on('exit', resolve))
      try {
        await new Promise(resolve => running.stdout.once('data', resolve))
        process.chdir('..')

        const { stdout } = await sandboxed(
          `for name in .bashrc .vscode; do
             rm -f sub/$name && echo removed $name
             mv sub/$name aside && echo moved $name
           done`,
        )
        expect(stdout).toBe('')
        cleanupBwrapMountPoints()
      } finally {
        writeFileSync(join(REPO, 'sub', 'done'), '')
        await ended
      }
      cleanupBwrapMountPoints()
      expect(readdirSync('sub').sort()).toEqual(['done', 'tracked'])
    })

    it('are all removed when a program outside changed one of them', async () => {
      // Those of the mount points. The process has others, which come and go.
      const held = () =>
        readdirSync('/proc/self/fd').flatMap(fd => {
          try {
            const at = readlinkSync(`/proc/self/fd/${fd}`)
            return at.startsWith(`${REPO}/`) ? [at] : []
          } catch {
            return []
          }
        })
      await wrap('true')
      expect(held()).not.toEqual([])
      utimesSync('.env', 1, 1)
      chmodSync('.env', 0o600)

      cleanupBwrapMountPoints()

      expect(readdirSync('.').sort()).toEqual(['.git', 'sub'])
      expect(readdirSync('sub')).toEqual(['tracked'])
      expect(held()).toEqual([])
    })

    it('works below a path longer than the address of a socket', async () => {
      const deep = join(BASE, 'd'.repeat(120))
      git(`clone -q . ${deep}`)
      process.chdir(deep)

      expect(await sandboxed('git add -A && git status --short')).toEqual(
        quietly(''),
      )
    })

    // The only mount point in sub: its inode number is free once it is gone.
    it.each(['.env', 'sub/.env'])(
      'leaves a socket that another program put at %s',
      async name => {
        await wrap('true')
        unlinkSync(name)
        const server = createServer()
        await new Promise<void>(resolve => server.listen(name, resolve))
        try {
          cleanupBwrapMountPoints()

          expect(lstatSync(name).isSocket()).toBe(true)
          expect(existsSync('.bashrc')).toBe(false)
        } finally {
          server.close()
        }
      },
    )

    it('leaves the mount points to a bubblewrap that takes no socket for one', async () => {
      const old = join(BASE, 'bwrap')
      writeFileSync(
        old,
        '#!/bin/sh\n[ "$1" = --version ] && echo bubblewrap 0.4.1 && exit\nexec bwrap "$@"\n',
      )
      chmodSync(old, 0o755)

      const command = await wrap('echo x > .bashrc', { bwrapPath: old })
      expect(readdirSync('.').sort()).toEqual(['.git', 'sub'])
      const { status } = spawnSync(command, { shell: true, env })

      expect(status).not.toBe(0)
      expect(lstatSync('.bashrc').isFile()).toBe(true)
      cleanupBwrapMountPoints()
      expect(readdirSync('.').sort()).toEqual(['.git', 'sub'])
    })

    describe.if(bwrapCanNamespaceNetwork()).each([
      ['node', 'node'],
      ['bun', process.execPath],
    ])('under srt, on %s', (_, runtime) => {
      const isEmptyFileSource = (name: string) =>
        name.startsWith('claude-empty-file-')
      let sourcesBefore: string[]
      beforeEach(() => {
        sourcesBefore = readdirSync(tmpdir()).filter(isEmptyFileSource)
      })

      /** Runs `command` under srt in the working directory, which it may
       * write. */
      const srt = (
        command: string,
        home: string,
        overrides: NodeJS.ProcessEnv = {},
      ) => {
        const settings = join(BASE, 'settings.json')
        writeFileSync(
          settings,
          JSON.stringify({
            network: { allowedDomains: [], deniedDomains: [] },
            filesystem: { denyRead: [], allowWrite: ['.'], denyWrite: [] },
          }),
        )
        const { status, stdout, stderr } = spawnSync(
          runtime,
          [CLI_PATH, '--settings', settings, '-c', command],
          {
            encoding: 'utf8',
            timeout: 15_000,
            env: { ...env, HOME: home, ...overrides },
          },
        )
        return { status, stdout, stderr }
      }

      it('adds only the files of the user', () => {
        writeFileSync('new', 'x')

        expect(srt('git add -A && git status --short', BASE + '/home')).toEqual(
          quietly('A  new\n'),
        )
        expect(readdirSync('.').sort()).toEqual(['.git', 'new', 'sub'])
      })

      // Programs outside read their settings there, and take an empty file.
      it.each([
        ['is the home directory', '.'],
        ['holds the home directory', 'sub'],
      ])('puts no socket in a working directory that %s', (_, home) => {
        const { status, stdout } = srt(
          `find . -path ./.git -prune -o -type s -print; ls -A`,
          join(REPO, home),
        )

        expect(status).toBe(0)
        expect(stdout).not.toContain('./')
        expect(stdout).toContain('.bashrc\n')
      })

      it.each([
        ['the home directory', '.'],
        ['a directory that holds the home directory', 'me'],
      ])('lets git and a search read %s', (_, home) => {
        const at = join(BASE, 'at')
        mkdirSync(join(at, home), { recursive: true })
        process.chdir(at)
        writeFileSync('new', 'needle\n')
        const names = [...DANGEROUS_FILES, join(home, '.srt-settings.json')]

        const { stdout, stderr } = srt(
          `grep -r needle .; echo grep=$?
           git init -q made && git -C made status --short; echo git=$?
           for name in ${names.join(' ')}; do
             [ -f $name ] && ! [ -s $name ] || echo no empty file: $name
             (echo x > $name) 2>/dev/null && echo wrote $name
             chmod u+w $name 2>/dev/null && echo changed $name
             rm -f $name 2>/dev/null && echo removed $name
             mv $name aside 2>/dev/null && echo moved $name
           done; echo done`,
          join(at, home),
          { GIT_CONFIG_GLOBAL: undefined },
        )

        expect({ stdout, stderr }).toEqual({
          stdout: './new:needle\ngrep=0\ngit=0\ndone\n',
          stderr: '',
        })
        expect(names.filter(name => existsSync(name))).toEqual([])
        expect(readdirSync(tmpdir()).filter(isEmptyFileSource)).toEqual(
          sourcesBefore,
        )
      })

      // `git add -A` would put the empty files in the user's commit.
      it('has no empty file but .gitconfig in a home directory that is a repository', () => {
        writeFileSync('new', 'x')

        const { stdout } = srt(
          `git status --short -- new sub; echo git=$?
           for name in ${DANGEROUS_FILES.join(' ')}; do [ -f $name ] && echo $name; done
           git add -A 2>/dev/null; git diff --cached --name-only`,
          REPO,
          { GIT_CONFIG_GLOBAL: undefined },
        )

        expect(stdout).toBe('?? new\ngit=0\n.gitconfig\n')
        expect(DANGEROUS_FILES.filter(name => existsSync(name))).toEqual([])
      })
    })
  },
)
