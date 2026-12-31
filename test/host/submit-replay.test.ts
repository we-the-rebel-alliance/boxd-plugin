// One declared submit change on a real OpenCode 2.6.7 host over its RPC door: the plan names its target and payload,
// decline changes nothing, a lost successful reply replays the stored outcome across a restart, a deliberate new plan
// runs once, and the account-free envelope refuses an account field. The fake CLI, fake guest and temp ledger hold all
// the control-plane state; no live machine, command on another host, provider call or spend is touched.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { change, cleanup, createHostState, rpcAttempt, session, startHost as baseStartHost, type Host, type HostState } from "./harness.js"

const startHost = (input: Parameters<typeof baseStartHost>[0] = {}) =>
  baseStartHost({
    ...input,
    options: { spendCeiling: { machineHours: 100 }, automation: "off", ...(input.options ?? {}) },
  })

setDefaultTimeout(120_000)
afterAll(cleanup)

const WORK = "submit-replay"
const PROMPT = "Review the API and report."

/** A CLI call that would create, remove, wake or otherwise bill for a machine or snapshot. */
const BILLABLE = /^(machine (?:new|wake|resize|reboot|hibernate|remove|rename)|snapshots (?:save|rm|remove))\b/

interface PreviewOutput {
  readonly planId: string
  readonly method: string
  readonly trust: string
  readonly output: { readonly input: Record<string, unknown>; readonly cost?: unknown }
  readonly changes?: readonly string[]
}

interface CommitOutput {
  readonly output: {
    readonly input: Record<string, unknown>
    readonly receipt: Record<string, unknown>
  }
  readonly trust: string
}

describe("a submit change through the host RPC", () => {
  test("plans its target and payload, declines with no effect, replays one accepted submission across a restart, and keeps a new request distinct", async () => {
    const state: HostState = await createHostState()
    let host: Host | undefined
    try {
      host = await startHost({ state, options: { access: "ask-changes" } })
      const sessionID = await session(host, "build")
      const ensured = await change(host, sessionID, "build", "boxd_ensure", "always", { workId: WORK, region: "fra" })
      expect(ensured.ok, String(ensured.error)).toBe(true)

      const baseline = {
        calls: host.boxd.calls().length,
        prompts: host.guest.promptRequests.length,
        machines: host.boxd.machines().filter((machine) => machine.status !== "destroyed").length,
      }
      const callsSince = (h: Host) => h.boxd.calls().slice(baseline.calls)
      const liveMachines = (h: Host) => h.boxd.machines().filter((machine) => machine.status !== "destroyed").length

      // A valid plan_submit through RPC is a read: it names the work's machine and the exact prompt it will send.
      const plan = await rpcAttempt(host, sessionID, "plan_submit", { workId: WORK, text: PROMPT, mode: "queue" })
      expect(plan.ok, plan.ok ? "" : plan.error).toBe(true)
      expect(plan.asked).toBeUndefined()
      if (!plan.ok) throw new Error(plan.error)
      const preview = plan.output as unknown as PreviewOutput
      expect(preview.method).toBe("submit")
      expect(preview.trust).toBe("untrusted")
      expect(preview.output.input).toEqual({ workId: WORK, text: PROMPT, mode: "queue" })
      expect(preview.changes?.join("\n")).toContain(`PROMPT oc-${WORK}`)
      expect(preview.changes?.join("\n")).toContain(`"${PROMPT}"`)
      expect(host.guest.promptRequests).toHaveLength(baseline.prompts)
      expect(callsSince(host).filter((line) => /^machine exec\b/.test(line))).toEqual([])
      expect(callsSince(host).filter((line) => BILLABLE.test(line))).toEqual([])
      expect(liveMachines(host)).toBe(baseline.machines)

      // Before approval and after a declined commit, the fake control plane stays untouched.
      const declinedPlan = await rpcAttempt(host, sessionID, "plan_submit", { workId: WORK, text: "Never send this." })
      expect(declinedPlan.ok, declinedPlan.ok ? "" : declinedPlan.error).toBe(true)
      if (!declinedPlan.ok) throw new Error(declinedPlan.error)
      const declinedPlanId = (declinedPlan.output as unknown as PreviewOutput).planId
      const declined = await rpcAttempt(host, sessionID, "submit", { planId: declinedPlanId }, "reject")
      expect(declined.asked).toBe("boxd.submit")
      expect(declined.ok).toBe(false)
      expect(host.guest.promptRequests).toHaveLength(baseline.prompts)
      expect(callsSince(host).filter((line) => /^machine exec\b/.test(line))).toEqual([])
      expect(callsSince(host).filter((line) => BILLABLE.test(line))).toEqual([])
      expect(liveMachines(host)).toBe(baseline.machines)

      // Approve once, but drop the successful host reply as soon as the independent fake guest accepts the prompt:
      // the caller sees only a lost reply, never the outcome, while the accepted operation is recorded at the guest.
      const firstHost = host
      const approved = await rpcAttempt(host, sessionID, "submit", { planId: preview.planId }, "once", {
        loseReply: () => firstHost.guest.promptRequests.length > baseline.prompts,
      })
      expect(approved.asked).toBe("boxd.submit")
      expect(approved.ok).toBe(false)
      expect(approved.lost).toBe(true)
      if (!approved.ok) expect(approved.error).toContain("reply was lost")
      expect(host.guest.promptRequests).toHaveLength(baseline.prompts + 1)
      if (approved.lost) await approved.completion
      const accepted = host.guest.promptRequests.at(baseline.prompts)
      if (!accepted) throw new Error("the guest did not accept the planned prompt")
      expect(accepted).toEqual({ sessionID: expect.any(String), text: PROMPT, delivery: "queue" })
      const promptExecs = callsSince(host).filter((line) => /^machine exec\b/.test(line))
      expect(promptExecs.length).toBeGreaterThan(0)
      expect(promptExecs.every((line) => line.includes(` oc-${WORK} `) || line.endsWith(` oc-${WORK}`))).toBe(true)
      expect(callsSince(host).filter((line) => BILLABLE.test(line))).toEqual([])
      expect(liveMachines(host)).toBe(baseline.machines)

      // Repeating the same plan recovers the completed outcome from the journal without another submission.
      const replay = await rpcAttempt(host, sessionID, "submit", { planId: preview.planId }, "once")
      expect(replay.ok, replay.ok ? "" : replay.error).toBe(true)
      if (!replay.ok) throw new Error(replay.error)
      const recovered = replay.output as unknown as CommitOutput
      expect(recovered.trust).toBe("untrusted")
      expect(recovered.output.input).toEqual({ workId: WORK, text: PROMPT, mode: "queue" })
      expect(recovered.output.receipt).toMatchObject({ state: "admitted", workId: WORK, sessionId: accepted.sessionID, delivery: "started" })
      const originalOutcome: Record<string, unknown> = structuredClone(replay.output)
      expect(host.guest.promptRequests).toHaveLength(baseline.prompts + 1)
      expect(callsSince(host).filter((line) => BILLABLE.test(line))).toEqual([])
      expect(liveMachines(host)).toBe(baseline.machines)

      // Restart the host over the same persisted control plane, ledger and execution journal: the same plan still
      // answers its original outcome and sends nothing again.
      await host.close()
      host = undefined
      host = await startHost({ state, options: { access: "ask-changes" } })
      const restartedSession = await session(host, "build")
      const afterRestart = await rpcAttempt(host, restartedSession, "submit", { planId: preview.planId }, "once")
      expect(afterRestart.ok, afterRestart.ok ? "" : afterRestart.error).toBe(true)
      if (!afterRestart.ok) throw new Error(afterRestart.error)
      expect(afterRestart.output).toEqual(originalOutcome)
      expect(host.guest.promptRequests).toHaveLength(baseline.prompts + 1)
      expect(callsSince(host).filter((line) => BILLABLE.test(line))).toEqual([])
      expect(liveMachines(host)).toBe(baseline.machines)

      // A deliberate new plan with the same work and payload is still a distinct operation: it sends one new prompt.
      const secondPlan = await rpcAttempt(host, restartedSession, "plan_submit", { workId: WORK, text: PROMPT, mode: "queue" })
      expect(secondPlan.ok, secondPlan.ok ? "" : secondPlan.error).toBe(true)
      if (!secondPlan.ok) throw new Error(secondPlan.error)
      const secondPreview = secondPlan.output as unknown as PreviewOutput
      expect(secondPreview.planId).not.toBe(preview.planId)
      const second = await rpcAttempt(host, restartedSession, "submit", { planId: secondPreview.planId }, "once")
      expect(second.ok, second.ok ? "" : second.error).toBe(true)
      if (!second.ok) throw new Error(second.error)
      expect((second.output as unknown as CommitOutput).output.receipt).toMatchObject({ state: "admitted", workId: WORK })
      expect(host.guest.promptRequests).toHaveLength(baseline.prompts + 2)
      expect(host.guest.promptRequests.at(-1)).toMatchObject({ text: PROMPT, delivery: "queue" })
      expect(callsSince(host).filter((line) => BILLABLE.test(line))).toEqual([])
      expect(liveMachines(host)).toBe(baseline.machines)

      // Replaying the original plan after the new one still returns the original outcome and sends nothing.
      const originalAgain = await rpcAttempt(host, restartedSession, "submit", { planId: preview.planId }, "once")
      expect(originalAgain.ok, originalAgain.ok ? "" : originalAgain.error).toBe(true)
      if (!originalAgain.ok) throw new Error(originalAgain.error)
      expect(originalAgain.output).toEqual(originalOutcome)
      expect(host.guest.promptRequests).toHaveLength(baseline.prompts + 2)

      // This plugin holds no accounts: an account field is refused at the RPC boundary, never applied to a plan or commit.
      const withAccount = await rpcAttempt(host, restartedSession, "plan_submit", { workId: WORK, text: "Account prompt.", account: "default" })
      expect(withAccount.ok).toBe(false)
      if (!withAccount.ok) expect(withAccount.error).toMatch(/account/i)
      const commitWithAccount = await rpcAttempt(host, restartedSession, "submit", { planId: preview.planId, account: "default" })
      expect(commitWithAccount.ok).toBe(false)
      if (!commitWithAccount.ok) expect(commitWithAccount.error).toMatch(/account/i)
      expect(host.guest.promptRequests).toHaveLength(baseline.prompts + 2)
    } finally {
      await host?.close()
      await state.close()
    }
  })
})
