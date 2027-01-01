// The byte-checked packed Boxd entry on OpenCode 2.6.7's embedded host. Every one of the nine declared actions is
// driven through the genuine RPC door over the repository's simulated fake boxd CLI and fake guest, on two work
// profiles, with fresh permission actions and resources checked before each protected dispatch, independent complete
// answers/effects/persisted state, decline with no effect, approval once and replay with zero second provider attempts.
// The cursor test proves exact pages against a complete seeded walk, the original time filter, wrong-answer controls and
// terminal continuation after another host reopen. No real CLI, machine, session, provider or credential is touched.
import { afterAll, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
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
const { decodeBoundCursor, encodeBoundCursor } = await import("@we-the-rebel-alliance/plugin-contract/cursor")
const { Ledger } = await import("../../src/ledger/store.js")

const FROZEN_NOW = new Date("2030-01-01T00:00:30.000Z")
const FIXED_TIME = FROZEN_NOW.toISOString()
const FIXED_LEDGER_ID = "236a236236"
const WORKS_BINDING = { plugin: manifest.plugin.name, source: "works", account: "default" } as const
const DECLINE_NEXT =
  "The person declined this change, or cannot be asked in this run. Do not ask again, do not try another tool for the same change, and do not look for another way. Tell the person it was not done."
const declineError = (method: string): string => `PERMISSION_DENIED: boxd.${method} was refused: Synthetic person declined. Next step: ${DECLINE_NEXT}`
const CURSOR_INVALID_NEXT = "Call events_list again without a cursor, with since, to start over."
const CURSOR_INVALID_ERROR = `CURSOR_INVALID: The cursor is not one this source issued for the works of this machine. Next step: ${CURSOR_INVALID_NEXT}`
const SOURCE_UNKNOWN_NEXT = 'Call it with source "works", or without a source.'
const SOURCE_UNKNOWN_ERROR = `SOURCE_UNKNOWN: boxd has no source named other. Next step: ${SOURCE_UNKNOWN_NEXT}`
const previousDay = new Date(FROZEN_NOW)
previousDay.setDate(previousDay.getDate() - 1)
const RECONCILE_DAY = `${previousDay.getFullYear()}-${String(previousDay.getMonth() + 1).padStart(2, "0")}-${String(previousDay.getDate()).padStart(2, "0")}`
const RATES = { vcpuHour: 0.039, ramGiBHour: 0.012, diskGiBHour: 0.00008, ratesSource: "public" } as const
const RATE_PROVENANCE = {
  source: "https://boxd.sh/pricing",
  date: "unknown",
  basis: "published rate table recorded in this plugin's source",
  gap: "the retrieval date of the recorded public rate table is unknown and the live pricing page was not re-fetched; verify it before relying on a long-lived estimate"
} as const
const ZERO_SECONDS = { existed: 0, running: 0, asleep: 0 } as const
const UNCHARGED_USAGE = {
  operations: [],
  rates: RATES,
  rateProvenance: RATE_PROVENANCE,
  usdMicros: null,
  maximum: null,
  state: "uncharged",
  settlement: "uncharged",
  uncertain: false,
  billable: false,
  estimate: null,
  measured: null,
  metered: { status: "not-needed", amount: null, currency: null, source: "boxd manage usage", reason: "No paid provider operation was dispatched; nothing is owed for this call." },
  charged: { status: "not-needed", amount: null, currency: null, source: "boxd manage billing activity", reason: "No paid provider operation was dispatched; nothing is owed for this call." },
  reason: null,
  next: null,
  reconciliation: null,
  reservation: null
} as const

function uncertainUsage(input: {
  readonly operations: readonly Record<string, unknown>[]
  readonly maximum: Readonly<Record<string, unknown>>
  readonly estimate: Readonly<Record<string, unknown>>
  readonly works: readonly Record<string, unknown>[]
  readonly reservation: string
}): Record<string, unknown> {
  const hasWorks = input.works.length > 0
  return {
    operations: input.operations,
    rates: RATES,
    rateProvenance: RATE_PROVENANCE,
    usdMicros: null,
    maximum: input.maximum,
    state: "uncertain",
    settlement: "uncertain",
    uncertain: true,
    billable: true,
    estimate: input.estimate,
    measured: {
      source: "plugin ledger counters",
      independent: false,
      seconds: ZERO_SECONDS,
      works: input.works,
      dispatched: 1,
      note: hasWorks
        ? "Measured locally from ledger phase changes and guest readings; not independently verified provider billing usage."
        : "No ledger work counters exist for this operation (for example a golden builder); the dispatched operation count is local, and no provider billing usage was read."
    },
    reservation: { id: input.reservation, state: "retained-uncertain", recorded: true },
    metered: {
      status: "unknown",
      amount: null,
      currency: null,
      source: "boxd manage usage",
      reason: "Provider metered usage is not read synchronously by this commit and boxd's usage read is owner/admin-only and lags completion."
    },
    charged: {
      status: "unknown",
      amount: null,
      currency: null,
      source: "boxd manage billing activity",
      reason: "Provider billing activity settles asynchronously and is not read synchronously by this commit."
    },
    reason: "A paid provider operation was dispatched, and no independently verified post-dispatch measured usage settled its cost; the reservation remains unsettled and uncertain.",
    next: "Do not retry the paid operation. Reconcile the next closed local day with boxd_status({ include: [\"cost\"], day: \"<YYYY-MM-DD>\" }) once boxd marks that day's usage complete.",
    reconciliation: {
      tool: "boxd_status",
      input: { include: ["cost"], day: RECONCILE_DAY },
      note: "The day's metered and charged figures are authoritative once boxd marks the day complete; the commit's own ledger figures are an estimate only."
    }
  }
}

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
const reservationIds: string[] = []
const executionCallIds = new Set<string>()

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
  const beforeProvider = providerStateOf(host)
  const beforeLedger = ledgerTreeOf()
  const beforeSpawns = host.boxd.fake.spawns().length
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
      // Assert no provider attempt, effect, independent provider state or ledger file changed before replying to the
      // fresh permission ask. A dispatch before this reply is a gate failure, whatever it later answers.
      const changedSpawns = spawnsSince(host, beforeSpawns)
      if (changedSpawns.length > 0) problems.push(`provider attempts before permission reply: ${canonicalJson(changedSpawns.map(spawnView))}`)
      if (canonicalJson(providerStateOf(host)) !== canonicalJson(beforeProvider)) problems.push("provider state changed before permission reply")
      if (canonicalJson(ledgerTreeOf()) !== canonicalJson(beforeLedger)) problems.push("ledger file tree changed before permission reply")
      const replyDecision = problems.length > 0 ? "reject" : decision
      await host.client.permission.reply({ sessionID, requestID: item.id, decision: replyDecision, ...(replyDecision === "reject" ? { message: "Synthetic person declined." } : {}) })
    }
    await Promise.race([run, Bun.sleep(10)])
  }
  const outcome = await run
  if (problems.length > 0) throw new Error(`permission problem for ${method}: ${problems.join("; ")}`)
  return { ...outcome, asks }
}

/** A refusal that must leave the complete provider, ledger tree and attempt trace untouched. */
async function expectRefusedWithoutEffect(
  host: Host,
  sessionID: string,
  method: string,
  input: Record<string, unknown>,
  expectedError: string,
  expectedData: unknown
): Promise<DoorOutcome> {
  const providerBefore = providerStateOf(host)
  const ledgerBefore = ledgerTreeOf()
  const spawnCount = host.boxd.fake.spawns().length
  const refused = await rpcDoor(host, sessionID, method, input, "reject")
  expect(refused.ok).toBe(false)
  expect(refused.error).toBe(expectedError)
  if (expectedData === undefined) expect(refused.data).toBeUndefined()
  else expect(refused.data).toEqual(expectedData)
  expect(refused.asks).toEqual([])
  expect(spawnViews(spawnsSince(host, spawnCount))).toEqual([])
  expect(providerStateOf(host)).toEqual(providerBefore)
  expect(ledgerTreeOf()).toEqual(ledgerBefore)
  return refused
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

function guestStateOf(host: Host): unknown {
  const guest = host.guest
  return {
    url: guest.url,
    port: guest.port,
    prompts: structuredClone(guest.prompts),
    promptRequests: structuredClone(guest.promptRequests),
    imports: structuredClone(guest.imports),
    switches: structuredClone(guest.switches),
    interrupts: [...guest.interrupts],
    pending: [...guest.pending.entries()].sort(([left], [right]) => left.localeCompare(right)),
    quirks: {
      activeFails: guest.quirks.activeFails,
      ignoresTypeFilter: guest.quirks.ignoresTypeFilter,
      listFails: guest.quirks.listFails,
      listFailsAtPage: guest.quirks.listFailsAtPage,
      listTimes: guest.quirks.listTimes,
      vanished: [...guest.quirks.vanished].sort()
    },
    sessions: [...guest.sessions.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([id, value]) => [id, structuredClone(value)])
  }
}

/** The complete independent provider state: every fake CLI state field and every fake guest field. */
function providerStateOf(host: Host): unknown {
  return { fake: structuredClone(host.boxd.fake.read()), guest: guestStateOf(host) }
}

function fileTreeOf(root: string): Record<string, unknown> {
  const tree: Record<string, unknown> = {}
  if (!existsSync(root)) return tree
  const visit = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name)
      const rel = prefix === "" ? name : `${prefix}/${name}`
      const info = lstatSync(full)
      if (info.isDirectory()) {
        tree[rel] = { kind: "dir" }
        visit(full, rel)
      } else if (info.isSymbolicLink()) {
        tree[rel] = { kind: "symlink", target: readlinkSync(full) }
      } else {
        const bytes = readFileSync(full)
        tree[rel] = {
          kind: "file",
          bytes: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          text: bytes.toString("utf8")
        }
      }
    }
  }
  visit(root, "")
  return tree
}

function ledgerTreeOf(): Record<string, unknown> {
  return fileTreeOf(ledgerRoot)
}

type Spawn = ReturnType<Host["boxd"]["fake"]["spawns"]>[number]

function spawnView(spawn: Spawn): unknown {
  return {
    call: spawn.call,
    bin: spawn.bin,
    argv: [...spawn.argv],
    ...(spawn.action === undefined ? {} : { action: spawn.action }),
    ...(spawn.stdin === undefined ? {} : { stdin: spawn.stdin }),
    code: spawn.code,
    ended: Number.isFinite(spawn.endedAt)
  }
}

function spawnsSince(host: Host, count: number): readonly Spawn[] {
  return host.boxd.fake.spawns().slice(count)
}

function spawnViews(spawns: readonly Spawn[]): readonly unknown[] {
  return spawns.map(spawnView)
}

/** Wait until the watcher's first tick and any background work have settled, so the next action starts quiescent. */
async function settleBackground(host: Host): Promise<void> {
  await Bun.sleep(1200)
  let stable = ""
  for (let attempt = 0; attempt < 50; attempt++) {
    const signature = canonicalJson({
      spawns: spawnViews(host.boxd.fake.spawns()),
      provider: providerStateOf(host),
      tree: ledgerTreeOf()
    })
    if (signature === stable) return
    stable = signature
    await Bun.sleep(80)
  }
  throw new Error("background activity did not settle")
}

function cursorStateOf(cursor: string): { readonly q: number; readonly t: string } {
  const decoded = decodeBoundCursor(WORKS_BINDING, cursor)
  if (!decoded.ok) throw new Error(`the works cursor is not bound to this source: ${decoded.reason}`)
  const q = decoded.state["q"]
  const t = decoded.state["t"]
  if (typeof q !== "number" || typeof t !== "string") throw new Error("the works cursor carries no exact q/t state")
  return { q, t }
}

interface ProtectedResult {
  readonly input: Record<string, unknown>
  readonly receipt: Record<string, unknown>
  readonly approved: DoorOutcome
  readonly spawns: readonly Spawn[]
}

async function exerciseProtected(
  host: Host,
  sessionID: string,
  method: string,
  input: Record<string, unknown>,
  check: (result: ProtectedResult) => void
): Promise<ProtectedResult> {
  const providerBefore = providerStateOf(host)
  const ledgerBefore = ledgerTreeOf()
  const declinedPlan = await planAction(host, sessionID, method, input)
  for (const round of [1, 2]) {
    const spawnCount = host.boxd.fake.spawns().length
    const refused = await rpcDoor(host, sessionID, method, { planId: declinedPlan }, "reject")
    expect(refused.ok, `${method} decline ${round}`).toBe(false)
    expect(refused.error, `${method} decline ${round} exact refusal`).toBe(declineError(method))
    expect(refused.data, `${method} decline ${round} refusal data`).toEqual({ code: "PERMISSION_DENIED", next: DECLINE_NEXT })
    expect(refused.asks, `${method} decline ${round} asks`).toHaveLength(1)
    expect(spawnViews(spawnsSince(host, spawnCount)), `${method} decline ${round} spawns`).toEqual([])
    expect(providerStateOf(host), `${method} decline ${round} provider`).toEqual(providerBefore)
    expect(ledgerTreeOf(), `${method} decline ${round} ledger tree`).toEqual(ledgerBefore)
  }
  const approvedPlan = await planAction(host, sessionID, method, input)
  expect(approvedPlan).not.toBe(declinedPlan)
  const spawnCount = host.boxd.fake.spawns().length
  const approved = await rpcDoor(host, sessionID, method, { planId: approvedPlan }, "once")
  expect(approved.ok, `${method} approve: ${String(approved.error)}`).toBe(true)
  expect(approved.asks, `${method} approve asks`).toHaveLength(1)
  const envelope = approved.output
  expect(envelope?.["trust"], `${method} trust`).toBe("untrusted")
  const callId = approved.asks[0]?.source?.id
  if (typeof callId !== "string" || callId === "") throw new Error(`${method} approved without a fresh RPC call id`)
  const output = envelope?.["output"] as { readonly input?: unknown; readonly receipt?: unknown; readonly usage?: Record<string, unknown> } | undefined
  expect(output?.input, `${method} committed input`).toEqual(input)
  expect(Object.keys(envelope ?? {}).sort(), `${method} complete reply keys`).toEqual(["output", "trust"])
  const spends = (manifest.actions.find((action) => action.commit === method)?.effects ?? []).includes("spend")
  expect(Object.keys(output ?? {}).sort(), `${method} complete output keys`).toEqual(spends ? ["input", "receipt", "usage"] : ["input", "receipt"])
  const reservation = output?.usage?.reservation as { readonly id?: unknown } | null | undefined
  if (reservation !== null && reservation !== undefined && typeof reservation.id === "string") reservationIds.push(reservation.id)
  const receipt = output?.receipt as Record<string, unknown> | undefined
  if (receipt === undefined || receipt === null || typeof receipt !== "object") throw new Error(`${method} answered no receipt`)
  const spawns = spawnsSince(host, spawnCount)
  expect(spawns.length, `${method} approved provider spawns`).toBeGreaterThan(0)
  const result = { input, receipt, approved, spawns }
  check(result)
  const afterProvider = providerStateOf(host)
  const afterLedger = ledgerTreeOf()
  const replayCount = host.boxd.fake.spawns().length
  const replay = await rpcDoor(host, sessionID, method, { planId: approvedPlan }, "once")
  expect(replay.ok, `${method} replay: ${String(replay.error)}`).toBe(true)
  expect(replay.asks, `${method} replay asks`).toHaveLength(1)
  expect(replay.output, `${method} replay answer`).toEqual(approved.output)
  expect(Object.keys(replay.output ?? {}).sort(), `${method} replay reply keys`).toEqual(Object.keys(approved.output ?? {}).sort())
  expect(spawnViews(spawnsSince(host, replayCount)), `${method} replay spawns`).toEqual([])
  expect(providerStateOf(host), `${method} replay provider`).toEqual(afterProvider)
  expect(ledgerTreeOf(), `${method} replay ledger tree`).toEqual(afterLedger)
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

interface ProviderSnapshot {
  fake: {
    readonly version: string
    readonly port: number
    readonly root: string
    readonly nextId: number
    readonly log: string[]
    readonly machines: Array<Record<string, unknown>>
    readonly snapshots: Array<Record<string, unknown>>
    readonly laptopSessions?: Record<string, Record<string, unknown>>
    readonly [key: string]: unknown
  }
  guest: {
    url: string
    port: number
    prompts: unknown[]
    promptRequests: unknown[]
    imports: unknown[]
    switches: unknown[]
    interrupts: string[]
    pending: Array<[string, string]>
    quirks: {
      activeFails: boolean
      ignoresTypeFilter: boolean
      listFails: boolean
      listFailsAtPage: number
      listTimes: boolean
      vanished: string[]
    }
    sessions: Array<[string, Record<string, unknown>]>
  }
}

setDefaultTimeout(240_000)
afterAll(() => {
  cleanup()
})

describe("the byte-checked packed Boxd entry over the simulated host", () => {
  test("commits all nine actions through genuine RPC doors on both work profiles with checked permissions, independent effects and persisted state, then proves exact durable cursor pages", async () => {
    expect(packedPackage.name).toBe(PACKAGE)
    expect(packedPackage.version).toBe(VERSION)
    setSystemTime(FROZEN_NOW)
    const state: HostState = await createHostState()
    let host: Host | undefined
    try {
      rmSync(ledgerRoot, { recursive: true, force: true })
      mkdirSync(ledgerRoot, { recursive: true })
      writeFileSync(join(ledgerRoot, "ledger-id"), `${FIXED_LEDGER_ID}\n`)

      const options = { access: "ask-changes", spendCeiling: { machineHours: 100 }, automation: "off" }
      host = await startHost({ state, entry, options })
      await settleBackground(host)
      let sessionID = await session(host, "build")

      const status = await statusOf(host, sessionID)
      expect(status.ok, String(status.error)).toBe(true)
      expect(status.asks).toEqual([])
      expect(status.output).toMatchObject({ name: "boxd", version: VERSION, accounts: [] })
      const probe = await rpcDoor(host, sessionID, "probe", { source: "works" }, "reject")
      expect(probe.ok, String(probe.error)).toBe(true)
      expect(probe.asks).toEqual([])
      expect(probe.output).toMatchObject({ source: "works", account: "default", trust: "untrusted" })
      const owner = probe.output?.["owner"] as { readonly id?: string; readonly label?: string } | undefined
      expect(owner?.id).toMatch(/^os-user:/)
      expect(typeof owner?.label).toBe("string")
      const tools = (await host.probe().tool.list()).filter((tool) => tool.options?.namespace === "boxd")
      expect(tools.map((tool) => tool.id).sort()).toEqual(Object.keys(manifest.methods).map((method) => `boxd_${method}`).sort())
      await expectRefusedWithoutEffect(
        host,
        sessionID,
        "plan_submit",
        { workId: "packed-alpha", text: "Account prompt.", account: "default" },
        'input: Unrecognized key: "account"',
        undefined
      )

      // Full independent provider, persisted work and file-tree observations for every action. The initial provider
      // snapshot is taken before the first action; every later expected state is built from it plus the exact known
      // transitions below, never by copying the live provider after the action.
      reservationIds.length = 0
      executionCallIds.clear()
      const initialProvider = providerStateOf(host) as ProviderSnapshot
      const guestSource = resolve(entry, "..", "..", "guest", "guest.py")
      const guestHelperSha256 = createHash("sha256").update(readFileSync(guestSource)).digest("hex")
      expect(guestHelperSha256).toMatch(/^[0-9a-f]{64}$/)
      const stdinSetup = (workId: string) =>
        JSON.stringify({ action: "setup", helper: guestHelperSha256, directory: `/home/boxd/work/${workId}`, env: [], secrets: [], opencode: "2.6.7" })
      const stdinUpgrade = JSON.stringify({ action: "upgrade", helper: guestHelperSha256, version: "2.6.7" })
      const stdinScrub = JSON.stringify({ action: "scrub", helper: guestHelperSha256 })
      const stdinPrompt = JSON.stringify({
        action: "prompt",
        helper: guestHelperSha256,
        directory: "/home/boxd/work/packed-alpha",
        sessionId: null,
        title: "packed-alpha",
        text: "Review the packed entry.",
        delivery: "queue"
      })
      const stdinExport = JSON.stringify({ action: "export", helper: guestHelperSha256, rootId: "ses_guest_root" })
      const stdinGit = (workId: string, rootId?: string) =>
        JSON.stringify({ action: "git", helper: guestHelperSha256, directory: `/home/boxd/work/${workId}`, ...(rootId === undefined ? {} : { rootId }) })
      const stdinPhase = JSON.stringify({ action: "phase", sessionId: "ses_guest_root" })
      const exportFileOnLaptop = join(ledgerRoot, "v1", "works", "packed-alpha", "exports", "ses_guest_root.json")
      const exportStagingDir = `${join(ledgerRoot, "v1", "works", "packed-alpha", "exports")}/`
      const exportText = JSON.stringify({
        info: { id: "ses_guest_root", title: "ses_guest_root", location: { directory: "/home/boxd/work/packed-alpha" }, time: { created: 1, updated: 1 } },
        messages: [
          { id: "msg_0", type: "user", text: "Review the packed entry.", time: { created: 1 } },
          { id: "msg_1", type: "idle", outcome: "succeeded" }
        ]
      })
      const exportBytes = Buffer.byteLength(exportText)
      const exportSha = createHash("sha256").update(exportText).digest("hex")
      const expectedEvents: Array<Record<string, unknown>> = []
      const expectedReservations = new Map<string, Record<string, unknown>>()
      const addEvent = (event: Record<string, unknown>): void => {
        expectedEvents.push({ seq: expectedEvents.length + 1, at: FIXED_TIME, ...event })
      }
      let repoHead = ""
      let repoBranch = ""
      let builderName = ""

      const attempt = (bin: "boxd" | "opencode", argv: readonly string[], extra: { readonly action?: string; readonly code?: number; readonly stdin?: string } = {}) => ({
        bin,
        argv: [...argv],
        ...(extra.action === undefined ? {} : { action: extra.action }),
        ...(extra.stdin === undefined ? {} : { stdin: extra.stdin }),
        code: extra.code ?? 0,
        ended: true
      })
      const normalizeArg = (arg: string): string => {
        if (arg.startsWith(exportStagingDir)) {
          const name = arg.slice(exportStagingDir.length)
          if (/^ses_guest_root\.json\.\d+-[0-9a-f]{12}\.tmp$/.test(name)) return "<staged-export>"
        }
        if (/\boc-gb-fra-2x8-[0-9a-f]{6}\b/.test(arg)) return arg.replace(/\boc-gb-fra-2x8-[0-9a-f]{6}\b/g, "<golden-builder>")
        return arg
      }
      const expectAttempts = (spawns: readonly Spawn[], _approved: DoorOutcome, expected: readonly Record<string, unknown>[]): void => {
        const callId = spawns[0]?.call
        if (typeof callId !== "string") throw new Error("an approved action spawned no call-tagged provider attempt")
        expect(callId).toMatch(/^rpc:[0-9a-f-]{36}$/)
        expect(executionCallIds.has(callId), "the approved execution call id was reused").toBe(false)
        executionCallIds.add(callId)
        for (const spawn of spawns) expect(spawn.call, "mixed execution call ids").toBe(callId)
        const actual = spawnViews(spawns).map((view) => {
          const item = view as { readonly call?: unknown; readonly argv?: unknown }
          return {
            ...item,
            call: item.call === callId ? "<call>" : item.call,
            argv: Array.isArray(item.argv) ? item.argv.map((arg) => normalizeArg(String(arg))) : item.argv
          }
        })
        expect(actual as unknown).toEqual(expected.map((item) => ({ call: "<call>", ...item })))
      }
      const expectedReservationFor = (usage: Record<string, unknown>): Record<string, unknown> | undefined => {
        const reservation = usage["reservation"] as { readonly id?: unknown; readonly state?: unknown; readonly recorded?: unknown } | null | undefined
        if (reservation === null || reservation === undefined) return undefined
        if (reservation.state !== "retained-uncertain" || typeof reservation.id !== "string" || reservation.recorded !== true) return undefined
        const operations = Array.isArray(usage["operations"]) ? (usage["operations"] as Array<Record<string, unknown>>) : []
        return {
          format: 1,
          callId: reservation.id,
          state: "retained-uncertain",
          at: FIXED_TIME,
          operations: operations.map((operation) => {
            const out: Record<string, unknown> = { kind: operation["kind"] }
            for (const key of ["workId", "machine", "region", "size", "hoursMax", "hourlyMaximum"]) {
              if (operation[key] !== undefined) out[key] = operation[key]
            }
            return out
          }),
          rates: usage["rates"],
          rateProvenance: usage["rateProvenance"],
          estimate: usage["estimate"],
          measured: usage["measured"],
          next: 'Reconcile the next closed local day with boxd_status({ include: ["cost"], day: "<YYYY-MM-DD>" }) once boxd marks that day\'s usage complete; do not retry the paid operation.'
        }
      }
      const expectReply = (result: ProtectedResult, receipt: Record<string, unknown>, usage?: unknown): void => {
        expect(result.receipt).toEqual(receipt)
        expect(result.approved.output).toEqual({
          output: { input: result.input, receipt, ...(usage === undefined ? {} : { usage }) },
          trust: "untrusted"
        })
        if (usage !== undefined && typeof usage === "object" && usage !== null) {
          const expectedReservation = expectedReservationFor(usage as Record<string, unknown>)
          if (expectedReservation !== undefined) expectedReservations.set(String(expectedReservation["callId"]), expectedReservation)
        }
      }
      const savedStateOf = (record: Record<string, unknown>): "fresh" | "stale" | "none" => {
        const saved = record["saved"] as { readonly complete?: unknown; readonly at?: unknown } | undefined
        if (saved === undefined || saved === null) return "none"
        if (saved.complete !== true) return "stale"
        const last = record["lastSubmit"] as { readonly at?: unknown } | undefined
        if (typeof last?.at === "string" && typeof saved.at === "string" && saved.at < last.at) return "stale"
        return "fresh"
      }
      const expectLedger = (expectedWorks: Readonly<Record<string, Record<string, unknown>>>, exports: readonly string[] = []): void => {
        const tree = ledgerTreeOf()
        const paths = ["ledger-id", "v1", "v1/events.jsonl", "v1/index.json", "v1/spend-reservations", "v1/works"]
        for (const id of reservationIds) paths.push(`v1/spend-reservations/${encodeURIComponent(id)}.json`)
        const expectedIndexWorks: Record<string, unknown> = {}
        for (const [id, record] of Object.entries(expectedWorks).sort(([left], [right]) => left.localeCompare(right))) {
          paths.push(`v1/works/${id}`, `v1/works/${id}/work.json`)
          const entry = tree[`v1/works/${id}/work.json`] as { readonly text: string } | undefined
          expect(entry, `${id} work.json`).toBeDefined()
          expect(JSON.parse(entry!.text)).toEqual(record)
          const hours = record["hours"] as { readonly phase?: unknown } | undefined
          expectedIndexWorks[id] = {
            state: record["state"],
            region: record["region"],
            phase: record["state"] === "closed" ? "closed" : (hours?.phase ?? null),
            saved: savedStateOf(record),
            mtimeMs: statSync(join(ledgerRoot, "v1", "works", id, "work.json")).mtimeMs
          }
          if (exports.includes(id)) {
            paths.push(`v1/works/${id}/exports`, `v1/works/${id}/exports/ses_guest_root.json`)
            expect(tree[`v1/works/${id}/exports/ses_guest_root.json`]).toEqual({ kind: "file", bytes: exportBytes, sha256: exportSha, text: exportText })
          }
        }
        expect(Object.keys(tree).sort()).toEqual([...new Set(paths)].sort())
        expect(JSON.parse((tree["v1/index.json"] as { readonly text: string }).text)).toEqual({ format: 1, works: expectedIndexWorks })
        const eventLines = (tree["v1/events.jsonl"] as { readonly text: string }).text
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => JSON.parse(line) as Record<string, unknown>)
        expect(eventLines).toEqual(expectedEvents)
        expect(reservationIds.slice().sort()).toEqual([...expectedReservations.keys()].sort())
        for (const id of reservationIds) {
          const parsed = JSON.parse((tree[`v1/spend-reservations/${encodeURIComponent(id)}.json`] as { readonly text: string }).text) as Record<string, unknown>
          const expectedReservation = expectedReservations.get(id)
          expect(expectedReservation, `expected reservation ${id}`).toBeDefined()
          expect(parsed).toEqual(expectedReservation!)
        }
      }
      const expectProvider = (
        active: Host,
        expected: {
          readonly machines: readonly Record<string, unknown>[]
          readonly snapshots: readonly Record<string, unknown>[]
          readonly nextId: number
          readonly guest: ProviderSnapshot["guest"]
          readonly laptopSessions?: Record<string, Record<string, unknown>>
        }
      ): void => {
        const expectedFake: Record<string, unknown> = {
          ...structuredClone(initialProvider.fake),
          machines: expected.machines,
          snapshots: expected.snapshots,
          nextId: expected.nextId,
          log: active.boxd.fake
            .spawns()
            .filter((spawn) => spawn.bin === "boxd" && spawn.argv[0] !== "--help")
            .map((spawn) => spawn.argv.join(" "))
        }
        if (expected.laptopSessions === undefined) delete expectedFake["laptopSessions"]
        else expectedFake["laptopSessions"] = expected.laptopSessions
        expect(providerStateOf(active)).toEqual({ fake: expectedFake, guest: expected.guest })
      }
      const labelsFor = (workId: string) => ({ ledger: FIXED_LEDGER_ID, owner: "boxd", role: "session", work: workId })
      const runningMachine = (id: string, name: string, region: "fra" | "nyc", extra: Record<string, unknown> = {}) => ({
        id,
        name,
        region,
        status: "running",
        vcpu: 2,
        labels: labelsFor(name.replace(/^oc-/, "")),
        sharing: "private",
        isolated: false,
        source: "snapshot/oc-golden-2.6.7-2x8",
        autoSuspend: 0,
        autoHibernate: 7200,
        ignoreOutbound: "off",
        ...extra
      })
      const alphaMachine = (extra: Record<string, unknown> = {}) => runningMachine("vm_0001", "oc-packed-alpha", "fra", extra)
      const betaMachine = (extra: Record<string, unknown> = {}) => runningMachine("vm_0002", "oc-packed-beta", "nyc", extra)
      const gammaMachine = (extra: Record<string, unknown> = {}) => runningMachine("vm_0002", "oc-packed-gamma", "nyc", extra)
      const builderMachine = () => ({
        id: "vm_0003",
        name: builderName,
        region: "fra",
        status: "destroyed",
        vcpu: 2,
        labels: { role: "golden-builder" },
        sharing: "private",
        isolated: false,
        source: "standalone",
        autoSuspend: 0,
        autoHibernate: 14400,
        ignoreOutbound: "off",
        deleteAfter: "2h"
      })
      const baseSnapshots = () => structuredClone(initialProvider.fake.snapshots)
      const goldenSnapshots = () => [
        ...baseSnapshots().filter((snapshot) => !(snapshot["region"] === "fra" && snapshot["name"] === "oc-golden-2.6.7-2x8")),
        {
          region: "fra",
          name: "oc-golden-2.6.7-2x8",
          storage: "local",
          status: "ready",
          vcpu: 2,
          labels: { role: "golden-builder" },
          disk: join(initialProvider.fake.root, "snapshot-fra-oc-golden-2.6.7-2x8")
        }
      ]
      const guestAt = (stage: "empty" | "busy" | "complete"): ProviderSnapshot["guest"] => {
        const guest = structuredClone(initialProvider.guest)
        if (stage === "empty") return guest
        guest.sessions = [
          [
            "ses_guest_root",
            {
              id: "ses_guest_root",
              busy: stage === "busy",
              directory: "/home/boxd/work/packed-alpha",
              messages:
                stage === "busy"
                  ? [{ type: "user", text: "Review the packed entry.", time: { created: 1 } }]
                  : [
                      { type: "user", text: "Review the packed entry.", time: { created: 1 } },
                      { type: "idle", outcome: "succeeded" }
                    ],
              inbox: [],
              updated: 1,
              interrupted: false,
              ...(stage === "complete" ? { outcome: "succeeded" } : {})
            }
          ]
        ]
        guest.prompts = [{ sessionID: "ses_guest_root", text: "Review the packed entry." }]
        guest.promptRequests = [{ sessionID: "ses_guest_root", text: "Review the packed entry.", delivery: "queue" }]
        return guest
      }
      const laptopSessions = () => ({ ses_guest_root: { title: "ses_guest_root", messages: 2 } })
      const localDay = `${FROZEN_NOW.getFullYear()}-${String(FROZEN_NOW.getMonth() + 1).padStart(2, "0")}-${String(FROZEN_NOW.getDate()).padStart(2, "0")}`
      const hours = (phase: string) => ({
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
        share: 1,
        day: localDay,
        phase,
        at: FIXED_TIME
      })
      const baseRecord = (workId: string, machine: string, machineId: string, region: string) => ({
        format: 1,
        workId,
        state: "open",
        region,
        machine,
        machineId,
        size: "2x8",
        image: { name: "oc-golden-2.6.7-2x8", opencode: "2.6.7" },
        laptopDirectory: state.work,
        guestDirectory: `/home/boxd/work/${workId}`,
        tracked: true,
        createdAt: FIXED_TIME,
        touchedAt: FIXED_TIME
      })
      const alphaReady = () => ({ ...baseRecord("packed-alpha", "oc-packed-alpha", "vm_0001", "fra"), hours: hours("ready"), readyAt: FIXED_TIME })
      const betaReady = () => ({ ...baseRecord("packed-beta", "oc-packed-beta", "vm_0002", "nyc"), hours: hours("ready"), readyAt: FIXED_TIME })
      const gammaReady = () => ({ ...baseRecord("packed-gamma", "oc-packed-gamma", "vm_0002", "nyc"), readyAt: FIXED_TIME })
      let submitterSession = ""
      const alphaSubmitted = () => ({
        ...baseRecord("packed-alpha", "oc-packed-alpha", "vm_0001", "fra"),
        hours: hours("busy"),
        readyAt: FIXED_TIME,
        session: { rootId: "ses_guest_root" },
        lastSubmit: { at: FIXED_TIME, delivery: "queue", by: submitterSession }
      })
      const savedState = () => ({
        at: FIXED_TIME,
        complete: true,
        guestVersion: "2.6.7",
        sessions: [{ id: "ses_guest_root", parentId: null, sha256: exportSha, bytes: exportBytes, lastMessageId: "msg_1", messages: 2, updated: 1 }]
      })
      const gitState = () => ({
        known: true,
        remote: null,
        branch: repoBranch,
        sha: repoHead,
        dirty: false,
        patchStored: false,
        untracked: [],
        ignored: [],
        untrackedStored: false
      })
      const alphaHarvested = () => ({
        ...alphaSubmitted(),
        saved: savedState(),
        gitState: gitState(),
        run: { outcome: "completed", at: FIXED_TIME }
      })
      const alphaSlept = () => ({ ...alphaHarvested(), hours: hours("asleep"), slept: { at: FIXED_TIME, by: "boxd_sleep" } })
      const alphaResumed = () => ({ ...alphaHarvested(), hours: hours("idle") })
      const betaClosed = () => ({ ...betaReady(), state: "closed", hours: hours("closed"), closed: { at: FIXED_TIME, how: "reassigned", to: "packed-gamma" } })
      const alphaClosed = () => ({ ...alphaHarvested(), state: "closed", hours: hours("closed"), closed: { at: FIXED_TIME, how: "dropped" } })

      // 1. ensure on the first profile, in fra.
      await exerciseProtected(host, sessionID, "ensure", { workId: "packed-alpha", region: "fra" }, (result) => {
        const { approved, spawns } = result
        const callId = String(spawns[0]?.call)
        const expectedReceipt = {
          state: "ready",
          workId: "packed-alpha",
          machine: "oc-packed-alpha",
          region: "fra",
          machineId: "vm_0001",
          size: "2x8",
          image: "oc-golden-2.6.7-2x8",
          guestVersion: "2.6.7",
          warm: false,
          readySeconds: 0,
          created: true,
          next: 'boxd_submit({ workId: "packed-alpha", text: "<the task>" })'
        }
        const expectedUsage = uncertainUsage({
          operations: [{ kind: "machine.create", workId: "packed-alpha", machine: "oc-packed-alpha", region: "fra", size: "2x8", optional: false, hoursMax: null, hourlyEstimate: 0.0136, hourlyMaximum: 0.1756, usdMicros: null }],
          maximum: { amount: null, guaranteed: false, hours: null, perHour: 0.3512, unknown: ["the operation's running time is not bounded", "written disk beyond the 20 GiB estimate"], usdMicros: null },
          estimate: { kind: "plan-estimate", amount: null, currency: "EUR", ratesSource: "public", basis: "the preview's numeric bound is retained as an estimate; no elapsed ledger charge is available yet" },
          works: [{ workId: "packed-alpha", seconds: ZERO_SECONDS, estimate: { amount: null, currency: "EUR", ratesSource: "public" } }],
          reservation: callId
        })
        expectReply(result, expectedReceipt, expectedUsage)
        expectAttempts(spawns, approved, [
          attempt("boxd", ["machine", "list", "--region", "all", "--json"]),
          attempt("boxd", ["snapshots", "list", "--region", "all", "--json"]),
          attempt("boxd", ["machine", "new", "oc-packed-alpha", "--region", "fra", "--from-snapshot", "oc-golden-2.6.7-2x8", "--label", `ledger=${FIXED_LEDGER_ID}`, "--label", "owner=boxd", "--label", "role=session", "--label", "work=packed-alpha", "--auto-suspend-timeout", "0", "--auto-hibernate-timeout", "7200", "--idle-ignore-outbound=off", "--json"]),
          attempt("boxd", ["machine", "exec", "oc-packed-alpha", "--region", "fra", "--timeout", "28", "--", "python3 /home/boxd/.boxd-plugin/guest.py"], { action: "setup", code: 2, stdin: stdinSetup("packed-alpha") }),
          attempt("boxd", ["machine", "cp", guestSource, "oc-packed-alpha:/home/boxd/.boxd-plugin-upload.py", "--region", "fra"]),
          attempt("boxd", ["machine", "exec", "oc-packed-alpha", "--region", "fra", "--timeout", "28", "--", "python3 /home/boxd/.boxd-plugin-upload.py --install"], { action: "setup", stdin: stdinSetup("packed-alpha") })
        ])
        expectProvider(host!, { machines: [alphaMachine()], snapshots: baseSnapshots(), nextId: 1, guest: guestAt("empty") })
        addEvent({ workId: "packed-alpha", from: null, to: "creating" })
        addEvent({ workId: "packed-alpha", from: "creating", to: "ready", warm: false, readySeconds: 0 })
        expectLedger({ "packed-alpha": alphaReady() })
      })

      // 2. ensure on the second profile, in nyc, with the sibling profile untouched.
      await exerciseProtected(host, sessionID, "ensure", { workId: "packed-beta", region: "nyc" }, (result) => {
        const { approved, spawns } = result
        const callId = String(spawns[0]?.call)
        const expectedReceipt = {
          state: "ready",
          workId: "packed-beta",
          machine: "oc-packed-beta",
          region: "nyc",
          machineId: "vm_0002",
          size: "2x8",
          image: "oc-golden-2.6.7-2x8",
          guestVersion: "2.6.7",
          warm: false,
          readySeconds: 0,
          created: true,
          next: 'boxd_submit({ workId: "packed-beta", text: "<the task>" })'
        }
        const expectedUsage = uncertainUsage({
          operations: [{ kind: "machine.create", workId: "packed-beta", machine: "oc-packed-beta", region: "nyc", size: "2x8", optional: false, hoursMax: null, hourlyEstimate: 0.0136, hourlyMaximum: 0.1756, usdMicros: null }],
          maximum: { amount: null, guaranteed: false, hours: null, perHour: 0.3512, unknown: ["the operation's running time is not bounded", "written disk beyond the 20 GiB estimate"], usdMicros: null },
          estimate: { kind: "plan-estimate", amount: null, currency: "EUR", ratesSource: "public", basis: "the preview's numeric bound is retained as an estimate; no elapsed ledger charge is available yet" },
          works: [{ workId: "packed-beta", seconds: ZERO_SECONDS, estimate: { amount: null, currency: "EUR", ratesSource: "public" } }],
          reservation: callId
        })
        expectReply(result, expectedReceipt, expectedUsage)
        expectAttempts(spawns, approved, [
          attempt("boxd", ["machine", "list", "--region", "all", "--json"]),
          attempt("boxd", ["machine", "new", "oc-packed-beta", "--region", "nyc", "--from-snapshot", "oc-golden-2.6.7-2x8", "--label", `ledger=${FIXED_LEDGER_ID}`, "--label", "owner=boxd", "--label", "role=session", "--label", "work=packed-beta", "--auto-suspend-timeout", "0", "--auto-hibernate-timeout", "7200", "--idle-ignore-outbound=off", "--json"]),
          attempt("boxd", ["machine", "exec", "oc-packed-beta", "--region", "nyc", "--timeout", "28", "--", "python3 /home/boxd/.boxd-plugin/guest.py"], { action: "setup", code: 2, stdin: stdinSetup("packed-beta") }),
          attempt("boxd", ["machine", "cp", guestSource, "oc-packed-beta:/home/boxd/.boxd-plugin-upload.py", "--region", "nyc"]),
          attempt("boxd", ["machine", "exec", "oc-packed-beta", "--region", "nyc", "--timeout", "28", "--", "python3 /home/boxd/.boxd-plugin-upload.py --install"], { action: "setup", stdin: stdinSetup("packed-beta") })
        ])
        expectProvider(host!, { machines: [alphaMachine(), betaMachine()], snapshots: baseSnapshots(), nextId: 2, guest: guestAt("empty") })
        addEvent({ workId: "packed-beta", from: null, to: "creating" })
        addEvent({ workId: "packed-beta", from: "creating", to: "ready", warm: false, readySeconds: 0 })
        expectLedger({ "packed-alpha": alphaReady(), "packed-beta": betaReady() })
      })

      // 3. golden rebuild before any guest session exists, leaving no active builder and a saved snapshot.
      await exerciseProtected(host, sessionID, "golden", { region: "fra", size: "2x8", rebuild: true }, (result) => {
        const { approved, spawns } = result
        const callId = String(spawns[0]?.call)
        builderName = String(host!.boxd.fake.read().machines.find((machine) => machine.id === "vm_0003")?.name)
        expect(builderName).toMatch(/^oc-gb-fra-2x8-[0-9a-f]{6}$/)
        const expectedReceipt = {
          state: "built",
          images: [{ region: "fra", name: "oc-golden-2.6.7-2x8", opencode: "2.6.7", size: "2x8", seconds: 0 }],
          warning: "NO_MODEL_CREDENTIAL",
          next: "Give works a model key: a sealed, host-bound boxd env secret, a separately named secret per provider, or opencode auth login on one work's own machine."
        }
        const expectedUsage = uncertainUsage({
          operations: [{ kind: "golden.build", machine: builderName, region: "fra", size: "2x8", optional: false, hoursMax: 2, hourlyEstimate: 0.0136, hourlyMaximum: 0.1756, usdMicros: null }],
          maximum: { amount: 0.3512, guaranteed: false, hours: 2, perHour: 0.1756, unknown: ["written disk beyond the 20 GiB estimate"], usdMicros: null },
          estimate: { kind: "plan-estimate", amount: 0.3512, currency: "EUR", ratesSource: "public", basis: "the preview's numeric bound is retained as an estimate; no elapsed ledger charge is available yet" },
          works: [],
          reservation: callId
        })
        expectReply(result, expectedReceipt, expectedUsage)
        expectAttempts(spawns, approved, [
          attempt("boxd", ["machine", "new", "<golden-builder>", "--region", "fra", "--vcpu", "2", "--label", "role=golden-builder", "--delete-after", "2h", "--json"]),
          attempt("boxd", ["machine", "exec", "<golden-builder>", "--region", "fra", "--timeout", "178", "--", "python3 /home/boxd/.boxd-plugin/guest.py"], { action: "upgrade", code: 2, stdin: stdinUpgrade }),
          attempt("boxd", ["machine", "cp", guestSource, "<golden-builder>:/home/boxd/.boxd-plugin-upload.py", "--region", "fra"]),
          attempt("boxd", ["machine", "exec", "<golden-builder>", "--region", "fra", "--timeout", "178", "--", "python3 /home/boxd/.boxd-plugin-upload.py --install"], { action: "upgrade", stdin: stdinUpgrade }),
          attempt("boxd", ["machine", "exec", "<golden-builder>", "--region", "fra", "--timeout", "28", "--", "python3 /home/boxd/.boxd-plugin/guest.py"], { action: "scrub", stdin: stdinScrub }),
          attempt("boxd", ["snapshots", "save", "vm_0003", "oc-golden-2.6.7-2x8", "--region", "fra", "--json"]),
          attempt("boxd", ["machine", "get", "<golden-builder>", "--region", "fra", "--json"]),
          attempt("boxd", ["machine", "remove", "vm_0003", "-y", "--region", "fra", "--json"]),
          attempt("boxd", ["env", "list", "--json"])
        ])
        expectProvider(host!, { machines: [alphaMachine(), betaMachine(), builderMachine()], snapshots: goldenSnapshots(), nextId: 3, guest: guestAt("empty") })
        expectLedger({ "packed-alpha": alphaReady(), "packed-beta": betaReady() })
      })

      const alphaMachineState = host.boxd.machines().find((item) => item.name === "oc-packed-alpha")
      if (alphaMachineState === undefined) throw new Error("ensure did not create oc-packed-alpha")
      const alphaDirectory = join(host.boxd.fake.disk(alphaMachineState), "home", "boxd", "work", "packed-alpha")
      mkdirSync(alphaDirectory, { recursive: true })
      spawnSync("git", ["-C", alphaDirectory, "init", "--quiet"])
      writeFileSync(join(alphaDirectory, "README.md"), "# packed-alpha\n")
      spawnSync("git", ["-C", alphaDirectory, "add", "."])
      spawnSync("git", ["-C", alphaDirectory, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "init"])
      spawnSync("git", ["-C", alphaDirectory, "update-ref", "refs/remotes/origin/main", "HEAD"])
      repoHead = String(spawnSync("git", ["-C", alphaDirectory, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout).trim()
      repoBranch = String(spawnSync("git", ["-C", alphaDirectory, "branch", "--show-current"], { encoding: "utf8" }).stdout).trim()
      expect(repoHead).toMatch(/^[0-9a-f]{40}$/)
      expect(repoBranch).toBe("master")

      // 4. submit on the first profile.
      let alphaGuestSession = ""
      submitterSession = sessionID
      await exerciseProtected(host, sessionID, "submit", { workId: "packed-alpha", text: "Review the packed entry.", mode: "queue" }, (result) => {
        const { approved, spawns } = result
        const expectedReceipt = {
          state: "admitted",
          workId: "packed-alpha",
          sessionId: "ses_guest_root",
          delivery: "started",
          inboxId: "msg_0",
          waitingBefore: 0,
          next: 'A notice says when the work goes idle; boxd_job({ workId: "packed-alpha" }) reads it now. Then boxd_harvest({ workId: "packed-alpha" }).'
        }
        expectReply(result, expectedReceipt, UNCHARGED_USAGE)
        expectAttempts(spawns, approved, [
          attempt("boxd", ["machine", "list", "--region", "all", "--json"]),
          attempt("boxd", ["machine", "get", "oc-packed-alpha", "--region", "fra", "--json"]),
          attempt("boxd", ["machine", "exec", "oc-packed-alpha", "--region", "fra", "--timeout", "28", "--", "python3 /home/boxd/.boxd-plugin/guest.py"], { action: "prompt", stdin: stdinPrompt })
        ])
        alphaGuestSession = String(result.receipt["sessionId"])
        expect(alphaGuestSession).toBe("ses_guest_root")
        expectProvider(host!, { machines: [alphaMachine(), betaMachine(), builderMachine()], snapshots: goldenSnapshots(), nextId: 3, guest: guestAt("busy") })
        addEvent({ workId: "packed-alpha", from: null, to: "busy" })
        expectLedger({ "packed-alpha": alphaSubmitted(), "packed-beta": betaReady() })
      })
      host.guest.complete(alphaGuestSession)

      // 5. harvest on the first profile.
      await exerciseProtected(host, sessionID, "harvest", { workId: "packed-alpha" }, (result) => {
        const { approved, spawns } = result
        const expectedReceipt = {
          state: "saved",
          workId: "packed-alpha",
          outcome: "completed",
          sessions: [{ id: "ses_guest_root", bytes: exportBytes }],
          git: { known: true, dirty: false, patchStored: false, untracked: 0, ignored: 0, unpushed: 0 },
          next: 'Saved. boxd_sleep({ workId: "packed-alpha" }) hibernates it; boxd_drop({ workId: "packed-alpha" }) destroys it, keeping everything on this laptop.'
        }
        expectReply(result, expectedReceipt, UNCHARGED_USAGE)
        expectAttempts(spawns, approved, [
          attempt("boxd", ["machine", "get", "oc-packed-alpha", "--region", "fra", "--json"]),
          attempt("boxd", ["machine", "exec", "oc-packed-alpha", "--region", "fra", "--timeout", "28", "--", "python3 /home/boxd/.boxd-plugin/guest.py"], { action: "export", stdin: stdinExport }),
          attempt("boxd", ["machine", "cp", "oc-packed-alpha:/home/boxd/.boxd-plugin/exports/ses_guest_root.json", "<staged-export>", "--region", "fra"]),
          attempt("boxd", ["machine", "exec", "oc-packed-alpha", "--region", "fra", "--timeout", "28", "--", "python3 /home/boxd/.boxd-plugin/guest.py"], { action: "git", stdin: stdinGit("packed-alpha") }),
          attempt("opencode", ["session", "delete", "ses_guest_root", "--standalone"], { code: 1 }),
          attempt("opencode", ["session", "import", exportFileOnLaptop, "--directory", state.work, "--standalone"])
        ])
        expectProvider(host!, { machines: [alphaMachine(), betaMachine(), builderMachine()], snapshots: goldenSnapshots(), nextId: 3, guest: guestAt("complete"), laptopSessions: laptopSessions() })
        expectLedger({ "packed-alpha": alphaHarvested(), "packed-beta": betaReady() }, ["packed-alpha"])
      })

      // 6. sleep on the first profile.
      await exerciseProtected(host, sessionID, "sleep", { workId: "packed-alpha" }, (result) => {
        const { approved, spawns } = result
        const expectedReceipt = {
          state: "asleep",
          workId: "packed-alpha",
          machine: "oc-packed-alpha",
          region: "fra",
          next: 'It keeps its disk, memory and session; boxd_submit({ workId: "packed-alpha", text }) wakes it, and boxd_drop({ workId: "packed-alpha" }) destroys it.'
        }
        expectReply(result, expectedReceipt)
        expectAttempts(spawns, approved, [
          attempt("boxd", ["machine", "get", "oc-packed-alpha", "--region", "fra", "--json"]),
          attempt("boxd", ["machine", "hibernate", "vm_0001", "--region", "fra", "--json"])
        ])
        expectProvider(host!, { machines: [alphaMachine({ status: "hibernated" }), betaMachine(), builderMachine()], snapshots: goldenSnapshots(), nextId: 3, guest: guestAt("complete"), laptopSessions: laptopSessions() })
        addEvent({ workId: "packed-alpha", from: null, to: "asleep", asleepBy: "boxd_sleep" })
        expectLedger({ "packed-alpha": alphaSlept(), "packed-beta": betaReady() }, ["packed-alpha"])
      })

      // Reopen the packed host on the same state and ledger so the watcher seeds the persisted asleep phase before
      // resume's spend preview, then continue all remaining actions on this activation.
      await host.close()
      host = undefined
      host = await startHost({ state, entry, options })
      await settleBackground(host)
      sessionID = await session(host, "build")

      // 7. resume on the first profile.
      await exerciseProtected(host, sessionID, "resume", { workId: "packed-alpha" }, (result) => {
        const { approved, spawns } = result
        const callId = String(spawns[0]?.call)
        const expectedReceipt = {
          state: "ready",
          workId: "packed-alpha",
          machine: "oc-packed-alpha",
          region: "fra",
          rebuilt: false,
          next: 'boxd_submit({ workId: "packed-alpha", text: "<the next task>" })'
        }
        const expectedUsage = uncertainUsage({
          operations: [{ kind: "machine.wake", workId: "packed-alpha", machine: "oc-packed-alpha", region: "fra", size: "2x8", optional: false, hoursMax: null, hourlyEstimate: 0.0136, hourlyMaximum: 0.1756, usdMicros: null }],
          maximum: { amount: null, guaranteed: false, hours: null, perHour: 0.1756, unknown: ["the operation's running time is not bounded", "written disk beyond the 20 GiB estimate"], usdMicros: null },
          estimate: { kind: "plan-estimate", amount: null, currency: "EUR", ratesSource: "public", basis: "the preview's numeric bound is retained as an estimate; no elapsed ledger charge is available yet" },
          works: [{ workId: "packed-alpha", seconds: ZERO_SECONDS, estimate: { amount: null, currency: "EUR", ratesSource: "public" } }],
          reservation: callId
        })
        expectReply(result, expectedReceipt, expectedUsage)
        expectAttempts(spawns, approved, [
          attempt("boxd", ["machine", "get", "oc-packed-alpha", "--region", "fra", "--json"]),
          attempt("boxd", ["machine", "wake", "vm_0001", "--region", "fra", "--json"]),
          attempt("boxd", ["machine", "exec", "oc-packed-alpha", "--region", "fra", "--timeout", "28", "--", "python3 /home/boxd/.boxd-plugin/guest.py"], { action: "setup", stdin: stdinSetup("packed-alpha") }),
          attempt("boxd", ["machine", "list", "--region", "all", "--json"]),
          attempt("boxd", ["machine", "exec", "oc-packed-alpha", "--region", "fra", "--timeout", "8", "--", "python3 /home/boxd/.boxd-plugin/guest.py"], { action: "phase", stdin: stdinPhase })
        ])
        expectProvider(host!, { machines: [alphaMachine({ downPolls: 0 }), betaMachine(), builderMachine()], snapshots: goldenSnapshots(), nextId: 3, guest: guestAt("complete"), laptopSessions: laptopSessions() })
        addEvent({ workId: "packed-alpha", from: "asleep", to: "idle", warm: false })
        expectLedger({ "packed-alpha": alphaResumed(), "packed-beta": betaReady() }, ["packed-alpha"])
      })

      // 8. exec on the first profile.
      await exerciseProtected(host, sessionID, "exec", { workId: "packed-alpha", command: ["printf", "fixture-exec-ok"], timeout: 30 }, (result) => {
        const { approved, spawns } = result
        const expectedReceipt = { state: "ran", workId: "packed-alpha", exitCode: 0, stdout: "fixture-exec-ok", stderr: "", truncated: false }
        expectReply(result, expectedReceipt, UNCHARGED_USAGE)
        expectAttempts(spawns, approved, [
          attempt("boxd", ["machine", "get", "oc-packed-alpha", "--region", "fra", "--json"]),
          attempt("boxd", ["machine", "exec", "oc-packed-alpha", "--region", "fra", "--timeout", "30", "--", "'printf' 'fixture-exec-ok'"])
        ])
        expectProvider(host!, { machines: [alphaMachine({ downPolls: 0 }), betaMachine(), builderMachine()], snapshots: goldenSnapshots(), nextId: 3, guest: guestAt("complete"), laptopSessions: laptopSessions() })
        expectLedger({ "packed-alpha": alphaResumed(), "packed-beta": betaReady() }, ["packed-alpha"])
      })

      // 9. reassign the second profile's machine to a new work id.
      await exerciseProtected(host, sessionID, "reassign", { from: "packed-beta", to: "packed-gamma" }, (result) => {
        const { approved, spawns } = result
        const callId = String(spawns[0]?.call)
        const expectedReceipt = {
          state: "ready",
          workId: "packed-gamma",
          machine: "oc-packed-gamma",
          region: "nyc",
          machineId: "vm_0002",
          size: "2x8",
          image: "oc-golden-2.6.7-2x8",
          guestVersion: "2.6.7",
          warm: false,
          readySeconds: 0,
          created: false,
          next: 'boxd_submit({ workId: "packed-gamma", text: "<the task>" })',
          from: "packed-beta"
        }
        const expectedUsage = uncertainUsage({
          operations: [{ kind: "machine.rename", workId: "packed-beta", machine: "oc-packed-beta", region: "nyc", size: "2x8", optional: false, hoursMax: null, hourlyEstimate: 0.0136, hourlyMaximum: 0.1756, usdMicros: null }],
          maximum: { amount: null, guaranteed: false, hours: null, perHour: 0.1756, unknown: ["the operation's running time is not bounded", "written disk beyond the 20 GiB estimate"], usdMicros: null },
          estimate: { kind: "plan-estimate", amount: null, currency: "EUR", ratesSource: "public", basis: "the preview's numeric bound is retained as an estimate; no elapsed ledger charge is available yet" },
          works: [{ workId: "packed-beta", seconds: ZERO_SECONDS, estimate: { amount: null, currency: "EUR", ratesSource: "public" } }],
          reservation: callId
        })
        expectReply(result, expectedReceipt, expectedUsage)
        expectAttempts(spawns, approved, [
          attempt("boxd", ["machine", "list", "--region", "all", "--json"]),
          attempt("boxd", ["machine", "get", "oc-packed-beta", "--region", "nyc", "--json"]),
          attempt("boxd", ["machine", "exec", "oc-packed-beta", "--region", "nyc", "--timeout", "28", "--", "python3 /home/boxd/.boxd-plugin/guest.py"], { action: "git", stdin: stdinGit("packed-beta") }),
          attempt("boxd", ["machine", "get", "vm_0002", "--region", "nyc", "--json"]),
          attempt("boxd", ["machine", "get", "oc-packed-beta", "--region", "nyc", "--json"]),
          attempt("boxd", ["machine", "rename", "vm_0002", "oc-packed-gamma", "-y", "--region", "nyc", "--json"]),
          attempt("boxd", ["machine", "get", "oc-packed-gamma", "--region", "nyc", "--json"]),
          attempt("boxd", ["machine", "label", "set", "vm_0002", "work", "packed-gamma", "--region", "nyc"]),
          attempt("boxd", ["machine", "get", "oc-packed-gamma", "--region", "nyc", "--json"]),
          attempt("boxd", ["machine", "exec", "oc-packed-gamma", "--region", "nyc", "--timeout", "28", "--", "python3 /home/boxd/.boxd-plugin/guest.py"], { action: "setup", stdin: stdinSetup("packed-gamma") })
        ])
        expectProvider(host!, { machines: [alphaMachine({ downPolls: 0 }), gammaMachine({ agentSilent: false }), builderMachine()], snapshots: goldenSnapshots(), nextId: 3, guest: guestAt("complete"), laptopSessions: laptopSessions() })
        addEvent({ workId: "packed-beta", from: "ready", to: "closed" })
        expectLedger({ "packed-alpha": alphaResumed(), "packed-beta": betaClosed(), "packed-gamma": gammaReady() }, ["packed-alpha"])
      })

      // 10. drop the first profile after its saved harvest and pushed clean tree.
      await exerciseProtected(host, sessionID, "drop", { workId: "packed-alpha" }, (result) => {
        const { approved, spawns } = result
        const expectedReceipt = { state: "dropped", workId: "packed-alpha", machine: "oc-packed-alpha" }
        expectReply(result, expectedReceipt)
        expectAttempts(spawns, approved, [
          attempt("boxd", ["machine", "get", "oc-packed-alpha", "--region", "fra", "--json"]),
          attempt("boxd", ["machine", "exec", "oc-packed-alpha", "--region", "fra", "--timeout", "28", "--", "python3 /home/boxd/.boxd-plugin/guest.py"], { action: "git", stdin: stdinGit("packed-alpha", "ses_guest_root") }),
          attempt("boxd", ["machine", "remove", "vm_0001", "-y", "--region", "fra", "--json"])
        ])
        expectProvider(host!, { machines: [alphaMachine({ status: "destroyed", downPolls: 0 }), gammaMachine({ agentSilent: false }), builderMachine()], snapshots: goldenSnapshots(), nextId: 3, guest: guestAt("complete"), laptopSessions: laptopSessions() })
        addEvent({ workId: "packed-alpha", from: "asleep", to: "closed" })
        expectLedger({ "packed-alpha": alphaClosed(), "packed-beta": betaClosed(), "packed-gamma": gammaReady() }, ["packed-alpha"])
      })

      // Let the watcher report the closed works' once-only life cost events before the future walk is seeded, then seed
      // the walk last so both nonempty pages and the terminal continuation are read after separate reopens with the
      // cursor state bound to the page that issued it.
      await host.close()
      host = undefined
      const settling = await startHost({ state, entry, options })
      await settleBackground(settling)
      await settling.close()
      const lifeCost = { day: "life", seconds: { ...ZERO_SECONDS }, amount: 0, currency: "EUR", ratesSource: "public" }
      addEvent({ workId: "packed-alpha", from: "closed", to: "closed", cost: { ...lifeCost, seconds: { ...ZERO_SECONDS } } })
      addEvent({ workId: "packed-beta", from: "closed", to: "closed", cost: { ...lifeCost, seconds: { ...ZERO_SECONDS } } })
      const seed = new Ledger(ledgerRoot, { now: () => new Date("2030-01-01T00:00:00.000Z") })
      const walkLines: Array<{ readonly seq: number }> = []
      for (const event of SEEDED_WALK) {
        const line = await seed.events.append(event)
        expect(line.seq).toBe(expectedEvents.length + 1)
        expect(line.at).toBe(event.at)
        expect(line.workId).toBe(event.workId)
        expect(line.from).toBe(event.from)
        expect(line.to).toBe(event.to)
        expectedEvents.push({ seq: line.seq, at: line.at, workId: line.workId, from: line.from, to: line.to })
        walkLines.push(line)
      }
      await seed.dispose()
      const expectedWalk = SEEDED_WALK.flatMap((event, index) => {
        if (Date.parse(event.at) < Date.parse(WALK_SINCE)) return []
        return [
          {
            external_id: `${event.workId}:${walkLines[index]!.seq}`,
            occurred_at: event.at,
            title: event.to === "creating" ? `Work ${event.workId}: its machine is being created` : `Work ${event.workId}: it is ready`,
            labels: event.to === "creating" ? ["phase:creating"] : ["change:idle", "phase:ready"]
          }
        ]
      })
      expect(expectedWalk.map((event) => event.external_id)).toHaveLength(4)
      const reopen = async (): Promise<Host> => {
        const opened = await startHost({ state, entry, options })
        host = opened
        await settleBackground(opened)
        sessionID = await session(opened, "build")
        return opened
      }

      let pageHost = await reopen()
      const fullRead = await rpcDoor(pageHost, sessionID, "events_list", { source: "works", since: WALK_SINCE, limit: 50 }, "reject")
      expect(fullRead.ok, String(fullRead.error)).toBe(true)
      expect(fullRead.asks).toEqual([])
      const full = fullRead.output as unknown as WorksPage
      expect(full).toMatchObject({ source: "works", account: "default", trust: "untrusted", plugin: PACKAGE })
      expect(full.owner).toEqual(owner)
      expect(full.events.map((event) => event["external_id"])).toEqual(expectedWalk.map((event) => event.external_id))
      for (const [index, event] of expectedWalk.entries()) expect(full.events[index]).toMatchObject(event)
      await pageHost.close()
      host = undefined

      pageHost = await reopen()
      const firstRead = await rpcDoor(pageHost, sessionID, "events_list", { source: "works", since: WALK_SINCE, limit: 2 }, "reject")
      expect(firstRead.ok, String(firstRead.error)).toBe(true)
      expect(firstRead.asks).toEqual([])
      const page1 = firstRead.output as unknown as WorksPage
      expect(page1.events).toHaveLength(2)
      expect(page1.more).toBe(true)
      expect(page1.gap).toBeUndefined()
      expect(page1.owner).toEqual(owner)
      expect(page1.events.map((event) => event["external_id"])).toEqual(expectedWalk.slice(0, 2).map((event) => event.external_id))
      expect(page1.events).toEqual(full.events.slice(0, 2))
      const page1Cursor = cursorStateOf(page1.cursor)
      expect(page1Cursor).toEqual({ q: Number(expectedWalk[1]!.external_id.split(":")[1]), t: WALK_SINCE })
      await pageHost.close()
      host = undefined

      pageHost = await reopen()
      // A contradictory since on a cursor still applies the original time filter carried by the cursor.
      const secondRead = await rpcDoor(pageHost, sessionID, "events_list", { source: "works", cursor: page1.cursor, since: "2031-01-01T00:00:00Z", limit: 2 }, "reject")
      expect(secondRead.ok, String(secondRead.error)).toBe(true)
      expect(secondRead.asks).toEqual([])
      const page2 = secondRead.output as unknown as WorksPage
      expect(page2.events).toHaveLength(2)
      expect(page2.more).toBe(false)
      expect(page2.gap).toBeUndefined()
      expect(page2.cursor).not.toBe(page1.cursor)
      expect(page2.owner).toEqual(owner)
      expect(page2.events).toEqual(full.events.slice(2))
      const page2Cursor = cursorStateOf(page2.cursor)
      expect(page2Cursor).toEqual({ q: Number(expectedWalk.at(-1)!.external_id.split(":")[1]), t: WALK_SINCE })
      expect(page2Cursor.q).toBeGreaterThan(page1Cursor.q)
      const walked = [...page1.events, ...page2.events].map((event) => event["external_id"])
      expect(walked).toEqual(expectedWalk.map((event) => event.external_id))
      expect(new Set(walked).size).toBe(expectedWalk.length)
      // Wrong-answer controls: pre-since higher sequences, repeated boundary events and swapped pages fail.
      expect(walked).not.toContain("fixture-walk-before:1")
      expect(walked).not.toContain("fixture-walk-late:5")
      expect(page1.events.map((event) => event["external_id"])).not.toEqual(expectedWalk.slice(2).map((event) => event.external_id))
      expect(page2.events.map((event) => event["external_id"])).not.toEqual(expectedWalk.slice(0, 2).map((event) => event.external_id))
      expect(canonicalJson([...page1.events, ...page2.events])).toBe(canonicalJson(full.events))
      await pageHost.close()
      host = undefined

      // Another reopen: the terminal continuation from the final page answers an empty page with the exact preceding
      // bound cursor state and the same supported owner, and stays terminal across one more reopen.
      pageHost = await reopen()
      const terminalRead = await rpcDoor(pageHost, sessionID, "events_list", { source: "works", cursor: page2.cursor, limit: 2 }, "reject")
      expect(terminalRead.ok, String(terminalRead.error)).toBe(true)
      expect(terminalRead.asks).toEqual([])
      const terminal = terminalRead.output as unknown as WorksPage
      expect(terminal.events).toEqual([])
      expect(terminal.more).toBe(false)
      expect(terminal.gap).toBeUndefined()
      expect(terminal.owner).toEqual(owner)
      expect(terminal.events).not.toEqual(page2.events)
      expect(terminal.cursor).toBe(page2.cursor)
      expect(cursorStateOf(terminal.cursor)).toEqual(page2Cursor)
      const forged = encodeBoundCursor({ plugin: WORKS_BINDING.plugin, source: "works", account: "other" }, { q: 1, t: WALK_SINCE })
      for (const badCursor of [forged, `${page1.cursor}x`]) {
        await expectRefusedWithoutEffect(
          pageHost,
          sessionID,
          "events_list",
          { source: "works", cursor: badCursor },
          CURSOR_INVALID_ERROR,
          { code: "CURSOR_INVALID", next: CURSOR_INVALID_NEXT }
        )
      }
      await expectRefusedWithoutEffect(
        pageHost,
        sessionID,
        "events_list",
        { source: "other" },
        SOURCE_UNKNOWN_ERROR,
        { code: "SOURCE_UNKNOWN", next: SOURCE_UNKNOWN_NEXT }
      )
      await pageHost.close()
      host = undefined

      pageHost = await reopen()
      const terminalAgain = await rpcDoor(pageHost, sessionID, "events_list", { source: "works", cursor: terminal.cursor, limit: 2 }, "reject")
      expect(terminalAgain.ok, String(terminalAgain.error)).toBe(true)
      expect(terminalAgain.asks).toEqual([])
      const terminalRepeat = terminalAgain.output as unknown as WorksPage
      expect(terminalRepeat.events).toEqual([])
      expect(terminalRepeat.more).toBe(false)
      expect(terminalRepeat.gap).toBeUndefined()
      expect(terminalRepeat.owner).toEqual(owner)
      expect(terminalRepeat.cursor).toBe(terminal.cursor)
      expect(cursorStateOf(terminalRepeat.cursor)).toEqual(page2Cursor)

      expectLedger(
        {
          "packed-alpha": { ...alphaClosed(), costLife: true },
          "packed-beta": { ...betaClosed(), costLife: true },
          "packed-gamma": gammaReady()
        },
        ["packed-alpha"]
      )
      expectProvider(pageHost, { machines: [alphaMachine({ status: "destroyed", downPolls: 0 }), gammaMachine({ agentSilent: false }), builderMachine()], snapshots: goldenSnapshots(), nextId: 3, guest: guestAt("complete"), laptopSessions: laptopSessions() })
      expect(pageHost.guest.promptRequests).toHaveLength(1)
      expect(pageHost.guest.promptRequests[0]).toEqual({ sessionID: alphaGuestSession, text: "Review the packed entry.", delivery: "queue" })
    } finally {
      await host?.close()
      await state.close()
      setSystemTime()
    }
  })
})
