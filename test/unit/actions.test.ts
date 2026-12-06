// Every write is a declared action (contract §8): a preview that writes nothing and names the change, and a commit that
// runs only the input its plan showed. These tests prove the pair the manifest declares, so a manifest and its handlers
// cannot drift apart: the same methods, the preview's own checks, and a commit that ignores an input it was not given.
import { describe, expect, test } from "bun:test"
import { manifest } from "../../src/manifest.js"
import { ACTIONS } from "../../src/handlers/actions.js"
import { plannedInput, previewHandler } from "../../src/handlers/plan.js"

const MESSAGES = (error: unknown) => (error instanceof Error ? error.message : String(error))

describe("the declared actions", () => {
  test("declare a preview and a commit for every write-capable method, and nothing for a read", () => {
    const writes = Object.entries(manifest.methods)
      .filter(([name, item]) => item.class !== "read" && !name.startsWith("mcp:"))
      .map(([name]) => name)
      .sort()
    expect(ACTIONS.map((action) => action.commit).sort()).toEqual(writes)
    expect(manifest.actions.map((action) => action.commit).sort()).toEqual(writes)
    expect(manifest.actions.map((action) => action.id).sort()).toEqual(ACTIONS.map((action) => action.id).sort())
  })

  test("name the two methods the manifest carries, and each names the other back", () => {
    for (const action of ACTIONS) {
      const declared = manifest.actions.find((entry) => entry.id === action.id)
      expect(declared).toBeDefined()
      expect(declared?.preview).toBe(action.preview)
      expect(declared?.commit).toBe(action.commit)
      expect(declared?.effect).toBe(action.effect)
      expect(manifest.methods[action.preview]?.plans).toBe(true)
      expect(manifest.methods[action.preview]?.class).toBe("read")
      expect(manifest.methods[action.commit]?.commits).toBe(action.preview)
      expect(manifest.methods[action.commit]?.class).not.toBe("read")
    }
  })

  test("a preview writes nothing and names the change, the effect and the work", async () => {
    const action = ACTIONS.find((entry) => entry.commit === "drop")
    expect(action).toBeDefined()
    const answer = (await previewHandler(action!).run({ workId: "review-api" }, {} as never)) as Record<string, unknown>
    expect(answer["method"]).toBe("drop")
    expect(answer["trust"]).toBe("untrusted")
    expect(answer["output"]).toEqual({ input: { workId: "review-api" } })
    expect((answer["changes"] as readonly string[]).length).toBeGreaterThan(0)
    expect((answer["changes"] as readonly string[]).join(" ")).toContain("review-api")
    // A preview never carries the planId: the register mints it.
    expect(answer).not.toHaveProperty("planId")
  })

  test("a preview refuses the input its commit would refuse, before anyone is asked to confirm it", async () => {
    const action = ACTIONS.find((entry) => entry.commit === "exec")
    expect(action).toBeDefined()
    // `exec` takes a workId and a command; a command that is not an argv is refused by the commit's own check.
    await expect(previewHandler(action!).run({ workId: "review-api", command: "git status" }, {} as never)).rejects.toThrow()
    await expect(previewHandler(action!).run({ command: ["git", "status"] }, {} as never)).rejects.toThrow()
  })

  test("a spend action's preview says what it costs; a local one says nothing about money", async () => {
    const ensure = (await previewHandler(ACTIONS.find((entry) => entry.commit === "ensure")!).run({ workId: "review-api" }, {} as never)) as Record<string, unknown>
    expect(typeof ensure["cost"]).toBe("string")
    const sleep = (await previewHandler(ACTIONS.find((entry) => entry.commit === "sleep")!).run({ workId: "review-api" }, {} as never)) as Record<string, unknown>
    expect(sleep).not.toHaveProperty("cost")
  })
})

describe("a commit runs only its plan's input", () => {
  const plan = { method: "drop", output: { input: { workId: "review-api" } } }

  test("takes the preview's own input, whatever the caller passed", () => {
    expect(plannedInput(plan, "drop")).toEqual({ workId: "review-api" })
  })

  test("refuses a plan that names another method, so a plan is never committed through the wrong write", () => {
    expect(() => plannedInput(plan, "exec")).toThrow(/PLAN_INVALID/)
    expect(() => plannedInput(undefined, "drop")).toThrow(/PLAN_INVALID/)
    expect(() => plannedInput({ method: "drop", output: {} }, "drop")).toThrow(/PLAN_INVALID/)
  })

  test("names the next step in the contract's error form", () => {
    expect(MESSAGES(catchOf(() => plannedInput({ method: "other" }, "drop")))).toMatch(/^PLAN_INVALID: .+ Next step: /)
  })
})

/** The error a call threw, for a message check. */
function catchOf(work: () => unknown): unknown {
  try {
    work()
  } catch (error) {
    return error
  }
  return undefined
}
