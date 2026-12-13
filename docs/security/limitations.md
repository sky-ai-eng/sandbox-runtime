# Limitations

## Network filtering

The network filtering system operates by restricting the domains that processes are allowed to connect to. It does not otherwise inspect the traffic passing through the proxy and users are responsible for ensuring they only allow trusted domains in their policy. Allowed hostnames are additionally checked against a denied set of resolved addresses before a direct dial (see [Resolved-address check](../users/network.md#resolved-address-check)), so a permitted name cannot be pointed at loopback, link-local, this host's own addresses or an IP you listed in `deniedDomains`; other private ranges are only covered if you list them in `deniedResolvedAddresses` (a wildcard entry on a domain whose DNS you do not control can otherwise be aimed at services on your LAN), and connections that leave through `parentProxy`/`mitmProxy` rely on that hop for the equivalent check.

Allowing a broad domain such as `github.com` can allow data exfiltration: a process that can reach it can push to any repository there. In some cases the filter can also be bypassed through [domain fronting](https://en.wikipedia.org/wiki/Domain_fronting). A program embedding the library can inspect and refuse individual requests with `filterRequest` and [TLS termination](tls-termination.md).

## Unix sockets

The `allowUnixSockets` configuration can inadvertently grant access to powerful system services that could lead to sandbox bypasses. For example, if it is used to allow access to `/var/run/docker.sock` this would effectively grant access to the host system through exploiting the docker socket. Users are encouraged to carefully consider any unix sockets that they allow through the sandbox.

## Broad write access

Overly broad filesystem write permissions can enable privilege escalation attacks. Allowing writes to directories containing executables in `$PATH`, system configuration directories, or user shell configuration files (`.bashrc`, `.zshrc`) can lead to code execution in different security contexts when other users or system processes access these files.

## Where the package is installed

Install it outside every allowed write path (a global prefix outside them, or `npx` run from outside the project). A copy in `<project>/node_modules/` with the project writable can be rewritten by a sandboxed command, and the next `srt` there runs the result unsandboxed. `checkDependencies()` returns a warning for a copy placed like that, also logged under `SRT_DEBUG`. A copy compiled into an application is unaffected.

## `enableWeakerNestedSandbox` (Linux)

The Linux implementation provides strong filesystem and network isolation but includes an `enableWeakerNestedSandbox` mode that enables it to work inside of Docker environments without privileged namespaces. This option considerably weakens security and should only be used in cases where additional isolation is otherwise enforced.

## `enableWeakerNetworkIsolation` (macOS)

The `enableWeakerNetworkIsolation` option re-enables access to `com.apple.trustd.agent`, which is needed for Go programs to verify TLS certificates via the macOS Security framework. This opens a potential data exfiltration vector through the trustd service and should only be enabled when Go TLS verification is required (e.g., when using `httpProxyPort` with a MITM proxy and custom CA).

## `allowAppleEvents` (macOS)

The `allowAppleEvents` option re-enables sending Apple Events and Launch Services open requests (`(allow appleevent-send)`, `(allow lsopen)`, and mach-lookups for `com.apple.coreservices.appleevents`, `com.apple.CoreServices.coreservicesd`, and `com.apple.coreservices.quarantine-resolver`), which `open`, `osascript`, and URL-opening helpers require. With these allowed, a sandboxed command can launch arbitrary applications with no user prompt, and launched applications run outside the sandbox entirely — so this option removes code-execution isolation, not just weakens it. Scripting already-running applications via Apple Events is additionally gated by macOS TCC automation consent, but launching via `open` is not. Only enable this when commands inside the sandbox genuinely need to open URLs or applications.

## Platform pages

- Linux: [Nested user namespaces](../platforms/linux.md#nested-user-namespaces), [Unix socket blocking](../platforms/linux.md#unix-socket-blocking), and [Programs that ignore the proxy variables](../platforms/linux.md#programs-that-ignore-the-proxy-variables).
- Windows: [Known limitations](../platforms/windows/limitations.md), and [Shared machines](../platforms/windows/profile-read.md#shared-machines).
