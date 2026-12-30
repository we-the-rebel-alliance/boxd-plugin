# Capabilities

Every method, source, action and bus event the manifest declares.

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

## Notes

- **Reads.** `status` answers the contract's plugin status (host range, no plugin-held accounts, agents missing the
  access rules, one next step). `events_list` reads the local ledger's changes, oldest first, including a wait for input
  that starts or clears, with a cursor bound to the plugin, the source and the local identity; it makes no boxd call and
  never wakes a machine. `job` reads one work or many live.
  `read` reads one file or the guest's server log without a harvest. `probe` says whose ledger this is.
- **Work events.** Each event carries at most one `change:` label, so an automation keys on one word: `change:started`
  when a work goes `busy`, `change:waiting` when it waits on a person, `change:finished` when its run completes or the
  guest declares it done, `change:failed` when its run fails or stops, or it is `unreachable` or `gone`, and
  `change:idle` when it is `idle` with no outcome or `ready`. An event that fits none, such as `creating`, `starting`,
  `asleep` or `closed`, carries no `change:` label. The existing `phase:`, `outcome:`, `needs:` and `done` labels stay.
- **Notices.** A work's change reaches its coordinator session once, at most one notice per 60 s. A notice waits while
  that session is running, so it names the phases current when the session reads it, not those from before the run.
- **Works and attention.** `status` with `{ view: "all", limit: 300 }` answers every open work with its `workId`,
  `region`, `phase`, `outcome`, `saved`, `lastActivityAt`, `machine` for a slot work, `labels` where the work carries
  them, and `done` where the guest declared it; `view: "attention"` answers the works that need a decision, each with
  its `why` and one `next` call, and folds more than three that share a reason and a code into one `groups` line with
  its `count`, `workIds` and one `next` call, so many works that need the same harvest never look like none;
  `view: "counts"` answers the figures alone. `limit` bounds `attention` or `works` at 1 to 300, and `more` counts
  the works beyond it. A call that names neither `view` nor `limit` answers the plugin status, and `list: "works"`
  the snapshot below.
- **The works list.** `status` with `{ list: "works" }` answers the `boxd.works.list` snapshot: at most 50 works, newest
  activity first, as the contract's `list` output.
- **The machines list.** `status` with `{ list: "machines" }` answers the `boxd.machines.list` snapshot: the organisation's
  machine classes, orphans and limit figures as `data`, under the inline `x-boxd/machines` schema. It reads the ledger,
  the all-region machine listing and the machine limit, and refuses with the listing's reason when boxd cannot answer.
- **By label.** `status` with `{ by: "product" }` groups the open works by one of `product`, `role`, `feature` or `task`,
  and answers `groups`: for each value, `awake`, `busy`, `asleep` and `open`, the estimated `perHour`, today's running
  machine-hours in `hours`, and today's estimated machine cost in `todayCost`, in the cost block's currency to two
  decimals; works without the label are `unlabelled`. `where` narrows every count to works that carry those labels, for
  example `{ by: "product", where: { role: "lane" } }`. The counts and per-hour figures come from the watcher's
  snapshot, with no CLI call and no guest read; the groups use the fleet's own per-hour figures, so they add up to the
  fleet's estimate, including its split of a shared machine across its slot works. `todayCost` is the ledger's own
  estimate and includes a work closed today, because a machine removed this morning still cost money today. `/boxd`
  shows one line per product: awake, asleep and cost per hour.
- **Shared machines.** `ensure` with `machine: "<name>"` puts a work in a slot on `oc-shared-<name>` instead of a
  machine of its own: the first work that names it creates it at that work's region and size, later works join it, and
  the option `slotsPerMachine` caps its open works. Each slot has its own folder, password, OpenCode server, logs and
  declared variables. `submit`, `job`, `read`, `harvest` and the watcher act on that slot alone, so each work keeps its
  own phase and notices; a harvest saves only that work's sessions, git and files, and starts that slot's server first
  when the work slept. `drop` removes only that work's slot
  and releases the shared machine when it was the last open work on it; `sleep` stops only that slot's server and
  hibernates the machine when every open work on it is asleep. `resume` wakes a slot, or rebuilds the shared machine and
  restores the work into its slot; `reassign` of a slot work, and any resize, is refused. The cost block counts the
  shared machine once: its per-hour estimate and boxd's machine cost are split across its open slot works, and the slots
  add up to the machine.
- **Machine-seconds and their cost.** Each work's record carries the time its machine existed, ran and was asleep, in
  seconds, counted by the ledger at every phase change from the record's last change: every phase but `gone` and
  `closed` adds to `existedSeconds`, the running phases add to `runningSeconds`, and `asleep` adds to `asleepSeconds`.
  The same interval is priced at `perHour(previous phase, size, last reading, rates)` with the rates current at that
  change: the organisation's when a usage read has them, else boxd's public ones, with `currency` and `ratesSource`
  recorded. A change of currency starts `cost` again in the new currency rather than adding two currencies, and an
  interval across local midnight puts only its part after midnight into `todayCost`. A slot work on a shared machine is
  charged its share, the machine's figure divided by the open works on it, so the slots on one machine add up to the
  machine once. When a work joins or closes, the ledger splits every open slot's interval there, so the time already
  lived keeps its earlier share and the time after takes the new one. `boxd_status` with `include: ["cost"]` shows
  `hours: { seconds: { existed, running, asleep }, estimate: { amount, currency, ratesSource } }` on each work row beside
  the money figures, and `boxd_job` shows the same on every answer. The cost block sums them for this ledger, for today
  from local midnight, and since the oldest open work was created. The seconds and their estimate are computed from the
  ledger alone, so they show without an owner's sign-in; boxd's own `today.machines` figure still needs one.
- **Cost events.** The works source appends one cost event for each work for every local day that ended, and one for its
  whole life when it closes. A day event says `cost:<YYYY-MM-DD>`, `running-seconds:<n>`, `asleep-seconds:<n>`,
  `amount:<amount>`, `currency:<code>` and `rates:<usage or public>`; a life event says `cost:life` with the same labels.
  A cost event keeps `from` equal to `to`, so it never looks like a phase change. A phase change or a close that crosses
  local midnight keeps each day it left on the record, with that day's exact seconds and money, so a work that sleeps,
  takes a prompt or is dropped after midnight still reports the day before its next tick. A closed work reports those
  days up to its close, and then its life event. The record keeps the last day it reported, so a restart, a second
  OpenCode process on one ledger or a missed sweep writes no day twice. The record's `product`, `role`, `feature` and
  `task` labels travel on the event when it holds them, so an automation can sum a product's day from the events alone.
  Read them with `events_list` and its cursor; no boxd call and no machine is woken.
- **A day's reconciliation.** `boxd_status` with `include: ["cost"]` takes `day`, a local `YYYY-MM-DD` before today, and
  answers `cost.reconcile`: for each `product` label, with works without one under `unlabelled`, the ledger's estimate
  for that day, boxd's metered cost for the machines those works held that day, and `difference: estimate - metered`; a
  line with `product: null` holds the rest of boxd's day total that no work of this ledger held, so the lines' metered
  figures sum to `totals.metered`. The estimate is the watcher's cost event for the day, else the counters' own part of
  it, including a day kept from before a midnight crossing, with closed works included. The metered figure is one
  `boxd manage usage --since <the day's local midnight> --until <the next>` read, matched to works by machine id; a
  shared machine's cost is split across its slot works in proportion to their estimates, so it is counted once.
  `charged` is what boxd actually charged the organisation for the same window, from one `boxd manage billing activity
  --since <the day's local midnight> --until <the next> --all` read whose `usage_charge` entries are summed as a
  positive amount; `totals.chargedDifference` is `metered - charged`. Billing activity settles every 15 minutes, so the
  day's last settlement can fall just after midnight and a difference of up to one settlement is expected. The product
  lines stay the metered split, because boxd charges the organisation, not a machine. Without an owner's or admin's
  sign-in every metered figure and `charged` are `null`, `unavailable` gives boxd's reason, and the estimate stands
  alone; `complete` is false while boxd has not marked the day complete. A `day` that is today or later, malformed, or
  sent without `include: ["cost"]` is an input refusal.
- **Machines against the limit.** The `/boxd` report counts the organisation's machines against boxd's limit from the
  all-region listing and the machine limit the fleet read already takes, with no usage read and no owner's sign-in. Its
  `Machines:` line reads, for example, `1,180 of 1,250 in use (40 running, 12 standby, 1,128 hibernated); 31 are this
  ledger's works`. The fleet read's `machines` block holds, beside the classes and orphans below, `limit`, `inUse`
  (every machine boxd counts: any state but `destroyed`, so hibernated and stopped machines included), `free`,
  `byState` (`running`, `starting`, `standby`, `hibernated`, `stopped`, `other`), `works` (the machines this ledger's
  open works name) and each region's own row in `perRegion`. When the limit cannot be read the counts still show and
  `limit` and `free` are null; when the listing cannot be read the report says so instead of showing a zero.
- **The done signal.** A coordinator tells each work to finish with the guest's `boxd_done({ summary, prs })` tool: a
  short summary and its pull request URLs or `owner/repo#n`. `status` and `job` show `done: true` once the guest declares
  the whole task, subagents included, finished; `job` carries `summary` and `prs`. The manifest names the guest tool under
  `guestTools`, so the static tool check accepts its name in the skill. The works list shows `done` on each work, and a
  done, unsaved work appears in `attention`. `outcome: completed` without `done` means the turn ended, not the task; a
  new `submit` clears the report.
- **Changes.** `ensure` makes a work exist and converges it; with `repo` it starts from the repository's warm image when
  one exists, and its answer says `warm` and, for a work this version made, once ready, `readySeconds`. With `machine`
  it puts the work in a slot on the shared machine `oc-shared-<name>` instead of a machine of its own. `submit` admits a
  prompt; `harvest` exports the session tree and copies the files back; `sleep` hibernates; `resume` wakes or rebuilds;
  `reassign` moves an unstarted work's machine to a new id; `golden` builds, lists or prunes golden images, and with
  `repo`, one of the plugin option `warm` repositories, it builds that repository's warm image from its version's image,
  with the repository's checkout and setup script. Every one of them emits `changed`.
- **A region the organisation has not enabled.** `ensure` never places a new work in a region boxd refuses as not
  enabled for the organisation: the refusal rules that region out for the process, the pick counts only the allowed
  regions that are left, and a create refused there is placed again in the same call. The record marks a claim boxd
  refused, so the next `ensure` places it in another region, or `drop` closes it with `confirmGone`, without asking boxd
  for a machine in that region. `golden` follows the same rule: a warm rebuild, a single repository's warm image and a
  version image leave such a region out, and its answer's `skipped` names each allowed region it did not build in with
  `REGION_DISABLED`, so a region left out is not a repository whose setup failed. A `region` named explicitly still
  answers `REGION_DISABLED`. A region enabled later is used after OpenCode restarts.
- **Labels.** `ensure` takes `labels`, an object with any of `product`, `role`, `feature` and `task`, each a boxd label
  value. `product` is the product a work serves; `role` is what it does for the feature, such as `lane` or `review`;
  `feature` is the feature it serves, as a tracker reference such as `boxd-plugin/59`; and `task` is the task it does,
  such as `boxd-plugin/130`. An ensure that passes labels replaces them; one that omits them keeps the recorded ones. A
  work on its own machine carries them as the boxd labels `work.product`, `work.role`, `work.feature` and `work.task`;
  a slot on a shared machine records them in the ledger only. An item that carries only `workId` and `labels` relabels
  an open work and nothing else: it records the labels, sets `work.*` on a machine of the work's own and sets none on a
  shared machine, and it never wakes the machine, checks the budget, resizes, runs setup, mints secrets, renews the lease
  or waits. Its answer carries the work's current phase and `relabelled: true`. That is how works started, or adopted,
  without labels are labelled without waking them. A rebuild through `boxd_resume` keeps them on the new machine.
  `boxd_job` and the status works list return them, and an adopted orphan's `work.*` labels are read back into its
  record.
- **The registry.** The watcher keeps a durable copy of the ledger on `oc-reg-<ledgerId>`, made on first need in the
  region of the ledger's oldest work that boxd has not refused, or in the first region the option `regions` allows that
  the organisation has enabled, with daily disk backups. It copies the `ledger-id` file, records, exports, patches and
  `untracked/` sets whose digest changed, never locks. A hibernated registry is woken only when there is something to
  copy, and the copy waits until boxd lists it `running`, so an idle registry stays asleep. `/boxd` shows the machine,
  the time of the last complete copy, the works it holds and a warning when the copy failed or is more than one sweep
  behind. On an empty ledger,
  `ensure` with `{ select: "registry" }` restores that copy: it chooses the organisation's registry (or the one
  `ledger: "<id>"` names; when more than one matches and `ledger` is omitted, the refusal lists them), wakes it, copies
  every record, export, patch and `untracked/` set down, checks each digest, takes the copy's ledger id, and then adopts
  the works made after the last copy. A ledger with records is refused; a copy that fails a digest writes nothing;
  `plan_ensure` with `dryRun` and its commit answer the match list: the works it would restore and adopt. A dry run
  reads only a registry that is already running: if it is asleep or starting it refuses with `MACHINE_ASLEEP` or
  `MACHINE_STARTING` without waking or waiting on the machine, and changes nothing.
- **Orphans.** The fleet status classifies every machine as a work here, this ledger's registry, another ledger's work,
  kept by a `keep` selector, a golden builder, or an orphan with its reason and whether the plugin may act on it.
  `ensure` with
  `{ select: "orphans" }` adopts every actionable orphan: it reads the guest's `describe`, writes a record and sets this
  ledger's labels, without setup, clone, upgrade or resize. `workIds` names the orphans to adopt, and `limit` takes at
  most that many eligible ones in machine name then region order, so a large organisation is cleared in batches and
  the loads stay bounded. A named work id with no adoptable orphan answers one `skipped` result with its reason, and no
  machine the call did not name comes back. A busy or waiting orphan is adopted and left running; a
  hibernated orphan is woken for the read and left running. One whose `describe` fails is skipped with its error. A
  machine the build before the rebuild started (a session with another `owner` and no `ledger` label) is taken over
  first: the plugin's helper adopts its running server's password, so the same session continues, and a stub fences
  the old build off before the labels and the record are written. An adopted orphan is then removed by rule:
  `harvest` with `{ select: "adopted-idle" }` saves every adopted orphan whose sessions are idle or absent and that
  waits on no person, then `drop` with the same select removes each that passes drop's whole guard. A busy or waiting
  adopted orphan is never selected. A work whose machine matches a `keep` selector is left out, even after this ledger
  adopted it: `keep` names machines owned elsewhere, so only the rule leaves it alone. One that fails the guard stays,
  with its refusal and the next step in the drop answer, and the fleet status lists it in `attention`.
- **`exec`** is class `admin`: under `access: "all"` every non-denied method runs without asking, `ask-changes`
  prompts for mutating methods, and `read-only` denies them; explicit user OpenCode rules and a method's
  `effect: "deny"` always apply. It runs one command on the guest and can print a secret that is not host-bound. The
  seven spend commits (`ensure`, `submit`, `harvest`, `resume`, `reassign`, `golden` and `exec`) follow the same access
  rules; read previews stay `class: read` and unsolicited.
- **`drop`** is class `delete` and is irreversible, as is a golden-image prune. `drop` refuses unless the work is
  saved, its git tree is known, every untracked or ignored path was harvested, and every commit on a local branch, tag,
  stash or detached HEAD is on a remote ref.
- **The budget and the finite spend ceiling.** `budget.daily` caps today's machine cost; `budget.machines` caps this
  ledger's works (not its registry machine) and `budget.orgMachines` caps the organisation's count, both from the
  all-region listing and without an owner's sign-in. With `action: "refuse"`, a call that would make a machine run,
  including `ensure`, a `submit` or `harvest` of a hibernated work, a `resume`, `reassign`, `golden` builder,
  `exec` with `wake`, and the registry's own background create or wake, refuses before it creates or wakes anything;
  `ensure` and a `resume` that rebuilds also refuse at a reached machine cap. Under `"warn"` the call runs and status
  carries `BUDGET_WARN`. A wake never counts as a new machine. `budget.labels` holds one entry per label,
  `{ match, machines?, machineHours?, daily? }`, where `match` is one `product`, `role`, `feature` or `task` label. A
  new work whose labels match is checked against that entry beside the ledger's caps, and `boxd_status` carries each
  entry's machines, today's machine-hours and estimated cost per day. All three figures count this ledger's works; a
  machine another ledger registered is not counted, even when it carries the same work label. A slot work joining a
  shared machine adds none. A finite time or cost ceiling (`spendCeiling` with `daily` or `machineHours`, or `budget`
  with `action: "refuse"` and either cap) is optional and refuses a paid create, wake, resize, reboot, rename
  or golden builder build once its cap is reached. Without one, the access level and the person's own OpenCode rules decide whether a call asks. The spend previews return real resolved targets, numeric hourly estimates and maximums,
  finite ceiling bounds, rate provenance and what stays unknown; commits return truthful usage: `uncharged` when no
  paid op ran, otherwise a local uncertain reservation record keeps the cost `uncertain` until independently verified
  provider usage settles it, never retried automatically. Exact USD rates are whole microdollars; public rates cite
  `https://boxd.sh/pricing` with the retrieval date unknown and the live-page gap disclosed, while organisation rates
  cite `boxd manage usage` with its read date. A failure after a paid operation was dispatched still returns uncertain
  usage and no-retry reservation guidance.
- **Every write is an action, previewed then committed.** Each write-capable method is a declared action
  (`capabilities.actions`), so a person can offer it from an app: `plan_<commit>` is a `plans: true` read that writes
  nothing and answers what the change would do, and the write method takes only the `planId` that read answered. The
  preview applies the commit's own `select` and item rules, so an input a commit would refuse is refused before anyone
  confirms it; the commit runs only the input the plan showed and answers `{ output, trust: "untrusted" }`. The action's
  input schema carries a `title` on every property, at every depth, and every action has a title, description, explicit
  reversibility (none has a tested undo action) and its combined effects. An app with no agent confirms a commit with a
  host-signed, single-use grant, which `register` verifies against the host's public keys in the `actionKeys` option;
  a grant needs an exact bound in US dollars, while creating or running a machine bills by the hour with no hour cap and default or euro rate cards are never converted to dollars, so a call that creates or runs a paid machine is refused there with `UNAVAILABLE`; in an agent session the commit follows `options.access` and the person's OpenCode rules, so `access: "all"` runs it unless a rule denies it and `ask-changes` prompts;
  the `jti` spend is a file created with `link(2)` under the ledger root. `boxd.drop` and a golden-image prune are
  irreversible; `drop` keeps its whole guard in the commit it protects.

## Machine classes

The status read behind `/boxd` classifies every machine in the organisation by its labels and the records in this
ledger:

| Class | What it means |
|---|---|
| a work in this ledger | an open record names the machine, by its id or its `oc-<work id>` name |
| a registry machine | its `role` is `registry`, or its name starts with `oc-reg-`; never an orphan and never adoptable |
| a work in another ledger | its `ledger=` label names a ledger other than this one |
| kept | it matches a selector in the `keep` option |
| a golden builder | its `role` is `golden-builder`, or its name starts with `oc-gb-` |
| an orphan | none of the above |

Each orphan carries its region, status, why and whether the plugin may act on it. The why is one of "no ledger label",
"this ledger's label with no record" or "legacy labels only". Only a session machine is actionable; any other orphan
has the next step "label it, or add a selector to keep". A shared machine, `oc-shared-<name>` or one carrying
`shared=`, is never actionable either: it holds a slot per work, so it is never one work to adopt, and its next step is
"leave it: a shared machine holds a slot per work". Counts by class sit beside the list, which is capped with `more`.

`boxd_status({ include: ["machines"] })` answers the same classification to an agent, a Code Mode program or a script:
`machines.counts` has each class, `machines.orphans` lists the machines no work owns, each with its region, state, why,
whether a rule may act on it and one next call, actionable first, and `machines.more` counts the orphans the limit left
out. The limit figures sit beside them, as `/boxd` shows them: `limit`, `inUse`, `free`, `byState`, `works` and each
region's row in `perRegion`. A call that names `view` or `limit` beside `include: ["machines"]` carries the works it
asked for too, and one that names `include: ["cost"]` carries the cost block, so every figure a caller wants arrives in
one answer. The orphan list is bounded by `limit`, 25 by default, not the shorter list `/boxd` reads.

A machine listing that fails leaves nothing to classify, so `include: ["machines"]` is refused with the listing's own
code and reason, as `/boxd` says the figures were not read, and never answered as a fleet with no orphan. `by` beside
`include: ["machines"]` is refused too: the include answers classes, the label groups answer one label's works, and the
message names the call for each.
