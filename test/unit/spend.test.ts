// F-07 metering: every billable wake/create/resume/mutation branch has a structured numeric or explicitly unknown
// preview, a finite ceiling revalidated before the first charged provider call, effect ask on all spend commits, and
// truthful charged usage on commits. All tests are offline on the fake boxd CLI and fake guest.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { manifest } from "../../src/manifest.js"
import { createHandlers } from "../../src/handlers/index.js"
import { sessionRuns } from "../../src/fleet/sessions.js"
import { parseOptions } from "../../src/options.js"
import { localDay } from "../../src/ledger/hours.js"
import { ceilingOf, forgetPlanBound, previewSpend, rateQuote, rememberPlanBound, type SpendCostPreview, type SpendUsageReport } from "../../src/cost/spend.js"
import { PUBLIC_RATE_PROVENANCE, toUsdMicros } from "../../src/cost/rates.js"
import type { MeteredHours, WorkRecord } from "../../src/ledger/types.js"
import type { MethodCall } from "@we-the-rebel-alliance/plugin-contract/register"
import { startKit, VERSION, workRecord, type Kit } from "../support/machines-kit.js"

setDefaultTimeout(60_000)
const kits: Kit[] = []
afterEach(async () => {
  for (const kit of kits.splice(0)) await kit.dispose()
})

const paidKit = async (options: Record<string, unknown> = {}) => {
  const made = await startKit({ options: { spendCeiling: { machineHours: 100 }, ...options } })
  kits.push(made)
  return made
}
const rawKit = async (options: Record<string, unknown> = {}) => {
  const made = await startKit({ options })
  kits.push(made)
  return made
}
const now = () => new Date()
const hoursAtNow = (over: Partial<MeteredHours> = {}): MeteredHours => {
  const at = now()
  return {
    existedSeconds: 0,
    runningSeconds: 0,
    asleepSeconds: 0,
    todayExistedSeconds: 0,
    todayRunningSeconds: 0,
    todayAsleepSeconds: 0,
    cost: 0,
    todayCost: 0,
    currency: "EUR",
    ratesSource: "public",
    day: localDay(at),
    phase: "idle",
    at: at.toISOString(),
    ...over,
  }
}

/** A ledger work with a machine on the fake CLI; status asleep sets slept and a hibernated fake machine. */
async function seed(k: Kit, workId: string, options: { status?: "running" | "hibernated" | "destroyed"; over?: Partial<WorkRecord> } = {}) {
  const status = options.status ?? "running"
  const ledgerId = await k.services.ledger.id({ call: { callId: "seed", source: "boxd_ensure" } })
  const machine = k.counter.fake.machine({
    name: `oc-${workId}`,
    region: "fra",
    status,
    labels: { owner: "boxd", role: "session", work: workId, ledger: ledgerId },
  })
  await k.write(
    workRecord(workId, {
      region: "fra",
      machineId: machine.id as never,
      laptopDirectory: k.project,
      guestDirectory: `/home/boxd/work/${workId}`,
      ...(status === "hibernated" ? { slept: { at: now().toISOString(), by: "boxd_sleep" as const }, hours: hoursAtNow({ phase: "asleep" }) } : { hours: hoursAtNow() }),
      ...(options.over ?? {}),
    }),
  )
  k.reset()
  return machine
}

function runner(k: Kit) {
  const session = sessionRuns(k.services)
  const handlers = createHandlers({
    runs: { ...k.runs, ...session.runs } as never,
    selectors: session.selectors,
    source: { ledger: k.services.ledger, identity: () => ({ id: "os-user:test", label: "test" }), now: () => k.services.clock.now() } as never,
    status: { hostVersion: VERSION, problems: () => [], fleet: async () => { throw new Error("unused") }, works: async () => { throw new Error("unused") } } as never,
    services: k.services,
  })
  const preview = async (name: string, input: Record<string, unknown>) => {
    const handler = handlers[name]!
    return (await handler.run(input, { id: `plan-${++seq}` } as never)) as Record<string, unknown> & { output: { cost?: Record<string, any> } }
  }
  const commit = async (_payment: string, name: string, plan: Record<string, unknown>, over: Partial<MethodCall> = {}) => {
    const handler = handlers[name]!
    const call = {
      id: `commit-${++seq}`,
      sessionID: "ses_coordinator",
      agent: "build",
      messageID: "msg_1",
      signal: new AbortController().signal,
      account: "default",
      traceparent: "00-test",
      bus: undefined,
      door: "rpc" as const,
      ...over,
      plan,
    } as unknown as MethodCall
    return (await handler.run({ planId: "plan" }, call)) as Record<string, unknown>
  }
  return { handlers, preview, commit }
}
let seq = 0
type SpendFailure = Error & { readonly usage?: SpendUsageReport; readonly cost?: SpendUsageReport; readonly refusal?: { readonly code: string; readonly what: string; readonly next: string } }
const failureOf = (promise: Promise<unknown>): Promise<SpendFailure> => promise.then(() => { throw new Error("expected the call to fail") }, (error: unknown) => error as SpendFailure)
const reservationFile = (k: Kit, callId: string) => join(k.services.ledgerRoot, "v1", "spend-reservations", `${encodeURIComponent(callId)}.json`)

describe("F-07 contract surface", () => {
  test("all seven spend commits ask even at access all, as do the metal declarations", () => {
    for (const name of ["ensure", "submit", "harvest", "resume", "reassign", "golden", "exec"]) {
      expect(manifest.methods[name]?.effect).toBe("ask")
    }
    for (const name of ["plan_ensure", "plan_submit", "plan_harvest", "plan_resume", "plan_reassign", "plan_golden", "plan_exec"]) {
      expect(manifest.methods[name]?.class).toBe("read")
    }
    const pkg = require("../../package.json") as { metal: { tools: Array<{ name: string; effect: string }> } }
    for (const name of ["boxd.ensure", "boxd.submit", "boxd.harvest", "boxd.resume", "boxd.reassign", "boxd.golden", "boxd.exec"]) {
      expect(pkg.metal.tools.find((tool) => tool.name === name)?.effect).toBe("ask")
    }
  })
})

describe("F-07 previews", () => {
  test("resolve real branches with numeric bounds and never call the provider", async () => {
    const k = await paidKit()
    const machine = await seed(k, "flow")
    const { preview } = runner(k)
    const before = k.calls()
    const running = await k.services.ledger.get("flow", { call: { callId: "read", source: "boxd_status" } })
    expect(running).toBeDefined()

    const submitRunning = await preview("plan_submit", { workId: "flow", text: "go" })
    expect(submitRunning.output.cost).toMatchObject({ billable: false, charge: "none", estimate: null, maximum: null, allowed: true })
    expect((submitRunning.output.cost as { operations: unknown[] }).operations).toEqual([])

    k.counter.fake.update((state) => {
      state.machines.find((entry) => entry.id === machine.id)!.status = "hibernated"
    })
    await k.write({ ...(await k.services.ledger.get("flow", { call: { callId: "r", source: "boxd_status" } }))!, slept: { at: now().toISOString(), by: "boxd_sleep" as const }, hours: hoursAtNow({ phase: "asleep" }) })
    const submitAsleep = await preview("plan_submit", { workId: "flow", text: "go" })
    const wakeCost = submitAsleep.output.cost as Record<string, unknown>
    expect(wakeCost.charge).toBe("confirmed")
    expect(wakeCost.billable).toBe(true)
    expect(wakeCost.operations).toEqual([expect.objectContaining({ kind: "machine.wake", workId: "flow", machine: "oc-flow", region: "fra", size: "2x8", hourlyEstimate: expect.any(Number), hourlyMaximum: expect.any(Number) })])
    expect((wakeCost.estimate as { perHour: number }).perHour).toBeGreaterThan(0)
    expect((wakeCost.maximum as { perHour: number; hours: null }).perHour).toBeGreaterThan(0)
    expect((wakeCost.maximum as { hours: null }).hours).toBeNull()
    expect(wakeCost.allowed).toBe(true)
    expect(wakeCost.rateProvenance).toMatchObject({ source: "https://boxd.sh/pricing", date: "unknown" })
    expect(String((wakeCost.rateProvenance as { gap?: string }).gap)).toContain("retrieval date")
    expect(k.calls()).toEqual(before)
  })

  test("uncharged relabel, prune, running submit/harvest and exec without wake need no ceiling", async () => {
    const k = await rawKit()
    await seed(k, "rest")
    const { preview } = runner(k)
    const relabel = await preview("plan_ensure", { workId: "rest", labels: { product: "alpha" } })
    expect(relabel.output.cost).toMatchObject({ billable: false, charge: "none", allowed: true, estimate: null, maximum: null })
    const prune = await preview("plan_golden", { prune: true })
    expect(prune.output.cost).toMatchObject({ billable: false, charge: "none", allowed: true, estimate: null, maximum: null })
    const harvest = await preview("plan_harvest", { workId: "rest" })
    expect(harvest.output.cost).toMatchObject({ billable: false, charge: "none", allowed: true })
    const exec = await preview("plan_exec", { workId: "rest", command: ["true"] })
    expect(exec.output.cost).toMatchObject({ billable: false, charge: "none", allowed: true })
  })

  test("golden builds, resume rebuild, reassign and exec wake show resolved numeric or unknown bounds", async () => {
    const k = await paidKit()
    await seed(k, "gone", { status: "destroyed", over: { machineId: null, hours: hoursAtNow({ phase: "gone" }) } })
    const { preview } = runner(k)
    const golden = ((await preview("plan_golden", { region: "fra", size: "2x8", rebuild: true })) as { output: { cost: Record<string, unknown> } }).output.cost
    expect(golden.charge).toBe("confirmed")
    expect(golden.operations).toEqual([expect.objectContaining({ kind: "golden.build", region: "fra", size: "2x8", hoursMax: 2, hourlyMaximum: expect.any(Number), optional: false })])
    expect((golden.maximum as { hours: number; amount: number; guaranteed: boolean }).hours).toBe(2)
    expect((golden.maximum as { amount: number }).amount).toBeGreaterThan(0)
    expect((golden.maximum as { guaranteed: boolean }).guaranteed).toBe(false)
    expect((golden.maximum as { unknown: readonly string[] }).unknown.join(" ")).toContain("disk")

    const resume = ((await preview("plan_resume", { workId: "gone" })) as { output: { cost: Record<string, unknown> } }).output.cost
    expect(resume.operations).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "machine.create", workId: "gone", size: "2x8", optional: false })]))
    expect((resume.maximum as { hours: null }).hours).toBeNull()

    await seed(k, "asleep-exec", { status: "hibernated" })
    const exec = ((await preview("plan_exec", { workId: "asleep-exec", command: ["true"], wake: true })) as { output: { cost: Record<string, unknown> } }).output.cost
    expect(exec.operations).toEqual([expect.objectContaining({ kind: "machine.wake", workId: "asleep-exec" })])

    const reassign = ((await preview("plan_reassign", { from: "gone", to: "fresh" })) as { output: { cost: Record<string, unknown> } }).output.cost
    expect(reassign.operations).toEqual([expect.objectContaining({ kind: "machine.rename", workId: "gone", hourlyEstimate: expect.any(Number) })])
  })

  test("unknown price, unknown ceiling, USD micros and provenance are explicit", async () => {
    expect(toUsdMicros(0.047)).toBe(47000)
    expect(toUsdMicros(0.000096)).toBe(96)
    expect(toUsdMicros(0.0000001)).toBeNull()
    expect(PUBLIC_RATE_PROVENANCE).toMatchObject({ source: "https://boxd.sh/pricing", date: "unknown" })
    expect(PUBLIC_RATE_PROVENANCE.gap).toContain("retrieval date")
    expect(PUBLIC_RATE_PROVENANCE.gap).toContain("unknown")
    expect(ceilingOf(parseOptions({}))).toMatchObject({ configured: false, enforceable: false })
    expect(ceilingOf(parseOptions({ spendCeiling: { machineHours: 2 } }))).toMatchObject({ configured: true, enforceable: true, caps: { machineHours: 2 } })

    const usd = await previewSpend(
      { options: parseOptions({ spendCeiling: { machineHours: 10 } }), cost: { spendInfo: () => ({ rates: { currency: "USD", vcpuHour: 0.047, ramGiBHour: 0.014, diskGiBHour: 0.000096, source: "usage" }, asOf: "2026-12-23T10:00:00.000Z" }) } } as never,
      "ensure",
      { workId: "api" },
    )
    expect(usd.currency).toBe("USD")
    expect(usd.usdMicros).toEqual({ vcpuHour: 47000, ramGiBHour: 14000, diskGiBHour: 96 })
    expect(usd.operations[0]).toMatchObject({ kind: "machine.create", size: "2x8", usdMicros: { hourlyEstimate: 15920, hourlyMaximum: 207920 } })
    expect(usd.rateProvenance).toMatchObject({ source: "boxd manage usage", date: "2026-12-23" })
    expect(usd.allowed).toBe(true)

    const unpriced = await previewSpend(
      { options: parseOptions({ spendCeiling: { machineHours: 10 } }), cost: { spendInfo: () => ({ rates: { currency: "USD", vcpuHour: 0.0000001, ramGiBHour: 0.014, diskGiBHour: 0.000096, source: "usage" } }) } } as never,
      "ensure",
      { workId: "api" },
    )
    expect(unpriced.priceKnown).toBe(false)
    expect(unpriced.rates).toBeNull()
    expect(unpriced.allowed).toBe(false)
    expect(unpriced.refusal?.code).toBe("SPEND_UNPRICED")

    const orphans = await previewSpend({ options: parseOptions({}) } as never, "ensure", { select: "orphans" })
    expect(orphans.billable).toBe(true)
    expect(orphans.charge).toBe("conditional")
    expect(orphans.allowed).toBe(true)
    expect(orphans.estimate).toBeNull()
    expect(orphans.maximum?.perHour).toBeNull()
    expect(orphans.unknown.join(" ")).toContain("size")
    expect(rateQuote(undefined)).toMatchObject({ priceKnown: true, rates: { currency: "EUR", source: "public" } })
  })
})

describe("F-07 ceilings and commits", () => {
  test("a missing ceiling does not refuse paid actions; the preview reports unknown hourly pricing and commit proceeds", async () => {
    const k = await rawKit()
    k.counter.fake.snapshot({ region: "fra", name: `oc-golden-${VERSION}-2x8`, vcpu: 2 })
    const { preview, commit } = runner(k)
    const plan = await preview("plan_ensure", { workId: "new-work", region: "fra" })
    const cost = plan.output.cost as Record<string, unknown>
    expect(cost.charge).toBe("confirmed")
    expect(cost.allowed).toBe(true)
    expect(plan.cost).toMatchObject({ kind: "unknown", unit: "EUR per hour" })
    expect((plan.cost as { estimate?: number }).estimate).toBeGreaterThan(0)
    expect(k.calls()).toEqual([])
    const created = await commit("boxd.ensure", "ensure", plan)
    expect((created.output as { receipt: { state: string } }).receipt.state).toBeDefined()
    expect(k.calls().some((call) => call.startsWith("machine new oc-new-work "))).toBe(true)

    const golden = await preview("plan_golden", { region: "fra", size: "2x8", rebuild: true })
    expect((golden.output.cost as { charge: string; allowed: boolean }).charge).toBe("confirmed")
    expect((golden.output.cost as { allowed: boolean }).allowed).toBe(true)
    expect(golden.cost).toMatchObject({ kind: "unknown", unit: "EUR per hour" })
  })

  test("an uncharged golden present and relabel still succeed without a ceiling and report uncharged usage", async () => {
    const k = await rawKit()
    k.counter.fake.snapshot({ region: "fra", name: `oc-golden-${VERSION}-2x8`, vcpu: 2 })
    await seed(k, "label-me")
    const { preview, commit } = runner(k)
    const goldenPlan = await preview("plan_golden", { region: "fra", size: "2x8" })
    expect((goldenPlan.output.cost as { charge: string }).charge).toBe("conditional")
    const golden = await commit("boxd.golden", "golden", goldenPlan)
    const goldenUsage = (golden.output as { usage: { state: string; settlement: string; billable: boolean; operations: unknown[] } }).usage
    expect(goldenUsage.state).toBe("uncharged")
    expect(goldenUsage).toMatchObject({ settlement: "uncharged", billable: false, operations: [], estimate: null, maximum: null, measured: null, uncertain: false })
    expect(k.calls().some((call) => call.startsWith("machine new"))).toBe(false)

    const relabelPlan = await preview("plan_ensure", { workId: "label-me", labels: { product: "beta" } })
    expect((relabelPlan.output.cost as { charge: string }).charge).toBe("none")
    const relabel = await commit("boxd.ensure", "ensure", relabelPlan)
    expect((relabel.output as { usage: unknown }).usage).toMatchObject({ state: "uncharged", billable: false })
    expect((await k.record("label-me"))?.labels).toEqual({ product: "beta" })
  })

  test("a paid commit succeeds under a ceiling and reports truthful uncertain usage with guidance", async () => {
    const k = await paidKit()
    k.counter.fake.snapshot({ region: "fra", name: `oc-golden-${VERSION}-2x8`, vcpu: 2 })
    const { preview, commit } = runner(k)
    const plan = await preview("plan_ensure", { workId: "paid", region: "fra" })
    expect(plan.output.cost).toMatchObject({ billable: true, charge: "confirmed", allowed: true })
    const result = await commit("boxd.ensure", "ensure", plan)
    const usage = (result.output as { usage: Record<string, unknown> }).usage
    expect(usage).toMatchObject({ state: "uncertain", settlement: "uncertain", uncertain: true, billable: true })
    expect(usage.operations).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "machine.create", workId: "paid", region: "fra", size: "2x8" })]))
    expect(usage.rateProvenance).toMatchObject({ source: "https://boxd.sh/pricing", date: "unknown" })
    expect(String((usage.rateProvenance as { gap?: string }).gap)).toContain("retrieval date")
    expect(usage.metered).toMatchObject({ amount: null, currency: null, status: "unknown" })
    expect(usage.charged).toMatchObject({ amount: null, currency: null, status: "unknown" })
    expect(String(usage.reason)).toContain("uncertain")
    expect(String(usage.next)).toContain("Do not retry")
    expect(usage.reconciliation).toMatchObject({ tool: "boxd_status", input: { include: ["cost"] } })
    expect(usage.reservation).toMatchObject({ state: "retained-uncertain", recorded: true })
    expect(existsSync(join(k.services.ledgerRoot, "v1", "spend-reservations"))).toBe(true)
    expect(result.output).toMatchObject({ usage })
    expect((await k.record("paid"))?.state).toBe("open")
    const create = k.calls().filter((call) => call.startsWith("machine new oc-paid "))
    expect(create).toHaveLength(1)
  })

  test("an over-limit machine-hours ceiling refuses in preview naming the option before any provider create or wake", async () => {
    const k = await paidKit({ spendCeiling: { machineHours: 1 } })
    await k.write(workRecord("busy", { region: "fra", laptopDirectory: k.project, hours: hoursAtNow({ phase: "idle", todayRunningSeconds: 7_200, todayExistedSeconds: 7_200 }) }))
    k.reset()
    const { preview } = runner(k)
    const failed = await preview("plan_ensure", { workId: "second" }).then(() => undefined, (error: unknown) => error as { message?: string })
    expect(failed?.message ?? "").toContain("BUDGET_EXCEEDED")
    expect(failed?.message ?? "").toContain("spendCeiling.machineHours")
    expect(k.calls()).toEqual([])
    await expect(k.runs.boxd_ensure({ workId: "direct" }, k.call())).rejects.toMatchObject({ code: "BUDGET_REACHED" })
    expect(k.calls().some((call) => call.startsWith("machine new"))).toBe(false)
  })

  test("a branch that becomes paid after preview refuses with a changed-plan refusal before waking", async () => {
    const k = await paidKit()
    const machine = await seed(k, "woke")
    const { preview, commit } = runner(k)
    const plan = await preview("plan_ensure", { workId: "woke" })
    expect(plan.output.cost).toMatchObject({ billable: false, charge: "none", allowed: true })
    k.counter.fake.update((state) => {
      state.machines.find((entry) => entry.id === machine.id)!.status = "hibernated"
    })
    await k.write({ ...(await k.services.ledger.get("woke", { call: { callId: "r", source: "boxd_status" } }))!, slept: { at: now().toISOString(), by: "boxd_sleep" as const }, hours: hoursAtNow({ phase: "asleep" }) })
    k.reset()
    const failed = await commit("boxd.ensure", "ensure", plan).then(() => undefined, (error: unknown) => error as { message?: string })
    expect(failed?.message ?? "").toContain("changed before commit")
    expect(k.calls().some((call) => call.startsWith("machine wake"))).toBe(false)
    expect(k.counter.fake.read().machines.find((entry) => entry.id === machine.id)?.status).toBe("hibernated")
  })

  test("a peaked budget is revalidated on direct commit and wakes nothing", async () => {
    const k = await paidKit()
    await seed(k, "sleepy", { status: "hibernated" })
    const { preview, commit } = runner(k)
    const plan = await preview("plan_resume", { workId: "sleepy" })
    expect(plan.output.cost).toMatchObject({ billable: true, allowed: true })
    k.budgetReached = true
    const failed = await commit("boxd.resume", "resume", plan).then(() => undefined, (error: unknown) => error as { message?: string })
    expect(failed?.message ?? "").toContain("BUDGET_EXCEEDED")
    expect(k.calls().some((call) => call.startsWith("machine wake"))).toBe(false)
  })

  test("golden builder, resize and reboot commit under the real call id and retain one uncertain reservation", async () => {
    const k = await paidKit()
    k.counter.fake.snapshot({ region: "fra", name: "team-base", vcpu: 1 })
    k.counter.fake.update((state) => { state.resizeSilencesAgent = true })
    const { preview, commit } = runner(k)
    const plan = await preview("plan_golden", { region: "fra", size: "2x8", from: "team-base", rebuild: true })
    expect(plan.output.cost).toMatchObject({ billable: true, charge: "confirmed", allowed: true })
    const callId = "call_golden_builder_resize_reboot"
    const result = await commit("boxd.golden", "golden", plan, { id: callId })
    const usage = (result.output as { usage: SpendUsageReport }).usage
    expect(usage).toMatchObject({ state: "uncertain", settlement: "uncertain", uncertain: true, billable: true })
    expect(usage.operations.map((operation) => operation.kind)).toEqual(expect.arrayContaining(["golden.build", "machine.resize", "machine.reboot"]))
    expect(usage.reservation).toEqual({ id: callId, state: "retained-uncertain", recorded: true })
    expect(usage.next).toContain("Do not retry")
    const record = JSON.parse(readFileSync(reservationFile(k, callId), "utf8")) as { callId: string; state: string; operations: Array<{ kind: string }> }
    expect(record).toMatchObject({ callId, state: "retained-uncertain" })
    expect(record.operations.map((operation) => operation.kind)).toEqual(expect.arrayContaining(["golden.build", "machine.resize", "machine.reboot"]))
  })

  test("golden builder plan-bound enforcement uses the real call id and refuses before any provider call", async () => {
    const k = await paidKit()
    const { preview, commit } = runner(k)
    const plan = await preview("plan_golden", { region: "fra", size: "2x8", rebuild: true })
    // A plan bound that showed no paid operation must refuse the builder before creating it.
    const cost = plan.output.cost as { charge: string; operations: unknown[] }
    cost.charge = "none"
    cost.operations = []
    const callId = "call_golden_plan_bound"
    const failed = await failureOf(commit("boxd.golden", "golden", plan, { id: callId }))
    expect(failed.message).toContain("changed before commit")
    expect(failed.message).not.toContain("usage is uncertain")
    expect(existsSync(reservationFile(k, callId))).toBe(false)
    expect(k.calls().some((line) => line.startsWith("machine new"))).toBe(false)

    // A direct run under the same real call id reads the same bound and refuses too.
    const bound = await preview("plan_golden", { prune: true })
    rememberPlanBound(callId, bound.output.cost as SpendCostPreview)
    const error = await failureOf(k.runs.boxd_golden({ region: "fra", size: "2x8", rebuild: true }, k.call({ id: callId })))
    expect(error).toMatchObject({ code: "SPEND_CHANGED" })
    expect(k.calls().some((line) => line.startsWith("machine new"))).toBe(false)
    forgetPlanBound(callId)
  })

  test("a post-dispatch wake then prompt failure records uncertain usage and a no-retry reservation", async () => {
    const k = await paidKit()
    const machine = await seed(k, "wake-fail", { status: "hibernated", over: { session: { rootId: "ses_missing" } } })
    const { preview, commit } = runner(k)
    const plan = await preview("plan_submit", { workId: "wake-fail", text: "go" })
    expect(plan.output.cost).toMatchObject({ billable: true, charge: "confirmed", allowed: true })
    const callId = "call_wake_then_prompt_failure"
    const failed = await failureOf(commit("boxd.submit", "submit", plan, { id: callId }))
    expect(failed.message).toContain("Do not retry")
    expect(failed.message).toContain("usage is uncertain")
    expect(failed.refusal?.next).toContain("Do not retry")
    expect(failed.usage).toMatchObject({
      state: "uncertain",
      settlement: "uncertain",
      reservation: { id: callId, state: "retained-uncertain", recorded: true },
      operations: [expect.objectContaining({ kind: "machine.wake", workId: "wake-fail" })],
    })
    expect(failed.cost).toEqual(failed.usage)
    expect(existsSync(reservationFile(k, callId))).toBe(true)
    expect(k.counter.fake.read().machines.find((entry) => entry.id === machine.id)?.status).toBe("running")
  })

  test("a post-dispatch create then setup failure records uncertain usage and a no-retry reservation", async () => {
    const k = await paidKit()
    k.counter.fake.snapshot({ region: "fra", name: `oc-golden-${VERSION}-2x8`, vcpu: 2 })
    k.counter.fake.fault("machine exec", { stderr: "error: injected setup failure" })
    const { preview, commit } = runner(k)
    const plan = await preview("plan_ensure", { workId: "setup-fail", region: "fra" })
    expect(plan.output.cost).toMatchObject({ billable: true, charge: "confirmed", allowed: true })
    const callId = "call_create_then_setup_failure"
    const failed = await failureOf(commit("boxd.ensure", "ensure", plan, { id: callId }))
    expect(failed.message).toContain("Do not retry")
    expect(failed.message).not.toMatch(/Try again/i)
    expect(failed.usage).toMatchObject({
      state: "uncertain",
      reservation: { id: callId, state: "retained-uncertain", recorded: true },
      operations: [expect.objectContaining({ kind: "machine.create", workId: "setup-fail" })],
    })
    expect(existsSync(reservationFile(k, callId))).toBe(true)
    expect(k.counter.fake.read().machines.some((entry) => entry.name === "oc-setup-fail")).toBe(true)
  })

  test("a post-dispatch golden builder then build failure records uncertain usage and a no-retry reservation", async () => {
    const made = await startKit({
      options: { spendCeiling: { machineHours: 100 } },
      optionsFor: (project) => {
        writeFileSync(join(project, "fail.sh"), "exit 3\n")
        return { goldenSetup: join(project, "fail.sh") }
      },
    })
    kits.push(made)
    const { preview, commit } = runner(made)
    const plan = await preview("plan_golden", { region: "fra", size: "2x8", rebuild: true })
    expect(plan.output.cost).toMatchObject({ billable: true, charge: "confirmed", allowed: true })
    const callId = "call_golden_builder_then_build_failure"
    const failed = await failureOf(commit("boxd.golden", "golden", plan, { id: callId }))
    expect(failed.message).toContain("Do not retry")
    expect(failed.message).toContain("usage is uncertain")
    expect(failed.refusal?.next).not.toContain("boxd_golden again")
    expect(failed.usage).toMatchObject({
      state: "uncertain",
      reservation: { id: callId, state: "retained-uncertain", recorded: true },
      operations: [expect.objectContaining({ kind: "golden.build", region: "fra", size: "2x8" })],
    })
    expect(existsSync(reservationFile(made, callId))).toBe(true)
    expect(made.counter.fake.read().machines.some((entry) => entry.name.startsWith("oc-gb-fra-2x8-"))).toBe(true)
  })
})
