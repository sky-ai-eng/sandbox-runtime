# Configuration

`srt` reads `~/.srt-settings.json` by default. Name another file with `--settings`:

```bash
srt --settings /path/to/srt-settings.json <command>
```

A program that embeds the library passes the same structure to `SandboxManager.initialize()` as a `SandboxRuntimeConfig`. See [Using the library](library.md).

Every object in the configuration accepts only the keys the library's `SandboxRuntimeConfig` type defines, except `windows`, which ignores keys it does not know. Any other key fails validation, so a misspelled key or an option from a newer release is an error instead of being ignored. `network.deniedDomainReasons` and `ignoreViolations` are maps, and their keys are yours to choose. `srt` validates the settings file and each `--control-fd` line. `SandboxManager.initialize()` does not run this validation, beyond refusing a `network.deniedDomains` entry no host can match, so a program that builds its config at run time checks it with `SandboxRuntimeConfigSchema.safeParse()`.

## Example

```json
{
  "network": {
    "allowedDomains": [
      "github.com",
      "*.github.com",
      "lfs.github.com",
      "api.github.com",
      "npmjs.org",
      "*.npmjs.org"
    ],
    "deniedDomains": ["malicious.com"],
    "allowUnixSockets": ["/var/run/docker.sock"],
    "allowLocalBinding": false
  },
  "filesystem": {
    "denyRead": ["~/.ssh"],
    "allowRead": [],
    "allowWrite": [".", "src/", "test/", "/tmp"],
    "denyWrite": [".env", "config/production.json"]
  },
  "ignoreViolations": {
    "*": ["/usr/bin", "/System"],
    "git push": ["/usr/bin/nc"],
    "npm": ["/private/tmp"]
  },
  "enableWeakerNestedSandbox": false,
  "allowNestedUserNamespaces": false,
  "enableWeakerNetworkIsolation": false,
  "allowAppleEvents": false
}
```

## Network and filesystem rules

- [Network rules](network.md) covers every `network.*` option.
- [Filesystem rules](filesystem.md) covers every `filesystem.*` option and the path syntax.
- [Files that are always write-protected](protected-files.md) covers `mandatoryDenySearchDepth`, `filesystem.allowGitConfig`, `filesystem.allowGitmodules`, and `filesystem.allowIdeDirectories`.

## Other options

| Option                         | Platform     | Default                  | Meaning                                                                                                                                                                                                                                                                                                                             |
| ------------------------------ | ------------ | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ignoreViolations`             | All          | none                     | Object mapping command patterns to arrays of paths where violations are ignored.                                                                                                                                                                                                                                                    |
| `enableWeakerNestedSandbox`    | Linux        | `false`                  | Weaker sandbox mode for Docker environments.                                                                                                                                                                                                                                                                                        |
| `allowNestedUserNamespaces`    | Linux        | `false`                  | Let the sandboxed command create user namespaces of its own. See [note](#allownestedusernamespaces).                                                                                                                                                                                                                                |
| `enableWeakerNetworkIsolation` | macOS        | `false`                  | Allow access to `com.apple.trustd.agent`. See [warning](#enableweakernetworkisolation).                                                                                                                                                                                                                                             |
| `allowAppleEvents`             | macOS        | `false`                  | Allow Apple Events and Launch Services open requests. See [warning](#allowappleevents).                                                                                                                                                                                                                                             |
| `allowPty`                     | macOS        | `false`                  | Allow pseudo-terminal operations (`/dev/ptmx`, `/dev/ttys*`). Not read on Linux or Windows.                                                                                                                                                                                                                                         |
| `allowSysctlRead`              | macOS        | none                     | Array of sysctls a command may read besides the built-in ones, each by its full name, such as `kern.osrevision`. A wildcard, `kern.procargs`, or `kern.procargs2` fails validation. See [note](../security/limitations.md#allowsysctlread-macos).                                                                                   |
| `javaAgentJarPath`             | macOS, Linux | packaged jar             | Absolute path to `srt-proxy-agent.jar` (see [JVM tools](network.md#jvm-tools-macos-and-linux)). Needed only if you ship the jar separately.                                                                                                                                                                                         |
| `macosSessionHelperPath`       | macOS        | packaged `srt-session`   | Absolute path to `srt-session` (see [Session and terminal](../platforms/macos.md#session-and-terminal)). Needed only if you ship it separately. It runs outside the sandbox, so a missing file, or one at or under an allowed write path (a pattern counts from the folder it starts at), is a dependency error and fails the wrap. |
| `bwrapPath`                    | Linux        | `bwrap` on `PATH`        | Absolute path to the `bwrap` (bubblewrap) binary. A non-executable path is a dependency error. Without it, `srt` passes over a `bwrap` on `PATH` that a sandboxed command could have written.                                                                                                                                       |
| `socatPath`                    | Linux        | `socat` on `PATH`        | Absolute path to the `socat` binary. A non-executable path is a dependency error. Found on `PATH` as `bwrap` is.                                                                                                                                                                                                                    |
| `seccomp`                      | Linux        | packaged `apply-seccomp` | Object: `applyPath` and `argv0` select the `apply-seccomp` binary. See [note](#seccomp).                                                                                                                                                                                                                                            |
| `ripgrep`                      | All          | none                     | Deprecated and ignored. The scan for protected paths no longer runs ripgrep. Still accepted, so existing configurations stay valid.                                                                                                                                                                                                 |
| `git.safeDirectories`          | All          | none                     | Directories git treats as `safe.directory` inside the sandbox, for a working tree owned by another user. Grants no write access.                                                                                                                                                                                                    |
| `credentials`                  | All          | none                     | Environment variables and files whose real values the command must not read. See [note](#credentials).                                                                                                                                                                                                                              |
| `windows`                      | Windows      | none                     | The backend, the proxy port range, and the path to `srt-win`. See [Windows configuration](../platforms/windows/configuration.md).                                                                                                                                                                                                   |

### `allowNestedUserNamespaces`

Turn it on only where commands must sandbox themselves, such as a browser, rootless podman or buildah, or a nested bubblewrap. See [Nested user namespaces](../platforms/linux.md#nested-user-namespaces). **Security warning:** `denyWrite` and the mandatory denies do not hold against the command. It can be set for one command in the configuration passed to `wrapWithSandbox`.

### `enableWeakerNetworkIsolation`

Go programs (`gh`, `gcloud`, `terraform`, `kubectl`) need it to verify TLS certificates with `httpProxyPort`, a MITM proxy, and a custom CA. .NET programs, `dotnet restore` included, need it for every HTTPS request. **Security warning:** it opens a potential data exfiltration vector through the trustd service.

### `allowAppleEvents`

Without it, `open`, `osascript`, and anything that scripts other apps fail with AppleScript error `-600` or LaunchServices errors (`-10822`, `-54`). **Security warning:** the sandbox then no longer isolates code execution, because a command can launch applications that run outside its restrictions. Embedders should take this option only from trusted user-level configuration, never from project files in a checked-out repository.

### `seccomp`

`argv0` invokes the binary as a multicall binary. `applyPath` is then used as given, with no existence check, and must resolve inside the bubblewrap namespace.

A copy of `srt` that comes without the binary looks for it among npm's global packages. It does not ask an `npm` that a sandboxed command can write, and fails instead: set `applyPath`, or `network.allowAllUnixSockets` to do without the binary.

### `credentials`

Each entry in `credentials.envVars` and `credentials.files` has a `mode`: `"deny"` withholds the value, and `"mask"` substitutes a sentinel that the proxy swaps for the real value on egress to the entry's `injectHosts` (default: `network.allowedDomains`). Masking requires `network.tlsTerminate` unless `credentials.allowPlaintextInject` opts out. macOS denies a masked file instead of masking it.

- **One mask per variable or file:** two `"mask"` entries for one are refused. Capture everything to mask with one `extract`.
- **When nothing matches:** if `extract` or `decode` finds nothing to mask, `onExtractNoMatch` decides: `"warn"` (the default) leaves the value readable and prints a warning, `"deny"` withholds it, and `"error"` fails the wrap. The same holds when `extract` captures something that `decode` cannot read, and `"warn"` then leaves only that part readable.
- **Directories and binary files:** they cannot be masked. An entry with `extract` or `decode` follows `onExtractNoMatch`, and any other is denied with a warning. Either deny holds with `filesystem.disabled` too, which drops `"deny"` entries for files.
- **AWS keys:** when `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` are both masked, the proxy signs the command's AWS requests again with the real key. It never sends the secret key itself, whether or not the key id is set. The same holds for the variables in `awsPairs`. `injectHosts` on the secret key's entry changes that: any request to those hosts that contains the sentinel then carries the real key in plain text.
- **After `updateConfig`:** a credential that was removed, denied, or given fewer `injectHosts` stops being injected there, for running commands too. One that stays keeps its sentinel, and one with another `extract`, `decode`, or `maskClaims` counts as a new credential. `credentials` or `network.allowedDomains` given for one command with `customConfig` are that command's, and an update does not change them.
