// `boxd_status` by label: the watcher's snapshot alone answers awake, busy, asleep, open, cost per hour and today's
// running hours for each product, role, feature or task; today's cost comes from the ledger, closed works included;
// `where` narrows the count, and the group cost follows the fleet's own figure, including its split of a shared machine.
import { afterEach, describe, expect, test } from "bun:test"
import { figures, labelGroups } from "../../src/cost/fleet.js"
import { PUBLIC_RATES } from "../../src/cost/rates.js"
import { machineRuns } from "../../src/fleet/machines.js"
import { fleetStatus, statusInput } from "../../src/fleet/status.js"
import { localDay } from "../../src/ledger/hours.js"
import type { MachineId, WorkSnapshot } from "../../src/ports.js"
import type { EnsureResult } from "../../src/results.js"
import { T0, work } from "../support/cost-fakes.js"
import { startWorld as baseStartWorld, type World } from "../support/fleet-world.js"
const startWorld = (input: Parameters<typeof baseStartWorld>[0] = {}) =>
  baseStartWorld({ ...input, options: { spendCeiling: { machineHours: 1000 }, ...(input.options ?? {}) } })

const EUR = PUBLIC_RATES.EUR
const tag = { callId: "status-labels", source: "boxd_status" } as const
const call = () => ({ sessionID: "ses_coordinator", agent: "build", messageID: "msg_1", id: "call_relabel", signal: new AbortController().signal, via: "rpc" as const })

const hoursToday = (seconds: number) => ({
  existedSeconds: seconds,
  runningSeconds: seconds,
  asleepSeconds: 0,
  todayExistedSeconds: seconds,
  todayRunningSeconds: seconds,
  todayAsleepSeconds: 0,
  cost: 0,
  todayCost: 0,
  currency: "EUR",
  ratesSource: "usage" as const,
  day: localDay(T0),
  phase: "idle" as const,
  at: T0.toISOString(),
})

/** Counters for `day` alone, costing `todayCost` that day and at rest when read. */
const metered = (day: Date, todayCost: number) => ({
  existedSeconds: 3_600,
  runningSeconds: 3_600,
  asleepSeconds: 0,
  todayExistedSeconds: 3_600,
  todayRunningSeconds: 3_600,
  todayAsleepSeconds: 0,
  cost: todayCost,
  todayCost,
  currency: "EUR",
  ratesSource: "usage" as const,
  day: localDay(day),
  phase: "idle" as const,
  at: day.toISOString(),
})

/** Two products, one unlabelled work, one asleep work and two slot works on one shared machine. */
const fleet = (): WorkSnapshot[] => [
  work("lane", { labels: { product: "alpha", role: "lane" }, phase: "busy", hours: hoursToday(1_800) }),
  work("idle", { labels: { product: "alpha", role: "lane" }, phase: "idle", hours: hoursToday(900) }),
  work("sleep", { labels: { product: "beta", role: "review" }, phase: "asleep" }),
  work("slot-a", { labels: { product: "alpha", role: "lane" }, phase: "idle", machineId: "vm_shared" as MachineId }),
  work("slot-b", { labels: { product: "alpha", role: "review" }, phase: "busy", machineId: "vm_shared" as MachineId }),
  work("plain", { phase: "idle" }),
]

describe("labelGroups", () => {
  test("between them the groups carry every work, with a shared machine counted as the fleet counts it", () => {
    const works = fleet()
    const answer = labelGroups(works, [], EUR, "product", undefined, T0)
    expect(answer.by).toBe("product")
    expect(answer.groups.map(({ label, awake, busy, asleep, open, hours }) => ({ label, awake, busy, asleep, open, hours }))).toEqual([
      { label: "alpha", awake: 4, busy: 2, asleep: 0, open: 4, hours: 0.75 },
      { label: "beta", awake: 0, busy: 0, asleep: 1, open: 1, hours: 0 },
      { label: "unlabelled", awake: 1, busy: 0, asleep: 0, open: 1, hours: 0 },
    ])
    // The groups use the fleet's own per-work figures, so a shared machine is counted as the fleet counts it.
    expect(answer.groups.reduce((sum, group) => sum + group.perHour, 0)).toBeCloseTo(figures(works, EUR).perHour, 4)
    expect(answer.perHour).toBeCloseTo(figures(works, EUR).perHour, 4)
  })

  test("where narrows every count to works that carry those labels", () => {
    const answer = labelGroups(fleet(), [], EUR, "product", { role: "lane" }, T0)
    expect(answer.where).toEqual({ role: "lane" })
    expect(answer.groups.map(({ label, awake, busy, asleep, open, hours }) => ({ label, awake, busy, asleep, open, hours }))).toEqual([
      { label: "alpha", awake: 3, busy: 1, asleep: 0, open: 3, hours: 0.75 },
    ])
  })

  test("a role or feature groups the same way", () => {
    const roles = labelGroups(fleet(), [], EUR, "role", undefined, T0)
    expect(roles.groups.map((group) => [group.label, group.open])).toEqual([
      ["lane", 3],
      ["review", 2],
      ["unlabelled", 1],
    ])
  })
})

describe("todayCost", () => {
  test("adds today's ledger estimate, a work closed today, and nothing from an earlier day", async () => {
    const world = await startWorld({ cost: "real" })
    try {
      const at = world.clock.now
      const yesterday = new Date(at.getTime() - 24 * 60 * 60_000)
      await world.bulk([
        { workId: "lane", labels: { product: "alpha", role: "lane" }, hours: metered(at, 0.3) },
        { workId: "plain" },
        { workId: "old", labels: { product: "beta", role: "lane" }, hours: metered(yesterday, 7) },
        { workId: "closed", labels: { product: "gamma", role: "review" }, hours: metered(at, 0.2) },
      ])
      await world.record("old", (record) => ({ ...record, state: "closed", closed: { at: yesterday.toISOString(), how: "dropped" } }))
      await world.record("closed", (record) => ({ ...record, state: "closed", closed: { at: at.toISOString(), how: "dropped" } }))
      await world.watcher.tick()
      const answer = await fleetStatus(world.services, statusInput({ by: "product" }), { tag, guestReads: false })
      const groups = answer.labelGroups?.groups ?? []
      // `old` carries yesterday's counters: it adds nothing to today, so beta is not a group.
      expect(groups.map(({ label, open, todayCost }) => ({ label, open, todayCost }))).toEqual([
        { label: "alpha", open: 1, todayCost: 0.3 },
        { label: "gamma", open: 0, todayCost: 0.2 },
        { label: "unlabelled", open: 1, todayCost: 0 },
      ])
      // The ledger's own today estimate counts the same records, closed works included.
      expect(answer.cost.hours.today.estimate.amount).toBe(0.5)
      expect(groups.reduce((sum, group) => sum + group.todayCost, 0)).toBe(answer.cost.hours.today.estimate.amount)
      // where narrows today's cost as it narrows the count; the closed yesterday work still adds nothing.
      const narrowed = await fleetStatus(world.services, statusInput({ by: "product", where: { role: "lane" } }), { tag, guestReads: false })
      expect((narrowed.labelGroups?.groups ?? []).map(({ label, open, todayCost }) => ({ label, open, todayCost }))).toEqual([{ label: "alpha", open: 1, todayCost: 0.3 }])
    } finally {
      await world.dispose()
    }
  })

  test("rounds each group to cents, and the largest group, not the first, takes the remainder so the groups add up to the day's estimate", async () => {
    const world = await startWorld({ cost: "real" })
    try {
      const at = world.clock.now
      await world.bulk([
        { workId: "a", labels: { product: "alpha" }, hours: metered(at, 0.004) },
        { workId: "b", labels: { product: "beta" }, hours: metered(at, 0.004) },
        { workId: "c", labels: { product: "gamma" }, hours: metered(at, 0.0045) },
      ])
      await world.watcher.tick()
      const answer = await fleetStatus(world.services, statusInput({ by: "product" }), { tag, guestReads: false })
      const groups = answer.labelGroups?.groups ?? []
      // Each rounds to zero; the day is 0.0125, so one cent remains and belongs to gamma, the largest, not alpha, the first.
      expect(groups.map(({ label, todayCost }) => [label, todayCost])).toEqual([
        ["alpha", 0],
        ["beta", 0],
        ["gamma", 0.01],
      ])
      expect(groups.reduce((sum, group) => sum + group.todayCost, 0)).toBe(Math.round(answer.cost.hours.today.estimate.amount * 100) / 100)
    } finally {
      await world.dispose()
    }
  })
})

describe("boxd_status by label", () => {
  let world: World | undefined
  afterEach(async () => {
    await world?.dispose()
    world = undefined
  })

  test("answers labelGroups from the watcher's snapshot", async () => {
    world = await startWorld()
    await world.bulk([
      { workId: "a", labels: { product: "alpha", role: "lane" }, run: { outcome: "completed", at: "2026-11-16T10:00:01.000Z" } },
      { workId: "b", labels: { product: "beta", role: "review" }, status: "hibernated" },
    ])
    await world.watcher.tick()
    const answer = await fleetStatus(world.services, statusInput({ by: "product" }), { tag, guestReads: false })
    expect(answer.labelGroups).toMatchObject({ by: "product", perHour: expect.any(Number) })
    expect(answer.labelGroups?.groups.map((group) => [group.label, group.awake, group.asleep, group.open])).toEqual([
      ["alpha", 1, 0, 1],
      ["beta", 0, 1, 1],
    ])
  })

  test("a relabel without a wake moves the work out of unlabelled", async () => {
    world = await startWorld()
    await world.bulk([{ workId: "sleepy", status: "hibernated" }])
    await world.watcher.tick()
    const before = await fleetStatus(world.services, statusInput({ by: "product" }), { tag, guestReads: false })
    expect(before.labelGroups?.groups.map((group) => group.label)).toEqual(["unlabelled"])

    const result = (await machineRuns(world.services, { intervalMs: 50 }).boxd_ensure({ workId: "sleepy", labels: { product: "alpha", role: "lane" } }, call())) as EnsureResult
    expect(result).toMatchObject({ state: "asleep", relabelled: true })

    await world.watcher.tick()
    const after = await fleetStatus(world.services, statusInput({ by: "product" }), { tag, guestReads: false })
    expect(after.labelGroups?.groups.map(({ label, awake, busy, asleep, open }) => ({ label, awake, busy, asleep, open }))).toEqual([
      { label: "alpha", awake: 0, busy: 0, asleep: 1, open: 1 },
    ])
  })

  test("refuses a bad by or where before anything runs", () => {
    expect(() => statusInput({ by: "owner" })).toThrow("NAME_INVALID")
    expect(() => statusInput({ where: { role: "lane" } })).toThrow("NAME_INVALID")
    expect(() => statusInput({ by: "product", where: { team: "lead" } })).toThrow("NAME_INVALID")
    expect(() => statusInput({ by: "product", where: { role: "not a label" } })).toThrow("NAME_INVALID")
  })
})
