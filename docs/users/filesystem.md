# Filesystem rules

Reads and writes follow different defaults:

- **Reads are allowed everywhere by default.** `denyRead` removes regions, and `allowRead` re-opens paths inside a denied region.
- **Writes are denied everywhere by default.** `allowWrite` opens paths, and `denyWrite` closes paths inside an allowed one.

Some files stay write-protected whatever the configuration says. See [Files that are always write-protected](protected-files.md).

## Options

Read restrictions (deny, then allow):

- `filesystem.denyRead`: paths to deny read access. An empty array means full read access.
- `filesystem.allowRead`: paths to re-allow within a denied region. It takes precedence over `denyRead`.

Write restrictions (allow only):

- `filesystem.allowWrite`: paths to allow write access. An empty array means no write access.
- `filesystem.denyWrite`: paths to deny within allowed paths. It takes precedence over `allowWrite`.
- `filesystem.allowGitConfig`: allow writes to `.git/config` (boolean, default: false). See [Files that are always write-protected](protected-files.md).
- `filesystem.allowGitmodules`: allow writes to `.gitmodules` files (boolean, default: false). See [Files that are always write-protected](protected-files.md).
- `filesystem.allowIdeDirectories`: allow writes to `.vscode/` and `.idea/` directories (boolean, default: false). See [Files that are always write-protected](protected-files.md).

A few paths are writable without being listed: the child's stdio and `/tmp/claude`, and, as a convenience, `~/.npm/_logs` and `~/.claude/debug`. A `denyRead` entry that covers either home directory removes it from this set. An `allowRead` entry beneath that deny puts it back. To keep them writable under a home read-deny, list them in `allowWrite`.

## Precedence

`allowRead` overrides `denyRead`, and `denyWrite` overrides `allowWrite`.

On Linux and Windows, `denyWrite` also wins when its entry is at or above the `allowWrite` entry. With `allowWrite: ["/", "/work"]` and `denyWrite: ["/"]`, `/work` is read-only. `SRT_DEBUG` logs a warning naming both paths.

A `denyRead` entry that is more specific than the `allowRead` region around it stays denied. With `allowRead: ["."]`, both `denyRead: ["**/.env"]` and `denyRead: ["./secrets"]` still apply.

## `allowRead` through links (Linux and macOS)

An `allowRead` entry is not opened when its path goes through a symbolic link that a sandboxed command could have put there: a link in a folder you can write, inside a path that this command, or an earlier one of the same process, may write. Otherwise a command could replace `src` with a link to a denied folder, and with `allowRead: ["./src/out"]` the next command could read that folder's `out`. A pattern in `allowWrite` counts here as the whole folder it starts in.

This applies to your own links too, since the sandbox cannot tell them apart, and a `denyWrite` on the link does not change it. With `data` a link to `/mnt/data`, and `denyRead: ["/mnt"]`, the entry `./data/set1` opens nothing. Name the path the link leads to: `allowRead: ["/mnt/data/set1"]`. With `SRT_DEBUG` set, a warning names the entry and the link.

A link elsewhere is followed, including one that a command of an earlier process left where commands can no longer write. As root with `allowWrite: ["/"]`, no link is elsewhere, so `/lib` is not followed either. On Linux, a command that still runs with a wider `allowWrite` than the next one has can put a link on the path after the next one is checked and before it starts, and that link is followed.

An entry that is itself a link opens only the link on macOS. On Linux it opens what the link leads to, under the link's name, if one `denyRead` entry covers both and no command could have put the link there.

## Writes through links (Linux and macOS)

A write is judged by where it lands, after symbolic links are followed. A link inside an allowed write path that leads out of it gives a command nothing, and the write is refused. On Linux, a file outside the allowed write paths that already has a hard link inside one can be written through that link (a sandboxed command cannot create such a link), and on macOS nothing is promised for such a file.

## Path syntax

### macOS

Paths support git-style glob patterns, similar to `.gitignore`:

- `*` matches any characters except `/` (`*.ts` matches `foo.ts` but not `foo/bar.ts`).
- `**` matches any characters including `/` (`src/**/*.ts` matches all `.ts` files in `src/`).
- `?` matches any single character except `/` (`file?.txt` matches `file1.txt`).
- `[abc]` matches any character in the set (`file[0-9].txt` matches `file3.txt`). Everything between the brackets is a member, including `*` and `?` (`[*]` matches a `*` in a name).

Brackets that spell no set are plain text, on every platform. This covers a range that runs backwards (`[user-id]`, `backup[2024-01-15]`) and empty brackets (`list[].ts`). The rest of the entry is still a pattern (`app/**/[user-id]/*.env`).

Examples:

- `"allowWrite": ["src/"]` allows writes to the whole `src/` directory.
- `"allowWrite": ["src/**/*.ts"]` allows writes to all `.ts` files in `src/` and below.
- `"denyRead": ["~/.ssh"]` denies reads of the SSH directory.
- `"denyRead": ["/Users"], "allowRead": ["."]` denies reads of all of `/Users` except the current directory.
- `"denyWrite": [".env"]` denies writes to `.env`, even if the current directory is allowed.

On macOS, a `denyWrite` pattern also keeps in place each directory it runs through. With `denyWrite: ["packages/*/dist"]`, a directory directly in `packages/` cannot be renamed, removed, or created, so a command cannot move a `dist` out of the pattern, write to it, and move it back. Files in `packages/` are not affected. The directories a `**` spans are left movable: with `denyWrite: ["src/**/secrets"]`, a directory in `src/` can be renamed, or moved to an allowed write path outside `src/`, where the `secrets` in it is not denied.

#### Denies through symbolic links on macOS

A `denyRead` or `denyWrite` entry whose path goes through a symbolic link also denies the path it leads to, whether or not anything is there yet. `/tmp`, `/var`, and `/etc` are such links on every Mac: `/tmp/secret` denies `/private/tmp/secret`.

- A command cannot remove, rename, or replace a link on the way to either entry, or change the permissions of a directory above that link. Both fail with `Operation not permitted`.
- A command cannot create a directory that is missing on the way to a `denyWrite` entry. With `denyWrite: ["build/secret"]` and no `build`, `mkdir build` fails with `Operation not permitted`.
- Where a directory of your own on the way cannot be searched (`chmod 000`), the sandbox cannot see what is in it, and denies that directory whole.
- Where the sandbox cannot tell what an entry leads to, such as a link to a name that is too long, no command starts. The error begins with `Cannot deny access to` and names the path.
- An entry that is a link to `/`, or to something in `/dev`, denies only the link.
- Of a pattern, only the part before its first wildcard is followed. With `denyWrite: ["packages/*/secret"]` and `packages/a` a link to another writable directory, the `secret` in that directory is not denied. Name the directory in an entry of its own.
- A link's target that goes up with `..` from `/System/Volumes/Data/Users`, or from another folder there that macOS also shows at `/`, leads somewhere else than the entry denies. Name the path itself.
- Links are followed when the command is wrapped. A link that something outside the sandbox changes while the command runs is not followed again.
- An `allowWrite` entry allows the path a link leads to only for a path under `/tmp` or `/var` that exists when the command is wrapped. Write `/private/tmp/new` to allow one that does not exist yet.

### Linux

bubblewrap binds concrete paths, so glob support is narrower than on macOS.

- `allowWrite` and `denyWrite` take literal paths. A trailing `/**` is dropped (`src/**` means `src`), and any other glob is skipped unless the entry is also the name of a path that exists (see [Folder names that contain pattern characters](#folder-names-that-contain-pattern-characters)).
- `denyRead` and `allowRead` take the same globs as macOS, expanded to the entries that exist when the command is wrapped. A file that appears later is not covered.
- A pattern with a wildcard in its first path component (`/**/*.pem`, `/opt*/keys/**`) is skipped. **A skipped pattern leaves every file it matches readable**, including the path of a `mode: "deny"` credential file. `SandboxManager.getLinuxGlobPatternWarnings()` returns the skipped entries, and `SRT_DEBUG` logs them.
- A read-denied directory is an empty, writable directory inside the sandbox. Output written there is lost when the command exits.
- A directory the expansion cannot list is denied whole, and nothing beneath it is bound back, `allowRead` and `allowWrite` paths included.
- Symlinked directories are followed, and what is found is denied at its real location.
- A link whose target cannot be inspected is not followed, so nothing behind it is denied. A link of that kind that is itself a match is still denied.
- `denyRead: ["/"]` denies each directory in `/` except `/proc`, `/dev`, and `/sys`.

Examples:

- `"denyRead": ["**/build/**"]` denies reads of every `build/` directory under the current directory.

[Linux](../platforms/linux.md) covers how read rules treat symbolic links, write denies on paths that do not exist yet, and profiles too large for one command line.

### Windows

Glob patterns are expanded to concrete paths at `initialize()`. See [Windows security model](../platforms/windows/security-model.md).

### All platforms

- Paths are absolute (`/home/user/.ssh`) or relative to the current working directory (`./src`).
- `~` expands to the user's home directory.
- A deny glob must not end in a separator, because the separator becomes part of the compiled pattern and the pattern can then match no path. `denyRead`, `denyWrite`, and a `mode: "deny"` credential file reject such an entry at config validation. Write `/data/*`, or add a `**` segment to match at any depth.

#### Folder names that contain pattern characters

A folder name can contain `*`, `?`, `[`, or `]` (`[WIP] project`, `notes (draft?)`). An entry with those characters is read as a pattern, and also as the path it spells when that path exists. A deny covers both readings, and an allow allows both. A folder created later counts from the next command. Write a deny for such a folder without a trailing `/**`. With it, on Linux an `allowRead` beneath the folder opens only what is created later.

To name a path and nothing else, write `{ "path": "/work/*.env", "literal": true }` in place of the string. The entry is never a pattern, so it can deny a file that is not there yet. `denyRead`, `allowRead`, `allowWrite`, and `denyWrite` take this form, and `credentials.files` does not.

Not covered:

- On Linux, `allowWrite` and `denyWrite` still take no patterns, so a pattern beneath such a folder is skipped.
- On Linux, a `denyRead` for a path that does not exist when the command is wrapped hides nothing in that command, marked or not.
- On macOS, an allow that is also the name of a path allows everything beneath that path. Under `allowWrite: ["/work/*"]`, a command can create a folder named `*` in `/work` and, from the next command on, write everything in it. Under `allowRead` it can read everything in it, whatever a `denyRead` pattern covers there.
- On Windows, `*` and `?` cannot be part of a name, so a marked path that holds one is skipped.

#### For embedders

The four lists of `SandboxRuntimeConfig` have type `FilesystemPathEntry[]`, which is `(string | { path: string; literal: true })[]`; use `typeof entry === 'string' ? entry : entry.path` to get a path. `getFsReadConfig()` and `getFsWriteConfig()` carry marked entries in `literalDenyOnly`, `literalAllowWithinDeny`, `literalAllowOnly`, and `literalDenyWithinAllow`, so pass those objects on whole. `writeRootsOf(getFsWriteConfig())` is every path the command may write. An empty `denyOnly` does not mean that nothing is read-denied.
