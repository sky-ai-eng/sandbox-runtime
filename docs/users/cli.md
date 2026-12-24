# The `srt` command

`srt` runs a command inside the sandbox.

```bash
# Run a command in the sandbox
srt echo "hello world"

# With debug logging
srt --debug curl https://example.com

# With a settings file other than ~/.srt-settings.json
srt --settings /path/to/srt-settings.json npm install

# A command line for a shell to read, given as one string
srt -c 'npm ci && npm test'
```

`srt`'s own options go before the command. Everything from the command's name on is passed to the command, so `srt git --version` prints git's version. `srt` warns when that includes `--settings` or `--control-fd`, because the command then runs without them. Put `--` before a command that has such an option of its own.

## Exit status

`srt` exits with the command's status. When a signal ends the command, the status is 128 plus the signal's number, as in a shell: 130 for `SIGINT`, 137 for `SIGKILL`, and 143 for `SIGTERM`.

`srt` exits 1 when it does not run the command, or stops it because the [control channel](#the-descriptor) failed.

## The settings file

`srt` reads its configuration from `~/.srt-settings.json`, or from the file named with `--settings`. [Configuration](configuration.md) describes the format. On macOS and Linux, the command cannot write either file (see [Files that are always write-protected](protected-files.md)).

With no file at `~/.srt-settings.json`, `srt` runs with built-in defaults: no network access, no writes outside the default write paths, and unrestricted reads.

A settings file that exists but is empty, unreadable, or invalid is an error, and `srt` exits. It does not fall back to the defaults, because that would drop the file's `denyRead`, `allowRead`, and credential rules. The same applies to a file named with `--settings`, which must also exist. On Linux, an empty `~/.srt-settings.json` with mode 0444 counts as no file: bubblewrap makes one there while another `srt` runs a command that may write the home directory.

A key the configuration does not define (see [Configuration](configuration.md)) makes the file invalid, whether it is misspelled or an option from a newer release. The error names each such key with its path, for example `network.allowedDomain: unknown key`.

## Updating the configuration while the command runs

`--control-fd <fd>` reads config updates from a descriptor the caller has already opened. Each update is one JSON object per line, in the same shape as the settings file.

```bash
# fd 3 is the read end of a pipe the caller writes lines to
srt --control-fd 3 -- npm test
```

Each line replaces the whole config and is validated against the same schema. A line is a complete config, not a patch: `network` and `filesystem` are required, and a key the line leaves out goes back to its default.

### Settings an update changes

| Setting                                                                                           | Takes effect                                                    |
| ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `network.allowedDomains`, `deniedDomains` (with `deniedDomainReasons`), `deniedResolvedAddresses` | On the next connection, on every platform.                      |
| `network.mitmProxy`, `network.tlsTerminate.excludeDomains`                                        | On the next connection.                                         |
| `credentials.sigv4`                                                                               | On the next request, if srt started with a `credentials` block. |
| Everything else                                                                                   | Not changed.                                                    |

The filesystem rules, the credential masks and the hosts each is injected at, `network.parentProxy`, and whether TLS is terminated at all are fixed when the command starts.

On Windows, a line whose file-access set (`filesystem.*` together with `credentials.files`) differs from the one applied at startup is reported only under `SRT_DEBUG`. The ACL grant is session-wide, so the startup set stays in force. The rest of the line is applied as above.

### The descriptor

- It must be an integer 3 or above and readable, because 0 to 2 are the standard streams.
- If srt cannot read the descriptor, it exits with an error instead of running the command.
- A channel that dies before it has delivered a single update takes the command down with it. A channel that dies later is reported, and the command keeps running under the config last applied.
- End of input is not an error. The command keeps running under the config last applied.
- srt exits with the wrapped command and does not wait for the writer to close the descriptor.
- Give srt a dedicated, read-only end. srt sets a pipe or socket to non-blocking mode, and that flag belongs to the open file description. Anything else holding the same description, such as a shell's `exec 3<fifo` or a `pass_fds` descriptor the parent keeps using, gets `EAGAIN` from its own blocking reads from then on.
- On macOS and Linux, srt points that descriptor at `/dev/null` for the command, so nothing inside the sandbox can read updates or write a config. On Windows the command gets only the three standard streams.

### Invalid and early lines

- A line that is not a valid config is reported on stderr, with the path of each field at fault, and dropped. The previous config stays in force. The line itself goes to the debug log. A blank line is ignored silently.
- An unknown key makes a line invalid exactly as it does a settings file, so none of the line applies. A writer that sends an option this release does not know loses the whole update, including any domain it removes or denies.
- srt starts reading once the sandbox is up, so an update written earlier waits in the channel and is not overwritten by the starting config.
- Such a line may be read while the command is still being wrapped. It is then the config the command is wrapped with, filesystem rules included. Whether this happens depends on how long the wrap takes (on Linux, a deny glob over a large tree is long enough). A rule the command must start under belongs in the settings file.

## Running only the proxy

`srt proxy` runs the HTTP proxy with no sandboxed command, for a host that runs the workload elsewhere. See [srt-proxy](srt-proxy.md).
