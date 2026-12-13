# Contributing

This repository began as a fork of
[`anthropics/sandbox-runtime`](https://github.com/anthropics/sandbox-runtime)
at its 0.0.83 release, and continues the project on its own. The package is
`@sky-ai-eng/sandbox-runtime`.

## Commits

Commits follow [Conventional Commits](https://www.conventionalcommits.org/):
`feat(scope):`, `fix(scope):`, `ci:`, `docs:`, `chore:`. Pull requests are
squashed, and the pull request's title becomes the commit's subject, so the
title follows the same form. Commits from before the fork keep the subjects
they have.

## Releases

Versions continue the numbering the project had: the last release before the
fork was 0.0.83, so the first release here is 0.0.84. A release's tag is
`v<version>`.

To cut a release, set `version` in `package.json` and `package-lock.json` in a
pull request, merge it, and publish a GitHub release whose tag is `v<version>`
on that commit. The release workflow builds the package with its native
helpers and publishes it to npm from the `npm` environment, with npm's trusted
publishing: the repository holds no npm token.

## Changes in `anthropics/sandbox-runtime`

If that repository releases again, its release is merged into `main` from its
tag, in a pull request merged with a merge commit. `main` is never rebased or
force-pushed.

To list the commits made here since the fork:

```bash
git remote add upstream https://github.com/anthropics/sandbox-runtime.git
git fetch upstream --tags
git log --oneline --no-merges "$(git describe --tags --abbrev=0 upstream/main)"..main
```
