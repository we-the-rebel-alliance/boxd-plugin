// Package E's cost service (design §C.1, §C.4, §C.5): the per-hour estimate against hand-computed figures in EUR and
// USD, the selectors behind each cleanup suggestion, today's machine cost with boxd's lag, the budget, and the
// automation state by access.
import { afterEach, describe, expect, test } from "bun:test"
import { localMidnight } from "../../src/cost/index.js"
import { matches, suggestions } from "../../src/cost/fleet.js"
import { machineCounts } from "../../src/cost/machines.js"
import { perHour, PUBLIC_RATES } from "../../src/cost/rates.js"
import { automationState, consent } from "../../src/cost/shared.js"
import { BoxdError } from "../../src/errors.js"
import { localDay } from "../../src/ledger/hours.js"
import type { Phase } from "../../src/ledger/types.js"
import type { Usage } from "../../src/ports.js"
import { fakes, LEDGER_ID, minutesAgo, record, T0, work, type Fakes } from "../support/cost-fakes.js"

const EUR = PUBLIC_RATES.EUR
const USD = PUBLIC_RATES.USD
const tag = { callId: "t", source: "boxd_status" } as const
/** A work that ran `hours` before `at`, asleep since, so the counters do not move with the test clock. */
const ranHours = (hours: number, at = T0) => ({
  existedSeconds: hours * 3600,
  runningSeconds: hours * 3600,
  asleepSeconds: 0,
  todayExistedSeconds: hours * 3600,
  todayRunningSeconds: hours * 3600,
  todayAsleepSeconds: 0,
  cost: 0,
  todayCost: 0,
  currency: "EUR",
  ratesSource: "usage" as const,
  day: localDay(at),
  phase: "asleep" as const,
  at: at.toISOString(),
})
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

describe("the per-hour estimate (§C.1)", () => {
  test("an idle 4×16 work holding 3 GiB: RAM and disk only, about €0.038/h; hibernated, disk only, about 24 times less", () => {
    const reading = { residentGiB: 3, load1: 0 }
    expect(perHour("idle", "4x16", reading, EUR)).toBeCloseTo(3 * 0.012 + 20 * 0.00008, 10)
    expect(perHour("idle", "4x16", reading, EUR)).toBeCloseTo(0.0376, 10)
    expect(perHour("asleep", "4x16", reading, EUR)).toBeCloseTo(0.0016, 10)
    expect(perHour("idle", "4x16", reading, EUR) / perHour("asleep", "4x16", reading, EUR)).toBeCloseTo(23.5, 1)
  })

  test("the same figures in USD use the USD rates", () => {
    expect(perHour("idle", "4x16", { residentGiB: 3, load1: 0 }, USD)).toBeCloseTo(3 * 0.014 + 20 * 0.000096, 10)
    expect(perHour("asleep", "4x16", undefined, USD)).toBeCloseTo(20 * 0.000096, 10)
  })

  test("a busy work adds its active vCPUs, capped at the machine's", () => {
    expect(perHour("busy", "4x16", { residentGiB: 3, load1: 2.5 }, EUR)).toBeCloseTo(2.5 * 0.039 + 3 * 0.012 + 20 * 0.00008, 10)
    expect(perHour("busy", "1x4", { residentGiB: 2, load1: 3 }, EUR)).toBeCloseTo(1 * 0.039 + 2 * 0.012 + 20 * 0.00008, 10)
  })

  test("a running work with no reading yet counts 1 GiB; gone and closed cost nothing", () => {
    expect(perHour("ready", "2x8", undefined, EUR)).toBeCloseTo(0.012 + 0.0016, 10)
    for (const phase of ["gone", "closed"] as Phase[]) expect(perHour(phase, "2x8", undefined, EUR)).toBe(0)
  })

  test("the cost block: the fleet's estimate, the counts, today, and the basis it states", async () => {
    const f = make({ works: [work("a"), work("b", { phase: "busy", reading: { residentGiB: 4, load1: 2, at: T0.toISOString() } }), work("c", { phase: "asleep" }), work("d", { phase: "closed" })] })
    const block = await f.services.cost.block({ works: true, limit: 10 }, tag)
    const expected = 0.0376 + (2 * 0.039 + 4 * 0.012 + 0.0016) + 0.0016
    expect(block.currency).toBe("EUR")
    expect(block.perHour.estimate).toBeCloseTo(expected, 4)
    expect(block.perHour).toMatchObject({ running: 2, asleep: 1, ratesSource: "usage" })
    expect(block.perHour.basis).toContain("rates ×")
    expect(block.today).toEqual({ machines: 2, complete: true })
    expect(block.works?.map((row) => row.workId)).toEqual(["b", "a", "c"])
    expect(block.works?.[0]).toMatchObject({ model: null, perHour: expect.any(Number) })
  })

  test("today adds the unmetered last 25 minutes while boxd has not marked usage complete", async () => {
    const usage: Usage = { available: true, currency: "EUR", total: 5, estimated: true, complete: false, asOf: T0.toISOString(), rates: { ...EUR, source: "usage" }, machines: [] }
    const f = make({ works: [work("a")], usage })
    const block = await f.services.cost.block({ works: false, limit: 0 }, tag)
    expect(block.today.machines).toBe(Math.round((5 + 0.0376 * (25 / 60)) * 100) / 100)
    expect(block.today.complete).toBe(false)
    expect(block.works).toBeUndefined()
  })

  test("usage is read since local midnight, once per 10 minutes", async () => {
    const f = make({ works: [work("a")] })
    await f.services.cost.block({ works: false, limit: 0 }, tag)
    await f.services.cost.block({ works: false, limit: 0 }, tag)
    expect(f.calls.filter((call) => call.startsWith("usage"))).toEqual([`usage ${localMidnight(T0)}`])
    f.clock.now = new Date(T0.getTime() + 11 * 60_000)
    await f.services.cost.block({ works: false, limit: 0 }, tag)
    expect(f.calls.filter((call) => call.startsWith("usage"))).toHaveLength(2)
    expect(localMidnight(T0)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
  })

  test("a member: today's machine cost is null with boxd's reason, and the public rates are used and named as such", async () => {
    const f = make({ works: [work("a")], usage: { available: false, reason: "boxd's machine usage is for organisation owners and admins." } })
    const block = await f.services.cost.block({ works: true, limit: 5 }, tag)
    expect(block.today.machines).toBeNull()
    expect(block.today.unavailable).toContain("owners and admins")
    expect(block.perHour.ratesSource).toBe("public")
    expect(block.perHour.basis).toStartWith("boxd's public EUR rates (this sign-in cannot read the organisation's rates or its billing currency)")
    expect(block.works?.[0]?.machine).toBeNull()
  })

  test("today is boxd machine cost only: no model figure anywhere in the block (MEDIUM-4)", async () => {
    const f = make({ works: [work("a")] })
    const block = await f.services.cost.block({ works: true, limit: 5 }, tag)
    expect(Object.keys(block.today).sort()).toEqual(["complete", "machines"])
    expect(JSON.stringify(block.today)).not.toContain("model")
    expect(block.works?.[0]?.model).toBeNull()
  })

  test("per-work machine cost is matched by machine id", async () => {
    const usage: Usage = { available: true, currency: "USD", total: 1, estimated: false, complete: true, asOf: T0.toISOString(), rates: { ...USD, source: "usage" }, machines: [{ machineId: "vm_a" as never, cost: 0.42 }] }
    const f = make({ works: [work("a"), work("b")], records: [record("a"), record("b")], usage })
    const block = await f.services.cost.block({ works: true, limit: 5 }, tag)
    expect(block.currency).toBe("USD")
    // Since the oldest open work was created, so a work's whole life is counted.
    expect(f.calls).toContain(`usage ${record("a").createdAt.replace(/\.\d{3}Z$/, "Z")}`)
    expect(block.works?.find((row) => row.workId === "a")?.machine).toBe(0.42)
    expect(block.works?.find((row) => row.workId === "b")?.machine).toBeNull()
  })

  test("every cost.works row carries the machine-seconds the ledger counted and their estimate, with usage available", async () => {
    const hours = {
      existedSeconds: 7_200,
      runningSeconds: 3_600,
      asleepSeconds: 1_800,
      todayExistedSeconds: 1_800,
      todayRunningSeconds: 900,
      todayAsleepSeconds: 300,
      cost: 0.5,
      todayCost: 0.1,
      currency: "USD",
      ratesSource: "usage" as const,
      day: localDay(T0),
      phase: "asleep" as const,
      at: T0.toISOString(),
    }
    const usage: Usage = { available: true, currency: "USD", total: 1, estimated: false, complete: true, asOf: T0.toISOString(), rates: { ...USD, source: "usage" }, machines: [] }
    const f = make({ works: [work("a", { hours })], usage })
    const block = await f.services.cost.block({ works: true, limit: 5 }, tag)
    expect(block.works?.[0]?.hours).toEqual({
      seconds: { existed: 7_200, running: 3_600, asleep: 1_800 },
      estimate: { amount: 0.5, currency: "USD", ratesSource: "usage" },
    })
  })

  test("the row's hours show from the ledger alone when usage is unavailable, and read zero before the first phase change", async () => {
    const hours = {
      existedSeconds: 3_600,
      runningSeconds: 1_800,
      asleepSeconds: 600,
      todayExistedSeconds: 600,
      todayRunningSeconds: 300,
      todayAsleepSeconds: 100,
      cost: 0.25,
      todayCost: 0.05,
      currency: "EUR",
      ratesSource: "public" as const,
      day: localDay(T0),
      phase: "asleep" as const,
      at: T0.toISOString(),
    }
    const member: Usage = { available: false, reason: "boxd's machine usage is for organisation owners and admins." }
    const f = make({ works: [work("metered", { hours }), work("fresh")], usage: member })
    const block = await f.services.cost.block({ works: true, limit: 10 }, tag)
    expect(block.today.machines).toBeNull()
    expect(block.works?.find((row) => row.workId === "metered")?.hours).toEqual({
      seconds: { existed: 3_600, running: 1_800, asleep: 600 },
      estimate: { amount: 0.25, currency: "EUR", ratesSource: "public" },
    })
    // The snapshot's fakes carry no counters: the row still answers its shape, reading a work that has just started.
    expect(block.works?.find((row) => row.workId === "fresh")?.hours).toEqual({
      seconds: { existed: 0, running: 0, asleep: 0 },
      estimate: { amount: 0, currency: "EUR", ratesSource: "public" },
    })
  })

  test("two slot works on one shared machine are counted once, each with its share", async () => {
    const shared = "vm_shared" as never
    const usage: Usage = { available: true, currency: "EUR", total: 0.42, estimated: false, complete: true, asOf: T0.toISOString(), rates: { ...EUR, source: "usage" }, machines: [{ machineId: shared, cost: 0.42 }] }
    const f = make({
      works: [work("a", { machineId: shared }), work("b", { machineId: shared })],
      records: [record("a", { machineId: shared, machine: "oc-shared-team", slot: true }), record("b", { machineId: shared, machine: "oc-shared-team", slot: true })],
      usage,
    })
    const block = await f.services.cost.block({ works: true, limit: 10 }, tag)
    // One machine's estimate, not one per work, split across the works listed on it.
    expect(block.perHour.estimate).toBeCloseTo(perHour("idle", "4x16", { residentGiB: 3, load1: 0 }, EUR), 10)
    expect(block.perHour).toMatchObject({ running: 1, asleep: 0 })
    expect(block.works?.map((row) => row.machine)).toEqual([0.21, 0.21])
    expect(block.works?.reduce((sum, row) => sum + (row.machine ?? 0), 0)).toBeCloseTo(0.42, 10)
  })

  test("a shared machine with one asleep slot is one running machine, not a running and an asleep machine", async () => {
    const shared = "vm_shared" as never
    const f = make({ works: [work("a", { machineId: shared }), work("b", { machineId: shared, phase: "asleep" })] })
    const block = await f.services.cost.block({ works: false, limit: 0 }, tag)
    expect(block.perHour.estimate).toBeCloseTo(perHour("idle", "4x16", { residentGiB: 3, load1: 0 }, EUR), 10)
    expect(block.perHour).toMatchObject({ running: 1, asleep: 0 })
  })

  test("works without a machine id are not one shared machine", async () => {
    const f = make({ works: [work("a", { machineId: null }), work("b", { machineId: null })] })
    const block = await f.services.cost.block({ works: false, limit: 0 }, tag)
    expect(block.perHour.estimate).toBeCloseTo(2 * perHour("idle", "4x16", { residentGiB: 3, load1: 0 }, EUR), 10)
    expect(block.perHour).toMatchObject({ running: 2, asleep: 0 })
  })

  test("machine-seconds and their cost from the ledger: this ledger, today and since the oldest open work, with usage unavailable", async () => {
    const day = localDay(T0)
    const yesterday = minutesAgo(T0, 1_500)
    const hours = (
      existedSeconds: number,
      runningSeconds: number,
      asleepSeconds: number,
      todayExistedSeconds: number,
      todayRunningSeconds: number,
      todayAsleepSeconds: number,
      cost: number,
      todayCost: number,
      at: string,
      phase: Phase,
    ) => ({
      existedSeconds,
      runningSeconds,
      asleepSeconds,
      todayExistedSeconds,
      todayRunningSeconds,
      todayAsleepSeconds,
      cost,
      todayCost,
      currency: "EUR",
      ratesSource: "usage" as const,
      day: localDay(new Date(at)),
      phase,
      at,
    })
    const old = record("old", { createdAt: minutesAgo(T0, 300), hours: hours(7_200, 3_600, 1_800, 1_800, 900, 300, 3.5, 1.5, T0.toISOString(), "idle") })
    const young = record("young", { createdAt: minutesAgo(T0, 60), hours: hours(1_800, 900, 300, 600, 300, 100, 0.75, 0.25, T0.toISOString(), "idle") })
    const closed = record("closed", {
      state: "closed",
      closed: { at: yesterday, how: "dropped" },
      createdAt: yesterday,
      hours: hours(3_600, 1_800, 600, 0, 0, 0, 1, 0, yesterday, "closed"),
    })
    const f = make({ works: [work("old"), work("young")], records: [old, young, closed], usage: { available: false, reason: "boxd's machine usage is for organisation owners and admins." } })
    const block = await f.services.cost.block({ works: true, limit: 10 }, tag)

    // boxd's own figure keeps its reason; the ledger's seconds and estimate need no owner's sign-in.
    expect(block.today.machines).toBeNull()
    expect(block.hours).toEqual({
      ledger: {
        seconds: { existed: 7_200 + 1_800 + 3_600, running: 3_600 + 900 + 1_800, asleep: 1_800 + 300 + 600 },
        estimate: { amount: 5.25, currency: "EUR", ratesSource: "usage" },
      },
      today: {
        seconds: { existed: 1_800 + 600, running: 900 + 300, asleep: 300 + 100 },
        estimate: { amount: 1.75, currency: "EUR", ratesSource: "usage" },
      },
      since: {
        seconds: { existed: 7_200 + 1_800, running: 3_600 + 900, asleep: 1_800 + 300 },
        estimate: { amount: 4.25, currency: "EUR", ratesSource: "usage" },
      },
    })
    expect(day).toBe(localDay(T0))
  })
})

describe("the selectors and the cleanup suggestions (§C.4)", () => {
  const fleet = [
    work("fin", { phase: "idle", outcome: "completed", saved: "stale" }),
    work("fail", { phase: "idle", outcome: "failed", saved: "fresh" }),
    work("rdy", { phase: "ready", outcome: null, saved: "none" }),
    work("ask", { phase: "idle", outcome: "completed", needsInput: "permission" }),
    work("busy", { phase: "busy", outcome: null, saved: "stale" }),
    work("zz", { phase: "asleep", outcome: "completed", saved: "fresh" }),
    work("zu", { phase: "asleep", outcome: "aborted", saved: "none" }),
    work("done", { phase: "idle", outcome: "completed", saved: "fresh" }),
  ]
  const ids = (select: Parameters<typeof matches>[0]) => fleet.filter((item) => matches(select, item)).map((item) => item.workId)

  test("each selector matches exactly its table row", () => {
    expect(ids("idle")).toEqual(["fin", "fail", "rdy", "done"])
    expect(ids("finished")).toEqual(["fin", "fail", "done"])
    expect(ids("unsaved-finished")).toEqual(["fin", "ask", "zu"])
    expect(ids("saved-finished")).toEqual(["zz", "done"])
  })

  test("the suggestions: finished first, then the broader idle sleep, then the harvest, then the drop, each one call", () => {
    const actions = suggestions(fleet, EUR)
    expect(actions.map((action) => action.call)).toEqual([
      'boxd_sleep({ select: "finished" })',
      'boxd_sleep({ select: "idle" })',
      'boxd_harvest({ select: "unsaved-finished" })',
      'boxd_drop({ select: "saved-finished" })',
    ])
    const sleepFinished = actions.find((action) => action.select === "finished")!
    expect(sleepFinished.works).toBe(3)
    expect(sleepFinished.savesPerHour).toBeCloseTo(3 * 0.036, 4)
    expect(actions.find((action) => action.action === "drop")?.savesPerDay).toBeCloseTo((0.0016 + 0.0376) * 24, 3)
    expect(actions.find((action) => action.action === "harvest")?.why).toContain("drop needs a harvest")
  })

  test("no suggestion when nothing matches", () => {
    expect(suggestions([work("b", { phase: "busy", outcome: null })], EUR)).toEqual([])
  })
})

describe("the budget (§C.5)", () => {
  test("warn: reached is reported and nothing is refused", async () => {
    const f = make({ options: { budget: { daily: 1, action: "warn" } }, works: [work("a")] })
    expect(await f.services.cost.budget(tag)).toMatchObject({ daily: 1, today: 2, action: "warn", state: "reached" })
    await f.services.cost.assertBudget(tag)
  })

  test("refuse: BUDGET_REACHED with today, daily and currency", async () => {
    const f = make({ options: { budget: { daily: 1, action: "refuse" } }, works: [work("a")] })
    const error = await f.services.cost.assertBudget(tag).then(
      () => undefined,
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(BoxdError)
    expect((error as BoxdError).code).toBe("BUDGET_REACHED")
    expect((error as BoxdError).details).toEqual({ today: 2, daily: 1, currency: "EUR" })
  })

  test("the budget compares the unrounded figure: 4.9983 of 5.00 is not reached, though it shows as 5.00", async () => {
    const usage: Usage = { available: true, currency: "USD", total: 4.98, estimated: true, complete: false, asOf: T0.toISOString(), rates: { ...USD, source: "usage" }, machines: [] }
    const f = make({ options: { budget: { daily: 5, action: "refuse" } }, works: [work("a")], usage })
    const state = await f.services.cost.budget(tag)
    expect(state).toMatchObject({ state: "ok", today: 5, daily: 5 })
    await f.services.cost.assertBudget(tag)
    f.usage = { ...usage, total: 4.99 }
    f.clock.now = new Date(T0.getTime() + 11 * 60_000)
    const error = (await f.services.cost.assertBudget(tag).catch((caught: unknown) => caught)) as BoxdError
    expect(error.code).toBe("BUDGET_REACHED")
    expect(error.what).toContain("Today's machine cost (boxd's estimate), USD 5.01, has reached the budget's daily limit of USD 5.00")
  })

  test("refuse below the limit passes", async () => {
    const f = make({ options: { budget: { daily: 10, action: "refuse" } } })
    expect((await f.services.cost.budget(tag))?.state).toBe("ok")
    await f.services.cost.assertBudget(tag)
  })

  test("a member cannot measure it: unknown, and refuse acts as warn", async () => {
    const f = make({ options: { budget: { daily: 1, action: "refuse" } }, usage: { available: false, reason: "owners and admins" } })
    expect(await f.services.cost.budget(tag)).toMatchObject({ state: "unknown", today: null })
    await f.services.cost.assertBudget(tag)
  })

  test("no budget option: no budget block and no refusal", async () => {
    const f = make()
    expect(await f.services.cost.budget(tag)).toBeUndefined()
    await f.services.cost.assertBudget(tag)
    await f.services.cost.assertCreateBudget(tag)
    expect(f.calls).toEqual([])
  })

  test("machine-hours alone: reached, refused with the hours and the cap, and no usage read", async () => {
    const f = make({ options: { budget: { machineHours: 2, action: "refuse" } }, records: [record("a", { hours: ranHours(3) })] })
    expect(await f.services.cost.budget(tag)).toEqual({
      today: null,
      machineHours: { today: 3, cap: 2 },
      action: "refuse",
      state: "reached",
    })
    expect(f.calls.filter((call) => call.startsWith("usage"))).toEqual([])
    const error = (await f.services.cost.assertBudget(tag).catch((caught: unknown) => caught)) as BoxdError
    expect(error.code).toBe("BUDGET_REACHED")
    expect(error.what).toContain("Today's machine-hours, 3.00 h, have reached the budget's limit of 2.00 h")
    expect(error.details).toEqual({ machineHours: { today: 3, cap: 2 } })
  })

  test("a member with usage unavailable is still refused at the machine-hours cap", async () => {
    const f = make({
      options: { budget: { daily: 50, machineHours: 2, action: "refuse" } },
      usage: { available: false, reason: "owners and admins" },
      records: [record("a", { hours: ranHours(3) })],
    })
    expect(await f.services.cost.budget(tag)).toMatchObject({ today: null, machineHours: { today: 3, cap: 2 }, state: "reached" })
    const error = (await f.services.cost.assertBudget(tag).catch((caught: unknown) => caught)) as BoxdError
    expect(error.code).toBe("BUDGET_REACHED")
    expect(error.details).toEqual({ machineHours: { today: 3, cap: 2 } })
  })

  test("machine-hours below the cap pass, and yesterday's hours do not count", async () => {
    const yesterday = new Date(T0)
    yesterday.setDate(yesterday.getDate() - 1)
    const f = make({
      options: { budget: { machineHours: 1, action: "refuse" } },
      records: [record("a", { hours: ranHours(2, yesterday) }), record("b", { hours: ranHours(0.5) })],
    })
    expect(await f.services.cost.budget(tag)).toMatchObject({ machineHours: { today: 0.5, cap: 1 }, state: "ok" })
    await f.services.cost.assertBudget(tag)
  })

  test("machine-hours with warn report reached and refuse nothing", async () => {
    const f = make({ options: { budget: { machineHours: 1, action: "warn" } }, records: [record("a", { hours: ranHours(2) })] })
    expect(await f.services.cost.budget(tag)).toMatchObject({ machineHours: { today: 2, cap: 1 }, action: "warn", state: "reached" })
    await f.services.cost.assertBudget(tag)
  })

  test("a work closed on an earlier day adds nothing to today's hours", async () => {
    const startedAt = new Date(T0.getTime() - 37 * 60 * 60_000)
    const closedAt = new Date(T0.getTime() - 25 * 60 * 60_000)
    const f = make({
      options: { budget: { machineHours: 2, action: "refuse" } },
      // No closed event: the record's own close stops the counters, and they belong to the closing day.
      records: [
        record("old", {
          state: "closed",
          closed: { at: closedAt.toISOString(), how: "dropped" },
          hours: { existedSeconds: 0, runningSeconds: 0, asleepSeconds: 0, todayExistedSeconds: 0, todayRunningSeconds: 0, todayAsleepSeconds: 0, cost: 0, todayCost: 0, currency: "EUR", ratesSource: "usage", day: localDay(startedAt), phase: "busy", at: startedAt.toISOString() },
        }),
      ],
    })
    expect(await f.services.cost.budget(tag)).toMatchObject({ machineHours: { today: 0, cap: 2 }, state: "ok" })
    await f.services.cost.assertBudget(tag)
  })

  test("the day boundary splits a running interval at local midnight", async () => {
    const before = new Date(2026, 10, 16, 23, 30)
    const after = new Date(2026, 10, 17, 0, 30)
    const f = make({
      options: { budget: { machineHours: 0.75, action: "refuse" } },
      records: [
        record("a", {
          hours: { existedSeconds: 0, runningSeconds: 0, asleepSeconds: 0, todayExistedSeconds: 0, todayRunningSeconds: 0, todayAsleepSeconds: 0, cost: 0, todayCost: 0, currency: "EUR", ratesSource: "usage", day: localDay(before), phase: "idle", at: before.toISOString() },
        }),
      ],
    })
    f.clock.now = after
    expect(await f.services.cost.budget(tag)).toMatchObject({ machineHours: { today: 0.5, cap: 0.75 }, state: "ok" })
    await f.services.cost.assertBudget(tag)
    f.clock.now = new Date(2026, 10, 17, 1, 30)
    expect(await f.services.cost.budget(tag)).toMatchObject({ machineHours: { today: 1.5, cap: 0.75 }, state: "reached" })
    await expect(f.services.cost.assertBudget(tag)).rejects.toMatchObject({ code: "BUDGET_REACHED" })
  })

  test("budget.machines: below the cap passes, at and above it are reached, warn never refuses, refuse always does", async () => {
    const state = async (cap: number, action: "warn" | "refuse") => {
      const f = make({ options: { budget: { machines: cap, action } }, works: [work("a"), work("b")] })
      const listing = await f.services.boxd.list({ maxAgeMs: 0 }, { call: tag })
      return { f, listing, budget: await f.services.cost.budget(tag, { listing }) }
    }
    const below = await state(3, "refuse")
    expect(below.budget).toEqual({ today: null, machines: { inUse: 2, limit: 3 }, action: "refuse", state: "ok" })
    await below.f.services.cost.assertCreateBudget(tag, { listing: below.listing })
    for (const action of ["warn", "refuse"] as const) {
      const at = await state(2, action)
      expect(at.budget).toEqual({ today: null, machines: { inUse: 2, limit: 2 }, action, state: "reached" })
      const above = await state(1, action)
      expect(above.budget).toEqual({ today: null, machines: { inUse: 2, limit: 1 }, action, state: "reached" })
      if (action === "warn") {
        await at.f.services.cost.assertCreateBudget(tag, { listing: at.listing })
        await above.f.services.cost.assertCreateBudget(tag, { listing: above.listing })
      } else {
        expect((await at.f.services.cost.assertCreateBudget(tag, { listing: at.listing }).catch((error: unknown) => error)) as BoxdError).toMatchObject({
          code: "BUDGET_REACHED",
          details: { scope: "machines", inUse: 2, cap: 2 },
        })
        expect((await above.f.services.cost.assertCreateBudget(tag, { listing: above.listing }).catch((error: unknown) => error)) as BoxdError).toMatchObject({
          code: "BUDGET_REACHED",
          details: { scope: "machines", inUse: 2, cap: 1 },
        })
      }
    }
  })

  test("budget.orgMachines counts every machine, including another ledger's, and leaves budget.machines out", async () => {
    const f = make({ options: { budget: { orgMachines: 3, action: "refuse" } }, works: [work("a"), work("b"), work("other")] })
    f.labels.set("oc-other", { ledger: "another" })
    const listing = await f.services.boxd.list({ maxAgeMs: 0 }, { call: tag })
    expect(await f.services.cost.budget(tag, { listing })).toEqual({ today: null, orgMachines: { inUse: 3, limit: 3 }, action: "refuse", state: "reached" })
    expect((await f.services.cost.assertCreateBudget(tag, { listing }).catch((error: unknown) => error)) as BoxdError).toMatchObject({
      code: "BUDGET_REACHED",
      details: { scope: "orgMachines", inUse: 3, cap: 3 },
    })
    for (const [cap, expected] of [[4, "ok"], [2, "reached"]] as const) {
      const other = make({ options: { budget: { orgMachines: cap, action: "warn" } }, works: [work("a"), work("b"), work("other")] })
      other.labels.set("oc-other", { ledger: "another" })
      const rows = await other.services.boxd.list({ maxAgeMs: 0 }, { call: tag })
      expect(await other.services.cost.budget(tag, { listing: rows })).toEqual({ today: null, orgMachines: { inUse: 3, limit: cap }, action: "warn", state: expected })
    }
  })

  test("the ledger count includes its own machines without the ledger label, by name or by id", async () => {
    const f = make({ options: { budget: { machines: 2, action: "refuse" } }, works: [work("old"), work("new")], records: [record("old"), record("new")] })
    f.labels.set("oc-old", {})
    const listing = await f.services.boxd.list({ maxAgeMs: 0 }, { call: tag })
    expect(machineCounts(listing, LEDGER_ID, [record("old"), record("new")])).toEqual({ ledger: 2, org: 2 })
    expect(await f.services.cost.budget(tag, { listing })).toEqual({ today: null, machines: { inUse: 2, limit: 2 }, action: "refuse", state: "reached" })
    expect((await f.services.cost.assertCreateBudget(tag, { listing }).catch((error: unknown) => error)) as BoxdError).toMatchObject({
      code: "BUDGET_REACHED",
      details: { scope: "machines", inUse: 2, cap: 2 },
    })

    // A record's machine id still counts after a rename, even when the listing carries the id and the old name does not.
    const renamed = { ...listing, machines: listing.machines.map((machine) => (machine.name === "oc-old" ? { ...machine, id: "vm_old" as never, name: "oc-renamed" } : machine)) }
    expect(await f.services.cost.budget(tag, { listing: renamed })).toMatchObject({ machines: { inUse: 2, limit: 2 }, state: "reached" })

    const room = make({ options: { budget: { machines: 3, action: "refuse" } }, works: [work("old"), work("new")], records: [record("old"), record("new")] })
    room.labels.set("oc-old", {})
    await room.services.cost.assertCreateBudget(tag, { listing })
  })

  test("a create the listing cannot show counts: a pending record and an in-flight create each add one", async () => {
    const pending = record("pending", { machineId: null, pendingCreate: { at: T0.toISOString(), image: "oc-golden-2.4.4-4x16" } })
    const f = make({ options: { budget: { machines: 2, action: "refuse" } }, works: [work("a")], records: [pending] })
    const listing = await f.services.boxd.list({ maxAgeMs: 0 }, { call: tag })
    expect(await f.services.cost.budget(tag, { listing })).toEqual({ today: null, machines: { inUse: 2, limit: 2 }, action: "refuse", state: "reached" })
    expect((await f.services.cost.assertCreateBudget(tag, { listing }).catch((error: unknown) => error)) as BoxdError).toMatchObject({
      code: "BUDGET_REACHED",
      details: { scope: "machines", inUse: 2, cap: 2 },
    })

    const flying = make({ options: { budget: { orgMachines: 1, action: "refuse" } } })
    expect((await flying.services.cost.assertCreateBudget(tag, { inFlight: 1 }).catch((error: unknown) => error)) as BoxdError).toMatchObject({
      code: "BUDGET_REACHED",
      details: { scope: "orgMachines", inUse: 1, cap: 1 },
    })

    // A claim boxd refused as a region the organisation has not enabled made no machine, so it adds none.
    const refused = record("refused", { machineId: null, pendingCreate: { at: T0.toISOString(), image: "oc-golden-2.4.4-4x16", refused: { at: T0.toISOString(), why: "region-not-enabled" } } })
    expect(machineCounts({ takenAt: Date.now(), fresh: true, machines: [] }, LEDGER_ID, [refused])).toEqual({ ledger: 0, org: 0 })
  })

  test("a machine budget shows its figures without reading usage, and a wake is not refused by a machine cap", async () => {
    const f = make({ options: { budget: { machines: 2, orgMachines: 3, action: "warn" } }, works: [work("a"), work("b")] })
    f.labels.set("oc-b", { ledger: "another" })
    expect(await f.services.cost.budget(tag)).toEqual({
      today: null,
      machines: { inUse: 1, limit: 2 },
      orgMachines: { inUse: 2, limit: 3 },
      action: "warn",
      state: "ok",
    })
    expect(f.calls.some((call) => call.startsWith("usage"))).toBe(false)
    // assertBudget is the wake/run check: a reached machine cap does not refuse a machine that already exists.
    const atCap = make({ options: { budget: { machines: 1, action: "refuse" } }, works: [work("a")] })
    await atCap.services.cost.assertBudget(tag)
  })
})

describe("the automation state (§C.3, M-2)", () => {
  test("auto: on at all, off (access) otherwise; on is consent at every level; off is off", () => {
    expect(consent({ access: "all", automation: "auto" })).toBe("on")
    expect(consent({ access: "ask-changes", automation: "auto" })).toBe("off (access)")
    expect(consent({ access: "read-only", automation: "auto" })).toBe("off (access)")
    expect(consent({ access: "all", automation: "on" })).toBe("on")
    expect(consent({ access: "ask-changes", automation: "on" })).toBe("on (consent)")
    expect(consent({ access: "read-only", automation: "on" })).toBe("on (consent)")
    expect(consent({ access: "all", automation: "off" })).toBe("off")
  })

  test("not-owner when another process holds automation.lock; off stays off", () => {
    expect(automationState({ access: "all", automation: "auto" }, { owner: "not-owner" })).toBe("not-owner")
    expect(automationState({ access: "read-only", automation: "auto" }, { owner: "not-owner" })).toBe("off (access)")
    expect(automationState({ access: "all", automation: "auto" }, { owner: "owner" })).toBe("on")
  })

  test("the port answers it", () => {
    expect(make({ options: { access: "ask-changes" } }).services.cost.automation()).toBe("off (access)")
    expect(make({ options: { access: "ask-changes", automation: "on" } }).services.cost.automation()).toBe("on (consent)")
  })
})
