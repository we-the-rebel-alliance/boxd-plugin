// Every write is a declared action on a real OpenCode 2.6.7 host: the preview is a read tool that writes nothing, and
// the commit takes only the planId the register mints. The host proof here is the pair the contract's §8 describes, run
// through the real doors, so a manifest, a handler and the register cannot drift apart.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { ACTIONS } from "../../src/handlers/actions.js"
import { attempt, change, cleanup, session, startHost as baseStartHost } from "./harness.js"
const startHost = (input: Parameters<typeof baseStartHost>[0] = {}) =>
  baseStartHost({ ...input, options: { spendCeiling: { machineHours: 100 }, ...(input.options ?? {}) } })

setDefaultTimeout(120_000)
afterAll(cleanup)

const CAPABILITIES = (
  JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8")) as {
    capabilities: { actions: { id: string; preview: string; commit: string }[]; methods: Record<string, { class: string; plans?: boolean; commits?: string }> }
  }
).capabilities

describe("a declared action on OpenCode 2.6.7", () => {
  test("registers a tool for every preview and every commit", async () => {
    const host = await startHost()
    try {
      const tools = new Set((await host.probe().tool.list()).map((tool) => tool.id))
      for (const action of CAPABILITIES.actions) {
        expect({ action: action.id, preview: tools.has(`boxd_${action.preview}`) }).toEqual({ action: action.id, preview: true })
        expect({ action: action.id, commit: tools.has(`boxd_${action.commit}`) }).toEqual({ action: action.id, commit: true })
      }
      expect(CAPABILITIES.actions.map((action) => action.id).sort()).toEqual(ACTIONS.map((action) => action.id).sort())
    } finally {
      await host.close()
    }
  })

  test("previews with no ask at ask-changes, because a preview writes nothing", async () => {
    const host = await startHost({ options: { access: "ask-changes" } })
    try {
      const sessionID = await session(host, "build")
      // A drop preview names the work and changes nothing: at ask-changes it runs, where the commit would ask.
      const preview = await attempt(host, sessionID, "build", "boxd_plan_drop", "reject", { workId: "review-api" })
      expect(preview.ok).toBe(true)
      expect(preview.asked).toBeUndefined()
      const answer = preview.output as Record<string, unknown> | undefined
      expect(answer?.method).toBe("drop")
      expect(typeof answer?.planId).toBe("string")
    } finally {
      await host.close()
    }
  })

  test("commits only the planId, and runs the plan's own input, not the caller's", async () => {
    const host = await startHost()
    try {
      const sessionID = await session(host, "build")
      const preview = await attempt(host, sessionID, "build", "boxd_plan_sleep", "reject", { workId: "never-made" })
      expect(preview.ok).toBe(true)
      const planId = (preview.output as Record<string, unknown>).planId as string
      // A commit takes only { planId }: a different input is refused by the register, so nothing a caller changes after
      // the confirmation reaches the write.
      const refused = await attempt(host, sessionID, "build", "boxd_sleep", "reject", { workId: "another-work" })
      expect(refused.ok).toBe(false)
      expect(refused.error ?? "").toMatch(/planId/)
      // The plan's work does not exist, so the commit refuses before changing anything with its definite code.
      const committed = await attempt(host, sessionID, "build", "boxd_sleep", "always", { planId })
      expect(committed.asked).toBeUndefined()
      expect(committed.ok).toBe(false)
      expect(committed.error ?? "").toContain("INPUT_INVALID")
    } finally {
      await host.close()
    }
  })

  test("one change through plan_submit and submit: declined has no effect, approved happens once", async () => {
    const host = await startHost({ options: { access: "ask-changes" } })
    try {
      const sessionID = await session(host, "build")
      const ensured = await change(host, sessionID, "build", "boxd_ensure", "always", { workId: "submit-check" })
      expect(ensured.ok, String(ensured.error)).toBe(true)
      const before = host.guest.prompts.length

      const declinedPlan = await attempt(host, sessionID, "build", "boxd_plan_submit", "reject", { workId: "submit-check", text: "example-prompt" })
      expect(declinedPlan.ok).toBe(true)
      expect(declinedPlan.asked).toBeUndefined()
      const declinedPlanId = (declinedPlan.output as Record<string, unknown>).planId as string
      const declined = await attempt(host, sessionID, "build", "boxd_submit", "reject", { planId: declinedPlanId })
      expect(declined.asked).toBe("boxd.submit")
      expect(declined.ok).toBe(false)
      expect(host.guest.prompts).toHaveLength(before)

      const approvedPlan = await attempt(host, sessionID, "build", "boxd_plan_submit", "reject", { workId: "submit-check", text: "example-prompt" })
      expect(approvedPlan.ok).toBe(true)
      expect(approvedPlan.asked).toBeUndefined()
      const approvedPlanId = (approvedPlan.output as Record<string, unknown>).planId as string
      const approved = await attempt(host, sessionID, "build", "boxd_submit", "once", { planId: approvedPlanId })
      expect(approved.asked).toBe("boxd.submit")
      expect(approved.ok, String(approved.error)).toBe(true)
      expect(host.guest.prompts).toHaveLength(before + 1)
      expect(host.guest.prompts[before]?.text).toBe("example-prompt")
    } finally {
      await host.close()
    }
  })
})
