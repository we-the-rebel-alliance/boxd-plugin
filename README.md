# boxd for OpenCode

<!-- header:start -->
<!-- header:meta {"title":"boxd","tagline_1":"Private boxd machines for OpenCode.","tagline_2":"One work per machine, harvested back.","strip":"plugin-contract \u00b7 Bun/Node \u00b7 OpenMono docs","licence":"MIT","lang":"TypeScript","has_release":true} -->

<div align="center">

[![ci](https://github.com/we-the-rebel-alliance/boxd-plugin/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/we-the-rebel-alliance/boxd-plugin/actions/workflows/ci.yml)
[![docs](https://img.shields.io/badge/docs-mkdocs%20material-blue.svg)](https://we-the-rebel-alliance.github.io/boxd-plugin/)
[![release](https://img.shields.io/github/v/release/we-the-rebel-alliance/boxd-plugin?include_prereleases&label=release&logo=github)](https://github.com/we-the-rebel-alliance/boxd-plugin/releases)
[![licence](https://img.shields.io/badge/licence-MIT-yellow.svg)](LICENSE)
[![runtime](https://img.shields.io/badge/runtime-TypeScript-orange.svg)](#development)

</div>

```text
 _                  _
| |__   _____  ____| |
| '_ \ / _ \ \/ / _` |
| |_) | (_) >  < (_| |
|_.__/ \___/_/\_\__,_|

   Private boxd machines for OpenCode.
   One work per machine, harvested back.
```

<div align="center">

**Private boxd machines for OpenCode. One work per machine, harvested back.**
plugin-contract · Bun/Node · OpenMono docs

[Docs](https://we-the-rebel-alliance.github.io/boxd-plugin/) · [Quickstart](#30-second-start) · [Contract](docs/reference/contract.md) · [Development](#development) · [Security](https://github.com/we-the-rebel-alliance/boxd-plugin/security/policy)

</div>

<!-- header:end -->

Runs OpenCode sessions on private [boxd](https://boxd.sh) machines, one work per machine, and brings each transcript, its
files and its git back here. A work is one task with one id, one machine (`oc-<workId>`) and one root session plus the
child sessions its subagents start. This machine is the source of truth; the work's machine is a cache with more CPU.

## What it does

- Runs many OpenCode sessions in parallel, each on its own private boxd machine or in a slot on a shared one.
- Starts a work from its repository's warm image, so the checkout, the toolchain and the dependencies are already there.
- Submits prompts and steers a running session, then reads its phase, last message, cost and done report.
- Groups the fleet by product, role, feature or task, with awake, asleep, cost per hour and today's cost for each value.
- Harvests a work's transcript, files and git back into this machine's OpenCode.
- Sleeps, resumes and drops works; `drop` refuses a machine whose commits are not on a remote.

## Contract

- **For:** running OpenCode sessions on private boxd machines, one work per machine, and bringing each work's
  transcript, files and git back to this machine, for a person or an app host that runs OpenCode.
- **Not for:** a helper on this machine (OpenCode's subagent tool), a general boxd client outside OpenCode sessions
  (the signed-in `boxd` CLI), or the plugin contract itself (`plugin-contract`, which sets the standard and the
  conformance suite). The plugin holds no account, credential or boxd API client of its own.
- **Publishes:** `v0.1.9` is a release for OpenCode 2.6.7, installed from the tag as
  `github:we-the-rebel-alliance/boxd-plugin#v0.1.9`, with the packed tarball
  `we-the-rebel-alliance-boxd-plugin-0.1.9.tgz` (the package `@we-the-rebel-alliance/boxd-plugin`, capability
  manifest version 2, host supported and recommended at OpenCode `2.6.7`, with the tested list empty and other versions
  starting with untested status, refusing only when a required API is missing),
  `conformance.json` (the plugin-contract conformance report) and `SHA256SUMS`; and the docs site. It is not published
  to npm.
- **Consumes:** `@we-the-rebel-alliance/plugin-contract` v0.8.3, at commit `cccf84a31421717b335bde9f7d06bf86e5a863ec` (`package-lock.json` resolves the same commit); OpenCode's public plugin API
  2.6.7 (`2.6.7`); and the signed-in `boxd` CLI (0.3.10) on the host's `PATH`, which the operator installs. The plugin
  has no runtime dependency.
- **Run by:** the OpenCode hosts that install it: the managed host built from `app` and a person's own OpenCode.
  `deploy` does not run it.

### Connection display

Hosts can load `./package.json` and `./presentation.v1.json` from the installed package without starting the plugin.
Use `./icon.svg`, `./icon-128.png` or `./icon-256.png` for the plugin. Supply your own product name, logo and theme through
[the presentation API](https://github.com/we-the-rebel-alliance/plugin-contract/blob/v0.8.3/docs/reference/presentation.md).
This plugin declares no separate account flow. Check service and local prerequisites before showing it as ready.

## Highlights

- **One work, one identity.** Each work has its own id, machine or slot, folders, OpenCode server, logs and session tree.
- **This machine is the truth.** The transcript, files and git return here, and a rebuilt work is restored from the ledger.
- **Warm images.** `ensure` starts from the repository's warm image when one exists, and builds a missing golden image itself.
- **Slots.** Small works share one machine, each with its own session, notices and harvest, and its cost is counted once.
- **A local ledger.** Works, events and cost are recorded here, with a durable copy on a registry machine.
- **Events, not polling.** Every change carries one `change:` label, so an automation reacts without reading status.
- **Preview-then-commit actions.** All 9 write-capable methods are declared `boxd.<verb>` actions (`plan_<commit>` plus commit with `{ planId }`). On stock OpenCode, a commit runs only through its plan and the person's OpenCode permission rules: `access: "all"` allows every non-denied method without asking, `ask-changes` prompts for mutating methods, and `read-only` denies them. An app with no agent confirms a commit with a host-signed grant verified against `actionKeys`; without one the same access rules decide whether it runs or asks. Spend previews return resolved targets, numeric bounds and rate provenance with any unknown retrieval date disclosed; an optional `spendCeiling` caps it, and commits report truthful uncharged or uncertain usage.
- **Orphan inspection and batched adoption.** `status({ include: ["machines"] })` classifies every machine in the organisation, the `boxd.machines.list` snapshot answers the same classes, orphans and limit figures, and `plan_ensure({ select: "orphans", workIds, limit })` adopts actionable orphans in bounded batches.
- **A guarded drop.** Nothing automatic ever drops a work, and `drop` refuses commits that are not on a remote.
- **No plugin-held account.** The signed-in `boxd` CLI on this machine does the work; the plugin holds no credential.

## 30-second start

OpenCode `2.6.7` as the supported target (other versions start and report untested status, refusing only if a
required API is missing), the boxd CLI signed in on the `PATH`, and a model key the works can reach.

```sh
boxd auth login
opencode plugin add github:we-the-rebel-alliance/boxd-plugin#v0.1.9
opencode reload
```

Run `/boxd` in a session: it reports the host, the fleet and one next step. [Quick start](docs/getting-started/quickstart.md)
makes the first work.

## Documentation

The site is at **https://we-the-rebel-alliance.github.io/boxd-plugin/**.

| Section | Pages |
|---|---|
| Getting started | [Installation](docs/getting-started/installation.md), [Quick start](docs/getting-started/quickstart.md) |
| Guides | [Automations](docs/automations.md), [Upgrading](docs/guides/upgrading.md), [Switchover](docs/guides/switchover.md) |
| Reference | [Contract](docs/reference/contract.md), [Capabilities](docs/capabilities.md), [Configuration](docs/configuration.md), [Accounts](docs/accounts.md), [Security](docs/security.md) |
| Development | [Architecture](docs/development/architecture.md), [Testing](docs/development/testing.md), [CI](docs/development/ci.md), [Release](docs/development/release.md) |

## Capabilities

The plugin's contract surface, generated from `package.json`.

<!-- generated:capabilities -->
### Methods

| Method | Class | Accounts | Operations |
|---|---|---|---|
| `status` | read | none | `boxd.machine.list`, `boxd.manage.machine-limit`, `boxd.manage.usage`, `boxd.manage.billing-activity`, `boxd.env.list`, `boxd.snapshots.list`, `boxd.machine.exec`, `boxd.local.ledger.read` |
| `events_list` | read | none | `boxd.local.ledger.read` |
| `job` | read | none | `boxd.machine.list`, `boxd.machine.exec`, `boxd.local.ledger.read` |
| `read` | read | none | `boxd.machine.list`, `boxd.machine.exec` |
| `probe` | read | none | none |
| `ensure` | admin | none | `boxd.machine.new`, `boxd.machine.get`, `boxd.machine.list`, `boxd.machine.label.set`, `boxd.machine.egress`, `boxd.machine.resize`, `boxd.machine.reboot`, `boxd.machine.wake`, `boxd.machine.config.set`, `boxd.snapshots.save`, `boxd.machine.cp`, `boxd.machine.exec`, `boxd.manage.machine-limit` |
| `submit` | write | none | `boxd.machine.list`, `boxd.machine.wake`, `boxd.machine.cp`, `boxd.machine.exec` |
| `harvest` | export | none | `boxd.machine.wake`, `boxd.machine.exec`, `boxd.machine.cp`, `boxd.local.session.import` |
| `sleep` | write | none | `boxd.machine.get`, `boxd.machine.hibernate` |
| `resume` | admin | none | `boxd.machine.list`, `boxd.machine.get`, `boxd.machine.new`, `boxd.machine.wake`, `boxd.machine.cp`, `boxd.machine.exec`, `boxd.manage.machine-limit` |
| `reassign` | admin | none | `boxd.machine.get`, `boxd.machine.list`, `boxd.machine.rename`, `boxd.machine.label.set` |
| `golden` | admin | none | `boxd.snapshots.list`, `boxd.snapshots.save`, `boxd.snapshots.remove`, `boxd.machine.new`, `boxd.machine.get`, `boxd.machine.resize`, `boxd.machine.reboot`, `boxd.machine.remove`, `boxd.machine.cp`, `boxd.machine.exec`, `boxd.env.list` |
| `exec` | admin | none | `boxd.machine.get`, `boxd.machine.wake`, `boxd.machine.exec` |
| `drop` | delete | none | `boxd.machine.get`, `boxd.machine.list`, `boxd.machine.exec`, `boxd.machine.remove` |
| `plan_ensure` | read | none | none |
| `plan_submit` | read | none | none |
| `plan_harvest` | read | none | none |
| `plan_sleep` | read | none | none |
| `plan_resume` | read | none | none |
| `plan_reassign` | read | none | none |
| `plan_golden` | read | none | none |
| `plan_exec` | read | none | none |
| `plan_drop` | read | none | none |

### Sources

| Source | Kind | Reads or output | Method | Category | Private | Operations | Cost |
|---|---|---|---|---|---|---|---|
| `boxd.works` | events | `x-boxd/work` | `events_list` | work | true | `boxd.local.ledger.read` | free |
| `boxd.works.list` | snapshot | `list` | `status` | work | true | `boxd.local.ledger.read`, `boxd.machine.list` | free |
| `boxd.machines.list` | snapshot | `x-boxd/machines` | `status` | work | true | `boxd.local.ledger.read`, `boxd.machine.list`, `boxd.manage.machine-limit` | free |

### Actions

| Action | Effects | Preview | Commit |
|---|---|---|---|
| `boxd.ensure` | spend | `plan_ensure` | `ensure` |
| `boxd.submit` | spend | `plan_submit` | `submit` |
| `boxd.harvest` | spend | `plan_harvest` | `harvest` |
| `boxd.sleep` | local | `plan_sleep` | `sleep` |
| `boxd.resume` | spend | `plan_resume` | `resume` |
| `boxd.reassign` | spend | `plan_reassign` | `reassign` |
| `boxd.golden` | spend, irreversible | `plan_golden` | `golden` |
| `boxd.exec` | spend | `plan_exec` | `exec` |
| `boxd.drop` | irreversible | `plan_drop` | `drop` |

### Bus events

`rpc.boxd.changed`
<!-- /generated:capabilities -->

## Errors

The contract's codes, generated from the contract.

<!-- generated:errors -->
| Code | Meaning |
|---|---|
| `NEEDS_SIGN_IN` | the account is not signed in |
| `SCOPE_MISSING` | the call needs a scope the person has not confirmed |
| `ACCOUNT_REQUIRED` | the plugin serves several accounts and the call names none |
| `ACCOUNT_UNKNOWN` | the call names an alias the plugin does not serve |
| `ACCOUNT_MISMATCH` | the item belongs to another account |
| `CURSOR_INVALID` | the cursor is malformed, or belongs to another source, account or scope |
| `CURSOR_EXPIRED` | the provider no longer keeps the history the cursor names |
| `RATE_LIMITED` | the provider asked the plugin to slow down |
| `BUDGET_EXCEEDED` | the read would cost more than the person allows |
| `SOURCE_DISABLED` | the person turned this source or action off |
| `TOO_LARGE` | the answer is larger than the source's maxBytes |
| `INPUT_INVALID` | the input does not match the method's schema |
| `SOURCE_UNKNOWN` | the plugin declares no such source |
| `NOT_FOUND` | the requested item does not exist |
| `SCHEMA_VIOLATION` | an answer does not keep the contract's shape |
| `PERMISSION_DENIED` | the person's grant does not cover the call, or the person declined the change |
| `PLAN_INVALID` | the plan is missing, or belongs to another method |
| `PLAN_USED` | the plan is already in flight or failed after starting |
| `GRANT_INVALID` | the action grant did not verify, or was already spent |
| `HOST_UNTESTED` | OpenCode is outside the plugin's tested range |
| `OPTIONS_INVALID` | the plugin's options do not match their schema |
| `UNAVAILABLE` | the provider could not be reached |
<!-- /generated:errors -->

## Development

Node 24 and Bun, and Python 3 for the docs site.

```sh
npm ci --ignore-scripts
npm run check
```

`npm run check` runs what CI runs: lint, brand, typecheck, the bundle, the unit, conformance, host and pack tests, actionlint
and `plugin-kit check`. The docs site builds with `python3 -m venv .venv && .venv/bin/pip install -r docs/requirements.txt`
and `.venv/bin/mkdocs build --strict`. [CONTRIBUTING.md](CONTRIBUTING.md) has the layout and the rules.

## Release

An annotated tag `v<version>` on a green commit of `master` starts `.github/workflows/release.yml`, which checks that the
tag is on `master` and names the version in `package.json`, then publishes the non-draft GitHub release from the
committed `dist/`, with the packed tarball, the conformance report and `SHA256SUMS`. It does not run the gate or rebuild
`dist/`; `ci` on `master` already proved the committed bundle. A host installs it as
`github:we-the-rebel-alliance/boxd-plugin#v0.1.9`. The steps are in [Release](docs/development/release.md).

## Licence

MIT. See [LICENSE](LICENSE).

