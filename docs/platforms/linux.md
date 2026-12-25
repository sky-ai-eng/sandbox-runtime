# Linux

On Linux `srt` runs the command under [bubblewrap](https://github.com/containers/bubblewrap), in a network namespace of its own and with a seccomp filter.

## Dependencies

| Package      | Used for                        | Ubuntu/Debian                | Fedora                   | Arch                   |
| ------------ | ------------------------------- | ---------------------------- | ------------------------ | ---------------------- |
| `bubblewrap` | Container runtime               | `apt-get install bubblewrap` | `dnf install bubblewrap` | `pacman -S bubblewrap` |
| `socat`      | Socket relay for proxy bridging | `apt-get install socat`      | `dnf install socat`      | `pacman -S socat`      |

The package includes static `apply-seccomp` binaries for x64 and arm64. On another architecture there is no Unix socket blocking; see [Unix socket blocking](#unix-socket-blocking).

## Supported bubblewrap versions

bubblewrap 0.4.0 and later work, with two exceptions. `git add -A` fails in the sandbox before 0.5.0 (see [Files that are always write-protected](../users/protected-files.md#linux)). And a `denyRead` entry or credential mask that names a path that is not a regular file (a fifo, a socket, or a device node) needs bubblewrap 0.5.0 or newer. An older version fails on these paths.

`checkDependencies()` returns a warning that names the version when bubblewrap is older than 0.5.0. It is a warning, not a refusal.

## Ubuntu 24.04 and later

These releases enable `kernel.apparmor_restrict_unprivileged_userns` by default. The setting strips capabilities from new user namespaces, which bubblewrap and the seccomp isolation layer need. Disable the restriction with:

```bash
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
```

or add an AppArmor profile that grants `userns` to the relevant binaries.

## Running as root

A caller with euid 0 needs `CAP_SETFCAP` in its capability bounding set. Without it, every sandboxed command fails with `Operation not permitted` while writing a uid map, and `initialize()` refuses to start. To fix it, do one of these:

- Grant `CAP_SETFCAP` to the calling process. Docker's default set has it; `capsh --drop=cap_setfcap` and `CapabilityBoundingSet=` remove it.
- Run as a non-root user. None of this applies to a non-root caller.

Prefer a non-root caller. A root caller's command keeps a full capability set inside the helper's nested namespace, so the filesystem policy there rests on the namespace filter alone (see [Nested user namespaces](#nested-user-namespaces)).

## Nested user namespaces

A sandboxed command cannot create a user namespace. Write denies are read-only bind mounts, and a command in a new user namespace could remove them.

The seccomp isolation layer enforces this with a second filter. It refuses `unshare` and `clone` with the user-namespace or mount-namespace flag, `setns`, `mount`, `umount2`, `pivot_root`, and the newer mount calls with `EPERM`. It refuses `clone3` with `ENOSYS`, which sends libc and language runtimes to `clone`.

Anything that sandboxes itself with user namespaces stops working. Examples are Chromium's and Electron's sandbox, rootless podman and buildah, a nested bubblewrap or `srt`, and `unshare -r`. They fail with `EPERM`, for example `unshare: unshare failed: Operation not permitted`. A root caller's command also loses `mount`, `umount`, and `setns` for its own purposes (`unshare -m`, `nsenter`, `ip netns exec`), and a direct `clone3` call has no fallback.

To allow these, set `allowNestedUserNamespaces: true`. The cost is stated under that option in [Configuration](../users/configuration.md#other-options).

Known limits:

- When no seccomp helper is in the chain (`allowAllUnixSockets` is set, or there is no helper for the architecture), bubblewrap is given `--disable-userns` instead. It refuses a new user namespace with `ENOSPC` (`No space left on device`) and nothing else. It needs bubblewrap 0.8.0 or later, not installed setuid, and `enableWeakerNestedSandbox` off. Otherwise nothing limits namespaces, and a warning is logged once per process.
- **`allowAllUnixSockets` and `enableWeakerNestedSandbox` together leave the limit off**, as `allowNestedUserNamespaces` does. Trust whoever can set those two as far as you trust whoever can set `allowNestedUserNamespaces`.
- A helper that an embedding program supplies (through `seccomp.applyPath` or `seccomp.argv0`) and that was built from an older `vendor/seccomp-src` imposes no limit, and nothing reports it. Rebuild it from the `vendor/seccomp-src` of the release you use.

## Unix socket blocking

On Linux the sandbox uses seccomp BPF (Berkeley Packet Filter) to block creation of Unix domain sockets. It blocks `socket(AF_UNIX, ...)` with `EPERM`. It also blocks `io_uring_setup`, `io_uring_enter`, and `io_uring_register`, because `IORING_OP_SOCKET` on Linux 5.19 and later would otherwise bypass the `socket()` rule.

The filter does not stop operations on Unix socket file descriptors that the command inherited from a parent process or received through `SCM_RIGHTS`.

The command runs in a nested PID namespace, so it cannot reach the helper processes that run without the filter with `ptrace` or `/proc`. If that namespace cannot be created, the command is not run.

The static `apply-seccomp` binaries cover x64 and arm64. On other architectures, set `allowAllUnixSockets: true` to sandbox without Unix socket blocking.

## Read rules and symbolic links

- An entry is matched by its own name, so a link placed at an allowed path does not reopen a denied one. Nor does a link placed above it, inside an allowed write path. See [`allowRead` through links](../users/filesystem.md#allowread-through-links-linux-and-macos).
- When an `allowRead` entry is a symlink and its target is covered by a credential mask, or by a `denyRead` entry other than the one that covers the link, the deny wins and the name is absent inside the sandbox.
- A `denyRead` entry naming a file is lifted only by an `allowRead` entry naming that same file. An `allowRead` entry that is a symlink to the file does not cancel the deny.
- A `denyRead` entry that cannot be inspected (a parent made unsearchable, or a dead network mount) hides the nearest directory above it that can be inspected. That hides more than you wrote, including carve-outs inside it. If only `/` is left, the entry mounts nothing and the deny is not enforced. The wrap logs the entry and the reason under `SRT_DEBUG`.

## Write denies on paths that do not exist yet

For a `denyWrite` path that does not exist under a writable directory, a placeholder is first created at that path: an empty, read-only file, a socket in the working directory and below it (see [Files that are always write-protected](../users/protected-files.md#linux)), or an empty directory for a missing intermediate component. It exists on the host while a sandbox is alive. For example, a `.git/config.lock` placeholder makes `git config` report "could not lock config file". The placeholder is removed afterward. If the process dies from `SIGKILL` or the OOM killer, it stays until you delete it, and a later command binds it read-only like any other path. `git status` does not list a socket that stayed; `ls -A` does.

- No placeholder is made in a directory the user cannot write and cannot make writable (another user's directory, a read-only file system). The command cannot create the path there either.
- A socket, an empty file in a home directory, and any placeholder on a Windows drive under WSL 2 (`/mnt/c`), is created when the command is wrapped, and stays until `cleanupAfterCommand()` or `reset()`.

## Large profiles

Linux limits the wrapped command string to 128 KiB (32 pages of 4 KiB). A profile that does not fit has its mounts written to an unnamed temporary file, which bubblewrap reads and no sandboxed process can reach. This needs a directory that takes an `O_TMPFILE` file (`os.tmpdir()`, else `/dev/shm`) and a readable `/proc/self/fd`. Without them, an over-long profile is refused.

Two rules for callers that run the wrapped string:

- Run it while the wrapping process is alive and before `cleanupAfterCommand()`.
- Do not call `cleanupAfterCommand()` after a wrap that threw. The wrap has already released what it held, and a second release removes the mount points of a sandbox that is still running.

bubblewrap parses at most 9000 arguments, about 3000 mounts. A profile past that limit fails at wrap time. The [mandatory deny paths](../users/protected-files.md) count toward the limit. A git repository directly inside a writable working directory takes four mounts, so about 730 repositories reach the limit by themselves. Each of its submodules takes three more, up to 500 of them. Past that, or past 10,000 directories in its `.git/modules`, that `.git/modules` is denied whole, in one mount. The error says how many of the arguments are theirs. To stay under it, run from a directory with fewer repositories or name fewer of them in `allowWrite`. A lower `mandatoryDenySearchDepth` also helps but leaves deeper repositories unprotected.

Every wrap-time refusal is a `LinuxSandboxProfileError`, exported from the package root. Branch on its `.code` (a `LinuxSandboxProfileErrorCode`), not on the message.

| `.code`                 | Meaning                                                                                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `too_many_arguments`    | More arguments than bubblewrap parses.                                                                                                                 |
| `nul_in_path`           | A mount path holds a NUL byte.                                                                                                                         |
| `args_file_unavailable` | No unnamed file could be opened to carry the mounts. `.cause` names each directory tried.                                                              |
| `command_too_long`      | The line does not fit in one shell argument, even with the mounts in a file. Also caused by what the embedding program passes in, as is `nul_in_path`. |

## Processes

The command runs in a PID namespace of its own, with a `/proc` of its own, so `ps`, `pgrep`, and `pkill` list and signal only the processes of that command. A process outside the namespace has no number in it: `kill` of the number it has outside fails with `No such process`.

Two settings change what the command sees:

- With `allowAllUnixSockets`, or where no usable seccomp helper is found, the command shares its namespace with the processes `srt` starts for it: bubblewrap's, the shell that runs the command, and the `socat` relays its network goes through. `ps` lists them, and `pkill socat` stops the relays, which cuts off the command's network.
- With `enableWeakerNestedSandbox`, where a `/proc` of its own cannot be mounted, as in an unprivileged container, the command sees the `/proc` of the namespace `srt` runs in. It can list those processes and read the arguments and environment (`/proc/<pid>/cmdline` and `/proc/<pid>/environ`) of each one its user runs. `kill` of one of those numbers fails, or signals the command's own process that has the same number in its namespace.

## Programs that ignore the proxy variables

Tools find the proxies through the environment variables `HTTP_PROXY`, `HTTPS_PROXY`, and `ALL_PROXY`. A program that does not read them cannot connect at all, because the sandbox has no other route out.
