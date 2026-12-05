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

Releases are tags, not npm packages. A release is prepared in one pull request,
`chore(release): prepare vX.Y.Z`: the version in `package.json` and `package-lock.json`, the `CHANGELOG.md` section, and
`npx plugin-kit docs` if the manifest changed. The owner pushes the tag after `master`'s CI passed; the release workflow
checks that the tag is on `master` and names the version in `package.json`, then publishes the GitHub release from the
committed `dist/`, with the packed tarball, the conformance report and `SHA256SUMS`. It does not run the gate or rebuild
`dist/`. The release tag is `vX.Y.Z`; a consumer installs from the tag as the README shows.
