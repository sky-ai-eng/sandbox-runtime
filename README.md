# Sandbox Runtime (srt)

`srt` runs a command with filesystem and network restrictions that the operating system enforces, without a container. It is a command-line tool and a TypeScript library, and it can sandbox agents, local MCP servers, shell commands, and other processes.

> This repo takes over [Anthropic's beta](https://github.com/anthropics/sandbox-runtime) as of 0.0.83.

Until the 1.0.0 release, assume the API surface may change without warning.

## Install

```bash
npm install -g @sky-ai-eng/sandbox-runtime
```

| Platform        | Mechanism                                             | Also needs                            |
| --------------- | ----------------------------------------------------- | ------------------------------------- |
| macOS           | `sandbox-exec` with a generated Seatbelt profile      | `ripgrep`                             |
| Linux           | bubblewrap, with a seccomp filter                     | `bubblewrap`, `socat`, `ripgrep`      |
| Windows (alpha) | a dedicated local account, WFP filters, and file ACLs | a one-time elevated `windows-install` |

See [Platforms](docs/platforms/README.md) for setup on each.

## Use

With no settings file, a command has no network access, can read every file, and can write only to a few default paths. Put the rules you want in `~/.srt-settings.json`:

```json
{
  "network": {
    "allowedDomains": ["example.com"],
    "deniedDomains": []
  },
  "filesystem": {
    "denyRead": ["~/.ssh"],
    "allowWrite": ["."],
    "denyWrite": [".env"]
  }
}
```

Then run a command through `srt`:

```bash
$ srt "curl example.com"
<html>...</html>                                  # allowed domain

$ srt "curl example.org"
Connection blocked by network allowlist           # not in allowedDomains

$ srt "cat README.md"
# Sandbox Runtime (srt)...                        # reads are allowed by default

$ srt "cat ~/.ssh/id_rsa"
cat: /Users/you/.ssh/id_rsa: Operation not permitted   # denyRead
```

The rules work as follows:

- **Network:** denied unless the host is in `allowedDomains`. Traffic goes through proxies that `srt` runs on the host.
- **Reads:** allowed everywhere except `denyRead`.
- **Writes:** denied everywhere except `allowWrite`, minus `denyWrite`.
- **Protected files:** shell profiles, git hooks, and a few other names are never writable.

To use it from a program:

```typescript
import { SandboxManager } from '@sky-ai-eng/sandbox-runtime'
import { spawn } from 'child_process'

await SandboxManager.initialize(config)
const command = await SandboxManager.wrapWithSandbox('curl https://example.com')
spawn(command, { shell: true, stdio: 'inherit' })
```

## Documentation

- [Using srt](docs/users/README.md): the [command](docs/users/cli.md), [configuration](docs/users/configuration.md), [network rules](docs/users/network.md), [filesystem rules](docs/users/filesystem.md), [examples](docs/users/examples.md), and the [library](docs/users/library.md).
- [Platforms](docs/platforms/README.md): [Linux](docs/platforms/linux.md), [macOS](docs/platforms/macos.md), and [Windows](docs/platforms/windows/README.md).
- [Security](docs/security/README.md): [how the sandbox works](docs/security/how-it-works.md) and its [limitations](docs/security/limitations.md).
- [Contributing](CONTRIBUTING.md) and [development](docs/contributors/development.md).

## License

[Apache License 2.0](LICENSE).
