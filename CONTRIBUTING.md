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

Releases are cut by [release-please](https://github.com/googleapis/release-please).
It keeps a release pull request open on `main` that sets the next version and
adds the commits since the last release to `CHANGELOG.md`. It reads the
commits' types: a `fix` or a `feat` raises the patch version, and a breaking
change (`!` after the type, or a `BREAKING CHANGE:` footer) raises the minor
version. Commits of other types appear in no changelog and cause no release.

To release, merge the release pull request. That publishes a GitHub release
tagged `v<version>`, and the release workflow builds the package with its
native helpers and publishes it to npm from the `npm` environment, with npm's
trusted publishing: the repository holds no npm token.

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
