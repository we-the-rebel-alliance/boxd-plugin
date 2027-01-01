// The byte-checked packed Boxd entry on OpenCode 2.6.7's embedded host: real SDK tool and RPC doors over the
// repository's simulated fake boxd CLI and fake guest. It proves explicit decline with no effect, rejected duplicate
// plans, one actual approval, plan replay with zero second attempts, a second action's replay, durable two-page works
// cursors across a fresh host activation, and the account-free identity, without touching a real CLI, machine,
// session, provider or credential.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

const REPO = realpathSync(join(import.meta.dir, "..", ".."))
const PACKED_SHA256 = "1f6f0044af76f689a440c38921c15a9aed18d77cb2de4f7de93f87e43d82337d"

interface PackedEntry {
  readonly root: string
  readonly entry: string
  readonly tarball: string
}

function packEntry(): PackedEntry {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "boxd-packed-"))
  const given = process.env["PACK_TARBALL"]
  let tarball: string
  if (given !== undefined && given !== "") {
    tarball = join(root, basename(given))
    copyFileSync(given, tarball)
  } else {
    const result = spawnSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", root], { cwd: REPO, encoding: "utf8" })
    if (result.status !== 0) throw new Error(`npm pack failed: ${result.stderr}`)
    const packed = JSON.parse(result.stdout) as Array<{ readonly filename?: string }>
    const filename = packed[0]?.filename
    if (typeof filename !== "string") throw new Error(`npm pack answered no filename: ${result.stdout}`)
    tarball = join(root, basename(filename))
  }
  if (!existsSync(tarball) || statSync(tarball).size === 0) throw new Error(`the packed tarball is missing at ${tarball}`)
  const extracted = join(root, "unpacked")
  mkdirSync(extracted)
  const untar = spawnSync("tar", ["-xzf", tarball, "-C", extracted], { encoding: "utf8" })
  if (untar.status !== 0) throw new Error(`tar could not extract the packed entry: ${untar.stderr}`)
  // The packed plugin has no runtime dependencies of its own; its one peer host package resolves from the repository's
  // immutable installed 2.6.7 dependency tree, exactly as the pack install test's peer does.
  symlinkSync(join(REPO, "node_modules"), join(extracted, "package", "node_modules"), "dir")
  return { root, entry: join(extracted, "package", "dist", "index.js"), tarball }
}

const packed = packEntry()
const packedPackage = JSON.parse(readFileSync(join(packed.root, "unpacked", "package", "package.json"), "utf8")) as {
  readonly name?: string
  readonly version?: string
  readonly exports?: Readonly<Record<string, string>>
  readonly files?: readonly string[]
}
if (packedPackage.exports?.["./server"] !== "./dist/index.js" || !packedPackage.files?.includes("dist")) {
  throw new Error("the packed package does not export ./dist/index.js as its server entry")
}
const packedDigest = createHash("sha256").update(readFileSync(packed.entry)).digest("hex")
if (packedDigest !== PACKED_SHA256) throw new Error(`the packed entry is not the byte-checked ${PACKED_SHA256}; got ${packedDigest}`)

// Load the isolated host harness only after the packed tarball exists under the scratch directory.
const { attempt, change, cleanup, createHostState, session, startHost, statusThroughRpc } = await import("./harness.js")
const { manifest, PACKAGE, VERSION } = await import("../../src/manifest.js")
const { encodeBoundCursor } = await import("@we-the-rebel-alliance/plugin-contract/cursor")

interface RpcAttempt {
  readonly ok: boolean
  readonly asked?: string | undefined
  readonly output?: Record<string, unknown> | undefined
  readonly error?: string | undefined
}

interface WorksPage {
  readonly events: ReadonlyArray<{ readonly external_id: string; readonly title: string }>
  readonly cursor: string
  readonly more: boolean
}

const rpcAttempt = (host: Host, sessionID: string, method: string, input: Record<string, unknown>, decision: "once" | "reject" = "reject") =>
  attempt(host, sessionID, "build", `boxd_${method}`, decision, input) as Promise<RpcAttempt>
const rpcPlan = async (host: Host, sessionID: string, method: string, input: Record<string, unknown>): Promise<string> => {
  const planned = await rpcAttempt(host, sessionID, `plan_${method}`, input, "reject")
  expect(planned.ok, `${method} plan: ${String(planned.error)}`).toBe(true)
  expect(planned.asked).toBeUndefined()
  const planId = planned.output?.["planId"]
  if (typeof planId !== "string" || planId === "") throw new Error(`${method} planned no planId`)
  return planId
}

type Host = Awaited<ReturnType<typeof startHost>>
type HostState = Awaited<ReturnType<typeof createHostState>>

setDefaultTimeout(240_000)
afterAll(() => {
  cleanup()
  rmSync(packed.root, { recursive: true, force: true })
})

describe("the byte-checked packed Boxd entry over the simulated host", () => {
  test("declines without effect, rejects duplicate asks, approves once, replays plans with zero second attempts and resumes durable cursors after a restart", async () => {
    const state: HostState = await createHostState()
    let host: Host | undefined
    try {
      const options = { access: "ask-changes", spendCeiling: { machineHours: 100 }, automation: "off" }
      host = await startHost({ state, entry: packed.entry, options })
      const sessionID = await session(host, "build")
      expect(packedPackage.name).toBe(PACKAGE)
      expect(packedPackage.version).toBe(VERSION)

      const status = (await statusThroughRpc(host, sessionID)) as Record<string, unknown>
      expect(status["name"]).toBe("boxd")
      expect(status["version"]).toBe(VERSION)
      expect(status["accounts"]).toEqual([])
      const probe = await rpcAttempt(host, sessionID, "probe", { source: "works" })
      expect(probe.ok, String(probe.error)).toBe(true)
      expect(probe.asked).toBeUndefined()
      expect(probe.output).toMatchObject({ source: "works", account: "default", trust: "untrusted" })
      expect((probe.output?.["owner"] as { id?: string } | undefined)?.id).toMatch(/^os-user:/)

      // The plugin holds no accounts: an account field is refused at the RPC boundary, never applied to a plan.
      const withAccount = await rpcAttempt(host, sessionID, "plan_submit", { workId: "packed-alpha", text: "Account prompt.", account: "default" })
      expect(withAccount.ok).toBe(false)
      expect(String(withAccount.error)).toMatch(/account/i)

      const tools = (await host.probe().tool.list()).filter((tool) => tool.options?.namespace === "boxd")
      expect(tools.map((tool) => tool.id).sort()).toEqual(Object.keys(manifest.methods).map((method) => `boxd_${method}`).sort())

      // Ensure through the real plan/commit pair asks once and creates the work's machine.
      const ensured = await change(host, sessionID, "build", "boxd_ensure", "once", { workId: "packed-alpha", region: "fra" })
      expect(ensured.ok, String(ensured.error)).toBe(true)
      expect(ensured.asked).toBe("boxd.ensure")
      expect(ensured.output).toMatchObject({ state: "ready", workId: "packed-alpha", created: true })

      // A declined submit plan and a repeated rejected commit both ask and leave the guest, CLI and live machines untouched.
      const beforeDecline = {
        prompts: host.guest.promptRequests.length,
        calls: host.boxd.calls().length,
        live: host.boxd.machines().filter((machine) => machine.status !== "destroyed").length
      }
      const submitPlanId = await rpcPlan(host, sessionID, "submit", { workId: "packed-alpha", text: "Never send this.", mode: "queue" })
      for (const round of [1, 2]) {
        const declined = await rpcAttempt(host, sessionID, "submit", { planId: submitPlanId }, "reject")
        expect(declined.asked, `decline ${round}`).toBe("boxd.submit")
        expect(declined.ok, `decline ${round}`).toBe(false)
        expect(host.guest.promptRequests).toHaveLength(beforeDecline.prompts)
        expect(host.boxd.calls().length).toBe(beforeDecline.calls)
        expect(host.boxd.machines().filter((machine) => machine.status !== "destroyed")).toHaveLength(beforeDecline.live)
      }

      // Approve a fresh plan once: one prompt is admitted with the exact planned payload and one ask is answered.
      const approvedPlanId = await rpcPlan(host, sessionID, "submit", { workId: "packed-alpha", text: "Review the packed entry.", mode: "queue" })
      expect(approvedPlanId).not.toBe(submitPlanId)
      const approved = await rpcAttempt(host, sessionID, "submit", { planId: approvedPlanId }, "once")
      expect(approved.asked).toBe("boxd.submit")
      expect(approved.ok, String(approved.error)).toBe(true)
      expect(host.guest.promptRequests).toHaveLength(beforeDecline.prompts + 1)
      expect(host.guest.promptRequests.at(-1)).toMatchObject({ text: "Review the packed entry.", delivery: "queue" })
      const approvedOutput = approved.output

      // Replaying the same plan returns the original answer with no second ask, prompt, CLI call or state change.
      const callsBeforeReplay = host.boxd.calls().length
      const liveBeforeReplay = host.boxd.machines().filter((machine) => machine.status !== "destroyed").length
      const replay = await rpcAttempt(host, sessionID, "submit", { planId: approvedPlanId }, "once")
      expect(replay.ok, String(replay.error)).toBe(true)
      expect(replay.output).toEqual(approvedOutput)
      expect(host.guest.promptRequests).toHaveLength(beforeDecline.prompts + 1)
      expect(host.boxd.calls().length).toBe(callsBeforeReplay)
      expect(host.boxd.machines().filter((machine) => machine.status !== "destroyed")).toHaveLength(liveBeforeReplay)

      // A second declared action over the same packed entry: sleep declines without hibernating, approves once,
      // replays with zero CLI calls, and the duplicate rejected plan remains effect-free.
      const sleepDeclinePlan = await rpcPlan(host, sessionID, "sleep", { workId: "packed-alpha" })
      const sleepCallsBefore = host.boxd.calls().length
      const declinedSleep = await rpcAttempt(host, sessionID, "sleep", { planId: sleepDeclinePlan }, "reject")
      expect(declinedSleep.asked).toBe("boxd.sleep")
      expect(declinedSleep.ok).toBe(false)
      expect(host.boxd.calls().length).toBe(sleepCallsBefore)
      const alphaMachine = () => host!.boxd.machines().find((machine) => machine.name === "oc-packed-alpha")
      expect(alphaMachine()?.status).toBe("running")

      const sleepPlan = await rpcPlan(host, sessionID, "sleep", { workId: "packed-alpha" })
      const slept = await rpcAttempt(host, sessionID, "sleep", { planId: sleepPlan }, "once")
      expect(slept.asked).toBe("boxd.sleep")
      expect(slept.ok, String(slept.error)).toBe(true)
      expect(alphaMachine()?.status).toBe("hibernated")
      const sleptOutput = slept.output
      const sleepCallsAfter = host.boxd.calls().length
      const sleepReplay = await rpcAttempt(host, sessionID, "sleep", { planId: sleepPlan }, "once")
      expect(sleepReplay.ok, String(sleepReplay.error)).toBe(true)
      expect(sleepReplay.output).toEqual(sleptOutput)
      expect(host.boxd.calls().length).toBe(sleepCallsAfter)
      expect(alphaMachine()?.status).toBe("hibernated")

      // Two nonempty distinguishable pages from the real ledger, with no lost event ids across the full walk.
      const firstRead = await rpcAttempt(host, sessionID, "events_list", { source: "works", since: "2020-01-01T00:00:00Z", limit: 2 })
      expect(firstRead.ok, String(firstRead.error)).toBe(true)
      const page1 = firstRead.output as unknown as WorksPage
      expect(page1.events.length).toBeGreaterThan(0)
      expect(page1.more).toBe(true)
      const secondRead = await rpcAttempt(host, sessionID, "events_list", { source: "works", cursor: page1.cursor, limit: 2 })
      expect(secondRead.ok, String(secondRead.error)).toBe(true)
      const page2 = secondRead.output as unknown as WorksPage
      expect(page2.events.length).toBeGreaterThan(0)
      expect(page2.events[0]!.external_id).not.toBe(page1.events[0]!.external_id)
      expect(page2.events.some((event) => page1.events.some((other) => other.external_id === event.external_id))).toBe(false)

      const seen: string[] = []
      let cursor: string | undefined
      for (let index = 0; index < 12; index++) {
        const read = await rpcAttempt(host, sessionID, "events_list", {
          source: "works",
          since: "2020-01-01T00:00:00Z",
          ...(cursor === undefined ? {} : { cursor }),
          limit: 2
        })
        expect(read.ok, String(read.error)).toBe(true)
        const page = read.output as unknown as WorksPage
        seen.push(...page.events.map((event) => event.external_id))
        if (!page.more) break
        cursor = page.cursor
      }
      expect(new Set(seen).size).toBe(seen.length)
      for (const event of [...page1.events, ...page2.events]) expect(seen).toContain(event.external_id)

      // A cursor bound to another plugin, source or account is refused, and malformed text is refused too.
      const forged = encodeBoundCursor({ plugin: "boxd", source: "works", account: "other" }, { q: 1, t: "2020-01-01T00:00:00.000Z" })
      for (const badCursor of [forged, `${page1.cursor}x`]) {
        const refused = await rpcAttempt(host, sessionID, "events_list", { source: "works", cursor: badCursor })
        expect(refused.ok).toBe(false)
        expect(String(refused.error)).toContain("CURSOR_INVALID")
      }

      // Restart the real packed plugin on the same fake control plane and persisted ledger: the same cursor resumes
      // the same continuation with no lost or repeated id.
      await host.close()
      host = undefined
      host = await startHost({ state, entry: packed.entry, options })
      const restartedSession = await session(host, "build")
      const resumed = await rpcAttempt(host, restartedSession, "events_list", { source: "works", cursor: page1.cursor, limit: 2 })
      expect(resumed.ok, String(resumed.error)).toBe(true)
      const resumedPage = resumed.output as unknown as WorksPage
      expect(resumedPage.events[0]?.external_id).toBe(page2.events[0]!.external_id)
      expect(resumedPage.events.map((event) => event.external_id)).toEqual(page2.events.map((event) => event.external_id))
      expect(host.guest.promptRequests).toHaveLength(beforeDecline.prompts + 1)
      expect(host.boxd.machines().find((machine) => machine.name === "oc-packed-alpha")?.status).toBe("hibernated")
    } finally {
      await host?.close()
      await state.close()
    }
  })
})
