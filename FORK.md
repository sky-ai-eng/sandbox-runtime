# This fork

`sky-ai-eng/sandbox-runtime` is a fork of
[`anthropics/sandbox-runtime`](https://github.com/anthropics/sandbox-runtime).
It is developed on its own from upstream's 0.0.83 release. The README is still
upstream's, and describes this fork except where this file says otherwise.

## What it carries

To list this fork's own commits:

```bash
git remote add upstream https://github.com/anthropics/sandbox-runtime.git
git fetch upstream --tags
git log --oneline --no-merges "$(git describe --tags --abbrev=0 upstream/main)"..main
```

## Releases

Versions continue upstream's numbering. Upstream's last release when this
fork began was 0.0.83, so the first release here is 0.0.84. A release's tag
is `v<version>`.

The package is not published to npm. The release workflow builds it with its
native helpers, as upstream's does, and attaches two files to the GitHub
release:

- the tarball `npm pack` produces, `anthropic-ai-sandbox-runtime-<version>.tgz`;
- `<tarball>.integrity`, its digest in the form a lockfile's `integrity`
  field takes.

The package has upstream's name, `@anthropic-ai/sandbox-runtime`. To install
a release:

```bash
npm install https://github.com/sky-ai-eng/sandbox-runtime/releases/download/v<version>/anthropic-ai-sandbox-runtime-<version>.tgz
```

To cut a release, set `version` in `package.json` and `package-lock.json` in a
pull request, merge it, and publish a GitHub release whose tag is `v<version>`
on that commit. The workflow refuses a tag that differs from the packed
version.

## Following upstream

If upstream releases again, its release is merged into `main` from its tag,
in a pull request merged with a merge commit. `main` is never rebased or
force-pushed.

## Commits

This fork's own commits follow
[Conventional Commits](https://www.conventionalcommits.org/): `feat(scope):`,
`fix(scope):`, `ci:`, `docs:`, `chore:`. Pull requests are squashed, and the
pull request's title becomes the commit's subject, so the title follows the
same form. Upstream's commits keep the subjects they have.
