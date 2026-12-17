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

It is not hidden from the machine's other processes. It can list every process (`kern.proc.all`, which psutil reads to enumerate them), and it can read the name, path, working directory, open files, and arguments of every process its user runs. It cannot read their environment. macOS's sandbox does not restrict these reads, so no setting removes them.

Some process commands don't run:

- `ps` and `top` are setuid root, and macOS does not run a setuid program in a sandbox. A shell reports `/bin/ps: Operation not permitted` and exit status 126.
- `pgrep` and `pkill` get the process list from `sysmond`, which the profile does not allow. They print `sysmon request failed with error: sysmond service not found` and `pgrep: Cannot get process list`, and exit 3. Allowing `com.apple.sysmond` in `network.allowMachLookup` lets them run, and they then list every process on the machine, root's included, with its arguments.
- `killall` fails with `killall: could not sysctl(KERN_PROC): Operation not permitted`.

To keep track of a process it starts in the background, a command can record `$!`, check the process with `kill -0 <pid>`, and stop it with `kill <pid>`. `lsof -p <pid>` and `/usr/bin/time -l` work.

## Violation log

`srt` reads the system's sandbox violation log. See [Troubleshooting](../users/troubleshooting.md#macos).
