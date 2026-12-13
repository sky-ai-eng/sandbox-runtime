# Platforms

| Platform                             | Mechanism                                             | Needs                                 |
| ------------------------------------ | ----------------------------------------------------- | ------------------------------------- |
| [Linux](linux.md)                    | bubblewrap, with a seccomp filter                     | `bubblewrap`, `socat`, `ripgrep`      |
| [macOS](macos.md)                    | `sandbox-exec` with a generated Seatbelt profile      | `ripgrep`                             |
| [Windows](windows/README.md) (alpha) | a dedicated local account, WFP filters, and file ACLs | a one-time elevated `windows-install` |

Windows pages:

1. [Setup and uninstall](windows/README.md)
2. [Security model](windows/security-model.md)
3. [Reading your user profile](windows/profile-read.md)
4. [Configuration](windows/configuration.md)
5. [MXC backend](windows/mxc.md)
6. [Known limitations](windows/limitations.md)
