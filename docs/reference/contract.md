# Contract

What this repository is for, where its concerns end, what it publishes and consumes, and who runs it. The README
carries the same five lines; this page says them in full.

## For

Running OpenCode sessions on private [boxd](https://boxd.sh) machines, one work per machine, and bringing each work's
transcript, files and git back to this machine. A work is one task with one id, one machine (`oc-<workId>`) and one
root session plus the child sessions its subagents start. The plugin serves a person or an app host that runs OpenCode
and has the signed-in boxd CLI on its `PATH`.

## Not for

- **A helper on this machine.** Use OpenCode's subagent tool. This plugin's unit of work is a private boxd machine, not
  a child session here.
- **A general boxd client outside OpenCode sessions.** The signed-in `boxd` CLI is the client: it talks to boxd, and
  the plugin never contacts boxd's API. The plugin holds no account, credential or API client of its own.
- **The plugin contract itself.** [`plugin-contract`](https://github.com/we-the-rebel-alliance/plugin-contract) sets
  the standard, the schemas and the conformance suite every plugin keeps. This repository consumes it; it does not
  define it.

## Publishes

Each release is a Git tag `vX.Y.Z` and a GitHub release. A host installs it from the tag as
`github:we-the-rebel-alliance/boxd-plugin#vX.Y.Z`. The release holds:

| Artefact | What it is | Schema or API version |
|---|---|---|
| `we-the-rebel-alliance-boxd-plugin-X.Y.Z.tgz` | the packed package `@we-the-rebel-alliance/boxd-plugin`, built by `npm pack` from the tagged commit | capability manifest version 1; host range OpenCode `>=2.4.1 <2.5.0` |
| `conformance.json` | the plugin-contract conformance report, from `npx plugin-kit check --json` | plugin-contract 0.0.0 (v0) |
| `SHA256SUMS` | the SHA-256 digests of the tarball and the conformance report | not versioned |

The docs site at <https://we-the-rebel-alliance.github.io/boxd-plugin/> is published from `master` on every push. The
package is not published to npm.

## Consumes

| What | From | Pin |
|---|---|---|
| The plugin standard and its runtime | [`plugin-contract`](https://github.com/we-the-rebel-alliance/plugin-contract) | 0.0.0, commit `252e19fb9f7eedf3cdd37bb8ea2859fbaa162cd0`, integrity `sha512-N3HrpIqOTwl30CPG2AvtaYbjZluYqC4JAUH8nAhS2ZigBlsBtFivZEbc3Y5y1JA1y+/+xEMGAiEFGh6bFC+pzQ==` in `package-lock.json` |
| OpenCode's public plugin API | OpenCode | `@opencode/client`, `@opencode/plugin` and `@opencode/sdk` 2.4.1 in `devDependencies`; the host range is `>=2.4.1 <2.5.0` |
| The boxd CLI | the signed-in laptop `boxd` on the host's `PATH` | the operator installs it; the port is written to 0.3.8, and this repository does not pin the binary |

The plugin has no runtime dependency. `npm ci --ignore-scripts` installs development tooling only.

## Run by

The OpenCode hosts that install it: the managed OpenCode host built from
[`app`](https://github.com/we-the-rebel-alliance/app) and a person's own OpenCode. `deploy` does not run the plugin.
