# macOS

On macOS `srt` runs the command under `sandbox-exec`, with a [Seatbelt profile](https://reverse.put.as/wp-content/uploads/2011/09/Apple-Sandbox-Guide-v1.0.pdf) generated from the configuration.

## Dependencies

None. `sandbox-exec` is part of macOS.

## Network

The profile allows connections only to the localhost port where the proxies listen. `network.allowLocalBinding` also lets the command bind and accept on any local port, and connect to `localhost` on any port, without going through the proxy. `network.allowLocalPorts` opens connecting to the ports it lists, and nothing else.

On those connections, `sendfile` works over an IPv4 socket. Over an IPv6 socket it fails with `Operation not permitted`. A server that listens on every address, as a Go program does on `:8080`, has an IPv6 socket even for its IPv4 clients, so have it listen on `127.0.0.1` instead.

## Paths

The profile matches glob patterns itself, so a pattern covers files created after the command starts. A deny also holds where a symbolic link on its path leads. See [Filesystem rules](../users/filesystem.md#macos).

## macOS-only options

[Configuration](../users/configuration.md#other-options) describes each:

- `allowPty`: pseudo-terminal operations.
- `allowSysctlRead`: sysctls the command may read, by name.
- `allowAppleEvents`: `open`, `osascript`, and Apple Events. It removes code-execution isolation.
- `enableWeakerNetworkIsolation`: access to `com.apple.trustd.agent`, which Go programs need to verify TLS through a MITM proxy, and .NET programs need for every HTTPS request.
- `network.allowUnixSockets`: an allowlist of Unix socket paths. See [Network rules](../users/network.md#unix-sockets).
- `network.allowMachLookup` and `network.allowMachRegister`: Mach services the command may look up, and names it may register. See [Network rules](../users/network.md#mach-services-macos).

## Processes

A command can signal only the processes of its own sandbox, including ones that start a session of their own. `kill` of any other process fails with `Operation not permitted`, whether it runs outside any sandbox or under another `srt` command.

It sees the machine's other processes only in part. `kern.proc.all`, which psutil reads to enumerate them, gives every process's pid, parent, uid, and 16-character name. The profile refuses the rest of what a process could read about another one: its arguments, its environment, its path, its task information, its working directory, and its open files. The read fails with `Operation not permitted`, psutil raises `AccessDenied`, and the system log records a line such as `Sandbox: python3.10(15105) deny(1) process-info-pidinfo others [sleep(15074)]` (measured on macOS 27.0). `srt` does not report these as violations, because a tool that scans processes, such as `lsof`, is refused once for every process the user runs.

The command runs in a session of its own. macOS does not apply that refusal to the processes of the command's own process group, and a command can move itself into any other process group of its session with `setpgid`. Left in its caller's session, a command could read `srt`, whose environment holds the real value of each `credentials.envVars` entry, the program that started it, and the other jobs of its terminal. In a session of its own it can read none of them: `setpgid` into a group of another session fails with `Operation not permitted` (measured on macOS 27.0). The one process of that session outside the sandbox is the monitor of `srt-session` (below), whose arguments and environment are the wrap's: the profile, the command, and the environment the command starts with.

`lsof` shows only the files and sockets of the sandbox's own processes. `lsof -i :3000` does not find a server that runs outside, and `lsof -p` of an outside process prints nothing and exits 1.

### Session and terminal

The wrap starts the command through `srt-session`, `vendor/macos-session/bin/srt-session` in the package or the file `macosSessionHelperPath` names, which runs outside the sandbox before `sandbox-exec`. The process a caller starts is `srt-session`, and it stands in for the command:

- It exits with the command's status, or by the signal that ended the command.
- It passes `SIGINT`, `SIGQUIT`, `SIGTERM`, `SIGHUP`, `SIGUSR1`, `SIGUSR2`, `SIGTSTP`, `SIGCONT`, and `SIGWINCH` on to the command's process group. When the command stops on a `SIGTSTP` sent to `srt-session`, `srt-session` stops too, and only itself.
- When it is killed, or the process that started it exits, it kills the command's process group, as `--die-with-parent` does on Linux.

When standard input and standard output are both a terminal, the command gets a terminal of its own, and `srt-session` copies what is typed to it and what it prints back. Ctrl-C, Ctrl-Z and `fg`, a window resize, and a prompt that reads `/dev/tty`, such as `ssh`'s or `git`'s password prompt, work as they do on the caller's terminal. While the command runs in the foreground, `srt-session` keeps the caller's terminal in raw mode, and puts its mode back when the command exits or stops; its monitor puts it back when `srt-session` is killed. A command still needs `allowPty` to change the mode of its own terminal, as an editor does.

Otherwise, as in a pipeline such as `srt git log | less`, or with input or output redirected, the command has no controlling terminal. It keeps the caller's descriptors, and opening `/dev/tty` fails with `Device not configured`.

The terminal's job control does not reach a command that has no controlling terminal. With standard input on the terminal and output elsewhere, a command in the background that reads its input takes what is typed at the shell instead of stopping with `Stopped`. For example, `srt cat > out &` reads the lines meant for the shell (measured on macOS 27.0). Give a command you run in the background its input another way, such as `< /dev/null`. A sandboxed command could already do this by starting a session of its own with `setsid`.

`srt-session` gives the command a terminal of its own only on the terminal that is its caller's controlling terminal. A caller that has left its terminal's session but kept the terminal as standard input and output, such as a Node `spawn` with `detached: true` and `stdio: 'inherit'`, gets the pipeline behavior above, with the terminal's descriptors passed through.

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

## Chromium, Playwright, and Puppeteer

The processes of a Chromium browser find each other through a Mach service that the browser registers. Without settings for it, the browser ends at startup:

```
bootstrap_check_in org.chromium.Chromium.MachPortRendezvousServer.62041: Permission denied (1100)
```

Allow the name in both lists. With only `allowMachRegister`, the browser starts and then hangs, and `srt` prints a warning.

```json
{
  "network": {
    "allowedDomains": ["example.com"],
    "deniedDomains": [],
    "allowMachRegister": ["org.chromium.Chromium.MachPortRendezvousServer.*"],
    "allowMachLookup": ["org.chromium.Chromium.MachPortRendezvousServer.*"]
  },
  "filesystem": {
    "denyRead": [],
    "allowWrite": ["."],
    "denyWrite": []
  }
}
```

This is the name of the headless shell, which Playwright starts by default and Puppeteer starts with `headless: 'shell'`. The name begins with the application's bundle identifier, so another browser or an Electron application has its own, which the error shows. [Limitations](../security/limitations.md#mach-services-macos) says what the setting gives a command.

The browser also has to be started with these options:

- **`--no-sandbox`.** Chromium's own sandbox does not start inside this one. Playwright passes the flag unless `chromiumSandbox` is `true`. Puppeteer needs it in `args`. A page that takes over one of the browser's processes is then held by the rules of `srt`, and not by Chromium's.
- **The proxy.** Chromium does not read `HTTPS_PROXY`, and without the proxy a page fails with `net::ERR_NAME_NOT_RESOLVED`. With it, a domain that is not allowed fails with `net::ERR_TUNNEL_CONNECTION_FAILED`. For Playwright:

  ```js
  const { protocol, host, username, password } = new URL(
    process.env.HTTPS_PROXY,
  )
  const browser = await chromium.launch({
    proxy: {
      server: `${protocol}//${host}`,
      username: decodeURIComponent(username),
      password: decodeURIComponent(password),
      bypass: 'localhost,127.0.0.1',
    },
  })
  ```

  For Puppeteer, pass `--proxy-server=${protocol}//${host}` in `args`, and call `page.authenticate()` with the same decoded `username` and `password`. Without the decoding the proxy still accepts the login, but does not know which command a connection belongs to, so its violations are not reported for the command.

- **`pipe: true`, for Puppeteer.** By default Puppeteer connects to the browser on a `localhost` port, which needs `network.allowLocalBinding`.

Two more things a browser test may need:

- **A local server.** A test that starts a server and opens it on `localhost`, such as one with Playwright's `webServer`, needs `network.allowLocalBinding`. With the `proxy` option it also needs the `bypass` above: Playwright otherwise sends `localhost` to the proxy, which answers 403.
- **The temporary folder.** `srt` sets `TMPDIR` to `/tmp/claude` and does not create it. If a script that launches the browser fails with `ENOENT` and `mkdtemp '/tmp/claude/`, run `mkdir -p "$TMPDIR"` first.

Playwright can also start the full Chrome for Testing, with `channel: 'chromium'`. It needs more:

- The names `com.google.chrome.for.testing.MachPortRendezvousServer.*` in both lists.
- `"allowUnixSockets": ["/private/tmp/claude"]`, and `MAC_CHROMIUM_TMPDIR=/tmp/claude` in the command's environment. Spelled `/tmp/claude`, the setting has no effect if the folder does not exist when the command starts.
- `--disable-gpu` in `args`. Without it a screenshot fails with `Unable to capture screenshot`.

Puppeteer's `headless: true` starts the full Chrome too, and does not work in the sandbox: Chrome exits at startup even with these settings. Use `headless: 'shell'`.

Measured on macOS 27.0 (arm64) with Chromium 161, Playwright 1.66.1, and Puppeteer 26.3.0.

## .NET

A .NET program starts with none of the macOS-only options. These need more:

- **HTTPS, and so `dotnet restore`.** Every HTTPS request fails with `The SSL connection could not be established`, and a restore that downloads a package fails with `error NU1301`, even when the domain is allowed. .NET verifies certificates through `com.apple.trustd.agent`, which `enableWeakerNetworkIsolation` opens. Read [what it gives a command](../security/limitations.md#enableweakernetworkisolation-macos) first. A project whose packages were restored outside the sandbox builds without it.
- **A build of several projects.** `dotnet build` hangs for minutes, and may then print `Build FAILED.` with `0 Error(s)`. MSBuild reaches its worker processes through Unix sockets, which the profile refuses. Build one project at a time, with `dotnet build -m:1`.
- **The temporary folder.** `srt` sets `TMPDIR` to `/tmp/claude` and does not create it. Without the folder, `dotnet build` of .NET 10 and 11 fails with `error MSB1025`, and a .NET 6 program ends at startup with `Failed to create CoreCLR, HRESULT: 0x80004005`. Run `mkdir -p "$TMPDIR"` first.
- **Listing connections.** `IPGlobalProperties.GetActiveTcpConnections()`, `GetActiveTcpListeners()`, and `GetActiveUdpListeners()` never return. .NET repeats the refused read without end. To let them work, list the sysctls they read:

  ```json
  {
    "allowSysctlRead": [
      "net.inet.tcp.pcblist",
      "net.inet.tcp.pcbcount",
      "net.inet.udp.pcblist",
      "net.inet.udp.pcbcount"
    ]
  }
  ```

  The command can then read the connections of the whole machine. See [Limitations](../security/limitations.md#allowsysctlread-macos).

- **Network statistics.** `GetTcpIPv4Statistics()`, `GetUdpIPv4Statistics()`, and `GetIPv4GlobalStatistics()` throw `NetworkInformationException`. They work with `net.inet.tcp.stats`, `net.inet.tcp.pcbcount`, `net.inet.udp.stats`, `net.inet.udp.pcbcount`, `net.inet.ip.stats`, `net.inet.ip.ttl`, and `net.inet.ip.forwarding` in `allowSysctlRead`.

Measured on macOS 27.0 (arm64) with .NET 6.0.36, 8.0.34, 9.0.23, 10.0.16, and 11.0.1.

## Violation log

`srt` reads the system's sandbox violation log. See [Troubleshooting](../users/troubleshooting.md#macos).
