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
`boxdSyntheticFixture`. The fixture is built through the public `syntheticProviderFixture` surface, captures an
immutable pre-injection reference, calls an injected factory once with only a frozen clone and checks that the returned
fixture matches the reference plugin, state, inputs, expected effects and empty accounts; a trusted fixture for another
plugin or an empty Boxd fixture is refused without forging the injected kit's trust check. The public result must carry
only exact own data descriptors, recursively frozen contents and the expected `kind`, accounts, plugin, state, inputs,
effects and, when the newer kit returns them, `options` and `mcpStatus` values; hidden, symbol, accessor, mutable,
nested-undefined, `uncertain` or extra fields are refused without invoking a getter. This module validates only the
public fixture object and never reads or copies the kit's private trust marker. A disposable instrumented copy of the
exact installed kit distribution (with a test-only observation export in its temporary copy) proves the actual retained
`answerAsk` adapter identity and empty MCP tool declaration, exercises the callback, and shows that hidden callback or
tool substitution, public `uncertain` insertion and another module graph's ownership fail at that combined caller
boundary while the pre-injection spec stays intact. Boxd holds no account, so the fixture declares no account aliases;
it models two sibling synthetic work profiles (`fixture-alpha` and `fixture-beta`) instead, and there are no dynamic
account handlers whose host state a fixture could fake. Every declared action commit
(`ensure`, `submit`, `harvest`, `sleep`, `resume`, `reassign`, `golden`, `exec`, `drop`) has exact positive input and an
independent `expectedEffects` entry with operation, `default` account, target and complete before/after state.

The exported `callBoxdFixture` adapter accepts only simulated `boxd` CLI argv and guest `prompt` stdin. It records every
supplied command attempt with its exact bin, argv, stdin, complete raw call and complete raw command entry (including
extra/malformed fields) before validation, then validates the envelope, argv forms, destination, machine, session,
timeout and payload before dispatch, applies commands atomically to a draft state, derives the effect from the state
diff and the commands that ran, and records raw attempts before committing state or recording one effect only when the
request changed that target. A later failure preserves earlier attempt outcomes and raw payloads and marks later commands
as not attempted; rejected calls leave no state, effect or fabricated success. The simulated guest prompt follows
`guest/guest.py`: it requires the exact packaged helper sha256 digest and an explicit `steer`, `queue` or `interrupt`
delivery, answers `started` when the session was idle, and is separate from ordinary `machine exec`: a guest-helper
command without stdin or an ordinary exec with stdin fails without an effect, and empty commands fail.

The focused tests are:

- `bun test test/conformance/synthetic-fixture.test.ts`: separated module load and immutable reference validation,
  factory trust, injection controls, nested-accessor non-invocation and the instrumented-copy adapter/tool boundary,
  all nine effects and complete state transitions, sibling isolation, exact responses, rejected transports, aliases,
  fields, flags, malformed timeouts, null payloads, wrong well-formed helper digests, missing/empty stdin and
  destinations, exact attempt outcomes including failures and raw payloads, missing and double effect controls, and
  exact durable cursor pages against a complete seeded walk reopened before every page, with the original time filter,
  decoded bound cursor state, wrong-answer controls, terminal continuation after another reopen and foreign or
  wrong-account cursor refusals.
- `bun test test/host/synthetic-fixture.test.ts`: the byte-checked packed entry (`dist/index.js` from a real packed
  tarball) on the embedded OpenCode 2.6.7 host, run in a fresh child test process with its own HOME, TMPDIR and ledger
  inside the supplied disposable scratch base. Every host isolation root is created inside the caller's disposable
  TMPDIR (or the system temp directory when none is supplied), never beside it, and the base is preserved across host
  test files so an earlier suite's removed temp root cannot collide with a later file; the parent packs inside that
  same supplied base and never reuses or collides with the child's harness root. The fake CLI logs each guest helper's complete raw stdin
  payload and exit code, so failed and successful attempts are inspectable. The child scenario uses the genuine SDK RPC
  door for all nine declared actions on both work profiles, checks no provider attempt, state or ledger change exists
  before every fresh permission reply, proves exact decline refusals and no-effect account/cursor/source refusals with
  immediate state, ledger-tree and attempt proof, repeated rejected plans, one approval and plan replay with zero
  second provider attempts, asserts the exact complete ordered attempts including failed attempts and raw guest stdin,
  full replies, receipts and usage, complete fake provider and guest state, sibling/work records, exact written event
  log lines, complete index entries and complete reservation records alongside exact ledger file trees, and proves
  exact cursor pages across separate host reopens for both nonempty pages and the terminal continuation with the page's
  decoded bound cursor state and exact supported owner. The child freezes its test clock and settles the watcher before
  actions so elapsed-time accounting cannot race the raw ledger tree equality; no ledger or provider comparison is
  weakened to mask a replay effect.

The tests never run the real boxd CLI, a machine, a session, a provider, a credential or a release deployment. Pinned
plugin-contract 0.8.3's generic `runConformance`, `t1` and worker have no CLI or guest transport bridge, so they are
not invoked; its worker would otherwise spawn the real `boxd` binary. Full generic conformance for this plugin still
needs shared host support for a simulated CLI and guest. The works cursor binds plugin, source and account rather than
the machine's OS owner: continuation and terminal pages report the current local owner, and a continuation under the
same account from another local OS identity is accepted and reports that identity; a wrong-owner refusal is not
implemented by the current runtime, and the one local account offers no alias to cross. The fixture adapter covers the
primary provider transactions of the nine declared actions, not every guest helper action or every CLI verb.

## The docs site

```sh
python3 -m venv .venv
.venv/bin/pip install -r docs/requirements.txt
.venv/bin/mkdocs build --strict
.venv/bin/mkdocs serve
```

`mkdocs build --strict` fails on a page that is not in the nav, a broken relative link or a missing file. CI runs it in
the `docs` job, which the `ci` check needs.
