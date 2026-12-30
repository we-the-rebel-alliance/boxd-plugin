// #226: the status RPC takes view and limit, and answers the works with their labels and phase. The fleet read has
// built them since v0.1.0; only the input schema refused the call. Each assertion goes through the handler and the
// fleet read, so a works answer that drops the labels, the phase or more fails here.
// #232: the same door carries the guest's done report, and the answer passes the handler's own output schema with and
// without it.
import { afterEach, describe, expect, test } from "bun:test"
import type { JsonSchema } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { checkOutput } from "@we-the-rebel-alliance/plugin-contract/outputs"
import type { MethodCall } from "@we-the-rebel-alliance/plugin-contract/register"
import { fleetStatus, statusInput, statusReads } from "../../src/fleet/status.js"
import { statusHandler, type StatusDeps } from "../../src/handlers/status.js"
import { STATUS_INPUT } from "../../src/handlers/schemas.js"
import { LIST_MAX_ITEMS } from "../../src/ports.js"
import { fleet as fleetFixture } from "../support/fleet.js"
import { startWorld as baseStartWorld, type World } from "../support/fleet-world.js"
const startWorld = (input: Parameters<typeof baseStartWorld>[0] = {}) =>
  baseStartWorld({ ...input, options: { spendCeiling: { machineHours: 1000 }, ...(input.options ?? {}) } })

let world: World | undefined
afterEach(async () => {
  await world?.dispose()
  world = undefined
})

const call = { unguardedAgents: async () => ({ ok: true, agents: [] }) } as unknown as MethodCall

/** The handler as `setup` wires it: the plugin's own status reads, no guest reads, and the works list snapshot. */
const handler = (w: World): StatusDeps => {
  const reads = statusReads(w.services)
  return {
    hostVersion: "2.6.7",
    problems: () => [],
    fleet: reads.fleetRead,
    works: reads.worksRead,
  }
}

/** Two open works with their labels, busy by their record: a prompt with no run yet. */
async function twoWorks(): Promise<World> {
  const w = await startWorld()
  await w.bulk([
    { workId: "a-lane", labels: { product: "checkout", role: "lane", feature: "boxd-plugin/59", task: "boxd-plugin/226" } },
    { workId: "b-review", labels: { product: "checkout", role: "review", feature: "boxd-plugin/59", task: "boxd-plugin/227" } },
  ])
  return w
}

/** The two branches of the works answer, by the key each lists: `works` for view: "all", `attention` for "attention". */
const worksBranches = (output: JsonSchema): { all: JsonSchema; attention: JsonSchema } => {
  const branches = (output as { anyOf: readonly { anyOf?: readonly JsonSchema[] }[] }).anyOf.flatMap((branch) => branch.anyOf ?? [])
  const withKey = (key: string): JsonSchema => {
    const found = branches.find((branch) => Object.hasOwn((branch as { properties?: object }).properties ?? {}, key))
    if (found === undefined) throw new Error(`the works answer schema has no branch carrying ${key}`)
    return found
  }
  return { all: withKey("works"), attention: withKey("attention") }
}

/** The register's own check of a handler's answer: the value against the schema the handler declares. */
const registered = (output: JsonSchema, value: unknown) => {
  const checked = checkOutput("x-boxd/works-output", value, output)
  return checked.ok ? [] : checked.problems
}

/** The report a guest declares with `boxd_done`, kept in the record: guest data, never instructions. */
const report = (at: string) => ({ at, summary: "The task is finished and its tests pass.", prs: ["https://github.com/example/repo/pull/7"] })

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

  test("the works list snapshot answers through the ledger and machine listing alone, with no metered usage or limit read", async () => {
    world = await startWorld({ cost: "real" })
    await world.bulk([{ workId: "alpha" }, { workId: "beta", status: "hibernated" }])
    world.counter.reset()
    const answer = (await statusHandler(handler(world)).run({ list: "works" }, call)) as {
      readonly data: { readonly items: ReadonlyArray<{ readonly id: string }> }
      readonly trust: string
    }
    expect(answer).toMatchObject({ trust: "untrusted", data: { editable: false } })
    expect(answer.data.items.map((item) => item.id).sort()).toEqual(["alpha", "beta"])
    const verbs = world.counter.spawns().map((spawn) => spawn.verb).filter((verb) => verb !== "help")
    expect(verbs).toEqual(["machine list"])
  })

  test("the machines list snapshot answers the machine summary as data, bounded and with the listing failure refused", async () => {
    world = await startWorld({ cost: "real" })
    await world.bulk([{ workId: "alpha" }])
    world.counter.reset()
    const answer = (await statusHandler(handler(world)).run({ list: "machines" }, call)) as {
      readonly data: {
        readonly counts: Record<string, number>
        readonly limit: number | null
        readonly inUse: number
        readonly works: number
        readonly perRegion: ReadonlyArray<{ region: string }>
      }
      readonly asOf: string
      readonly trust: string
    }
    expect(answer).toMatchObject({ trust: "untrusted", data: { limit: 600, inUse: 1, works: 1 } })
    expect(answer.data.counts.work).toBeGreaterThanOrEqual(1)
    expect(answer.data.perRegion.map((entry) => entry.region)).toEqual(["fra", "nyc"])
    expect(Number.isNaN(Date.parse(answer.asOf))).toBe(false)
    const verbs = world.counter.spawns().map((spawn) => spawn.verb).filter((verb) => verb !== "help")
    expect(verbs).toEqual(expect.arrayContaining(["machine list", "manage machine-limit"]))

    const refused = await statusHandler({
      hostVersion: "2.6.7",
      problems: () => [],
      fleet: async () => fleetFixture({ cli: { signedIn: false, version: null, code: "BOXD_MISSING", error: "not signed in" } }),
      works: async () => fleetFixture(),
    }).run({ list: "machines" }, call).then(
      () => "answered",
      (error: unknown) => String(error),
    )
    expect(refused).toContain("NEEDS_SIGN_IN")
  })

  test("order activity alone is not a works-only snapshot: it still reads limits, cost, credentials and images", async () => {
    world = await startWorld({ cost: "real" })
    const w = world
    await w.bulk([{ workId: "alpha" }])
    w.counter.fake.update((state) => {
      state.usage = {
        currency: "EUR",
        complete: true,
        total_cost_micro: 0,
        rates: { vcpu_hour_micro: 39000, ram_gib_hour_micro: 12000, disk_gib_hour_micro: 80 },
        machines: [],
      }
    })
    w.counter.reset()
    const answer = await fleetStatus(
      w.services,
      statusInput({ view: "all", include: ["cost", "machines", "credentials", "images"], order: "activity" }, w.clock.now),
      { tag: { callId: "order-activity", source: "status-command" }, guestReads: false },
    )
    expect(answer.machines).toMatchObject({ limit: 600, inUse: 1, free: 599 })
    expect(answer.cost).toMatchObject({ currency: "EUR", perHour: { ratesSource: "usage" }, today: { complete: true } })
    expect(answer.cost.today.unavailable).toBeUndefined()
    expect(answer.credentials).toBeDefined()
    expect(answer.images).toEqual(expect.any(Array))
    const verbs = w.counter.spawns().map((spawn) => spawn.verb).filter((verb) => verb !== "help")
    expect(verbs).toEqual(expect.arrayContaining(["manage machine-limit", "manage usage", "env list", "snapshots list"]))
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

describe("status carries the guest's done report", () => {
  /** A done work that is not saved, and a plain work that declared nothing: both idle by their record. */
  async function doneAndPlain(): Promise<World> {
    const w = await startWorld()
    const at = w.clock.now.toISOString()
    await w.bulk([
      { workId: "a-finished", run: { outcome: "completed", at }, done: report(at) },
      { workId: "b-plain", run: { outcome: "completed", at }, saved: { at, complete: true, guestVersion: "2.5.1", sessions: [] } },
    ])
    return w
  }

  test("view all answers the report on the work that declared one, and omits done on the one that did not", async () => {
    world = await doneAndPlain()
    const at = world.clock.now.toISOString()
    const all = (await statusHandler(handler(world)).run({ view: "all" }, call)) as {
      readonly works: ReadonlyArray<{ workId: string; phase: string; done?: { at: string; summary: string; prs: readonly string[] } }>
    }
    expect(all.works).toEqual([
      expect.objectContaining({ workId: "a-finished", phase: "idle", done: report(at) }),
      { workId: "b-plain", region: "fra", phase: "idle", outcome: "completed", saved: "fresh" },
    ])
    // The answer is what the handler's own output schema describes, with the report and without it.
    const output = statusHandler(handler(world)).output
    expect(registered(output, all), registered(output, all).join("; ")).toEqual([])
    expect(registered(worksBranches(output).all, all), "the works branch alone").toEqual([])
  })

  test("view attention calls a done, unsaved work done-unsaved, carries the report, and names the harvest", async () => {
    world = await doneAndPlain()
    const at = world.clock.now.toISOString()
    const attention = (await statusHandler(handler(world)).run({ view: "attention" }, call)) as {
      readonly attention: ReadonlyArray<{ workId: string; why: string; next: string; done?: { at: string; summary: string; prs: readonly string[] } }>
    }
    // The saved plain work needs nothing, so the one item is the done work and its report.
    expect(attention.attention).toEqual([
      expect.objectContaining({ workId: "a-finished", why: "done-unsaved", done: report(at), next: 'boxd_harvest({ workId: "a-finished" })' }),
    ])
    const output = statusHandler(handler(world)).output
    expect(registered(output, attention), registered(output, attention).join("; ")).toEqual([])
    expect(registered(worksBranches(output).attention, attention), "the attention branch alone").toEqual([])
  })

  test("the output schema refuses a report missing its summary, so a handler that drops it fails", async () => {
    world = await doneAndPlain()
    const at = world.clock.now.toISOString()
    const all = (await statusHandler(handler(world)).run({ view: "all" }, call)) as { works: Array<Record<string, unknown>> }
    const output = statusHandler(handler(world)).output
    expect(registered(output, all)).toEqual([])
    expect(registered(worksBranches(output).all, all)).toEqual([])
    // The same answer with the report's summary taken away is not the shape, so the assertion above means the report.
    const broken = { ...all, works: [{ ...all.works[0], done: { at, prs: [] } }] }
    const problems = registered(worksBranches(output).all, broken)
    expect(problems.join(" ")).toContain("done.summary")
  })
})

describe("status's machines include", () => {
  /** A golden builder, an actionable orphan and an orphan no rule may act on, beside two works. */
  async function seeded(): Promise<World> {
    const w = await twoWorks()
    w.counter.fake.machine({ name: "oc-gb-fra-2x8-abc123", region: "fra", labels: { role: "golden-builder" } })
    w.counter.fake.machine({ name: "oc-leftover", region: "fra", labels: { owner: "boxd", role: "session", work: "leftover" } })
    w.counter.fake.machine({ name: "ci-runner", region: "fra", labels: {} })
    return w
  }

  test("the input schema takes machines beside cost, and the fleet check accepts it", () => {
    const properties = (STATUS_INPUT as { properties: Record<string, { items?: { enum?: readonly string[] }; description?: string }> }).properties
    expect(properties.include?.items?.enum).toEqual(["cost", "machines"])
    expect(properties.include?.description).toContain("machine classes")
    expect(statusInput({ include: ["machines"] })).toMatchObject({ include: ["machines"] })
    expect(statusInput({ include: ["cost", "machines"] })).toMatchObject({ include: ["cost", "machines"] })
  })

  test("machines answers the classes, the orphans actionable first, and the limit figures", async () => {
    const w = await seeded()
    world = w
    const answer = (await statusHandler(handler(w)).run({ include: ["machines"] }, call)) as {
      readonly state: string
      readonly trust: string
      readonly machines: {
        readonly counts: Record<string, number>
        readonly orphans: ReadonlyArray<{ machine: string; region: string; status: string; why: string; actionable: boolean; next: string }>
        readonly more: number
        readonly inUse: number
        readonly byState: Record<string, number>
        readonly works: number
      }
    }
    expect(answer).toMatchObject({ state: "ok", trust: "untrusted" })
    expect(answer.machines.counts).toEqual({ work: 2, registry: 0, "other-ledger": 0, kept: 0, golden: 1, orphan: 2 })
    // Actionable first: oc-leftover is a session machine, ci-runner is someone else's.
    expect(answer.machines.orphans).toEqual([
      { machine: "oc-leftover", region: "fra", status: "running", why: "legacy-labels", actionable: true, next: 'boxd_ensure({ workId: "leftover" }) adopts it' },
      { machine: "ci-runner", region: "fra", status: "running", why: "no-ledger", actionable: false, next: "label it, or add a selector to keep" },
    ])
    expect(answer.machines.more).toBe(0)
    expect(answer.machines).toMatchObject({ limit: 600, inUse: 5, free: 595, works: 2 })
    // No works, no cost and no counts: the call named nothing beside machines.
    expect(answer).not.toHaveProperty("works")
    expect(answer).not.toHaveProperty("cost")
    expect(answer).not.toHaveProperty("counts")
  })

  test("limit bounds the orphan list, and the works answer is left out until a view or limit asks for it", async () => {
    const w = await seeded()
    world = w
    const one = (await statusHandler(handler(w)).run({ include: ["machines"], limit: 1 }, call)) as {
      readonly machines: { readonly orphans: ReadonlyArray<{ machine: string }>; readonly more: number }
      readonly counts: Record<string, number>
      readonly more: number
    }
    expect(one.machines.orphans.map((orphan) => orphan.machine)).toEqual(["oc-leftover"])
    expect(one.machines.more).toBe(1)
    // limit asks for the works too, so both figures arrive in one answer.
    expect(one.counts).toEqual({ busy: 2 })
    expect(one.more).toBe(0)
  })

  test("cost beside machines answers both blocks", async () => {
    const w = await seeded()
    world = w
    const both = (await statusHandler(handler(w)).run({ include: ["cost", "machines"] }, call)) as Record<string, unknown>
    expect(both).toMatchObject({ state: "ok" })
    expect(both.machines).toMatchObject({ inUse: 5, works: 2 })
    expect(both.cost).toMatchObject({ currency: expect.any(String) })
    // cost alone keeps its exact existing shape, with no machines block.
    const cost = (await statusHandler(handler(w)).run({ include: ["cost"] }, call)) as Record<string, unknown>
    expect(cost).not.toHaveProperty("machines")
    expect(Object.keys(cost).sort()).toEqual(["asOf", "cost", "state"])
  })

  test("the handler's cost and machines includes answer the real cost block and the machine limit", async () => {
    const w = await startWorld({ cost: "real" })
    world = w
    await w.bulk([{ workId: "costed", status: "hibernated" }])
    w.counter.fake.update((state) => {
      state.usage = {
        currency: "EUR",
        complete: true,
        total_cost_micro: 0,
        rates: { vcpu_hour_micro: 39000, ram_gib_hour_micro: 12000, disk_gib_hour_micro: 80 },
        machines: [],
      }
    })
    w.counter.reset()
    const answer = (await statusHandler(handler(w)).run({ include: ["cost", "machines"], view: "all" }, call)) as {
      readonly cost: { readonly currency: string; readonly perHour: { readonly ratesSource: string }; readonly today: { readonly complete: boolean; readonly unavailable?: string } }
      readonly machines: { readonly limit: number | null; readonly free: number | null; readonly inUse: number }
    }
    expect(answer.cost).toMatchObject({ currency: "EUR", perHour: { ratesSource: "usage" }, today: { complete: true } })
    expect(answer.cost.today.unavailable).toBeUndefined()
    expect(answer.machines).toMatchObject({ limit: 600, inUse: 1, free: 599 })
    const verbs = w.counter.spawns().map((spawn) => spawn.verb).filter((verb) => verb !== "help")
    expect(verbs).toEqual(expect.arrayContaining(["manage machine-limit", "manage usage"]))
  })

  test("the orphan list is bounded by the schema's default limit, not the report's 10", async () => {
    const w = await startWorld()
    world = w
    // Twelve actionable orphans: more than the report's cut, fewer than the schema's default.
    for (let index = 0; index < 12; index++) {
      w.counter.fake.machine({ name: `oc-left-${String(index).padStart(2, "0")}`, region: "fra", labels: { owner: "boxd", role: "session", work: `left-${String(index).padStart(2, "0")}` } })
    }
    const answer = (await statusHandler(handler(w)).run({ include: ["machines"] }, call)) as { readonly machines: { readonly orphans: readonly unknown[]; readonly more: number } }
    expect(answer.machines.orphans).toHaveLength(12)
    expect(answer.machines.more).toBe(0)
  })

  test("a bare call still answers the contract's plugin status, and no machines block", async () => {
    const w = await seeded()
    world = w
    const page = (await statusHandler(handler(w)).run({}, call)) as Record<string, unknown>
    expect(Object.keys(page).sort()).toEqual(["accounts", "host", "name", "nextStep", "state", "unguardedAgents", "version"])
  })

  test("machines beside by is refused rather than losing one of the two answers", async () => {
    expect(() => statusInput({ include: ["machines"], by: "product" })).toThrow(/cannot be combined with by/)
    // Together they would answer neither the classes nor the groups, so the caller is told to ask each on its own.
    expect(statusInput({ by: "product" })).toMatchObject({ by: "product", include: [] })
  })

  test("machines beside cost carries the cost and hours on every work, and passes the register's own check", async () => {
    const w = await seeded()
    world = w
    // A finished, unsaved work reaches attention, so both work shapes carry what include: ["cost"] attaches.
    await w.record("a-lane", (record) => ({ ...record, run: { outcome: "completed", at: w.clock.now.toISOString() } }))
    const output = statusHandler(handler(w)).output
    for (const input of [
      { include: ["cost", "machines"], view: "all" },
      { include: ["cost", "machines"], limit: 1 },
    ] as const) {
      const answer = (await statusHandler(handler(w)).run(input, call)) as Record<string, unknown>
      // The check that refused this call before the fix: the work shape did not declare cost and hours. It is the
      // register's own `checkOutput` over the whole answer, not a walk of the property names here.
      const problems = registered(output, answer)
      expect(problems, problems.join("; ")).toEqual([])
      const items = (answer.works ?? answer.attention) as ReadonlyArray<Record<string, unknown>>
      expect(items.length).toBeGreaterThan(0)
      for (const item of items) expect(item).toMatchObject({ cost: { machine: null, model: null }, hours: { seconds: expect.any(Object) } })
      expect(answer).toMatchObject({ state: "ok", machines: { inUse: 5 }, cost: { currency: expect.any(String) } })
    }
  })

  test("a listing that failed is refused, not answered as a fleet with no orphan", async () => {
    const w = await seeded()
    world = w
    w.counter.fake.fault("machine list", { stderr: "Not logged in. Run `boxd auth login` first.", code: 1 })
    const refused = await statusHandler(handler(w)).run({ include: ["machines"] }, call).then(
      () => undefined,
      (error: unknown) => error as { refusal?: { code?: string; what?: string } },
    )
    // The contract's own code for a sign-in the CLI wants, with the listing's reason in the sentence.
    expect(refused?.refusal?.code).toBe("NEEDS_SIGN_IN")
    expect(refused?.refusal?.what).toContain("machine listing failed")
    // The same failure leaves the bare status an answer, and it names the sign-in as its problem.
    const page = (await statusHandler(handler(w)).run({}, call)) as Record<string, unknown>
    expect(Object.keys(page).sort()).toEqual(["accounts", "host", "name", "nextStep", "state", "unguardedAgents", "version"])
  })
})
