# CI

Every check runs in `.github/workflows/ci.yml` on the organisation's `boxd-public` runner, because the repository is
public. The `ci` job is the one required check on `master`.

## The jobs

| Job | What it does |
|---|---|
| `docs` | Builds the docs site with `mkdocs build --strict` and the pinned `docs/requirements.txt`. |
| `ci` | Needs `docs`, then runs `npm run check` and the checks around it. |

The `ci` job:

- checks out the repository and installs Node 24 and Bun 1.4.4;
- points the contract's Git dependency at HTTPS, because a runner has no SSH key;
- runs `npm ci --ignore-scripts`, the lint, and a bundle that must leave `dist/` unchanged;
- installs actionlint by version and checksum, and lints every workflow;
- installs the stock OpenCode 2.4.1 binary and proves that a Git-tag install of this repository loads;
- runs `npm run check`, which is the whole local gate.

A pull request from a fork waits for approval before the jobs run.

## The site

`.github/workflows/docs.yml` builds the site and publishes it to GitHub Pages on every push to `master`. The `deploy`
job needs `build` and runs in the `github-pages` environment. Pages must be on for the repository, which is a repository
setting.

## Release

`.github/workflows/release.yml` runs on a `v*` tag. It checks that the tag names the version in `package.json`, runs the
gate, packs the release files and creates the GitHub release. [Release](release.md) has the steps.
