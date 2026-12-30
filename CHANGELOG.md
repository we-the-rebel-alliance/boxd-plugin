# Changelog

## [0.1.9] - 2026-12-30

- **Docs:** unifies the README to the canonical ten sections with generated capabilities and errors before Development;
  removes stale `effect: "ask"` prose from the `boxd-sessions` skill, install, capabilities and configuration pages so
  every page states the v0.8.3 access rules (allow-by-default under `options.access: "all"`, `ask-changes` prompts
  mutating calls, `read-only` denies them, explicit user OpenCode rules and `effect: "deny"` always apply); and lists
  all three sources and all nine actions in the skill.
- **Release:** bumps the version to plain `0.1.9` with tag `v0.1.9`, refreshes the conformance fixture and bundle, and renames one bundled contract local variable in `scripts/build.mjs` so the release scanner reads the minified `dist/index.js` cleanly.

## [0.1.8] - 2026-12-30

- **Contract:** moves to plain `plugin-contract` v0.8.3, commit `cccf84a31421717b335bde9f7d06bf86e5a863ec`, and adopts
  allow-by-default permissions: under `options.access: "all"` every non-denied method runs without asking,
  `ask-changes` prompts for mutating methods, `read-only` denies them, and `effect: "deny"` and user OpenCode rules
  always apply.
- **Release:** plain `0.1.8` version with tag `v0.1.8`, refreshed NOTICE for `plugin-contract` 0.8.3 and the released
  docs and fixtures.
- **Sources audit:** adds the `boxd.machines.list` snapshot source (`status` with `{ list: "machines" }`, output
  `x-boxd/machines`) backed by the existing machine classes, orphans and limit figures, with handler, ledger, fixture
  and schema tests. Keeps `boxd.works`, `boxd.works.list` and all nine declared actions; the remaining reads `job` and
  `read` are live per-work reads rather than collection snapshots, and every write-capable method is already an action.

## 0.0.0-beta.3 (2026-12-28)

- **Contract:** moves to `plugin-contract` v0.0.0-beta.6, commit `c8fbd1b6d9af4bdb8459ef82f6979051c16aed23`.
- **Tests:** updates `test/host/boxd.test.ts` to match `plugin-contract` `beta.6` redundant-`allow` elision behind a base `*` allow rule.

## 0.0.0-beta.2 (2026-12-27)

- **Contract:** moves to `plugin-contract` v0.0.0-beta.3, commit `adf52f959f68bab604d8a28c457f7d60a1517986`.
- **EUR to USD conversion:** adds the optional `usdPerEur` option (a number from 0.1 to 10, with no default and no fetched rate). When set, EUR prices convert exactly with BigInt arithmetic and always round up to whole USD microdollars; previews show the euro price, the rate and the dollar figure, and bounded previews emit `usd_micros` for signed grants. Without it, EUR previews stay unknown and name `usdPerEur` in the cost note.
- **Release workflow:** pins `reusable-plugin-release.yml` to commit `676c58ee37ae4d3661ffca68150f37bfe84adabc`.
- **Tests:** adds host coverage for `plan_submit` and `submit` declined (no effect) and approved (runs once).

## 0.0.0-beta.1 (2026-12-27)

- **Contract:** moves to `plugin-contract` v0.0.0-beta.2, commit `e6eb2d0715665d27fbe5f921171c5de224d2c3bd`.
- **Storage of previews:** the content of a preview is deleted from the local file when its commit ends, or at the next
  preview or start after its 15 minutes if nobody commits it. The answer of a successful commit stays for at least seven
  days, so a repeated commit gets the same answer and nothing runs twice.

## 0.0.0-beta (2026-12-27)

- **Contract:** moves to `plugin-contract` v0.0.0-beta.1, commit `db6f0b6c3d407022e0ec8527df9063589a33fc10`.
- Bump the host baseline from OpenCode `2.6.6` to OpenCode `2.6.7`: the manifest host, the `@opencode/client`, `@opencode/plugin` and `@opencode/sdk` pins, the generated fixture, docs and bundle move together, and `tested` stays empty.
- Move the `@we-the-rebel-alliance/plugin-contract` pin from tag `v0.10.0` (commit `2b82d278d07186852382fba26b51f974f3529466`) to the prerelease tag `v0.0.0-beta` (commit `78e3b630da527a181959529001963477ddd046ba`), and record it as version `0.0.0-beta` in `NOTICE`, `README.md` and `docs/reference/contract.md`.
- Meter the seven spend actions (`ensure`, `submit`, `harvest`, `resume`, `reassign`, `golden` and `exec`): every spend
  preview returns resolved targets, numeric hourly estimates and maximums with exact whole USD microdollars when
  derivable (or `{ kind: "unknown", unit, estimate?, limit?, note? }` for hourly or non-USD billing), rate provenance
  with public retrieval date unknown and gap disclosed, any configured ceiling and any unknown or refusal. Every paid
  call asks first; an optional `spendCeiling` or refusing `budget` cap is enforced in the preview (naming the
  option) and immediately before dispatch, while a missing ceiling never refuses. All seven spend commits carry
  `effect: "ask"`, answer `cost` and `output.usage` with truthful uncharged or uncertain settled usage, write a retained
  local reservation with no-retry reconciliation guidance after dispatch, including when a post-dispatch step fails, and
  bind golden builder, resize and reboot operations to the real caller call id. Preview summaries put the key facts
  first (`DESTROY oc-…`, `ensure` size/region/price/egress/secret and env names, `submit` sensitive files first, long
  `exec` start/length/end, `golden` prune); `drop` commits the exact works resolved in its preview. Leading dashes are
  rejected in `egress`, `ref`, `base`, `memory.origin` and label values. Registry creation happens only as part of a
  confirmed `ensure` naming it or with `automation: "on"` (never at `read-only` or with `automation: "off"`). Tool
  descriptions stay within 300 characters single-line, the namespace description within 400, and the manifest, docs,
  skill, conformance fixture and bundle are updated together.

**Known limits**

- A host that signs for a person cannot create a machine yet, because its limit is in dollars and boxd's prices are in euros.

## 0.1.7 (2026-12-20)

- Export `presentation.v1.json` and the SVG and PNG icons for neutral and branded hosts.
- Pin `plugin-contract` `v0.10.0`, commit `2b82d278d07186852382fba26b51f974f3529466`.
- Check the connection metadata and exported artwork in the packed plugin.

## 0.1.6 (2026-12-19)

- **OpenCode 2.6.4 and contract pin (`v0.9.0`):** upgrades `@opencode/plugin` and `@opencode/sdk` to `2.6.4`, sets `host.opencode` to `>=2.5.1 <2.7.0` (`tested: ["2.6.4", "2.5.1"]`), and pins `@we-the-rebel-alliance/plugin-contract` (`plugin-contract` v0.9.0) at commit `d4a0d0db5b48e06d883555ab9fb39ba94e6c692a` over `git+https://`.

## 0.1.5 (2026-12-14)

Moves the plugin to OpenCode 2.5.1 and plugin-contract v0.6.0, adopts the organisation's repository standards check, and
sweeps polish and dead code. No rule is loosened and no manifest method changes.

- **OpenCode 2.5.1.** `@opencode/client`, `@opencode/plugin` and `@opencode/sdk` move from `2.4.5` to `2.5.1`, the stock
  host every check runs on is 2.5.1, the golden images it builds are `oc-golden-2.5.1-<size>`, and `TESTED_HOSTS` is
  `["2.5.1"]`. The host range becomes `>=2.4.5 <2.6.0`, so the previous release still starts and status calls it
  untested. The `contract` job installs `@opencode/cli@2.5.1` and publishes its binary to `OPENCODE_BIN_2_5_1`, which
  is the variable the two stock host tests read.
- **`plugin-contract` 0.6.0.** The pin moves from the tag `v0.5.0` to the tag `v0.6.0`, which names the commit
  `b3af392c48abf670a85706b13230af0db119d63e`. Its runtime the bundle carries is unchanged in shape, and `NOTICE` names
  the new version.
- **The organisation's reusable workflows are called at `master`.** `ci.yml` calls `reusable-plugin-ci.yml` at `master`
  with `opencode-version: "2.5.1"`, so the install smoke test proves the release this plugin targets. It also adds the
  `repo-check` job, which calls `reusable-repository-check.yml` at `master` with `kind: plugin`, and the required `ci`
  check now needs it too. `release.yml` keeps a pinned commit, now
  `df619fa03ec7fcd69cf0c415170edc204c6418b9`.
- **Decision 0058's house style.** `LICENSE` names `we-the-rebel-alliance` as the copyright holder, and `AGENTS.md`
  stays inside its line budget with no stale release literal. The docs name the new release everywhere a consumer reads
  it: the install pins are `#v0.1.5`, and the recorded status answer is `0.1.5` on host 2.5.1.

Polish and dead-code sweep, carried with this release:

- **The next step names the command the plugin registers.** Three error table entries sent a person to `/boxd-status`, a
  command this plugin does not register: `STATUS_UNAVAILABLE`, `REGION_NOT_ALLOWED` and `RULES_NOT_ADDED` now say
  `/boxd`, which `registerStatusCommand` adds. The status report's own comments name `/boxd` too.
- **The docs name the release the package runs on.** The guest helper's comment and its `upgrade` refusal name
  `@opencode/plugin` 2.4.5, and the switchover runbook says plainly that its proved list was taken on the release this
  build replaced. A page or an error next step that names another OpenCode release now fails a test.
- **A dead-code sweep.** Unused exports are gone: `sign` and `shown`, `ratesLabel` and `ratesNote`, `errorState`,
  `readNote`, `CompleteMarker`, `EMPTY`, `REGION` and the `Selector` alias, with the `Phase` and `SavedState`
  re-export that nothing imported, the `RUNNING_PHASES` re-export, `previewAnswer` and `OUTPUT_SCHEMA` in the action
  fixture, `FakeBoxdLog` and the ledger test's `TreeEntry`, `readTree`, `contentOf` and `publishedContent`, the
  `Phase` and `CALL_TAG_ENV` re-exports in the test helpers, and the guest helper's unused `SERVER_PID` and `SAFE_PATH`.
  `dist/index.js` is rebuilt, so the bundle is smaller and names no removed symbol.
- **The conformance fixture's recorder runs.** `test/conformance/fixture.test.ts` fails when the fixture drifts from the
  plugin's own handlers, and `BOXD_RECORD=1 bun test test/conformance/fixture.test.ts` writes the whole file
  again: the recorder writes every section from the handlers and the manifest rather than copying the file it
  replaces, so a drifted page, status answer, bus event list, action, grant or replay input is repaired. It writes
  before any comparison, so the documented path exits 0 on a fixture that had drifted.
- **The docs job's TLS is proved.** `repository-style.test.ts` now fails if `docs.yml` or `ci.yml` drops
  `NODE_EXTRA_CA_CERTS`, or if the Pages workflow stops calling `actions/configure-pages`.

## 0.1.4 (2026-12-08)

Moves the plugin to OpenCode 2.4.5 and plugin-contract v0.4.3, and makes CI fetch and trust the tools it needs. No rule is
loosened, and the one change an agent sees is the wording of the preview tools' descriptions.

- **`plugin-contract` 0.4.3.** The pin moves from the raw commit `ae5b758c92cc6652d8738ce130b766026cfbbabd` to the tag `v0.4.3`, which names the commit `a1c2ddc6f4337d061285081cb70a884ce8891f90`. A tag, not a bare commit, so a reader sees the release in `package.json` and the lockfile records the commit it names. The README's generated error table takes the contract's wording for a declined change.
- **OpenCode 2.4.5.** `@opencode/client`, `@opencode/plugin` and `@opencode/sdk` move from `2.4.1` to `2.4.5`, the stock host every check runs on is 2.4.5 (the golden images it builds are `oc-golden-2.4.5-<size>`), and `TESTED_HOSTS` is `["2.4.5"]`. The host range stays `>=2.4.1 <2.5.0`, so 2.4.1 still starts and status calls it untested.
- **A preview names the tool that commits it.** Each `plan_<action>` description said `boxd_<action>`, a name no Code Mode caller has: `plan_resume` now says `Preview tools.boxd.resume` and `pass the planId it answers to tools.boxd.resume`, and the other eight previews name their commits the same way.
- **CI fetches Bun and trusts the runner's TLS.** `ci.yml` replaces `oven-sh/setup-bun` with the runner's own Bun when it is 1.4.5 or newer, and the pinned `bun-v1.4.5` installer through curl when the runner has none or an older one, and sets `NODE_EXTRA_CA_CERTS: /etc/ssl/certs/ca-certificates.crt` so Node and curl trust the public runner's intercepted TLS. `docs.yml` sets the same variable, so the Pages actions that publish the site from `master` trust it too. The stock OpenCode the pack test installs is `@opencode/cli@2.4.5`, published to `OPENCODE_BIN_2_4_5`.
- **Reusable workflows.** `reusable-plugin-ci.yml` and `reusable-plugin-release.yml` pin the `.github` commit `9845d9676dc7424f09171cec82ebefa97e77b88a`.
- **Both stock host tests run where the stock host is.** `test/unit/guest-tree.test.ts` starts a stock OpenCode server, as `prover.test.ts` does, and ran in `npm test` on whatever OpenCode the machine had. The reusable check job has the runner's own, which is not 2.4.5, so `npm test` and the `unit` stage now leave both files out, and the `prover` stage and `npm run prover` run both on the binary `OPENCODE_BIN_2_4_5` names.
- **Docs.** The install pins name `#v0.1.4`, and the status answer in `fixtures/conformance.json` is `0.1.4` on host `2.4.5`.

## 0.1.3 (2026-12-07)

The plugins wave on `plugin-contract` 0.4.1 (strict `+0.0.1` increment from `0.1.2`, because `v0.0.0` is an existing protected tag), plus the orphan status read and batched adoption.

- **`plugin-contract` 0.4.1.** Pinned to `v0.4.1` (`ae5b758c92cc6652d8738ce130b766026cfbbabd`), removing the remaining inlined brand identifier from `dist/index.js` and regenerating the contract-owned docs tables without em dashes.
- **Every write is a declared action.** Each write-capable tool is a `boxd.<verb>` action in `capabilities.actions`,
  previewed by a `plan_<commit>` read method (`plans: true`) that writes nothing and names the change, and committed by
  the write method, which takes only the `planId` the plan answered. The action's input schema carries a `title` on every
  property, at every depth, so a client validates a call and renders its fields before the plan runs. A commit answers
  `{ output, trust: "untrusted" }`. See [docs/capabilities.md](docs/capabilities.md).
- **Host-signed grants.** `register` carries an action-grant verifier: the plugin trusts the host's public keys the
  operator writes to the `actionKeys` option, and spends each `jti` once in a file created with `link(2)` under the ledger
  root, so an app with no agent can commit an action and a restart never forgets a spent grant. With no `actionKeys`
  option no key is trusted, and every grant is refused with `GRANT_INVALID` (the verifier's own code is `GRANT_KEY_UNKNOWN`); an agent session's permission ask needs
  none of it.
- **OpenMono and Inter, self-hosted.** The docs site sets code in OpenMono 1.001 and text in Inter 4.1, both kept in
  `docs/fonts/` with their licence and an `ATTRIBUTION.md` pinning each face by SHA-256. `mkdocs.yml` sets `font: false`,
  so no page asks a font host.
- **A brand guard.** `scripts/check-brand.mjs` reads every tracked file and every file not yet added, including `dist/`, fails on one
  occurrence of a product name, and carries `--self-test`; the `brand` job of CI runs it. The three product words
  the organisation's guard names are the ones it refuses.
- **The release calls the organisation's reusable workflow**, which writes `SHA256SUMS` with bare file names, so
  `sha256sum -c SHA256SUMS` passes in a download folder. Nothing is published to npm: `private: true` stays.
- `boxd_ensure` with only `{ workId, labels }` on an open work relabels it: it records the labels and sets `work.*` on
  a machine of its own, and never wakes a hibernated or standby machine, checks the budget, resizes, runs setup, mints
  secrets, renews the lease or waits. The answer carries the work's current phase and `relabelled: true`, so an operator
  can label the factory's existing works without waking every one.
- `boxd_golden` never builds in a region boxd says the organisation has not enabled. A warm rebuild, a single
  repository's warm image and a version image leave such a region out, and the answer's `skipped` names it once with
  `REGION_DISABLED` instead of reporting each repository there as a failure. A region named in `region` still answers
  `REGION_DISABLED`.
- `boxd_ensure({ select: "registry" })` restores each `untracked/` set at its own path, and the registry copy no longer
  nests a set inside another `untracked/`. The next sweep after an upgrade rewrites a copy that v0.1.0 to v0.1.2 made.
- A nightly warm rebuild keeps at most `WARM_BUILD_CONCURRENCY` builders running in each region, including after the
  call's bound: a build a call leaves running keeps its slot, a repository that has not started is in `building` and
  starts on a later call only when a slot is free, and a second call made while builds run starts no more than the free
  slots (boxd-plugin#210).
- `boxd_status` with `by` answers today's estimated machine cost for each label group in `todayCost`, in the cost
  block's currency to two decimals, beside today's running machine-hours; a work closed today still adds its cost, so
  the groups' figures add up to the ledger's own `hours.today` estimate.
- `boxd_status` with `include: ["cost"]` shows each work's ledger-counted machine-seconds on its `cost.works` row, as
  `hours: { seconds: { existed, running, asleep }, estimate: { amount, currency, ratesSource } }` beside the money
  figures, as `docs/capabilities.md` describes. The figures come from the ledger alone, so they show without an owner's
  sign-in (boxd-plugin#252).
- **The works of a build before the rebuild are taken over in place.** `boxd_ensure({ select: "orphans" })` adopts a
  machine the old build started with its running OpenCode server and its root session, so the same conversation
  continues, and fences the old build off with a stub that answers `WORK_MOVED`. The guest helper gains the `legacy`
  change action. See [docs/guides/upgrading.md](docs/guides/upgrading.md).
- `boxd_status` with `include: ["cost"]` and `day` now answers `cost.reconcile.charged`, what boxd actually charged the
  organisation for that day from its billing activity (`usage_charge` entries only), and `totals.chargedDifference`,
  `metered - charged`; both are `null` without an owner's or admin's sign-in.
- `boxd_harvest` and `boxd_drop` with `select: "adopted-idle"` leave out an adopted work whose machine matches a
  selector in the `keep` option, and `boxd_status` gives it no `adopted` attention line. `keep` names machines owned
  elsewhere, so only the rule leaves such a work alone; it stays a work in this ledger and is driven as before.
- `boxd_drop` closes a work whose machine is gone when boxd has not enabled a region: the gone check asks only the
  regions the organisation has enabled, treats a not-enabled answer as no machine there, and also treats a machine
  recorded in such a region as gone (boxd-plugin#196).
- `boxd_status` takes `view` (`attention`, `all` or `counts`) and `limit` (1 to 300). `view: "all"` answers every open
  work with its labels, region, phase, outcome, saved state, done report, lastActivityAt and machine, and
  `view: "attention"` the works that need a decision with each why and next call, folding more than three that share a
  reason and a code into one `groups` line with its count, work ids and next call; `attention` answers at most `limit`
  works and says how many more there are in `more`. Without `view` or `limit` the call answers the plugin status as
  before.
- A shared machine no work records is no longer treated as a single work: `oc-shared-<name>` names no work id, and an
  unrecorded shared machine, by its `shared=` label or its name, is an orphan no rule may act on. `boxd_status` gives it
  the next step "leave it: a shared machine holds a slot per work", and `boxd_ensure({ select: "orphans" })` leaves it
  and every slot on it untouched instead of reading its slotless home and writing one bogus record (boxd-plugin#240).
- The registry machine `oc-reg-<ledgerId>` is no longer placed in a region the organisation has not enabled: the sweep
  passes over the oldest work's region when its create was refused there or boxd says the region is not enabled, and
  otherwise places the registry in the first enabled region the option `regions` allows. A create boxd refuses as
  `REGION_DISABLED` is retried in the next enabled region in the same sweep, so one closed refused claim or one
  disabled region no longer wedges the copy on every sweep (boxd-plugin#248).
- A ledger shared by two OpenCode processes (as in `docs/guides/switchover.md`) copies to its registry one process at a
  time: `registry.sync` takes `registry.lock` and skips its tick when a live process holds it, reads `registry.json`
  again under that lock so it continues from the other process's copy, and writes it back before it lets the lock go.
  `boxd_ensure({ select: "registry" })` holds the same lock around its restore, so a sweep's copy never uploads a work
  list made of the works a restore has written so far (boxd-plugin#247).
- A hibernated registry machine is woken before a copy, and the copy waits until boxd lists it `running`: the watcher's
  sweep wakes `oc-reg-<ledgerId>` only when the ledger changed, so an idle registry stays hibernated, and
  `boxd_ensure({ select: "registry" })` wakes it and waits before it copies the ledger back (boxd-plugin#246).

- A `boxd_resume` that brings a slot work's guest to this laptop's OpenCode sends the work's slot, so the upgrade
  restarts that slot's own server instead of the machine's slotless one. An early `boxd_ensure` answer that comes
  before the work has a machine (a golden image still building, or a step the call has no time for) names a slot
  work's shared machine `oc-shared-<name>` instead of `oc-<workId>`, which no create makes for it.

- `boxd_ensure({ select: "orphans" })` takes `workIds` and `limit`: `workIds` adopts only the named orphans, and
  `limit` adopts at most that many eligible actionable orphans in machine name then region order, so a fleet of
  hundreds is cleared in bounded batches instead of one long call. A named work id with no adoptable orphan answers one
  `skipped` result with its reason, and no machine the call did not name comes back. A `dryRun` applies the same
  listing-level skips as the call, so a `next` of none means the orphan can be adopted. Without either field the call
  behaves as before.

- A work that changes phase or closes after local midnight before the watcher's next tick keeps the day it left, so its
  `cost:<YYYY-MM-DD>` event, its OTLP `cost.line` and its `cost.reconcile` estimate are no longer lost (boxd-plugin#251).
  A closed work now reports those days up to its close as well as its `cost:life`, as `docs/automations.md` says.

- `boxd_harvest` starts a sleeping slot work's own OpenCode server before it exports, as `boxd_drop` and `boxd_submit`
  already do, and its record stops saying asleep. A slot work slept alone leaves its shared machine running for the other
  slots, or a machine woken for it comes back with no slot server, so harvesting it answered `GUEST_SERVER_DOWN` and
  `boxd_drop` then refused `NOT_SAVED`; `select: "unsaved-finished"` includes asleep works, so the factory could not reap
  a sleeping lane on a shared machine (boxd-plugin#238).

- `boxd_status({ include: ["machines"] })` answers the organisation's machine classes and its limit figures to an
  agent, a Code Mode program or a script, not only to a person running `/boxd`: `machines.counts` has each class,
  `machines.orphans` lists the machines no work owns with their region, state, why, whether a rule may act on them and
  one next call, actionable first, and `machines.more` counts the rest. `limit`, `inUse`, `free`, `byState`, `works` and
  `perRegion` sit beside them. A `view` or `limit` beside the include carries the works too, with the `cost` and `hours`
  each work gains from `include: ["cost"]`, and `include: ["cost"]` carries the cost block. The orphan list takes the
  schema's default limit of 25, not the report's 10. A machine listing that fails is refused with the listing's own code
  and reason rather than answered as a fleet with no orphan, and `by` beside the include is refused.

## 0.1.2 (2026-12-01)

- Every call appends one `plugin.read`, `plugin.plan`, `plugin.commit` or `plugin.refused` event to the plugin's local
  JSON Lines log, in plugin-contract v0.1.1's CloudEvents envelope; the event holds no tool input, answer, credential or
  grant.
- The selectors no longer trust the watcher's cached idle once a newer prompt is in the record: `boxd_sleep` with
  `select: "finished"` or `"idle"` leaves a busy work running until the watcher reads the guest again.
- `boxd_ensure` never places a new work in a region boxd says the organisation has not enabled: the refusal rules the
  region out for the process, and the work is placed among the allowed regions that are left in the same call. A work
  whose create was refused there is placed in another region by its next `boxd_ensure`, or closed by `boxd_drop` with
  `confirmGone`, without asking boxd for a machine in that region (boxd-plugin#71).
- With an OTLP/HTTP collector set in `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`), each
  work's daily cost event is also sent as one `cost.line` log record: the work's `product` and `role` labels are its
  app and service, boxd's rates are its unit prices, and `ratesSource` is the price version. The line carries no payer,
  machine name or session id. With no endpoint, nothing is sent. A refused collector leaves the ledger's event in
  place, reports the failure in status, and the watcher sends the same line again on its next tick until the collector
  accepts it.

## 0.1.1 (2026-12-01)

- `boxd_status` takes `by`, one of `product`, `role`, `feature` or `task`, and an optional `where` (for example
  `{ role: "lane" }`), and answers `groups`: for each label value, its `awake`, `busy`, `asleep` and `open` works, its
  estimated cost per hour in `perHour` and today's running machine-hours in `hours`; works without the label are
  `unlabelled`.
- The `/boxd` report gains one line per product with its awake and asleep works and their estimated cost per hour.
- `boxd_harvest` and `boxd_drop` take `select: "adopted-idle"`: an adopted orphan whose sessions are idle or absent and
  that waits on no person is saved, then removed through drop's whole guard. Run harvest first. A busy or waiting
  adopted orphan is never selected; one that fails the guard stays with its refusal, and the fleet status lists it in
  attention.
- `boxd_status` with `include: ["cost"]` takes `day`, a local `YYYY-MM-DD` before today, and answers `cost.reconcile`:
  each product's estimate for that day from the ledger, boxd's metered cost for the machines its works held, and the
  difference, plus a line for the machines no work of this ledger held. Without an owner's or admin's sign-in the
  metered figures are `null` with boxd's reason, and `complete` is false until boxd marks the day complete. A day that
  is today or later, malformed, or sent without the cost include is refused.
- `boxd_ensure({ select: "registry" })` restores an empty ledger from its registry machine: it copies every record,
  export, patch and `untracked/` set down, checks each digest, takes the copy's ledger id, and then adopts the works
  made after the last copy. `dryRun` lists what it would restore and adopt, and a ledger with records is refused.
- A slot work acts on its own slot: `boxd_drop` removes only that work's slot, and removes `oc-shared-<name>` only when
  it was the last open work on the machine; `boxd_sleep` stops only that slot's server and hibernates the machine once
  every open work on it is asleep; a wake starts only the slot it names; `boxd_resume` rebuilds a slot work into its
  shared machine. `boxd_reassign` and a resize of a slot work are refused with `INPUT_INVALID`. This replaces v0.1.0's
  refusal of a slot work's `boxd_drop` and `boxd_sleep`, and its `SLOT_UNSUPPORTED` answer from `boxd_resume` when the
  shared machine was gone.
- The cost block counts a shared machine once: its per-hour estimate and boxd's machine cost are split across its open
  slot works, so the slots add up to the machine.
- A work prompted while the watcher swept no longer stays `ready` in `boxd_status` and the works list: the sweep dates
  what it took from the ledger to when it read the ledger, so the prompt is newer and the next read finds the work busy.
- A work-change notice waits while its coordinator session is running, and takes the newest change of each work when it
  is posted. A notice read after a long run then names the phase current then, not the one it had before the run.

## 0.1.0 (2026-11-28)

Warm images, slots on shared machines, the done signal, labelled work events, machine-hours and cost in the ledger, a
durable copy of the ledger on a registry machine, caps by label, and per-work secrets. Still on OpenCode 2.4.1 and
plugin-contract v0.

### Upgrading

Moving from 0.0.0 needs no option change: every 0.0.0 option keeps its name and meaning, and the ledger at
`~/.local/share/boxd-plugin/v1` is read as it is, with no migration. Change the plugin entry's tag to `v0.1.0`
and reload. These are the changes an operator must know before that:

- **A work refuses to act as its operator.** `boxd_ensure` and `boxd_submit` now answer `ACTS_AS_OPERATOR` when the
  work's machine holds a real GitHub, model or cloud credential instead of a `bxds_` placeholder bound to its host,
  including the real github.com git login that boxd's git integration gives a private machine. Give each work a
  sealed secret (`boxd env set <KEY> <value> --secret --domains <hosts>`) or a `workSecrets` entry, run
  `boxd manage integrations disconnect git`, and unset any real token on the machine. A running work is refused at its
  next `boxd_submit` until its machine passes.
- **A work's OpenCode server starts with only the variables it declares.** It gets the machine's basics and the names
  given to `boxd_ensure` as `env`, not the operator's other variables. A work that relied on another variable needs it
  named in `env`. A server that is already running keeps its environment until it restarts.
- **A registry machine appears.** The watcher's sweep creates `oc-reg-<ledger id>` in the first work's region on first
  need, labelled `owner=boxd`, `role=registry` and `ledger=<id>`, with daily disk backups, and copies the ledger there.
  It is never an orphan and does not count against `budget.machines`; do not remove it.
- **Machines get new labels.** Every work's machine carries `ledger=<id>`; the automation pass adds it once to an open
  work's machine that lacks it. A machine carrying another ledger's label is that ledger's work, and is never adopted
  without `adopt: true`.
- **New guest helper.** The helper on a work's machine is replaced by the next `boxd_ensure` or `boxd_submit` on that
  work, which answers the old copy's `HELPER_OUTDATED` by uploading this one. Until then reads use the copy already
  there.
- **Events carry a `change:` label.** An automation can key on `change:started`, `change:waiting`,
  `change:finished`, `change:failed` or `change:idle`; the `phase:`, `outcome:` and `needs:` labels stay. On the first
  sweep, every work already closed gets one cost event for its whole life, dated at its close, so an events page may
  show an older close date beside new ones.
- **A slot work is not rebuilt.** `boxd_resume` answers `SLOT_UNSUPPORTED` for a slot work whose shared machine is
  gone, as `boxd_drop` and `boxd_sleep` already did.

Moving from a build before the 0.0.0 rebuild, such as `github:joe-broadhead/opencode-boxd#v0.1.2`, is a new install
with its own ledger: see [docs/guides/upgrading.md](docs/guides/upgrading.md).

### Changes

- Every work's machine runs one work in its own slot, or several works share one machine: `boxd_ensure` with
  `machine: "<name>"` puts a work in a slot on `oc-shared-<name>`, up to `slotsPerMachine` (4 by default). Each slot has
  its own password, port, OpenCode server, logs and files, and every read, submit and harvest reaches the work's own
  slot.
- `boxd_golden` with `repo` builds a repository's warm image from the version's golden image, with the checkout, the
  toolchain and the dependencies the `warm` option's `setup` script installs.
- `boxd_ensure` takes `product`, `role`, `feature` and `task` labels, records them, and sets them as `work.*` labels on
  a machine of the work's own; an adopted orphan reads them back, a rebuild keeps them, and `boxd_job` and the works
  list return them.
- `workSecrets` mints a work's own secrets here with the command you name, copies each value straight to the work's
  machine and gives it to the work's OpenCode under its name, and revokes it at drop. Only the name is recorded.
- The ledger keeps a durable copy on its registry machine, through staged files, so a failed copy leaves the last good
  one whole. `/boxd` and the fleet status name the machine, the last complete copy, the works it holds, and warn when the
  copy failed or is more than one sweep behind.
- The guest's OpenCode gains a `boxd_done({ summary, prs })` tool. Its report rides into the ledger record,
  `boxd_job`, `boxd_status`, the works list and the idle event; a new submit clears it, and the skill teaches
  coordinators to read it rather than treat `outcome: completed` as the task's end.
- Each work event carries at most one `change:` label, the works source appends an event when a work starts or stops
  waiting for input, and the watcher nudges `changed` for every tick that appends or tails an event.
- The fleet status shows the organisation's machines against boxd's limit, by state and by region, beside the machine
  classes and orphans.
- `budget.machineHours` caps the running hours of this ledger's works per local day, counted from the ledger, so it
  needs no owner's sign-in.
- CI runs every job on the `boxd-public` runner.

- Each work's ledger record counts its machine's existed, running and asleep seconds, and prices every interval at
  boxd's rates as it is counted, in the rates' currency. `boxd_job` and `boxd_status` with `include: ["cost"]` show
  `hours.seconds` and `hours.estimate`, and the cost block sums them for this ledger, today and since the oldest open
  work; a slot work is charged its share of its shared machine, and a work joining or closing splits every open slot's
  interval there.
- The works source appends one cost event for each work for every local day that ended, and one for its whole life when
  it closes: the day's existed, running and asleep seconds, and its estimate, currency and rates. The record keeps the
  last day it reported, so a restart, a second OpenCode process or a missed sweep writes no day twice. On the first tick
  after this release, a work already closed gets its one life event then, dated at its close, so an events page may show
  an older close date beside a new one.
- The fleet status classifies every machine in the organisation: a work here, another ledger's work, kept by a `keep`
  selector, a golden builder, or an orphan with its reason and whether the plugin may act on it. `boxd_ensure` with
  `select: "orphans"` adopts every actionable orphan from its guest's `describe`, writing a record and this ledger's
  labels without setup, clone, upgrade or resize.
- A work with a `repo` starts from that repository's warm image when one exists for its size in an allowed region, and
  from the version's golden image with a clone otherwise. `ensure` answers `warm` and, for a work this version made,
  once it is ready, `readySeconds`, the seconds from its first ensure to its first ready.
- Every work's machine carries the label `ledger=<id>`, naming the ledger that registered it. `boxd_ensure` sets it on a
  create and on an adoption, and the automation pass adds it once to an open work's machine that lacks it.
- The guest helper's `phase` and `export` read the newest completed `boxd_done` call after the root's latest prompt
  as `done: { at, summary, prs }`, only while the whole tree is idle and the last run did not fail or abort.
- A work's OpenCode server starts with the machine's basics and the variable names the work declares in `ensure` as
  `env`, without the operator's other variables. A session can still read them from boxd's variables file, a login shell
  or sudo.
- The `budget` option takes `machines`, the most machines this ledger may hold, and `orgMachines`, the organisation's
  count at which this plugin stops creating. `boxd_ensure`, and `boxd_resume` when it rebuilds, check both before a
  create; `daily` is now optional, and a wake never counts as a new machine. `budget.labels` caps the machines,
  machine-hours and cost per day of the works that match one label, and `boxd_status` and `/boxd` show each cap with
  its use.

## 0.0.0 (2026-11-25)

The first release: an OpenCode plugin for boxd, on OpenCode 2.4.1 and plugin-contract v0.

- One `contract.register` call wires 14 methods through the agent tool, Code Mode and one RPC id `boxd`.
- The `capabilities` manifest declares the methods and their classes, two sources (`boxd.works` events and
  `boxd.works.list` snapshot), the `changed` bus event and the local machine identity (no plugin-held accounts).
- `events_list` is a tool too (`boxd_events_list`), declared once with its source.
- No plugin-held accounts: the boxd CLI's sign-in is external, no method takes an `account` input, `probe` reports the
  local machine identity, and `status` has an empty account list.
- Access rules come from the contract's `access` module at `all`, `ask-changes` and `read-only`; `exec` asks even at
  `all`.
- Every write emits `changed`.
- The ledger records every work; `/boxd` reports the cost, the fleet and one next step, and the `boxd-sessions` skill
  guides an agent through ensure, submit, harvest, sleep and drop. Its loader parses YAML frontmatter with `yaml@2.9.1`,
  so folded and literal descriptions register their text.
- The docs are generated from the manifest with `plugin-kit docs`.
- Tests: unit, the contract's conformance without plugin-held accounts, the host proof on 2.4.1 (tools, skill, command and
  parity), and pack.
