// `boxd_status` by label: the watcher's snapshot alone answers awake, busy, asleep, open, cost per hour and today's
// running hours for each product, role, feature or task; `where` narrows the count, and the group cost follows the
// fleet's own figure, including its split of a shared machine.
import { afterEach, describe, expect, test } from "bun:test"
import { figures, labelGroups } from "../../src/cost/fleet.js"
import { PUBLIC_RATES } from "../../src/cost/rates.js"
import { machineRuns } from "../../src/fleet/machines.js"
import { fleetStatus, statusInput } from "../../src/fleet/status.js"
import { localDay } from "../../src/ledger/hours.js"
import type { MachineId, WorkSnapshot } from "../../src/ports.js"
import type { EnsureResult } from "../../src/results.js"
import { T0, work } from "../support/cost-fakes.js"
import { startWorld, type World } from "../support/fleet-world.js"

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
    const answer = labelGroups(works, EUR, "product", undefined, T0)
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
    const answer = labelGroups(fleet(), EUR, "product", { role: "lane" }, T0)
    expect(answer.where).toEqual({ role: "lane" })
    expect(answer.groups.map(({ label, awake, busy, asleep, open, hours }) => ({ label, awake, busy, asleep, open, hours }))).toEqual([
      { label: "alpha", awake: 3, busy: 1, asleep: 0, open: 3, hours: 0.75 },
    ])
  })

  test("a role or feature groups the same way", () => {
    const roles = labelGroups(fleet(), EUR, "role", undefined, T0)
    expect(roles.groups.map((group) => [group.label, group.open])).toEqual([
      ["lane", 3],
      ["review", 2],
      ["unlabelled", 1],
    ])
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
