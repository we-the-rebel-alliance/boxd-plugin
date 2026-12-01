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

`.github/workflows/release.yml` runs on the tag:

- it rejects a tag that does not name `package.json`'s version;
- it runs the whole gate, including a bundle that must leave `dist/` unchanged;
- it writes the conformance report to `release/conformance.json`, packs the package with `npm pack`, and writes
  `release/SHA256SUMS`;
- it checks those files against `release/SHA256SUMS` from inside `release/`;
- it creates the GitHub release with the tarball, the conformance report and the checksums.

Each sum names its file by its bare name, so `sha256sum -c SHA256SUMS` also passes in the folder a person downloads.

A consumer pins the tag. The tarball is the same package the repository builds, and it is not published to npm.
