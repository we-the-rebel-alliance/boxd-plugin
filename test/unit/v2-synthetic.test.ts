// Synthetic v2 transport proofs on the fake work service: the fake boxd CLI and fake guest server over a private temp
// ledger. These cover exact machine and work ownership, creation and stopping, effect-free previews, one authorised
// transition, refused reassignment, destructive drop, harvest, ambiguous targets and no surprise spending. No live
// machine, session, CLI, service, host, credential or external network is touched.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { BoxdError } from "../../src/errors.js"
import { sessionRuns } from "../../src/fleet/sessions.js"
import { ACTIONS } from "../../src/handlers/actions.js"
import { previewHandler } from "../../src/handlers/plan.js"
import type { CallContext } from "../../src/call.js"
import type { FakeMachine } from "../host/fake-cli.js"
import { startKit as baseStartKit, VERSION, workRecord, type Kit } from "../support/machines-kit.js"
const startKit = (input: Parameters<typeof baseStartKit>[0] = {}) =>
  baseStartKit({ ...input, options: { spendCeiling: { machineHours: 1000 }, ...(input.options ?? {}) } })

setDefaultTimeout(60_000)

const kits: Kit[] = []
afterEach(async () => {
  for (const kit of kits.splice(0)) await kit.dispose()
})

async function kit(): Promise<Kit> {
  const made = await startKit()
  kits.push(made)
  return made
}

const git = (dir: string, ...args: string[]) => Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args])
const errorOf = async (promise: Promise<unknown>): Promise<BoxdError> => {
  const caught = await promise.then(
    (value) => {
      throw new Error(`expected a refusal, got ${JSON.stringify(value)}`)
    },
    (error: unknown) => error,
  )
  expect(caught).toBeInstanceOf(BoxdError)
  return caught as BoxdError
}

function runsOf(k: Kit) {
  const session = sessionRuns(k.services)
  return { runs: { ...k.runs, ...session.runs }, selectors: session.selectors }
}

/** A clean, pushed git tree in the work's folder on the synthetic machine's disk. */
function publishTree(k: Kit, machine: FakeMachine, workId: string): string {
  const dir = join(k.counter.fake.disk(machine), "home/boxd/work", workId)
  mkdirSync(dir, { recursive: true })
  git(dir, "init", "--quiet")
  writeFileSync(join(dir, "README.md"), `# ${workId}\n`)
  git(dir, "add", ".")
  git(dir, "commit", "--quiet", "-m", "init")
  const origin = join(dirname(dir), `${workId}-origin.git`)
  Bun.spawnSync(["git", "init", "--bare", "--quiet", origin])
  git(dir, "remote", "add", "origin", origin)
  git(dir, "push", "--quiet", "-u", "origin", "HEAD")
  return dir
}

/** A work owned by this ledger, with its helper installed, an open record and a clean pushed tree. */
async function seeded(k: Kit, workId: string): Promise<FakeMachine> {
  const ledger = await k.services.ledger.id({ call: { callId: "seed", source: "boxd_ensure" } })
  const machine = k.counter.fake.machine({ name: `oc-${workId}`, region: "fra", labels: { owner: "boxd", role: "session", work: workId, ledger } })
  await k.install(machine.region, machine.name, machine.id)
  publishTree(k, machine, workId)
  await k.write(workRecord(workId, { region: "fra", machineId: machine.id as never, laptopDirectory: k.project, guestDirectory: `/home/boxd/work/${workId}` }))
  k.reset()
  return machine
}

const callOf = (k: Kit, over: Partial<CallContext> = {}): CallContext => k.call(over)

describe("synthetic work service: ownership and ambiguous targets", () => {
  test("selects only the recorded machine and refuses a re-pointed name without touching the other machine or guest", async () => {
    const k = await kit()
    const { runs } = runsOf(k)
    const machine = await seeded(k, "owned")
    expect(String((await k.record("owned"))?.machineId)).toBe(machine.id)
    // The name oc-owned now resolves to another machine: every tool acts by the recorded id and refuses.
    k.counter.fake.update((state) => {
      state.machines.find((item) => item.id === machine.id)!.id = "vm_someone_else"
    })
    const refused = await errorOf(runs.boxd_harvest({ workId: "owned" }, callOf(k)))
    expect(refused.code).toBe("NOT_OURS")
    expect(k.guest.imports).toEqual([])
    const drop = await errorOf(runs.boxd_drop({ workId: "owned" }, callOf(k)))
    expect(drop.code).toBe("NOT_OURS")
    expect(k.counter.fake.read().machines.find((item) => item.id === "vm_someone_else")?.status).toBe("running")
    expect(k.calls().some((line) => line.startsWith("machine remove"))).toBe(false)
  })

  test("refuses an ambiguous target in two regions before creating or changing anything", async () => {
    const k = await kit()
    const { runs } = runsOf(k)
    k.counter.fake.machine({ name: "oc-twin", region: "fra", labels: { owner: "boxd", role: "session", work: "twin" } })
    k.counter.fake.machine({ name: "oc-twin", region: "nyc", labels: { owner: "boxd", role: "session", work: "twin" } })
    k.reset()
    const refused = await errorOf(runs.boxd_ensure({ workId: "twin" }, callOf(k)))
    expect(refused.code).toBe("NOT_OURS")
    expect(refused.what).toContain("fra and nyc")
    expect(k.counter.fake.read().machines).toHaveLength(2)
    expect(k.calls().some((line) => line.startsWith("machine new") || line.startsWith("machine resize") || line.startsWith("machine reboot"))).toBe(false)
  })
})

describe("synthetic work service: preview, one transition and refused reassignment", () => {
  test("a submit preview is effect-free, one commit admits one prompt, and reassigning a started work is refused", async () => {
    const k = await kit()
    const { runs } = runsOf(k)
    const machine = await seeded(k, "flow")
    k.guest.next("ses_flow")
    const submit = ACTIONS.find((action) => action.commit === "submit")!
    const before = k.calls()
    const preview = (await previewHandler(submit, k.services as never, runs as never).run({ workId: "flow", text: "Review the API." }, {} as never)) as Record<string, unknown>
    expect(preview).toMatchObject({ method: "submit", trust: "untrusted", output: { input: { workId: "flow", text: "Review the API." } } })
    expect(preview).toHaveProperty("cost")
    expect(preview).not.toHaveProperty("planId")
    expect(k.calls()).toEqual(before)
    expect(k.guest.prompts).toEqual([])

    const admitted = await runs.boxd_submit({ workId: "flow", text: "Review the API." }, callOf(k))
    expect(admitted).toMatchObject({ state: "admitted", workId: "flow", sessionId: "ses_flow" })
    expect(k.guest.prompts).toEqual([{ sessionID: "ses_flow", text: "Review the API." }])
    expect(k.guest.prompts).toHaveLength(1)
    expect((await k.record("flow"))?.session?.rootId).toBe("ses_flow")

    k.reset()
    const refused = await errorOf(runs.boxd_reassign({ from: "flow", to: "moved" }, callOf(k)))
    expect(refused.code).toBe("NOT_REASSIGNABLE")
    expect(k.calls().some((line) => line.includes("rename") || line.startsWith("machine reboot"))).toBe(false)
    expect((await k.record("moved"))).toBeUndefined()
    expect(String((await k.record("flow"))?.machineId)).toBe(machine.id)
  })
})

describe("synthetic work service: create, stop, harvest, destructive drop and spending", () => {
  test("creates and wakes a work, wakes it only after budget approval, harvests, and drops only through its guard", async () => {
    const made = await startKit({ options: { budget: { action: "refuse", daily: 1 } } })
    kits.push(made)
    const k = made
    const { runs } = runsOf(k)
    k.counter.fake.snapshot({ region: "fra", name: `oc-golden-${VERSION}-2x8`, vcpu: 2 })
    const created = await runs.boxd_ensure({ workId: "life", region: "fra" }, callOf(k))
    expect(created).toMatchObject({ state: "ready", workId: "life", machine: "oc-life", created: true })
    const machine = k.counter.fake.read().machines.find((entry) => entry.name === "oc-life")!
    expect(String((await k.record("life"))?.machineId)).toBe(machine.id)
    publishTree(k, machine, "life")

    expect(await runs.boxd_sleep({ workId: "life" }, callOf(k))).toMatchObject({ state: "asleep", workId: "life" })
    expect(k.counter.fake.read().machines.find((entry) => entry.id === machine.id)?.status).toBe("hibernated")

    // No surprise spending: a reached refuse budget refuses the wake before the machine moves.
    k.budgetReached = true
    k.reset()
    const refusedWake = await errorOf(runs.boxd_harvest({ workId: "life" }, callOf(k)))
    expect(refusedWake.code).toBe("BUDGET_REACHED")
    expect(k.counter.fake.read().machines.find((entry) => entry.id === machine.id)?.status).toBe("hibernated")
    expect(k.calls().some((line) => line.startsWith("machine wake"))).toBe(false)
    const refusedCreate = await errorOf(runs.boxd_ensure({ workId: "over-budget", region: "fra" }, callOf(k)))
    expect(refusedCreate.code).toBe("BUDGET_REACHED")
    expect(k.counter.fake.read().machines.some((entry) => entry.name === "oc-over-budget")).toBe(false)
    k.budgetReached = false

    expect(await runs.boxd_resume({ workId: "life" }, callOf(k))).toMatchObject({ state: "ready", workId: "life" })
    expect(k.counter.fake.read().machines.find((entry) => entry.id === machine.id)?.status).toBe("running")

    k.guest.next("ses_life")
    expect(await runs.boxd_submit({ workId: "life", text: "Finish." }, callOf(k))).toMatchObject({ state: "admitted", sessionId: "ses_life" })
    k.guest.say("ses_life", "Done.", Date.now())
    k.guest.complete("ses_life")

    // A destructive drop is refused while the work is unsaved, and removes nothing.
    k.reset()
    const unsaved = await errorOf(runs.boxd_drop({ workId: "life" }, callOf(k)))
    expect(unsaved.code).toBe("NOT_SAVED")
    expect(k.counter.fake.read().machines.find((entry) => entry.id === machine.id)?.status).toBe("running")
    expect(k.calls().some((line) => line.startsWith("machine remove"))).toBe(false)

    const drop = ACTIONS.find((action) => action.commit === "drop")!
    const before = k.calls()
    const preview = (await previewHandler(drop, k.services as never, runs as never).run({ workId: "life" }, {} as never)) as Record<string, unknown>
    expect(preview.trust).toBe("untrusted")
    expect(preview.changes).toEqual(expect.arrayContaining([expect.stringContaining("DESTROY oc-life")]))
    expect(k.calls()).toEqual(before)
    expect((await runs.boxd_harvest({ workId: "life" }, callOf(k)))).toMatchObject({ state: "saved", workId: "life" })
    expect(await runs.boxd_drop({ workId: "life" }, callOf(k))).toMatchObject({ state: "dropped", workId: "life" })
    expect((await k.record("life"))?.state).toBe("closed")
    expect(k.counter.fake.read().machines.find((entry) => entry.id === machine.id)?.status).toBe("destroyed")
  })
})
