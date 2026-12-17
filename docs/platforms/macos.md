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

The machine's other processes are not hidden from it. It can read the arguments and the environment of every process its user runs. For a program that is part of macOS, such as `/bin/sleep`, macOS leaves the environment out. No profile rule prevents this read, so a secret in the environment of one of the user's programs, such as an API key exported in a terminal that then starts `node`, can be read by any sandboxed command (measured on macOS 27.0).

The profile also lets the command list every process (`kern.proc.all`, which psutil reads to enumerate them) and read the name, path, working directory, and open files of every process its user runs. A profile rule could refuse those reads, and this profile does not add one, because programs that inspect other processes would then fail.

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

To keep track of a process it starts in the background, a command can record `$!`, check the process with `kill -0 <pid>`, and stop it with `kill <pid>`. `lsof -p <pid>` and `/usr/bin/time -l` work.

## Violation log

`srt` reads the system's sandbox violation log. See [Troubleshooting](../users/troubleshooting.md#macos).
