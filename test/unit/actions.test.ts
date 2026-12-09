// Every write is a declared action (contract §8): a preview that writes nothing and names the change, and a commit that
// runs only the input its plan showed. These tests prove the pair the manifest declares, so a manifest and its handlers
// cannot drift apart: the same methods, the preview's own checks, and a commit that ignores an input it was not given.
import { describe, expect, test } from "bun:test"
import { manifest } from "../../src/manifest.js"
import { ACTIONS } from "../../src/handlers/actions.js"
import { plannedInput, previewHandler } from "../../src/handlers/plan.js"
import { checkServices } from "../support/check-services.js"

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
    const answer = (await previewHandler(action!, checkServices() as never).run({ workId: "review-api" }, {} as never)) as Record<string, unknown>
    expect(answer.method).toBe("drop")
    expect(answer.trust).toBe("untrusted")
    expect(answer.output).toEqual({ input: { workId: "review-api" } })
    expect((answer.changes as readonly string[]).length).toBeGreaterThan(0)
    expect((answer.changes as readonly string[]).join(" ")).toContain("review-api")
    // A preview never carries the planId: the register mints it.
    expect(answer).not.toHaveProperty("planId")
  })

  test("a plan resolves its selector into the works a dry run lists, and keeps the select for the commit", async () => {
    const harvest = ACTIONS.find((entry) => entry.commit === "harvest")!
    const seen: Record<string, unknown>[] = []
    const runs = {
      boxd_harvest: async (input: Record<string, unknown>) => {
        seen.push(input)
        const works = input.works as readonly string[]
        return { state: "done", counts: {}, results: works.map((workId) => ({ state: "saved", workId })), select: input.select, dryRun: true }
      },
    }
    const selectors = { boxd_harvest: async () => ["ln-a", "ln-b"] }
    const answer = (await previewHandler(harvest, checkServices() as never, runs as never, selectors as never).run(
      { select: "adopted-idle", dryRun: true },
      {} as never,
    )) as Record<string, unknown>
    // The stored plan names the selector the person chose, so the commit re-resolves it and its answer still says select.
    expect(answer.output).toMatchObject({ input: { select: "adopted-idle", dryRun: true } })
    // The dry run runs on the exact works the selector matched, never on the selector again.
    expect(seen).toEqual([{ select: undefined, works: ["ln-a", "ln-b"], dryRun: true }])
    expect((answer.output as { dryRun: { results: unknown[] } }).dryRun.results).toEqual([
      { state: "saved", workId: "ln-a" },
      { state: "saved", workId: "ln-b" },
    ])
  })

  test("a preview refuses the input its commit would refuse, before anyone is asked to confirm it", async () => {
    const exec = ACTIONS.find((entry) => entry.commit === "exec")!
    // `exec` takes a workId and a command; a command that is not an argv is refused by the commit's own check.
    await expect(previewHandler(exec, checkServices() as never).run({ workId: "review-api", command: "git status" }, {} as never)).rejects.toThrow()
    await expect(previewHandler(exec, checkServices() as never).run({ command: ["git", "status"] }, {} as never)).rejects.toThrow()
    // `ensure` takes a workId or a select; an empty input names neither, as its own selection rule says.
    const ensure = ACTIONS.find((entry) => entry.commit === "ensure")!
    await expect(previewHandler(ensure, checkServices() as never).run({}, {} as never)).rejects.toThrow()
    await expect(previewHandler(ensure, checkServices() as never).run({ select: "orphans", workId: "review-api" }, {} as never)).rejects.toThrow()
    // A select a method does not take is refused.
    const sleep = ACTIONS.find((entry) => entry.commit === "sleep")!
    await expect(previewHandler(sleep, checkServices() as never).run({ select: "orphans" }, {} as never)).rejects.toThrow()
    // A single-form method needs its own workId, and a list form runs each item's check.
    await expect(previewHandler(sleep, checkServices() as never).run({}, {} as never)).rejects.toThrow()
    await expect(previewHandler(ACTIONS.find((entry) => entry.commit === "reassign")!, checkServices() as never).run({ from: "a", to: "a" }, {} as never)).rejects.toThrow()
  })

  // One case per gap the review named: the commit refuses it, so the preview must refuse it too. Each calls the
  // commit's own check through the shared path, so a case fails the moment the two drift apart again.
  const GAPS: readonly (readonly [string, Record<string, unknown>])[] = [
    ["submit", { workId: "review-api" }],
    ["submit", { workId: "review-api", text: "hi", model: "bad" }],
    ["submit", { workId: "review-api", text: "hi", files: [{ from: "a", to: "../x" }] }],
    ["submit", { works: [{ workId: "a", text: "hi" }, { workId: "a", text: "hi2" }] }],
    ["submit", { works: [{ workId: "a", text: "hi", model: "bad" }] }],
    ["harvest", { workId: "review-api", to: "" }],
    ["harvest", { workId: "review-api", files: [""] }],
    ["harvest", { workId: "review-api", files: ["."] }],
    ["harvest", { workId: "review-api", files: ["a/"] }],
    ["harvest", { works: ["a", "a"] }],
    ["sleep", { works: ["a", "a"] }],
    ["drop", { works: ["a", "a"] }],
    ["ensure", { workId: "review-api", model: "bad" }],
    ["reassign", { from: "a", to: "b", model: "bad" }],
    ["reassign", { from: "a", to: "b", title: "x\ny" }],
    ["reassign", { from: "a", to: "b", ref: "a/../b" }],
    // `boxd.ensure`'s select pairing and argument rules, which `runEnsure` refuses before any machine is read.
    ["ensure", { select: "orphans", ledger: "0123456789" }],
    ["ensure", { select: "registry", workIds: ["review-api"] }],
    ["ensure", { select: "registry", limit: 1 }],
    ["ensure", { select: "orphans", workIds: ["review-api", "review-api"] }],
    ["ensure", { select: "orphans", limit: 0 }],
    ["ensure", { select: "registry", ledger: "not-hex" }],
    ["ensure", { select: "bogus" }],
    // The path character rule `checkHarvest` now applies, as `destination` does when it copies.
    ["harvest", { workId: "review-api", files: ["a b.txt"] }],
  ]

  test.each(GAPS)("the preview refuses %s with an input the commit refuses: %j", async (commit, input) => {
    const action = ACTIONS.find((entry) => entry.commit === commit)
    expect(action).toBeDefined()
    await expect(previewHandler(action!, checkServices() as never).run(input as never, {} as never)).rejects.toThrow()
  })

  test("the preview and the commit run one validation path", async () => {
    // Every declared action shares the commit's own check: CHECKS is keyed by the commit method, and every action's
    // commit has one, so no action can be declared without the preview validating what its commit validates.
    const { CHECKS } = await import("../../src/handlers/checks.js")
    for (const action of ACTIONS) expect({ commit: action.commit, checked: CHECKS[action.commit] !== undefined }).toEqual({ commit: action.commit, checked: true })
  })

  test("a preview answers its refusal in the contract's error form, not as an internal failure", async () => {
    const exec = ACTIONS.find((entry) => entry.commit === "exec")!
    const refusal = await previewHandler(exec, checkServices() as never).run({ workId: "review-api", command: [""] }, {} as never).then(() => undefined, (error: unknown) => error)
    // `contractFailure` rewrites a BoxdError as `CODE: What happened. Next step: What to do.`
    // `NAME_INVALID` is an internal code the contract maps to `INPUT_INVALID`, which is the point of going through it.
    expect(failureOf(refusal)).toMatch(/^INPUT_INVALID: .+ Next step: /)
  })

  test("a spend action's preview says what it costs; a local one says nothing about money", async () => {
    const ensure = (await previewHandler(ACTIONS.find((entry) => entry.commit === "ensure")!, checkServices() as never).run({ workId: "review-api" }, {} as never)) as Record<string, unknown>
    expect(typeof ensure.cost).toBe("string")
    const sleep = (await previewHandler(ACTIONS.find((entry) => entry.commit === "sleep")!, checkServices() as never).run({ workId: "review-api" }, {} as never)) as Record<string, unknown>
    expect(sleep).not.toHaveProperty("cost")
  })
})

describe("the declared schemas", () => {
  /**
   * Every property, at every depth, that a client renders as a field: `properties`, and the `items`, `anyOf`, `oneOf`
   * and `allOf` a list or a union nests a schema in, so a `works[]` item's `labels.*` is checked as well as `labels.*`.
   */
  const properties = (schema: unknown, path = ""): { readonly path: string; readonly schema: Record<string, unknown> }[] => {
    const value = schema as Record<string, unknown>
    const found: { readonly path: string; readonly schema: Record<string, unknown> }[] = []
    for (const [key, child] of Object.entries((value.properties as Record<string, unknown> | undefined) ?? {})) {
      const at = path === "" ? key : `${path}.${key}`
      found.push({ path: at, schema: child as Record<string, unknown> }, ...properties(child, at))
    }
    const items = value.items
    if (Array.isArray(items)) items.forEach((entry, index) => {
      found.push(...properties(entry, `${path}[]#${index}`))
    })
    else if (typeof items === "object" && items !== null) found.push(...properties(items, `${path}[]`))
    for (const key of ["anyOf", "oneOf", "allOf"] as const) {
      const union = value[key]
      if (Array.isArray(union))
        union.forEach((entry, index) => {
          found.push(...properties(entry, `${path}<${key}${index}>`))
        })
    }
    return found
  }

  test("give every property of every action's input a title, at every depth, including items and unions", () => {
    for (const action of manifest.actions) {
      const missing = properties(action.input).filter((entry) => typeof entry.schema.title !== "string" || (entry.schema.title as string).trim() === "")
      expect({ action: action.id, missing: missing.map((entry) => entry.path) }).toEqual({ action: action.id, missing: [] })
    }
    // The walker really reaches those places: `ensure`'s `works[]` item carries `labels.*`, and a shorthand list form
    // nests its branches in `anyOf`.
    const ensure = manifest.actions.find((action) => action.id === "boxd.ensure")!
    expect(properties(ensure.input).map((entry) => entry.path)).toContain("works[].labels.product")
    const harvest = manifest.actions.find((action) => action.id === "boxd.harvest")!
    expect(properties(harvest.input).map((entry) => entry.path)).toContain("works[]<anyOf1>.files")
    // The shorthand string branch carries its own title, which the walker records as the `works[]` item's `anyOf0`.
    const worksItems = (harvest.input as { readonly properties?: { readonly works?: { readonly items?: { readonly anyOf?: readonly { readonly title?: string }[] } } } }).properties?.works?.items?.anyOf
    expect(worksItems?.[0]?.title).toBeDefined()
  })

  test("declare exactly the commit's own schema, so a client validates what the commit runs", () => {
    for (const action of ACTIONS) {
      const declared = manifest.actions.find((entry) => entry.id === action.id)
      expect(declared?.input).toEqual(action.input)
      expect(declared?.output).toEqual(action.output)
    }
  })

  test("answer a commit under `output` with the receipt and the input that ran, marked untrusted", async () => {
    const { committed } = await import("../../src/handlers/actions.js")
    const answer = committed({ state: "asleep" }, { workId: "review-api" })
    expect(answer).toEqual({ output: { input: { workId: "review-api" }, receipt: { state: "asleep" } }, trust: "untrusted" })
  })

  test("declare an action output that carries the input and, once committed, the receipt", () => {
    // `act` checks a preview's `output` and a commit's `output` against this one schema, so it holds both fields.
    for (const action of manifest.actions) {
      const output = action.output as { readonly properties?: Record<string, unknown>; readonly required?: readonly string[] }
      expect({ action: action.id, required: output.required }).toEqual({ action: action.id, required: ["input"] })
      expect(Object.keys(output.properties ?? {}).sort()).toEqual(["input", "receipt"])
    }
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

/** A refusal's message, whether `contractFailure` wrapped it in a contract error or a BoxdError escaped it. */
function failureOf(error: unknown): string {
  const value = error as { readonly message?: string; readonly code?: string; readonly next?: string } | undefined
  if (typeof value?.message === "string") return value.message
  return `${value?.code ?? ""}`
}

/** The error a call threw, for a message check. */
function catchOf(work: () => unknown): unknown {
  try {
    work()
  } catch (error) {
    return error
  }
  return undefined
}
