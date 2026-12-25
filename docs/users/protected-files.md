# Files that are always write-protected

Some sensitive files and directories are always blocked from writes, even inside an allowed write path. This limits the damage from a sandbox escape or from tampering with configuration.

These protections, and the options below that lift them, apply on macOS and Linux. The Windows backend does not apply them.

In the working directory itself, each of these names is protected whether or not it exists. On Linux that holds for `.git/hooks` and `.git/config` once the working directory has a `.git`. Below the working directory, the sandbox protects the ones that exist when it wraps a command. See [Below the working directory](#below-the-working-directory).

## Files

- Shell config files: `.bashrc`, `.bash_profile`, `.bash_login`, `.bash_logout`, `.zshenv`, `.zshrc`, `.zprofile`, `.zlogin`, `.zlogout`, `.profile`, and the compiled copies zsh runs in place of its own, such as `.zshrc.zwc`
- Git config files: `.gitconfig`, `.gitmodules`
- Other sensitive files: `.ripgreprc`, `.mcp.json`

Two more are protected wherever they are, whether or not they exist:

- The config file that the `RIPGREP_CONFIG_PATH` environment variable names. It can name a program for ripgrep to run.
- The settings file the `srt` command was started with, and `~/.srt-settings.json`. A command that wrote one would set the rules of the next run. A program that calls the library passes its rules itself, so list the file it keeps them in, if any, in `denyWrite`.

If one of these is a symlink, or lies in a folder that is one, the file it leads to is protected. On Linux, a command that may write the folder a link is in can still replace that link.

## Directories

- IDE directories: `.vscode/`, `.idea/`
- Claude config directories: `.claude/commands/`, `.claude/agents/`
- Git hooks and config: `.git/hooks/`, `.git/config`. Where the working directory is a worktree or a submodule, its `.git` is a file. On Linux that file is blocked, so it can be read but not changed, moved, or removed.
- The hooks and config of each submodule's repository, which git keeps in the superproject's `.git/modules/<name>/`. A submodule's own submodules are in its `modules/` in turn, as in `.git/modules/a/modules/b/`, and are blocked at any depth.

You do not need to add these to `denyWrite`. With `allowWrite: ["."]`, writes to them still fail:

```bash
$ srt -c 'echo "malicious" >> .bashrc'
/bin/bash: .bashrc: Operation not permitted

$ srt -c 'echo "bad" > .git/hooks/pre-commit'
/bin/bash: .git/hooks/pre-commit: Operation not permitted
```

## Options that lift a protection

- `filesystem.allowGitConfig: true` makes `.git/config` writable, and the config of each submodule's repository.
- `filesystem.allowGitmodules: true` makes `.gitmodules` writable.
- `filesystem.allowIdeDirectories: true` makes `.vscode/` and `.idea/` writable, in the working directory and below it.

A library caller can also set them for one command, in the `filesystem` object of the per-call config that `wrapWithSandbox` and `wrapWithSandboxArgv` take. A value there replaces the session's for that command, so `false` keeps a protection on that the session lifts. Where the per-call `filesystem` leaves an option out, the session's value applies. Only `true` lifts a protection. That `filesystem` object also replaces the session's `allowWrite`, `denyWrite`, `denyRead`, and `allowRead` for the command, so copy the session's lists into it rather than passing empty ones.

A repository's config names programs git runs. `core.hooksPath` points git at hooks in any directory, and `core.fsmonitor` names a program that a plain `git status` runs. A `git status` in the superproject runs the one in each submodule's config too. With `allowGitConfig`, the protection of the hooks therefore does not keep a command from having git run a program of its choosing outside the sandbox. Set it only where nothing outside the sandbox runs git on what the command wrote.

Git writes `.gitmodules` when it checks out a commit that has submodules, and `git submodule add` writes it too. Without the option, both fail in the working directory's repository, and in a repository below it that already has a `.gitmodules`. A `git clone` into a new folder below the working directory can write the one it checks out.

Set `allowGitmodules` only where nothing outside the sandbox runs git on what the command wrote. A `.gitmodules` names the URLs that `git submodule update` fetches from.

Many repositories track files in `.vscode/` and `.idea/`, such as shared code style, launch configurations, and recommended extensions. Without `allowIdeDirectories`, a sandboxed `git checkout`, `git switch`, `git pull`, `git merge`, or `git rebase` cannot change those files when the commit it moves to has different ones:

- A file that is there already cannot be replaced. Git reports `unable to unlink` for it, can still exit 0, and finishes switching branches, leaving the old branch's copy in the working tree.
- On Linux, a `.vscode/` or `.idea/` that the working directory does not have is a read-only device file while the command runs. Where the commit has that folder, git sees an untracked file in its place, reports `untracked working tree files would be overwritten by checkout`, and stops.

Set `allowIdeDirectories` only where nobody opens the sandbox's working directory in an IDE, or where changes to these folders are reviewed before anyone does. Files such as `.vscode/tasks.json` can run commands when the folder is opened. The protection covers the working tree only: a sandboxed command can already commit any content for these folders through git's object store.

## Below the working directory

When the sandbox wraps a command, it reads the working directory and the folders below it, and protects what it finds there:

- Each protected file (`a/.bashrc`) and each protected directory (`a/.vscode/`, `a/.claude/commands/`).
- The `hooks` and `config` of each git repository, meaning each `.git` that is a directory. They are protected before they exist, so a repository with no `hooks` directory cannot be given one.
- The `hooks` and `config` of each submodule's repository in that repository's `.git/modules/`, at any depth. A directory there is taken for a repository when it holds a `config` file.
- Each directory between a path it found and the allowed write root. Those directories are kept in place: a command cannot rename or remove them. So a command cannot move a nested repository to another writable folder such as `/tmp/claude`, write a hook there, and move it back.

Linux and macOS find the same paths by the same rules. They differ in how many levels they read by default (see [Search depth](#search-depth)) and in what they do when there is too much to protect.

The scan follows these rules:

- It follows no symlinks.
- It does not read `node_modules` folders.
- Ignore files (`.gitignore`, `.ignore`) hide nothing from it.
- Names match without regard to case, so `.GIT` is a repository too.
- A folder of your own that it cannot read is write-protected whole.
- A `.git/modules/` that holds more than 500 repositories, or more than 10,000 directories, is write-protected whole. Every submodule's repository in it is then read-only while a command runs, so a `git commit` or `git fetch` in a submodule fails.

### What this does not protect

Below the working directory, only what exists when the command is wrapped is protected. This has consequences you should know before you rely on it:

- **A command can make a repository and write a hook in it in the same command.** `git clone`, `git init`, `git submodule add`, and anything that makes a new `.vscode/` or `.claude/commands/` in a subfolder all work, and what they make is not protected until the next command is wrapped. That command finds it and protects it.
- **One long-lived process is protected only for what existed when it started.** If you wrap a shell or an agent once and let it run, nothing it creates below the working directory is protected for as long as it runs.
- **Deeper paths are not protected.** A repository further down than the search depth can have a hook written in it.
- **Paths inside `node_modules` are not protected.**
- **A symlink at a protected name is not protected**, and neither is the repository that a `.git` file below the working directory points to (a worktree's, or a submodule's outside `.git/modules/`).
- **On Linux, a `.git/modules` that is a symlink is protected only while the folders it leads to can be read.** The submodules' repositories there are protected. But a command can `chmod 000` one of those folders, and the next command can then write a hook in it. macOS does not have this limit.

The working directory itself has none of these limits. Its shell files, `.vscode/`, and the other names above are protected whether or not they exist. Where one of them, or the `.claude` or `.git` that holds it, is a symlink, the path it leads to is protected. On macOS it cannot be turned into a repository by a sandboxed `git init`. On Linux it can, and the next command protects the new repository's hooks and config.

Earlier versions on macOS protected these names by pattern at any depth, whether or not they existed. That is why `git clone` and `git init` failed below the working directory there. macOS now makes the same trade Linux always has: new repositories work, and protection below the working directory covers what the scan finds. If you need the old coverage for a deep tree, raise the search depth.

### Search depth

`mandatoryDenySearchDepth` says how many levels of folders the scan reads. The working directory is the first level. A protected name is found when it lies directly in a folder that was read.

| Setting | Reads                           | Finds a repository at      |
| ------- | ------------------------------- | -------------------------- |
| `1`     | the working directory           | the working directory only |
| `3`     | two levels of folders below it  | `a/.git`, `a/b/.git`       |
| `5`     | four levels of folders below it | down to `a/b/c/d/.git`     |

- Default: `3` on Linux, `5` on macOS. Linux reads less because every path it finds costs bubblewrap mounts.
- Range: `1` to `10`.
- Higher values protect more. They make every wrap slower, because the scan runs each time a command is wrapped.

```json
{
  "mandatoryDenySearchDepth": 5,
  "filesystem": {
    "allowWrite": ["."]
  }
}
```

The scan runs inside the sandbox runtime. It does not need `ripgrep`, and the `ripgrep` setting is ignored.

## Linux

A protected path that does not exist yet is blocked as well. bubblewrap covers it with a read-only `/dev/null`, which a command cannot open, or mounts an empty read-only directory at the first missing intermediate component. `cleanupAfterCommand()` removes those host mount points. While a command runs, its mount points are on the host, so a command running beside it in the same directory finds a socket, an empty file, or an empty directory there. A command that lifts the protection for itself, such as one with a per-call `allowIdeDirectories: true`, cannot create `.vscode/` while another command that keeps it runs. `mkdir` fails with `File exists`, and git reports `untracked working tree files would be overwritten`. See [Write denies on paths that do not exist yet](../platforms/linux.md#write-denies-on-paths-that-do-not-exist-yet).

In the working directory and below it, the mount points of files are sockets, because git does not list a socket. `git status` and `git add -A` see only your own files, in the sandbox and beside it. This has limits:

- The mount points are empty files where the working directory is the home directory or holds it, with bubblewrap older than 0.5.0, and on a file system without sockets or hard links, such as a Windows drive under WSL 2. There, `git status` lists them, `git add -A` fails in the sandbox with `can only add regular files, symbolic links or git-directories`, and `grep -r` and `rg --hidden` report `Permission denied`.
- In a home directory, or a working directory that holds it, none of that applies unless it is in a repository: a command finds a read-only empty file in place of `/dev/null`, unless `denyRead` names it. What another program writes into that file meanwhile, the command can read. In a repository, such as a home directory that keeps its dotfiles in one, only `~/.gitconfig` is an empty file, because `git add -A` would add the others. It does add them where `srt` finds no `.git` when the command starts: in `git init && git add -A`, and with a bare repository for dotfiles.
- `git add -A` fails the same way when a protected file is tracked and missing from the working tree.
- Where there is no `.claude/`, an empty one is mounted. `git clean -fd` and `git stash -u` warn that they cannot remove it, and exit 1.
- Outside the sandbox, `git fetch` can warn that it is `unable to access` the `.gitmodules` that a running command has there.

The protection of a file ends for a running command when something outside the sandbox replaces or removes what is at its path: an editor that saves by renaming, or another `srt` that put the mount point there and ends first.

This applies to the names in the working directory, and to the `hooks` and `config` of each repository the scan finds. A repository with no `hooks` directory has an empty file in its place while a command runs. This stops `git init` from being run again there and a hook from being installed.

The scan stops after ten seconds. It reads level by level, so what it has not read by then is the deepest part of the tree, and that part is not protected for the command. The same holds for a folder whose listing fails for a reason other than its permissions, such as too many open files. Past bubblewrap's argument limit the wrap fails instead. See [Large profiles](../platforms/linux.md#large-profiles).

### Pinned directories

Every existing ancestor of a protected path, up to the allowed write root that covers it, is pinned: it cannot be renamed or removed from inside the sandbox. Protected paths here include write-denied paths, read-denied files and directories, and masked credential files.

- `mv` or `rmdir` of a pinned directory (a nested repository's parent, for example) fails with `EBUSY` ("Device or resource busy").
- `rm -rf` of a nested repository leaves the pinned directories and the protected files behind, as with `.git/hooks`.
- Reads, writes, creation, renames, and hard links inside or across a pinned directory work normally.

With `allowWrite: ["/"]`, the pins reach every ancestor, including any other allowed write root that is one. For example, `mv /work /work.bak` fails with `EBUSY` given `allowWrite: ["/", "/work"]` and a protected path inside `/work`.

The pins stop below the top-level directories, which are bound writable. A top-level directory is therefore a filesystem boundary: `mv` or `ln` between two of them, such as `/tmp` and `/home`, fails with `EXDEV` ("Invalid cross-device link"), as on any host where they are separate filesystems. `mv` falls back to a copy. `ln` and a raw `rename(2)` do not.

The same pins and the same `EXDEV` boundary apply to a wrap with no write restrictions at all: `filesystem.disabled` with credential masks still in force, or a library caller passing no write config while a `denyRead` entry or a mask still seeds a pin.

## macOS

Each path the scan finds is written into the Seatbelt profile by name. A write to one fails with `EPERM` ("Operation not permitted"), and so does `mv` or `rmdir` of a folder that is kept in place.

- Files and folders inside a folder that is kept in place can be made, renamed, and removed as before.
- A folder that holds no protected path can be renamed, moved out of the working directory, and moved back.
- In a subfolder, a `.git` that is a file (a worktree's or a submodule's) can be written, renamed, and removed.

### Where there is too much to name

`sandbox-exec` starts more slowly the more rules a profile has, and the scan blocks the caller while it reads. So both have limits. Past any of them, the sandbox protects by pattern for that command instead, and logs a warning that says so:

- The scan reads at most 3,000 folders, and takes at most half a second.
- The paths it finds may take at most 600 profile rules. Repositories that sit side by side in one folder share rules, so 1,000 of them in one workspace folder fit. Repositories that each sit alone in their own folder take about seven rules each, so about 85 of them reach the limit.
- A path it finds must be one the profile can spell: at most about 900 bytes long, with no control character in it.
- The scan does not list `~/Desktop`, `~/Documents`, `~/Downloads`, `~/Library`, or `/Volumes`. macOS asks the user before a program may list some of these, and the command may never go near them. So a working directory at or above the home directory is protected by pattern.

By pattern, every protected name below the working directory is blocked at any depth, whether or not it exists. That costs what the names above gain:

- `git clone` and `git init` into a subfolder fail, and so do `git submodule add`, `git submodule absorbgitdirs`, and a `git submodule update` that has to clone.
- No `.git`, `.vscode`, `.idea`, `.claude/commands`, or `.claude/agents` directory can be made, renamed, or removed below the working directory. A `git checkout` that has to make `pkg/.claude/` fails.
- Every folder at the levels the scan would have read is kept in place, whatever it holds, and so is every folder below a `.git/modules`. So `mv src/a src/b` fails, and `rm -rf build` removes the files and leaves the folders. Folders can still be made there, and files are not affected. `node_modules` folders and the folders git keeps inside a `.git` are not kept in place, so `rm -rf node_modules` and `git rebase` work.
- In a submodule's repository, a ref with a `hooks` or `config` part in its name, such as the branch `feature/config`, cannot be written. A `git fetch` there fails when the remote has such a branch.

To get back to protection by name, run from a folder with fewer folders below it, or lower `mandatoryDenySearchDepth`. A lower depth reads less and leaves deeper repositories unprotected.
