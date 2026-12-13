# Windows (alpha)

Windows support is **alpha**. The sandboxed process runs under a dedicated `srt-sandbox` local user account, isolated from the calling user by native Windows security primitives — a Windows Filtering Platform (WFP) egress fence keyed on the sandbox account's SID, a write-restricted token, and explicit ACEs that grant or deny the sandbox access to configured filesystem paths.

## Setup

Run once per machine (self-elevates; one UAC prompt):

```powershell
npx @sky-ai-eng/sandbox-runtime windows-install
```

This provisions the `srt-sandbox` local user account (with a random password stored DPAPI-encrypted in `HKLM\SOFTWARE\sandbox-runtime` — machine-wide, so fleet installs running as SYSTEM work and one user's rotation updates the copy the others read), the `sandbox-runtime-users` local group, and installs a machine-wide WFP filter set keyed on the `srt-sandbox` SID. It is **idempotent** — re-running it rotates the sandbox account's password and reconciles the filter set.

After the elevated step, the install makes **your user profile readable to sandboxed commands, except for credential stores**, as the user who ran it and without elevation; on a large profile this takes minutes the first time. It first prints one line saying so, naming the configuration files that can hold feed tokens and how to skip (`--skip-profile-grant`) or undo it (`srt-win profile forget`). See [Reading your user profile](profile-read.md) for what is readable, what is excluded, and how to restrict or remove it — and read [Shared machines](profile-read.md#shared-machines) before installing on a computer that more than one person uses. The sandbox works without the grant; its commands then read nothing in your profile.

**No logout is required.** The WFP filters key on the dedicated sandbox account's SID, so your own network, services, and every other principal on the machine are unaffected.

After install, `SandboxManager.initialize()` and the `srt` CLI work as on other platforms. `initialize()` verifies the sandbox account and WFP fence are live, and fails with an actionable error if not.

Programmatic install/uninstall are exported as `installWindowsSandbox()` / `uninstallWindowsSandbox()`.

**Upgrading from a release that does not keep write grants: run `windows-install` once more** (one UAC prompt). It upgrades the existing install in place, and nothing has to be uninstalled first. The install records a setup version, which is 3 for releases that keep write grants on project directories between sessions (see [the child token and kept grants](security-model.md#the-child-token-and-kept-write-grants)). Until the install is re-run, `initialize()` and `checkDependencies()` report that the sandbox was set up by a different release and say to re-run the install, and nothing is granted or run. Once it has been re-run, an older release on the same machine refuses to start its sandbox, instead of running commands under a token that the kept grants were not made for. Its message also says to re-run the install. With the older release that is a downgrade, so read the next paragraph first.

**Going back to an earlier release:** run `windows-uninstall` with this release first (or `srt-win acl forget --all` as each user who ran sandboxed sessions), then install the older one. An older release's install does not know about the kept grants and does not remove them, and under its token they would let any sandboxed command write those directories. `srt-win user status` lists the directories that still carry one (`persistent_grants.roots`).

## Uninstall

```powershell
npx @sky-ai-eng/sandbox-runtime windows-uninstall
```

Removes the WFP filter set, the `srt-sandbox` account and its profile, the `sandbox-runtime-users` group, the write grants kept on `allowWrite` roots by sessions of the user running it, that user's profile read grant, and removes the `HKLM\SOFTWARE\sandbox-runtime` key (credential, marker, CA record) — one UAC prompt. It refuses up front, with `kept_grants_in_use`, while a sandbox session or command of yours is running. That is checked once, before the prompt: a session started between the check and the elevated step is not kept out, loses its account under it, and is named when the uninstall finishes. Nothing is removed before the prompt is accepted: declining it leaves the sandbox and every grant as they were. The elevated step removes the install; the grants are then taken off by the process that asked, as the user who asked, whenever the account is gone. If one cannot be, the uninstall says which, exits non-zero, and `srt-win acl forget --all` / `srt-win profile forget` finish it later — also after a reinstall, which gives the group a new identifier: the old one is remembered with the grants. A grant on a disk that is not attached is listed rather than reported as removed. `%ProgramData%\sandbox-runtime` (the CA key material) is left in place; delete it (and `%LOCALAPPDATA%\sandbox-runtime` per user) manually for a full sweep.

## More

- [Security model](security-model.md)
- [Reading your user profile](profile-read.md)
- [Configuration](configuration.md): the `windows` settings, TLS termination, local servers, and proxy variables
- [MXC backend](mxc.md)
- [Known limitations](limitations.md)
