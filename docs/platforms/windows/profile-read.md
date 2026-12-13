# Reading your user profile on Windows

Installing the sandbox makes the tool directories of your user profile readable to sandboxed commands: per-user tool installs and package-manager configuration, including the sign-in for a private package feed. Everything else stays unreadable, and credential stores are denied.

## Applying the grant

`windows-install` (`installWindowsSandbox()` / `installWindowsSandboxAsync()`) applies the grant after the elevated step, without elevation, for the user who ran it.

```typescript
const r = await installWindowsSandboxAsync({
  srtWin,
  profileExclude: ['.myapp'], // extra paths to keep unreadable
  onProfileGrantProgress: line => console.error(line), // "12/57 top-level item(s) done"
  profileGrantTimeoutMs: 30 * 60_000, // the default
})
// r.profileGrant: { applied: true, userSid, result } | { applied: false, reason }
```

- `onProfileGrantStart` receives a line on what is about to become readable (`windowsProfileGrantNotice()`).
- `profileInclude` (`--profile-include <path>`, repeatable) adds directories ([Adding directories](#adding-directories)).
- `skipProfileGrant: true` (`--skip-profile-grant`) installs without the grant.

The grant is applied only when the installing process runs as the person using the session it is in. Otherwise none is applied and `profileGrant.reason` says why. That person then runs `grantWindowsProfileRead({ srtWin })` (`srt-win profile grant`) as themselves.

Install errors:

- `profile_grant_failed`: the grant failed or timed out and is recorded as incomplete. Run it again, or use `forgetWindowsProfileRead()`.
- `profile_grant_blocked_by_session`: sandbox sessions or commands are running.
- `profile_operation_in_progress`: another profile operation is running.

`SandboxManager.getWindowsProfileRead()` returns `'absent'` when no grant is recorded and `'granted'` when a current one is. `initialize()` never creates one. It rejects with `profile_grant_outdated` when a recorded grant is unfinished, came from a release with a different list, is for another profile directory, or is unreadable. Run `grantWindowsProfileRead()` again, or `forgetWindowsProfileRead()` to go without.

### Narrower lists in a new release

When a grant was made with an older list for the same profile, `initialize()` re-runs it before the session starts, without a prompt. This can take minutes; `onWindowsProfileGrantProgress` reports progress. Entries it cannot remove appear in `getWindowsProfileReadWarnings()` as `profile_stale_allow`, and **those paths may stay readable**. `srt-win profile retry-stale` retries.

## What is readable

The grant is read and execute, never write, on these directories (`%USERPROFILE%` unless marked; `%APPDATA%` is `AppData\Roaming`, `%LOCALAPPDATA%` is `AppData\Local`):

| Directory                                                                                                               | For                                                                                   |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `%LOCALAPPDATA%\Programs`                                                                                               | python.org's Python, Git for Windows, VS Code, Node, other per-user installs          |
| `%LOCALAPPDATA%\Microsoft\WinGet`                                                                                       | winget packages and links                                                             |
| `%APPDATA%\npm`                                                                                                         | npm global installs                                                                   |
| `%APPDATA%\nvm`, `%APPDATA%\fnm`, `%LOCALAPPDATA%\fnm_multishells`, `%LOCALAPPDATA%\Volta`, `%LOCALAPPDATA%\pnpm`       | Node version managers, pnpm                                                           |
| `go`, `.dotnet`, `%LOCALAPPDATA%\Microsoft\dotnet`, `.bun`, `.deno`, `.jdks`, `pipx`, `miniconda3`, `anaconda3`         | those tools' binaries                                                                 |
| `.nuget`                                                                                                                | NuGet's fetched packages                                                              |
| `.rustup`, `.cargo`                                                                                                     | Rust toolchains, cargo's shims, registry, and config                                  |
| `.m2`, `%APPDATA%\pip`, `pip`, `%APPDATA%\NuGet`, `.gradle`, `.config\git`, `.config\pip`, `%APPDATA%\Python`, `.pyenv` | configuration of Maven, pip, NuGet, Gradle, git; Python user site-packages; pyenv-win |
| `.npmrc`, `.gitconfig`                                                                                                  | the only readable files directly in the profile directory                             |

Credential stores under `.cargo`, `.config`, and `.gradle` stay denied.

A listed directory is granted whole, so later installs into it are readable at once. The exceptions are `.cargo`, `.config\git`, `.gradle`, and each application directory directly under `%LOCALAPPDATA%\Programs` and `%LOCALAPPDATA%\Microsoft\WinGet\Packages`, where an excluded path could lie. Their children are granted one by one, so a new item directly in one is not readable until you close every sandbox session and run `grantWindowsProfileRead()` again. The embedded-browser exclusions match only directly inside an application's directory.

An unlisted directory is neither granted nor denied. A session names one it needs in `filesystem.allowRead`.

### Adding directories

To make another directory readable for every session, pass it as `profileInclude` on the install, `include` to `grantWindowsProfileRead()`, or `srt-win profile grant --include <path>` (repeatable; absolute, or relative to the profile). Inclusions are recorded for later runs. `replaceInclusions: true` (`--replace-includes`) makes the given list the whole added list. An excluded path, anything inside one, and the temporary directory are refused.

### Limits of the grant

- No write access: commands write only where `filesystem.allowWrite` says.
- Junctions, symbolic links, and cloud-only directories are skipped and reported. A link target needs `--include`.
- It is not per session or per user: any sandboxed session on the machine can read these directories. See [Shared machines](#shared-machines).

## Readable files that can contain package-feed tokens

These files are readable so that a private feed's sign-in works. A sandboxed command can therefore read any token stored in them.

| File                                                                                       | Read by                                                                                                                                              |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `%USERPROFILE%\.npmrc`                                                                     | npm                                                                                                                                                  |
| `%APPDATA%\pip\pip.ini`, `%USERPROFILE%\pip\pip.ini`, `%USERPROFILE%\.config\pip\pip.conf` | pip                                                                                                                                                  |
| `%APPDATA%\NuGet\NuGet.Config`                                                             | NuGet                                                                                                                                                |
| `%USERPROFILE%\.m2\settings.xml`, `settings-security.xml`, `settings-security4.xml`        | Maven. The last two are the master password files: **readable by design, so a sandboxed command can decrypt the passwords stored in `settings.xml`** |
| `%USERPROFILE%\.gradle\gradle.properties`                                                  | Gradle                                                                                                                                               |
| `%USERPROFILE%\.gitconfig`, `%USERPROFILE%\.config\git\config`                             | git                                                                                                                                                  |

To keep one unreadable, list it in `credentials.files` or `filesystem.denyRead`, or exclude it from the grant (see [Restricting it](#restricting-it)).

### Pointing tools at the files

The sandboxed process has its own profile, so tools do not look in yours. `windowsProfileReadEnv(getWindowsProfileReadStatus({ srtWin }), yourEnv)` returns variables that point each tool at its existing file. The library sets none; pass the ones you want in the command's environment.

| Variable                                                                       | Tool                      | Notes                                                                                                                                        |
| ------------------------------------------------------------------------------ | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `NPM_CONFIG_USERCONFIG`                                                        | npm                       |                                                                                                                                              |
| `GIT_CONFIG_GLOBAL`                                                            | git 2.32+                 | replaces both global files; left out if you set it                                                                                           |
| `PIP_CONFIG_FILE`                                                              | pip                       | read in addition to pip's other files                                                                                                        |
| `MAVEN_ARGS` (`-s <settings.xml> -Dsettings.security=<settings-security.xml>`) | Maven 3.9+                | if a path cannot be given safely the variable is withheld and `srt-win profile status` says why under `env_withheld`; older Maven needs `-s` |
| `RUSTUP_HOME`                                                                  | rustup (`cargo`, `rustc`) | a directory: yours if set, else `%USERPROFILE%\.rustup`                                                                                      |
| `CARGO_HOME`                                                                   | cargo                     | a directory: yours if set, else `%USERPROFILE%\.cargo`; read-only                                                                            |
| none                                                                           | NuGet                     | no variable exists: pass `--configfile`, or keep a `NuGet.Config` in or above the project                                                    |
| none                                                                           | Gradle                    | no variable exists: pass properties as `ORG_GRADLE_PROJECT_<name>` or `-P`                                                                   |

`RUSTUP_HOME` and `CARGO_HOME` are returned only for a directory inside your profile that the grant reaches. Cargo can build `--offline` from the read-only cache but cannot add to it. A registry token in the readable `config.toml` is exposed.

### Stores you have moved

If these variables move a store inside your profile, the new location is protected too: `CARGO_HOME`, `GRADLE_USER_HOME`, `GNUPGHOME`, `DOCKER_CONFIG`, `AZURE_CONFIG_DIR`, `GH_CONFIG_DIR`, `AWS_SHARED_CREDENTIALS_FILE`, `AWS_CONFIG_FILE`, `NETRC`, and each file in `KUBECONFIG`. They are recorded as `env_exclusions` and stay protected until the grant is forgotten. Use `--exclude` for others.

## Exclusions

### Protected paths

Protected paths are never granted and are denied explicitly to the sandbox group. A session cannot grant read access to one, inside one, or above one (see [Restricting it](#restricting-it)). They are:

- **Keys and sign-ins:** `.ssh`, `.gnupg`, `.aws`, `.azure`, `.kube`, `.docker`, `.terraform.d`, `.wrangler`, `.vercel`, `.netlify`, `.claude`, `.config\gcloud`, `.config\gh`, `.config\configstore`
- **The same tools' Windows locations:** `%APPDATA%\gcloud`, `GitHub CLI`, `gnupg`, `com.vercel.cli`, `netlify`, `xdg.config`, `terraform.d`, `terraform.rc`; `%LOCALAPPDATA%\heroku`
- **Token files and directories of further tools:** `%LOCALAPPDATA%\github-copilot`, `.config\github-copilot`, `.config\doctl`, `%APPDATA%\doctl`, `.config\op`, `.config\hub`, `.gem\credentials`, `.pulumi\credentials.json`, `%APPDATA%\postgresql\pgpass.conf`, `.pgpass`, `%APPDATA%\Composer\auth.json`, `.composer\auth.json`, `.fly\config.yml`, `.databrickscfg`, `.boto`, `.s3cfg`, `%APPDATA%\s3cmd.ini`, `.kaggle`, `.snowsql`, `.oci`, `.bluemix`, `.ibmcloud`, `.railway`, `.supabase` (Pulumi and Fly: the token file only)
- **Feed sign-in caches:** `%LOCALAPPDATA%\.IdentityService`, `%LOCALAPPDATA%\MicrosoftCredentialProvider`
- **Credential files:** `.git-credentials`, `.netrc`, `_netrc`, `.pypirc`, `.vault-token`, `.terraformrc`, `.cargo\credentials`, `.cargo\credentials.toml`, `.config\git\credentials`, `.gradle\enterprise\keys.properties`, `.gradle\develocity\keys.properties`
- **Registry hives:** `NTUSER.DAT*`, `ntuser.ini`, `ntuser.pol`, `%LOCALAPPDATA%\Microsoft\Windows\UsrClass.dat*`
- **Browsers, mail, and password managers:** the `User Data` directories of Chrome, Edge, and Brave in every channel, Chromium, Vivaldi, and Yandex Browser; Opera's directories; the profile directories of Firefox, SeaMonkey, and Thunderbird; `EBWebView` directories under `%LOCALAPPDATA%\<app>` and `%LOCALAPPDATA%\Microsoft\<app>`; 1Password, Bitwarden, KeePass, KeePassXC
- **Windows' own stores,** under `%APPDATA%\Microsoft` and `%LOCALAPPDATA%\Microsoft`: `Credentials`, `Protect`, `Vault`, `Crypto`, `SystemCertificates`; and `%LOCALAPPDATA%\Microsoft\IdentityCache`, `TokenBroker`, `OneAuth`, `Windows\INetCookies`, `Windows\INetCache`, `Windows\WebCache`
- **`%LOCALAPPDATA%\Packages`** and this library's own state directory, `%LOCALAPPDATA%\sandbox-runtime`.
- Every other **file directly in the profile directory** except `.npmrc` and `.gitconfig`. A directory the list does not name is neither granted nor denied.

**The temporary directory.** `%LOCALAPPDATA%\Temp` is neither granted nor denied, because sessions stage directories there.

**Links.** An excluded name that is a link is excluded at its target inside the profile. A link to a network share is not followed.

### Objects the grant cannot change

Objects the grant cannot rewrite are reported in its result and in `srt-win profile status` / `getWindowsProfileReadStatus()`. Sessions start either way.

| State          | Meaning                                                                                                                                                                                                                                                                    | What to do                                                              |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `notGranted`   | Its access list cannot be written, so it stays unreadable.                                                                                                                                                                                                                 | Nothing, unless you need it.                                            |
| `selfClosed`   | An exclusion whose deny cannot be written, but whose access list already gives the sandbox account no read.                                                                                                                                                                | Nothing.                                                                |
| `unverifiable` | An exclusion whose deny cannot be written and which could not be examined. Each item gives a `cause` and `callerReads`. The warning is `profile_exclusion_unverifiable`. One that you can read is treated as readable to sandboxed commands and reported as `unprotected`. | Read the warning.                                                       |
| `staleAllow`   | A path that left the grant but still carries its allow, so it is readable. The warning is `profile_stale_allow`.                                                                                                                                                           | Run `srt-win profile retry-stale`, or remove the entry yourself.        |
| `unprotected`  | An exclusion whose deny cannot be written and whose access list lets the sandbox account read it. The warning is `profile_exclusion_unprotected`.                                                                                                                          | Show the warning. The object's owner or an administrator must close it. |

An `unprotected` item with `protectedExclusion: true` is a protected path readable through an entry an earlier run wrote, which can no longer be removed. Its `entry` is `explicit` (on the object) or `inherited` (a copy from a directory above). Remove it as the object's owner or from an elevated prompt, then run `srt-win profile grant`. A `staleAllow` item has the same fields, with `protectedExclusion: false`.

- Explicit entry: `icacls "<path>" /remove:g "*<sandbox group SID>"`
- Inherited copy: `icacls "<path>" /inheritance:e`

## When the grant changes

The grant changes only while none of your sandbox sessions or commands is running. Otherwise `grantWindowsProfileRead()`, `srt-win profile forget`, and uninstall fail with `profile_grant_blocked_by_session` or `kept_grants_in_use`. While a grant or forget runs, a session that tries to start fails with `profile_operation_in_progress`. A kept write root that is, lies inside, or lies above an exclusion is forgotten and named in `forgottenRoots`. If the process that started `srt-win exec` ends, the command is terminated and `srt-win exec` exits **26** (`session_ended` from `parseWindowsSandboxError`).

## Shared machines

The sandbox account and group exist once per machine, and the grant is to that group. Once any user's profile is granted, sandboxed commands started by any local user who can use the sandbox can read the listed directories of that profile, including the token-bearing files above and any directory added with `--include`.

On a computer with more than one user, do not apply the grant. Install with `--skip-profile-grant` (`skipProfileGrant: true`), or run `srt-win profile forget`.

Another user's session can also read a kept write root, but not write it (see [The child token and kept write grants](security-model.md#the-child-token-and-kept-write-grants)).

## Restricting it

### For a session

`filesystem.denyRead` and `credentials.files` entries (`mode: "mask"` included) apply on top of the grant until the session ends. `denyRead: ['~']` makes the whole profile unreadable for that session. A session refuses to start with `srt_win_outdated` on an `srt-win` that does not report the capabilities the library needs.

### For every session

Pass paths inside the profile as `profileExclude` on the install, `exclude` to `grantWindowsProfileRead()`, or `srt-win profile grant --exclude <path>` (repeatable). They are recorded for later runs. `replaceExclusions: true` (`--replace-excludes`) makes the given list the whole added list. Built-in exclusions cannot be removed. Use this for stores, not for a session's `denyRead` or `credentials.files` paths, because no session can use a directory above a recorded exclusion as a write root.

### Paths a session cannot grant

`initialize()` rejects with `profile_exclusion_read_grant` when a path the session would grant (`filesystem.allowRead`, `allowWrite`, or the working directory) reaches an excluded one.

| The path is …            | a protected path | the temporary directory |
| ------------------------ | ---------------- | ----------------------- |
| the excluded path itself | refused          | refused                 |
| inside it                | refused          | allowed                 |
| above it                 | refused          | refused                 |

So the profile directory, `AppData`, or any directory containing an excluded path cannot be a working directory.

An embedding program can open a protected store for reading:

```typescript
SandboxManager.initialize(config, askCallback, false, {
  dangerouslyAllowReadOfProfileExclusions: [path],
})
```

It is not a configuration key and admits only `allowRead` paths.

## Removing it

`forgetWindowsProfileRead({ srtWin })` or `srt-win profile forget` removes the grant from every recorded path. `windows-uninstall` does the same. `forgetWindowsProfileReadAsync()` does not block the event loop. It fails with `kept_grants_in_use` while a sandbox session or command runs. A path on an unreachable volume is listed in `deferred` (`srt-win profile forget --json`) and may keep the entry. For a kept write grant on a volume that will not return, `srt-win acl forget --drop-pending <path>` gives the record up.
