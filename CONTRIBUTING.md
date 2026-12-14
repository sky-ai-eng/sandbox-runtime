# Contributing

The package is `@sky-ai-eng/sandbox-runtime`.
[docs/contributors/development.md](docs/contributors/development.md) covers
building and testing.

## Issues

Work is tracked in this repository's
[GitHub issues](https://github.com/sky-ai-eng/sandbox-runtime/issues). A pull
request that resolves one ends with `Resolves #<number>`, which closes the
issue when the pull request merges. Do not link the repository this one was
forked from in an issue, a commit, or a pull request.

## Commits

Commits follow [Conventional Commits](https://www.conventionalcommits.org/):
`feat(scope):`, `fix(scope):`, `ci:`, `docs:`, `chore:`. Pull requests are
squashed, and the pull request's title becomes the commit's subject, so the
title follows the same form. Commits from before 0.0.84 keep the subjects they
have.

## Pull requests

A new pull request opens with the template in
`.github/pull_request_template.md`: the problem, the change, how it was
checked, and a table of changed lines by kind. Fill the table with

```bash
npm run --silent pr-lines
```

which counts the branch against the merge base of its base branch, as GitHub's
"Files changed" does. `npm run pr-lines -- --help` lists its flags.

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
