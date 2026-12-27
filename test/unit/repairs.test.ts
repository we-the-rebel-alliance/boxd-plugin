// Unit tests for input validation, unknown-price spend bounds, concise preview summaries, registry consent and
// default-option spend behavior. All tests run offline on the fake boxd CLI and fake guest.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { previewCostBound, previewSpend } from "../../src/cost/spend.js"
import { parseItem } from "../../src/fleet/ensure.js"
import { sessionRuns } from "../../src/fleet/sessions.js"
import { ACTIONS, PLAN_ANSWER } from "../../src/handlers/actions.js"
import { createHandlers } from "../../src/handlers/index.js"
import { previewHandler } from "../../src/handlers/plan.js"
import { CHANGES, formatCommand, isSensitiveFile } from "../../src/handlers/preview.js"
import { ENSURE_INPUT } from "../../src/handlers/schemas.js"
import { assertRef, assertWorkLabels } from "../../src/names.js"
import { budgetLabelMatch, parseOptions } from "../../src/options.js"
import type { ChangeTarget, MachineId } from "../../src/ports.js"
import { egressArgs, labelSetArgs } from "../../src/provider/boxd/argv.js"
import { readReport } from "../../src/status.js"
import { checkServices } from "../support/check-services.js"
import { startWorld, type World } from "../support/fleet-world.js"
import { startKit, VERSION, workRecord, type Kit } from "../support/machines-kit.js"
import type { MethodCall } from "@we-the-rebel-alliance/plugin-contract/register"

setDefaultTimeout(60_000)

const kits: Kit[] = []
const worlds: World[] = []
afterEach(async () => {
  for (const kit of kits.splice(0)) await kit.dispose()
  for (const world of worlds.splice(0)) await world.dispose()
})

const target = { region: "fra", name: "oc-one", machineId: "vm_0001" as MachineId, checkedAt: 1 } as unknown as ChangeTarget

function makeRunner(k: Kit) {
  const session = sessionRuns(k.services)
  const handlers = createHandlers({
    runs: { ...k.runs, ...session.runs } as never,
    selectors: session.selectors,
    source: { ledger: k.services.ledger, identity: () => ({ id: "os-user:test", label: "test" }), now: () => k.services.clock.now() } as never,
    status: { hostVersion: VERSION, problems: () => [], fleet: async () => { throw new Error("unused") }, works: async () => { throw new Error("unused") } } as never,
    services: k.services,
  })
  let seq = 0
  const preview = async (name: string, input: Record<string, unknown>) =>
    (await handlers[name]!.run(input, { id: `plan-${++seq}`, sessionID: "ses_c", agent: "build", messageID: "msg_1", signal: new AbortController().signal, door: "rpc" } as never)) as {
      method: string
      output: Record<string, unknown>
      changes: readonly string[]
      cost?: unknown
      trust: string
    }
  const commit = async (name: string, plan: Record<string, unknown>) =>
    (await handlers[name]!.run(
      { planId: "p" },
      { id: `commit-${++seq}`, sessionID: "ses_c", agent: "build", messageID: "msg_1", signal: new AbortController().signal, account: "default", door: "rpc", plan } as unknown as MethodCall,
    )) as { output: Record<string, unknown> }
  return { handlers, preview, commit, selectors: session.selectors }
}

describe("leading-dash rejection for egress, ref and labels", () => {
  test("rejects egress entries beginning with a dash where parsed, in argv and in schema", async () => {
    const services = checkServices()
    await expect(parseItem({ workId: "one", egress: ["--clear"] }, services as never, "ready")).rejects.toThrow(/NAME_INVALID/)
    await expect(parseItem({ workId: "one", egress: ["-x"] }, services as never, "ready")).rejects.toThrow(/NAME_INVALID/)
    expect(() => egressArgs(target, ["--clear"])).toThrow(/NAME_INVALID/)
    expect(() => egressArgs(target, ["ok.example.com", "-flag"])).toThrow(/NAME_INVALID/)
    expect(egressArgs(target, ["ok.example.com", "*.example.org", "1.2.3.4/32"])).toEqual([
      "machine", "egress", "vm_0001", "ok.example.com,*.example.org,1.2.3.4/32", "--region", "fra",
    ])
    expect(egressArgs(target, [])).toEqual(["machine", "egress", "vm_0001", "none", "--region", "fra"])
    // Valid entries parse cleanly.
    const parsed = await parseItem({ workId: "one", egress: ["*.example.com", "api.example.com"] }, services as never, "ready")
    expect(parsed.egress).toEqual(["*.example.com", "api.example.com"])
    // JSON schema pattern rejects leading dash.
    const pattern = (ENSURE_INPUT as { properties?: { egress?: { items?: { pattern?: string } } } }).properties?.egress?.items?.pattern
    expect(pattern).toBeDefined()
    expect(new RegExp(pattern!).test("--clear")).toBe(false)
    expect(new RegExp(pattern!).test("*.example.com")).toBe(true)
  })

  test("rejects ref, base and label values beginning with a dash", async () => {
    const services = checkServices()
    expect(() => assertRef("-main")).toThrow(/NAME_INVALID/)
    expect(() => assertRef("--upload-pack")).toThrow(/NAME_INVALID/)
    expect(assertRef("release/1.0")).toBe("release/1.0")
    await expect(parseItem({ workId: "one", repo: "https://github.com/org/repo", ref: "-flag" }, services as never, "ready")).rejects.toThrow(/NAME_INVALID/)
    await expect(parseItem({ workId: "one", repo: "https://github.com/org/repo", base: "-flag" }, services as never, "ready")).rejects.toThrow(/NAME_INVALID/)
    expect(() => assertWorkLabels({ product: "-bad" })).toThrow(/NAME_INVALID/)
    expect(budgetLabelMatch("product=-bad")).toBeUndefined()
    expect(budgetLabelMatch("product=good")).toEqual({ key: "product", value: "good" })
    expect(() => labelSetArgs(target, "work.product", "-bad")).toThrow(/NAME_INVALID/)
    expect(labelSetArgs(target, "work.product", "")).toEqual(["machine", "label", "set", "vm_0001", "work.product", "", "--region", "fra"])
    // guest/guest.py repo_ref also rejects leading dash.
    const py = Bun.spawnSync([
      "python3",
      "-c",
      [
        "import importlib.util, sys",
        "spec = importlib.util.spec_from_file_location('guest', 'guest/guest.py')",
        "mod = importlib.util.module_from_spec(spec)",
        "spec.loader.exec_module(mod)",
        "assert mod.repo_ref('main') == 'main'",
        "for bad in ['-x', '--upload-pack', 'a/../b']:",
        "    try:",
        "        mod.repo_ref(bad)",
        "        sys.exit(2)",
        "    except mod.GuestError:",
        "        pass",
      ].join("\n"),
    ])
    expect(py.exitCode).toBe(0)
  })

  test("ensure preview names the allowlist and flags when it gets wider", async () => {
    const k = await startKit({ options: {} })
    kits.push(k)
    await k.write(workRecord("locked", { region: "fra", machineId: "vm_0009" as MachineId, egress: ["api.example.com"] }))
    const { preview } = makeRunner(k)
    const widened = await preview("plan_ensure", { workId: "locked", egress: ["api.example.com", "cdn.example.com"] })
    expect(widened.changes.join(" ")).toContain("egress WIDENED")
    expect(widened.changes.join(" ")).toContain("api.example.com,cdn.example.com")
    expect(widened.changes.join(" ")).toContain("was api.example.com")

    const narrowed = await preview("plan_ensure", { workId: "locked", egress: [] })
    expect(narrowed.changes.join(" ")).toContain("egress narrowed: none")

    const fresh = await preview("plan_ensure", { workId: "fresh", egress: ["one.example.com"] })
    expect(fresh.changes[0]).toContain("egress: one.example.com")
  })
})

describe("unknown-price cost bounds and default spend options", () => {
  test("hourly billing uses { kind: 'unknown', unit, estimate } instead of exact USD 0", async () => {
    const plan = await previewSpend({ options: parseOptions({}) } as never, "ensure", { workId: "one" })
    const bound = previewCostBound(plan)
    expect(bound).toMatchObject({ kind: "unknown", unit: "EUR per hour" })
    expect((bound as { estimate?: number }).estimate).toBeGreaterThan(0)
    expect((bound as { limit?: number }).limit).toBeGreaterThan(0)
    expect(bound).not.toHaveProperty("usd_micros")

    // Zero is used only when nothing is billed.
    const free = await previewSpend({ options: parseOptions({}) } as never, "golden", { prune: true })
    expect(previewCostBound(free)).toEqual({ usd_micros: 0, kind: "bound" })

    // Schema allows both forms.
    const costBranches = ((PLAN_ANSWER.properties as Record<string, { anyOf?: Array<{ properties?: Record<string, unknown> }> }>).cost?.anyOf) ?? []
    expect(costBranches.some((branch) => branch.properties?.kind !== undefined && branch.properties?.unit !== undefined)).toBe(true)
    expect(costBranches.some((branch) => branch.properties?.usd_micros !== undefined)).toBe(true)
  })

  test("a missing spendCeiling never refuses; a configured ceiling still refuses in preview naming the option", async () => {
    const k = await startKit({ options: {} })
    kits.push(k)
    k.counter.fake.snapshot({ region: "fra", name: `oc-golden-${VERSION}-2x8`, vcpu: 2 })
    const { preview, commit } = makeRunner(k)
    const ensurePlan = await preview("plan_ensure", { workId: "alpha", region: "fra" })
    expect(ensurePlan.cost).toMatchObject({ kind: "unknown", unit: "EUR per hour" })
    await commit("ensure", ensurePlan)
    expect(k.calls().some((line) => line.startsWith("machine new oc-alpha "))).toBe(true)

    const capped = await startKit({ options: { budget: { action: "refuse", machineHours: 1 } } })
    kits.push(capped)
    const day = new Date().toISOString().slice(0, 10)
    await capped.write(workRecord("ran", {
      region: "fra",
      hours: {
        existedSeconds: 7200, runningSeconds: 7200, asleepSeconds: 0,
        todayExistedSeconds: 7200, todayRunningSeconds: 7200, todayAsleepSeconds: 0,
        cost: 1, todayCost: 1, currency: "EUR", ratesSource: "public", day, phase: "idle", at: new Date().toISOString(),
      },
    }))
    const cappedRunner = makeRunner(capped)
    const err = await cappedRunner.preview("plan_ensure", { workId: "blocked" }).then(() => undefined, (error: unknown) => error as { message?: string })
    expect(err?.message ?? "").toContain("budget.machineHours")
    expect(capped.calls()).toEqual([])
  })
})

describe("concise fact-first preview summaries and pinned drop selectors", () => {
  test("drop puts DESTROY machine names first, resolves selectors in preview and destroys only those works", async () => {
    const k = await startKit({ options: {} })
    kits.push(k)
    const ledgerId = await k.services.ledger.id({ call: { callId: "seed", source: "boxd_status" } })
    const one = k.counter.fake.machine({ name: "oc-one", region: "fra", status: "running", labels: { owner: "boxd", role: "session", work: "one", ledger: ledgerId } })
    const two = k.counter.fake.machine({ name: "oc-two", region: "fra", status: "running", labels: { owner: "boxd", role: "session", work: "two", ledger: ledgerId } })
    const saved = { at: new Date().toISOString(), complete: true, guestVersion: VERSION, sessions: [], files: [], patch: null }
    await k.write(workRecord("one", { region: "fra", machineId: one.id as never, saved, run: { outcome: "completed", at: new Date().toISOString() }, lastSubmit: { at: "2026-01-01T00:00:00.000Z" } as never }))
    await k.write(workRecord("two", { region: "fra", machineId: two.id as never, saved, run: { outcome: "completed", at: new Date().toISOString() }, lastSubmit: { at: "2026-01-01T00:00:00.000Z" } as never }))
    const { preview } = makeRunner(k)
    const direct = await preview("plan_drop", { works: ["one", "two"] })
    expect(direct.changes[0]).toBe("DESTROY oc-one, oc-two")

    // Resolve selector when only oc-one and oc-two exist, then make oc-three match before commit.
    const dropAction = ACTIONS.find((entry) => entry.commit === "drop")!
    let matchedNow = ["one"]
    const destroyed: string[] = []
    const plan = (await previewHandler(
      dropAction,
      k.services,
      { boxd_drop: async (_input: Record<string, unknown>, call: { matched?: readonly string[] }) => { destroyed.push(...(call.matched ?? [])); return { state: "done", counts: {}, results: [] } } } as never,
      { boxd_drop: async () => matchedNow } as never,
    ).run({ select: "saved-finished" }, { id: "p1", sessionID: "ses_c", messageID: "msg_1", signal: new AbortController().signal, door: "rpc" } as never)) as {
      changes: readonly string[]
      output: { resolvedWorks: readonly string[] }
    }
    expect(plan.changes[0]).toBe("DESTROY oc-one")
    expect(plan.output.resolvedWorks).toEqual(["one"])

    matchedNow = ["one", "two"]
    const { handlers } = makeRunner(k)
    const dropSpyCalls: string[][] = []
    const { dropHandler } = await import("../../src/handlers/drop.js")
    const handler = dropHandler(
      { boxd_drop: async (_input: Record<string, unknown>, call: { matched?: readonly string[] }) => { dropSpyCalls.push([...(call.matched ?? [])]); return { state: "done", counts: {}, results: [] } } } as never,
      { boxd_drop: async () => matchedNow } as never,
    )
    expect(handlers.drop).toBeDefined()
    await handler.run(
      { planId: "p1" },
      { id: "c1", sessionID: "ses_c", messageID: "msg_1", signal: new AbortController().signal, account: "default", door: "rpc", plan } as unknown as MethodCall,
    )
    expect(dropSpyCalls).toEqual([["one"]])
    expect(destroyed).toEqual([])
  })

  test("ensure names new/existing, size, region, price, secret names (not values) and env names", async () => {
    const k = await startKit({
      options: {
        workSecrets: [{ name: "MY_API_KEY", mint: ["echo", "super-secret-value-never-shown"] }],
      },
    })
    kits.push(k)
    const { preview } = makeRunner(k)
    const plan = await preview("plan_ensure", { workId: "api", region: "fra", size: "4x16", env: ["GH_TOKEN"], egress: ["api.github.com"] })
    const summary = plan.changes.join(" ")
    expect(summary).toContain("NEW oc-api")
    expect(summary).toContain("4x16")
    expect(summary).toContain("fra")
    expect(summary).toContain("EUR")
    expect(summary).toContain("egress: api.github.com")
    expect(summary).toContain("secrets: MY_API_KEY")
    expect(summary).toContain("env: GH_TOKEN")
    expect(summary).not.toContain("super-secret-value-never-shown")
  })

  test("submit lists every file name with .env and secret-like files first", () => {
    expect(isSensitiveFile("/tmp/app/.env")).toBe(true)
    expect(isSensitiveFile("/tmp/app/id_rsa")).toBe(true)
    expect(isSensitiveFile("/tmp/app/readme.md")).toBe(false)
    const lines = CHANGES.submit!({
      workId: "one",
      text: "Do it",
      files: [
        { from: "/tmp/readme.md", to: "readme.md" },
        { from: "/tmp/server.pem", to: "server.pem" },
        { from: "/tmp/.env", to: ".env" },
        { from: "/tmp/app.ts", to: "src/app.ts" },
      ],
    })
    expect(lines[0]).toStartWith("COPY SENSITIVE: ")
    expect(lines[0]!.indexOf(".env")).toBeLessThan(lines[0]!.indexOf("readme.md"))
    expect(lines[0]!.indexOf("server.pem")).toBeLessThan(lines[0]!.indexOf("src/app.ts"))
    expect(lines.join(" ")).toContain("readme.md")
    expect(lines.join(" ")).toContain("src/app.ts")
  })

  test("long exec command shows beginning, exact length and end; golden prune warns of deletion first", () => {
    const cmd = ["sh", "-c", `${"echo hello; ".repeat(15)}rm -rf ~/work`]
    const formatted = formatCommand(cmd)
    const full = cmd.join(" ")
    expect(formatted).toContain("echo hello;")
    expect(formatted).toContain(`[${full.length} chars]`)
    expect(formatted).toContain("rm -rf ~/work")
    expect(CHANGES.exec!({ workId: "one", command: cmd })[0]).toContain("rm -rf ~/work")
    expect(CHANGES.golden!({ prune: true })[0]).toStartWith("DELETE unused golden images for good")

    // A 30-work batch keeps every changes line within the kit's 500-char limit and at most 10 entries.
    const batch = CHANGES.ensure!({ works: Array.from({ length: 30 }, (_, i) => ({ workId: `work-${String(i).padStart(2, "0")}` })) })
    expect(batch.length).toBeLessThanOrEqual(10)
    for (const line of batch) expect(line.length).toBeLessThanOrEqual(500)

    // What a question cannot hold is counted, and what matters most comes first: the number of machines, that a drop is
    // final, the registry machine, a wider allowlist and every sensitive file. The kit shows 2,400 characters.
    const shown = (lines: readonly string[]) => {
      expect(lines.length).toBeLessThanOrEqual(10)
      for (const line of lines) expect(line.length).toBeLessThanOrEqual(500)
      expect(JSON.stringify(lines).length).toBeLessThanOrEqual(2_400)
      return lines.join("\n")
    }
    const ids = Array.from({ length: 300 }, (_, i) => `work-with-a-long-name-${i}`)
    const drop = shown(CHANGES.drop!({ select: "saved-finished" }, { resolvedWorks: ids.map((workId) => ({ workId, machine: `oc-${workId}` })) }))
    expect(drop).toStartWith("DESTROY 300 machines. Irreversible")
    const named = ids.filter((workId) => new RegExp(`oc-${workId}(?!\\d)`).test(drop)).length
    expect(drop).toContain(`and ${300 - named} more machines, all named in the plan's output`)
    const records = new Map([[ids[299]!, { workId: ids[299]!, machine: `oc-${ids[299]}`, machineId: "vm_1", state: "open", egress: ["github.com"] } as never]])
    const ensure = shown(CHANGES.ensure!({ works: ids.map((workId, i) => ({ workId, egress: i === 299 ? ["github.com", "*"] : ["github.com"] })) }, { records, registryPlan: { machine: "oc-reg-abc", region: "fra" } }))
    expect(ensure).toStartWith("ENSURE 300 works")
    expect(ensure).toContain("Also creates registry machine oc-reg-abc")
    expect(ensure).toContain(`egress WIDENED by: * (oc-${ids[299]})`)
    expect(ensure).toMatch(/and \d+ more works, all named in the plan's output/)
    const secret = shown(CHANGES.ensure!({ works: ids.map((workId, i) => ({ workId, egress: [`host-${i}.example.com`] })) }, { options: { workSecrets: [{ name: "WORK_TOKEN", mint: ["mint"] }], size: "2x8", region: "fra" } as never }))
    expect(secret).toContain("secrets: WORK_TOKEN")
    const files = ids.map((name) => ({ from: `src/${name}.ts`, to: `src/${name}.ts` })).concat([{ from: ".env", to: ".env" }])
    const submit = shown(CHANGES.submit!({ workId: "one", text: "go", files }))
    expect(submit).toStartWith("COPY 301 files, 1 SENSITIVE, -> oc-one")
    expect(submit).toContain("SENSITIVE: .env")
    expect(submit).toMatch(/and \d+ more files, all named in the plan's output/)
  })
})

describe("registry creation requires consent", () => {
  const registries = (w: World) => w.counter.fake.read().machines.filter((machine) => machine.labels.role === "registry" && machine.status !== "destroyed")

  test("never creates a registry at read-only, ask-changes without automation on, or default all tick", async () => {
    for (const options of [
      { access: "read-only" as const, automation: "auto" as const, spendCeiling: { machineHours: 100 } },
      { access: "read-only" as const, automation: "on" as const, spendCeiling: { machineHours: 100 } },
      { access: "ask-changes" as const, automation: "auto" as const, spendCeiling: { machineHours: 100 } },
      { access: "ask-changes" as const, automation: "off" as const, spendCeiling: { machineHours: 100 } },
      { access: "all" as const, automation: "auto" as const, spendCeiling: { machineHours: 100 } },
    ]) {
      const w = await startWorld({ options })
      worlds.push(w)
      await w.work("first")
      await w.watcher.tick()
      expect(registries(w)).toHaveLength(0)
    }
  })

  test("creates a registry when automation is explicitly switched on (except read-only)", async () => {
    const w = await startWorld({ options: { access: "ask-changes", automation: "on", spendCeiling: { machineHours: 100 } } })
    worlds.push(w)
    await w.work("first")
    await w.watcher.tick()
    expect(registries(w)).toHaveLength(1)
  })

  test("ensure preview names the registry machine and commit creates it; automation off skips it", async () => {
    const w = await startWorld({ options: { access: "ask-changes", automation: "auto" } })
    worlds.push(w)
    w.counter.fake.snapshot({ region: "fra", name: `oc-golden-${VERSION}-2x8`, vcpu: 2 })
    const ensureAction = ACTIONS.find((entry) => entry.commit === "ensure")!
    const { ensureHandler } = await import("../../src/handlers/ensure.js")
    const preview = previewHandler(ensureAction, w.services)
    const plan = (await preview.run({ workId: "one", region: "fra" }, { id: "p1", sessionID: "ses_c", messageID: "msg_1", signal: new AbortController().signal, door: "rpc" } as never)) as {
      changes: readonly string[]
      output: { registryPlan?: { machine: string; region?: string } }
    }
    expect(plan.output.registryPlan?.machine).toMatch(/^oc-reg-/)
    expect(plan.changes.join(" ")).toContain(plan.output.registryPlan!.machine)

    const commit = ensureHandler(
      {
        boxd_ensure: async () => {
          await w.work("one")
          return { state: "ready", workId: "one", machine: "oc-one", region: "fra", machineId: "vm_0001", size: "2x8", image: "img", guestVersion: VERSION, warm: false, created: true }
        },
      } as never,
      w.services,
    )
    await commit.run({ planId: "p1" }, { id: "c1", sessionID: "ses_c", messageID: "msg_1", signal: new AbortController().signal, account: "default", door: "rpc", plan } as unknown as MethodCall)
    expect(registries(w)).toHaveLength(1)

    // With automation: "off", ensure neither names nor creates a registry.
    const off = await startWorld({ options: { access: "ask-changes", automation: "off" } })
    worlds.push(off)
    const offPlan = (await previewHandler(ensureAction, off.services).run({ workId: "two", region: "fra" }, { id: "p2", sessionID: "ses_c", messageID: "msg_1", signal: new AbortController().signal, door: "rpc" } as never)) as {
      changes: readonly string[]
      output: { registryPlan?: unknown }
    }
    expect(offPlan.output.registryPlan).toBeUndefined()
    expect(offPlan.changes.join(" ")).not.toContain("oc-reg-")
  })

  test("status report states that nothing is kept elsewhere when no registry exists", async () => {
    const model = await readReport({
      version: "0.0.0-beta.1",
      hostVersion: VERSION,
      access: "all",
      options: parseOptions({}),
      problems: () => [],
      changes: 9,
      rules: [],
      agents: async () => [],
      fleet: async () => ({
        state: "ok",
        cursor: 0,
        asOf: "2026-12-27T00:00:00.000Z",
        counts: {},
        region: "auto",
        allowedRegions: ["fra", "nyc"],
        regions: [],
        groups: [],
        more: 0,
        cursorExpired: false,
        machines: { counts: { work: 0, registry: 0, "other-ledger": 0, kept: 0, golden: 0, orphan: 0 }, orphans: [], more: 0, limit: 100, inUse: 0, free: 100, byState: { running: 0, starting: 0, standby: 0, hibernated: 0, stopped: 0, other: 0 }, works: 0, perRegion: [] },
        fleet: { works: 0, awake: 0, asleep: 0, busy: 0 },
        cost: { currency: "EUR", perHour: { estimate: 0, running: 0, asleep: 0, basis: "idle", ratesSource: "public" }, today: { machines: 0, complete: true }, hours: { ledger: { seconds: { existed: 0, running: 0, asleep: 0 }, estimate: { amount: 0, currency: "EUR", ratesSource: "public" } }, today: { seconds: { existed: 0, running: 0, asleep: 0 }, estimate: { amount: 0, currency: "EUR", ratesSource: "public" } }, since: { seconds: { existed: 0, running: 0, asleep: 0 }, estimate: { amount: 0, currency: "EUR", ratesSource: "public" } } } },
        cleanup: [],
        automation: "off",
        cli: { signedIn: true, version: null },
        health: { loopLagMaxMs: 0, children: { now: 0, cap: 12 } },
      }) as never,
    })
    expect(model.report).toContain("- Registry: none yet (nothing is kept elsewhere)")
  })
})
