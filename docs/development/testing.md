# Testing

`npm ci --ignore-scripts` installs the development tooling only; the plugin has no runtime dependencies. `npm run check`
runs every stage CI runs, in order, and stops at the first failure. `node scripts/check.mjs <stage>` runs one stage.

| Stage | What it proves |
|---|---|
| `lint` | Biome's rules over the source, the tests and the scripts. |
| `brand` | `scripts/check-brand.mjs --self-test`, then the guard over every tracked file: a plugin names no product of ours. |
| `typecheck` | `tsc --noEmit` against `tsconfig.json`. |
| `bundle` | `dist/index.js` builds from `src/index.ts`. |
| `unit` | The handlers, the ledger, the fleet, the cost, the watch, the options and the CLI and guest ports, against fakes. |
| `prover` | The two stock host tests, `prover.test.ts` and `guest-tree.test.ts`, which need the OpenCode binary they are given. |
| `conformance` | The contract's conformance fixtures. |
| `record` | The committed conformance fixture is redacted, because the release tag is permanent. |
| `host` | The plugin on a real OpenCode 2.6.7 host, through the fake boxd CLI and the fake guest, and the real guest helper's `phase` and `export` against a stock 2.6.7 server whose model called `boxd_done`. |
| `pack` | The packed tarball installs and loads. |
| `actionlint` | The workflows. |
| `kit` | `plugin-kit check`: T0 and T1, the generated docs, the forbidden patterns and the bundled-kit check. |

The unit tests run with `bun test ./test/unit`, or one file with `bun test ./test/unit/<file>.test.ts`. `npm test` and the
`unit` stage leave out `prover.test.ts` and `guest-tree.test.ts`, which start the stock host; `npm run prover` runs those
two alone. The host, pack and prover tests need a stock OpenCode 2.6.7 binary; CI fetches it into `OPENCODE_BIN_2_6_7`,
and a test that finds another release there fails instead of running on it. The manifest leaves `tested` empty until a
stock binary passes, so only the embedded 2.6.7 host and the synthetic v2 tests run without that evidence.

The repository's own style is a test too: `test/unit/repository-style.test.ts` reads the README's sections and its
contract, the MkDocs nav, the docs job, the Pages workflow, every relative link and the standard's legacy words.
`test/unit/release-drift.test.ts` holds the release the package runs on: the manifest and `src/constants.ts` agree, no
page, error next step or guest comment names another OpenCode release, and no page or next step names a slash command
but `/boxd`.

The conformance fixture is committed, and `test/conformance/fixture.test.ts` fails when it drifts from the handlers.
After a change to a handler or to the manifest, write it again with
`BOXD_RECORD=1 bun test test/conformance/fixture.test.ts`, then `npx plugin-kit record` to redact it. The recording runs
before any comparison, so the command writes a drifted fixture and exits 0.

## The programmatic synthetic fixture

`test/conformance/synthetic-fixture.ts` exports `createFixture(factory = syntheticProviderFixture)` and the trusted
`boxdSyntheticFixture`. The fixture is built through the public `syntheticProviderFixture` surface, keeps the pinned
contract's factory identity for an injected newer kit, and offers optional `options` and `mcpStatus` controls for a
newer factory without adding any by default. Boxd holds no account, so the fixture declares no account aliases; it
models two sibling synthetic work profiles (`fixture-alpha` and `fixture-beta`) instead, and there are no dynamic
account handlers whose host state a fixture could fake. Every declared action commit
(`ensure`, `submit`, `harvest`, `sleep`, `resume`, `reassign`, `golden`, `exec`, `drop`) has exact positive input and an
independent `expectedEffects` entry with operation, `default` account, target and complete before/after state.

The exported `callBoxdFixture` adapter accepts only simulated `boxd` CLI argv and guest `prompt` stdin. It parses the
plugin's own argv forms, validates the whole envelope, destination, machine, session and payload before dispatch,
applies commands atomically to a draft state, derives the effect from the state diff and the commands that ran, and
records one effect only when the request changed that target. Rejected calls leave no state, effect or fabricated
success; attempts are observed separately from effects.

The focused tests are:

- `bun test test/conformance/synthetic-fixture.test.ts`: factory trust, all nine effects and complete state transitions,
  sibling isolation, exact responses, rejected transports, aliases, fields, flags, payloads and destinations, missing
  and double effect controls, and two nonempty durable cursor pages with a fresh ledger, continuation and foreign or
  wrong-account cursor refusals.
- `bun test test/host/synthetic-fixture.test.ts`: the byte-checked packed entry (`dist/index.js` from the packed
  tarball) on the embedded OpenCode 2.6.7 host through the real SDK tool and RPC doors over this repository's fake boxd
  CLI and fake guest. It proves an explicit decline with no effect, repeated rejected commits, one approval, plan replay
  with zero second attempts for two actions, account-free identity, and two reasonable cursor pages that resume after a
  host restart.

The tests never run the real boxd CLI, a machine, a session, a provider, a credential or a release deployment. Pinned
plugin-contract 0.8.3's generic `runConformance`, `t1` and worker have no CLI or guest transport bridge, so they are
not invoked; its worker would otherwise spawn the real `boxd` binary. Full generic conformance for this plugin still
needs shared host support for a simulated CLI and guest. The works cursor binds plugin, source and account rather than
the machine's OS owner, so a wrong-owner continuation refusal is not implemented by the current runtime and the one
local account offers no alias to cross. The fixture adapter covers the primary provider transactions of the nine
declared actions, not every guest helper action or every CLI verb.

## The docs site

```sh
python3 -m venv .venv
.venv/bin/pip install -r docs/requirements.txt
.venv/bin/mkdocs build --strict
.venv/bin/mkdocs serve
```

`mkdocs build --strict` fails on a page that is not in the nav, a broken relative link or a missing file. CI runs it in
the `docs` job, which the `ci` check needs.
