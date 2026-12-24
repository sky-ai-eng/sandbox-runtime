# Using the library

```bash
npm install @sky-ai-eng/sandbox-runtime
```

The package depends on `zod` `^4.6.6` and imports `zod/v3` from it, so its schemas keep the v3 API.

## Wrapping a command

```typescript
import {
  SandboxManager,
  type SandboxRuntimeConfig,
} from '@sky-ai-eng/sandbox-runtime'
import { spawn } from 'child_process'

// Define your sandbox configuration
const config: SandboxRuntimeConfig = {
  network: {
    allowedDomains: ['example.com', 'api.github.com'],
    deniedDomains: [],
  },
  filesystem: {
    denyRead: ['~/.ssh'],
    allowWrite: ['.', '/tmp'],
    denyWrite: ['.env'],
  },
}

// Initialize the sandbox (starts proxy servers, etc.)
await SandboxManager.initialize(config)

// Wrap a command with sandbox restrictions
const sandboxedCommand = await SandboxManager.wrapWithSandbox(
  'curl https://example.com',
)

// Execute the sandboxed command
const child = spawn(sandboxedCommand, { shell: true, stdio: 'inherit' })

// Handle exit and cleanup after child process completes
child.on('exit', async code => {
  console.log(`Command exited with code ${code}`)
  // Cleanup when done (optional, happens automatically on process exit)
  await SandboxManager.reset()
})
```

On macOS and Linux, spawn the wrapped command with your process's own environment. The wrapped command adds its git settings to the `GIT_CONFIG_COUNT` found there. One that you set only for the spawned process is replaced, and one that you leave out of its environment makes git fail with `missing config key`.

On macOS the wrapped command starts through `srt-session`, which runs the command in a session of its own. The process you spawn is `srt-session`: it passes the signals you send it on to the command, exits as the command did, and kills the command when it is killed or your process exits. `initialize` fails when it is missing. An application that bundles the library ships `vendor/macos-session/bin/srt-session` beside it, outside the allowed write paths, and names it with `macosSessionHelperPath`. `initialize` fails when that file lies in one. See [Session and terminal](../platforms/macos.md#session-and-terminal).

## Violation attribution

Violations seen while a wrapped command runs are stored under an attribution key. `annotateStderrWithSandboxFailures(key, stderr)` and `getViolationsForCommand(key)` look them up by that key. By default the key is the command string, and keys compare on their first 100 characters, so pass a unique non-empty `commandId` (a tool-use id, for example) to `wrapWithSandbox` and use the same string in both lookups. If the string you execute is not the command the invocation represents, also pass `commandText`: `ignoreViolations` patterns match it, and each violation reports it as its `command`.

```typescript
const wrapped = await SandboxManager.wrapWithSandbox(
  assembledCommand, // what actually runs
  undefined,
  undefined,
  undefined,
  { commandId: invocationId, commandText: rawCommand },
)
// ... run it ...
const annotated = SandboxManager.annotateStderrWithSandboxFailures(
  invocationId,
  stderr,
)
```

The store keeps the most recent 100 violations across all commands, so read a command's violations before running others that may fill it. On macOS, when one process repeats the same denied operation, the system logs the first denial and then a single entry for the repeats, so the same line can appear twice.

On macOS the store leaves out a few denials that ordinary programs cause many times over and run on without: reads of `kern.iossupportversion`, of a volume's free space (`system-info vfs.disk-space`), and of network interfaces' hardware addresses (`system-info net.link.addr`), and access to `com.apple.diagnosticd`, `com.apple.analyticsd`, and `mDNSResponder`. The [system log](troubleshooting.md#macos) has them.

## The ask callback

The second argument to `SandboxManager.initialize` is an optional `SandboxAskCallback`. It is asked about a destination that `network.deniedDomains`, `network.allowedDomains`, and a [per-command allow list](#per-command-network-allow-lists) did not decide. It is never asked under `network.strictAllowlist`, and without a callback such a destination is denied. The callback resolves to one of:

- `true`: allow the connection. Only `true` allows.
- `false`: deny it, with the reason `user denied`.
- `{ allow: false, reason: '...' }`: deny it and report `reason` in the violation line and in the status phrase of the `403` the client receives.

Any other answer denies with the generic reason, including `{ allow: true, reason: '...' }`. A reason is stored as one line of plain text with `<` and `>` removed, cut to 500 characters.

Releases up to 0.0.79 allow on any truthy answer, so they read `{ allow: false, reason }` as an allow. Check that `SandboxManager.askCallbackDenyReason` is `true` before returning the object.

```typescript
const deny = (reason: string) =>
  SandboxManager.askCallbackDenyReason
    ? { allow: false as const, reason }
    : false

await SandboxManager.initialize(config, async ({ host, port }) => {
  if (await userApproves(host, port)) return true
  return deny(`${host} was not approved for this session`)
})
```

## Per-command network allow lists

One invocation can carry an allow list of its own, in addition to the configured one, for as long as it runs. The `commandId` must be unguessable (see [Choosing the id](#choosing-the-id)).

```typescript
import { randomBytes } from 'node:crypto'

// 128 bits of randomness, 22 characters.
const commandId = randomBytes(16).toString('base64url')
const wrapped = await SandboxManager.wrapWithSandbox(
  command,
  undefined,
  undefined,
  undefined,
  { commandId },
)

SandboxManager.registerCommandNetworkLists(commandId, {
  allowedDomains: ['registry.example.org', '*.cdn.example.org:443'],
})
const child = spawn(wrapped, { shell: true })
const unregister = () => SandboxManager.unregisterCommandNetworkLists(commandId)
child.once('exit', unregister)
child.once('error', unregister) // the child never started
```

Entries use the grammar and validation of `network.allowedDomains`. `registerCommandNetworkLists` throws on an invalid entry and on a `commandId` shorter than 22 characters. Registering an id again replaces its list, and `reset()` removes every registration.

### Order of evaluation

1. A `network.deniedDomains` match denies.
2. A `network.allowedDomains` match allows.
3. `network.strictAllowlist` denies.
4. A match in the list registered for the id the connection presents allows.
5. The ask callback decides, if there is one. Otherwise the connection is denied.

A per-command entry therefore never overrides `deniedDomains`, and `strictAllowlist` ignores it. It does not appear in `getConfig()`, and a host allowed this way still goes through the resolved-address check.

### Choosing the id

The id, presented as the proxy username by the client inside the sandbox, is the only thing that binds a connection to a list. Make it at least 128 bits of randomness (22 characters), never a counter, timestamp, or value derived from the command. A process that presents another live invocation's id gets that invocation's list. Register just before spawning the command and unregister when it exits or never started. Keep ids ASCII, because a non-ASCII id that does not fit the 255-byte proxy username registers but never applies.

### External proxies

No list applies while `network.httpProxyPort` names an external proxy, because the proxy gets no username.

## Exports

```typescript
// Main sandbox manager
export { SandboxManager } from '@sky-ai-eng/sandbox-runtime'

// Violation tracking
export { SandboxViolationStore } from '@sky-ai-eng/sandbox-runtime'

// TypeScript types
export type {
  SandboxRuntimeConfig,
  NetworkConfig,
  FilesystemConfig,
  IgnoreViolationsConfig,
  SandboxAskCallback,
  FsReadRestrictionConfig,
  FsWriteRestrictionConfig,
  NetworkRestrictionConfig,
} from '@sky-ai-eng/sandbox-runtime'
```

## More for embedders

- `filterRequest` and the other request-rewriting options: [Network rules](network.md#request-rewriting).
- The `FilesystemPathEntry` type and the literal path form: [Filesystem rules](filesystem.md#all-platforms).
- `LinuxSandboxProfileError`: [Linux](../platforms/linux.md#large-profiles).
- Windows install, profile grant, and `spawnSandboxed()`: [Windows](../platforms/windows/README.md).
