// #226: the status RPC takes view and limit, and answers the works with their labels and phase. The fleet read has
// built them since v0.1.0; only the input schema refused the call. Each assertion goes through the handler and the
// fleet read, so a works answer that drops the labels, the phase or more fails here.
import { afterEach, describe, expect, test } from "bun:test"
import type { MethodCall } from "@we-the-rebel-alliance/plugin-contract/register"
import { fleetStatus, statusInput } from "../../src/fleet/status.js"
import { statusHandler, type StatusDeps } from "../../src/handlers/status.js"
import { STATUS_INPUT } from "../../src/handlers/schemas.js"
import { LIST_MAX_ITEMS } from "../../src/ports.js"
import { startWorld, type World } from "../support/fleet-world.js"

let world: World | undefined
afterEach(async () => {
  await world?.dispose()
  world = undefined
})

const call = { unguardedAgents: async () => ({ ok: true, agents: [] }) } as unknown as MethodCall

/** The handler as `setup` wires it: one fleet read per call, no guest reads, and the works list snapshot. */
const handler = (w: World): StatusDeps => ({
  hostVersion: "2.4.1",
  problems: () => [],
  fleet: (input = {}) => fleetStatus(w.services, statusInput(input, w.clock.now), { tag: { callId: "status-door", source: "boxd_status" }, guestReads: false }),
  works: () => fleetStatus(w.services, { view: "all", limit: LIST_MAX_ITEMS, include: [], order: "activity" }, { tag: { callId: "works-door", source: "status-command" }, guestReads: false }),
})

/** Two open works with their labels, busy by their record: a prompt with no run yet. */
async function twoWorks(): Promise<World> {
  const w = await startWorld()
  await w.bulk([
    { workId: "a-lane", labels: { product: "checkout", role: "lane", feature: "boxd-plugin/59", task: "boxd-plugin/226" } },
    { workId: "b-review", labels: { product: "checkout", role: "review", feature: "boxd-plugin/59", task: "boxd-plugin/227" } },
  ])
  return w
}

describe("status's view and limit", () => {
  test("the input schema lists view and limit with their bounds", () => {
    const properties = (STATUS_INPUT as { properties: Record<string, { enum?: readonly string[]; minimum?: number; maximum?: number }> }).properties
    expect(properties.view?.enum).toEqual(["attention", "all", "counts"])
    expect(properties.limit).toMatchObject({ minimum: 1, maximum: LIST_MAX_ITEMS })
    // The fleet check accepts the same values, so a call the schema lets through is never refused later for its view.
    expect(statusInput({ view: "all", limit: LIST_MAX_ITEMS })).toMatchObject({ view: "all", limit: LIST_MAX_ITEMS })
  })

  test("view all answers every open work with its labels and phase, and more when limit cuts the list", async () => {
    world = await twoWorks()
    const all = (await statusHandler(handler(world)).run({ view: "all", limit: 300 }, call)) as {
      readonly state: string
      readonly trust: string
      readonly counts: Record<string, number>
      readonly works: ReadonlyArray<{ workId: string; labels?: Record<string, string>; phase: string; region: string }>
      readonly more: number
    }
    expect(all).toMatchObject({ state: "ok", trust: "untrusted", counts: { busy: 2 }, more: 0 })
    expect(all.works.map(({ workId, labels, phase, region }) => ({ workId, labels, phase, region }))).toEqual([
      { workId: "a-lane", labels: { product: "checkout", role: "lane", feature: "boxd-plugin/59", task: "boxd-plugin/226" }, phase: "busy", region: "fra" },
      { workId: "b-review", labels: { product: "checkout", role: "review", feature: "boxd-plugin/59", task: "boxd-plugin/227" }, phase: "busy", region: "fra" },
    ])
    const one = (await statusHandler(handler(world)).run({ view: "all", limit: 1 }, call)) as { readonly works: ReadonlyArray<{ workId: string }>; readonly more: number }
    expect(one.works.map((work) => work.workId)).toEqual(["a-lane"])
    expect(one.more).toBe(1)
  })

  test("view attention answers its own items with why and next, and view counts answers only the figures", async () => {
    world = await twoWorks()
    // a-lane's run completed and it is not saved: it needs a harvest, which is what attention reports.
    await world.record("a-lane", (record) => ({ ...record, run: { outcome: "completed", at: world!.clock.now.toISOString() } }))
    const attention = (await statusHandler(handler(world)).run({ view: "attention" }, call)) as {
      readonly attention: ReadonlyArray<{ workId: string; labels?: Record<string, string>; why: string; next: string }>
      readonly more: number
    }
    expect(attention).toMatchObject({
      more: 0,
      attention: [
        expect.objectContaining({
          workId: "a-lane",
          labels: { product: "checkout", role: "lane", feature: "boxd-plugin/59", task: "boxd-plugin/226" },
          why: "idle-unsaved",
          next: 'boxd_harvest({ workId: "a-lane" })',
        }),
      ],
    })
    const counts = (await statusHandler(handler(world)).run({ view: "counts" }, call)) as Record<string, unknown>
    expect(counts).toMatchObject({ state: "ok", counts: { busy: 1, idle: 1 }, more: 0, trust: "untrusted" })
    expect(counts.works).toBeUndefined()
    expect(counts.attention).toBeUndefined()
  })

  test("view attention answers the folded groups, so many works sharing a reason never look like none", async () => {
    world = await startWorld()
    const workIds = ["fold-a", "fold-b", "fold-c", "fold-d", "fold-e"]
    await world.bulk(workIds.map((workId) => ({ workId })))
    // Five finished, unsaved works: the fleet read folds them into one group, because more than three share a reason.
    for (const workId of workIds) {
      await world.record(workId, (record) => ({ ...record, run: { outcome: "completed", at: world!.clock.now.toISOString() } }))
    }
    const answer = (await statusHandler(handler(world)).run({ view: "attention" }, call)) as {
      readonly attention: ReadonlyArray<{ workId: string }>
      readonly groups: ReadonlyArray<{ why: string; count: number; workIds: readonly string[]; next: string }>
      readonly more: number
    }
    // The five are folded, so the per-work list is empty; the group is what says they need a harvest.
    expect(answer.attention).toEqual([])
    expect(answer.groups).toEqual([
      expect.objectContaining({ why: "idle-unsaved", count: 5, workIds, next: 'boxd_harvest({ select: "unsaved-finished" })' }),
    ])
  })

  test("a status call that names no view still answers the contract's plugin status", async () => {
    world = await twoWorks()
    const page = (await statusHandler(handler(world)).run({}, call)) as Record<string, unknown>
    expect(Object.keys(page).sort()).toEqual(["accounts", "host", "name", "nextStep", "state", "unguardedAgents", "version"])
  })
})
