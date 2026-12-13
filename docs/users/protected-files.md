# Files that are always write-protected

Some sensitive files and directories are always blocked from writes, even inside an allowed write path. This limits the damage from a sandbox escape or from tampering with configuration.

## Files

- Shell config files: `.bashrc`, `.bash_profile`, `.zshrc`, `.zprofile`, `.profile`
- Git config files: `.gitconfig`, `.gitmodules`
- Other sensitive files: `.ripgreprc`, `.mcp.json`

## Directories

- IDE directories: `.vscode/`, `.idea/`
- Claude config directories: `.claude/commands/`, `.claude/agents/`
- Git hooks and config: `.git/hooks/`, `.git/config`. Where the working directory is a worktree or a submodule, its `.git` is a file. On Linux that file is blocked, so it can be read but not changed, moved, or removed.

You do not need to add these to `denyWrite`. With `allowWrite: ["."]`, writes to them still fail:

```bash
$ srt 'echo "malicious" >> .bashrc'
/bin/bash: .bashrc: Operation not permitted

$ srt 'echo "bad" > .git/hooks/pre-commit'
/bin/bash: .git/hooks/pre-commit: Operation not permitted
```

## Options that lift a protection

- `filesystem.allowGitConfig: true` makes `.git/config` writable.
- `filesystem.allowGitmodules: true` makes `.gitmodules` writable.

Git writes `.gitmodules` when it checks out a repository that has submodules, and `git submodule add` writes it too. Without the option on macOS, a sandboxed `git clone` of such a repository fails at checkout. So does `git submodule update --recursive` for a submodule that has submodules of its own.

Set `allowGitmodules` only where nothing outside the sandbox runs git on what the command wrote. A `.gitmodules` names the URLs that `git submodule update` fetches from.

## Linux

A protected path that does not exist yet is blocked as well. bubblewrap covers it with a read-only `/dev/null`, or mounts an empty read-only directory at the first missing intermediate component. `cleanupAfterCommand()` removes those host mount points. See [Write denies on paths that do not exist yet](../platforms/linux.md#write-denies-on-paths-that-do-not-exist-yet). macOS uses glob patterns, which cover existing and new files alike.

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

Below the working directory, every `.git`, `.git/hooks`, `.claude`, `.claude/commands`, `.claude/agents`, `.vscode`, and `.idea` directory is kept in place: it cannot be renamed, removed, or created from inside the sandbox, and no directory can be renamed into its place. A command therefore cannot move a repository's `.git` aside, write a hook, and move it back.

- `mv`, `rmdir`, or `mkdir` of such a directory fails with `EPERM` ("Operation not permitted"). `git init` and `git clone` into a directory below the working directory fail for the same reason.
- This holds whether or not the directory holds anything protected. A `git checkout` or `git worktree add` that has to make `pkg/.claude/` fails, and `rm -rf pkg` leaves `pkg/.claude/` behind.
- In a subdirectory, a `.git` that is a file (a worktree's or a submodule's) can be written, renamed, and removed.
- Any other directory can be renamed, including one that holds a nested repository. A command can move such a directory to another allowed write path outside the working directory, where its hooks are not protected, and move it back. On Linux that directory is pinned (see [Pinned directories](#pinned-directories)).
