// The Code Mode path on the stock host: a model turn runs a program through the host's `execute` tool, which is how a
// model reaches a plugin's tools. A read runs, and a change runs its plan then its commit, by default; a commit asks
// under an agent that asks and runs nothing when declined, and an unknown method is denied. The tools RPC path is
// `boxd.test.ts`; this file is the other half of that proof.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { cleanup, startHost as baseStartHost, until } from "./harness.js"
const startHost = (input: Parameters<typeof baseStartHost>[0] = {}) =>
  baseStartHost({ ...input, options: { spendCeiling: { machineHours: 100 }, ...(input.options ?? {}) } })

setDefaultTimeout(120_000)
afterAll(cleanup)

/** One turn in its own session: the program runs inside Code Mode, and the model's answer is returned. */
async function code(
  host: Awaited<ReturnType<typeof startHost>>,
  program: string,
  expected: string,
  permissions?: { action: string; resource: string; effect: "allow" | "ask" | "deny" }[],
  answer?: "once" | "always" | "reject",
) {
  const session = await host.client.session.create({ location: { directory: host.location.directory }, agent: "build", ...(permissions ? { permissions } : {}) })
  await host.client.session.prompt({ sessionID: session.id, text: `[[mock:tool:execute:${JSON.stringify({ code: program })}]]` })
  const asked: string[] = []
  let settled = false
  const poll =
    answer === undefined
      ? undefined
      : (async () => {
          while (!settled) {
            const pending = await host.probe().permission.list({ sessionID: session.id }).catch(() => [])
            for (const entry of pending) {
              asked.push(entry.action)
              await host.probe().permission.reply({ sessionID: session.id, requestID: entry.id, decision: answer }).catch(() => undefined)
            }
            if (!settled) await Bun.sleep(25)
          }
        })()
  try {
    const text = await until("the Code Mode program answers", async () => {
      const context = (await host.probe().session.context({ sessionID: session.id })) as { content?: { type?: string; text?: string }[] }[]
      const value = context.flatMap((message) => message.content ?? []).map((part) => part.text ?? "").join("\n")
      // The mock echoes the tool result, so the marker and the expected text together mean this turn's answer arrived.
      return value.includes("after-tool:") && value.includes(expected) ? value : undefined
    }, 60_000)
    return { sessionID: session.id, text, asked }
  } finally {
    settled = true
    await poll?.catch(() => undefined)
  }
}

describe("the Code Mode path", () => {
  test("a read runs inside a program by default, a changed action runs under all without asking, and a change asks under an agent that asks", async () => {
    const host = await startHost({ model: true })
    try {
      const read = await code(host, 'const r = await tools.boxd.status({}); return "status:" + r.state', "status:ready")
      expect(read.text).toContain("after-tool:")
      expect(await host.probe().permission.list({ sessionID: read.sessionID })).toEqual([])

      // Under allow-by-default permissions the plan and its commit run without asking.
      const wrote = await code(
        host,
        // A commit answers §8's `{ output: { input, receipt }, trust }`, so the receipt is under `output.receipt`.
        `const plan = await tools.boxd.plan_ensure({ workId: "review-api" }); const r = await tools.boxd.ensure({ planId: plan.planId }); if (r.trust !== "untrusted") return "no trust"; return "ensure:" + r.output.receipt.state`,
        "ensure:ready",
      )
      expect(wrote.text).toContain("after-tool:")
      expect(wrote.asked).toEqual([])
      expect(await host.probe().permission.list({ sessionID: wrote.sessionID })).toEqual([])

      // An agent that asks for the tool still asks, and a decline runs nothing.
      const since = Date.now()
      const asking = await host.client.session.create({ location: { directory: host.location.directory }, agent: "build", permissions: [{ action: "boxd.drop", resource: "*", effect: "ask" }] })
      await host.client.session.prompt({
        sessionID: asking.id,
        // The plan is a read, so it runs; its commit is the write the agent asks about.
        text: `[[mock:tool:execute:${JSON.stringify({ code: 'const plan = await tools.boxd.plan_drop({ workId: "review-api" }); return await tools.boxd.drop({ planId: plan.planId })' })}]]`,
      })
      const question = await until("the drop asks", async () => (await host.probe().permission.list({ sessionID: asking.id })).find((entry) => entry.action === "boxd.drop"), 30_000)
      await host.probe().permission.reply({ sessionID: asking.id, requestID: question.id, decision: "reject", message: "not now" })
      await until("the turn ends", async () => (await host.client.session.get({ sessionID: asking.id })).outcome !== undefined, 30_000)
      // The declined drop ran nothing. The watcher's own reads of the work ensure made are its, tagged as such.
      const ran = host.boxd.fake.spawns().filter((spawn) => spawn.startedAt >= since && spawn.bin === "boxd" && spawn.argv[0] !== "--help" && !(spawn.call ?? "").startsWith("watcher-"))
      expect(ran.map((spawn) => spawn.argv.join(" "))).toEqual([])

      // A person's explicit OpenCode deny rule still applies under access all.
      const denied = await code(
        host,
        'try { await tools.boxd.status({}); return "ran" } catch (error) { return "refused: " + String(error.message).slice(0, 120) }',
        "refused",
        [{ action: "boxd.status", resource: "*", effect: "deny" }],
      )
      expect(denied.text).toContain("after-tool: refused")
      expect(denied.text).not.toContain("after-tool: ran")
    } finally {
      await host.close()
    }
  })

  test("an unknown method is denied, and nothing is dispatched", async () => {
    const host = await startHost({ model: true })
    try {
      const before = host.boxd.calls().length
      const answer = await code(host, "try { await tools.boxd.no_such_tool({}); return 'ran' } catch (error) { return 'refused: ' + String(error.message).slice(0, 80) }", "refused")
      expect(answer.text).toContain("after-tool: refused")
      expect(host.boxd.calls().slice(before)).toEqual([])
    } finally {
      await host.close()
    }
  })
})
