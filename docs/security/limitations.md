# Limitations

## Network filtering

Network filtering restricts the domains that processes may connect to. It does not otherwise inspect the traffic passing through the proxy. You are responsible for allowing only trusted domains.

Allowed hostnames are also checked against a set of denied resolved addresses before a direct dial (see [Resolved-address check](../users/network.md#resolved-address-check)). A permitted name therefore cannot be pointed at loopback, link-local, this host's own addresses, or an IP you listed in `deniedDomains`. Other private ranges are covered only if you list them in `deniedResolvedAddresses`. Without that, a wildcard entry on a domain whose DNS you do not control can be aimed at services on your LAN. Connections that leave through `parentProxy` or `mitmProxy` rely on that hop for the equivalent check.

Allowing a broad domain such as `github.com` can allow data exfiltration: a process that can reach it can push to any repository there. In some cases the filter can also be bypassed through [domain fronting](https://en.wikipedia.org/wiki/Domain_fronting). A program embedding the library can inspect and refuse individual requests with `filterRequest` and [TLS termination](tls-termination.md).

## Unix sockets

`allowUnixSockets` can grant access to powerful system services and lead to sandbox bypasses. For example, allowing `/var/run/docker.sock` effectively gives the sandbox access to the host through Docker. Consider carefully which unix sockets you allow.

## Broad write access

Overly broad filesystem write permissions can enable privilege escalation. Allowing writes to any of these can lead to code execution in other security contexts when other users or system processes use the files:

- Directories containing executables in `$PATH`.
- System configuration directories.
- User shell configuration files (`.bashrc`, `.zshrc`).

`srt` itself starts no `bwrap` or `socat` that a command it wrapped could have written: it takes the next one on `PATH`, or fails. This does not hold for a command that ran with `filesystem.disabled`, which may write anything you can. Nor does it hold for a command of another `srt` process that had other write paths, since `srt` knows only those of its own process. System program folders such as `/usr/bin` are always trusted. If commands may write those, or `PATH` holds a folder that only some configurations make writable, set `bwrapPath` and `socatPath`.

`srt` keeps its own commands from replacing the sockets of its proxies in the temp folder, but not the commands of another `srt` process that may write there.

## Where the package is installed

Install the package outside every allowed write path, using a global prefix outside them or `npx` run from outside the project. A copy in `<project>/node_modules/` with the project writable can be rewritten by a sandboxed command, and the next `srt` there runs the result unsandboxed.

`checkDependencies()` returns a warning for a copy placed like that, also logged under `SRT_DEBUG`. A copy compiled into an application is unaffected.

## `enableWeakerNestedSandbox` (Linux)

The Linux implementation provides strong filesystem and network isolation. The `enableWeakerNestedSandbox` mode lets it work inside Docker environments without privileged namespaces. It considerably weakens security. Use it only where additional isolation is otherwise enforced.

## `enableWeakerNetworkIsolation` (macOS)

`enableWeakerNetworkIsolation` re-enables access to `com.apple.trustd.agent`, which Go programs need to verify TLS certificates through the macOS Security framework. This opens a potential data exfiltration vector through the trustd service. Enable it only when Go TLS verification is required, for example when using `httpProxyPort` with a MITM proxy and custom CA, or for a [.NET](../platforms/macos.md#net) program that makes HTTPS requests.

## `allowAppleEvents` (macOS)

`allowAppleEvents` re-enables sending Apple Events and Launch Services open requests: `(allow appleevent-send)`, `(allow lsopen)`, and mach-lookups for `com.apple.coreservices.appleevents`, `com.apple.CoreServices.coreservicesd`, and `com.apple.coreservices.quarantine-resolver`. `open`, `osascript`, and URL-opening helpers require them.

With these allowed, a sandboxed command can launch arbitrary applications with no user prompt, and launched applications run outside the sandbox entirely. The option removes code-execution isolation.

Scripting already-running applications through Apple Events is also gated by macOS TCC automation consent, but launching through `open` is not. Enable this only when commands inside the sandbox need to open URLs or applications.

## Mach services (macOS)

A service listed in `network.allowMachLookup` runs outside the sandbox, and the command can ask it for anything it does for the user's programs. `"*"` opens every service.

A name listed in `network.allowMachRegister` lets the command stand in for the program that normally has it:

- A process outside the sandbox that looks the name up reaches the command, and what it sends goes to the command.
- A command that takes the name first keeps it from the program outside. A command that may register `org.chromium.Chromium.MachPortRendezvousServer.*` can take the names of browsers that have not started yet, and a Chromium outside the sandbox then ends at startup (measured on macOS 27.0). The names stay taken until the processes that hold them exit, including any the command leaves running in the background.

List the narrowest prefix that works, and no name whose callers send it secrets. Names under `com.apple.` and `org.h5l.` cannot be listed. A name of macOS's own that has neither prefix can be, such as `mul-xpc (Apple)_OpenStep`, a spelling service.

## `allowSysctlRead` (macOS)

A sysctl listed in `allowSysctlRead` can describe the whole machine, not only the command. `net.inet.tcp.pcblist` and `net.inet.udp.pcblist`, which [.NET](../platforms/macos.md#net) reads to list connections, give the addresses and ports of every program's connections and listeners (measured on macOS 27.0).

## Other processes (macOS)

On macOS, a sandboxed command sees every process's pid, parent, uid, and 16-character name, through `kern.proc.all`, which the profile allows because psutil and other tools list processes with it. It cannot read another process's arguments, environment, path, working directory, or open files. See [Processes](../platforms/macos.md#processes).

## Platform pages

- macOS: [Processes](../platforms/macos.md#processes), for what a command can see of the machine's other processes.
- Linux: [Processes](../platforms/linux.md#processes), [Nested user namespaces](../platforms/linux.md#nested-user-namespaces), [Unix socket blocking](../platforms/linux.md#unix-socket-blocking), and [Programs that ignore the proxy variables](../platforms/linux.md#programs-that-ignore-the-proxy-variables).
- Windows: [Known limitations](../platforms/windows/limitations.md), and [Shared machines](../platforms/windows/profile-read.md#shared-machines).
