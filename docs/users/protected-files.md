# Files that are always write-protected

Some sensitive files and directories are always blocked from writes, even inside an allowed write path. This limits the damage from a sandbox escape or from tampering with configuration.

These protections, and the options below that lift them, apply on macOS and Linux. The Windows backend does not apply them.

## Files

- Shell config files: `.bashrc`, `.bash_profile`, `.zshrc`, `.zprofile`, `.profile`
- Git config files: `.gitconfig`, `.gitmodules`
- Other sensitive files: `.ripgreprc`, `.mcp.json`

## Directories

- IDE directories: `.vscode/`, `.idea/`
- Claude config directories: `.claude/commands/`, `.claude/agents/`
- Git hooks and config: `.git/hooks/`, `.git/config`. Where the working directory is a worktree or a submodule, its `.git` is a file. On Linux that file is blocked, so it can be read but not changed, moved, or removed.
- The hooks and config of each submodule's repository, which git keeps in the superproject's `.git/modules/<name>/`. A submodule's own submodules are in its `modules/` in turn, as in `.git/modules/a/modules/b/`, and are blocked at any depth.

You do not need to add these to `denyWrite`. With `allowWrite: ["."]`, writes to them still fail:

```bash
$ srt 'echo "malicious" >> .bashrc'
/bin/bash: .bashrc: Operation not permitted

$ srt 'echo "bad" > .git/hooks/pre-commit'
/bin/bash: .git/hooks/pre-commit: Operation not permitted
```

## Options that lift a protection

- `filesystem.allowGitConfig: true` makes `.git/config` writable, and the config of each submodule's repository.
- `filesystem.allowGitmodules: true` makes `.gitmodules` writable.
- `filesystem.allowIdeDirectories: true` makes `.vscode/` and `.idea/` writable, in the working directory and below it.

A library caller can also set them for one command, in the `filesystem` object of the per-call config that `wrapWithSandbox` and `wrapWithSandboxArgv` take. A value there replaces the session's for that command, so `false` keeps a protection on that the session lifts. Where the per-call `filesystem` leaves an option out, the session's value applies. Only `true` lifts a protection. That `filesystem` object also replaces the session's `allowWrite`, `denyWrite`, `denyRead`, and `allowRead` for the command, so copy the session's lists into it rather than passing empty ones.

A repository's config names programs git runs. `core.hooksPath` points git at hooks in any directory, and `core.fsmonitor` names a program that a plain `git status` runs. A `git status` in the superproject runs the one in each submodule's config too. With `allowGitConfig`, the protection of the hooks therefore does not keep a command from having git run a program of its choosing outside the sandbox. Set it only where nothing outside the sandbox runs git on what the command wrote.

Git writes `.gitmodules` when it checks out a repository that has submodules, and `git submodule add` writes it too. Without the option on macOS, a sandboxed `git clone` of such a repository fails at checkout. So does `git submodule update --recursive` for a submodule that has submodules of its own.

Set `allowGitmodules` only where nothing outside the sandbox runs git on what the command wrote. A `.gitmodules` names the URLs that `git submodule update` fetches from.

Many repositories track files in `.vscode/` and `.idea/`, such as shared code style, launch configurations, and recommended extensions. Without `allowIdeDirectories`, a sandboxed `git checkout`, `git switch`, `git pull`, `git merge`, or `git rebase` cannot change those files when the commit it moves to has different ones:

- A file that is there already cannot be replaced. Git reports `unable to unlink` for it, can still exit 0, and finishes switching branches, leaving the old branch's copy in the working tree.
- On Linux, a `.vscode/` or `.idea/` that the working directory does not have is a read-only device file while the command runs. Where the commit has that folder, git sees an untracked file in its place, reports `untracked working tree files would be overwritten by checkout`, and stops.

Set `allowIdeDirectories` only where nobody opens the sandbox's working directory in an IDE, or where changes to these folders are reviewed before anyone does. Files such as `.vscode/tasks.json` can run commands when the folder is opened. The protection covers the working tree only: a sandboxed command can already commit any content for these folders through git's object store.

## Linux

A protected path that does not exist yet is blocked as well. bubblewrap covers it with a read-only `/dev/null`, or mounts an empty read-only directory at the first missing intermediate component. `cleanupAfterCommand()` removes those host mount points. While a command runs, its mount points are on the host, so a command running beside it in the same directory finds an empty file or directory there. A command that lifts the protection for itself, such as one with a per-call `allowIdeDirectories: true`, cannot create `.vscode/` while another command that keeps it runs. `mkdir` fails with `File exists`, and git reports `untracked working tree files would be overwritten`. See [Write denies on paths that do not exist yet](../platforms/linux.md#write-denies-on-paths-that-do-not-exist-yet). macOS uses glob patterns, which cover existing and new files alike.

### Pinned directories

Every existing ancestor of a protected path, up to the allowed write root that covers it, is pinned: it cannot be renamed or removed from inside the sandbox. Protected paths here include write-denied paths, read-denied files and directories, and masked credential files.

- `mv` or `rmdir` of a pinned directory (a nested repository's parent, for example) fails with `EBUSY` ("Device or resource busy").
- `rm -rf` of a nested repository leaves the pinned directories and the protected files behind, as with `.git/hooks`.
- Reads, writes, creation, renames, and hard links inside or across a pinned directory work normally.

With `allowWrite: ["/"]`, the pins reach every ancestor, including any other allowed write root that is one. For example, `mv /work /work.bak` fails with `EBUSY` given `allowWrite: ["/", "/work"]` and a protected path inside `/work`.

The pins stop below the top-level directories, which are bound writable. A top-level directory is therefore a filesystem boundary: `mv` or `ln` between two of them, such as `/tmp` and `/home`, fails with `EXDEV` ("Invalid cross-device link"), as on any host where they are separate filesystems. `mv` falls back to a copy. `ln` and a raw `rename(2)` do not.

The same pins and the same `EXDEV` boundary apply to a wrap with no write restrictions at all: `filesystem.disabled` with credential masks still in force, or a library caller passing no write config while a `denyRead` entry or a mask still seeds a pin.

### Search depth

On Linux, the sandbox uses `ripgrep` to scan for dangerous files in subdirectories of allowed write paths. By default it searches 3 levels deep. A dangerous file is found down to `a/b/.bashrc`. A dangerous directory, or the hooks and config of a repository, is found one level higher (`a/.vscode`, `a/.claude/commands`, `a/.git/hooks`).

- Ignore files (`.gitignore`, `.ignore`) do not hide anything from the scan.
- A directory of the user's own that the scan cannot read is denied whole.
- A dangerous directory other than a repository's hooks is seen only if it holds a file directly. Below the working directory, one that is empty or does not exist yet can be filled.
- A repository with no `hooks` directory has an empty file in its place while a command runs. This stops `git init` from being run again there and a hook from being installed.
- The repositories of the submodules of each repository found, in its `.git/modules/`, are found at any depth. A directory there is taken for one when it holds a `config` file. Like the rest of the scan, this looks at what is there when the command starts, so a submodule the command clones is not protected until the next command.
- A `.git/modules/` that holds more than 500 repositories, or more than 10,000 directories, is denied whole instead. Every submodule's repository in it is then read-only while a command runs, so a `git commit` or `git fetch` in a submodule fails.

Set the depth with `mandatoryDenySearchDepth`:

```json
{
  "mandatoryDenySearchDepth": 5,
  "filesystem": {
    "allowWrite": ["."]
  }
}
```

- Default: `3`.
- Range: `1` to `10`.
- Higher values protect more and are slower.
- Files in the current working directory (depth 0) are always protected, whatever this setting says.

## macOS

### Directories kept in place

Below the working directory, every `.git`, `.git/hooks`, `.git/modules`, `.claude`, `.claude/commands`, `.claude/agents`, `.vscode`, and `.idea` directory is kept in place, and so is every directory directly in a `.git/modules`: it cannot be renamed, removed, or created from inside the sandbox, and no directory can be renamed into its place. A command therefore cannot move a repository's `.git` aside, write a hook, and move it back.

- `mv`, `rmdir`, or `mkdir` of such a directory fails with `EPERM` ("Operation not permitted"). `git init` and `git clone` into a directory below the working directory fail for the same reason.
- `git submodule add`, `git submodule absorbgitdirs`, and a `git submodule update` that has to clone a submodule fail, in the working directory's repository too, because git makes the submodule's repository in `.git/modules/`.
- This holds whether or not the directory holds anything protected. A `git checkout` or `git worktree add` that has to make `pkg/.claude/` fails, and `rm -rf pkg` leaves `pkg/.claude/` behind.
- In a subdirectory, a `.git` that is a file (a worktree's or a submodule's) can be written, renamed, and removed.
- Any other directory can be renamed, including one that holds a nested repository. A command can move such a directory to another allowed write path outside the working directory, where its hooks are not protected, and move it back. On Linux that directory is pinned (see [Pinned directories](#pinned-directories)).
- The same holds for a submodule's repository deeper in `.git/modules/`: a submodule's own submodule (`.git/modules/a/modules/b`), or one whose name holds a slash (`.git/modules/libs/lib`). Its hooks are not protected once it is moved out of `.git/modules/`, even within the working directory. Linux pins it too.

### Branch and tag names in a submodule's repository

The patterns for a submodule's repository match every `hooks`, and without `allowGitConfig` every `config`, below `.git/modules/<name>/`, because which directory there is a repository is not known without looking. So a ref with a `hooks` or `config` part in its name, such as the branch `feature/config` or the tag `config/v1`, cannot be written in a submodule's repository. A `git fetch` there fails when the remote has such a branch, and so does a `git submodule update` that has to fetch one. Linux does not have this limit.
