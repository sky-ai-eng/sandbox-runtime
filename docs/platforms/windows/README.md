# Windows (alpha)

Windows support is alpha. The sandboxed process runs under a dedicated `srt-sandbox` local user account, separate from your own. Isolation comes from three Windows mechanisms: a Windows Filtering Platform (WFP) egress fence keyed on the account's SID, a write-restricted token, and explicit ACEs that grant or deny the account access to configured paths. See [Security model](security-model.md).

## Setup

Run this once per machine. It elevates itself and shows one UAC prompt.

```powershell
npx @sky-ai-eng/sandbox-runtime windows-install
```

The elevated step creates:

- The `srt-sandbox` local user account. Its random password is stored DPAPI-encrypted in `HKLM\SOFTWARE\sandbox-runtime`. The key is machine-wide, so installs running as SYSTEM work, and one user's rotation updates the copy the others read.
- The `sandbox-runtime-users` local group.
- A machine-wide WFP filter set keyed on the `srt-sandbox` SID.

The install is idempotent. Running it again rotates the account's password and reconciles the filter set. No logout is needed, and your own network and services, and every other account on the machine, are unaffected.

### Profile read grant

After the elevated step, the install makes your user profile readable to sandboxed commands, except for credential stores. It runs as you, without elevation. On a large profile the first run takes minutes.

It prints one line first, naming the configuration files that can hold feed tokens. To skip the grant, pass `--skip-profile-grant`. To undo it, run `srt-win profile forget`. The sandbox works without the grant, but its commands then read nothing in your profile.

See [Reading your user profile](profile-read.md) for what is readable and excluded, and read [Shared machines](profile-read.md#shared-machines) before installing on a computer that more than one person uses.

### After the install

`SandboxManager.initialize()` and the `srt` CLI work as on other platforms. `initialize()` checks that the sandbox account and the WFP fence are live and fails with an actionable error if not.

To install and uninstall from code, use `installWindowsSandbox()` and `uninstallWindowsSandbox()`.

## Upgrading

Releases that keep write grants on project directories between sessions record setup version 3 (see [The child token and kept write grants](security-model.md#the-child-token-and-kept-write-grants)). To upgrade from a release that does not, run `windows-install` again (one UAC prompt). It upgrades in place, and you do not uninstall first.

Until you re-run it, `initialize()` and `checkDependencies()` report that the sandbox was set up by a different release and say to re-run the install. Nothing is granted or run in the meantime.

After you re-run it, an older release on the same machine refuses to start its sandbox, because the kept grants were not made for its token. Its message also says to re-run the install. Doing that is a downgrade, so read the next section first.

## Downgrading

An older release's install does not know about kept grants and does not remove them. Under its token, they would let any sandboxed command write those directories. Remove them before installing the older release, using one of:

- `windows-uninstall` with the current release.
- `srt-win acl forget --all`, run as each user who ran sandboxed sessions.

`srt-win user status` lists the directories that still carry a kept grant (`persistent_grants.roots`).

## Uninstall

```powershell
npx @sky-ai-eng/sandbox-runtime windows-uninstall
```

This shows one UAC prompt. It removes:

- The WFP filter set.
- The `srt-sandbox` account and its profile.
- The `sandbox-runtime-users` group.
- The write grants kept on `allowWrite` roots by sessions of the user running it.
- That user's profile read grant.
- The `HKLM\SOFTWARE\sandbox-runtime` key (credential, marker, and CA record).

The uninstall refuses to start, with `kept_grants_in_use`, while a sandbox session or command of yours is running. The check happens once, before the prompt. A session started after the check is not kept out. It loses its account partway through, and the uninstall names it when it finishes.

Nothing is removed until you accept the prompt. If you decline, the sandbox and every grant stay as they were.

The elevated step removes the install. Once the account is gone, the process that asked removes the grants, as the user who asked. If a grant cannot be removed, the uninstall names it and exits non-zero. Finish the job later with `srt-win acl forget --all` or `srt-win profile forget`. This also works after a reinstall, which gives the group a new identifier, because the old one is remembered with the grants. A grant on a disk that is not attached is listed, not reported as removed.

The uninstall leaves `%ProgramData%\sandbox-runtime` (the CA key material) in place. For a full cleanup, delete it, and delete `%LOCALAPPDATA%\sandbox-runtime` for each user.

## More

- [Security model](security-model.md)
- [Reading your user profile](profile-read.md)
- [Configuration](configuration.md): the `windows` settings, TLS termination, local servers, and proxy variables
- [MXC backend](mxc.md)
- [Known limitations](limitations.md)
