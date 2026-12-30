# Configuration

Every option is optional. Set them under the plugin entry in `opencode.json`.

<!-- generated:configuration -->
| Option | Type | Default | Description |
|---|---|---|---|
| `access` | `all` \| `ask-changes` \| `read-only` | `"all"` | How much the plugin's methods may do: "all" runs every non-denied method without asking, "ask-changes" prompts for mutating methods, and "read-only" denies mutating methods. User OpenCode rules and a method's effect "deny" always apply. |
| `allowUntestedHost` | boolean | `false` | Accepted and has no effect. The plugin starts on other OpenCode versions, and status reports them as untested. |
| `allowedRoots` | array | `[]` | Absolute folders here, besides the project, that work files may read or write. |
| `regions` | array | `["fra","nyc"]` | The regions a new work's machine or a golden image may be placed in. |
| `region` | `auto` \| `fra` \| `nyc` | `"auto"` | Where a new work goes within regions; auto picks the region with the most free machines among the ones the organisation has enabled. |
| `keepFree` | object | `{"fra":0,"nyc":0}` | Machines auto leaves free in each region for the organisation's CI pool. |
| `keep` | array | `[]` | Label selectors ("key=value", or a bare key) for machines owned elsewhere: a match is kept, never an orphan. |
| `size` | `1x4` \| `2x8` \| `4x16` \| `8x32` | `"2x8"` | A new work's machine size, vCPU x GiB. |
| `slotsPerMachine` | integer | `4` | The most open works one shared machine may hold. |
| `git` | object | none | The guest's git identity for every new work. Never a token. |
| `workSecrets` | array | `[]` | Secrets each new work mints here and gives its OpenCode, each { name, mint, revoke? }: name is a variable name, and mint and revoke are argv run here with the work id appended. A mint's standard output is copied to the work's machine without passing through the ledger, an event, a log line, a tool's output or any argv; revoke runs at drop. |
| `goldenPrefix` | string | `"oc-golden"` | Golden image names are <goldenPrefix>-<opencode version>-<size>. |
| `goldenBase` | string | `"stock"` | What a golden build starts from: stock, or a snapshot name in the region it lives in. |
| `goldenSetup` | string | none | An absolute path here to a script the golden builder runs before the scrub. |
| `actionKeys` | string | none | An absolute path to the host's action-grant public keys, written from the host's published half: { keys: { kid: PEM }, revoked?: [kid] }. With none, no key is trusted and every action grant is refused with GRANT_INVALID (GRANT_KEY_UNKNOWN); an agent session's permission ask needs none of it. |
| `usdPerEur` | number | none | US dollars per one euro, used to convert EUR machine prices up to whole USD microdollars for signed action grants. No default; no exchange rate is fetched. |
| `warm` | array | `[]` | Repositories whose checkouts, toolchains and dependencies a warm image carries, each { repo, ref?, setup? }, where setup is an absolute path here to the script that installs them; golden with repo builds one. |
| `buildGolden` | `auto` \| `never` | `"auto"` | Whether boxd_ensure builds a missing golden image itself, or refuses with a next step. |
| `notices` | `wake` \| `queue` \| `off` | `"wake"` | How a work's change reaches its session: yes, queue for when it is idle, or no notice. |
| `autoHibernateMinutes` | integer | `120` | The platform's idle bound before a machine hibernates, in minutes. |
| `automation` | `auto` \| `on` \| `off` | `"auto"` | Whether the plugin harvests and hibernates finished works itself: auto is on at access all, on is standing consent, off never. |
| `autoSleepMinutes` | integer | `10` | Idle minutes before automation harvests and hibernates a finished work; 0 turns that step off. |
| `orphanHours` | integer | `12` | A running, not-busy work no plugin call touched for this long is harvested and hibernated. |
| `leaseDays` | integer | `0` | A delete-after lease renewed on activity, in days; 0 is off. |
| `budget` | object | none | Machine cost per day, machine-hours and machine caps, warned about or refused at: daily in the organisation's billing currency, machine-hours this ledger's works may run per local day, machines this ledger may hold, the organisation's machine count, and caps by work label. |
| `spendCeiling` | object | none | A hard finite ceiling for paid machine work: at least one positive cap, "daily" in the organisation's billing currency or "machineHours" in this ledger's running hours per local day. A budget with action "refuse" and daily or machineHours also qualifies. Optional: a reached cap refuses a paid operation; user OpenCode rules and the access option decide whether a call asks. |
<!-- /generated:configuration -->

## Telemetry

The ledger writes each work's daily cost to `events.jsonl`. Each daily cost event is also spooled locally as one
18-field `cost.line@2` CloudEvent in the plugin's own telemetry spool (`$XDG_DATA_HOME/opencode/plugin-data/boxd/events.jsonl`),
so the host can ship machine cost beside model spend. The plugin never opens OTLP itself. The whole-life event a work
gets at close stays in the ledger: its days are already in the daily lines.

Each `cost.line@2` record carries the work's `product` label as `app` and its `role` label as `service` (defaulting to
`boxd` and `works`), `meter` as `machine.hours`, `quantity` as the hours the machine existed in that local day, `cost`
as the ledger's estimate in lowercase ISO currency (`eur` or `usd`), `price_version` as `ratesSource` (`usage` or
`public`), and `request_id` as a 12-hex digest of the work and day. It carries no payer, machine name or session id:
the host's shipper stamps the payer from its own credential.

If writing to the telemetry spool fails, the cost event stays in the ledger and the failure is shown in status under
`telemetry`; the watcher retries the same line on its next tick until the spool accepts it.

## Work secrets

`workSecrets` gives each new work its own secret, such as a capped model key. Each entry is `{ name, mint, revoke? }`:
`name` is the variable name the work's OpenCode receives, and `mint` is an argv run here with the work id appended. Its
standard output, without a trailing line break, is copied straight to the work's machine with `machine cp` from
standard input, mode 600, under the helper's folder. The value never reaches the ledger, an event, a log line, a tool's
output or any argv; only the name is recorded. A mint that fails refuses the work before any session starts. At drop,
each `revoke` runs with the work id, after the guard passes and before the machine is removed; a failed revoke keeps the
work open. A rebuilt machine revokes the old values and mints new ones.

```json
{
  "workSecrets": [
    {
      "name": "MODELS_API_KEY",
      "mint": ["bun", "scripts/lane-key.ts", "mint"],
      "revoke": ["bun", "scripts/lane-key.ts", "revoke"]
    }
  ]
}
```

## Machine classes

The status read classifies every machine in the organisation, not only the machines the plugin made. A machine is one
of:

- a work in this ledger;
- this ledger's registry machine (`role=registry`), which is never an orphan and is not counted against
  `budget.machines`;
- a work in another ledger, when its `ledger=` label names another ledger;
- kept, when it matches a selector in `keep`;
- a golden builder;
- an orphan.

`/boxd` lists each orphan with its region, status and why: no `ledger` label, this ledger's label with no record, or
the plugin's legacy labels only. Only a session machine is actionable. Any other orphan is left alone, with the next
step "label it, or add a selector to keep". A shared machine, `oc-shared-<name>` or one carrying `shared=`, is never
actionable: each of its works holds a slot, so it is never one work, and its next step says to leave it. Counts by
class sit beside the list, and the list is capped with `more`.

`keep` is how you declare the machines you own elsewhere, such as a lead's or a runner's. Each entry is a boxd label
selector: `key=value` matches that value, and a bare key matches the label's presence. For example,
`"keep": ["role=lead", "runner"]` keeps a machine whose `role` is `lead`, and any machine that carries a `runner`
label.

`boxd_plan_ensure` with `select: "orphans"`, then its commit, adopts every actionable orphan that `/boxd` lists. The
commit reads the guest's `describe`, writes a record from the machine's folder, repository and root session, and sets
this ledger's labels. It
runs no setup, clone, upgrade or resize. `workIds` names the orphans to adopt, and `limit` takes at most that many
eligible ones in machine name then region order, so a large organisation is cleared in bounded batches. A busy orphan,
or one waiting on a person, is adopted and left running; one whose `describe` fails is skipped with its error. A
dry run answers the same skip reasons the call would, with no next step only on an orphan it can adopt.

An adopted orphan is removed by rule: the `plan_harvest` and `harvest` pair with `select: "adopted-idle"` saves every
adopted orphan whose sessions are idle or absent and that waits on no person, then the `plan_drop` and `drop` pair with
the same select removes each that passes drop's whole guard. A busy or waiting adopted orphan is never selected. A work whose machine matches a `keep` selector
is left out, even after this ledger adopted it: `keep` names machines owned elsewhere, so `/boxd` gives it no `adopted`
attention line. One that fails the guard stays, with its refusal and the next step in the drop answer, and `/boxd` lists
it in attention.

## Examples

A small project that may place machines only in Frankfurt, at 2 vCPU and 8 GiB:

```json
{
  "plugins": [
    {
      "package": "github:we-the-rebel-alliance/boxd-plugin#v0.1.9",
      "options": {
        "access": "ask-changes",
        "regions": ["fra"],
        "region": "fra",
        "size": "2x8"
      }
    }
  ]
}
```

A project with a git identity and a machine budget that refuses rather than warns (the `daily`/`machineHours` caps also serve as the finite spend ceiling):

```json
{
  "options": {
    "git": { "name": "Ana", "email": "ana@example.com" },
    "budget": { "daily": 20, "machineHours": 40, "action": "refuse" },
    "spendCeiling": { "machineHours": 40 },
    "autoSleepMinutes": 5
  }
}
```

- `slotsPerMachine` caps how many open works one shared machine may hold, 4 by default. A work joins a shared machine
  with `boxd_plan_ensure({ machine: "<name>" })` and its commit: the first work that names it creates `oc-shared-<name>`
  at that work's region and size, later works join it, and a differing size or region is refused rather than resizing the machine. Each
  slot has its own folder, password, OpenCode server, logs and declared variables, and `submit`, `job`, `read`,
  `harvest` and the watcher act on that slot alone; a harvest of a sleeping slot work starts that slot's server first.
  A slot work's `drop` removes only its slot and releases the shared
  machine when it was the last open work on it; `sleep` stops only its slot's server and hibernates the machine when
  every open work on it is asleep; `resume` wakes it or rebuilds the machine and restores it into its slot; `reassign`
  and a resize are refused. The cost block counts the machine once and splits its per-hour estimate and boxd's machine
  cost across its open slot works.
- `regions` is the placement allowlist for a new machine and a new golden image; a work that already lives in another
  region still converges, resumes and drops there.
- `automation` is the plugin's own harvest-and-hibernate of finished works. `auto` means on at `access: "all"` and off
  otherwise; `on` is your standing consent at every level; `off` never runs it. Nothing automatic ever drops.
- `leaseDays` sets a delete-after timer that boxd enforces. It is off by default because boxd deletes unsaved work too.
- `budget` takes at least one cap and an action. `daily` is today's machine cost in the organisation's billing currency;
  `machineHours` is the running hours of this ledger's works today, summed from its own records, so it needs no owner's
  sign-in; `machines` is the most machines this ledger may hold at once, in any state but `destroyed`; and `orgMachines`
  is the organisation's machine count at which this plugin stops creating. The time caps reset at local midnight. With
  `action: "refuse"`, a call that would make a machine run (`boxd_ensure`, `boxd_resume`, `boxd_submit` to a sleeping
  work, or `boxd_exec` with `wake: true`) answers `BUDGET_EXCEEDED` at the daily or machine-hours cap, and a create in
  `boxd_ensure` or a resume rebuild also checks `machines` and `orgMachines`; with `"warn"` it runs and `boxd_status`
  carries `BUDGET_WARN`. Waking an existing machine never counts as a new one.
- `spendCeiling` is an optional finite bound for paid machine work: at least one positive `daily` cap in the
  organisation's billing currency or `machineHours` cap for this ledger's works today. A `budget` with
  `action: "refuse"` and a `daily` or `machineHours` cap also serves as the ceiling, including a matching
  `budget.labels` time or cost cap. Every create, wake, resize, reboot, rename and golden builder build is revalidated
  against the ceiling and its current price immediately before dispatch; without a ceiling
  the access level and the person's own OpenCode rules decide whether they run or ask. A daily ceiling that cannot be measured
  (for example, a member sign-in without an owner or admin usage read) refuses rather than guessing. An unpriced or
  inexact USD rate refuses with `SPEND_UNPRICED`.
- Each spend action's preview returns a structured `cost`: the real resolved operations and targets, numeric hourly
  estimate and maximum (with a 2 h bound for golden builders and unbounded running time disclosed for work machines),
  the rate card and provenance (`https://boxd.sh/pricing` with its retrieval date recorded as unknown and the gap that
  the live page was not re-fetched; or the `boxd manage usage` read and its date), whole USD microdollars for exact USD
  rates, the finite ceiling, what remains unknown and any refusal. A preview never spends. A commit's answer carries
  `cost` and `output.usage`: an uncharged branch is `uncharged` with no charge; a dispatched paid operation records a
  local reservation under the ledger root and stays `uncertain` until independently verified provider usage is known,
  with no retry and reconciliation next step (`boxd_status({ include: ["cost"], day: "<closed day>" })`). A failure
  after a paid operation was dispatched keeps the refusal and returns the same uncertain usage and no-retry guidance.
  The local ledger counters in `measured` are an estimate, not authoritative billing.
- Cost rate provenance: public EUR and USD figures are recorded from `https://boxd.sh/pricing`, whose retrieval date is
  unknown and whose live page the repository does not re-fetch; verify the current page before relying on a long-lived
  estimate. Organisation rates cite `boxd manage usage` with its read date. Positive USD rates convert exactly to whole
  safe integer microdollars, and estimates and maximums carry exact whole microdollars when derivable; a rate that does
  not convert is not used.
- `budget.labels` caps this ledger's works that carry one label, such as one product's lanes. Each entry is
  `{ match, machines?, machineHours?, daily? }`, where `match` is one `key=value` with a key of `product`, `role`,
  `feature` or `task`, and at least one cap. For example, `{ match: "product=alpha", machines: 6, machineHours: 40,
  daily: 20 }` holds this ledger's works labelled `product=alpha` to those caps beside its own. All three figures have
  the same scope: `machines` counts the machines its open records name, plus a listed machine only when it carries this
  ledger's `ledger` label; `machineHours` and `daily` count its records and watched works. Another ledger's machine is
  not counted, even when it carries the same work label. A new labelled work is refused before any create at a reached
  cap under `"refuse"`, and runs under `"warn"`; an unlabelled work is not held to it. A slot work joining a shared
  machine does not count as a new machine. `boxd_status` carries each label cap with its machines, today's
  machine-hours and estimated cost per day. The `daily` figure is the matching works' current cost per hour times 24, at
  the same rates as the fleet's estimate.
