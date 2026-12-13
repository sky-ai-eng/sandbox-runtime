# This fork

`sky-ai-eng/sandbox-runtime` is a fork of
[`anthropics/sandbox-runtime`](https://github.com/anthropics/sandbox-runtime).
It carries a small number of changes on top of upstream's releases. The rest
of this repository, the README included, is upstream's.

## What it carries

`main` is an upstream release plus this fork's own commits. To list them:

```bash
git remote add upstream https://github.com/anthropics/sandbox-runtime.git
git fetch upstream --tags
git log --oneline --no-merges "$(git describe --tags --abbrev=0 upstream/main)"..main
```

Each release's notes list them too.

## Releases

A release is a tag `v<upstream version>-sky.<n>`, such as `v0.0.83-sky.1`: the
upstream release it is built on, and the count of this fork's releases on that
one. The package's `version` is the same without the `v`.

The package is not published to npm. The release workflow builds it with its
native helpers, as upstream's does, and attaches two files to the GitHub
release:

- the tarball `npm pack` produces, `anthropic-ai-sandbox-runtime-<version>.tgz`;
- `<tarball>.integrity`, its digest in the form a lockfile's `integrity`
  field takes.

The package keeps upstream's name, `@anthropic-ai/sandbox-runtime`, so a
consumer changes where the package comes from and nothing else:

```bash
npm install https://github.com/sky-ai-eng/sandbox-runtime/releases/download/v<version>/anthropic-ai-sandbox-runtime-<version>.tgz
```

To cut a release, set `version` in `package.json` and `package-lock.json` in a
pull request, merge it, and publish a GitHub release whose tag is `v<version>`
on that commit. The workflow refuses a tag that differs from the packed
version.

## Following upstream

A new upstream release is merged into `main` from its tag, in a pull request
merged with a merge commit. `main` is never rebased or force-pushed.

A change that is useful to every user of the runtime is offered upstream as
well, and dropped here once a release this fork is built on has it.

## Commits

This fork's own commits follow
[Conventional Commits](https://www.conventionalcommits.org/): `feat(scope):`,
`fix(scope):`, `ci:`, `docs:`, `chore:`. Pull requests are squashed, and the
pull request's title becomes the commit's subject, so the title follows the
same form. Upstream's commits keep the subjects they have.
