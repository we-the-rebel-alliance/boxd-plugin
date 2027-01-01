// The byte-checked packed Boxd entry on OpenCode 2.6.7's embedded host. Every one of the nine declared actions is
// driven through the genuine RPC door over the repository's simulated fake boxd CLI and fake guest, on two work
// profiles, with fresh permission actions and resources checked before each protected dispatch, independent complete
// answers/effects/persisted state, decline with no effect, approval once and replay with zero second provider attempts.
// The cursor test proves exact pages against a complete seeded walk, the original time filter, wrong-answer controls and
// terminal continuation after another host reopen. No real CLI, machine, session, provider or credential is touched.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { canonicalJson } from "../conformance/fixture-checks.js"

const REPO = realpathSync(join(import.meta.dir, "..", ".."))
const PACKED_SHA256 = "1f6f0044af76f689a440c38921c15a9aed18d77cb2de4f7de93f87e43d82337d"
const ledgerHome = process.env["HOME"]
const entry = process.env["BOXD_PACKED_ENTRY"]
if (ledgerHome === undefined || ledgerHome === "" || entry === undefined || entry === "") {
  throw new Error("the packed host worker needs HOME and BOXD_PACKED_ENTRY")
}
if (!existsSync(entry)) throw new Error(`the packed entry is missing at ${entry}`)
const entryDigest = createHash("sha256").update(readFileSync(entry)).digest("hex")
if (entryDigest !== PACKED_SHA256) throw new Error(`the packed entry is not the byte-checked ${PACKED_SHA256}; got ${entryDigest}`)
const packedPackage = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as {
  readonly name?: string
  readonly version?: string
  readonly exports?: Readonly<Record<string, string>>
  readonly files?: readonly string[]
}
if (packedPackage.exports?.["./server"] !== "./dist/index.js" || !packedPackage.files?.includes("dist")) {
  throw new Error("the package does not export ./dist/index.js as its server entry")
}
const ledgerRoot = join(ledgerHome, ".local", "share", "boxd-plugin")
mkdirSync(ledgerHome, { recursive: true })

// Load the isolated host harness inside this child process; its process startup HOME is the independent ledger scratch.
const { cleanup, createHostState, session, startHost } = await import("../host/harness.js")
const { manifest, PACKAGE, VERSION } = await import("../../src/manifest.js")
const { encodeBoundCursor } = await import("@we-the-rebel-alliance/plugin-contract/cursor")
const { Ledger } = await import("../../src/ledger/store.js")

type Host = Awaited<ReturnType<typeof startHost>>
type HostState = Awaited<ReturnType<typeof createHostState>>

interface PermissionAsk {
  readonly id: string
  readonly action?: string | undefined
  readonly resources?: readonly string[] | undefined
  readonly source?: { readonly id?: string | undefined; readonly type?: string | undefined; readonly messageID?: string | undefined } | undefined
}

interface DoorOutcome {
  readonly ok: boolean
  readonly output?: Record<string, unknown> | undefined
  readonly error?: string | undefined
  readonly data?: unknown
  readonly asks: PermissionAsk[]
}

const handledAskIds = new Set<string>()
const handledSourceIds = new Set<string>()

const expectedResources = (method: string): readonly string[] => {
  const operations = manifest.methods[method]?.operations ?? []
  return operations.length === 0 ? ["default:*"] : operations.map((operation) => `default:${operation}`)
}

/** One genuine OpenCode RPC call, checking every fresh permission ask before replying and preserving the outcome. */
async function rpcDoor(
  host: Host,
  sessionID: string,
  method: string,
  input: Record<string, unknown>,
  decision: "once" | "reject" | "always" = "reject"
): Promise<DoorOutcome> {
  const rpc = host.client.rpc as unknown as { call: (request: object) => Promise<{ output: Record<string, unknown> }> }
  let settled = false
  const run = rpc
    .call({ rpcID: "boxd", method, input: { sessionID, input }, location: host.location })
    .then(
      (answer) => ({ ok: true as const, output: answer.output }),
      (error: unknown) => ({
        ok: false as const,
        error: error instanceof Error ? error.message : String(error),
        data: (error as { data?: unknown } | undefined)?.data
      })
    )
    .finally(() => {
      settled = true
    })
  const asks: PermissionAsk[] = []
  const problems: string[] = []
  for (;;) {
    if (settled) break
    const pending = await host.client.permission.list({ sessionID })
    for (const item of pending) {
      if (handledAskIds.has(item.id)) continue
      handledAskIds.add(item.id)
      const ask = JSON.parse(JSON.stringify(item)) as PermissionAsk
      asks.push(ask)
      const action = `boxd.${method}`
      if (ask.action !== action) problems.push(`permission action ${String(ask.action)} != ${action}`)
      const resources = Array.isArray(ask.resources) ? [...ask.resources] : []
      const expected = expectedResources(method)
      if (canonicalJson([...resources].sort()) !== canonicalJson([...expected].sort())) {
        problems.push(`permission resources ${canonicalJson(resources)} != ${canonicalJson(expected)}`)
      }
      const sourceId = ask.source?.id
      if (typeof sourceId !== "string" || sourceId === "") problems.push("permission ask has no fresh source id")
      else if (!sourceId.startsWith("rpc:")) problems.push(`permission source id ${sourceId} is not an RPC call id`)
      else if (handledSourceIds.has(sourceId)) problems.push(`permission source id ${sourceId} was reused`)
      else handledSourceIds.add(sourceId)
      const replyDecision = problems.length > 0 ? "reject" : decision
      await host.client.permission.reply({ sessionID, requestID: item.id, decision: replyDecision, ...(replyDecision === "reject" ? { message: "Synthetic person declined." } : {}) })
    }
    await Promise.race([run, Bun.sleep(10)])
  }
  const outcome = await run
  if (problems.length > 0) throw new Error(`permission problem for ${method}: ${problems.join("; ")}`)
  return { ...outcome, asks }
}

async function planAction(host: Host, sessionID: string, method: string, input: Record<string, unknown>): Promise<string> {
  const planned = await rpcDoor(host, sessionID, `plan_${method}`, input, "reject")
  expect(planned.ok, `${method} plan: ${String(planned.error)}`).toBe(true)
  expect(planned.asks).toEqual([])
  const answer = planned.output
  expect(answer?.["trust"]).toBe("untrusted")
  expect(answer?.["method"]).toBe(method)
  expect((answer?.["output"] as { readonly input?: unknown } | undefined)?.input).toEqual(input)
  const planId = answer?.["planId"]
  if (typeof planId !== "string" || planId === "") throw new Error(`${method} plan answered no planId`)
  return planId
}

const statusOf = (host: Host, sessionID: string) => rpcDoor(host, sessionID, "status", {}, "reject")

function providerStateOf(host: Host): unknown {
  const fake = host.boxd.fake.read()
  return {
    machines: structuredClone(fake.machines),
    snapshots: structuredClone(fake.snapshots),
    laptopSessions: structuredClone(fake.laptopSessions ?? {}),
    prompts: structuredClone(host.guest.promptRequests),
    imports: structuredClone(host.guest.imports),
    switches: structuredClone(host.guest.switches),
    sessions: [...host.guest.sessions.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([id, value]) => [id, structuredClone(value)])
  }
}

function ledgerStateOf(root: string): Record<string, unknown> {
  const works = join(root, "v1", "works")
  if (!existsSync(works)) return {}
  const records: Record<string, unknown> = {}
  for (const name of readdirSync(works).sort()) {
    const file = join(works, name, "work.json")
    if (existsSync(file)) records[name] = JSON.parse(readFileSync(file, "utf8"))
  }
  return records
}

function readWork(workId: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(ledgerRoot, "v1", "works", workId, "work.json"), "utf8")) as Record<string, unknown>
}

function actionSpawnsSince(host: Host, since: number) {
  return host.boxd.fake.spawns().filter((spawn) => {
    if (spawn.startedAt < since || spawn.bin !== "boxd" || spawn.argv[0] === "--help") return false
    const call = spawn.call ?? ""
    return !call.startsWith("watcher-") && !call.startsWith("automation-")
  })
}

interface ProtectedResult {
  readonly receipt: Record<string, unknown>
  readonly approved: DoorOutcome
  readonly spawns: readonly ReturnType<Host["boxd"]["fake"]["spawns"]>[number][]
}

async function exerciseProtected(
  host: Host,
  sessionID: string,
  method: string,
  input: Record<string, unknown>,
  check: (result: ProtectedResult) => void
): Promise<ProtectedResult> {
  const providerBefore = providerStateOf(host)
  const ledgerBefore = ledgerStateOf(ledgerRoot)
  const declinedPlan = await planAction(host, sessionID, method, input)
  for (const round of [1, 2]) {
    const marker = Date.now()
    const refused = await rpcDoor(host, sessionID, method, { planId: declinedPlan }, "reject")
    expect(refused.ok, `${method} decline ${round}`).toBe(false)
    expect(String(refused.error), `${method} decline ${round}`).toContain("PERMISSION_DENIED")
    expect(refused.asks, `${method} decline ${round} asks`).toHaveLength(1)
    expect(actionSpawnsSince(host, marker), `${method} decline ${round} spawns`).toEqual([])
    expect(providerStateOf(host), `${method} decline ${round} provider`).toEqual(providerBefore)
    expect(ledgerStateOf(ledgerRoot), `${method} decline ${round} ledger`).toEqual(ledgerBefore)
  }
  const approvedPlan = await planAction(host, sessionID, method, input)
  expect(approvedPlan).not.toBe(declinedPlan)
  const approvedMarker = Date.now()
  const approved = await rpcDoor(host, sessionID, method, { planId: approvedPlan }, "once")
  expect(approved.ok, `${method} approve: ${String(approved.error)}`).toBe(true)
  expect(approved.asks, `${method} approve asks`).toHaveLength(1)
  const envelope = approved.output
  expect(envelope?.["trust"], `${method} trust`).toBe("untrusted")
  const output = envelope?.["output"] as { readonly input?: unknown; readonly receipt?: unknown } | undefined
  expect(output?.input, `${method} committed input`).toEqual(input)
  const receipt = output?.receipt as Record<string, unknown> | undefined
  if (receipt === undefined || receipt === null || typeof receipt !== "object") throw new Error(`${method} answered no receipt`)
  const spawns = actionSpawnsSince(host, approvedMarker)
  expect(spawns.length, `${method} approved provider spawns`).toBeGreaterThan(0)
  const result = { receipt, approved, spawns }
  check(result)
  const afterProvider = providerStateOf(host)
  const afterLedger = ledgerStateOf(ledgerRoot)
  const replayMarker = Date.now()
  const replay = await rpcDoor(host, sessionID, method, { planId: approvedPlan }, "once")
  expect(replay.ok, `${method} replay: ${String(replay.error)}`).toBe(true)
  expect(replay.asks, `${method} replay asks`).toHaveLength(1)
  expect(replay.output, `${method} replay answer`).toEqual(approved.output)
  expect(actionSpawnsSince(host, replayMarker), `${method} replay spawns`).toEqual([])
  expect(providerStateOf(host), `${method} replay provider`).toEqual(afterProvider)
  expect(ledgerStateOf(ledgerRoot), `${method} replay ledger`).toEqual(afterLedger)
  return result
}

const SEEDED_WALK = [
  { at: "2030-01-01T00:00:00.000Z", workId: "fixture-walk-before", from: null, to: "creating" },
  { at: "2030-01-01T00:10:00.000Z", workId: "fixture-walk-alpha", from: null, to: "creating" },
  { at: "2030-01-01T00:10:00.000Z", workId: "fixture-walk-beta", from: null, to: "creating" },
  { at: "2030-01-01T00:15:00.000Z", workId: "fixture-walk-alpha", from: "creating", to: "ready" },
  { at: "2030-01-01T00:05:00.000Z", workId: "fixture-walk-late", from: null, to: "busy" },
  { at: "2030-01-01T00:20:00.000Z", workId: "fixture-walk-gamma", from: null, to: "ready" }
] as const
const WALK_SINCE = "2030-01-01T00:10:00.000Z"
const EXPECTED_WALK = [
  { external_id: "fixture-walk-alpha:2", occurred_at: "2030-01-01T00:10:00.000Z", title: "Work fixture-walk-alpha: its machine is being created", labels: ["phase:creating"] },
  { external_id: "fixture-walk-beta:3", occurred_at: "2030-01-01T00:10:00.000Z", title: "Work fixture-walk-beta: its machine is being created", labels: ["phase:creating"] },
  { external_id: "fixture-walk-alpha:4", occurred_at: "2030-01-01T00:15:00.000Z", title: "Work fixture-walk-alpha: it is ready", labels: ["change:idle", "phase:ready"] },
  { external_id: "fixture-walk-gamma:6", occurred_at: "2030-01-01T00:20:00.000Z", title: "Work fixture-walk-gamma: it is ready", labels: ["change:idle", "phase:ready"] }
]

interface WorksPage {
  readonly events: ReadonlyArray<Record<string, unknown>>
  readonly cursor: string
  readonly more: boolean
  readonly gap?: unknown
  readonly owner?: { readonly id?: string; readonly label?: string }
  readonly source?: string
  readonly account?: string
  readonly trust?: string
  readonly plugin?: string
}

setDefaultTimeout(240_000)
afterAll(() => {
  cleanup()
})

describe("the byte-checked packed Boxd entry over the simulated host", () => {
  test("commits all nine actions through genuine RPC doors on both work profiles with checked permissions, independent effects and persisted state, then proves exact durable cursor pages", async () => {
    expect(packedPackage.name).toBe(PACKAGE)
    expect(packedPackage.version).toBe(VERSION)
    const state: HostState = await createHostState()
    let host: Host | undefined
    try {
      rmSync(ledgerRoot, { recursive: true, force: true })
      const seed = new Ledger(ledgerRoot, { now: () => new Date("2030-01-01T00:00:00.000Z") })
      for (const event of SEEDED_WALK) await seed.events.append(event)
      await seed.dispose()

      const options = { access: "ask-changes", spendCeiling: { machineHours: 100 }, automation: "off" }
      host = await startHost({ state, entry, options })
      let sessionID = await session(host, "build")

      const status = await statusOf(host, sessionID)
      expect(status.ok, String(status.error)).toBe(true)
      expect(status.asks).toEqual([])
      expect(status.output).toMatchObject({ name: "boxd", version: VERSION, accounts: [] })
      const probe = await rpcDoor(host, sessionID, "probe", { source: "works" }, "reject")
      expect(probe.ok, String(probe.error)).toBe(true)
      expect(probe.asks).toEqual([])
      expect(probe.output).toMatchObject({ source: "works", account: "default", trust: "untrusted" })
      expect((probe.output?.["owner"] as { readonly id?: string } | undefined)?.id).toMatch(/^os-user:/)
      const tools = (await host.probe().tool.list()).filter((tool) => tool.options?.namespace === "boxd")
      expect(tools.map((tool) => tool.id).sort()).toEqual(Object.keys(manifest.methods).map((method) => `boxd_${method}`).sort())
      const withAccount = await rpcDoor(host, sessionID, "plan_submit", { workId: "packed-alpha", text: "Account prompt.", account: "default" }, "reject")
      expect(withAccount.ok).toBe(false)
      expect(String(withAccount.error)).toMatch(/account/i)
      expect(withAccount.asks).toEqual([])

      // 1. ensure on the first profile, in fra.
      await exerciseProtected(host, sessionID, "ensure", { workId: "packed-alpha", region: "fra" }, ({ receipt, spawns }) => {
        expect(receipt).toMatchObject({ state: "ready", workId: "packed-alpha", machine: "oc-packed-alpha", region: "fra", created: true })
        const machine = host!.boxd.machines().find((item) => item.name === "oc-packed-alpha")
        const ledgerId = readFileSync(join(ledgerRoot, "ledger-id"), "utf8").trim()
        expect(machine).toMatchObject({ name: "oc-packed-alpha", region: "fra", status: "running", source: "snapshot/oc-golden-2.6.7-2x8" })
        expect(machine?.labels).toMatchObject({ owner: "boxd", role: "session", work: "packed-alpha", ledger: ledgerId })
        expect(readWork("packed-alpha")).toMatchObject({ state: "open", workId: "packed-alpha", machine: "oc-packed-alpha", region: "fra", machineId: machine?.id as string })
        expect(spawns.some((spawn) => spawn.argv.slice(0, 3).join(" ") === "machine new oc-packed-alpha")).toBe(true)
      })

      // 2. ensure on the second profile, in nyc, with the sibling profile untouched.
      await exerciseProtected(host, sessionID, "ensure", { workId: "packed-beta", region: "nyc" }, ({ receipt, spawns }) => {
        expect(receipt).toMatchObject({ state: "ready", workId: "packed-beta", machine: "oc-packed-beta", region: "nyc", created: true })
        const beta = host!.boxd.machines().find((item) => item.name === "oc-packed-beta")
        expect(beta).toMatchObject({ name: "oc-packed-beta", region: "nyc", status: "running" })
        expect(beta?.labels).toMatchObject({ owner: "boxd", role: "session", work: "packed-beta" })
        expect(host!.boxd.machines().find((item) => item.name === "oc-packed-alpha")).toMatchObject({ region: "fra", status: "running" })
        expect(readWork("packed-beta")).toMatchObject({ state: "open", workId: "packed-beta", machine: "oc-packed-beta", region: "nyc", machineId: beta?.id as string })
        expect(spawns.some((spawn) => spawn.argv.slice(0, 3).join(" ") === "machine new oc-packed-beta")).toBe(true)
      })

      // 3. golden rebuild before any guest session exists, leaving no active builder and a saved snapshot.
      await exerciseProtected(host, sessionID, "golden", { region: "fra", size: "2x8", rebuild: true }, ({ receipt, spawns }) => {
        expect(receipt).toMatchObject({ state: "built" })
        const images = receipt["images"] as ReadonlyArray<Record<string, unknown>>
        expect(images).toHaveLength(1)
        expect(images[0]).toMatchObject({ region: "fra", name: "oc-golden-2.6.7-2x8", opencode: "2.6.7", size: "2x8" })
        const snapshot = host!.boxd.fake.read().snapshots.find((item) => item.region === "fra" && item.name === "oc-golden-2.6.7-2x8")
        expect(snapshot).toMatchObject({ region: "fra", name: "oc-golden-2.6.7-2x8", storage: "local", status: "ready" })
        expect(typeof snapshot?.disk).toBe("string")
        expect(existsSync(snapshot!.disk!)).toBe(true)
        expect(host!.boxd.fake.read().machines.filter((machine) => machine.name.startsWith("oc-gb-") && machine.status !== "destroyed")).toEqual([])
        expect(spawns.some((spawn) => spawn.argv[0] === "snapshots" && spawn.argv[1] === "save" && spawn.argv.includes("oc-golden-2.6.7-2x8"))).toBe(true)
        expect(spawns.some((spawn) => spawn.argv[0] === "machine" && spawn.argv[1] === "remove")).toBe(true)
      })

      const alphaMachine = host.boxd.machines().find((item) => item.name === "oc-packed-alpha")
      if (alphaMachine === undefined) throw new Error("ensure did not create oc-packed-alpha")
      const alphaDirectory = join(host.boxd.fake.disk(alphaMachine), "home", "boxd", "work", "packed-alpha")
      mkdirSync(alphaDirectory, { recursive: true })
      spawnSync("git", ["-C", alphaDirectory, "init", "--quiet"])
      writeFileSync(join(alphaDirectory, "README.md"), "# packed-alpha\n")
      spawnSync("git", ["-C", alphaDirectory, "add", "."])
      spawnSync("git", ["-C", alphaDirectory, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "init"])
      spawnSync("git", ["-C", alphaDirectory, "update-ref", "refs/remotes/origin/main", "HEAD"])

      // 4. submit on the first profile.
      let alphaGuestSession = ""
      await exerciseProtected(host, sessionID, "submit", { workId: "packed-alpha", text: "Review the packed entry.", mode: "queue" }, ({ receipt, spawns }) => {
        expect(receipt).toMatchObject({ state: "admitted", workId: "packed-alpha", delivery: "started" })
        alphaGuestSession = String(receipt.sessionId)
        expect(alphaGuestSession).toMatch(/^ses_/)
        expect(host!.guest.promptRequests).toHaveLength(1)
        expect(host!.guest.promptRequests.at(-1)).toEqual({ sessionID: alphaGuestSession, text: "Review the packed entry.", delivery: "queue" })
        expect(readWork("packed-alpha")).toMatchObject({ state: "open", session: { rootId: alphaGuestSession }, lastSubmit: { delivery: "queue" } })
        expect(spawns.some((spawn) => spawn.action === "prompt" && spawn.argv[0] === "machine" && spawn.argv[1] === "exec")).toBe(true)
      })
      host.guest.complete(alphaGuestSession)

      // 5. harvest on the first profile.
      await exerciseProtected(host, sessionID, "harvest", { workId: "packed-alpha" }, ({ receipt, spawns }) => {
        expect(receipt).toMatchObject({ state: "saved", workId: "packed-alpha", outcome: "completed" })
        expect(Array.isArray(receipt["sessions"]) && (receipt["sessions"] as unknown[]).length > 0).toBe(true)
        const record = readWork("packed-alpha")
        expect(record["saved"]).toMatchObject({ complete: true })
        expect(typeof (record["saved"] as { readonly at?: unknown } | undefined)?.at).toBe("string")
        const exports = join(ledgerRoot, "v1", "works", "packed-alpha", "exports")
        expect(existsSync(exports)).toBe(true)
        expect(readdirSync(exports).length).toBeGreaterThan(0)
        expect(spawns.some((spawn) => spawn.action === "export" || (spawn.argv[0] === "machine" && spawn.argv[1] === "cp"))).toBe(true)
      })

      // 6. sleep on the first profile.
      await exerciseProtected(host, sessionID, "sleep", { workId: "packed-alpha" }, ({ receipt, spawns }) => {
        expect(receipt).toMatchObject({ state: "asleep", workId: "packed-alpha", machine: "oc-packed-alpha", region: "fra" })
        expect(host!.boxd.machines().find((item) => item.name === "oc-packed-alpha")?.status).toBe("hibernated")
        const record = readWork("packed-alpha")
        expect(record["slept"]).toMatchObject({ by: "boxd_sleep" })
        expect(record["saved"]).toMatchObject({ complete: true })
        expect(spawns.some((spawn) => spawn.argv[0] === "machine" && spawn.argv[1] === "hibernate")).toBe(true)
      })

      // Reopen the packed host on the same state and ledger so the watcher seeds the persisted asleep phase before
      // resume's spend preview, then continue all remaining actions on this activation.
      await host.close()
      host = undefined
      host = await startHost({ state, entry, options })
      sessionID = await session(host, "build")

      // 7. resume on the first profile.
      await exerciseProtected(host, sessionID, "resume", { workId: "packed-alpha" }, ({ receipt, spawns }) => {
        expect(receipt).toMatchObject({ state: "ready", workId: "packed-alpha", rebuilt: false })
        expect(host!.boxd.machines().find((item) => item.name === "oc-packed-alpha")?.status).toBe("running")
        const record = readWork("packed-alpha")
        expect(record["slept"]).toBeUndefined()
        expect(record).toMatchObject({ state: "open", session: { rootId: alphaGuestSession } })
        expect(spawns.some((spawn) => spawn.argv[0] === "machine" && spawn.argv[1] === "wake")).toBe(true)
      })

      // 8. exec on the first profile.
      await exerciseProtected(host, sessionID, "exec", { workId: "packed-alpha", command: ["printf", "fixture-exec-ok"], timeout: 30 }, ({ receipt, spawns }) => {
        expect(receipt).toMatchObject({ state: "ran", workId: "packed-alpha", exitCode: 0, stdout: "fixture-exec-ok", stderr: "", truncated: false })
        expect(spawns.some((spawn) => spawn.argv[0] === "machine" && spawn.argv[1] === "exec" && spawn.argv.includes("'printf' 'fixture-exec-ok'"))).toBe(true)
        expect(readWork("packed-alpha")).toMatchObject({ state: "open", workId: "packed-alpha" })
      })

      // 9. reassign the second profile's machine to a new work id.
      const betaMachine = host.boxd.machines().find((item) => item.name === "oc-packed-beta")
      if (betaMachine === undefined) throw new Error("ensure did not create oc-packed-beta")
      await exerciseProtected(host, sessionID, "reassign", { from: "packed-beta", to: "packed-gamma" }, ({ receipt, spawns }) => {
        expect(receipt).toMatchObject({ state: "ready", workId: "packed-gamma", machine: "oc-packed-gamma", region: "nyc", from: "packed-beta" })
        const gamma = host!.boxd.machines().find((item) => item.id === betaMachine.id)
        expect(gamma).toMatchObject({ id: betaMachine.id, name: "oc-packed-gamma", region: "nyc", status: "running" })
        expect(gamma?.labels).toMatchObject({ owner: "boxd", role: "session", work: "packed-gamma" })
        expect(host!.boxd.machines().some((item) => item.name === "oc-packed-beta")).toBe(false)
        expect(readWork("packed-beta")).toMatchObject({ state: "closed", closed: { how: "reassigned", to: "packed-gamma" } })
        const gammaRecord = readWork("packed-gamma")
        expect(gammaRecord).toMatchObject({ state: "open", workId: "packed-gamma", machine: "oc-packed-gamma", region: "nyc", machineId: betaMachine.id })
        expect(gammaRecord["pendingRename"]).toBeUndefined()
        expect(readWork("packed-alpha")).toMatchObject({ state: "open", workId: "packed-alpha" })
        expect(spawns.some((spawn) => spawn.argv[0] === "machine" && spawn.argv[1] === "rename")).toBe(true)
        expect(spawns.some((spawn) => spawn.argv[0] === "machine" && spawn.argv[1] === "label" && spawn.argv[2] === "set")).toBe(true)
      })

      // 10. drop the first profile after its saved harvest and pushed clean tree.
      await exerciseProtected(host, sessionID, "drop", { workId: "packed-alpha" }, ({ receipt, spawns }) => {
        expect(receipt).toMatchObject({ state: "dropped", workId: "packed-alpha", machine: "oc-packed-alpha" })
        expect(host!.boxd.machines().find((item) => item.name === "oc-packed-alpha")?.status).toBe("destroyed")
        expect(readWork("packed-alpha")).toMatchObject({ state: "closed", closed: { how: "dropped" } })
        expect(readWork("packed-gamma")).toMatchObject({ state: "open", workId: "packed-gamma" })
        expect(spawns.some((spawn) => spawn.argv[0] === "machine" && spawn.argv[1] === "remove" && spawn.argv.includes(alphaMachine.id))).toBe(true)
      })

      // The packed host is closed before the seeded future cursor walk is read, then reopened twice to prove durable
      // continuation and a terminal continuation after another reopen.
      await host.close()
      host = undefined
      host = await startHost({ state, entry, options })
      sessionID = await session(host, "build")

      const fullRead = await rpcDoor(host, sessionID, "events_list", { source: "works", since: WALK_SINCE, limit: 50 }, "reject")
      expect(fullRead.ok, String(fullRead.error)).toBe(true)
      expect(fullRead.asks).toEqual([])
      const full = fullRead.output as unknown as WorksPage
      expect(full).toMatchObject({ source: "works", account: "default", trust: "untrusted", plugin: PACKAGE })
      expect(full.owner?.id).toMatch(/^os-user:/)
      expect(full.events.map((event) => event["external_id"])).toEqual(EXPECTED_WALK.map((event) => event.external_id))
      for (const [index, event] of EXPECTED_WALK.entries()) expect(full.events[index]).toMatchObject(event)

      const firstRead = await rpcDoor(host, sessionID, "events_list", { source: "works", since: WALK_SINCE, limit: 2 }, "reject")
      expect(firstRead.ok, String(firstRead.error)).toBe(true)
      expect(firstRead.asks).toEqual([])
      const page1 = firstRead.output as unknown as WorksPage
      expect(page1.events).toHaveLength(2)
      expect(page1.more).toBe(true)
      expect(page1.gap).toBeUndefined()
      expect(page1.events.map((event) => event["external_id"])).toEqual(EXPECTED_WALK.slice(0, 2).map((event) => event.external_id))
      expect(page1.events).toEqual(full.events.slice(0, 2))

      // A contradictory since on a cursor still applies the original time filter carried by the cursor.
      const secondRead = await rpcDoor(host, sessionID, "events_list", { source: "works", cursor: page1.cursor, since: "2031-01-01T00:00:00Z", limit: 2 }, "reject")
      expect(secondRead.ok, String(secondRead.error)).toBe(true)
      expect(secondRead.asks).toEqual([])
      const page2 = secondRead.output as unknown as WorksPage
      expect(page2.events).toHaveLength(2)
      expect(page2.more).toBe(false)
      expect(page2.gap).toBeUndefined()
      expect(page2.cursor).not.toBe(page1.cursor)
      expect(page2.events).toEqual(full.events.slice(2))
      const walked = [...page1.events, ...page2.events].map((event) => event["external_id"])
      expect(walked).toEqual(EXPECTED_WALK.map((event) => event.external_id))
      expect(new Set(walked).size).toBe(EXPECTED_WALK.length)
      // Wrong-answer controls: pre-since higher sequences, repeated boundary events and swapped pages fail.
      expect(walked).not.toContain("fixture-walk-before:1")
      expect(walked).not.toContain("fixture-walk-late:5")
      expect(page1.events.map((event) => event["external_id"])).not.toEqual(EXPECTED_WALK.slice(2).map((event) => event.external_id))
      expect(page2.events.map((event) => event["external_id"])).not.toEqual(EXPECTED_WALK.slice(0, 2).map((event) => event.external_id))
      expect(canonicalJson([...page1.events, ...page2.events])).toBe(canonicalJson(full.events))

      const forged = encodeBoundCursor({ plugin: "boxd", source: "works", account: "other" }, { q: 1, t: WALK_SINCE })
      for (const badCursor of [forged, `${page1.cursor}x`]) {
        const refused = await rpcDoor(host, sessionID, "events_list", { source: "works", cursor: badCursor }, "reject")
        expect(refused.ok).toBe(false)
        expect(String(refused.error)).toContain("CURSOR_INVALID")
        expect(refused.asks).toEqual([])
      }
      const unknownSource = await rpcDoor(host, sessionID, "events_list", { source: "other" }, "reject")
      expect(unknownSource.ok).toBe(false)
      expect(String(unknownSource.error)).toContain("SOURCE_UNKNOWN")
      expect(unknownSource.asks).toEqual([])

      // Another reopen: the terminal cursor from the final page answers an empty terminal continuation and the same
      // cursor, with all provider and ledger state still persisted.
      await host.close()
      host = undefined
      host = await startHost({ state, entry, options })
      sessionID = await session(host, "build")
      const terminalRead = await rpcDoor(host, sessionID, "events_list", { source: "works", cursor: page2.cursor, limit: 2 }, "reject")
      expect(terminalRead.ok, String(terminalRead.error)).toBe(true)
      expect(terminalRead.asks).toEqual([])
      const terminal = terminalRead.output as unknown as WorksPage
      expect(terminal.events).toEqual([])
      expect(terminal.more).toBe(false)
      expect(terminal.gap).toBeUndefined()
      expect(terminal.events).not.toEqual(page2.events)
      expect(typeof terminal.cursor).toBe("string")
      expect(terminal.cursor.length).toBeGreaterThan(0)
      const terminalAgain = await rpcDoor(host, sessionID, "events_list", { source: "works", cursor: terminal.cursor, limit: 2 }, "reject")
      expect(terminalAgain.ok, String(terminalAgain.error)).toBe(true)
      const terminalRepeat = terminalAgain.output as unknown as WorksPage
      expect(terminalRepeat.events).toEqual([])
      expect(terminalRepeat.more).toBe(false)
      expect(terminalRepeat.gap).toBeUndefined()
      expect(terminalRepeat.cursor).toBe(terminal.cursor)

      const finalRecords = ledgerStateOf(ledgerRoot)
      expect(finalRecords["packed-alpha"]).toMatchObject({ state: "closed", closed: { how: "dropped" } })
      expect(finalRecords["packed-beta"]).toMatchObject({ state: "closed", closed: { how: "reassigned", to: "packed-gamma" } })
      expect(finalRecords["packed-gamma"]).toMatchObject({ state: "open", workId: "packed-gamma", machine: "oc-packed-gamma", region: "nyc", machineId: betaMachine.id })
      const finalFake = host.boxd.fake.read()
      expect(finalFake.machines.find((machine) => machine.name === "oc-packed-alpha")?.status).toBe("destroyed")
      expect(finalFake.machines.find((machine) => machine.name === "oc-packed-gamma")?.status).toBe("running")
      expect(finalFake.machines.some((machine) => machine.name === "oc-packed-beta")).toBe(false)
      expect(finalFake.snapshots.some((snapshot) => snapshot.region === "fra" && snapshot.name === "oc-golden-2.6.7-2x8")).toBe(true)
      expect(host.guest.promptRequests).toHaveLength(1)
      expect(host.guest.promptRequests[0]).toEqual({ sessionID: alphaGuestSession, text: "Review the packed entry.", delivery: "queue" })
    } finally {
      await host?.close()
      await state.close()
    }
  })
})
