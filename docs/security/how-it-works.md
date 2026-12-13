# How the sandbox works

`srt` restricts a command and every process the command starts, with mechanisms the operating system enforces. It applies filesystem rules and network rules together, because each depends on the other. File rules alone leave a command free to send anything it can read to any host. Network rules alone leave it free to read credentials, such as SSH keys, and send them through whatever hosts are allowed.

## Filesystem

| Platform | Mechanism                                                                                              |
| -------- | ------------------------------------------------------------------------------------------------------ |
| macOS    | `sandbox-exec` with a Seatbelt profile generated from the configuration                                |
| Linux    | bubblewrap, which bind-mounts paths read-only or read-write and mounts over read-denied paths          |
| Windows  | inheriting explicit ACEs for the sandbox account on the configured paths, and a write-restricted token |

Reads are allowed everywhere by default, and writes are denied everywhere by default. [Filesystem rules](../users/filesystem.md) describes the options. Some files stay write-protected whatever the configuration says: see [Files that are always write-protected](../users/protected-files.md).

## Network

A sandboxed command cannot open a connection of its own. `srt` runs an HTTP proxy and a SOCKS5 proxy on the host, outside the sandbox, and the proxies apply the domain allow and deny lists to each connection. The HTTP proxy carries HTTP and HTTPS. The SOCKS5 proxy carries other TCP traffic, such as SSH and database connections.

Each platform keeps the command from connecting any other way:

- **Linux**: The network namespace of the sandboxed process is removed entirely, so all network traffic must go through the proxies running on the host. The proxies listen on Unix sockets that are bind-mounted into the sandbox, and `socat` bridges to them.

- **macOS**: The Seatbelt profile allows communication only to a specific localhost port. The proxies listen on this port.

- **Windows**: A machine-wide WFP filter set blocks outbound connections made by processes running as the `srt-sandbox` account except loopback to the proxy port range. The proxies listen inside that range. The filters do not follow a sandboxed process that puts a different token on a thread before creating a socket, nor traffic that a system service carries on its behalf; see the Windows [Known limitations](../platforms/windows/limitations.md)

Environment variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and others) point tools at the proxies. A process that ignores the variables is still blocked from connecting directly.

[Network rules](../users/network.md) describes the lists, the check on the addresses an allowed name resolves to, and how git over SSH and JVM tools reach the proxy. With [TLS termination](tls-termination.md) the proxy also decrypts HTTPS, so that a program embedding the library can filter requests and inject credentials.

## Unix sockets

Unix domain sockets are blocked by default: by the Seatbelt profile on macOS, and by a seccomp filter on Linux that refuses to create one. See [Unix sockets](../users/network.md#unix-sockets) and, for the filter, [Unix socket blocking](../platforms/linux.md#unix-socket-blocking).

## Violations

A blocked operation fails inside the sandbox, usually with `EPERM`. `srt` records what it can observe in a violation store that a program embedding the library reads. See [Troubleshooting](../users/troubleshooting.md#finding-out-what-was-blocked) and [Violation attribution](../users/library.md#violation-attribution).
