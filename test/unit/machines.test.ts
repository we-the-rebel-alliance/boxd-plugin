// Package C1 on the fake boxd CLI and the fake guest (design §7.1): the ensure state machine (new, adopt, wake,
// resize when idle, upgrade when idle, the VM agent's reboot once, the fresh probe of a starting machine), acting by
// id, regions and MACHINE_LIMIT, the budget, the creation flags, golden builds and their scrub, reassign, resume, and
// the §4.4 spawn budgets of ensure.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseImageName, WARM_BUILD_CONCURRENCY } from "../../src/fleet/golden.js"
import { classifyMachines, machineSummary } from "../../src/fleet/orphans.js"
import { warmImageName } from "../../src/fleet/warm.js"
import { contractCodeOf } from "../../src/handlers/refusals.js"
import type { WorkRecord } from "../../src/ledger/types.js"
import type { MachineRow } from "../../src/ports.js"
import { repositoryHash } from "../../src/names.js"
import type { EnsureResult, ListResult, OrphanResult, Refusal, ResumeResult, GoldenResult } from "../../src/results.js"
import { budgetProblems, SPAWN_BUDGETS } from "../support/spawn-count.js"
import { startKit as baseStartKit, VERSION, workRecord, type Kit } from "../support/machines-kit.js"
const startKit = (input: Parameters<typeof baseStartKit>[0] = {}) =>
  baseStartKit({ ...input, options: { spendCeiling: { machineHours: 1000 }, ...(input.options ?? {}) } })

setDefaultTimeout(60_000)

const kits: Kit[] = []
afterEach(async () => {
  for (const kit of kits.splice(0)) await kit.dispose()
})
async function kit(input: Parameters<typeof startKit>[0] = {}) {
  const made = await startKit(input)
  kits.push(made)
  return made
}

const IMAGE = `oc-golden-${VERSION}-2x8`
const REPO = "https://github.com/we-the-rebel-alliance/boxd-plugin"
const WARM = warmImageName("oc-golden", REPO, VERSION, "2x8")
const row = (call: string, scenario: string) => SPAWN_BUDGETS.find((entry) => entry.call === call && entry.scenario.startsWith(scenario))!
const errorOf = async (promise: Promise<unknown>) =>
  promise.then(
    (value) => {
      throw new Error(`expected a refusal, got ${JSON.stringify(value)}`)
    },
    (error: { code?: string; what?: string; details?: Record<string, unknown> }) => error,
  )

/** A machine labelled as this plugin's, with the helper already on it, as an earlier ensure leaves it. */
async function owned(k: Kit, workId: string, over: Parameters<Kit["counter"]["fake"]["machine"]>[0] extends infer T ? Partial<T> : never = {}) {
  const ledger = await k.services.ledger.id({ call: { callId: "owned", source: "boxd_ensure" } })
  const machine = k.counter.fake.machine({ name: `oc-${workId}`, region: "fra", labels: { owner: "boxd", role: "session", work: workId, ledger }, ...over })
  await k.install(machine.region, machine.name, machine.id)
  return machine
}

/** A work the ledger knows, on a machine it owns. */
async function known(k: Kit, workId: string, record: Partial<WorkRecord> = {}, machine: Parameters<typeof owned>[2] = {}) {
  const { status, ...rest } = machine as { status?: string }
  const made = await owned(k, workId, rest)
  // The helper's install is an exec, which boxd answers by waking the machine: the status is set after it.
  if (status) k.counter.fake.update((state) => { state.machines.find((entry) => entry.id === made.id)!.status = status })
  await k.write(workRecord(workId, { region: made.region, machineId: made.id as never, laptopDirectory: k.project, ...record }))
  return made
}

describe("boxd_ensure: a new work", () => {
  test("auto picks a region, creates from the golden image with the cost bounds, records the id, and answers ready within its spawn budget", async () => {
    const k = await kit()
    await k.golden("fra")
    // The limit and snapshot caches are warm, as the budget's scenario says.
    await k.services.boxd.machineLimit({ call: { callId: "warm", source: "boxd_status" } })
    await k.services.boxd.snapshots({ call: { callId: "warm", source: "boxd_status" } })
    k.reset()
    const call = k.call()
    const result = (await k.runs.boxd_ensure({ workId: "review-api" }, call)) as EnsureResult
    expect(result).toMatchObject({ state: "ready", workId: "review-api", machine: "oc-review-api", region: "fra", size: "2x8", image: IMAGE, created: true, guestVersion: VERSION })
    expect(result.next).toContain('boxd_submit({ workId: "review-api"')
    const created = k.calls().find((entry) => entry.startsWith("machine new"))!
    expect(created).toContain("--from-snapshot " + IMAGE)
    expect(created).toContain("--auto-suspend-timeout 0 --auto-hibernate-timeout 7200 --idle-ignore-outbound=off")
    const ledger = await k.services.ledger.id({ call: { callId: "id", source: "boxd_ensure" } })
    expect(ledger).toMatch(/^[0-9a-f]{10}$/)
    expect(created).toContain(`--label ledger=${ledger} --label owner=boxd --label role=session --label work=review-api`)
    expect(created).not.toContain("--delete-after")
    expect(created).not.toContain("--vcpu")
    const record = await k.record("review-api")
    expect(record).toMatchObject({ state: "open", region: "fra", machineId: result.machineId, size: "2x8", image: { name: IMAGE, opencode: VERSION }, laptopDirectory: k.project })
    expect(record?.pendingCreate).toBeUndefined()
    expect(budgetProblems(row("boxd_ensure", "a new work"), k.counter.count(call.id))).toEqual([])
    expect(k.counter.untagged()).toEqual([])
    // The machine the fake made has the image's size; nothing resized it.
    expect(k.calls().some((entry) => entry.startsWith("machine resize"))).toBe(false)
  })

  test("leaseDays adds --delete-after, and the bounds come from the options whatever the access level", async () => {
    const k = await kit({ options: { leaseDays: 3, autoHibernateMinutes: 60, access: "read-only" } })
    await k.golden("fra")
    k.reset()
    await k.runs.boxd_ensure({ workId: "leased", region: "fra" }, k.call())
    const created = k.calls().find((entry) => entry.startsWith("machine new"))!
    expect(created).toContain("--auto-suspend-timeout 0 --auto-hibernate-timeout 3600 --idle-ignore-outbound=off --delete-after 3d")
    expect((await k.record("leased"))?.lease?.days).toBe(3)
  })

  test("no image and buildGolden never: GOLDEN_MISSING, and nothing is created", async () => {
    const k = await kit({ options: { buildGolden: "never" } })
    const error = await errorOf(k.runs.boxd_ensure({ workId: "x" }, k.call()))
    expect(error.code).toBe("GOLDEN_MISSING")
    expect(k.calls().some((entry) => entry.startsWith("machine new"))).toBe(false)
  })

  test("no image and buildGolden auto: the image is built first, then the work is created from it", async () => {
    const k = await kit()
    const result = (await k.runs.boxd_ensure({ workId: "fresh", region: "nyc" }, k.call())) as EnsureResult
    expect(result).toMatchObject({ state: "ready", region: "nyc", image: IMAGE, created: true })
    const news = k.calls().filter((entry) => entry.startsWith("machine new"))
    expect(news[0]).toMatch(/^machine new oc-gb-nyc-2x8-[0-9a-f]{6} --region nyc --vcpu 2 --label role=golden-builder --delete-after 2h --json$/)
    expect(news[1]).toContain(`machine new oc-fresh --region nyc --from-snapshot ${IMAGE}`)
  })

  test("B for a single call: an ensure whose image is still building answers creating, and the next call joins that build", async () => {
    let bound = 300
    const k = await kit({ seam: { boundMs: () => bound } })
    const first = (await k.runs.boxd_ensure({ workId: "slow", region: "fra" }, k.call())) as EnsureResult
    expect(first).toMatchObject({ state: "creating", machineId: null, created: false })
    expect(first.next).toContain('boxd_ensure({ workId: "slow" })')
    // The next calls, with room for a create, join the same build: one builder only, then the work is made from its image.
    bound = 120_000
    let result: EnsureResult | undefined
    for (let tries = 0; tries < 60 && result?.state !== "ready"; tries++) {
      result = (await k.runs.boxd_ensure({ workId: "slow", region: "fra" }, k.call())) as EnsureResult
      if (result.state !== "ready") await Bun.sleep(200)
    }
    expect(result).toMatchObject({ state: "ready", created: true })
    expect(k.calls().filter((entry) => entry.startsWith("machine new oc-gb-"))).toHaveLength(1)
  })

  test("B for a list: an item still waiting answers creating, and next repeats each pending item with its whole input", async () => {
    const k = await kit({ seam: { boundMs: 300 } })
    const list = (await k.runs.boxd_ensure({ works: [{ workId: "first", region: "fra", model: "anthropic/claude-sonnet-4-5" }, { workId: "second", region: "fra" }] }, k.call())) as ListResult<EnsureResult>
    expect(list.state).toBe("failed")
    expect(list.results.map((entry) => entry.state)).toEqual(["creating", "creating"])
    expect((list.results[0] as EnsureResult).next).toBe('boxd_ensure({ works: [{"workId":"first","region":"fra","model":"anthropic/claude-sonnet-4-5"}, {"workId":"second","region":"fra"}] })')
    // Both items waited for one build of the image.
    await Bun.sleep(100)
    expect(k.calls().filter((entry) => entry.startsWith("machine new oc-gb-"))).toHaveLength(1)
  })

  test("env: the declared names are checked, recorded without values, and sent to the guest's setup", async () => {
    const k = await kit()
    for (const env of [["gh_token"], ["OPENCODE_PASSWORD"], "GH_TOKEN", [1], Array.from({ length: 65 }, (_, index) => `VAR_${index}`)]) {
      expect(await errorOf(k.runs.boxd_ensure({ workId: "review-api", env }, k.call()))).toMatchObject({ code: "NAME_INVALID", details: { field: "env" } })
    }
    expect(k.calls()).toEqual([])
    await k.golden("fra")
    const result = (await k.runs.boxd_ensure({ workId: "review-api", env: ["TAVILY_API_KEY", "GH_TOKEN", "GH_TOKEN"] }, k.call())) as EnsureResult
    expect(result.state).toBe("ready")
    expect((await k.record("review-api"))?.env).toEqual(["GH_TOKEN", "TAVILY_API_KEY"])
    const machine = k.counter.fake.read().machines.find((entry) => entry.name === "oc-review-api")!
    expect(JSON.parse(readFileSync(join(k.counter.fake.disk(machine), "home/boxd/.boxd-plugin/env.json"), "utf8"))).toEqual(["GH_TOKEN", "TAVILY_API_KEY"])
    // A later ensure without env keeps the declaration, and an empty list withdraws it.
    await k.runs.boxd_ensure({ workId: "review-api" }, k.call())
    expect((await k.record("review-api"))?.env).toEqual(["GH_TOKEN", "TAVILY_API_KEY"])
    await k.runs.boxd_ensure({ workId: "review-api", env: [] }, k.call())
    expect((await k.record("review-api"))?.env).toEqual([])
    expect(JSON.parse(readFileSync(join(k.counter.fake.disk(machine), "home/boxd/.boxd-plugin/env.json"), "utf8"))).toEqual([])
  })

  test("labels: the record, and work.* labels in the create's argv; an omitted labels keeps them", async () => {
    const k = await kit()
    await k.golden("fra")
    k.reset()
    const labels = { product: "checkout", role: "lane", feature: "boxd-plugin/59", task: "boxd-plugin/130" }
    const result = (await k.runs.boxd_ensure({ workId: "labelled", labels }, k.call())) as EnsureResult
    expect(result.state).toBe("ready")
    expect((await k.record("labelled"))?.labels).toEqual(labels)
    const created = k.calls().find((entry) => entry.startsWith("machine new"))!
    expect(created).toContain("--label work.feature=boxd-plugin/59 --label work.product=checkout --label work.role=lane --label work.task=boxd-plugin/130")
    expect(k.counter.fake.read().machines.find((entry) => entry.name === "oc-labelled")?.labels).toMatchObject({
      owner: "boxd",
      role: "session",
      work: "labelled",
      "work.product": "checkout",
      "work.role": "lane",
      "work.feature": "boxd-plugin/59",
      "work.task": "boxd-plugin/130",
    })
    k.reset()
    await k.runs.boxd_ensure({ workId: "labelled" }, k.call())
    expect((await k.record("labelled"))?.labels).toEqual(labels)
    expect(k.calls().some((entry) => entry.startsWith("machine label"))).toBe(false)
  })

  test("a relabel replaces the record, and one setLabels changes only the work.* labels that differ", async () => {
    const k = await kit()
    await k.golden("fra")
    await k.runs.boxd_ensure({ workId: "relabel", labels: { product: "checkout", role: "lane" } }, k.call())
    k.reset()
    const boxd = k.services.boxd as unknown as { setLabels: (...args: unknown[]) => Promise<void> }
    const set = boxd.setLabels
    let calls = 0
    boxd.setLabels = async (...args) => {
      calls += 1
      await set(...(args as Parameters<typeof set>))
    }
    const labels = { product: "checkout", role: "lead", feature: "boxd-plugin/59" }
    await k.runs.boxd_ensure({ workId: "relabel", labels }, k.call())
    expect(calls).toBe(1)
    expect((await k.record("relabel"))?.labels).toEqual(labels)
    expect(k.counter.fake.read().machines.find((entry) => entry.name === "oc-relabel")?.labels).toMatchObject({
      "work.product": "checkout",
      "work.role": "lead",
      "work.feature": "boxd-plugin/59",
    })
  })

  test("a relabel of a hibernated work sets its record and work.* labels without a wake, budget, setup or guest action", async () => {
    const k = await kit()
    const machine = await known(k, "resting", { labels: { product: "before", role: "lane", task: "old-task" } }, { status: "hibernated" })
    k.counter.fake.update((state) => {
      const row = state.machines.find((entry) => entry.id === machine.id)
      if (!row) return
      row.labels["work.product"] = "before"
      row.labels["work.role"] = "lane"
      row.labels["work.task"] = "old-task"
    })
    k.reset()
    // A budget check would refuse here: the relabel path must not make one.
    k.budgetReached = true
    const labels = { product: "checkout", role: "review", feature: "boxd-plugin/59" }
    const result = (await k.runs.boxd_ensure({ workId: "resting", labels }, k.call())) as EnsureResult
    expect(result).toMatchObject({ state: "asleep", relabelled: true, workId: "resting", created: false })
    expect((await k.record("resting"))?.labels).toEqual(labels)
    expect(k.counter.fake.read().machines.find((entry) => entry.id === machine.id)?.labels).toMatchObject({
      "work.product": "checkout",
      "work.role": "review",
      "work.feature": "boxd-plugin/59",
      "work.task": "",
    })
    const calls = k.calls()
    expect(calls.some((entry) => entry.startsWith("machine wake"))).toBe(false)
    expect(calls.some((entry) => entry.startsWith("machine exec"))).toBe(false)
    expect(calls.some((entry) => entry.startsWith("machine cp"))).toBe(false)
    expect(calls.some((entry) => entry.startsWith("machine config"))).toBe(false)
    expect(calls.some((entry) => entry.startsWith("machine resize"))).toBe(false)
    expect(k.guest.sessions.size).toBe(0)
  })

  test("a relabel of a running work changes its labels and leaves its session untouched", async () => {
    const k = await kit()
    await known(k, "awake", { session: { rootId: "ses_awake", notify: "ses_coordinator" } })
    k.reset()
    const labels = { product: "checkout", role: "lane" }
    const result = (await k.runs.boxd_ensure({ workId: "awake", labels }, k.call())) as EnsureResult
    expect(result).toMatchObject({ state: "ready", relabelled: true })
    expect((await k.record("awake"))?.labels).toEqual(labels)
    expect((await k.record("awake"))?.session).toEqual({ rootId: "ses_awake", notify: "ses_coordinator" })
    expect(k.calls().some((entry) => entry.startsWith("machine wake"))).toBe(false)
    expect(k.calls().some((entry) => entry.startsWith("machine exec"))).toBe(false)
    expect(k.guest.sessions.size).toBe(0)
  })

  test("a relabel of a slot work records the labels and sets no machine label", async () => {
    const k = await kit()
    await k.golden("fra")
    await k.runs.boxd_ensure({ workId: "slot-label", machine: "common", region: "fra" }, k.call())
    const labelsOf = () => k.counter.fake.read().machines.find((entry) => entry.name === "oc-shared-common")!.labels
    const before = { ...labelsOf() }
    k.reset()
    const labels = { product: "checkout", role: "lane", feature: "boxd-plugin/59" }
    const result = (await k.runs.boxd_ensure({ workId: "slot-label", labels }, k.call())) as EnsureResult
    expect(result).toMatchObject({ state: "ready", relabelled: true })
    expect((await k.record("slot-label"))?.labels).toEqual(labels)
    expect(labelsOf()).toEqual(before)
    expect(k.calls().some((entry) => entry.startsWith("machine label"))).toBe(false)
  })

  test("a relabel list answers each work in input order", async () => {
    const k = await kit()
    await known(k, "one", {}, { status: "hibernated" })
    await known(k, "two")
    await known(k, "three", {}, { status: "hibernated" })
    k.reset()
    const works = [
      { workId: "one", labels: { product: "alpha" } },
      { workId: "two", labels: { product: "beta", role: "lane" } },
      { workId: "three", labels: { product: "alpha", task: "boxd-plugin/204" } },
    ]
    const list = (await k.runs.boxd_ensure({ works }, k.call())) as ListResult<EnsureResult>
    expect(list.state).toBe("done")
    expect(list.results.map((entry) => [(entry as EnsureResult).workId, entry.state, (entry as EnsureResult).relabelled])).toEqual([
      ["one", "asleep", true],
      ["two", "ready", true],
      ["three", "asleep", true],
    ])
    expect((await k.record("one"))?.labels).toEqual({ product: "alpha" })
    expect((await k.record("two"))?.labels).toEqual({ product: "beta", role: "lane" })
    expect((await k.record("three"))?.labels).toEqual({ product: "alpha", task: "boxd-plugin/204" })
  })

  test("a relabel of a work whose record is closed is refused, and nothing is created", async () => {
    const k = await kit()
    await k.write(workRecord("closed-work", { state: "closed" }))
    const error = await errorOf(k.runs.boxd_ensure({ workId: "closed-work", labels: { product: "alpha" } }, k.call()))
    expect(error).toMatchObject({ code: "NOT_OURS" })
    expect(k.calls()).toEqual([])
  })

  test("an item with labels and any other key keeps the full path", async () => {
    const k = await kit()
    await known(k, "full-path", {}, { status: "hibernated" })
    k.reset()
    const result = (await k.runs.boxd_ensure({ workId: "full-path", labels: { product: "alpha" }, wait: "none" }, k.call())) as EnsureResult
    expect(result.state).toBe("starting")
    expect(result.relabelled).toBeUndefined()
    expect(k.calls().some((entry) => entry.startsWith("machine wake"))).toBe(true)
  })

  test("a slot work records its labels, and the shared machine carries none of them", async () => {
    const k = await kit()
    await k.golden("fra")
    const labels = { product: "checkout", role: "lane", feature: "boxd-plugin/59", task: "boxd-plugin/130" }
    await k.runs.boxd_ensure({ workId: "docs", machine: "common", region: "fra", labels }, k.call())
    expect((await k.record("docs"))?.labels).toEqual(labels)
    const shared = k.counter.fake.read().machines.find((entry) => entry.name === "oc-shared-common")!
    expect(shared.labels).toMatchObject({ owner: "boxd", shared: "common", role: "session" })
    expect(Object.keys(shared.labels).filter((key) => key.startsWith("work."))).toEqual([])
    expect(k.calls().some((entry) => entry.startsWith("machine label"))).toBe(false)
  })

  test("a label value boxd would refuse is refused before any CLI call", async () => {
    const k = await kit()
    for (const labels of [{ product: "checkout lane" }, { ticket: "x" }, "labels", ["x"], { task: 7 }]) {
      const error = await errorOf(k.runs.boxd_ensure({ workId: "bad", labels }, k.call()))
      expect(error).toMatchObject({ code: "NAME_INVALID" })
      expect(contractCodeOf(error.code ?? "")).toBe("INPUT_INVALID")
    }
    expect(k.calls()).toEqual([])
  })

  test("a list: one bad item fails validation before anything runs, and results come back in input order", async () => {
    const k = await kit()
    const bad = await errorOf(k.runs.boxd_ensure({ works: [{ workId: "a" }, { workId: "b", size: "3x9" }] }, k.call()))
    expect(bad).toMatchObject({ code: "NAME_INVALID", details: { field: "works[1].size" } })
    expect(k.calls()).toEqual([])
    const twice = await errorOf(k.runs.boxd_ensure({ works: [{ workId: "a" }, { workId: "a" }] }, k.call()))
    expect(twice).toMatchObject({ code: "NAME_INVALID", details: { field: "works[1].workId" } })

    await k.golden("fra")
    k.counter.fake.machine({ name: "oc-b", region: "fra", labels: { team: "other" } })
    const list = (await k.runs.boxd_ensure({ works: [{ workId: "a", region: "fra" }, { workId: "b" }, { workId: "c", region: "fra" }] }, k.call())) as ListResult<EnsureResult>
    expect(list.state).toBe("partial")
    expect(list.results.map((entry) => [(entry as EnsureResult).workId, entry.state])).toEqual([
      ["a", "ready"],
      ["b", "refused"],
      ["c", "ready"],
    ])
    expect(list.counts).toEqual({ ready: 2, refused: 1 })
  })

  test("MACHINE_LIMIT: every region full answers with each region's limit, inUse and free, and creates nothing", async () => {
    const k = await kit()
    await k.golden("all")
    k.counter.fake.update((state) => { state.limits = { fra: 1, nyc: 1 } })
    k.counter.fake.machine({ name: "oc-one", region: "fra" })
    k.counter.fake.machine({ name: "oc-two", region: "nyc" })
    k.reset()
    const error = (await k.runs.boxd_ensure({ workId: "three", wait: "none" }, k.call()).then(
      () => undefined,
      (caught) => caught,
    )) as { code: string; details: { limit: unknown } }
    expect(error.code).toBe("MACHINE_LIMIT")
    expect(error.details.limit).toEqual([
      { region: "fra", limit: 1, inUse: 1, free: 0 },
      { region: "nyc", limit: 1, inUse: 1, free: 0 },
    ])
    expect(k.calls().some((entry) => entry.startsWith("machine new"))).toBe(false)
  })

  test("keepFree steers auto to the other region", async () => {
    const k = await kit({ options: { keepFree: { fra: 299 } } })
    await k.golden("all")
    const result = (await k.runs.boxd_ensure({ workId: "steered" }, k.call())) as EnsureResult
    expect(result.region).toBe("nyc")
  })

  test("a reached budget with refuse answers BUDGET_REACHED before any create", async () => {
    const k = await kit({ options: { budget: { daily: 50, action: "refuse" } } })
    await k.golden("fra")
    k.budgetReached = true
    k.reset()
    const error = await errorOf(k.runs.boxd_ensure({ workId: "costly" }, k.call()))
    expect(error).toMatchObject({ code: "BUDGET_REACHED", details: { today: 51, daily: 50, currency: "EUR" } })
    expect(k.calls().some((entry) => entry.startsWith("machine new"))).toBe(false)
  })

  test("a reached budget.machines refuses a create before any machine is made", async () => {
    const k = await kit({ realCost: true, options: { budget: { machines: 1, action: "refuse" } } })
    await owned(k, "existing")
    k.reset()
    const error = await errorOf(k.runs.boxd_ensure({ workId: "extra" }, k.call()))
    expect(error).toMatchObject({ code: "BUDGET_REACHED", details: { scope: "machines", inUse: 1, cap: 1 } })
    expect(k.calls().some((entry) => entry.startsWith("machine new"))).toBe(false)
  })

  test("a reached budget.orgMachines refuses a create before any machine is made", async () => {
    const k = await kit({ realCost: true, options: { budget: { orgMachines: 1, action: "refuse" } } })
    k.counter.fake.machine({ name: "oc-another-ledger", region: "nyc", labels: { ledger: "another" } })
    k.reset()
    const error = await errorOf(k.runs.boxd_ensure({ workId: "extra" }, k.call()))
    expect(error).toMatchObject({ code: "BUDGET_REACHED", details: { scope: "orgMachines", inUse: 1, cap: 1 } })
    expect(k.calls().some((entry) => entry.startsWith("machine new"))).toBe(false)
  })

  test("two creates at once count each other: with budget.machines 1, one is made and one is refused", async () => {
    const k = await kit({ realCost: true, options: { budget: { machines: 1, action: "refuse" } } })
    await k.golden("fra")
    k.reset()
    const results = await Promise.allSettled([
      k.runs.boxd_ensure({ workId: "first" }, k.call()),
      k.runs.boxd_ensure({ workId: "second" }, k.call()),
    ])
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
    const refused = results.filter((result): result is PromiseRejectedResult => result.status === "rejected")
    expect(refused).toHaveLength(1)
    expect((refused[0]!.reason as { code?: string }).code).toBe("BUDGET_REACHED")
    expect(k.calls().filter((entry) => entry.startsWith("machine new oc-"))).toHaveLength(1)
  })
})

describe("a region the organisation has not enabled (boxd-plugin#71)", () => {
  test("auto learns from the refused region and places the work in another, in the same call", async () => {
    const k = await kit()
    await k.golden("fra")
    k.counter.fake.update((state) => {
      state.disabledRegions = ["nyc"]
      state.limits = { fra: 5, nyc: 300 }
    })
    k.reset()
    const result = (await k.runs.boxd_ensure({ workId: "auto", wait: "none" }, k.call())) as EnsureResult
    expect(result).toMatchObject({ state: "starting", region: "fra", created: true })
    // The pick took the cheaper region first; boxd's refusal turned it into fra, and one machine exists.
    expect(k.calls().some((entry) => entry.includes("--region nyc"))).toBe(true)
    expect(k.calls().filter((entry) => entry.startsWith("machine new oc-auto "))).toEqual([expect.stringContaining("--region fra")])
    expect(k.counter.fake.read().machines.filter((machine) => machine.name === "oc-auto" && machine.status !== "destroyed")).toHaveLength(1)
    const record = (await k.record("auto"))!
    expect(record).toMatchObject({ region: "fra", machineId: result.machineId })
    expect(record.pendingCreate).toBeUndefined()
  })

  test("a new work that names a region already ruled out answers REGION_DISABLED and writes no record", async () => {
    const k = await kit()
    await k.golden("fra")
    k.counter.fake.update((state) => {
      state.disabledRegions = ["nyc"]
      state.limits = { fra: 5, nyc: 300 }
    })
    // One auto work learns the region is not enabled, and is placed in fra.
    expect((await k.runs.boxd_ensure({ workId: "learner", wait: "none" }, k.call())) as EnsureResult).toMatchObject({ region: "fra", created: true })
    k.reset()
    const error = await errorOf(k.runs.boxd_ensure({ workId: "named", region: "nyc", wait: "none" }, k.call()))
    expect(error).toMatchObject({ code: "REGION_DISABLED", details: { region: "nyc" } })
    expect(error.what).toContain("boxd manage regions request nyc")
    expect(await k.record("named")).toBeUndefined()
    expect(k.calls().some((entry) => entry.startsWith("machine new"))).toBe(false)
  })

  test("a new work whose allowed regions are all ruled out answers REGION_DISABLED and writes no record", async () => {
    const k = await kit()
    k.counter.fake.update((state) => { state.disabledRegions = ["fra", "nyc"] })
    // Each region is learnt from a work that names it; each leaves the claim it made, marked refused.
    for (const region of ["nyc", "fra"] as const) {
      expect(await errorOf(k.runs.boxd_ensure({ workId: `learn-${region}`, region, wait: "none" }, k.call()))).toMatchObject({ code: "REGION_DISABLED" })
    }
    k.reset()
    const error = await errorOf(k.runs.boxd_ensure({ workId: "nowhere", wait: "none" }, k.call()))
    expect(error).toMatchObject({ code: "REGION_DISABLED" })
    expect(error.what).toContain("boxd manage regions request fra")
    expect(error.what).toContain("boxd manage regions request nyc")
    expect(await k.record("nowhere")).toBeUndefined()
    expect(k.calls().some((entry) => entry.startsWith("machine new"))).toBe(false)
  })

  test("a work whose record says its create was refused there is placed in the named region without a get in that region", async () => {
    const k = await kit()
    await k.golden("fra")
    k.counter.fake.update((state) => { state.disabledRegions = ["nyc"] })
    const at = new Date().toISOString()
    await k.write(workRecord("stranded", { region: "nyc", laptopDirectory: k.project, pendingCreate: { at, image: IMAGE, refused: { at, why: "region-not-enabled" } } }))
    k.reset()
    const result = (await k.runs.boxd_ensure({ workId: "stranded", region: "fra", wait: "none" }, k.call())) as EnsureResult
    expect(result).toMatchObject({ state: "starting", region: "fra", created: true })
    expect(k.calls().filter((entry) => entry.includes("--region nyc"))).toEqual([])
    expect((await k.record("stranded"))?.region).toBe("fra")
  })

  test("a record left claimed there by an earlier plugin version is placed in the named region after one refused get", async () => {
    const k = await kit()
    await k.golden("fra")
    k.counter.fake.update((state) => { state.disabledRegions = ["nyc"] })
    const at = new Date().toISOString()
    await k.write(workRecord("legacy", { region: "nyc", laptopDirectory: k.project, pendingCreate: { at, image: IMAGE } }))
    k.reset()
    const result = (await k.runs.boxd_ensure({ workId: "legacy", region: "fra", wait: "none" }, k.call())) as EnsureResult
    expect(result).toMatchObject({ state: "starting", region: "fra", created: true })
    expect(k.calls().filter((entry) => entry.startsWith("machine get oc-legacy --region nyc"))).toHaveLength(1)
    expect(k.calls().filter((entry) => entry.startsWith("machine new oc-legacy ")).map((entry) => entry.split("--region ")[1]?.split(" ")[0])).toEqual(["fra"])
    expect((await k.record("legacy"))?.region).toBe("fra")
  })
})

describe("boxd_ensure: adoption (L-b)", () => {
  test("an oc-<id> with the plugin's labels is adopted, its id read with one get, within the adoption budget", async () => {
    const k = await kit()
    const machine = await owned(k, "found")
    k.reset()
    const call = k.call()
    const result = (await k.runs.boxd_ensure({ workId: "found" }, call)) as EnsureResult
    expect(result).toMatchObject({ state: "ready", machineId: machine.id, created: false, adopted: true })
    expect((await k.record("found"))?.machineId as string | null | undefined).toBe(machine.id)
    expect(budgetProblems(row("boxd_ensure", "adopting"), k.counter.count(call.id))).toEqual([])
  })

  test("an oc-<id> with the plugin's labels but no ledger label gets only the ledger label", async () => {
    const k = await kit()
    const machine = await owned(k, "older", { labels: { owner: "boxd", role: "session", work: "older" } })
    k.reset()
    const result = (await k.runs.boxd_ensure({ workId: "older" }, k.call())) as EnsureResult
    expect(result).toMatchObject({ state: "ready", machineId: machine.id, adopted: true })
    const ledger = await k.services.ledger.id({ call: { callId: "id", source: "boxd_ensure" } })
    expect(k.calls().filter((entry) => entry.startsWith("machine label"))).toEqual([`machine label set ${machine.id} ledger ${ledger} --region fra`])
  })

  test("an oc-<id> that carries another ledger's label is refused NOT_OURS and keeps it; adopt: true takes it over", async () => {
    const k = await kit()
    const labels = { owner: "boxd", role: "session", work: "theirs", ledger: "ffffffffff" }
    const machine = await owned(k, "theirs", { labels })
    const labelsOf = () => k.counter.fake.read().machines.find((entry) => entry.id === machine.id)?.labels
    const error = await errorOf(k.runs.boxd_ensure({ workId: "theirs" }, k.call()))
    expect(error.code).toBe("NOT_OURS")
    expect(error.what).toContain("another ledger")
    expect(k.calls().filter((entry) => entry.startsWith("machine label"))).toEqual([])
    expect(labelsOf()).toMatchObject({ ledger: "ffffffffff" })
    const adopted = (await k.runs.boxd_ensure({ workId: "theirs", adopt: true }, k.call())) as EnsureResult
    expect(adopted).toMatchObject({ state: "ready", machineId: machine.id, adopted: true })
    expect(labelsOf()).toMatchObject({ ledger: await k.services.ledger.id({ call: { callId: "id", source: "boxd_ensure" } }) })
  })

  test("an oc-<id> without the labels is refused NOT_OURS, with no setup, clone or resize; adopt: true takes it over", async () => {
    const k = await kit()
    const machine = k.counter.fake.machine({ name: "oc-stranger", region: "fra", labels: { team: "data" } })
    const error = await errorOf(k.runs.boxd_ensure({ workId: "stranger", repo: "https://github.com/o/r", size: "4x16" }, k.call()))
    expect(error.code).toBe("NOT_OURS")
    expect(k.calls().filter((entry) => !entry.startsWith("machine list"))).toEqual([])
    const adopted = (await k.runs.boxd_ensure({ workId: "stranger", adopt: true }, k.call())) as EnsureResult
    expect(adopted).toMatchObject({ state: "ready", machineId: machine.id, adopted: true })
    expect(k.counter.fake.read().machines.find((entry) => entry.id === machine.id)?.labels).toMatchObject({ owner: "boxd", role: "session", work: "stranger", team: "data", ledger: await k.services.ledger.id({ call: { callId: "id", source: "boxd_ensure" } }) })
  })

  test("two regions holding oc-<id> answer NOT_OURS naming both", async () => {
    const k = await kit()
    k.counter.fake.machine({ name: "oc-twin", region: "fra", labels: { owner: "boxd" } })
    k.counter.fake.machine({ name: "oc-twin", region: "nyc", labels: { owner: "boxd" } })
    const error = await errorOf(k.runs.boxd_ensure({ workId: "twin" }, k.call()))
    expect(error.code).toBe("NOT_OURS")
    expect(error.what).toContain("fra and nyc")
  })

  test("a create that landed after its intent was recorded is adopted by the next ensure", async () => {
    const k = await kit()
    await k.write(workRecord("landed", { pendingCreate: { at: new Date().toISOString(), image: IMAGE } }))
    const machine = await owned(k, "landed")
    const result = (await k.runs.boxd_ensure({ workId: "landed" }, k.call())) as EnsureResult
    expect(result).toMatchObject({ state: "ready", machineId: machine.id, created: false })
    expect((await k.record("landed"))?.pendingCreate).toBeUndefined()
  })
})

describe("boxd_ensure select orphans", () => {
  /** An orphan machine with the helper installed and a checkout in its work folder, as an operator's own session leaves it. */
  async function seeded(k: Kit, workId: string, labels: Record<string, string>, options: { status?: string; remote?: string; session?: { busy: boolean; needsInput?: boolean } } = {}) {
    const machine = k.counter.fake.machine({ name: `oc-${workId}`, region: "fra", labels })
    await k.install(machine.region, machine.name, machine.id)
    if (options.status) k.counter.fake.update((state) => { state.machines.find((entry) => entry.id === machine.id)!.status = options.status! })
    const directory = join(k.counter.fake.disk(machine), "home/boxd/work", workId)
    Bun.spawnSync(["git", "-C", directory, "init", "--quiet"])
    writeFileSync(join(directory, "README.md"), `# ${workId}\n`)
    Bun.spawnSync(["git", "-C", directory, "add", "."])
    Bun.spawnSync(["git", "-C", directory, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "init"])
    if (options.remote) Bun.spawnSync(["git", "-C", directory, "remote", "add", "origin", options.remote])
    if (options.session) {
      k.guest.sessions.set(`ses_${workId}`, { id: `ses_${workId}`, busy: options.session.busy, directory: `/home/boxd/work/${workId}`, messages: [], inbox: [], updated: Date.now() })
      if (options.session.needsInput) k.guest.pending.set(`ses_${workId}`, "permission")
      // The guest's describe reads root sessions from the OpenCode store; the fake server only answers the live state.
      const store = join(k.counter.fake.disk(machine), "home/boxd/.local/share/opencode")
      mkdirSync(store, { recursive: true })
      const db = new Database(join(store, "opencode.db"))
      db.run("create table session_v2 (id text, parent_id text, directory text, time_busy integer, time_idle integer)")
      db.run("insert into session_v2 values (?, ?, ?, ?, ?)", [`ses_${workId}`, null, `/home/boxd/work/${workId}`, options.session.busy ? 2 : null, options.session.busy ? null : 2])
      db.close()
    }
    return machine
  }

  /** A work the build before the rebuild started: its labels, its old helper folder and its busy root session. */
  function oldBuildOrphan(k: Kit, workId: string) {
    const machine = k.counter.fake.machine({ name: `oc-${workId}`, region: "fra", labels: { owner: "opencode-boxd", role: "session", work: workId } })
    const disk = k.counter.fake.disk(machine)
    const directory = join(disk, "home/boxd/work", workId)
    mkdirSync(directory, { recursive: true })
    Bun.spawnSync(["git", "-C", directory, "init", "--quiet"])
    writeFileSync(join(directory, "README.md"), `# ${workId}\n`)
    Bun.spawnSync(["git", "-C", directory, "add", "."])
    Bun.spawnSync(["git", "-C", directory, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "init"])
    const legacyHome = join(disk, "home/boxd/.opencode-boxd")
    mkdirSync(legacyHome, { recursive: true })
    writeFileSync(join(legacyHome, "guest.py"), "# the old build's helper\n")
    writeFileSync(join(legacyHome, "password"), "old-server-password\n")
    writeFileSync(join(legacyHome, "server.pid"), "4242\n")
    const session = `ses_${workId}`
    k.guest.sessions.set(session, { id: session, busy: true, directory: `/home/boxd/work/${workId}`, messages: [], inbox: [], updated: Date.now() })
    const store = join(disk, "home/boxd/.local/share/opencode")
    mkdirSync(store, { recursive: true })
    const db = new Database(join(store, "opencode.db"))
    db.run("create table session_v2 (id text, parent_id text, directory text, time_busy integer, time_idle integer)")
    db.run("insert into session_v2 values (?, ?, ?, ?, ?)", [session, null, `/home/boxd/work/${workId}`, 2, null])
    db.close()
    return { machine, disk, legacyHome }
  }

  test("adopts the busy and idle orphans only, with their records and labels, and touches neither tree nor server", async () => {
    const k = await kit({ options: { keep: ["team=lead"] } })
    const busy = await seeded(k, "busy", { owner: "boxd", role: "session", work: "busy" }, { remote: "https://github.com/o/busy", session: { busy: true } })
    const idle = await seeded(k, "idle", { owner: "boxd", role: "session", work: "idle" }, { remote: "https://github.com/o/idle", session: { busy: false } })
    k.counter.fake.machine({ name: "oc-theirs", region: "fra", labels: { owner: "boxd", role: "session", work: "theirs", ledger: "ffffffffff" } })
    k.counter.fake.machine({ name: "lead-boxd", region: "fra", labels: { team: "lead" } })
    k.counter.fake.machine({ name: "oc-not-a-session", region: "fra", labels: {} })
    const before = new Map([busy, idle].map((machine) => [machine.id, readFileSync(join(k.counter.fake.disk(machine), ".opencode-version"), "utf8")]))
    k.reset()
    const started = Date.now()
    const result = (await k.runs.boxd_ensure({ select: "orphans" }, k.call())) as ListResult<OrphanResult>
    expect(result.select).toBe("orphans")
    expect(result.results.filter((item) => item.state === "adopted").map((item) => [(item as OrphanResult).workId, (item as OrphanResult).why])).toEqual([
      ["busy", "busy; adopted and left running"],
      ["idle", "idle; adopted and left running"],
    ])
    const ledger = await k.services.ledger.id({ call: { callId: "id", source: "boxd_ensure" } })
    const records = await Promise.all([k.record("busy"), k.record("idle")])
    expect(records[0]).toMatchObject({
      state: "open",
      region: "fra",
      machineId: busy.id,
      guestDirectory: "/home/boxd/work/busy",
      repo: { url: "https://github.com/o/busy" },
      session: { rootId: "ses_busy" },
      adopted: { from: "orphan", busy: true },
    })
    expect(records[1]).toMatchObject({ machineId: idle.id, guestDirectory: "/home/boxd/work/idle", session: { rootId: "ses_idle" }, adopted: { from: "orphan" } })
    expect(records[1]!.adopted?.busy).toBeUndefined()
    expect(records[1]!.adopted?.needsInput).toBeUndefined()
    const labels = new Map(k.counter.fake.read().machines.map((machine) => [machine.id, machine.labels]))
    for (const [machine, workId] of [[busy, "busy"], [idle, "idle"]] as const) {
      expect(labels.get(machine.id)).toMatchObject({ owner: "boxd", role: "session", work: workId, ledger })
    }
    expect(labels.get("vm_0003")).toEqual({ owner: "boxd", role: "session", work: "theirs", ledger: "ffffffffff" })
    expect(labels.get("vm_0004")).toEqual({ team: "lead" })
    expect(labels.get("vm_0005")).toEqual({})
    // No setup, clone, upgrade, resize or wake ran: the only guest action is describe.
    expect(k.counter.fake.spawns().filter((spawn) => spawn.startedAt >= started && spawn.action).map((spawn) => spawn.action)).toEqual(["describe", "describe"])
    expect(k.calls().some((call) => /^machine (new|cp|resize|reboot|wake|hibernate)/.test(call))).toBe(false)
    for (const machine of [busy, idle]) expect(readFileSync(join(k.counter.fake.disk(machine), ".opencode-version"), "utf8")).toBe(before.get(machine.id) ?? "")
    // The machines stay running, as adopted.
    expect(k.counter.fake.read().machines.filter((machine) => [busy.id, idle.id].includes(machine.id)).every((machine) => machine.status === "running")).toBe(true)

    k.reset()
    const againStarted = Date.now()
    const again = (await k.runs.boxd_ensure({ select: "orphans" }, k.call())) as ListResult<OrphanResult>
    expect(again.results.filter((item) => item.state === "adopted")).toEqual([])
    expect(k.calls().some((call) => call.startsWith("machine label"))).toBe(false)
    expect(k.counter.fake.spawns().filter((spawn) => spawn.startedAt >= againStarted && spawn.action)).toEqual([])
  })

  test("a work the build before the rebuild started is taken over with its server and session, and the old build is fenced off", async () => {
    const k = await kit()
    const machine = k.counter.fake.machine({ name: "oc-old", region: "fra", labels: { owner: "old-build", role: "session", work: "old" } })
    const disk = k.counter.fake.disk(machine)
    const directory = join(disk, "home/boxd/work/old")
    mkdirSync(directory, { recursive: true })
    Bun.spawnSync(["git", "-C", directory, "init", "--quiet"])
    writeFileSync(join(directory, "README.md"), "# old\n")
    Bun.spawnSync(["git", "-C", directory, "add", "."])
    Bun.spawnSync(["git", "-C", directory, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "init"])
    const legacyHome = join(disk, "home/boxd/.opencode-boxd")
    mkdirSync(legacyHome, { recursive: true })
    writeFileSync(join(legacyHome, "guest.py"), "# the old build's helper\n")
    writeFileSync(join(legacyHome, "password"), "old-server-password\n")
    writeFileSync(join(legacyHome, "server.pid"), "4242\n")
    k.guest.sessions.set("ses_old", { id: "ses_old", busy: true, directory: "/home/boxd/work/old", messages: [], inbox: [], updated: Date.now() })
    const store = join(disk, "home/boxd/.local/share/opencode")
    mkdirSync(store, { recursive: true })
    const db = new Database(join(store, "opencode.db"))
    db.run("create table session_v2 (id text, parent_id text, directory text, time_busy integer, time_idle integer)")
    db.run("insert into session_v2 values (?, ?, ?, ?, ?)", ["ses_old", null, "/home/boxd/work/old", 2, null])
    db.close()

    const listed = k.counter.fake.read().machines.find((entry) => entry.id === machine.id)!
    const row: MachineRow = { name: listed.name, region: "fra", id: null, status: "running", size: "2x8", labels: listed.labels, sharing: "private", isolated: false }
    expect(machineSummary(classifyMachines([row], [], "0123456789", []), 10).orphans[0]?.next).toBe('boxd_ensure({ select: "orphans" }) adopts it')

    k.reset()
    const started = Date.now()
    const result = (await k.runs.boxd_ensure({ select: "orphans" }, k.call())) as ListResult<OrphanResult>
    expect(result.results[0]).toMatchObject({ state: "adopted", machine: "oc-old", workId: "old", why: "busy; adopted and left running" })
    expect(await k.record("old")).toMatchObject({ state: "open", machineId: machine.id, guestDirectory: "/home/boxd/work/old", session: { rootId: "ses_old" }, adopted: { from: "orphan" } })
    // The old server's password and pid are this helper's now; nothing was started, set up or prompted. The first
    // legacy call finds no helper, so the plugin uploads its own, which installs itself and acts.
    expect(readFileSync(join(disk, "home/boxd/.boxd-plugin/password"), "utf8")).toBe("old-server-password\n")
    expect(readFileSync(join(disk, "home/boxd/.boxd-plugin/server.pid"), "utf8")).toBe("4242\n")
    expect(k.counter.fake.spawns().filter((spawn) => spawn.startedAt >= started && spawn.action).map((spawn) => spawn.action)).toEqual(["legacy", "legacy", "describe", "legacy"])
    // The old helper is kept beside a stub that refuses every call from the old build.
    expect(readFileSync(join(legacyHome, "guest.py.moved"), "utf8")).toBe("# the old build's helper\n")
    const stub = Bun.spawnSync(["python3", join(legacyHome, "guest.py")], { stdin: new Blob(['{"action":"phase"}']) })
    expect(stub.exitCode).toBe(1)
    expect(JSON.parse(stub.stdout.toString())).toMatchObject({ ok: false, protocol: 1, error: "WORK_MOVED" })
    const ledger = await k.services.ledger.id({ call: { callId: "id", source: "boxd_ensure" } })
    expect(k.counter.fake.read().machines.find((entry) => entry.id === machine.id)?.labels).toMatchObject({ owner: "boxd", role: "session", work: "old", ledger })
  })

  test("a failed legacy step skips the orphan with its reason, and the next call takes it over", async () => {
    const k = await kit()
    const adopt = oldBuildOrphan(k, "old-adopt")
    const fence = oldBuildOrphan(k, "old-fence")
    // The old server's sign-in cannot be copied: the target path is a folder.
    mkdirSync(join(adopt.disk, "home/boxd/.boxd-plugin/password"), { recursive: true })
    // The fence cannot put its stub at the old helper's path: that path is a folder, so adopt and describe succeed first.
    rmSync(join(fence.legacyHome, "guest.py"), { force: true })
    mkdirSync(join(fence.legacyHome, "guest.py"), { recursive: true })

    const first = (await k.runs.boxd_ensure({ select: "orphans" }, k.call())) as ListResult<OrphanResult>
    const skipped = new Map(first.results.map((item) => [(item as OrphanResult).workId, item as OrphanResult]))
    expect(skipped.get("old-adopt")).toMatchObject({ state: "skipped", machine: "oc-old-adopt", error: "GUEST_FAILED" })
    expect(skipped.get("old-adopt")?.why).toContain("its old server was not taken over")
    expect(skipped.get("old-adopt")?.next).toBe('boxd_ensure({ select: "orphans" }) tries again')
    expect(skipped.get("old-fence")).toMatchObject({ state: "skipped", machine: "oc-old-fence", error: "GUEST_FAILED" })
    expect(skipped.get("old-fence")?.why).toContain("the old build was not fenced off")
    expect(skipped.get("old-fence")?.next).toBe('boxd_ensure({ select: "orphans" }) tries again')
    const before = new Map(k.counter.fake.read().machines.map((entry) => [entry.id, entry.labels]))
    expect(before.get(adopt.machine.id)).toEqual({ owner: "opencode-boxd", role: "session", work: "old-adopt" })
    expect(before.get(fence.machine.id)).toEqual({ owner: "opencode-boxd", role: "session", work: "old-fence" })
    expect(await k.record("old-adopt")).toBeUndefined()
    expect(await k.record("old-fence")).toBeUndefined()
    expect(k.calls().some((call) => call.startsWith("machine label"))).toBe(false)

    // Clear each failure: the next call adopts both, with the labels and records the first call never wrote.
    rmSync(join(adopt.disk, "home/boxd/.boxd-plugin/password"), { recursive: true, force: true })
    rmSync(join(fence.legacyHome, "guest.py"), { recursive: true, force: true })
    rmSync(join(fence.legacyHome, "guest.py.moved"), { force: true })
    writeFileSync(join(fence.legacyHome, "guest.py"), "# the old build's helper\n")
    const second = (await k.runs.boxd_ensure({ select: "orphans" }, k.call())) as ListResult<OrphanResult>
    expect(second.results.filter((item) => item.state === "adopted").map((item) => (item as OrphanResult).workId).sort()).toEqual(["old-adopt", "old-fence"])
    const ledger = await k.services.ledger.id({ call: { callId: "id", source: "boxd_ensure" } })
    const after = new Map(k.counter.fake.read().machines.map((entry) => [entry.id, entry.labels]))
    for (const [machine, workId] of [[adopt.machine, "old-adopt"], [fence.machine, "old-fence"]] as const) {
      expect(after.get(machine.id)).toMatchObject({ owner: "boxd", role: "session", work: workId, ledger })
      expect(await k.record(workId)).toMatchObject({ state: "open", machineId: machine.id, session: { rootId: `ses_${workId}` }, adopted: { from: "orphan", busy: true } })
    }
    expect(readFileSync(join(fence.legacyHome, "guest.py.moved"), "utf8")).toBe("# the old build's helper\n")
  })

  test("adoption keeps what describe said of a root session waiting on a person", async () => {
    const k = await kit()
    await seeded(k, "waiting", { owner: "boxd", role: "session", work: "waiting" }, { session: { busy: false, needsInput: true } })
    const result = (await k.runs.boxd_ensure({ select: "orphans" }, k.call())) as ListResult<OrphanResult>
    expect(result.results[0]).toMatchObject({ state: "adopted", workId: "waiting", why: "waiting on a person; adopted and left running" })
    expect(await k.record("waiting")).toMatchObject({
      session: { rootId: "ses_waiting" },
      adopted: { from: "orphan", needsInput: "permission" },
    })
    expect((await k.record("waiting"))!.adopted?.busy).toBeUndefined()
  })

  test("an adopted orphan's work.* labels are read back into its record", async () => {
    const k = await kit()
    const labels = {
      owner: "boxd",
      role: "session",
      work: "labelled",
      "work.product": "checkout",
      "work.role": "lane",
      "work.feature": "boxd-plugin/59",
      "work.task": "boxd-plugin/130",
    }
    const machine = await seeded(k, "labelled", labels)
    const result = (await k.runs.boxd_ensure({ select: "orphans" }, k.call())) as ListResult<OrphanResult>
    expect(result.results[0]).toMatchObject({ state: "adopted", machine: "oc-labelled", workId: "labelled" })
    expect((await k.record("labelled"))?.labels).toEqual({ product: "checkout", role: "lane", feature: "boxd-plugin/59", task: "boxd-plugin/130" })
    expect(k.counter.fake.read().machines.find((entry) => entry.id === machine.id)?.labels).toMatchObject(labels)
  })

  test("a shared orphan and an isolated orphan are skipped, with no labels from this ledger and no record", async () => {
    const k = await kit()
    const labels = { owner: "boxd", role: "session" }
    const shared = k.counter.fake.machine({ name: "oc-shared", region: "fra", labels: { ...labels, work: "shared" }, sharing: "shared" })
    const isolated = k.counter.fake.machine({ name: "oc-isolated", region: "fra", labels: { ...labels, work: "isolated" }, isolated: true })
    k.reset()
    const result = (await k.runs.boxd_ensure({ select: "orphans" }, k.call())) as ListResult<OrphanResult>
    const byWork = new Map(result.results.map((item) => [(item as OrphanResult).workId, item as OrphanResult]))
    expect(byWork.get("shared")).toMatchObject({ state: "skipped", machine: "oc-shared", why: "it is shared with the organisation" })
    expect(byWork.get("isolated")).toMatchObject({ state: "skipped", machine: "oc-isolated", why: "it is isolated" })
    const after = new Map(k.counter.fake.read().machines.map((machine) => [machine.id, machine.labels]))
    expect(after.get(shared.id)).toEqual({ owner: "boxd", role: "session", work: "shared" })
    expect(after.get(isolated.id)).toEqual({ owner: "boxd", role: "session", work: "isolated" })
    expect(await k.record("shared")).toBeUndefined()
    expect(await k.record("isolated")).toBeUndefined()
    expect(k.calls().some((call) => call.startsWith("machine label"))).toBe(false)
  })

  test("a describe that fails is skipped with its error, and no record is written", async () => {
    const k = await kit()
    k.counter.fake.machine({ name: "oc-unready", region: "fra", labels: { owner: "boxd", role: "session", work: "unready" } })
    const result = (await k.runs.boxd_ensure({ select: "orphans" }, k.call())) as ListResult<OrphanResult>
    expect(result.results).toHaveLength(1)
    expect(result.results[0]).toMatchObject({ state: "skipped", machine: "oc-unready", workId: "unready", error: "GUEST_FAILED" })
    expect((result.results[0] as OrphanResult).why).toContain("describe failed")
    expect(await k.record("unready")).toBeUndefined()
    expect(k.calls().some((call) => call.startsWith("machine label"))).toBe(false)
  })

  test("a hibernated orphan is woken to be read, then adopted with nothing else changed", async () => {
    const k = await kit()
    const machine = await seeded(k, "sleepy", { owner: "boxd", role: "session", work: "sleepy" }, { status: "hibernated" })
    k.reset()
    const started = Date.now()
    const result = (await k.runs.boxd_ensure({ select: "orphans" }, k.call())) as ListResult<OrphanResult>
    expect(result.results[0]).toMatchObject({ state: "adopted", machine: "oc-sleepy", workId: "sleepy" })
    expect(k.calls()).toContain(`machine wake ${machine.id} --region fra --json`)
    expect(k.counter.fake.read().machines.find((entry) => entry.id === machine.id)?.status).toBe("running")
    expect(k.counter.fake.spawns().filter((spawn) => spawn.startedAt >= started && spawn.action).map((spawn) => spawn.action)).toEqual(["describe"])
  })
})

describe("boxd_ensure select orphans with workIds or limit", () => {
  /** An orphan machine with the helper installed and a checkout in its work folder, as an operator's own session leaves it. */
  async function seeded(k: Kit, workId: string, labels: Record<string, string> = { owner: "boxd", role: "session", work: workId }, options: { status?: string; region?: "fra" | "nyc"; sharing?: "private" | "shared"; isolated?: boolean } = {}) {
    const machine = k.counter.fake.machine({ name: `oc-${workId}`, region: options.region ?? "fra", labels, ...(options.sharing ? { sharing: options.sharing } : {}), ...(options.isolated ? { isolated: true } : {}) })
    await k.install(machine.region, machine.name, machine.id)
    if (options.status) {
      const status = options.status
      k.counter.fake.update((state) => {
        const entry = state.machines.find((row) => row.id === machine.id)
        if (entry) entry.status = status
      })
    }
    const directory = join(k.counter.fake.disk(machine), "home/boxd/work", workId)
    mkdirSync(directory, { recursive: true })
    Bun.spawnSync(["git", "-C", directory, "init", "--quiet"])
    writeFileSync(join(directory, "README.md"), `# ${workId}\n`)
    Bun.spawnSync(["git", "-C", directory, "add", "."])
    Bun.spawnSync(["git", "-C", directory, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "init"])
    return machine
  }

  const adoptedIds = (result: ListResult<OrphanResult>) => result.results.flatMap((item) => (item as OrphanResult).state === "adopted" && (item as OrphanResult).workId ? [(item as OrphanResult).workId] : [])

  test("limit adopts at most that many actionable orphans, in machine name order, and leaves the rest for later", async () => {
    const k = await kit()
    for (const workId of ["charlie", "alpha", "bravo"]) await seeded(k, workId)
    k.reset()
    const first = (await k.runs.boxd_ensure({ select: "orphans", limit: 2 }, k.call())) as ListResult<OrphanResult>
    expect(adoptedIds(first)).toEqual(["alpha", "bravo"])
    expect(first.results).toHaveLength(2)
    expect(await k.record("alpha")).toMatchObject({ state: "open", adopted: { from: "orphan" } })
    expect(await k.record("charlie")).toBeUndefined()

    k.reset()
    const second = (await k.runs.boxd_ensure({ select: "orphans", limit: 2 }, k.call())) as ListResult<OrphanResult>
    expect(adoptedIds(second)).toEqual(["charlie"])
    expect(await k.record("charlie")).toMatchObject({ state: "open", adopted: { from: "orphan" } })
  })

  test("limit counts only eligible orphans, so an ineligible one that sorts first never takes a place in the batch", async () => {
    const k = await kit()
    // An ineligible orphan that is actionable, and so sorts first: a record in fra names the work a-holding, while the
    // listing holds an unrecorded oc-a-holding in nyc. Names sort before oc-alpha, and actionable ones sort before the
    // rest, so a limit applied before the eligibility filter would adopt oc-a-holding instead of oc-alpha.
    await k.write(workRecord("a-holding", { state: "open" }))
    await seeded(k, "a-holding", undefined, { region: "nyc" })
    // Two more the call may not adopt: a shared machine and one that is not a session machine. Both are not actionable,
    // so they sort after every actionable orphan and only prove the filter keeps them out of the batch it does take.
    await k.counter.fake.machine({ name: "oc-aaa-shared", region: "fra", labels: { owner: "boxd", role: "session", shared: "aaa" } })
    await k.counter.fake.machine({ name: "oc-aab-not-session", region: "fra", labels: {} })
    await seeded(k, "alpha")
    await seeded(k, "zebra")
    const result = (await k.runs.boxd_ensure({ select: "orphans", limit: 1 }, k.call())) as ListResult<OrphanResult>
    expect(adoptedIds(result)).toEqual(["alpha"])
    expect(await k.record("alpha")).toMatchObject({ state: "open", adopted: { from: "orphan" } })
    expect(await k.record("zebra")).toBeUndefined()
    expect(await k.record("a-holding")).toMatchObject({ state: "open" })
    // The nyc machine stayed untouched: no guest read and no label on it.
    expect(k.counter.fake.read().machines.find((entry) => entry.name === "oc-a-holding" && entry.region === "nyc")?.labels).toEqual({ owner: "boxd", role: "session", work: "a-holding" })
  })

  test("workIds adopts only the named orphans, returns no unrequested machine, and answers an unknown id as skipped", async () => {
    const k = await kit()
    await seeded(k, "wanted")
    await seeded(k, "other")
    k.counter.fake.machine({ name: "oc-not-a-session", region: "fra", labels: {} })
    const started = Date.now()
    const result = (await k.runs.boxd_ensure({ select: "orphans", workIds: ["wanted", "absent"] }, k.call())) as ListResult<OrphanResult>
    expect(adoptedIds(result)).toEqual(["wanted"])
    const byWork = new Map(result.results.map((item) => [(item as OrphanResult).workId, item as OrphanResult]))
    expect(byWork.get("absent")).toMatchObject({ state: "skipped", workId: "absent", machine: "oc-absent" })
    expect(byWork.get("absent")?.why).toContain("no machine in the organisation is named oc-absent")
    expect(byWork.has("other")).toBe(false)
    expect(byWork.has("not-a-session")).toBe(false)
    expect(result.results).toHaveLength(2)
    expect(await k.record("other")).toBeUndefined()
    expect(k.counter.fake.spawns().filter((spawn) => spawn.startedAt >= started && spawn.action).map((spawn) => spawn.action)).toEqual(["describe"])
  })

  test("workIds adopts a pre-rebuild owner=opencode-boxd orphan and leaves the other orphans alone", async () => {
    const k = await kit()
    const machine = k.counter.fake.machine({ name: "oc-old", region: "fra", labels: { owner: "opencode-boxd", role: "session", work: "old" } })
    const disk = k.counter.fake.disk(machine)
    const directory = join(disk, "home/boxd/work/old")
    mkdirSync(directory, { recursive: true })
    Bun.spawnSync(["git", "-C", directory, "init", "--quiet"])
    writeFileSync(join(directory, "README.md"), "# old\n")
    Bun.spawnSync(["git", "-C", directory, "add", "."])
    Bun.spawnSync(["git", "-C", directory, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "init"])
    const legacyHome = join(disk, "home/boxd/.opencode-boxd")
    mkdirSync(legacyHome, { recursive: true })
    writeFileSync(join(legacyHome, "guest.py"), "# the old build's helper\n")
    writeFileSync(join(legacyHome, "password"), "old-server-password\n")
    writeFileSync(join(legacyHome, "server.pid"), "4242\n")
    k.guest.sessions.set("ses_old", { id: "ses_old", busy: false, directory: "/home/boxd/work/old", messages: [], inbox: [], updated: Date.now() })
    const store = join(disk, "home/boxd/.local/share/opencode")
    mkdirSync(store, { recursive: true })
    const db = new Database(join(store, "opencode.db"))
    db.run("create table session_v2 (id text, parent_id text, directory text, time_busy integer, time_idle integer)")
    db.run("insert into session_v2 values (?, ?, ?, ?, ?)", ["ses_old", null, "/home/boxd/work/old", null, 2])
    db.close()
    await seeded(k, "fresh")

    const result = (await k.runs.boxd_ensure({ select: "orphans", workIds: ["old"] }, k.call())) as ListResult<OrphanResult>
    expect(adoptedIds(result)).toEqual(["old"])
    expect(result.results).toHaveLength(1)
    expect(await k.record("old")).toMatchObject({ state: "open", machineId: machine.id, guestDirectory: "/home/boxd/work/old", session: { rootId: "ses_old" }, adopted: { from: "orphan" } })
    expect(await k.record("fresh")).toBeUndefined()
    expect(k.counter.fake.read().machines.find((entry) => entry.id === machine.id)?.labels).toMatchObject({ owner: "boxd", role: "session", work: "old" })
  })

  test("a scoped call's pending next names its own work ids, never an unscoped selector", async () => {
    // A bound that ends before any item starts: every item answers cancelled, with the call that carries it on.
    const k = await kit({ seam: { boundMs: 0 } })
    await seeded(k, "alpha")
    await seeded(k, "bravo")
    const named = (await k.runs.boxd_ensure({ select: "orphans", workIds: ["alpha", "bravo"] }, k.call())) as ListResult<OrphanResult>
    expect(named.results.map((item) => (item as OrphanResult).next)).toEqual(['boxd_ensure({ select: "orphans", workIds: ["alpha", "bravo"] })', 'boxd_ensure({ select: "orphans", workIds: ["alpha", "bravo"] })'])
    // A limit names the batch it took, so the next call does not silently adopt a different one.
    const limited = (await k.runs.boxd_ensure({ select: "orphans", limit: 1 }, k.call())) as ListResult<OrphanResult>
    expect(limited.results.map((item) => (item as OrphanResult).next)).toEqual(['boxd_ensure({ select: "orphans", workIds: ["alpha"] })'])
    // Without either field the whole-selector retry stands.
    const bare = (await k.runs.boxd_ensure({ select: "orphans" }, k.call())) as ListResult<OrphanResult>
    expect(bare.results.every((item) => (item as OrphanResult).next === 'boxd_ensure({ select: "orphans" })')).toBe(true)
    expect(await k.record("alpha")).toBeUndefined()
  })

  test("workIds with more than one orphan machine for the id skips both, so no adoption guesses", async () => {
    const k = await kit()
    await seeded(k, "twin", undefined, { region: "fra" })
    await seeded(k, "twin", undefined, { region: "nyc" })
    const result = (await k.runs.boxd_ensure({ select: "orphans", workIds: ["twin"] }, k.call())) as ListResult<OrphanResult>
    expect(result.results).toHaveLength(1)
    const answer = result.results[0] as OrphanResult
    expect(answer.state).toBe("skipped")
    expect(answer.workId).toBe("twin")
    expect(answer.why).toContain("2 orphan machines name the work twin")
    expect(await k.record("twin")).toBeUndefined()
    expect(k.calls().some((call) => call.startsWith("machine label"))).toBe(false)
  })

  test("dryRun marks a shared orphan, an isolated orphan and a name that is not oc-<id> with their next step, so only an adoptable orphan has none", async () => {
    const k = await kit()
    // A listing that carries isolation, as boxd's will: until then a call reads the machine itself, which a dry run does not.
    k.counter.fake.update((state) => {
      state.listIsolation = true
    })
    await seeded(k, "ready-one")
    // A private machine another work made shared holds one slot per work, so it is never one work; a `role=session` one
    // marked shared is not actionable either.
    const shared = k.counter.fake.machine({ name: "oc-shared-team", region: "fra", labels: { owner: "boxd", role: "session", shared: "team" } })
    await k.install(shared.region, shared.name, shared.id)
    await seeded(k, "teammate", undefined, { sharing: "shared" })
    await seeded(k, "isolated-one", undefined, { isolated: true })
    await seeded(k, "no-name", { owner: "boxd", role: "session", work: "no-name" })
    k.counter.fake.machine({ name: "plain-machine", region: "fra", labels: { owner: "boxd", role: "session" } })
    const started = Date.now()
    const result = (await k.runs.boxd_ensure({ select: "orphans", dryRun: true }, k.call())) as ListResult<OrphanResult>
    const byMachine = new Map(result.results.map((item) => [(item as OrphanResult).machine, item as OrphanResult]))
    expect(byMachine.get("oc-ready-one")).toMatchObject({ state: "skipped", workId: "ready-one" })
    expect(byMachine.get("oc-ready-one")?.next).toBeUndefined()
    expect(byMachine.get("oc-shared-team")).toMatchObject({ state: "skipped", why: "it is a shared machine, which holds a slot per work", next: "leave it: a shared machine holds a slot per work" })
    expect(byMachine.get("oc-teammate")).toMatchObject({ state: "skipped", why: "it is shared with the organisation", next: "leave it: a shared machine loses its guest sign-in when shared" })
    expect(byMachine.get("oc-isolated-one")).toMatchObject({ state: "skipped", why: "it is isolated", next: "leave it: an isolated machine has no git integration or in-VM CLI" })
    expect(byMachine.get("plain-machine")).toMatchObject({ state: "skipped", why: "its name is not oc-<id>, so no work id can be recorded" })
    expect(byMachine.get("plain-machine")?.next).toContain("boxd machine rename")
    // A dry run writes nothing, labels nothing and reads no guest.
    expect(await k.record("ready-one")).toBeUndefined()
    expect(k.calls().some((call) => call.startsWith("machine label") || call.startsWith("machine wake"))).toBe(false)
    expect(k.counter.fake.spawns().filter((spawn) => spawn.startedAt >= started && spawn.action)).toEqual([])
  })

  test("dryRun takes workIds and limit too, so the answer names only what the call would act on", async () => {
    const k = await kit()
    for (const workId of ["alpha", "bravo", "charlie"]) await seeded(k, workId)
    const named = (await k.runs.boxd_ensure({ select: "orphans", dryRun: true, workIds: ["bravo"] }, k.call())) as ListResult<OrphanResult>
    expect(named.results.map((item) => (item as OrphanResult).workId)).toEqual(["bravo"])
    const capped = (await k.runs.boxd_ensure({ select: "orphans", dryRun: true, limit: 2 }, k.call())) as ListResult<OrphanResult>
    expect(capped.results.map((item) => (item as OrphanResult).workId)).toEqual(["alpha", "bravo"])
  })

  test("workIds and limit are refused with workId, works, select registry, or a repeated id", async () => {
    const k = await kit()
    const withWorkId = await errorOf(k.runs.boxd_ensure({ workId: "one", workIds: ["one"] }, k.call()))
    expect(withWorkId.code).toBe("NAME_INVALID")
    expect(withWorkId.details?.field).toBe("workIds")
    const withWorks = await errorOf(k.runs.boxd_ensure({ works: [{ workId: "one" }], limit: 1 }, k.call()))
    expect(withWorks.code).toBe("NAME_INVALID")
    expect(withWorks.details?.field).toBe("limit")
    const registry = await errorOf(k.runs.boxd_ensure({ select: "registry", workIds: ["one"] }, k.call()))
    expect(registry.code).toBe("NAME_INVALID")
    expect(registry.details?.field).toBe("workIds")
    const doubled = await errorOf(k.runs.boxd_ensure({ select: "orphans", workIds: ["one", "one"] }, k.call()))
    expect(doubled.code).toBe("NAME_INVALID")
    expect(doubled.details?.field).toBe("workIds")
    const empty = await errorOf(k.runs.boxd_ensure({ select: "orphans", workIds: [] }, k.call()))
    expect(empty.code).toBe("NAME_INVALID")
    const badLimit = await errorOf(k.runs.boxd_ensure({ select: "orphans", limit: 0 }, k.call()))
    expect(badLimit.code).toBe("NAME_INVALID")
    expect(badLimit.details?.field).toBe("limit")
  })

  test("a shared machine named by workIds is skipped and keeps no work id, so it is never answered as one work", async () => {
    const k = await kit()
    const shared = k.counter.fake.machine({ name: "oc-shared-team", region: "fra", labels: { owner: "boxd", role: "session", shared: "team" } })
    // An orphan the same call could adopt: without the shared machine's own answer, the call would adopt this one under
    // the name the caller gave and answer as if it were the shared machine's work.
    const other = await seeded(k, "other")
    k.reset()
    const result = (await k.runs.boxd_ensure({ select: "orphans", workIds: ["shared-team"] }, k.call())) as ListResult<OrphanResult>
    expect(result.results).toHaveLength(1)
    const answer = result.results[0] as OrphanResult
    expect(answer).toMatchObject({ state: "skipped", machine: "oc-shared-team", why: "it is a shared machine, which holds a slot per work" })
    expect(answer.workId).toBeUndefined()
    expect(k.counter.fake.read().machines.find((entry) => entry.id === shared.id)?.labels).toEqual({ owner: "boxd", role: "session", shared: "team" })
    // The other orphan is left alone: it is not the work id the call named, and no machine came back for it.
    expect(await k.record("other")).toBeUndefined()
    expect(k.counter.fake.read().machines.find((entry) => entry.id === other.id)?.labels).toEqual({ owner: "boxd", role: "session", work: "other" })
    expect(k.calls().some((call) => call.startsWith("machine label") || call.startsWith("machine exec"))).toBe(false)
  })

  test("a work id a record already holds is skipped by workIds, never adopted over its record", async () => {
    const k = await kit()
    const machine = await seeded(k, "held")
    await k.write(workRecord("held", { machineId: machine.id as never }))
    const result = (await k.runs.boxd_ensure({ select: "orphans", workIds: ["held"] }, k.call())) as ListResult<OrphanResult>
    expect(result.results).toHaveLength(1)
    expect(result.results[0]).toMatchObject({ state: "skipped", workId: "held", why: "a work in this ledger already records it" })
    // Its next step names the work, so a person can converge it rather than being told to leave it alone.
    expect((result.results[0] as OrphanResult).next).toBe('boxd_ensure({ workId: "held" }) converges it')
    expect(k.calls().some((call) => call.startsWith("machine label"))).toBe(false)
  })
})

describe("boxd_ensure: an existing work converges", () => {
  test("asleep: woken by id after the by-id check, then set up", async () => {
    const k = await kit()
    const machine = await known(k, "napper", {}, { status: "hibernated" })
    k.reset()
    const result = (await k.runs.boxd_ensure({ workId: "napper" }, k.call())) as EnsureResult
    expect(result).toMatchObject({ state: "ready", created: false })
    const calls = k.calls()
    expect(calls.indexOf(`machine get oc-napper --region fra --json`)).toBeLessThan(calls.indexOf(`machine wake ${machine.id} --region fra --json`))
    expect(k.counter.fake.read().wokenByExec ?? []).toEqual([])
  })

  test("a reached budget.machines never refuses a wake, because waking makes no machine", async () => {
    const k = await kit({ realCost: true, options: { budget: { machines: 1, action: "refuse" } } })
    const machine = await known(k, "napper", {}, { status: "hibernated" })
    k.reset()
    const result = (await k.runs.boxd_ensure({ workId: "napper", wait: "none" }, k.call())) as EnsureResult
    expect(result.state).toBe("starting")
    expect(k.calls()).toContain(`machine wake ${machine.id} --region fra --json`)
  })

  test("another size: resized by id when the session is idle; SESSION_BUSY and no resize when it runs", async () => {
    const k = await kit()
    const machine = await known(k, "grow", { session: { rootId: "ses_grow" } })
    k.guest.sessions.set("ses_grow", { id: "ses_grow", busy: true, directory: "/home/boxd/work/grow", messages: [], inbox: [], updated: Date.now() })
    const busy = await errorOf(k.runs.boxd_ensure({ workId: "grow", size: "4x16" }, k.call()))
    expect(busy.code).toBe("SESSION_BUSY")
    expect(k.calls().some((entry) => entry.startsWith("machine resize"))).toBe(false)
    k.guest.idle("ses_grow")
    const result = (await k.runs.boxd_ensure({ workId: "grow", size: "4x16" }, k.call())) as EnsureResult
    expect(result).toMatchObject({ state: "ready", size: "4x16" })
    expect(k.calls()).toContain(`machine resize ${machine.id} --vcpu 4 -y --region fra --json`)
  })

  test("another OpenCode on the guest: upgraded in place while idle, left alone while busy", async () => {
    const k = await kit()
    const machine = await known(k, "older", { session: { rootId: "ses_older" } })
    writeFileSync(join(k.counter.fake.disk(machine), ".opencode-version"), "2.4.3\n")
    k.guest.sessions.set("ses_older", { id: "ses_older", busy: true, directory: "/home/boxd/work/older", messages: [], inbox: [], updated: Date.now() })
    const busy = (await k.runs.boxd_ensure({ workId: "older" }, k.call())) as EnsureResult
    expect(busy.upgraded).toBeUndefined()
    expect(busy.guestVersion).toBe("2.4.3")
    k.guest.idle("ses_older")
    const idle = (await k.runs.boxd_ensure({ workId: "older" }, k.call())) as EnsureResult
    expect(idle).toMatchObject({ upgraded: true, guestVersion: VERSION })
    expect(readFileSync(join(k.counter.fake.disk(machine), ".opencode-version"), "utf8").trim()).toBe(VERSION)
  })

  test("a silent VM agent after the plugin's resize is rebooted once; the next silence answers AGENT_UNREACHABLE; repair reboots", async () => {
    const k = await kit()
    const machine = await known(k, "quiet")
    k.counter.fake.update((state) => { state.resizeSilencesAgent = true })
    const resized = (await k.runs.boxd_ensure({ workId: "quiet", size: "4x16" }, k.call())) as EnsureResult
    expect(resized).toMatchObject({ state: "ready", rebooted: true })
    expect(k.calls().filter((entry) => entry === `machine reboot ${machine.id} --region fra --json`)).toHaveLength(1)
    expect((await k.record("quiet"))?.reboots).toEqual([expect.objectContaining({ why: "agent-silent" })])

    // The agent goes silent again; the plugin changed nothing since its own reboot, so it does not reboot by itself.
    k.counter.fake.update((state) => { state.machines.find((entry) => entry.id === machine.id)!.agentSilent = true })
    k.reset()
    const silent = await errorOf(k.runs.boxd_ensure({ workId: "quiet" }, k.call()))
    expect(silent.code).toBe("AGENT_UNREACHABLE")
    expect(k.calls().some((entry) => entry.startsWith("machine reboot"))).toBe(false)

    const repaired = (await k.runs.boxd_ensure({ workId: "quiet", repair: "reboot" }, k.call())) as EnsureResult
    expect(repaired).toMatchObject({ state: "ready", rebooted: true })
    expect((await k.record("quiet"))?.reboots?.map((reboot) => reboot.why)).toEqual(["agent-silent", "repair"])
  })

  test("a starting guest answers starting, and the next call probes it fresh rather than repeating a cached starting", async () => {
    const k = await kit({ seam: { readyMs: 800 } })
    await known(k, "warmup")
    // Nothing answers on the guest's port: the server is down, so setup starts it and the wait sees it still coming up.
    const port = k.counter.fake.read().port
    k.counter.fake.update((state) => { state.port = 9 })
    const first = (await k.runs.boxd_ensure({ workId: "warmup" }, k.call())) as EnsureResult
    expect(first.state).toBe("starting")
    expect(first.next).toContain('boxd_ensure({ workId: "warmup" })')
    k.counter.fake.update((state) => { state.port = port })
    k.reset()
    const second = (await k.runs.boxd_ensure({ workId: "warmup" }, k.call())) as EnsureResult
    expect(second.state).toBe("ready")
    expect(k.calls().some((entry) => entry.startsWith("machine exec oc-warmup"))).toBe(true)
  })

  test("acting by id: oc-<id> now pointing at another machine answers NOT_OURS, and nothing is resized or rebooted", async () => {
    const k = await kit()
    const machine = await known(k, "moved")
    // Someone removed the work's machine and made another under the same name.
    k.counter.fake.update((state) => { state.machines.find((entry) => entry.id === machine.id)!.status = "destroyed" })
    k.counter.fake.machine({ name: "oc-moved", region: "fra", labels: { owner: "boxd", work: "moved" } })
    k.reset()
    const error = await errorOf(k.runs.boxd_ensure({ workId: "moved", size: "4x16", repair: "reboot" }, k.call()))
    expect(error.code).toBe("NOT_OURS")
    expect(k.calls().filter((entry) => /^machine (resize|reboot|wake|exec|rename|remove)/.test(entry))).toEqual([])
  })

  test("the model path records the root of the calling session's tree as the work's coordinator", async () => {
    const k = await kit()
    await known(k, "led")
    k.parents.set("ses_subagent", "ses_middle")
    k.parents.set("ses_middle", "ses_root")
    await k.runs.boxd_ensure({ workId: "led" }, k.call({ sessionID: "ses_subagent", via: "model" }))
    expect((await k.record("led"))?.session?.notify).toBe("ses_root")
    // A script's ensure leaves the subscription as it was.
    await k.runs.boxd_ensure({ workId: "led" }, k.call({ sessionID: "ses_script", via: "rpc" }))
    expect((await k.record("led"))?.session?.notify).toBe("ses_root")
  })
})

describe("boxd_ensure: a work acts only with the identity it was given", () => {
  const GIVEN = "bxds_0123456789abcdef"
  const REAL = "operators-own-value"
  const LOGIN = ["oauth", "token"].join("_")
  const AWS = ["AWS", "SECRET", "ACCESS", "KEY"].join("_")
  const FIELD = ["pass", "word"].join("")
  const integration = (k: Kit, machine: { id: string }) => {
    // What boxd's git integration does on a private machine: git is handed a GitHub login for github.com.
    const helper = `"!f() { echo username=operator; echo ${FIELD}=${REAL}; }; f"`
    writeFileSync(join(k.counter.fake.disk(machine as never), "home/boxd/.gitconfig"), `[credential "https://github.com"]\n\thelper = ${helper}\n`)
  }
  const refused = async (k: Kit, workId: string) => {
    k.reset()
    const error = await errorOf(k.runs.boxd_ensure({ workId }, k.call()))
    expect(error.code).toBe("ACTS_AS_OPERATOR")
    return error as { what: string }
  }

  test("a work whose GitHub identity would be the operator's, through the git integration, is refused with the reason", async () => {
    const k = await kit()
    const machine = await known(k, "as-owner")
    integration(k, machine)
    const error = await refused(k, "as-owner")
    expect(error.what).toContain("git is given a GitHub login for github.com")
    expect(error.what).not.toContain(REAL)
    expect((await k.record("as-owner"))?.session).toBeUndefined()
  })

  test("a raw GitHub token is refused by name, and the value is never said", async () => {
    const k = await kit()
    await known(k, "raw-token")
    k.counter.fake.update((state) => { state.guestEnv = { GH_TOKEN: REAL } })
    const error = await refused(k, "raw-token")
    expect(error.what).toContain("GH_TOKEN is a real GitHub credential")
    expect(error.what).not.toContain(REAL)
  })

  test("a real model key, a cloud key and the operator's gh login are each refused", async () => {
    const k = await kit()
    const machine = await known(k, "many")
    k.counter.fake.update((state) => { state.guestEnv = { ANTHROPIC_API_KEY: REAL, AWS_SECRET_ACCESS_KEY: REAL } })
    mkdirSync(join(k.counter.fake.disk(machine), "home/boxd/.config/gh"), { recursive: true })
    writeFileSync(join(k.counter.fake.disk(machine), "home/boxd/.config/gh/hosts.yml"), `github.com:\n  ${LOGIN}: ${REAL}\n`)
    const error = await refused(k, "many")
    expect(error.what).toContain("ANTHROPIC_API_KEY is a real model credential")
    expect(error.what).toContain("AWS_SECRET_ACCESS_KEY is a real cloud credential")
    expect(error.what).toContain("holds a GitHub login")
  })

  test("a work given placeholders bound to one host passes", async () => {
    const k = await kit()
    await known(k, "given")
    k.counter.fake.update((state) => { state.guestEnv = { GH_TOKEN: GIVEN, ANTHROPIC_API_KEY: GIVEN, AWS_SECRET_ACCESS_KEY: GIVEN } })
    const result = (await k.runs.boxd_ensure({ workId: "given" }, k.call())) as EnsureResult
    expect(result).toMatchObject({ state: "ready", workId: "given" })
  })

  test("a real token in boxd's variables file is refused, and a placeholder there passes", async () => {
    const k = await kit()
    const machine = await known(k, "profile")
    const file = join(k.counter.fake.disk(machine), "etc/profile.d/boxd-env.sh")
    mkdirSync(join(k.counter.fake.disk(machine), "etc/profile.d"), { recursive: true })
    // The helper runs without a login shell, so nothing of this is in its own environment.
    writeFileSync(file, `export GH_TOKEN='${REAL}'\nexport ANTHROPIC_API_KEY='${GIVEN}'\n`)
    const error = await refused(k, "profile")
    expect(error.what).toContain("GH_TOKEN is a real GitHub credential")
    expect(error.what).not.toContain("ANTHROPIC_API_KEY")
    expect(error.what).not.toContain(REAL)
    writeFileSync(file, `export GH_TOKEN='${GIVEN}'\nexport ANTHROPIC_API_KEY='${GIVEN}'\n`)
    expect(await k.runs.boxd_ensure({ workId: "profile" }, k.call())).toMatchObject({ state: "ready", workId: "profile" })
  })

  test("each line of a git credentials file must be a placeholder", async () => {
    const k = await kit()
    const machine = await known(k, "lines")
    const home = join(k.counter.fake.disk(machine), "home/boxd")
    writeFileSync(join(home, ".git-credentials"), `https://app:${GIVEN}@github.com\n${REAL}\n`)
    const error = await refused(k, "lines")
    expect(error.what).toContain(".git-credentials holds a GitHub login")
    expect(error.what).not.toContain(REAL)
  })

  test("a work given the App's placeholder through git, gh's login or a stored credential passes", async () => {
    const k = await kit()
    const machine = await known(k, "app")
    const home = join(k.counter.fake.disk(machine), "home/boxd")
    // gh's credential helper with a placeholder GH_TOKEN hands git the placeholder as its password.
    const helper = `"!f() { echo username=app; echo ${FIELD}=${GIVEN}; }; f"`
    writeFileSync(join(home, ".gitconfig"), `[credential "https://github.com"]\n\thelper = ${helper}\n`)
    mkdirSync(join(home, ".config/gh"), { recursive: true })
    writeFileSync(join(home, ".config/gh/hosts.yml"), `github.com:\n  ${LOGIN}: ${GIVEN}\n`)
    writeFileSync(join(home, ".git-credentials"), `https://app:${GIVEN}@github.com\nhttps://${GIVEN}@github.com\n`)
    mkdirSync(join(home, ".aws"), { recursive: true })
    writeFileSync(join(home, ".aws/credentials"), `[default]\n${AWS}=${GIVEN}\n`)
    const result = (await k.runs.boxd_ensure({ workId: "app" }, k.call())) as EnsureResult
    expect(result).toMatchObject({ state: "ready", workId: "app" })
  })

  test("a real value in a stored credential is still refused beside a placeholder", async () => {
    const k = await kit()
    const machine = await known(k, "mixed")
    const home = join(k.counter.fake.disk(machine), "home/boxd")
    writeFileSync(join(home, ".git-credentials"), `https://app:${GIVEN}@github.com\nhttps://operator:${REAL}@github.com\n`)
    const error = await refused(k, "mixed")
    expect(error.what).toContain(".git-credentials holds a GitHub login")
    expect(error.what).not.toContain(REAL)
  })

  test("a stored login in a form that is not a placeholder is refused, whatever its shape", async () => {
    const k = await kit()
    const machine = await known(k, "shapes")
    const home = join(k.counter.fake.disk(machine), "home/boxd")
    // A token as the user name, with nothing after it: GitHub accepts it.
    writeFileSync(join(home, ".git-credentials"), `https://${REAL}@github.com\n`)
    // The AWS tools read option names without regard to case.
    mkdirSync(join(home, ".aws"), { recursive: true })
    writeFileSync(join(home, ".aws/credentials"), `[default]\n${AWS}=${REAL}\n`)
    // A file the check cannot read as a placeholder is refused rather than passed.
    mkdirSync(join(home, ".config/gh"), { recursive: true })
    writeFileSync(join(home, ".config/gh/hosts.yml"), "github.com:\n  user: operator\n")
    const error = await refused(k, "shapes")
    expect(error.what).toContain(".git-credentials holds a GitHub login")
    expect(error.what).toContain(".aws/credentials holds a cloud login")
    expect(error.what).toContain("hosts.yml holds a GitHub login")
    expect(error.what).not.toContain(REAL)
  })

  test("a new work is made, then refused at setup before it is cloned or its server started", async () => {
    const k = await kit()
    await k.golden("fra")
    k.counter.fake.update((state) => { state.guestEnv = { GITHUB_TOKEN: REAL } })
    const error = await errorOf(k.runs.boxd_ensure({ workId: "fresh", repo: "https://github.com/we-the-rebel-alliance/example" }, k.call()))
    expect(error.code).toBe("ACTS_AS_OPERATOR")
    const machine = k.counter.fake.read().machines.find((entry) => entry.name === "oc-fresh")!
    expect(existsSync(join(k.counter.fake.disk(machine), "home/boxd/work/fresh"))).toBe(false)
  })
})

describe("boxd_golden (design §2.3, §3.11)", () => {
  test("builds from stock with the recipe, removes the builder, and warns when no provider key is set", async () => {
    const k = await kit()
    const built = (await k.runs.boxd_golden({ region: "fra" }, k.call())) as GoldenResult
    expect(built).toMatchObject({ state: "built", images: [{ region: "fra", name: IMAGE, opencode: VERSION, size: "2x8" }], warning: "NO_MODEL_CREDENTIAL" })
    const state = k.counter.fake.read()
    const builder = state.machines.find((machine) => machine.name.startsWith("oc-gb-fra-2x8-"))!
    expect(builder).toMatchObject({ status: "destroyed", labels: { role: "golden-builder" }, deleteAfter: "2h" })
    const image = state.snapshots.find((snapshot) => snapshot.name === IMAGE)!
    // The helper is in the image; the password and the work folders are not.
    expect(existsSync(join(image.disk!, "home/boxd/.boxd-plugin/guest.py"))).toBe(true)
    expect(existsSync(join(image.disk!, "home/boxd/.boxd-plugin/password"))).toBe(false)
    expect(existsSync(join(image.disk!, "home/boxd/work"))).toBe(false)

    expect(await k.runs.boxd_golden({ region: "fra" }, k.call())).toMatchObject({ state: "present" })
    k.reset()
    expect(await k.runs.boxd_golden({ region: "fra", rebuild: true }, k.call())).toMatchObject({ state: "built" })
    expect(k.calls().filter((entry) => entry.startsWith("snapshots save"))).toHaveLength(1)
  })

  test("no warning when a provider key is among the sealed secrets; with no input every region is built", async () => {
    const k = await kit()
    k.counter.fake.update((state) => { state.secrets = [{ name: "ANTHROPIC_API_KEY", scope: "private", domains: ["api.anthropic.com"] }] })
    const built = (await k.runs.boxd_golden({}, k.call())) as GoldenResult
    expect(built.warning).toBeUndefined()
    expect(built.images.map((image) => image.region)).toEqual(["fra", "nyc"])
  })

  test("a base holding auth.json is refused GOLDEN_HAS_CREDENTIAL with the supported ways, and its builder is removed", async () => {
    const k = await kit()
    const disk = join(k.counter.fake.dir, "base-with-key")
    mkdirSync(join(disk, "home/boxd/.local/share/opencode"), { recursive: true })
    writeFileSync(join(disk, "home/boxd/.local/share/opencode/auth.json"), "{}")
    k.counter.fake.snapshot({ region: "fra", name: "team-base", disk })
    const error = await errorOf(k.runs.boxd_golden({ region: "fra", from: "team-base" }, k.call()))
    expect(error.code).toBe("GOLDEN_HAS_CREDENTIAL")
    expect((error as { next?: string }).next).toContain("host-bound boxd env secret")
    expect(k.counter.fake.read().snapshots.some((snapshot) => snapshot.name === IMAGE)).toBe(false)
    expect(k.counter.fake.read().machines.filter((machine) => machine.status !== "destroyed")).toEqual([])
  })

  test("a base holding work slots is refused GOLDEN_HAS_SLOT, and its builder is removed", async () => {
    const k = await kit()
    const disk = join(k.counter.fake.dir, "base-with-slot")
    mkdirSync(join(disk, "home/boxd/.boxd-plugin/slots/one"), { recursive: true })
    writeFileSync(join(disk, "home/boxd/.boxd-plugin/slots/one/port"), "4100")
    k.counter.fake.snapshot({ region: "fra", name: "slot-base", disk })
    const error = await errorOf(k.runs.boxd_golden({ region: "fra", from: "slot-base" }, k.call()))
    expect(error.code).toBe("GOLDEN_HAS_SLOT")
    expect(error.what).toContain("~/.boxd-plugin/slots")
    expect(k.counter.fake.read().snapshots.some((snapshot) => snapshot.name === IMAGE)).toBe(false)
    expect(k.counter.fake.read().machines.filter((machine) => machine.status !== "destroyed")).toEqual([])
  })

  test("a base whose OpenCode holds a session fails GOLDEN_BUILD_FAILED; a base in another region too", async () => {
    const k = await kit()
    k.counter.fake.snapshot({ region: "fra", name: "used-machine" })
    k.guest.sessions.set("ses_old", { id: "ses_old", busy: false, directory: "/home/boxd/work/x", messages: [], inbox: [], updated: Date.now() })
    expect((await errorOf(k.runs.boxd_golden({ region: "fra", from: "used-machine" }, k.call()))).code).toBe("GOLDEN_BUILD_FAILED")
    const elsewhere = await errorOf(k.runs.boxd_golden({ region: "nyc", from: "used-machine" }, k.call()))
    expect(elsewhere.code).toBe("GOLDEN_BUILD_FAILED")
    expect(elsewhere.what).toContain("snapshots do not cross regions")
  })

  test("goldenSetup runs once on the builder before the scrub; a failing script fails the build; one outside the roots is refused", async () => {
    const script = (body: string) => (project: string) => {
      writeFileSync(join(project, "setup.sh"), body)
      return { goldenSetup: join(project, "setup.sh") }
    }
    const k = await kit({ optionsFor: script('mkdir -p "$HOME/.tools" && echo ok > "$HOME/.tools/marker"\n') })
    expect(await k.runs.boxd_golden({ region: "fra" }, k.call())).toMatchObject({ state: "built" })
    const image = k.counter.fake.read().snapshots.find((snapshot) => snapshot.name === IMAGE)!
    expect(readFileSync(join(image.disk!, "home/boxd/.tools/marker"), "utf8").trim()).toBe("ok")
    expect(existsSync(join(image.disk!, "home/boxd/.boxd-plugin-golden-setup.sh"))).toBe(false)

    const failing = await kit({ optionsFor: script("exit 3\n") })
    const error = await errorOf(failing.runs.boxd_golden({ region: "fra" }, failing.call()))
    expect(error.code).toBe("GOLDEN_BUILD_FAILED")
    expect(error.what).toContain("goldenSetup exited with 3")
    expect(failing.counter.fake.read().machines.filter((machine) => machine.status !== "destroyed")).toEqual([])

    // A script outside the project and allowedRoots is refused before any builder is made.
    const outside = await kit({ optionsFor: () => ({ goldenSetup: join(k.project, "setup.sh") }) })
    expect((await errorOf(outside.runs.boxd_golden({ region: "fra" }, outside.call()))).code).toBe("PATH_REFUSED")
    expect(outside.calls().some((entry) => entry.startsWith("machine new"))).toBe(false)
  })

  test("a warm image starts from the version image, runs warm and its setup in the checkout, then the scrub and the save", async () => {
    const k = await kit({
      optionsFor: (project) => {
        writeFileSync(join(project, "warm-setup.sh"), 'pwd > setup-pwd.txt\necho setup >> "$HOME/order.log"\n')
        return { warm: [{ repo: REPO, setup: join(project, "warm-setup.sh") }] }
      },
    })
    const built = (await k.runs.boxd_golden({ repo: REPO, region: "fra" }, k.call())) as GoldenResult
    expect(built).toMatchObject({ state: "built", images: [{ region: "fra", name: WARM, opencode: VERSION, size: "2x8", repo: REPO }] })
    const news = k.calls().filter((entry) => entry.startsWith("machine new"))
    // The version image first, from stock; then the warm builder from that image.
    expect(news[0]).toMatch(/^machine new oc-gb-fra-2x8-[0-9a-f]{6} --region fra --vcpu 2 --label role=golden-builder --delete-after 2h --json$/)
    expect(news[1]).toContain(`--from-snapshot ${IMAGE}`)
    const state = k.counter.fake.read()
    const image = state.snapshots.find((snapshot) => snapshot.name === WARM)!
    const key = createHash("sha256").update(REPO).digest("hex").slice(0, 16)
    const checkout = join(image.disk!, "home/boxd/.boxd-plugin/warm", key)
    expect(readFileSync(join(checkout, "warm.txt"), "utf8")).toContain(REPO)
    // The setup ran inside the checkout, after warm and before the scrub.
    expect(readFileSync(join(checkout, "setup-pwd.txt"), "utf8").trim().endsWith(`/.boxd-plugin/warm/${key}`)).toBe(true)
    expect(readFileSync(join(image.disk!, "home/boxd/order.log"), "utf8")).toBe("warm\nsetup\n")
    expect(existsSync(join(image.disk!, "home/boxd/.boxd-plugin-warm-setup.sh"))).toBe(false)
    expect(state.machines.filter((machine) => machine.status !== "destroyed")).toEqual([])
    // The image is present on the next call, and the version image is not rebuilt.
    k.reset()
    expect(await k.runs.boxd_golden({ repo: REPO, region: "fra" }, k.call())).toMatchObject({ state: "present", images: [{ name: WARM }] })
    expect(k.calls().some((entry) => entry.startsWith("machine new"))).toBe(false)
  })

  test("the name golden saves is the name ensure looks up, with .git on the URL", async () => {
    const url = `${REPO}.git`
    const k = await kit({ options: { warm: [{ repo: url }], regions: ["fra"], buildGolden: "never" } })
    const built = (await k.runs.boxd_golden({ repo: url, region: "fra" }, k.call())) as GoldenResult
    const image = built.images[0]!.name
    k.reset()
    const ensured = (await k.runs.boxd_ensure({ workId: "from-warm", repo: url, region: "fra" }, k.call())) as EnsureResult
    expect(ensured).toMatchObject({ state: "ready", image, warm: true, created: true })
    expect(await k.record("from-warm")).toMatchObject({ image: { name: image }, warm: true })
    expect(k.calls().find((entry) => entry.startsWith("machine new oc-from-warm"))).toContain(`--from-snapshot ${image}`)
    expect(k.calls().some((entry) => entry.startsWith("machine new oc-gb-"))).toBe(false)
  })

  test("a warm setup that exits non-zero fails GOLDEN_BUILD_FAILED at its step and removes the builder", async () => {
    const k = await kit({
      optionsFor: (project) => {
        writeFileSync(join(project, "warm-setup.sh"), "exit 7\n")
        return { warm: [{ repo: REPO, setup: join(project, "warm-setup.sh") }] }
      },
    })
    const error = await errorOf(k.runs.boxd_golden({ repo: REPO, region: "fra" }, k.call()))
    expect(error.code).toBe("GOLDEN_BUILD_FAILED")
    expect(error.details?.step).toBe("run the repository's setup")
    expect(error.what).toContain(`The setup for ${REPO} exited with 7`)
    const state = k.counter.fake.read()
    expect(state.machines.filter((machine) => machine.status !== "destroyed")).toEqual([])
    expect(state.snapshots.some((snapshot) => snapshot.name === WARM)).toBe(false)
  })

  test("a repository not in warm is refused NAME_INVALID before any call, and so is from or prune with repo", async () => {
    const k = await kit()
    const missing = await errorOf(k.runs.boxd_golden({ repo: REPO, region: "fra" }, k.call()))
    expect(missing).toMatchObject({ code: "NAME_INVALID", details: { field: "repo" } })
    expect(k.calls()).toEqual([])
    const configured = await kit({ optionsFor: () => ({ warm: [{ repo: REPO }] }) })
    expect(await errorOf(configured.runs.boxd_golden({ repo: REPO, from: "stock" }, configured.call()))).toMatchObject({ code: "NAME_INVALID", details: { field: "repo" } })
    expect(await errorOf(configured.runs.boxd_golden({ repo: REPO, prune: true }, configured.call()))).toMatchObject({ code: "NAME_INVALID", details: { field: "repo" } })
    expect(configured.calls().some((entry) => entry.startsWith("machine new"))).toBe(false)
  })

  test("a warm image's name carries its repository and hash, fits 64 characters, and parseImageName reads it back", () => {
    const long = "https://github.com/we-the-rebel-alliance/a-very-long-repository-name-that-keeps-going-and-going"
    const name = warmImageName("oc-golden", long, VERSION, "8x32")
    expect(name.length).toBeLessThanOrEqual(64)
    expect(name).toBe(name.toLowerCase())
    expect(parseImageName("oc-golden", name)).toEqual({ opencode: VERSION, size: "8x32", repo: { name: expect.any(String), hash: repositoryHash(long) } })
    expect(parseImageName("oc-golden", IMAGE)).toEqual({ opencode: VERSION, size: "2x8" })
    expect(parseImageName("oc-golden", "someone-elses")).toBeUndefined()
    // The URL's optional .git does not change the name.
    expect(warmImageName("oc-golden", `${REPO}.git`, VERSION, "2x8")).toBe(WARM)
  })

  test("warm all rebuilds every listed repository in every allowed region, and one failed setup does not stop the others", async () => {
    const one = "https://github.com/we-the-rebel-alliance/one"
    const two = "https://github.com/we-the-rebel-alliance/two"
    const three = "https://github.com/we-the-rebel-alliance/three"
    const k = await kit({
      optionsFor: (project) => {
        writeFileSync(join(project, "ok.sh"), 'echo setup >> "$HOME/order.log"\n')
        writeFileSync(join(project, "fail.sh"), "exit 9\n")
        return {
          warm: [
            { repo: one, setup: join(project, "ok.sh") },
            { repo: two, setup: join(project, "ok.sh") },
            { repo: three, setup: join(project, "fail.sh") },
          ],
        }
      },
    })
    const result = (await k.runs.boxd_golden({ warm: "all", rebuild: true }, k.call())) as GoldenResult
    expect(result.state).toBe("partial")
    expect(result.images.map((image) => `${image.repo} ${image.region}`).sort()).toEqual([`${one} fra`, `${one} nyc`, `${two} fra`, `${two} nyc`].sort())
    expect(result.failures?.map((failure) => `${failure.repo} ${failure.region} ${failure.error}`).sort()).toEqual([`${three} fra GOLDEN_BUILD_FAILED`, `${three} nyc GOLDEN_BUILD_FAILED`].sort())
    expect(result.failures?.[0]?.message).toContain(`The setup for ${three} exited with 9`)
    const state = k.counter.fake.read()
    const namesIn = (name: string) => state.snapshots.filter((snapshot) => snapshot.name === name).map((snapshot) => snapshot.region).sort()
    expect(namesIn(warmImageName("oc-golden", one, VERSION, "2x8"))).toEqual(["fra", "nyc"])
    expect(namesIn(warmImageName("oc-golden", two, VERSION, "2x8"))).toEqual(["fra", "nyc"])
    expect(namesIn(warmImageName("oc-golden", three, VERSION, "2x8"))).toEqual([])
    expect(namesIn(IMAGE)).toEqual(["fra", "nyc"])
    expect(state.machines.filter((machine) => machine.status !== "destroyed")).toEqual([])
  })

  test("warm all runs at most WARM_BUILD_CONCURRENCY builders in one region at once, and builds every target", async () => {
    const repos = ["one", "two", "three", "four", "five"].map((name) => `https://github.com/we-the-rebel-alliance/${name}`)
    const k = await kit({
      warmDelayMs: 100,
      options: { regions: ["fra"] },
      optionsFor: () => ({ warm: repos.map((repo) => ({ repo })) }),
    })
    k.counter.fake.snapshot({ region: "fra", name: IMAGE })
    const result = (await k.runs.boxd_golden({ warm: "all", rebuild: true }, k.call())) as GoldenResult
    expect(result.state).toBe("built")
    expect(result.images).toHaveLength(repos.length)
    expect(k.warmPeak()).toBe(WARM_BUILD_CONCURRENCY)
  })

  test("warm all leaves out a region the organisation has not enabled, and skips it instead of failing each repository", async () => {
    const one = "https://github.com/we-the-rebel-alliance/one"
    const two = "https://github.com/we-the-rebel-alliance/two"
    const k = await kit({ optionsFor: () => ({ warm: [{ repo: one }, { repo: two }] }) })
    k.counter.fake.update((state) => { state.disabledRegions = ["nyc"] })
    const result = (await k.runs.boxd_golden({ warm: "all", rebuild: true }, k.call())) as GoldenResult
    expect(result.state).toBe("built")
    expect(result.images.map((image) => `${image.repo} ${image.region}`).sort()).toEqual([`${one} fra`, `${two} fra`].sort())
    expect(result.failures).toBeUndefined()
    expect(result.skipped).toEqual([{ region: "nyc", error: "REGION_DISABLED" }])
    const state = k.counter.fake.read()
    expect(state.machines.filter((machine) => machine.region === "nyc")).toEqual([])
    expect(state.snapshots.filter((snapshot) => snapshot.region === "nyc")).toEqual([])
  })

  test("a warm setup that fails is still a failure when a disabled region is skipped", async () => {
    const good = "https://github.com/we-the-rebel-alliance/good"
    const bad = "https://github.com/we-the-rebel-alliance/bad"
    const k = await kit({
      optionsFor: (project) => {
        writeFileSync(join(project, "fail.sh"), "exit 9\n")
        return { warm: [{ repo: good }, { repo: bad, setup: join(project, "fail.sh") }] }
      },
    })
    k.counter.fake.update((state) => { state.disabledRegions = ["nyc"] })
    const result = (await k.runs.boxd_golden({ warm: "all", rebuild: true }, k.call())) as GoldenResult
    expect(result.state).toBe("partial")
    expect(result.images.map((image) => `${image.repo} ${image.region}`)).toEqual([`${good} fra`])
    expect(result.failures?.map((failure) => `${failure.repo} ${failure.region} ${failure.error}`)).toEqual([`${bad} fra GOLDEN_BUILD_FAILED`])
    expect(result.skipped).toEqual([{ region: "nyc", error: "REGION_DISABLED" }])
  })

  test("warm all builds no target in a region already ruled out, and makes no builder there", async () => {
    const k = await kit({ optionsFor: () => ({ warm: [{ repo: REPO }] }) })
    k.counter.fake.update((state) => { state.disabledRegions = ["nyc"] })
    expect(await errorOf(k.runs.boxd_golden({ region: "nyc" }, k.call()))).toMatchObject({ code: "REGION_DISABLED", details: { region: "nyc" } })
    k.reset()
    const result = (await k.runs.boxd_golden({ warm: "all", rebuild: true }, k.call())) as GoldenResult
    expect(result).toMatchObject({ state: "built", images: [{ region: "fra" }], skipped: [{ region: "nyc", error: "REGION_DISABLED" }] })
    expect(k.calls().filter((entry) => entry.includes("--region nyc"))).toEqual([])
  })

  test("warm all starts no further builder in a region refused during the call", async () => {
    const repos = ["one", "two", "three", "four"].map((name) => `https://github.com/we-the-rebel-alliance/${name}`)
    const k = await kit({ optionsFor: () => ({ warm: repos.map((repo) => ({ repo })) }) })
    // The version image is already in nyc, so every target that starts would make its own builder there.
    k.counter.fake.snapshot({ region: "nyc", name: IMAGE })
    k.counter.fake.update((state) => { state.disabledRegions = ["nyc"] })
    const result = (await k.runs.boxd_golden({ warm: "all", rebuild: true }, k.call())) as GoldenResult
    expect(result.failures).toBeUndefined()
    expect(result.skipped).toEqual([{ region: "nyc", error: "REGION_DISABLED" }])
    // nyc is not known when the call starts: the first WARM_BUILD_CONCURRENCY targets try a builder, then the
    // refusal rules the region out and the targets that have not started are skipped.
    const nycBuilders = k.calls().filter((entry) => entry.startsWith("machine new oc-gb-nyc-"))
    expect(nycBuilders).toHaveLength(WARM_BUILD_CONCURRENCY)
    expect(nycBuilders.length).toBeLessThan(repos.length)
    expect(result.images.map((image) => image.region)).toEqual(["fra", "fra", "fra", "fra"])
  })

  test("golden with repo leaves out a disabled region, and a named region still answers REGION_DISABLED", async () => {
    const k = await kit({ optionsFor: () => ({ warm: [{ repo: REPO }] }) })
    k.counter.fake.update((state) => { state.disabledRegions = ["nyc"] })
    const result = (await k.runs.boxd_golden({ repo: REPO, rebuild: true }, k.call())) as GoldenResult
    expect(result.state).toBe("built")
    expect(result.images.map((image) => `${image.region} ${image.name}`)).toEqual([`fra ${WARM}`])
    expect(result.skipped).toEqual([{ region: "nyc", error: "REGION_DISABLED" }])
    expect(await errorOf(k.runs.boxd_golden({ repo: REPO, region: "nyc" }, k.call()))).toMatchObject({ code: "REGION_DISABLED", details: { region: "nyc" } })
  })

  test("a version image build leaves out a disabled region, and a named region still answers REGION_DISABLED", async () => {
    const k = await kit()
    k.counter.fake.update((state) => { state.disabledRegions = ["nyc"] })
    const result = (await k.runs.boxd_golden({}, k.call())) as GoldenResult
    expect(result.state).toBe("built")
    expect(result.images.map((image) => image.region)).toEqual(["fra"])
    expect(result.skipped).toEqual([{ region: "nyc", error: "REGION_DISABLED" }])
    expect(await errorOf(k.runs.boxd_golden({ region: "nyc" }, k.call()))).toMatchObject({ code: "REGION_DISABLED", details: { region: "nyc" } })
  })

  test("a warm build still running at the bound is building, not a failure, and the next call joins it", async () => {
    let bound = 300
    const repos = ["one", "two"].map((name) => `https://github.com/we-the-rebel-alliance/${name}`)
    const k = await kit({
      warmDelayMs: 1000,
      seam: { boundMs: () => bound },
      options: { regions: ["fra"] },
      optionsFor: () => ({ warm: repos.map((repo) => ({ repo })) }),
    })
    k.counter.fake.snapshot({ region: "fra", name: IMAGE })
    const first = (await k.runs.boxd_golden({ warm: "all", rebuild: true }, k.call())) as GoldenResult
    expect(first.state).toBe("building")
    expect(first.failures).toBeUndefined()
    expect(first.building?.map((image) => image.repo).sort()).toEqual([...repos].sort())
    bound = 10_000
    const second = (await k.runs.boxd_golden({ warm: "all", rebuild: true }, k.call())) as GoldenResult
    expect(second.state).toBe("built")
    expect(second.images).toHaveLength(repos.length)
  })

  test("a warm rebuild keeps WARM_BUILD_CONCURRENCY builders per region after its bound, and a second call starts only free slots", async () => {
    let bound = 300
    const repos = ["one", "two", "three", "four", "five", "six"].map((name) => `https://github.com/we-the-rebel-alliance/${name}`)
    const k = await kit({
      warmDelayMs: 1500,
      seam: { boundMs: () => bound },
      options: { regions: ["fra"] },
      optionsFor: () => ({ warm: repos.map((repo) => ({ repo })) }),
    })
    k.counter.fake.snapshot({ region: "fra", name: IMAGE })
    const builders = () => k.calls().filter((entry) => entry.startsWith("machine new oc-gb-"))
    // A build outlives the bound: the first call starts two builders and leaves the other four unstarted, in building.
    const first = (await k.runs.boxd_golden({ warm: "all", rebuild: true }, k.call())) as GoldenResult
    expect(first.state).toBe("building")
    expect(first.failures).toBeUndefined()
    expect(first.building?.map((image) => image.repo).sort()).toEqual([...repos].sort())
    // Both builds reach the guest's warm step; a slow machine gets a moment before the peak is read.
    for (let waited = 0; waited < 300 && k.warmPeak() < WARM_BUILD_CONCURRENCY; waited += 1) await Bun.sleep(10)
    expect(builders()).toHaveLength(WARM_BUILD_CONCURRENCY)
    expect(k.warmPeak()).toBe(WARM_BUILD_CONCURRENCY)
    // A second call while both builds run joins them and starts no third builder.
    const second = (await k.runs.boxd_golden({ warm: "all", rebuild: true }, k.call())) as GoldenResult
    expect(second.state).toBe("building")
    expect(builders()).toHaveLength(WARM_BUILD_CONCURRENCY)
    expect(k.warmPeak()).toBe(WARM_BUILD_CONCURRENCY)
    // With time, a repeated call joins the running builds and starts the unstarted ones as their slots free.
    bound = 10_000
    let result = second
    for (let attempt = 0; result.state !== "built" && attempt < 3; attempt += 1) {
      result = (await k.runs.boxd_golden({ warm: "all", rebuild: true }, k.call())) as GoldenResult
      expect(k.warmPeak()).toBeLessThanOrEqual(WARM_BUILD_CONCURRENCY)
    }
    expect(result.state).toBe("built")
    expect(result.images).toHaveLength(repos.length)
    expect(k.warmPeak()).toBe(WARM_BUILD_CONCURRENCY)
  })

  test("a single-repository call while the region is full waits for a slot, and starts its build when one frees", async () => {
    let bound = 300
    const repos = ["one", "two", "three", "four", "five", "six"].map((name) => `https://github.com/we-the-rebel-alliance/${name}`)
    const k = await kit({
      warmDelayMs: 1500,
      seam: { boundMs: () => bound },
      options: { regions: ["fra"] },
      optionsFor: () => ({ warm: repos.map((repo) => ({ repo })) }),
    })
    k.counter.fake.snapshot({ region: "fra", name: IMAGE })
    const builders = () => k.calls().filter((entry) => entry.startsWith("machine new oc-gb-"))
    // The nightly call leaves two builds running and four repositories unstarted.
    const first = (await k.runs.boxd_golden({ warm: "all", rebuild: true }, k.call())) as GoldenResult
    expect(first.state).toBe("building")
    for (let waited = 0; waited < 300 && k.warmPeak() < WARM_BUILD_CONCURRENCY; waited += 1) await Bun.sleep(10)
    expect(builders()).toHaveLength(WARM_BUILD_CONCURRENCY)
    expect(k.warmPeak()).toBe(WARM_BUILD_CONCURRENCY)
    // A repository that is not in flight gets no builder while the region is full: the call waits, then answers building.
    const five = repos[4]!
    const noSlot = (await k.runs.boxd_golden({ repo: five, rebuild: true }, k.call())) as GoldenResult
    expect(noSlot.state).toBe("building")
    expect(noSlot.building?.map((image) => image.repo)).toEqual([five])
    expect(builders()).toHaveLength(WARM_BUILD_CONCURRENCY)
    expect(k.warmPeak()).toBe(WARM_BUILD_CONCURRENCY)
    // With time, it starts as soon as one of the running builds frees its slot, and never exceeds the cap.
    bound = 6000
    const withSlot = (await k.runs.boxd_golden({ repo: five, rebuild: true }, k.call())) as GoldenResult
    expect(withSlot.state).toBe("built")
    expect(withSlot.images.map((image) => image.repo)).toEqual([five])
    expect(k.warmPeak()).toBeLessThanOrEqual(WARM_BUILD_CONCURRENCY)
  })

  test("prune removes warm images of unlisted repositories and other versions, but keeps one an open work records", async () => {
    const listed = "https://github.com/we-the-rebel-alliance/listed"
    const unlisted = "https://github.com/we-the-rebel-alliance/unlisted"
    const recorded = "https://github.com/we-the-rebel-alliance/recorded"
    const k = await kit({ optionsFor: () => ({ warm: [{ repo: listed }] }) })
    const listedName = warmImageName("oc-golden", listed, VERSION, "2x8")
    const unlistedName = warmImageName("oc-golden", unlisted, VERSION, "2x8")
    const recordedName = warmImageName("oc-golden", recorded, VERSION, "2x8")
    const oldName = warmImageName("oc-golden", listed, "2.4.0", "2x8")
    k.counter.fake.snapshot({ region: "fra", name: listedName })
    k.counter.fake.snapshot({ region: "fra", name: unlistedName })
    k.counter.fake.snapshot({ region: "fra", name: recordedName })
    k.counter.fake.snapshot({ region: "fra", name: oldName })
    await k.write(workRecord("keeper", { image: { name: recordedName, opencode: VERSION } }))
    const result = (await k.runs.boxd_golden({ prune: true }, k.call())) as GoldenResult
    expect(result.state).toBe("pruned")
    expect(result.removed?.map((image) => image.name).sort()).toEqual([oldName, unlistedName].sort())
    const left = k.counter.fake.read().snapshots.map((snapshot) => snapshot.name)
    expect(left).toContain(listedName)
    expect(left).toContain(recordedName)
    expect(left).not.toContain(unlistedName)
    expect(left).not.toContain(oldName)
  })

  test("warm all takes no repo, region, size, from or prune, and needs a listed repository", async () => {
    const k = await kit({ optionsFor: () => ({ warm: [{ repo: REPO }] }) })
    for (const input of [
      { warm: "all", repo: REPO },
      { warm: "all", region: "fra" },
      { warm: "all", size: "2x8" },
      { warm: "all", from: "stock" },
      { warm: "all", prune: true },
    ]) {
      expect(await errorOf(k.runs.boxd_golden(input, k.call()))).toMatchObject({ code: "NAME_INVALID", details: { field: "warm" } })
    }
    expect(k.calls()).toEqual([])
    const empty = await kit()
    expect(await errorOf(empty.runs.boxd_golden({ warm: "all" }, empty.call()))).toMatchObject({ code: "NAME_INVALID", details: { field: "warm" } })
  })

  test("prune removes unused images of other versions, never the current one or one an open work records", async () => {
    const k = await kit()
    k.counter.fake.snapshot({ region: "fra", name: "oc-golden-2.4.2-2x8" })
    k.counter.fake.snapshot({ region: "fra", name: "oc-golden-2.4.3-2x8" })
    k.counter.fake.snapshot({ region: "fra", name: IMAGE })
    k.counter.fake.snapshot({ region: "fra", name: "someone-elses" })
    await k.write(workRecord("keeper", { image: { name: "oc-golden-2.4.3-2x8", opencode: "2.4.3" } }))
    const result = (await k.runs.boxd_golden({ prune: true }, k.call())) as GoldenResult
    expect(result.state).toBe("pruned")
    expect(result.removed?.map((image) => image.name)).toEqual(["oc-golden-2.4.2-2x8"])
    expect(k.counter.fake.read().snapshots.map((snapshot) => snapshot.name).sort()).toEqual(["oc-golden-2.4.3-2x8", IMAGE, "someone-elses"].sort())
  })

  test("ensure picks only <prefix>-<version>-<size>: another snapshot is never a work's image", async () => {
    const k = await kit({ options: { buildGolden: "never" } })
    k.counter.fake.snapshot({ region: "fra", name: "my-work-saved" })
    k.counter.fake.snapshot({ region: "fra", name: `oc-golden-2.4.3-2x8` })
    expect((await errorOf(k.runs.boxd_ensure({ workId: "picky", region: "fra" }, k.call()))).code).toBe("GOLDEN_MISSING")
  })
})

describe("the regions option pins new placement", () => {
  test("an explicit region outside the allowlist is refused REGION_NOT_ALLOWED before any call, and nothing is created", async () => {
    const k = await kit({ options: { regions: ["fra"] } })
    k.counter.fake.snapshot({ region: "nyc", name: IMAGE })
    k.reset()
    const error = await errorOf(k.runs.boxd_ensure({ workId: "abroad", region: "nyc" }, k.call()))
    expect(error).toMatchObject({ code: "REGION_NOT_ALLOWED", details: { region: "nyc", allowed: ["fra"] } })
    expect(error.what).toContain('allows only "fra"')
    expect(k.calls()).toEqual([])
    expect(k.counter.fake.read().machines).toEqual([])
  })

  test("auto considers only allowed regions, even when another region has more free machines", async () => {
    const k = await kit({ options: { regions: ["fra"] } })
    await k.golden("fra")
    // nyc has far more free machines and already holds the image; the allowlist does not consider it.
    k.counter.fake.snapshot({ region: "nyc", name: IMAGE })
    const result = (await k.runs.boxd_ensure({ workId: "pinned" }, k.call())) as EnsureResult
    expect(result).toMatchObject({ state: "ready", region: "fra", created: true })
    expect(k.counter.fake.read().machines.filter((machine) => machine.region === "nyc")).toEqual([])
  })

  test("a full allowed region answers MACHINE_LIMIT with allowed rows only: no fallback to nyc", async () => {
    const k = await kit({ options: { regions: ["fra"] } })
    await k.golden("fra")
    k.counter.fake.snapshot({ region: "nyc", name: IMAGE })
    k.counter.fake.update((state) => { state.limits = { fra: 1, nyc: 300 } })
    k.counter.fake.machine({ name: "oc-one", region: "fra" })
    k.reset()
    const error = await errorOf(k.runs.boxd_ensure({ workId: "three", wait: "none" }, k.call()))
    expect(error).toMatchObject({ code: "MACHINE_LIMIT", details: { limit: [{ region: "fra", limit: 1, inUse: 1, free: 0 }] } })
    expect(error.what).toContain('The option "regions" allows only "fra", so no other region is tried')
    expect(k.calls().some((entry) => entry.startsWith("machine new"))).toBe(false)
    expect(k.counter.fake.read().machines.filter((machine) => machine.region === "nyc")).toEqual([])
  })

  test("keepFree applies inside the allowlist: an unlisted region with room is never the fallback", async () => {
    const k = await kit({ options: { regions: ["fra"], keepFree: { fra: 300 } } })
    await k.golden("fra")
    k.counter.fake.snapshot({ region: "nyc", name: IMAGE })
    k.reset()
    const error = await errorOf(k.runs.boxd_ensure({ workId: "kept" }, k.call()))
    expect(error.code).toBe("MACHINE_LIMIT")
    expect(error.what).toContain("keepFree holds back 300 in fra")
    expect(k.calls().some((entry) => entry.startsWith("machine new"))).toBe(false)
  })

  test("golden builds only in the allowlist, and an explicit region outside it answers REGION_NOT_ALLOWED", async () => {
    const k = await kit({ options: { regions: ["fra"] } })
    const built = (await k.runs.boxd_golden({}, k.call())) as GoldenResult
    expect(built.state).toBe("built")
    expect(built.images.map((image) => image.region)).toEqual(["fra"])
    expect(k.counter.fake.read().snapshots.filter((snapshot) => snapshot.name === IMAGE).map((snapshot) => snapshot.region)).toEqual(["fra"])
    k.reset()
    const error = await errorOf(k.runs.boxd_golden({ region: "nyc" }, k.call()))
    expect(error).toMatchObject({ code: "REGION_NOT_ALLOWED", details: { region: "nyc", allowed: ["fra"] } })
    expect(k.calls().some((entry) => entry.startsWith("machine new"))).toBe(false)
  })

  test("a work that already lives outside the allowlist still converges and resumes", async () => {
    const k = await kit({ options: { regions: ["fra"] } })
    const machine = await known(k, "abroad", {}, { region: "nyc" })
    k.reset()
    const ensured = (await k.runs.boxd_ensure({ workId: "abroad" }, k.call())) as EnsureResult
    expect(ensured).toMatchObject({ state: "ready", region: "nyc", created: false, machineId: machine.id })
    expect(k.calls().some((entry) => /^machine (new|wake)/.test(entry))).toBe(false)
    // Asleep: resume wakes it by id, in its own region, with no create.
    k.counter.fake.update((state) => { state.machines.find((entry) => entry.id === machine.id)!.status = "hibernated" })
    k.reset()
    const resumed = (await k.runs.boxd_resume({ workId: "abroad" }, k.call())) as ResumeResult
    expect(resumed).toMatchObject({ state: "ready", rebuilt: false, region: "nyc" })
    expect(k.calls()).toContain(`machine wake ${machine.id} --region nyc --json`)
    expect(k.calls().some((entry) => entry.startsWith("machine new"))).toBe(false)
  })

  test("a work whose machine is gone is rebuilt in its recorded region from its image there, even outside the allowlist", async () => {
    const k = await kit({ options: { regions: ["fra"] } })
    await k.golden("fra")
    k.counter.fake.snapshot({ region: "nyc", name: IMAGE })
    const machine = await known(k, "restored", {}, { region: "nyc" })
    k.counter.fake.update((state) => { state.machines.find((entry) => entry.id === machine.id)!.status = "destroyed" })
    k.reset()
    const result = (await k.runs.boxd_resume({ workId: "restored" }, k.call())) as ResumeResult
    expect(result).toMatchObject({ state: "ready", rebuilt: true, region: "nyc" })
    const created = k.calls().find((entry) => entry.startsWith("machine new"))
    expect(created).toContain("--region nyc")
    expect(created).toContain(`--from-snapshot ${IMAGE}`)
    // The image was there: no builder ran.
    expect(k.calls().some((entry) => entry.startsWith("machine new oc-gb-"))).toBe(false)
  })

  test("a gone machine outside the allowlist is rebuilt there even when its image is missing: the build is recovery", async () => {
    const k = await kit({ options: { regions: ["fra"] } })
    const machine = await known(k, "recovered", {}, { region: "nyc" })
    k.counter.fake.update((state) => { state.machines.find((entry) => entry.id === machine.id)!.status = "destroyed" })
    k.reset()
    const result = (await k.runs.boxd_resume({ workId: "recovered" }, k.call())) as ResumeResult
    expect(result).toMatchObject({ state: "ready", rebuilt: true, region: "nyc" })
    // A builder and its image in the work's own region, then the work's machine: not a REGION_NOT_ALLOWED refusal.
    expect(k.calls().find((entry) => entry.startsWith("machine new"))).toMatch(/^machine new oc-gb-nyc-2x8-[0-9a-f]{6} --region nyc /)
    expect(k.counter.fake.read().snapshots.filter((snapshot) => snapshot.name === IMAGE).map((snapshot) => snapshot.region)).toEqual(["nyc"])
    expect(k.calls().find((entry) => entry.startsWith("machine new oc-recovered"))).toContain("--region nyc")
    expect(k.counter.fake.read().machines.filter((entry) => entry.name.startsWith("oc-gb-") && entry.status !== "destroyed")).toEqual([])
  })

  test("a landed work outside the allowlist with no image and buildGolden never answers GOLDEN_MISSING, not REGION_NOT_ALLOWED", async () => {
    const k = await kit({ options: { regions: ["fra"], buildGolden: "never" } })
    const machine = await known(k, "bare", {}, { region: "nyc" })
    k.counter.fake.update((state) => { state.machines.find((entry) => entry.id === machine.id)!.status = "destroyed" })
    k.reset()
    const error = await errorOf(k.runs.boxd_resume({ workId: "bare" }, k.call()))
    expect(error.code).toBe("GOLDEN_MISSING")
    expect(error.what).toContain('Set it to "auto" so a resume builds the image there')
    expect(k.calls().some((entry) => entry.startsWith("machine new"))).toBe(false)
  })

  test("an explicit region on an existing work is checked against the allowlist, and otherwise ignored", async () => {
    const k = await kit({ options: { regions: ["fra"] } })
    const machine = await known(k, "settled")
    k.reset()
    const refused = await errorOf(k.runs.boxd_ensure({ workId: "settled", region: "nyc" }, k.call()))
    expect(refused).toMatchObject({ code: "REGION_NOT_ALLOWED", details: { region: "nyc", allowed: ["fra"] } })
    expect(k.calls()).toEqual([])
    const converged = (await k.runs.boxd_ensure({ workId: "settled", region: "fra" }, k.call())) as EnsureResult
    expect(converged).toMatchObject({ state: "ready", created: false, machineId: machine.id, region: "fra" })
  })

  test("a full recorded region on a resume rebuild names a next step resume can take, with its own row", async () => {
    const k = await kit({ options: { regions: ["fra"] } })
    k.counter.fake.snapshot({ region: "nyc", name: IMAGE })
    const machine = await known(k, "packed", {}, { region: "nyc" })
    k.counter.fake.update((state) => { state.limits = { nyc: 1 } })
    k.counter.fake.machine({ name: "oc-occupant", region: "nyc" })
    k.counter.fake.update((state) => { state.machines.find((entry) => entry.id === machine.id)!.status = "destroyed" })
    k.reset()
    const error = await errorOf(k.runs.boxd_resume({ workId: "packed" }, k.call()))
    expect(error).toMatchObject({
      code: "MACHINE_LIMIT",
      details: {
        limit: [
          { region: "fra", limit: 300, inUse: 0, free: 300 },
          // This call's own create is still in flight, so the row counts it on top of the listing's occupant.
          expect.objectContaining({ region: "nyc", limit: 1, free: 0 }),
        ],
      },
    })
    expect(error.what).toContain("This work is rebuilt in nyc")
    expect(error.what).toContain("free a machine there with boxd_drop or boxd_reassign")
    expect(error.what).not.toContain('pass region: "fra"')
    expect(k.counter.fake.read().machines.filter((entry) => entry.name === "oc-packed" && entry.status !== "destroyed")).toEqual([])
  })

  test("a prune covers a region outside the allowlist: deleting is not placement", async () => {
    const k = await kit({ options: { regions: ["fra"] } })
    k.counter.fake.snapshot({ region: "nyc", name: "oc-golden-2.4.2-2x8" })
    k.counter.fake.snapshot({ region: "fra", name: "oc-golden-2.4.4-2x8" })
    const one = (await k.runs.boxd_golden({ region: "nyc", prune: true }, k.call())) as GoldenResult
    expect(one.state).toBe("pruned")
    expect(one.removed?.map((image) => image.name)).toEqual(["oc-golden-2.4.2-2x8"])
    k.counter.fake.snapshot({ region: "nyc", name: "oc-golden-2.4.3-2x8" })
    k.reset()
    const all = (await k.runs.boxd_golden({ prune: true }, k.call())) as GoldenResult
    expect(all.state).toBe("pruned")
    expect(all.removed?.map((image) => `${image.region}/${image.name}`).sort()).toEqual(["fra/oc-golden-2.4.4-2x8", "nyc/oc-golden-2.4.3-2x8"])
    expect(k.calls().some((entry) => entry.startsWith("machine new"))).toBe(false)
  })

  test("a work with no recorded region picks its rebuild region from the allowlist", async () => {
    const k = await kit({ options: { regions: ["nyc"] } })
    await k.golden("nyc")
    await k.write(workRecord("homeless", { region: null, machineId: null, laptopDirectory: k.project, pendingCreate: { at: new Date().toISOString(), image: IMAGE } }))
    k.reset()
    const result = (await k.runs.boxd_resume({ workId: "homeless" }, k.call())) as ResumeResult
    expect(result).toMatchObject({ state: "ready", rebuilt: true, region: "nyc" })
    expect(k.calls().find((entry) => entry.startsWith("machine new"))).toContain("--region nyc")
    expect(k.counter.fake.read().machines.filter((entry) => entry.region === "fra")).toEqual([])
  })

  test("a claim that never landed outside the allowlist is refused: it is still new placement", async () => {
    const k = await kit({ options: { regions: ["fra"] } })
    k.counter.fake.snapshot({ region: "nyc", name: IMAGE })
    await k.write(workRecord("claimed", { region: "nyc", laptopDirectory: k.project, pendingCreate: { at: new Date().toISOString(), image: IMAGE } }))
    k.reset()
    const error = await errorOf(k.runs.boxd_ensure({ workId: "claimed" }, k.call()))
    expect(error).toMatchObject({ code: "REGION_NOT_ALLOWED", details: { region: "nyc", allowed: ["fra"] } })
    expect(k.calls().some((entry) => entry.startsWith("machine new"))).toBe(false)
    expect(k.counter.fake.read().machines.filter((machine) => machine.region === "nyc")).toEqual([])
    // Resume refuses it the same way: no machine ever landed there.
    const resumed = await errorOf(k.runs.boxd_resume({ workId: "claimed" }, k.call()))
    expect(resumed).toMatchObject({ code: "REGION_NOT_ALLOWED", details: { region: "nyc", allowed: ["fra"] } })
    expect(k.calls().some((entry) => entry.startsWith("machine new"))).toBe(false)
  })
})

describe("boxd_reassign (design §3.10)", () => {
  test("moves an unstarted work's machine to a new id by its machine id, closes from, and sets the new work up", async () => {
    const k = await kit()
    const machine = await known(k, "spare")
    k.reset()
    const result = (await k.runs.boxd_reassign({ from: "spare", to: "review-api", model: "anthropic/claude-sonnet-4-5", title: "Review the API" }, k.call())) as EnsureResult & { from: string }
    expect(result).toMatchObject({ from: "spare", workId: "review-api", machine: "oc-review-api", machineId: machine.id, created: false })
    expect(k.calls()).toContain(`machine rename ${machine.id} oc-review-api -y --region fra --json`)
    expect(k.calls()).toContain(`machine label set ${machine.id} work review-api --region fra`)
    expect(await k.record("spare")).toMatchObject({ state: "closed", closed: { how: "reassigned", to: "review-api" } })
    const moved = await k.record("review-api")
    expect(moved).toMatchObject({ state: "open", machineId: machine.id, model: "anthropic/claude-sonnet-4-5", title: "Review the API" })
    expect(moved?.pendingRename).toBeUndefined()
    expect(k.counter.fake.read().machines.find((entry) => entry.id === machine.id)).toMatchObject({ name: "oc-review-api", labels: { work: "review-api", ledger: await k.services.ledger.id({ call: { callId: "id", source: "boxd_ensure" } }) } })
  })

  test("refused NOT_REASSIGNABLE for a work with a session, uploaded files, a dirty tree, or an open to", async () => {
    const k = await kit()
    await known(k, "busy-one", { session: { rootId: "ses_x" } })
    await known(k, "files-one", { files: { in: [{ path: "a", bytes: 1, sha256: "0".repeat(64), at: new Date().toISOString() }], out: [] } })
    const dirty = await known(k, "dirty-one")
    const tree = join(k.counter.fake.disk(dirty), "home/boxd/work/dirty-one")
    mkdirSync(tree, { recursive: true })
    Bun.spawnSync(["git", "init", "--quiet", tree])
    writeFileSync(join(tree, "scratch.txt"), "x")
    await known(k, "taken")
    await known(k, "clean")
    for (const [from, to] of [["busy-one", "n1"], ["files-one", "n2"], ["dirty-one", "n3"], ["clean", "taken"]]) {
      expect({ from, code: (await errorOf(k.runs.boxd_reassign({ from, to }, k.call()))).code }).toEqual({ from, code: "NOT_REASSIGNABLE" })
    }
    expect(k.calls().some((entry) => entry.startsWith("machine rename"))).toBe(false)
  })

  test("acting by id: oc-<from> re-pointed to another machine answers NOT_OURS, and nothing is renamed", async () => {
    const k = await kit()
    const machine = await known(k, "repointed")
    k.counter.fake.update((state) => { state.machines.find((entry) => entry.id === machine.id)!.status = "destroyed" })
    k.counter.fake.machine({ name: "oc-repointed", region: "fra", labels: { owner: "boxd" } })
    k.reset()
    expect((await errorOf(k.runs.boxd_reassign({ from: "repointed", to: "other" }, k.call()))).code).toBe("NOT_OURS")
    expect(k.calls().filter((entry) => /^machine (rename|label)/.test(entry))).toEqual([])
    expect(await k.record("other")).toBeUndefined()
  })

  test("a reassign that stopped after writing to is finished by the next ensure of either id", async () => {
    for (const which of ["to", "from"] as const) {
      const k = await kit()
      const machine = await known(k, "half")
      await k.write(workRecord("whole", { region: "fra", machineId: machine.id as never, laptopDirectory: k.project, pendingRename: { from: "half", machineId: machine.id as never, at: new Date().toISOString() } }))
      if (which === "to") {
        const result = (await k.runs.boxd_ensure({ workId: "whole" }, k.call())) as EnsureResult
        expect(result).toMatchObject({ state: "ready", machine: "oc-whole", machineId: machine.id })
      } else {
        // The finish closes the from id first; its ensure then makes it a new work on a machine of its own.
        await k.golden("fra")
        const result = (await k.runs.boxd_ensure({ workId: "half" }, k.call())) as EnsureResult
        expect(result).toMatchObject({ state: "ready", created: true })
        expect(result.machineId).not.toBe(machine.id)
      }
      if (which === "to") expect(await k.record("half")).toMatchObject({ state: "closed", closed: { how: "reassigned", to: "whole" } })
      expect((await k.record("whole"))?.pendingRename).toBeUndefined()
      expect(k.counter.fake.read().machines.find((entry) => entry.id === machine.id)?.name).toBe("oc-whole")
    }
  })

  test("two opposite reassigns at once (L-h): one finishes, the other refuses, and neither waits on the other", async () => {
    const k = await kit()
    await known(k, "left")
    const t0 = Date.now()
    const [one, two] = await Promise.all([
      k.runs.boxd_reassign({ from: "left", to: "right" }, k.call()).then((value) => value, (error: { code?: string }) => error.code),
      k.runs.boxd_reassign({ from: "right", to: "left" }, k.call()).then((value) => value, (error: { code?: string }) => error.code),
    ])
    expect(one).toMatchObject({ from: "left", workId: "right" })
    expect(["NOT_OURS", "NOT_REASSIGNABLE"]).toContain(two as string)
    expect(Date.now() - t0).toBeLessThan(30_000)
  })
})

describe("boxd_resume (design §3.8)", () => {
  test("a hibernated machine is woken by id after the by-id check", async () => {
    const k = await kit()
    const machine = await known(k, "sleepy", { slept: { at: new Date().toISOString(), by: "boxd_sleep" } }, { status: "hibernated" })
    k.reset()
    const result = (await k.runs.boxd_resume({ workId: "sleepy" }, k.call())) as ResumeResult
    expect(result).toMatchObject({ state: "ready", rebuilt: false, machine: "oc-sleepy" })
    expect(k.calls()).toContain(`machine wake ${machine.id} --region fra --json`)
    expect((await k.record("sleepy"))?.slept).toBeUndefined()
  })

  test("a destroyed machine is rebuilt from its image after the two-check gone rule, and the saved transcript is imported", async () => {
    const k = await kit()
    await k.golden("fra")
    const machine = await known(k, "phoenix", {
      session: { rootId: "ses_phoenix" },
      saved: { at: new Date().toISOString(), complete: true, guestVersion: VERSION, sessions: [{ id: "ses_phoenix", parentId: null, sha256: "0".repeat(64), bytes: 10, lastMessageId: null, messages: 0, updated: 0 }] },
    })
    const folder = join(k.services.ledger.workFolder("phoenix"), "exports")
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, "ses_phoenix.json"), JSON.stringify({ info: { id: "ses_phoenix", title: "phoenix" }, messages: [] }))
    k.counter.fake.update((state) => { state.machines.find((entry) => entry.id === machine.id)!.status = "destroyed" })
    k.reset()
    const result = (await k.runs.boxd_resume({ works: ["phoenix"] }, k.call())) as ListResult<ResumeResult>
    expect(result).toMatchObject({ state: "done", results: [{ state: "ready", rebuilt: true }] })
    const calls = k.calls()
    // The gone rule: a fresh listing and a not-found get of the recorded id in every region, before the create.
    const first = calls.indexOf(`machine get ${machine.id} --region fra --json`)
    expect(calls.slice(first - 1, first + 2)).toEqual(["machine list --region all --json", `machine get ${machine.id} --region fra --json`, `machine get ${machine.id} --region nyc --json`])
    expect(calls.findIndex((entry) => entry.startsWith("machine new"))).toBeGreaterThan(first)
    expect(calls.find((entry) => entry.startsWith("machine new"))).toContain(`--from-snapshot ${IMAGE}`)
    expect(k.guest.imports.map((entry) => entry.id)).toEqual(["ses_phoenix"])
    const record = await k.record("phoenix")
    expect(record?.machineId).not.toBe(machine.id)
    expect(record?.session?.rootId).toBe("ses_phoenix")
  })

  test("a rebuild keeps the work's labels on its new machine", async () => {
    const k = await kit()
    await k.golden("fra")
    const labels = { product: "checkout", role: "lane", feature: "boxd-plugin/59", task: "boxd-plugin/130" }
    const machine = await known(k, "labelled", { labels })
    k.counter.fake.update((state) => { state.machines.find((entry) => entry.id === machine.id)!.status = "destroyed" })
    k.reset()
    const result = (await k.runs.boxd_resume({ workId: "labelled" }, k.call())) as ResumeResult
    expect(result).toMatchObject({ state: "ready", rebuilt: true })
    expect((await k.record("labelled"))?.labels).toEqual(labels)
    const created = k.calls().find((entry) => entry.startsWith("machine new"))!
    expect(created).toContain("--label work.feature=boxd-plugin/59 --label work.product=checkout --label work.role=lane --label work.task=boxd-plugin/130")
    expect(k.counter.fake.read().machines.find((entry) => entry.name === "oc-labelled" && entry.status !== "destroyed")?.labels).toMatchObject({
      "work.product": "checkout",
      "work.role": "lane",
      "work.feature": "boxd-plugin/59",
      "work.task": "boxd-plugin/130",
    })
  })

  test("a reached budget.machines refuses a resume rebuild before any machine is made", async () => {
    const k = await kit({ realCost: true, options: { budget: { machines: 1, action: "refuse" } } })
    const machine = await known(k, "phoenix")
    await owned(k, "existing")
    k.counter.fake.update((state) => { state.machines.find((entry) => entry.id === machine.id)!.status = "destroyed" })
    k.reset()
    const error = await errorOf(k.runs.boxd_resume({ workId: "phoenix" }, k.call()))
    expect(error).toMatchObject({ code: "BUDGET_REACHED", details: { scope: "machines", inUse: 1, cap: 1 } })
    expect(k.calls().some((entry) => entry.startsWith("machine new"))).toBe(false)
  })

  test("a failed read is never gone: a get that fails other than not-found rebuilds nothing", async () => {
    const k = await kit()
    const machine = await known(k, "flaky")
    k.counter.fake.update((state) => { state.machines.find((entry) => entry.id === machine.id)!.status = "destroyed" })
    k.counter.fake.fault("machine get", { stderr: "error: upstream timeout" })
    k.reset()
    const error = await errorOf(k.runs.boxd_resume({ workId: "flaky" }, k.call()))
    expect(error.code).toBe("BOXD_FAILED")
    expect(k.calls().some((entry) => entry.startsWith("machine new"))).toBe(false)
  })

  test("a machine renamed by hand is found by its id, and answers NOT_OURS naming it", async () => {
    const k = await kit()
    const machine = await known(k, "renamed")
    k.counter.fake.update((state) => { state.machines.find((entry) => entry.id === machine.id)!.name = "oc-by-hand" })
    const error = await errorOf(k.runs.boxd_resume({ workId: "renamed" }, k.call()))
    expect(error.code).toBe("NOT_OURS")
    expect(error.what).toContain("oc-by-hand")
  })

  test("a reached budget with refuse answers BUDGET_REACHED before anything wakes", async () => {
    const k = await kit({ options: { budget: { daily: 1, action: "refuse" } } })
    await known(k, "frozen", {}, { status: "hibernated" })
    k.budgetReached = true
    k.reset()
    expect((await errorOf(k.runs.boxd_resume({ workId: "frozen" }, k.call()))).code).toBe("BUDGET_REACHED")
    expect(k.calls()).toEqual([])
  })

  test("an unknown work answers NOT_OURS", async () => {
    const k = await kit()
    const result = (await k.runs.boxd_resume({ works: ["nobody"] }, k.call())) as ListResult<ResumeResult>
    expect(result.results[0]).toMatchObject({ state: "refused", error: "NOT_OURS" } satisfies Partial<Refusal>)
  })
})

/** The next all-region listing answers as if the machines that exist had not shown up in it yet (boxd's listing lags). */
const lagListing = (k: Kit, times = 1) => {
  for (let index = 0; index < times; index++) k.counter.fake.fault("machine list", { stdout: "[]\n", stderr: "", code: 0 })
}
const named = (k: Kit, name: string) => k.counter.fake.read().machines.filter((machine) => machine.name === name && machine.status !== "destroyed")

describe("one machine per work, whatever the listing shows (review HIGH-1)", () => {
  test("a recorded create that landed in fra while the listing lags is adopted there, never made again in nyc", async () => {
    const k = await kit()
    await k.golden("all")
    k.counter.fake.update((state) => { state.limits = { fra: 5, nyc: 300 } })
    const landed = await owned(k, "lag")
    await k.write(workRecord("lag", { region: "fra", laptopDirectory: k.project, pendingCreate: { at: new Date().toISOString(), image: IMAGE } }))
    lagListing(k)
    k.reset()
    const result = (await k.runs.boxd_ensure({ workId: "lag" }, k.call())) as EnsureResult
    expect(result).toMatchObject({ state: "ready", region: "fra", machineId: landed.id, created: false, adopted: true })
    expect(named(k, "oc-lag")).toHaveLength(1)
    expect(k.calls().some((entry) => entry.startsWith("machine new"))).toBe(false)
    expect(k.calls()).toContain("machine get oc-lag --region fra --json")
    expect((await k.record("lag"))?.pendingCreate).toBeUndefined()
  })

  test("a create boxd refuses because the name is taken adopts the machine that holds it, never BOXD_FAILED", async () => {
    const k = await kit()
    await k.golden("fra")
    const landed = await owned(k, "taken")
    lagListing(k)
    const result = (await k.runs.boxd_ensure({ workId: "taken", region: "fra" }, k.call())) as EnsureResult
    expect(result).toMatchObject({ state: "ready", machineId: landed.id, created: false, adopted: true })
    expect(named(k, "oc-taken")).toHaveLength(1)
  })

  test("two ensures of one new work at once make one machine, and both answer it", async () => {
    const k = await kit()
    await k.golden("all")
    const [one, two] = (await Promise.all([k.runs.boxd_ensure({ workId: "twice" }, k.call()), k.runs.boxd_ensure({ workId: "twice" }, k.call())])) as EnsureResult[]
    expect(named(k, "oc-twice")).toHaveLength(1)
    expect(one!.machineId).toBe(two!.machineId)
    expect([one!.created, two!.created].sort()).toEqual([false, true])
  })

  test("boxd_resume of a work whose create landed while every listing lags adopts it rather than answering BOXD_FAILED", async () => {
    const k = await kit()
    await k.golden("fra")
    const landed = await owned(k, "late")
    await k.write(workRecord("late", { region: "fra", laptopDirectory: k.project, pendingCreate: { at: new Date().toISOString(), image: IMAGE } }))
    lagListing(k, 2)
    const result = (await k.runs.boxd_resume({ workId: "late" }, k.call())) as ResumeResult
    expect(result).toMatchObject({ state: "ready", rebuilt: false, region: "fra" })
    expect(named(k, "oc-late")).toHaveLength(1)
    expect((await k.record("late"))?.machineId as string | null | undefined).toBe(landed.id)
  })
})

describe("integration lows (C1)", () => {
  const getLags = (k: Kit, name: string, times: number) => {
    for (let index = 0; index < times; index++) k.counter.fake.fault("machine get", { stderr: `error: no machine "${name}" in fra\n`, code: 1 })
  }

  test("adopt: true never takes a machine whose id another open work records", async () => {
    const k = await kit()
    const machine = k.counter.fake.machine({ name: "oc-thief", region: "fra", labels: { team: "data" } })
    await k.write(workRecord("holder", { region: "fra", machineId: machine.id as never, laptopDirectory: k.project }))
    k.reset()
    const error = await errorOf(k.runs.boxd_ensure({ workId: "thief", adopt: true }, k.call()))
    expect(error.code).toBe("NOT_OURS")
    expect(error.what).toContain("holder")
    expect(k.calls().filter((entry) => /^machine (exec|wake|resize|reboot|rename|label|remove|new)/.test(entry))).toEqual([])
    expect(await k.record("thief")).toBeUndefined()
    expect((await k.record("holder"))?.machineId as string | null | undefined).toBe(machine.id)
  })

  test("a resume whose create is refused as taken while the get still lags answers starting, and the next resume adopts it", async () => {
    const k = await kit()
    await k.golden("fra")
    const landed = await owned(k, "slow")
    await k.write(workRecord("slow", { region: "fra", laptopDirectory: k.project, pendingCreate: { at: new Date().toISOString(), image: IMAGE } }))
    lagListing(k, 2)
    getLags(k, "oc-slow", 2)
    const first = (await k.runs.boxd_resume({ workId: "slow" }, k.call())) as ResumeResult
    expect(first).toMatchObject({ state: "starting", rebuilt: false })
    expect(first.next).toContain('boxd_resume({ workId: "slow" })')
    expect(named(k, "oc-slow")).toHaveLength(1)
    const second = (await k.runs.boxd_resume({ workId: "slow" }, k.call())) as ResumeResult
    expect(second).toMatchObject({ state: "ready", rebuilt: false, region: "fra" })
    expect((await k.record("slow"))?.machineId as string | null | undefined).toBe(landed.id)
    expect(named(k, "oc-slow")).toHaveLength(1)
  })

  test("a get that lags its create's refusal once is read again in the same call, and the machine adopted", async () => {
    const k = await kit()
    await k.golden("fra")
    const landed = await owned(k, "once")
    lagListing(k)
    getLags(k, "oc-once", 1)
    const result = (await k.runs.boxd_ensure({ workId: "once", region: "fra" }, k.call())) as EnsureResult
    expect(result).toMatchObject({ state: "ready", machineId: landed.id, created: false, adopted: true })
    expect(named(k, "oc-once")).toHaveLength(1)
  })
})

describe("auto counts the machines that landed (review MEDIUM-3)", () => {
  test("six creates where fra has the image and 3 free and nyc 40: three go to each region, none refused", async () => {
    const k = await kit()
    await k.golden("fra")
    k.counter.fake.update((state) => { state.limits = { fra: 3, nyc: 40 } })
    // The machine-limit answer is cached from before the creates, as at the start of a long list.
    await k.services.boxd.machineLimit({ call: { callId: "warm", source: "boxd_status" } })
    const list = (await k.runs.boxd_ensure({ works: Array.from({ length: 6 }, (_, index) => ({ workId: `w${index}`, wait: "created" })) }, k.call())) as ListResult<EnsureResult>
    expect(list.counts.refused).toBeUndefined()
    const regions = list.results.map((entry) => (entry as EnsureResult).region).sort()
    expect(regions).toEqual(["fra", "fra", "fra", "nyc", "nyc", "nyc"])
  })
})

describe("the bound B holds for active steps (review MEDIUM-4)", () => {
  test("a single ensure with B of 1.5 s and 0.9 s of CLI latency answers creating and starts no create", async () => {
    // The image is built under the ordinary bound (a slow test machine needs more than 1.5 s for it); only the ensure
    // under test runs with B of 1.5 s.
    let bound = 4 * 60_000
    const k = await kit({ seam: { boundMs: () => bound } })
    await k.golden("fra")
    bound = 1_500
    k.counter.fake.update((state) => { state.latencyMs = [900, 900] })
    const t0 = Date.now()
    const result = (await k.runs.boxd_ensure({ workId: "late", region: "fra" }, k.call())) as EnsureResult
    expect(result.state).toBe("creating")
    expect(result.next).toContain('boxd_ensure({ workId: "late" })')
    expect(k.calls().some((entry) => entry.startsWith("machine new oc-late"))).toBe(false)
    // Only the reads before the create ran: a listing, the snapshots and the machine limit.
    expect(Date.now() - t0).toBeLessThan(1_500 + 3 * 1_200)
  })

  test("a known work with less time left than setup's bound answers starting and runs no setup", async () => {
    const k = await kit({ seam: { boundMs: 20_000 } })
    await known(k, "tight")
    k.reset()
    const result = (await k.runs.boxd_ensure({ workId: "tight" }, k.call())) as EnsureResult
    expect(result).toMatchObject({ state: "starting", machineId: expect.any(String) })
    expect(k.calls().some((entry) => entry.startsWith("machine exec"))).toBe(false)
  })
})

describe("a reassign to a taken name (review MEDIUM-5)", () => {
  test("is refused before anything is written when a listing shows oc-<to>", async () => {
    const k = await kit()
    await known(k, "src")
    k.counter.fake.machine({ name: "oc-dst", region: "nyc", labels: { team: "someone" } })
    k.reset()
    const error = await errorOf(k.runs.boxd_reassign({ from: "src", to: "dst" }, k.call()))
    expect(error.code).toBe("NOT_REASSIGNABLE")
    expect(await k.record("dst")).toBeUndefined()
    expect(k.calls().some((entry) => entry.startsWith("machine rename"))).toBe(false)
  })

  test("a rename boxd refuses as taken rolls to back, and both works carry on", async () => {
    const k = await kit()
    const source = await known(k, "src")
    k.counter.fake.machine({ name: "oc-dst", region: "fra", labels: { team: "someone" } })
    lagListing(k)
    const error = await errorOf(k.runs.boxd_reassign({ from: "src", to: "dst" }, k.call()))
    expect(error.code).toBe("NOT_REASSIGNABLE")
    expect(await k.record("dst")).toMatchObject({ state: "closed", closed: { how: "reassigned", to: "src" } })
    expect((await k.record("dst"))?.pendingRename).toBeUndefined()
    expect(await k.record("src")).toMatchObject({ state: "open", machineId: source.id })
    expect(await k.runs.boxd_ensure({ workId: "src" }, k.call())).toMatchObject({ state: "ready", machineId: source.id })
    expect((await errorOf(k.runs.boxd_ensure({ workId: "dst" }, k.call()))).code).toBe("NOT_OURS")
  })
})

describe("waits ride out an outage and a busy runner (review MEDIUM 5b)", () => {
  /** 40 works whose guest server is down for 6 s, behind 300 ms of CLI latency. */
  async function outage(k: Kit, run: () => Promise<ListResult<{ readonly state: string }>>) {
    const port = k.counter.fake.read().port
    k.counter.fake.update((state) => {
      state.latencyMs = [300, 300]
      state.port = 9
    })
    const back = setTimeout(() => k.counter.fake.update((state) => { state.port = port }), 6_000)
    try {
      return await run()
    } finally {
      clearTimeout(back)
    }
  }

  test("ensure: 40 works all end ready or starting, none unreachable or BOXD_FAILED", async () => {
    const k = await kit({ seam: { intervalMs: 500 } })
    for (let index = 0; index < 40; index++) await known(k, `p${index}`)
    const list = await outage(k, () => k.runs.boxd_ensure({ works: Array.from({ length: 40 }, (_, index) => ({ workId: `p${index}` })) }, k.call()) as Promise<ListResult<EnsureResult>>)
    const states = list.results.map((entry) => entry.state)
    expect(states.filter((state) => state !== "ready" && state !== "starting")).toEqual([])
    expect(list.results.filter((entry) => (entry as Refusal).error !== undefined)).toEqual([])
  }, 180_000)

  test("resume: 40 hibernated works all end ready or starting, none unreachable or BOXD_FAILED", async () => {
    const k = await kit()
    for (let index = 0; index < 40; index++) await known(k, `q${index}`, {}, { status: "hibernated" })
    const list = await outage(k, () => k.runs.boxd_resume({ works: Array.from({ length: 40 }, (_, index) => `q${index}`) }, k.call()) as Promise<ListResult<ResumeResult>>)
    expect(list.results.map((entry) => entry.state).filter((state) => state !== "ready" && state !== "starting")).toEqual([])
    expect(list.results.filter((entry) => (entry as Refusal).error !== undefined)).toEqual([])
  }, 180_000)

  test("a wait whose listings fail on the real runner keeps waiting, and ends ready", async () => {
    const k = await kit({ seam: { intervalMs: 100 } })
    await known(k, "relisted")
    const port = k.counter.fake.read().port
    k.counter.fake.update((state) => { state.port = 9 })
    // Every listing in the next second fails: the wait's own listing and the runner's refresh alike.
    for (let index = 0; index < 4; index++) k.counter.fake.fault("machine list", { stderr: "error: network unreachable", code: 1 })
    const back = setTimeout(() => k.counter.fake.update((state) => { state.port = port }), 1_000)
    const result = (await k.runs.boxd_ensure({ workId: "relisted" }, k.call())) as EnsureResult
    clearTimeout(back)
    expect(result.state).toBe("ready")
  })

  test("a session read whose listing fails once is read again, and acts on the answer", async () => {
    const k = await kit()
    const machine = await known(k, "relist-size", { session: { rootId: "ses_relist" } })
    k.guest.sessions.set("ses_relist", { id: "ses_relist", busy: false, directory: "/home/boxd/work/relist-size", messages: [], inbox: [], updated: Date.now() })
    await new Promise((resolve) => setTimeout(resolve, 2_100))
    k.counter.fake.fault("machine list", { stderr: "error: network unreachable", code: 1 })
    expect(await k.runs.boxd_ensure({ workId: "relist-size", size: "4x16" }, k.call())).toMatchObject({ state: "ready", size: "4x16" })
    expect(k.calls()).toContain(`machine resize ${machine.id} --vcpu 4 -y --region fra --json`)
  })

  test("a signed-out CLI is not a listing to wait for: the wait answers its refusal at once", async () => {
    const { readTarget } = await import("../../src/fleet/ensure.js")
    const { boxdError } = await import("../../src/errors.js")
    const machines = { services: { boxd: { list: async () => Promise.reject(boxdError("BOXD_MISSING", "not signed in")) } } } as never
    const refused = await readTarget(machines, "fra", "oc-x", null, { call: { callId: "t", source: "boxd_ensure" } }).then(
      () => undefined,
      (error: unknown) => error as { code: string; details: Record<string, unknown> },
    )
    expect([refused?.code, refused?.details.kind]).toEqual(["BOXD_MISSING", undefined])
  })

  test("a wait whose serve reads are refused for the listing's age keeps waiting, and ends ready", async () => {
    const k = await kit({ seam: { intervalMs: 100 } })
    await known(k, "queued")
    const port = k.counter.fake.read().port
    k.counter.fake.update((state) => { state.port = 9 })
    k.staleReads = 4
    const back = setTimeout(() => k.counter.fake.update((state) => { state.port = port }), 1_000)
    const result = (await k.runs.boxd_ensure({ workId: "queued" }, k.call())) as EnsureResult
    clearTimeout(back)
    expect(result.state).toBe("ready")
    expect(k.staleReads).toBe(0)
  })

  test("ensure's and resume's single session reads retry once on the marker, and act on the answer", async () => {
    const k = await kit()
    const machine = await known(k, "sized", { session: { rootId: "ses_sized" } })
    k.guest.sessions.set("ses_sized", { id: "ses_sized", busy: false, directory: "/home/boxd/work/sized", messages: [], inbox: [], updated: Date.now() })
    k.staleReads = 1
    expect(await k.runs.boxd_ensure({ workId: "sized", size: "4x16" }, k.call())).toMatchObject({ state: "ready", size: "4x16" })
    expect(k.calls()).toContain(`machine resize ${machine.id} --vcpu 4 -y --region fra --json`)
    // Refused twice: the state is unknown, so the resize waits for the next call rather than guessing.
    k.staleReads = 2
    expect((await errorOf(k.runs.boxd_ensure({ workId: "sized", size: "8x32" }, k.call()))).code).toBe("MACHINE_STARTING")

    const saved = { at: new Date().toISOString(), complete: true, guestVersion: VERSION, sessions: [{ id: "ses_sized", parentId: null, sha256: "0".repeat(64), bytes: 1, lastMessageId: null, messages: 0, updated: 0 }] }
    await k.write({ ...(await k.record("sized"))!, saved })
    k.staleReads = 2
    // Resume's read of the session, refused twice, is not taken for missing: nothing is imported, and it answers starting.
    expect(await k.runs.boxd_resume({ workId: "sized" }, k.call())).toMatchObject({ state: "starting" })
    expect(k.guest.imports).toEqual([])
  })

  test("a session read the read rule did not make is retried once, and never read as busy, missing or failed", async () => {
    const { readOnce, notReadYet } = await import("../../src/fleet/ensure.js")
    const { boxdError } = await import("../../src/errors.js")
    const stale = () => boxdError("BOXD_FAILED", "listing aged in the queue", { rule: "listing-age", kind: "listing-stale" })
    const asleep = () => boxdError("MACHINE_ASLEEP", "not running", { kind: "not-readable" })
    const failedListing = () => boxdError("BOXD_FAILED", "the listing the read needed failed", { kind: "listing-failed", retryable: true })
    expect([stale(), asleep(), failedListing()].every(notReadYet)).toBe(true)
    expect(notReadYet(boxdError("BOXD_FAILED", "something else"))).toBe(false)
    let tries = 0
    expect(await readOnce(async () => (++tries === 1 ? Promise.reject(stale()) : "idle"))).toBe("idle")
    tries = 0
    expect(await readOnce(async () => (++tries === 1 ? Promise.reject(failedListing()) : "idle"))).toBe("idle")
    expect(await readOnce(async () => Promise.reject(asleep()))).toBeUndefined()
    await expect(readOnce(async () => Promise.reject(boxdError("GUEST_FAILED", "a real failure")))).rejects.toThrow("GUEST_FAILED")
  })
})

describe("the reviewer's lows", () => {
  test("LOW-7: a known machine missing in its region says boxd_resume checks every region, not MACHINE_GONE", async () => {
    const k = await kit()
    const machine = await known(k, "vanished")
    k.counter.fake.update((state) => { state.machines.find((entry) => entry.id === machine.id)!.status = "destroyed" })
    const error = await errorOf(k.runs.boxd_ensure({ workId: "vanished" }, k.call()))
    expect(error.code).toBe("BOXD_FAILED")
    expect(error.what).toContain("boxd_resume")
    expect(error.what).toContain("checks every region")
  })

  test("LOW-10: an adopted machine of another size is resized to the size asked for, by id, when idle", async () => {
    const k = await kit()
    const machine = await owned(k, "small", { vcpu: 2 })
    const result = (await k.runs.boxd_ensure({ workId: "small", size: "4x16" }, k.call())) as EnsureResult
    expect(result).toMatchObject({ state: "ready", adopted: true, size: "4x16" })
    expect(k.calls()).toContain(`machine resize ${machine.id} --vcpu 4 -y --region fra --json`)
  })
})

describe("a get's label-based target only adopts a work with no recorded machine id (contract 7b2a417)", () => {
  const op = { call: { callId: "probe", source: "boxd_ensure" as const } }

  test("a work with a recorded id is never taken over by a fully labelled machine that now holds its name", async () => {
    const k = await kit()
    const machine = await known(k, "pinned")
    k.counter.fake.update((state) => { state.machines.find((entry) => entry.id === machine.id)!.status = "destroyed" })
    const stranger = k.counter.fake.machine({ name: "oc-pinned", region: "fra", labels: { owner: "boxd", role: "session", work: "pinned" } })
    // The port would hand it out for adoption by its labels...
    expect((await k.services.boxd.get("fra", "oc-pinned", op)).owned?.target.machineId as string | undefined).toBe(stranger.id)
    k.reset()
    // ...but ensure and resume resolve the recorded id, and refuse.
    expect((await errorOf(k.runs.boxd_ensure({ workId: "pinned" }, k.call()))).code).toBe("NOT_OURS")
    expect((await errorOf(k.runs.boxd_resume({ workId: "pinned" }, k.call()))).code).toBe("NOT_OURS")
    expect(k.calls().filter((entry) => /^machine (exec|wake|resize|reboot|rename|label|remove)/.test(entry))).toEqual([])
    expect((await k.record("pinned"))?.machineId as string | null | undefined).toBe(machine.id)
  })

  test("a rebuild whose create finds the name taken refuses NOT_OURS for a work with a recorded id, and adopts nothing", async () => {
    const k = await kit()
    await k.golden("fra")
    const machine = await known(k, "rebuilt")
    k.counter.fake.update((state) => { state.machines.find((entry) => entry.id === machine.id)!.status = "destroyed" })
    k.counter.fake.machine({ name: "oc-rebuilt", region: "fra", labels: { owner: "boxd", role: "session", work: "rebuilt" } })
    lagListing(k, 2)
    expect((await errorOf(k.runs.boxd_resume({ workId: "rebuilt" }, k.call()))).code).toBe("NOT_OURS")
    expect((await k.record("rebuilt"))?.machineId as string | null | undefined).toBe(machine.id)
  })

  test("a machine renamed by hand keeps another work's label: no adoption target, and ensure refuses NOT_OURS", async () => {
    const k = await kit()
    k.counter.fake.machine({ name: "oc-renamed", region: "fra", labels: { owner: "boxd", role: "session", work: "original" } })
    expect((await k.services.boxd.get("fra", "oc-renamed", op)).owned).toBeUndefined()
    k.counter.fake.machine({ name: "oc-proper", region: "fra", labels: { owner: "boxd", role: "session", work: "proper" } })
    expect((await k.services.boxd.get("fra", "oc-proper", op)).owned).toBeDefined()
    k.reset()
    expect((await errorOf(k.runs.boxd_ensure({ workId: "renamed" }, k.call()))).code).toBe("NOT_OURS")
    expect(k.calls().filter((entry) => !entry.startsWith("machine list"))).toEqual([])
  })

  test("a shared machine gets no adoption target, and is refused MACHINE_SHARED", async () => {
    const k = await kit()
    k.counter.fake.machine({ name: "oc-common", region: "fra", sharing: "shared", labels: { owner: "boxd", role: "session", work: "common" } })
    expect((await k.services.boxd.get("fra", "oc-common", op)).owned).toBeUndefined()
    expect((await errorOf(k.runs.boxd_ensure({ workId: "common" }, k.call()))).code).toBe("MACHINE_SHARED")
  })
})

describe("boxd_ensure: a slot on a shared machine", () => {
  test("two works with one machine make one create and two slots, both ready", async () => {
    const k = await kit()
    await k.golden("fra", "4x16")
    k.reset()
    const seen: Array<{ action: string; input: { slot?: string } }> = []
    const setup = k.services.guest.setup
    k.services.guest.setup = async (target, input, context) => {
      seen.push({ action: "setup", input: { slot: input.slot } })
      return setup(target, input, context)
    }
    const serve = k.services.guest.serve
    k.services.guest.serve = async (target, input, context) => {
      seen.push({ action: "serve", input: { slot: input.slot } })
      return serve(target, input, context)
    }

    const first = (await k.runs.boxd_ensure({ workId: "docs", machine: "common", region: "fra", size: "4x16" }, k.call())) as EnsureResult
    const second = (await k.runs.boxd_ensure({ workId: "review", machine: "common" }, k.call())) as EnsureResult

    expect(first).toMatchObject({ state: "ready", machine: "oc-shared-common", region: "fra", size: "4x16", created: true })
    expect(second).toMatchObject({ state: "ready", machine: "oc-shared-common", machineId: first.machineId, size: "4x16", created: false })
    const created = k.calls().filter((entry) => entry.startsWith("machine new"))
    expect(created).toHaveLength(1)
    expect(created[0]).toContain("--label owner=boxd")
    expect(created[0]).toContain("--label shared=common")
    expect(created[0]).not.toContain("--label work=")
    expect(k.calls().some((entry) => entry.startsWith("machine resize"))).toBe(false)
    expect(await k.record("docs")).toMatchObject({ slot: true, machine: "oc-shared-common", machineId: first.machineId, region: "fra", size: "4x16" })
    expect(await k.record("review")).toMatchObject({ slot: true, machine: "oc-shared-common", machineId: first.machineId, size: "4x16" })
    expect(seen.filter((entry) => entry.action === "setup").map((entry) => entry.input.slot)).toEqual(["docs", "review"])
  })

  test("a work past slotsPerMachine is refused before anything is created or set up", async () => {
    const k = await kit({ options: { slotsPerMachine: 2 } })
    await k.golden("fra")
    await k.runs.boxd_ensure({ workId: "docs", machine: "common", region: "fra" }, k.call())
    await k.runs.boxd_ensure({ workId: "review", machine: "common" }, k.call())
    k.reset()

    const call = k.call()
    const error = await errorOf(k.runs.boxd_ensure({ workId: "third", machine: "common" }, call))
    expect(error).toMatchObject({ code: "SLOTS_FULL", details: { machine: "oc-shared-common", works: 2, cap: 2 } })
    expect(contractCodeOf(error.code ?? "")).toBe("BUDGET_EXCEEDED")
    expect(error.what ?? "").toContain("slotsPerMachine")
    expect(await k.record("third")).toBeUndefined()
    expect(k.calls().some((entry) => /^machine (new|label|wake|resize)/.test(entry))).toBe(false)
    expect(k.counter.fake.spawns().filter((spawn) => spawn.call === call.id && spawn.action === "setup")).toHaveLength(0)
  })

  test("a later size or region that differs from the shared machine is refused, and nothing is resized or moved", async () => {
    const k = await kit()
    await k.golden("fra")
    await k.runs.boxd_ensure({ workId: "docs", machine: "common", region: "fra", size: "2x8" }, k.call())
    k.reset()

    // A slot work never resizes its shared machine, not even through its own ensure.
    const own = await errorOf(k.runs.boxd_ensure({ workId: "docs", size: "4x16" }, k.call()))
    expect(own).toMatchObject({ code: "NAME_INVALID", details: { field: "size" } })
    const sized = await errorOf(k.runs.boxd_ensure({ workId: "review", machine: "common", size: "4x16" }, k.call()))
    expect(sized).toMatchObject({ code: "NAME_INVALID", details: { field: "size" } })
    const moved = await errorOf(k.runs.boxd_ensure({ workId: "review", machine: "common", region: "nyc" }, k.call()))
    expect(moved).toMatchObject({ code: "NAME_INVALID", details: { field: "region" } })
    expect(await k.record("review")).toBeUndefined()
    expect(k.calls().some((entry) => /^machine (new|resize|label|wake)/.test(entry))).toBe(false)
  })

  test("two concurrent ensures for a new shared machine make one machine", async () => {
    const k = await kit()
    await k.golden("all")
    k.reset()
    const [one, two] = (await Promise.all([
      k.runs.boxd_ensure({ workId: "one", machine: "common", region: "fra" }, k.call()),
      k.runs.boxd_ensure({ workId: "two", machine: "common", region: "fra" }, k.call()),
    ])) as EnsureResult[]

    expect([one.state, two.state]).toEqual(["ready", "ready"])
    expect(one.machineId).toBe(two.machineId)
    expect(k.counter.fake.read().machines.filter((machine) => machine.name === "oc-shared-common" && machine.status !== "destroyed")).toHaveLength(1)
  })

  test("a work never moves between its own machine and a shared one", async () => {
    const k = await kit()
    await k.golden("fra")
    await k.runs.boxd_ensure({ workId: "own", region: "fra" }, k.call())
    const move = await errorOf(k.runs.boxd_ensure({ workId: "own", machine: "common" }, k.call()))
    expect(move).toMatchObject({ code: "NAME_INVALID", details: { field: "machine" } })

    const shared = (await k.runs.boxd_ensure({ workId: "slot", machine: "common", region: "fra" }, k.call())) as EnsureResult
    const kept = (await k.runs.boxd_ensure({ workId: "slot" }, k.call())) as EnsureResult
    expect(kept).toMatchObject({ state: "ready", machine: "oc-shared-common", machineId: shared.machineId })
    const other = await errorOf(k.runs.boxd_ensure({ workId: "slot", machine: "other" }, k.call()))
    expect(other).toMatchObject({ code: "NAME_INVALID", details: { field: "machine" } })
  })

  test("resume rebuilds a slot work into its shared machine, never as a machine of its own", async () => {
    const k = await kit()
    await k.golden("fra")
    const made = (await k.runs.boxd_ensure({ workId: "docs", machine: "common", region: "fra" }, k.call())) as EnsureResult
    await k.runs.boxd_ensure({ workId: "review", machine: "common" }, k.call())
    k.counter.fake.update((state) => {
      state.machines.find((machine) => machine.name === "oc-shared-common")!.status = "destroyed"
    })
    // A listing taken now, as boxd would have after the destroy: the cached one still shows the machine running.
    await k.runtime.boxd.list({ maxAgeMs: 0 }, { call: { callId: "destroyed", source: "boxd_resume" } })
    k.reset()
    const setups: Array<string | undefined> = []
    const setup = k.services.guest.setup
    k.services.guest.setup = async (target, input, context) => {
      setups.push(input.slot)
      return setup(target, input, context)
    }
    let resumed: unknown
    try {
      resumed = await k.runs.boxd_resume({ workId: "docs" }, k.call())
    } finally {
      k.services.guest.setup = setup
    }
    expect(resumed).toMatchObject({ state: "ready", machine: "oc-shared-common", region: "fra", rebuilt: true })
    expect(setups).toEqual(["docs"])
    const created = k.calls().filter((entry) => entry.startsWith("machine new"))
    expect(created).toHaveLength(1)
    expect(created[0]).toContain("oc-shared-common")
    expect(created[0]).toContain("--label shared=common")
    expect(k.calls().some((entry) => entry.includes("oc-docs"))).toBe(false)
    const rebuilt = k.counter.fake.read().machines.find((machine) => machine.name === "oc-shared-common" && machine.status !== "destroyed")!
    expect(rebuilt.labels).toMatchObject({ owner: "boxd", shared: "common" })
    expect(await k.record("docs")).toMatchObject({ slot: true, machine: "oc-shared-common", machineId: rebuilt.id })
    expect(rebuilt.id).not.toBe(made.machineId)

    // The other slot work joins the machine this resume rebuilt, by its shared labels rather than its old id.
    k.reset()
    const joined = await k.runs.boxd_resume({ workId: "review" }, k.call())
    expect(joined).toMatchObject({ state: "ready", machine: "oc-shared-common", rebuilt: false })
    expect(k.calls().some((entry) => entry.startsWith("machine new"))).toBe(false)
    expect(await k.record("review")).toMatchObject({ slot: true, machine: "oc-shared-common", machineId: rebuilt.id })
  })

  test("resume of a slot work on another OpenCode passes the work's slot to the upgrade", async () => {
    const k = await kit()
    await k.golden("fra")
    const made = (await k.runs.boxd_ensure({ workId: "docs", machine: "common", region: "fra" }, k.call())) as EnsureResult
    const machine = k.counter.fake.read().machines.find((entry) => entry.id === made.machineId)!
    // The guest's OpenCode is another release, so a resume brings it to this laptop's before the transcript moves.
    writeFileSync(join(k.counter.fake.disk(machine), ".opencode-version"), "2.4.3\n")
    const folder = join(k.services.ledger.workFolder("docs"), "exports")
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, "ses_docs.json"), JSON.stringify({ info: { id: "ses_docs", title: "docs" }, messages: [] }))
    await k.write({
      ...(await k.record("docs"))!,
      saved: { at: new Date().toISOString(), complete: true, guestVersion: "2.4.3", sessions: [{ id: "ses_docs", parentId: null, sha256: "0".repeat(64), bytes: 10, lastMessageId: null, messages: 0, updated: 0 }] },
    })
    k.reset()
    const upgrades: Array<{ version: string; slot?: string }> = []
    const upgrade = k.services.guest.upgrade
    k.services.guest.upgrade = async (target, input, context) => {
      upgrades.push(input)
      return upgrade(target, input, context)
    }
    // The import itself is another call's proof: this one stops before the guest helper reads the export.
    const imported: Array<{ slot?: string }> = []
    const importing = k.services.guest.import
    k.services.guest.import = async (_target, input) => {
      imported.push({ slot: input.slot })
      return { rootId: "ses_docs" }
    }
    let resumed: unknown
    try {
      resumed = await k.runs.boxd_resume({ workId: "docs" }, k.call())
    } finally {
      k.services.guest.upgrade = upgrade
      k.services.guest.import = importing
    }
    // The slot's own server is restarted, never the machine's slotless one.
    expect(upgrades).toEqual([{ version: VERSION, slot: "docs" }])
    expect(imported).toEqual([{ slot: "docs" }])
    expect(resumed).toMatchObject({ state: "ready", machine: "oc-shared-common" })
  })

  test("an early building answer for a slot work names oc-shared-<name>, not oc-<workId>", async () => {
    const k = await kit({ seam: { boundMs: 300 } })
    const result = (await k.runs.boxd_ensure({ workId: "docs", machine: "common", region: "fra" }, k.call())) as EnsureResult
    expect(result).toMatchObject({ state: "creating", machine: "oc-shared-common", machineId: null })
  })

  test("an early answer for time on a slot work names oc-shared-<name>, not oc-<workId>", async () => {
    const k = await kit({ seam: { boundMs: 40_000 } })
    await k.golden("fra")
    k.reset()
    const result = (await k.runs.boxd_ensure({ workId: "docs", machine: "common", region: "fra" }, k.call())) as EnsureResult
    expect(result).toMatchObject({ state: "creating", machine: "oc-shared-common", machineId: null })
    expect(k.calls().some((entry) => entry.startsWith("machine new"))).toBe(false)
  })

  test("reassign refuses a slot work before any machine change", async () => {
    const k = await kit()
    await k.golden("fra")
    await k.runs.boxd_ensure({ workId: "docs", machine: "common", region: "fra" }, k.call())
    k.reset()
    const refused = await errorOf(k.runs.boxd_reassign({ from: "docs", to: "next" }, k.call()))
    expect(refused).toMatchObject({ code: "SLOT_UNSUPPORTED" })
    expect(refused.what).toContain("oc-shared-common")
    expect(k.calls().filter((entry) => /^machine (rename|label|remove|wake|new)/.test(entry))).toEqual([])
    expect(await k.record("docs")).toMatchObject({ state: "open", slot: true })
    expect(await k.record("next")).toBeUndefined()
  })
})
