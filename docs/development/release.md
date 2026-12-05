# Release

Releases are tags on `master`, not npm packages. A host installs one as
`github:we-the-rebel-alliance/boxd-plugin#v<version>`.

## Cut a release

1. Prepare the version in one pull request, `chore(release): prepare vX.Y.Z`: the version in `package.json` and
   `package-lock.json`, the `CHANGELOG.md` section, and `npx plugin-kit docs` when the manifest changed.
2. Merge it once CI passed.
3. The owner tags the merged commit: `npx plugin-kit release <version>`, then `git push origin v<version>`. An agent
   never pushes a tag on its own.

## What the tag publishes

`.github/workflows/release.yml` calls the organisation's `reusable-plugin-release.yml`, pinned to the commit this
repository reviewed. On the tag it:

- rejects a tag that is not on the default branch or does not name `package.json`'s version;
- writes the conformance report from the committed `dist/`, packs the package with `npm pack`, and writes
  `SHA256SUMS`;
- checks those files against `SHA256SUMS`;
- creates the non-draft GitHub Release with the tarball, the conformance report and the checksums.

Each sum names its file by its bare name, so `sha256sum -c SHA256SUMS` also passes in the folder a person downloads.
Releases are unsigned by default (decision 0034): no signing key is needed, and `sha256sum -c SHA256SUMS` is the check
a person runs.

A consumer pins the tag. The tarball is the same package the repository builds, and it is not published to npm.
