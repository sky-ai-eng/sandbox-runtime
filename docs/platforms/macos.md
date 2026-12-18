# macOS

On macOS `srt` runs the command under `sandbox-exec`, with a [Seatbelt profile](https://reverse.put.as/wp-content/uploads/2011/09/Apple-Sandbox-Guide-v1.0.pdf) generated from the configuration.

## Dependencies

None. `sandbox-exec` is part of macOS.

## Network

The profile allows connections only to the localhost port where the proxies listen. `network.allowLocalBinding` also lets the command bind and accept on any local port, and connect to `localhost` on any port, without going through the proxy.

## Paths

The profile matches glob patterns itself, so a pattern covers files created after the command starts. See [Filesystem rules](../users/filesystem.md#macos).

## macOS-only options

[Configuration](../users/configuration.md#other-options) describes each:

- `allowPty`: pseudo-terminal operations.
- `allowAppleEvents`: `open`, `osascript`, and Apple Events. It removes code-execution isolation.
- `enableWeakerNetworkIsolation`: access to `com.apple.trustd.agent`, which Go programs need to verify TLS through a MITM proxy.
- `network.allowUnixSockets`: an allowlist of Unix socket paths. See [Network rules](../users/network.md#unix-sockets).

## Processes

A command can signal only the processes of its own sandbox, including ones that start a session of their own. `kill` of any other process fails with `Operation not permitted`, whether it runs outside any sandbox or under another `srt` command.

It sees the machine's other processes only in part. `kern.proc.all`, which psutil reads to enumerate them, gives every process's pid, parent, uid, and 16-character name. The profile refuses the rest of what a process could read about another one: its arguments, its environment, its path, its task information, its working directory, and its open files. The read fails with `Operation not permitted`, psutil raises `AccessDenied`, and the system log records a line such as `Sandbox: python3.10(15105) deny(1) process-info-pidinfo others [sleep(15074)]` (measured on macOS 27.0). `srt` does not report these as violations, because a tool that scans processes, such as `lsof`, is refused once for every process the user runs.

macOS does not apply that refusal to the processes of the command's own process group, and the command can move itself into any other process group of its session with `setpgid`. So the arguments and environment of every process in the command's session stay readable (measured on macOS 27.0). That session holds `srt` itself, and, unless it gave the sandbox a session of its own, the program that ran `srt` or called the library, and in a terminal the shell and the other jobs started in that terminal. `srt`'s own environment holds the real value of each `credentials.envVars` entry, so on macOS a command can read a withheld or masked variable from `srt`'s process. A program that keeps a secret in its own arguments or environment starts the sandbox in a session of its own, for example with `detached: true` in Node's `spawn` or `Setsid` in Go. A process group of its own is not enough, because the command can join the program's group. `srt` does not give the command a session of its own, so that the command keeps the terminal as its controlling terminal when it runs interactively.

`lsof` shows only the files and sockets of the processes it can read: the sandbox's own and those of its process group. `lsof -i :3000` does not find a server that runs outside, and `lsof -p` of an outside process prints nothing and exits 1.

### `ps`, `pgrep`, `pkill`, and `killall`

In the sandbox these four are the runtime's own, which list and signal only the processes of the command's sandbox. The wrap puts their folder, `vendor/macos-process-tools/bin` in the package, first on the command's `PATH`. They print the columns macOS's own print, and take the options scripts commonly use:

- `ps`: `-A`, `-a`, `-c`, `-e`, `-f`, `-G`, `-j`, `-L`, `-m`, `-O`, `-o`, `-p`, `-r`, `-T`, `-t`, `-U`, `-u`, `-w`, `-x`, and the form without a dash, such as `ps aux`.
- `pgrep` and `pkill`: `-a`, `-F`, `-f`, `-G`, `-g`, `-i`, `-l`, `-n`, `-o`, `-P`, `-t`, `-U`, `-u`, `-v`, `-x`, pgrep's `-d` and `-q`, and pkill's `-signal`.
- `killall`: `-c`, `-l`, `-m`, `-q`, `-s`, `-t`, `-u`, `-v`, `-z`, and `-SIGNAL`.

Another option fails with `option -M is not supported in this sandbox`. `ps` with no options lists the processes that have the command's terminal, or, when it has none, as a sandboxed command seldom does, the processes that have none. `%CPU` is a process's CPU time over its lifetime.

macOS's own copies don't run in a sandbox. A command gets them when it names one by its path, when it sets a `PATH` without the runtime's folder, or when it starts a login shell, such as `bash -l` or `zsh -l`, whose `path_helper` moves the folder after `/bin`:

- `/bin/ps` and `/usr/bin/top` are setuid root, and macOS does not run a setuid program in a sandbox. A shell reports `/bin/ps: Operation not permitted` and exit status 126. `top` has no replacement.
- `/usr/bin/pgrep` and `/usr/bin/pkill` get the process list from `sysmond`, which the profile does not allow. They print `sysmon request failed with error: sysmond service not found` and `pgrep: Cannot get process list`, and exit 3. Allowing `com.apple.sysmond` in `network.allowMachLookup` lets them run, and they then list every process on the machine, root's included, with its arguments. With that setting, `pgrep` by name still runs the runtime's, which lists only the sandbox's processes.
- `/usr/bin/killall` fails with `killall: could not sysctl(KERN_PROC): Operation not permitted`.

A package without its `vendor/` folder, as some bundlers leave it, has none of the four, and the names find macOS's own.

### Other commands

To keep track of a process it starts in the background, a command can record `$!`, check the process with `kill -0 <pid>`, and stop it with `kill <pid>`. `lsof -p <pid>` of its own process and `/usr/bin/time -l` work.

## Violation log

`srt` reads the system's sandbox violation log. See [Troubleshooting](../users/troubleshooting.md#macos).
