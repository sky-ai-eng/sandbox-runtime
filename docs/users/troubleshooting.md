# Troubleshooting

## Finding out what was blocked

A blocked file operation fails with a permission error, usually `EPERM` (`Operation not permitted`). `srt --debug` (or `SRT_DEBUG` in the environment) makes `srt` log what it does.

### macOS

`srt` reads the system's sandbox violation log, and a program embedding the library gets the entries through `SandboxViolationStore`. To watch the log yourself:

```bash
# View sandbox violations in real-time
/usr/bin/log stream --predicate 'eventMessage CONTAINS "CMD64_"' --style compact
```

Name `log` by its path: in zsh, `log` alone is a builtin of the shell. Each violation is followed by a line that starts with `CMD64_` and holds the base64 of its [attribution key](library.md#violation-attribution).

### Linux

Bubblewrap does not report what it blocks. Use `strace` to find the failing calls:

```bash
# Trace all denied operations
strace -f srt <your-command> 2>&1 | grep EPERM

# Trace specific file operations
strace -f -e trace=open,openat,stat,access srt <your-command> 2>&1 | grep EPERM

# Trace network operations
strace -f -e trace=network srt <your-command> 2>&1 | grep EPERM
```

## Jest

Run Jest with `--no-watchman`:

```bash
srt jest --no-watchman
```

Watchman accesses files outside the sandbox boundaries, which will trigger permission errors. Disabling it allows Jest to run with the built-in file watcher instead.

## Tools that fail under the sandbox

- **Linux:** programs that sandbox themselves with user namespaces, such as Chromium, Electron, and rootless podman. See [Nested user namespaces](../platforms/linux.md#nested-user-namespaces).
- **Linux:** programs that ignore the proxy environment variables. See [Programs that ignore the proxy variables](../platforms/linux.md#programs-that-ignore-the-proxy-variables).
- **macOS:** Go programs that verify TLS through a MITM proxy, and commands that use `open` or `osascript`. See `enableWeakerNetworkIsolation` and `allowAppleEvents` in [Configuration](configuration.md#other-options).
- **macOS:** .NET programs that use HTTPS, `dotnet restore`, and `dotnet build` of several projects. See [.NET](../platforms/macos.md#net).
- **macOS:** Chromium, and so Playwright and Puppeteer. It ends at startup with `MachPortRendezvousServer` and `Permission denied (1100)`. See [Chromium, Playwright, and Puppeteer](../platforms/macos.md#chromium-playwright-and-puppeteer).
- **macOS:** `top`, and `ps`, `pgrep`, `pkill`, or `killall` named by their path, such as `/bin/ps`. See [Processes](../platforms/macos.md#processes).
- **macOS:** tools that inspect processes outside the sandbox, such as `lsof -i` and psutil's `cmdline()`. They see only the sandbox's own processes. See [Processes](../platforms/macos.md#processes).
- **macOS:** a prompt that reads `/dev/tty`, such as `ssh`'s password prompt, in a pipeline or with input or output redirected. It fails with `Device not configured`, because the command has a terminal of its own only when its input and output are both one. See [Session and terminal](../platforms/macos.md#session-and-terminal).
- **Windows:** tools built on the operating system's TLS stack, such as `System32\curl.exe`, PowerShell's web cmdlets, and `dotnet restore`. See [Windows security model](../platforms/windows/security-model.md#the-child-token-and-kept-write-grants).
- **git** with a credential helper given on its command line, such as `git -c credential.helper=osxkeychain`. git hands that helper the proxy's credential to store, and may print `fatal: failed to store`. A helper from a git config file is given it only when a tool, such as pre-commit, removes `GIT_CONFIG_PARAMETERS` before it runs git.
- **JVM tools** that fail to start with a `JAVA_TOOL_OPTIONS` error. See [JVM tools](network.md#jvm-tools-macos-and-linux).
