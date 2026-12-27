# Automations

The works source is a local events feed: the ledger's changes, waits for input included, with a cursor. A timer
automation reads it with `tools.boxd.events_list`, keeps the cursor in its durable state, and reports what changed.

<!-- generated:automations -->
| Source | Method | Provider floor | Suggested | Signals |
|---|---|---|---|---|
| `boxd.works` | `tools.boxd.events_list` | none | 1 min | `bus` |
<!-- /generated:automations -->

## An automation is a CodeAction

An OpenCode automation is one call, `tools["automation"].create`, with a `name`, a `trigger` and an `action`. The trigger
is one of `{ type: "at", at }`, `{ type: "every", every }`, `{ type: "cron", cron }`, or `{ type: "event", server,
event }` for a connected server's event. The action is a `prompt`, a `shell` command, or a `code` string: a Code Mode
program that runs with no model, so nothing about it costs tokens.

The program receives `input = { state, now, runs, args }`. `state` is the JSON the previous run returned, `null` on the
first run; `now` is the epoch millisecond time; `runs` counts the runs before this one; and `args` is the `args` the
action was created with. A tool is called statically, as `tools.<namespace>.<tool>(...)`, and every tool the program
names is authorised once, at creation, to run unattended. The program returns nothing, to stay quiet, or an object:

- `state` is kept and handed back on the next run.
- `done: true` stops the automation.
- `send: { prompt }` steers the session that created it, and `send: { prompt, to: { subagent } }` starts a permitted
  child of that session instead. It sends at most one prompt per run, and a rejected prompt keeps neither the state nor
  `done`.

The recipes below are `tools["automation"].create` calls, so each is one Code Mode call in a session. Its `code` is a
`String.raw` template, so the escapes inside it reach the program as written.

## The timer recipe

An OpenCode automation runs on a schedule and gets its state back on the next run. This one lists the changes since the
last run and reports them in one line:

```js
await tools["automation"].create({
  name: "boxd-works",
  trigger: { type: "every", every: "5 minutes" },
  action: {
    type: "code",
    code: String.raw`
      const page = await tools.boxd.events_list(
        input.state?.cursor === undefined
          ? { since: new Date(input.now - 300_000).toISOString() }
          : { cursor: input.state.cursor },
      )
      const next = { cursor: page.cursor }
      if (page.events.length === 0 && page.gap === undefined) return { state: next }
      const count = page.events.length
      const rotated = page.gap ? " (the log rotated; this page restarts at its oldest kept event)" : ""
      const text = "boxd: " + count + " change" + (count === 1 ? "" : "s") + rotated
      return { state: next, send: { prompt: text } }
    `,
  },
})
```

- The first run names `since`, from `input.now` back five minutes; every later run names the cursor the page returned,
  so no change is counted twice and none is skipped.
- The cursor is bound to the plugin, the source and the local identity; a cursor from another source or identity is
  `CURSOR_INVALID`. A log rotation answers `gap: { reason: "expired", since }` and starts again at the oldest kept event.
- `events_list` never calls boxd and never wakes a machine. A change that needs a decision is a `boxd_job` or `/boxd`
  read, not an event's text.
- A write method, and the watcher for every work event it appends or tails, emits `changed`, so an app can also re-read
  on the bus event instead of polling.

## The event recipe

An app that must react at once waits on `rpc.boxd.changed`, reads `events_list` from the cursor in its state, and acts
on the event's `change:` label. It never reads `status` or `job` to learn a work's state: the nudge only says to read
the log again.

| Label | The change |
|---|---|
| `change:started` | the work went `busy` from another phase |
| `change:waiting` | the work waits on a person; `needs:permission` or `needs:form` says which |
| `change:finished` | the work is `idle` with `outcome:completed`, or the guest declared it `done` |
| `change:failed` | the work is `unreachable` or `gone`, or it is `idle` with `outcome:failed` or `outcome:aborted` |
| `change:idle` | the work is `idle` with no outcome, or `ready` |

Every event carries at most one `change:` label. An event that fits none of the five, such as `creating`, `starting`,
`asleep` or `closed`, carries no label. A `busy` to `busy` event also carries none: it exists only to start or clear a
wait, and the event that starts the wait carries `change:waiting`.

An SDK client subscribes to the bus and reads the page itself, so it acts on the change as it arrives. A bus event is
only a nudge: it says to read the log again, and carries nothing about the work. The RPC door takes the contract's
envelope, `{ sessionID, input }`, and the plugin's id is the RPC id:

```ts
import { OpenCode } from "@opencode/client"

// baseUrl is the OpenCode server's address, and sessionID is a session whose rules allow the read.
const client = OpenCode.make({ baseUrl })
const since = new Date(Date.now() - 60_000).toISOString()
let cursor: string | undefined

for await (const nudge of client.event.subscribe({ types: ["rpc.boxd.changed"] })) {
  const { output } = await client.rpc.call({
    rpcID: "boxd",
    method: "events_list",
    input: { sessionID, input: cursor === undefined ? { source: "works", since } : { source: "works", cursor } },
  })
  const page = output as { cursor: string; events: Array<{ title: string; thread: string; labels: string[] }> }
  cursor = page.cursor
  for (const item of page.events) {
    const change = item.labels.find((label) => label.startsWith("change:"))
    if (change === "change:waiting") answerThePerson(item.thread)
    if (change === "change:finished") harvestTheWork(item.thread)
    if (change === "change:failed") reportTheFailure(item)
  }
}
```

`cursor` starts undefined, so the first read names `since` and every later read names the cursor the page returned. Pass
the plugin's location when it is not the server's default one, and ask for `source: "works"`.

A CodeAction cannot wait on the bus: its triggers are a time, an interval, a cron, or a connected server's event. When
an automation should do the same work, it runs the same cursor check on its own slot, and returns `{ state: next,
send: { prompt } }` only when it acted:

```js
await tools["automation"].create({
  name: "boxd-events",
  trigger: { type: "every", every: "1 minute" },
  action: {
    type: "code",
    code: String.raw`
      const page = await tools.boxd.events_list(
        input.state?.cursor === undefined
          ? { since: new Date(input.now - 60_000).toISOString() }
          : { cursor: input.state.cursor },
      )
      const next = { cursor: page.cursor }
      const acted = []
      for (const event of page.events) {
        const change = event.labels.find((label) => label.startsWith("change:"))
        if (change === "change:waiting") acted.push("boxd: " + event.thread + " waits on a person")
        if (change === "change:finished") acted.push("boxd: " + event.thread + " finished; harvest it")
        if (change === "change:failed") acted.push("boxd: " + event.thread + " failed: " + event.title)
      }
      return acted.length === 0 ? { state: next } : { state: next, send: { prompt: acted.join("\n") } }
    `,
  },
})
```

The thread is `boxd-work:<workId>`, so one label names both the work and what happened to it. The existing `phase:`,
`outcome:`, `needs:` and `done` labels stay for a reader that needs the detail.

## A day's cost by product

Every work appends one cost event for each local day that ended, and one for its whole life when it closes. The event's
labels carry the figures: `cost:<YYYY-MM-DD or life>`, `running-seconds:<n>`, `asleep-seconds:<n>`, `amount:<amount>`,
`currency:<code>`, `rates:<usage or public>`, and the work's `product:`, `role:`, `feature:` and `task:` labels when the
record holds them. Keep the cursor and add each day's `amount` to its product, so a product's day is a sum of its
events alone:

```js
await tools["automation"].create({
  name: "boxd-cost",
  trigger: { type: "every", every: "1 hour" },
  action: {
    type: "code",
    code: String.raw`
      const page = await tools.boxd.events_list(
        input.state?.cursor === undefined
          ? { since: new Date(input.now - 86_400_000).toISOString() }
          : { cursor: input.state.cursor },
      )
      const days = new Map()
      for (const event of page.events) {
        const labels = new Map(event.labels.map((label) => [label.slice(0, label.indexOf(":")), label.slice(label.indexOf(":") + 1)]))
        const day = labels.get("cost")
        if (day === undefined || day === "life") continue
        const product = labels.get("product") ?? "unlabelled"
        const currency = labels.get("currency") ?? ""
        const key = product + "|" + day + "|" + currency
        const row = days.get(key) ?? { amount: 0, currency }
        row.amount += Number(labels.get("amount") ?? 0)
        days.set(key, row)
      }
      const lines = [...days].map(([key, row]) => {
        const [product, day] = key.split("|")
        return product + " " + day + ": " + row.currency + " " + row.amount.toFixed(2)
      })
      const next = { cursor: page.cursor }
      return lines.length === 0 ? { state: next } : { state: next, send: { prompt: "boxd cost\n" + lines.join("\n") } }
    `,
  },
})
```

A life event's `cost:life` covers the work's whole life, so a day's sum skips it; a work that closes today still has its
day events for the days it existed. A work whose record has no `product` label is summed under `unlabelled`.

## Reconciling a day with boxd's invoice

The cost events say what the ledger estimates. boxd's metered usage says what it billed. The daily check compares the
two for the local day that ended: read the fleet status with `include: ["cost"]` and `day: "<YYYY-MM-DD>"`, then read
`cost.reconcile`.

- `totals.estimate` is the ledger's figure for that day, from the day's cost events with closed works included.
- `totals.metered` is boxd's own day total, and the lines' `metered` figures sum to it, so a product's line says where
  the estimate and boxd disagree: `difference` is `estimate - metered`.
- `charged` is what boxd actually charged the organisation for that day, from `boxd manage billing activity`: its
  `usage_charge` entries summed as a positive amount. Top-ups, grants and every other kind are left out. Billing
  activity settles every 15 minutes, so the day's last settlement can fall just after midnight and `chargedDifference`
  can be up to one settlement.
- `totals.chargedDifference` is `metered - charged`: how far boxd's estimate was from what it charged. The product
  lines stay the metered split, because boxd charges the organisation, not a machine.
- The line with `product: null` is the organisation's machines that no work of this ledger held; a large one means the
  invoice covers machines outside this ledger, not that a product is wrong.
- Without an owner's or admin's sign-in every metered figure, `charged` and `chargedDifference` are `null` with boxd's
  reason in `unavailable`; read again with that sign-in before reconciling. While `complete` is false boxd is still
  metering the day, so wait and read again rather than chasing the difference.

Run the check once a day, after boxd marks the previous day complete, and keep each day's reconciliation beside the
invoice line it was checked against.

## The nightly warm-image rebuild

Set the plugin option `warm` to the repositories whose checkouts, toolchains and dependencies a work should find
already on its machine: one `{ repo, setup }` for each, where `setup` is a script here that installs them inside the
checkout. The nightly automation rebuilds every warm image in every allowed region the organisation has enabled, and
reports each failure in one line; a region the organisation has not enabled is skipped, not failed:

```js
await tools["automation"].create({
  name: "boxd-warm-images",
  trigger: { type: "every", every: "24 hours" },
  action: {
    type: "code",
    code: String.raw`
      const plan = await tools.boxd.plan_golden({ warm: "all", rebuild: true })
      // A commit answers { output: { input, receipt }, trust }: the rebuild's own answer is under output.receipt.
      const result = (await tools.boxd.golden({ planId: plan.planId })).output.receipt
      const failures = result.failures ?? []
      const building = result.building ?? []
      const state = { built: result.images.length, building: building.length, failed: failures.length }
      if (failures.length === 0 && building.length === 0) return { state }
      const lines = [
        ...(building.length > 0 ? ["building: " + building.length + " (the next run joins or starts them)"] : []),
        ...failures.map((failure) => failure.repo + " (" + failure.region + "): " + failure.error + ": " + failure.message),
      ]
      return { state, send: { prompt: lines.join("\n") } }
    `,
  },
})
```

- Each `{ repo, setup }` in `warm` names a repository and a script here that installs its toolchain and dependencies
  inside the checkout. `ref` warms another branch or tag.
- A warm image starts from its OpenCode version's golden image in the same region, so the first rebuild also builds
  that image when it is missing.
- A few builders run in each region at once, counting the builds a previous run left running, so the rebuild stays
  inside the machine limit beside the lanes.
- A failed build is one repository and region. The other repositories still rebuild, and `failures` names each one with
  its code, message and next step. A region the organisation has not enabled is not a failure: it appears once in
  `skipped` with `REGION_DISABLED`, so the nightly report names only a repository whose setup failed.
- A build still running when the call's bound comes is in `building`, not `failures`: it goes on, and the next run
  joins it. A repository that has not started by then is in `building` too, and a later run starts it only when its
  region has a free builder, so a second run made while builds are running starts no more than the free slots. The
  recipe reports both as a count, not as a failure.
- A prune removes a warm image whose repository is no longer in `warm`, or whose OpenCode version is not current,
  unless an open work records it. Call `tools.boxd.plan_golden({ prune: true })`, then its commit, after the rebuild
  when you need it.
