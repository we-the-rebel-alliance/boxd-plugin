# Release

Releases are tags on `master`, not npm packages. `v0.0.0-beta.3` is a beta release for OpenCode 2.6.7, installed as
`github:we-the-rebel-alliance/boxd-plugin#v0.0.0-beta.3`.

## Cut a release

1. Prepare the version in one pull request, `chore(release): prepare vX.Y.Z`: the version in `package.json` and
   `package-lock.json`, the `CHANGELOG.md` section, and `npx plugin-kit docs` when the manifest changed.
2. Merge it once CI passes.
3. Create an annotated tag `v<version>` on the green commit of `master` and push it; that starts `.github/workflows/release.yml`.

## What the tag publishes

`.github/workflows/release.yml` calls the organisation's `reusable-plugin-release.yml`, pinned to the commit this
repository reviewed. On the tag it:

- rejects a tag that is not on the default branch or does not name `package.json`'s version;
- writes the conformance report from the committed `dist/`, packs the package with `npm pack`, and writes
  `SHA256SUMS`;
- checks those files against `SHA256SUMS`;
- creates the non-draft GitHub Release with the tarball, the conformance report and the checksums.

Each sum names its file by its bare name, so `sha256sum -c SHA256SUMS` also passes in the folder a person downloads.
Releases are unsigned by default: no signing key is needed, and `sha256sum -c SHA256SUMS` is the check
a person runs.

A consumer pins the tag. The tarball is the same package the repository builds, and it is not published to npm.
