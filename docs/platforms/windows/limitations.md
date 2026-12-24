# Known limitations on Windows

## Machines shared by several Windows users

Another Windows user can write into your kept project folders. The sandbox account and group are one per machine, and `srt-win`'s refusal to run without the write-restricted token is per user. A user who runs `srt-win exec` directly without `--write-restricted-token`, or who runs an older release that does not use the token, can write there. Run `srt-win acl forget --all` to remove your kept grants.

## Schannel-based clients do not work

Tools on the operating system's TLS stack fail inside the sandbox. See [The child token and kept write grants](security-model.md#the-child-token-and-kept-write-grants) for the list. Run them outside it.

## Per-user tool installs need the profile read grant

Without the [profile read grant](profile-read.md), the sandbox cannot open tools installed under your profile, such as nvm or fnm Node, per-user `winget` or Scoop packages, `pip install --user`, and `%LOCALAPPDATA%\Programs\…`. They resolve on `PATH` but run as `srt-sandbox`, not you. Use machine-wide installs (`Program Files`, `choco`, `winget --scope machine`), or add the paths to `filesystem.allowRead`.

## Per-exec `allowRead` and `allowWrite` are not supported

Passing them in `wrapWithSandbox`'s `customConfig` throws. Grants are made once per session at `initialize()`, so set them in the config you pass there. Per-exec denies work.

## `allowRead` follows links

An `allowRead` entry opens what its path leads to when `initialize()` runs, through any junction or symbolic link on it. That includes one that a command of an earlier session left in a folder it could write.

## `proxyAuthToken` is visible in the runner's command line

Any local principal that can open the runner process for `PROCESS_QUERY_LIMITED_INFORMATION` can read the token, because the proxy environment (`http_proxy=http://srt:<token>@127.0.0.1:…`) is passed as `--env` arguments. This is generally acceptable on a single-user machine. On a shared host, assume other principals in the same session can reach the proxy allowlist.

## Traffic carried by system services is not fenced

SMB and WSL traffic is not covered by `network.allowedDomains` or `deniedDomains`. The filters match only connects made by `srt-sandbox` processes. A sandboxed command has been observed to read and write a share on this machine's own SMB server, by loopback and by network address, with its own identity and with explicit credentials. Whether a separate server accepts it is that server's decision. `wsl.exe` and the WSL service also answer a sandboxed process, and it is not established whether it can start a distribution.

## The anonymous token is not fenced

A sandboxed process that impersonates `ANONYMOUS LOGON` and then creates a socket can connect directly, without the proxies. It can reach the internet and any listener on `127.0.0.0/8` or `::1`, including local services that trust loopback callers. A filter for this would apply to every process on the machine, so there is none. The filter stops commands that connect directly. It does not stop code written to get around it. `initialize()` reports a loopback connect that goes through as the `anonymous-loopback` residual on `verifyWindowsWfpEgress()` and in the debug log, and does not fail the session. The off-machine probe (`anonymous-egress`) runs only on request: `verifyWindowsWfpEgress({ anonymousEgress: true })` or `srt-win wfp verify --anonymous-egress`.

## A token derived from the sandboxed process's own token is not fenced

A sandboxed process can use `CreateRestrictedToken` to derive a copy of its token that the BLOCK does not match (a deny-only user SID, or restricting SIDs without the account's SID). If it impersonates that copy and connects on a socket created under it, the connect is not fenced, off-machine or loopback, even under the write-restricted token. Closing this would need a block-by-default policy for every account on the machine, so no filter change fixes it. `initialize()` reports a connect that goes through as the `deny-only-user-sid` residual and in the debug log, and does not fail the session.

## DNS resolution through the system resolver is not fenced

`getaddrinfo()` is serviced by the `Dnscache` service running as `NETWORK SERVICE`, so name resolution succeeds even though the later `connect()` is blocked. Tools that do their own UDP/53 (`nslookup`, `dig`) are fenced. This matches macOS.

## MXC backend

The MXC backend has limitations of its own. See [MXC backend](mxc.md).
