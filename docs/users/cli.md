# The `srt` command

`srt` runs a command inside the sandbox.

```bash
# Run a command in the sandbox
srt echo "hello world"

# With debug logging
srt --debug curl https://example.com

# With a settings file other than ~/.srt-settings.json
srt --settings /path/to/srt-settings.json npm install
```

## The settings file

`srt` reads its configuration from `~/.srt-settings.json`, or from the file named with `--settings`. [Configuration](configuration.md) describes the format.

With no file at `~/.srt-settings.json`, `srt` runs with built-in defaults: no network access, no writes outside the default write paths, and unrestricted reads.

A settings file that exists but is empty, unreadable, or invalid is an error, and `srt` exits. It does not fall back to the defaults, because that would drop the file's `denyRead`, `allowRead`, and credential rules. The same applies to a file named with `--settings`, which must also exist.

## Updating the configuration while the command runs

`--control-fd <fd>` reads config updates from a descriptor the caller has
already opened, one JSON object per line in the same shape as the settings
file. Each line replaces the whole config and is validated against the same
schema, so a line is a complete config rather than a patch: `network` and
`filesystem` are required, and a key the line leaves out goes back to its
default.

```bash
# fd 3 is the read end of a pipe the caller writes lines to
srt --control-fd 3 -- npm test
```

What an accepted line changes once the command is running:

- The network lists — `network.allowedDomains`, `deniedDomains` (with
  `deniedDomainReasons`) and `deniedResolvedAddresses` — take effect on the
  next connection, on every platform: the proxy consults them per request,
  and the resolved-address check is rebuilt from the same line. So do
  `network.mitmProxy` and `network.tlsTerminate.excludeDomains`, which it
  reads per request too.
- `credentials.sigv4` takes effect on the next request, provided srt
  started with a `credentials` block: the signing hook is installed only
  then, and reads the policies per request rather than capturing them.
- Nothing else changes. The filesystem rules are already in the seatbelt
  profile, the bubblewrap argv or the Windows ACEs, the credential masks
  were built when the command was wrapped, and the running proxy servers
  captured `network.parentProxy`, and whether TLS is terminated at all,
  when they started.
- On Windows, srt notices a line whose file-access set (`filesystem.*`
  together with `credentials.files`) differs from the one applied at
  startup, and says so only under `SRT_DEBUG`: the ACL grant is
  session-wide, so the set applied at startup stays in force. The rest of
  the line is applied as above.

How srt reads the channel, and what it refuses:

- The descriptor must be an integer **3 or above** and readable — `0`-`2`
  are the standard streams. srt exits with an error instead of running the
  command when it cannot read the descriptor it was given, so a dead
  channel never passes for a live one. A channel that dies before it has
  delivered a single update takes the command down with it; one that dies
  after says so and leaves the command running under the config last
  applied.
- A line that is not a valid config is reported on stderr and dropped; the
  previous config stays in force. The line itself goes to the debug log
  rather than to the terminal, and a blank line is ignored silently.
- srt starts reading only once the sandbox is up, so an update written
  before then waits in the channel rather than being lost — and cannot be
  overwritten by the config the sandbox starts with. Such a line may be read
  while the command is still being wrapped, and is then the config it is
  wrapped with, filesystem rules included. Whether it is read that early
  depends on how long the wrap takes (on Linux, a deny glob over a large
  tree is long enough), so a rule the command must start under belongs in
  the settings file.
- srt **exits with the wrapped command** and does not wait for the writer
  to close the descriptor. End of input is not an error either: the
  command keeps running under the config last applied.
- Give srt a **dedicated, read-only end**. srt puts a pipe or socket into
  non-blocking mode, and that flag lives on the open file description, so
  anything else holding the same description — a shell's `exec 3<fifo`, a
  `pass_fds` of a descriptor the parent goes on using — gets `EAGAIN` from
  its own blocking reads from then on.
- On macOS and Linux the sandboxed command does not get the descriptor: srt
  points that slot at `/dev/null` for the command, so nothing inside the
  sandbox can read the updates or write a config of its own. On Windows the
  command is spawned with the three standard streams alone, so the control
  descriptor is not among the descriptors it is handed.

## Running only the proxy

`srt proxy` runs the HTTP proxy with no sandboxed command, for a host that runs the workload elsewhere. See [srt-proxy](srt-proxy.md).
