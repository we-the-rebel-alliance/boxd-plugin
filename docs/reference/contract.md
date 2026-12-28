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

`v0.0.0-beta.3` is a beta release for OpenCode 2.6.7. A host installs it from the tag as
`github:we-the-rebel-alliance/boxd-plugin#v0.0.0-beta.3`. The release holds:

| Artefact | What it is | Schema or API version |
|---|---|---|
| `we-the-rebel-alliance-boxd-plugin-0.0.0-beta.3.tgz` | the packed package `@we-the-rebel-alliance/boxd-plugin`, built by `npm pack` from the tagged commit | capability manifest version 2; host supported and recommended OpenCode `2.6.7`, with the tested list empty pending stock binary evidence |
| `conformance.json` | the plugin-contract conformance report, from `npx plugin-kit check --json` | plugin-contract 0.0.0-beta.6 (v2) |
| `SHA256SUMS` | the SHA-256 digests of the tarball and the conformance report | not versioned |

The docs site at <https://we-the-rebel-alliance.github.io/boxd-plugin/> is published from `master` on every push. The
package is not published to npm.

## Consumes

| What | From | Pin |
|---|---|---|
| The plugin standard and its runtime | [`@we-the-rebel-alliance/plugin-contract`](https://github.com/we-the-rebel-alliance/plugin-contract) | `@we-the-rebel-alliance/plugin-contract` v0.0.0-beta.6, at commit `c8fbd1b6d9af4bdb8459ef82f6979051c16aed23` (`package-lock.json`) |
| OpenCode's public plugin API | OpenCode | `@opencode/client`, `@opencode/plugin` and `@opencode/sdk` 2.6.7 in `devDependencies`; the supported host is `2.6.7` |
| The boxd CLI | the signed-in laptop `boxd` on the host's `PATH` | the operator installs it; the port is written to 0.3.10, and this repository does not pin the binary |

The plugin has no runtime dependency. `npm ci --ignore-scripts` installs development tooling only.

## Run by

The OpenCode hosts that install it: the managed OpenCode host built from
[`app`](https://github.com/we-the-rebel-alliance/app) and a person's own OpenCode. `deploy` does not run the plugin.
