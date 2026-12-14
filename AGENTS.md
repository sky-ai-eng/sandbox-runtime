# AGENTS.md

Rules for agents and people changing this repository. `CLAUDE.md` is a link to this file. The repository is public: commit no secrets and nothing specific to one deployment.

[docs/contributors/development.md](docs/contributors/development.md) covers building and testing. [CONTRIBUTING.md](CONTRIBUTING.md) covers issues, commits, pull requests, and releases.

## What the sandbox is for

The sandbox is not a flawless security boundary. Strong isolation is a VM's or gVisor's job.

The always-on protections ([docs/users/protected-files.md](docs/users/protected-files.md)) stop an agent from planting something that runs implicitly outside the sandbox: on a routine git command, a shell start, or opening the folder in an editor or Claude Code, without anyone choosing to run the project's code. They are not a promise that nothing the agent writes ever runs outside. Writing code people run is the agent's job.

A gap is worth fixing when all three hold:

1. It is an implicit path the docs already claim to cover.
2. The fix is cheap on every wrap.
3. It does not break common commands.

A gap that fails one of them is stated in the docs as a limit.

## Settings, CLI, and library

These are the product. A caller's settings file, the `srt` flags, and the library's exports are held to the same rules.

- **Bad input fails.** An unknown key is rejected. An invalid value is rejected with its key named, never clamped, defaulted, or dropped.
- **Fail closed.** When a protection cannot be applied, the wrap fails, or falls back to a stricter one and logs a warning. It never reports success for a protection that is not there.
- **One meaning per setting.** A setting does one thing. No value selects a second behavior by being empty, and no setting changes what another one means.
- **One mechanism across platforms** where the platforms allow it. A pull request says which platforms it changes.
- **Existing callers keep working.** A setting that no longer matters stays accepted and is documented as ignored. A pull request says so when existing settings behave differently after it.
- **The docs are part of the change.** A change in behavior updates `docs/` in the same pull request, including what the sandbox does not protect.

## Code

- **Comments say why.** They do not restate the code, and they describe what ships in this commit, never how it got there: no "formerly", no "renamed from". History goes in the commit message and the pull request.
- **A security check names its threat.** A comment marked `THREAT:` says what a sandboxed command could do without the check.
- **No issue numbers in comments**, with one exception. Work knowingly left undone is marked where it is missing, as `// TODO(#25): <what is missing>`. The GitHub issue must already exist and describe that gap. Otherwise, do the work now or ask.
- **Measure before claiming.** A cost or a limit stated in a comment, a doc, or a pull request is one you measured, with the platform named.

## Tests

- **A protection is tested by attempting what it forbids** in a real sandbox and checking the result, not only by reading the generated profile or mount list.
- **Each platform's tests run on that platform.** Linux tests need Linux: CI, or a privileged container.
- **Say what ran.** The pull request lists the commands, where they ran, what passed, and what was not run. Baseline: `npx eslint .`, `npm run typecheck`, `npm run build`, and `npm test`.

## Prose

Say what you mean. When a literal phrase is available, use it in place of a metaphor: "we should vary the parameter", not "a dial worth turning". Every list takes the serial comma.

Each docs tree has one reader: `docs/users/` for people who run `srt` or call the library, `docs/platforms/` and `docs/security/` for people judging what it does on their system, and `docs/contributors/` for people changing the code. Keep what a reader acts on: commands, values, consequences, and the exact errors they will search for.
