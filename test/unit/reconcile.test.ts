// #134: a past day's machine cost by product, reconciled with boxd's metered usage. The estimate is the ledger's own
// (the day's cost event, else the counters), the metered figure is boxd's, and a shared machine is split across its
// slot works so it is counted once. The line with no product holds the rest of boxd's total.
import { afterEach, describe, expect, test } from "bun:test"
import { checkOutput } from "@we-the-rebel-alliance/plugin-contract/outputs"
import type { MethodCall } from "@we-the-rebel-alliance/plugin-contract/register"
import { dayBounds, reconcileDay } from "../../src/cost/reconcile.js"
import { PUBLIC_RATES } from "../../src/cost/rates.js"
import { BoxdError } from "../../src/errors.js"
import { fleetStatus, statusInput } from "../../src/fleet/status.js"
import { contractCodeOf } from "../../src/handlers/refusals.js"
import { statusHandler } from "../../src/handlers/status.js"
import { localDay } from "../../src/ledger/hours.js"
import type { MeteredHours } from "../../src/ledger/types.js"
import type { MachineId, Usage, WorkEvent, BillingActivity } from "../../src/ports.js"
import { fakes, RATES_EUR, record, T0, type Fakes } from "../support/cost-fakes.js"
import { startWorld } from "../support/fleet-world.js"

const tag = { callId: "reconcile", source: "boxd_status" } as const
const day = "2026-11-15"
const start = new Date(2026, 10, 15, 0, 0, 0, 0)
const end = new Date(2026, 10, 16, 0, 0, 0, 0)
const noon = new Date(2026, 10, 15, 12, 0, 0, 0)

/** A work's counters at the start of the day: a whole day of idle at 3 GiB and a 4x16 machine is €0.9024. */
const hours = (over: Partial<MeteredHours> = {}): MeteredHours => ({
  existedSeconds: 86_400,
  runningSeconds: 86_400,
  asleepSeconds: 0,
  todayExistedSeconds: 0,
  todayRunningSeconds: 0,
  todayAsleepSeconds: 0,
  cost: 0.9024,
  todayCost: 0,
  currency: "EUR",
  ratesSource: "usage",
  reading: { residentGiB: 3, load1: 0 },
  share: 1,
  day,
  phase: "idle",
  at: start.toISOString(),
  ...over,
})

/** Two products, an unlabelled work, one work closed during the day, two slot works on one machine, and an outside one. */
const alpha = record("alpha", { createdAt: start.toISOString(), labels: { product: "shop" }, machineId: "vm_alpha" as MachineId, hours: hours() })
const beta = record("beta", {
  createdAt: start.toISOString(),
  labels: { product: "widgets" },
  slot: true,
  machine: "oc-shared",
  machineId: "vm_shared" as MachineId,
  hours: hours({ share: 0.5 }),
})
const gamma = record("gamma", {
  createdAt: start.toISOString(),
  labels: { product: "widgets" },
  slot: true,
  machine: "oc-shared",
  machineId: "vm_shared" as MachineId,
  hours: hours({ share: 0.5 }),
})
const delta = record("delta", {
  createdAt: start.toISOString(),
  state: "closed",
  closed: { at: noon.toISOString(), how: "dropped" },
  machineId: "vm_delta" as MachineId,
  hours: hours({
    phase: "closed",
    at: noon.toISOString(),
    cost: 0.3,
    todayCost: 0.3,
    existedSeconds: 43_200,
    runningSeconds: 43_200,
    todayExistedSeconds: 43_200,
    todayRunningSeconds: 43_200,
  }),
})
const records = [alpha, beta, gamma, delta]

const usage: Usage = {
  available: true,
  currency: "EUR",
  total: 2.65,
  estimated: false,
  complete: true,
  asOf: T0.toISOString(),
  rates: RATES_EUR,
  machines: [
    { machineId: "vm_alpha" as MachineId, cost: 1 },
    { machineId: "vm_shared" as MachineId, cost: 0.8 },
    { machineId: "vm_delta" as MachineId, cost: 0.35 },
    { machineId: "vm_outside" as MachineId, cost: 0.5 },
  ],
}

/** boxd's billing activity for the same window: two usage charges, a top-up and a grant, so only the charges count. */
const billing: BillingActivity = {
  available: true,
  currency: "EUR",
  entries: [
    { kind: "usage_charge", amount: -1.6, createdAt: "2026-11-15T23:45:00.000Z" },
    { kind: "usage_charge", amount: -1, createdAt: "2026-11-15T23:30:00.000Z" },
    { kind: "topup", amount: 20, createdAt: "2026-11-15T10:00:00.000Z" },
    { kind: "grant", amount: 5, createdAt: "2026-11-15T09:00:00.000Z" },
  ],
}
const billingRefused: BillingActivity = { available: false, reason: "boxd's billing activity is for organisation owners and admins." }
const billingEmpty: BillingActivity = { available: true, currency: "EUR", entries: [] }

let open: Fakes[] = []
const make = (input: Parameters<typeof fakes>[0] = {}) => {
  const value = fakes(input)
  open.push(value)
  return value
}
afterEach(() => {
  for (const value of open) value.dispose()
  open = []
})

describe("a day's cost by product", () => {
  test("two products, an unlabelled work, a work closed that day, two slot works and an outside machine: the metered rows sum to boxd's total", async () => {
    const f = make({ records, usage, billing })
    const block = await f.services.cost.block({ works: false, limit: 0, day }, tag)
    expect(block.reconcile).toEqual({
      day,
      currency: "EUR",
      complete: true,
      charged: 2.6,
      lines: [
        { product: "shop", works: 1, estimate: 0.9024, metered: 1, difference: -0.0976 },
        // The shared machine's €0.80 is split across its two slot works, each €0.40, so it is counted once.
        { product: "widgets", works: 2, estimate: 0.9024, metered: 0.8, difference: 0.1024 },
        { product: "unlabelled", works: 1, estimate: 0.3, metered: 0.35, difference: -0.05 },
        { product: null, works: 0, estimate: 0, metered: 0.5, difference: -0.5 },
      ],
      totals: { estimate: 2.1048, metered: 2.65, difference: -0.5452, chargedDifference: 0.05 },
    })
    const lines = block.reconcile!.lines
    expect(lines.reduce((sum, line) => sum + (line.metered ?? 0), 0)).toBeCloseTo(2.65, 10)
    // One usage read for the day's local midnight to the next, with --until, and the same window's billing activity.
    const bounds = dayBounds(day)
    expect(f.calls).toContain(`usage ${bounds.since} ${bounds.until}`)
    expect(f.calls).toContain(`billing ${bounds.since} ${bounds.until}`)
  })

  test("charged is the day's usage charges as a positive amount; a top-up and a grant are left out", async () => {
    const f = make({ records, usage, billing })
    const block = await f.services.cost.block({ works: false, limit: 0, day }, tag)
    expect(block.reconcile?.charged).toBe(2.6)
    expect(block.reconcile?.totals.chargedDifference).toBe(0.05)
  })

  test("a member: the estimate stands alone, the metered and charged columns are null with boxd's reason, and the day is not complete", async () => {
    const f = make({ records, usage: { available: false, reason: "boxd's machine usage is for organisation owners and admins." }, billing: billingRefused })
    const block = await f.services.cost.block({ works: false, limit: 0, day }, tag)
    const reconcile = block.reconcile!
    expect(reconcile.complete).toBe(false)
    expect(reconcile.unavailable).toContain("owners and admins")
    expect(reconcile.charged).toBeNull()
    expect(reconcile.lines.map((line) => [line.product, line.estimate, line.metered, line.difference])).toEqual([
      ["shop", 0.9024, null, null],
      ["widgets", 0.9024, null, null],
      ["unlabelled", 0.3, null, null],
    ])
    expect(reconcile.totals).toEqual({ estimate: 2.1048, metered: null, difference: null, chargedDifference: null })
  })

  test("a refused billing activity leaves charged null with the reason, while the metered figures stand", async () => {
    const f = make({ records, usage, billing: billingRefused })
    const block = await f.services.cost.block({ works: false, limit: 0, day }, tag)
    expect(block.reconcile?.charged).toBeNull()
    expect(block.reconcile?.unavailable).toContain("billing activity")
    expect(block.reconcile?.totals.metered).toBe(2.65)
    expect(block.reconcile?.totals.chargedDifference).toBeNull()
  })

  test("a shared machine's metered cost follows the slot works' shares, not an even split", () => {
    const quarter = record("quarter", {
      createdAt: start.toISOString(),
      labels: { product: "p" },
      slot: true,
      machine: "oc-shared",
      machineId: "vm_shared" as MachineId,
      hours: hours({ share: 0.25 }),
    })
    const three = record("three", {
      createdAt: start.toISOString(),
      labels: { product: "q" },
      slot: true,
      machine: "oc-shared",
      machineId: "vm_shared" as MachineId,
      hours: hours({ share: 0.75 }),
    })
    const read: Usage = { ...usage, total: 1, machines: [{ machineId: "vm_shared" as MachineId, cost: 1 }] }
    const block = reconcileDay({ day, start, end, records: [quarter, three], events: [], usage: read, billing: billingEmpty, rates: RATES_EUR })
    expect(block.lines).toEqual([
      { product: "p", works: 1, estimate: 0.2256, metered: 0.25, difference: -0.0244 },
      { product: "q", works: 1, estimate: 0.6768, metered: 0.75, difference: -0.0732 },
      { product: null, works: 0, estimate: 0, metered: 0, difference: 0 },
    ])
  })

  test("the day's cost event wins over counters that have moved on; a record whose counters start after the day counts nothing", () => {
    const moved = record("moved", {
      createdAt: start.toISOString(),
      labels: { product: "shop" },
      hours: hours({ day: localDay(new Date(2026, 10, 16, 9)), at: new Date(2026, 10, 16, 9).toISOString(), todayCost: 0.1 }),
    })
    const event: WorkEvent = {
      seq: 1,
      at: end.toISOString(),
      workId: "moved",
      from: "idle",
      to: "idle",
      cost: { day, seconds: { existed: 3_600, running: 3_600, asleep: 0 }, amount: 0.25, currency: "EUR", ratesSource: "usage" },
    }
    const member: Usage = { available: false, reason: "owners and admins" }
    expect(reconcileDay({ day, start, end, records: [moved], events: [event], usage: member, billing: billingRefused, rates: RATES_EUR }).totals.estimate).toBe(0.25)
    // Without the event, the counters that began on the next day cannot answer for this one.
    expect(reconcileDay({ day, start, end, records: [moved], events: [], usage: member, billing: billingRefused, rates: RATES_EUR }).totals.estimate).toBe(0)
  })

  test("a day a phase change kept on the record answers after `hours.at` moved past midnight, with no cost event written", () => {
    const keptDay = "2026-11-16"
    const keptStart = new Date(2026, 10, 16, 0, 0, 0, 0)
    const keptEnd = new Date(2026, 10, 17, 0, 0, 0, 0)
    // The counters now end on the next day, and no `cost:<day>` event exists yet: the kept day carries the estimate.
    const moved = record("moved", {
      createdAt: keptStart.toISOString(),
      labels: { product: "shop" },
      hours: hours({
        day: "2026-11-17",
        at: new Date(2026, 10, 17, 0, 30, 0).toISOString(),
        todayExistedSeconds: 0,
        todayRunningSeconds: 0,
        todayCost: 0,
        ended: [
          {
            day: keptDay,
            seconds: { existed: 86_400, running: 43_200, asleep: 0 },
            amount: 0.75,
            currency: "EUR",
            ratesSource: "usage",
          },
        ],
      }),
    })
    const member: Usage = { available: false, reason: "owners and admins" }
    const block = reconcileDay({ day: keptDay, start: keptStart, end: keptEnd, records: [moved], events: [], usage: member, billing: billingRefused, rates: RATES_EUR })
    expect(block.totals.estimate).toBe(0.75)
    expect(block.lines).toEqual([{ product: "shop", works: 1, estimate: 0.75, metered: null, difference: null }])
    // A day the record keeps nothing of still answers zero, as before.
    expect(reconcileDay({ day, start, end, records: [moved], events: [], usage: member, billing: billingRefused, rates: RATES_EUR }).totals.estimate).toBe(0)
  })

  test("a work closed before the day, or created after it, is not counted", () => {
    const before = record("before", {
      createdAt: new Date(2026, 10, 13, 0, 0, 0).toISOString(),
      state: "closed",
      closed: { at: new Date(2026, 10, 14, 12, 0, 0).toISOString(), how: "dropped" },
      hours: hours({ day: "2026-11-14", at: new Date(2026, 10, 14, 12, 0, 0).toISOString() }),
    })
    const after = record("after", { createdAt: new Date(2026, 10, 16, 9, 0, 0).toISOString(), hours: hours({ day: "2026-11-16" }) })
    const member: Usage = { available: false, reason: "owners and admins" }
    const block = reconcileDay({ day, start, end, records: [before, after], events: [], usage: member, billing: billingRefused, rates: PUBLIC_RATES.EUR })
    expect(block.lines).toEqual([])
    expect(block.totals.estimate).toBe(0)
  })
})

describe("the day input", () => {
  const now = new Date(2026, 10, 16, 12, 0, 0)

  test("a local day before today is accepted with the cost include", () => {
    expect(statusInput({ include: ["cost"], day }, now)).toMatchObject({ include: ["cost"], day })
  })

  test("today, later, a malformed date, or no cost include is refused in the house form", () => {
    for (const input of [
      { include: ["cost"], day: "2026-11-16" },
      { include: ["cost"], day: "2026-11-17" },
      { include: ["cost"], day: "2026-11-31" },
      { include: ["cost"], day: "2026-02-30" },
      { include: ["cost"], day: "15-11-2026" },
      { day },
    ]) {
      const error = (() => {
        try {
          return statusInput(input, now)
        } catch (caught) {
          return caught
        }
      })()
      expect(error).toBeInstanceOf(BoxdError)
      const refusal = error as BoxdError
      expect(refusal.message).toMatch(/^NAME_INVALID: .+ Next step: .+$/s)
      expect(refusal.details.field).toBe("day")
      // The contract door reads it as an input refusal.
      expect(contractCodeOf(refusal.code)).toBe("INPUT_INVALID")
    }
  })
})

describe("the status read", () => {
  test("reaches boxd with --until for the day, and answers the reconciliation", async () => {
    const world = await startWorld({ cost: "real" })
    try {
      world.clock.now = new Date(2026, 10, 16, 12, 0, 0)
      const at = new Date(2026, 10, 15, 0, 0, 0)
      await world.bulk([
        {
          workId: "alpha",
          createdAt: at.toISOString(),
          labels: { product: "shop" },
          hours: { ...hours(), day, at: at.toISOString(), reading: { residentGiB: 3, load1: 0 } },
        },
      ])
      world.counter.fake.update((state) => {
        state.usage = {
          currency: "EUR",
          complete: true,
          total_cost_micro: 2_000_000,
          rates: { vcpu_hour_micro: 39000, ram_gib_hour_micro: 12000, disk_gib_hour_micro: 80 },
          machines: [{ id: "vm_bulk_alpha", cost_micro: 2_000_000 }],
        }
        state.billing = {
          currency: "EUR",
          balance_micro: 5_000_000,
          entries: [{ entry_id: "ba_1", kind: "usage_charge", amount_micro: -2_000_000, created_at: Math.floor(new Date(`${day}T23:45:00Z`).getTime() / 1000) }],
        }
      })
      const answer = await fleetStatus(world.services, statusInput({ view: "all", include: ["cost"], day }, world.clock.now), {
        tag: { callId: "reconcile", source: "boxd_status" },
        guestReads: false,
      })
      expect(answer.cost.reconcile?.lines).toEqual([
        { product: "shop", works: 1, estimate: 0.9024, metered: 2, difference: -1.0976 },
        { product: null, works: 0, estimate: 0, metered: 0, difference: 0 },
      ])
      expect(answer.cost.reconcile?.charged).toBe(2)
      expect(answer.cost.reconcile?.totals).toEqual({ estimate: 0.9024, metered: 2, difference: -1.0976, chargedDifference: 0 })
      const bounds = dayBounds(day)
      expect(world.counter.fake.calls()).toContain(`manage usage --since ${bounds.since} --until ${bounds.until} --json`)
      expect(world.counter.fake.calls()).toContain(`manage billing activity --since ${bounds.since} --until ${bounds.until} --all --json`)

      // The status tool takes the same call: include cost with a past day answers cost.reconcile.
      const handler = statusHandler({
        hostVersion: "2.4.5",
        problems: () => [],
        fleet: (input = {}) => fleetStatus(world.services, statusInput(input, world.clock.now), { tag: { callId: "status-door", source: "boxd_status" }, guestReads: false }),
        works: () => fleetStatus(world.services, { view: "all", limit: 300, include: [], order: "activity" }, { tag: { callId: "works-door", source: "status-command" }, guestReads: false }),
      })
      const door = (await handler.run({ include: ["cost"], day }, { unguardedAgents: async () => ({ ok: true, agents: [] }) } as unknown as MethodCall)) as {
        readonly state: string
        readonly asOf: string
        readonly cost: { readonly reconcile: unknown }
      }
      expect(door).toMatchObject({ state: "ok", asOf: answer.asOf, cost: { reconcile: answer.cost.reconcile } })
    } finally {
      await world.dispose()
    }
  })

  test("the status tool's cost include answers each work's ledger-counted hours on cost.works", async () => {
    const world = await startWorld({ cost: "real" })
    try {
      world.clock.now = new Date(2026, 10, 16, 12, 0, 0)
      const at = world.clock.now
      // Counted to the call's own clock, asleep since, so no interval accrues after the record's last change.
      await world.bulk([{ workId: "metered", status: "hibernated", createdAt: at.toISOString(), hours: { ...hours(), day: localDay(at), at: at.toISOString(), phase: "asleep" } }])
      await world.watcher.tick()
      const handler = statusHandler({
        hostVersion: "2.4.5",
        problems: () => [],
        fleet: (input = {}) => fleetStatus(world.services, statusInput(input, world.clock.now), { tag: { callId: "status-door", source: "boxd_status" }, guestReads: false }),
        works: () => fleetStatus(world.services, { view: "all", limit: 300, include: [], order: "activity" }, { tag: { callId: "works-door", source: "status-command" }, guestReads: false }),
      })
      const answer = (await handler.run({ include: ["cost"] }, { unguardedAgents: async () => ({ ok: true, agents: [] }) } as unknown as MethodCall)) as {
        readonly cost: { readonly works: ReadonlyArray<{ readonly workId: string; readonly hours: unknown }> }
      }
      // The documented per-work hours, on the row beside the money figures.
      expect(answer.cost.works?.[0]).toMatchObject({
        workId: "metered",
        hours: {
          seconds: { existed: 86_400, running: 86_400, asleep: 0 },
          estimate: { amount: 0.9024, currency: "EUR", ratesSource: "usage" },
        },
      })
      // The register's own check of a handler's answer, as it runs over RPC: a row without its hours fails here, whether
      // the value went missing from `cost.works` or from the COST schema's required keys.
      const checked = checkOutput("x-boxd/status-cost", answer, handler.output)
      expect(checked.ok, checked.ok ? "" : checked.problems.join("; ")).toBe(true)
    } finally {
      await world.dispose()
    }
  })
})
