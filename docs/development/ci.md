# CI

Every check runs through the organisation's reusable workflows in `we-the-rebel-alliance/.github`, called at `master`,
on the organisation's `boxd-public` runner because the repository is public. The release workflow pins the commit this
repository reviewed. The `ci` job is the one required check on `master`, and it fails closed.

## The jobs

| Job | What it does |
|---|---|
| `plugin` | Calls `reusable-plugin-ci.yml` at `master`: `check`, `docs`, `actionlint` and the OpenCode 2.6.4 install. |
| `contract` | Runs the stages the reusable `check` does not: the conformance test, the recorded-fixture check, the host suite and the pack test. |
| `docs` | Builds the site with `mkdocs build --strict` and proves the built site carries its own faces and asks no font host. |
| `brand` | Runs `scripts/check-brand.mjs --self-test` and then the guard over every tracked file: a plugin names no product of ours. |
| `repo-check` | Calls `reusable-repository-check.yml` at `master`: the organisation's repository standards check, the same one the owner runs locally with `repo-check --local`. |
| `ci` | Needs `plugin`, `contract`, `docs`, `brand` and `repo-check`, runs with `if: always()`, and fails unless every one succeeded. |

A called workflow's checks report as `plugin / check`, `plugin / docs`, `plugin / actionlint` and `plugin / ci`; the
required check is the top-level `ci`. A skipped job never passes it.

The reusable `check` runs `npm ci --ignore-scripts`, the lint, the typecheck, a bundle that must leave `dist/`
unchanged, `npm test`, `npx plugin-kit check` and `npx plugin-kit docs --check`. Its `install` job proves the pushed
commit installs in OpenCode 2.6.4, and its `docs` job builds the site with `mkdocs build --strict` and the pinned
`docs/requirements.txt`. `npm test` leaves out `test/unit/prover.test.ts` and `test/unit/guest-tree.test.ts`, because
those tests start the stock host they are given, and the reusable job has only the runner's own OpenCode, which is not
the tested release.

`npm test` also checks that a host can load the packaged icons and metadata and render both neutral and branded
views offline. To repeat that check alone, run `node scripts/check.mjs presentation`.

The `contract` job installs Node 24 and the stock OpenCode 2.6.4 the pack test starts, and takes the runner's own Bun
when it is 1.4.5 or newer, or the pinned `bun-v1.4.5` from bun.sh when the runner has none or an older one. It then runs
`node scripts/check.mjs conformance record prover host pack`. Each of those stages is in the local `npm run check` gate
too. The workflow sets `NODE_EXTRA_CA_CERTS` to the system trust store, because the runner intercepts TLS with a
certificate Node does not trust by itself.

The workflow runs on `pull_request`, on a push to `master` and on `merge_group`, so a merge queue waits for the same
gate. Its concurrency group cancels a superseded pull request run but never a push to `master`.

## The site

`.github/workflows/docs.yml` builds the site with the pinned `docs/requirements.txt` and `mkdocs build --strict`, then
publishes it to GitHub Pages with `actions/configure-pages`, `actions/upload-pages-artifact` and `actions/deploy-pages`.
Its deploy job carries the condition, so it runs only when the event is a push and the ref is `refs/heads/master`; a
manual run from another branch builds the site without publishing it. Pages must be on for the repository, which is a
repository setting. The workflow sets `NODE_EXTRA_CA_CERTS` to the system trust store as `ci.yml` does, because the
Pages actions run on Node.

## Release

`.github/workflows/release.yml` calls the organisation's `reusable-plugin-release.yml` on a `v*` tag. It checks that the
tag is on the default branch and names the version in `package.json`, writes the conformance report from the committed
`dist/`, packs the release files and publishes the non-draft GitHub Release. It does not run the gate or rebuild `dist/`;
`ci` on `master` already proved the committed bundle. [Release](release.md) has the steps.
