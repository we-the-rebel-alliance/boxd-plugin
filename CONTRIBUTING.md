# Contributing

The plugin follows [the plugin standard](https://github.com/we-the-rebel-alliance/plugin-contract/blob/master/docs/reference/plugin-standard.md).
Read [AGENTS.md](AGENTS.md) for the layout and the rules.

```sh
npm ci --ignore-scripts
npm run check        # typecheck, bundle, unit, conformance, host, pack, actionlint, plugin-kit check

# The docs site.
python3 -m venv .venv
.venv/bin/pip install -r docs/requirements.txt
.venv/bin/mkdocs build --strict
```

You need Node 24 and Bun, which the tests use.

- Add or change a method in `package.json` `capabilities.methods` first, then its handler in `src/handlers/`, then its
  tests.
- Run `npx plugin-kit docs` after a manifest change, and commit the generated sections.
- `dist/` is built by `npm run bundle` and committed; do not edit it by hand. CI fails if it is stale.

## Releases

Releases are tags on `master`, not npm packages. `v0.0.0-beta.3` is a beta release for OpenCode 2.6.7, installed as
`github:we-the-rebel-alliance/boxd-plugin#v0.0.0-beta.3`. Prepare a release in one pull request with the version in
`package.json` and `package-lock.json`, the `CHANGELOG.md` section, and `npx plugin-kit docs` if the manifest changed.
An annotated tag `v<version>` on a green commit of `master` starts `.github/workflows/release.yml`, which checks that
the tag is on `master` and names the version in `package.json`, then publishes the GitHub release from the committed
`dist/`, with the packed tarball, the conformance report and `SHA256SUMS`. It does not run the gate or rebuild `dist/`.
