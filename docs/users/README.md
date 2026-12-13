# Using srt

For people who run commands under `srt`, from the command line or from a program that embeds the library.

1. [The `srt` command](cli.md): flags, the settings file, and updating the configuration while a command runs.
2. [Configuration](configuration.md): where the settings file lives, a full example, and every option that is not a network or filesystem rule.
3. [Network rules](network.md): domain allow and deny lists, the resolved-address check, TLS termination options, request rewriting, and Unix sockets.
4. [Filesystem rules](filesystem.md): read and write rules, and path syntax on each platform.
5. [Files that are always write-protected](protected-files.md): shell profiles, git hooks, and the other names no configuration can make writable.
6. [Example configurations](examples.md): an MCP server, GitHub access, and a workspace-only setup.
7. [Using the library](library.md): `SandboxManager`, violation attribution, the ask callback, and per-command network lists.
8. [srt-proxy](srt-proxy.md): the HTTP proxy on its own, with an external decider.
9. [Troubleshooting](troubleshooting.md): finding out what was blocked, and known tool issues.
