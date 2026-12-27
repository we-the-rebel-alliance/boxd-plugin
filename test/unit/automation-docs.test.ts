// The automation recipes on the docs site: every fenced JavaScript or TypeScript block parses, each scheduled recipe is
// an OpenCode 2.6.7 CodeAction created with `tools.automation.create`, and its program behaves as its prose says when it
// runs with `input` and a stub `tools`. The removed `Automation` type of `@opencode/plugin` never appears.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const PAGE = join(import.meta.dir, "..", "..", "docs", "automations.md")
const text = readFileSync(PAGE, "utf8")

/** Every fenced block on the page, with the language its opening fence names. */
function fences(page: string): { readonly lang: string; readonly code: string }[] {
  const blocks: { readonly lang: string; readonly code: string }[] = []
  for (const match of page.matchAll(/^```([^\n]*)\n(.*?)^```$/gms)) {
    const lang = match[1]?.trim() ?? ""
    blocks.push({ lang, code: match[2] ?? "" })
  }
  return blocks
}

/** A recipe as the page writes it: the `tools.automation.create` payload, its name, and its program. */
interface Recipe {
  readonly name: string
  readonly trigger: Record<string, unknown>
  readonly action: { readonly type?: unknown; readonly code?: unknown }
  readonly program: string
}

const blocks = fences(text)

/** The `tools.automation.create` payload of a recipe's fenced block, read by running the call against a stub. */
function recipeOf(code: string): Recipe {
  let payload: Record<string, unknown> | undefined
  const create = async (input: Record<string, unknown>) => {
    payload = input
    return { id: "aut_test" }
  }
  // The block is one Code Mode call; `tools` is the only global it names.
  const run = new Function("tools", `return (async () => {\n${code}\n})()`)
  void run({ automation: { create } })
  if (payload === undefined) throw new Error("the block calls no tools[\"automation\"].create")
  const action = payload.action as Recipe["action"]
  return {
    name: String(payload.name),
    trigger: payload.trigger as Record<string, unknown>,
    action,
    program: typeof action.code === "string" ? action.code : "",
  }
}

const recipes = blocks
  .filter((block) => block.code.includes("tools.automation.create") || block.code.includes("tools[\"automation\"].create"))
  .map((block) => recipeOf(block.code))

/** The recipe with this name, so a test names the recipe it means rather than an index. */
function recipeNamed(name: string): Recipe {
  const found = recipes.find((recipe) => recipe.name === name)
  if (found === undefined) throw new Error(`docs/automations.md has no recipe named ${name}`)
  return found
}

/** One run of a recipe's program, with the input OpenCode hands it and the tools it calls stubbed. */
async function run(recipe: Recipe, input: Record<string, unknown>, tools: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
  const program = new Function("input", "tools", `return (async () => {\n${recipe.program}\n})()`)
  return (await program(input, tools)) as Record<string, unknown> | undefined
}

/** A page of events, as `events_list` answers one. */
const page = (events: readonly Record<string, unknown>[], gap?: Record<string, unknown>) => ({ cursor: "cursor-2", events, gap })

/** The input one run receives: no state yet, or the state the last run returned. */
const at = (state: unknown, seconds: number) => ({ state, now: 1_800_000_000_000 + seconds * 1_000, runs: state === null ? 0 : 1, args: null })

describe("the automation recipes", () => {
  test("name the removed Automation type of @opencode/plugin nowhere", () => {
    expect(text).not.toContain("@opencode/plugin")
    expect(text).not.toMatch(/satisfies\s+Automation\b/)
    expect(text).not.toMatch(/\bimport\s+type\s*\{[^}]*\bAutomation\b[^}]*\}/)
  })

  test("every fenced JavaScript or TypeScript block parses", () => {
    const transpiler = new Bun.Transpiler({ loader: "ts" })
    const checked: string[] = []
    for (const [at, block] of blocks.entries()) {
      if (block.lang !== "js" && block.lang !== "ts") continue
      const wrapped = block.lang === "js" ? `(async (input) => {\n${block.code}\n})` : block.code
      expect({ at, lang: block.lang, threw: doesThrow(() => transpiler.transformSync(wrapped)) }).toEqual({ at, lang: block.lang, threw: false })
      checked.push(block.lang)
    }
    expect(checked).toContain("js")
    expect(checked).toContain("ts")
  })

  test("each scheduled recipe is a CodeAction created with tools.automation.create", () => {
    expect(recipes).toHaveLength(4)
    for (const recipe of recipes) {
      expect(recipe.trigger.type).toBe("every")
      expect(typeof recipe.trigger.every).toBe("string")
      expect(recipe.action.type).toBe("code")
      expect(recipe.program.length).toBeGreaterThan(100)
    }
  })

  test("the names are the ones the prose calls the recipes", () => {
    expect(recipes.map((recipe) => recipe.name)).toEqual(["boxd-works", "boxd-events", "boxd-cost", "boxd-warm-images"])
  })

  test("the timer recipe names a window on its first run, then the cursor, and stays quiet with nothing to report", async () => {
    const timer = recipeNamed("boxd-works")
    const seen: Record<string, unknown>[] = []
    const tools = {
      boxd: {
        events_list: async (input: Record<string, unknown>) => {
          seen.push(input)
          return page([])
        },
      },
    }

    const first = await run(timer, at(null, 0), tools)
    expect(first).toEqual({ state: { cursor: "cursor-2" } })
    expect(seen[0]).toEqual({ since: new Date(1_800_000_000_000 - 300_000).toISOString() })

    await run(timer, at({ cursor: "cursor-1" }, 300), tools)
    expect(seen[1]).toEqual({ cursor: "cursor-1" })

    expect(await run(timer, at({ cursor: "cursor-2" }, 600), tools)).toEqual({ state: { cursor: "cursor-2" } })
  })

  test("the timer recipe reports a page of changes and a rotated log in one line", async () => {
    const timer = recipeNamed("boxd-works")
    const rotated = { boxd: { events_list: async () => page([{ labels: ["change:started"] }], { reason: "expired", since: "2026-12-01T00:00:00.000Z" }) } }
    expect(await run(timer, at({ cursor: "cursor-1" }, 300), rotated)).toEqual({
      state: { cursor: "cursor-2" },
      send: { prompt: "boxd: 1 change (the log rotated; this page restarts at its oldest kept event)" },
    })

    const two = { boxd: { events_list: async () => page([{ labels: [] }, { labels: ["change:idle"] }]) } }
    expect(await run(timer, at({ cursor: "cursor-1" }, 300), two)).toEqual({
      state: { cursor: "cursor-2" },
      send: { prompt: "boxd: 2 changes" },
    })
  })

  test("the event recipe acts on the change labels and stays quiet when none needs a person", async () => {
    const events = recipeNamed("boxd-events")
    const waiting = { boxd: { events_list: async () => page([{ title: "Work a: it waits", thread: "boxd-work:a", labels: ["change:waiting", "phase:busy"] }]) } }
    expect(await run(events, at(null, 0), waiting)).toEqual({
      state: { cursor: "cursor-2" },
      send: { prompt: "boxd: boxd-work:a waits on a person" },
    })

    const idle = { boxd: { events_list: async () => page([{ title: "Work b: it is idle", thread: "boxd-work:b", labels: ["change:idle"] }]) } }
    expect(await run(events, at({ cursor: "cursor-1" }, 60), idle)).toEqual({ state: { cursor: "cursor-2" } })

    const failed = { boxd: { events_list: async () => page([{ title: "Work c: its run failed", thread: "boxd-work:c", labels: ["change:failed"] }]) } }
    expect(await run(events, at(null, 0), failed)).toEqual({
      state: { cursor: "cursor-2" },
      send: { prompt: "boxd: boxd-work:c failed: Work c: its run failed" },
    })
  })

  test("the cost recipe sums each day's amount per product and skips a life event", async () => {
    const cost = recipeNamed("boxd-cost")
    const tools = {
      boxd: {
        events_list: async () =>
          page([
            { labels: ["cost:2026-12-04", "amount:1.50", "currency:EUR", "product:site"] },
            { labels: ["cost:2026-12-04", "amount:2.25", "currency:EUR", "product:site"] },
            { labels: ["cost:2026-12-04", "amount:0.75", "currency:EUR"] },
            { labels: ["cost:life", "amount:99.00", "currency:EUR", "product:site"] },
          ]),
      },
    }
    expect(await run(cost, at(null, 0), tools)).toEqual({
      state: { cursor: "cursor-2" },
      send: { prompt: "boxd cost\nsite 2026-12-04: EUR 3.75\nunlabelled 2026-12-04: EUR 0.75" },
    })

    const none = { boxd: { events_list: async () => page([]) } }
    expect(await run(cost, at(null, 0), none)).toEqual({ state: { cursor: "cursor-2" } })
  })

  test("the warm recipe rebuilds everywhere and reports each failure, never a build still running", async () => {
    const warm = recipeNamed("boxd-warm-images")
    // The recipe plans, then commits: the fake answers the plan's planId once, and the commit's real envelope
    // `{ output: { input, receipt }, trust }`, and records the input each call was given so the test proves both.
    const planned = (result: unknown) => {
      const calls: { plan?: unknown; commit?: unknown } = {}
      return {
        calls,
        boxd: {
          plan_golden: async (input: unknown) => {
            calls.plan = input
            return { planId: "plan-warm" }
          },
          golden: async (input: unknown) => {
            calls.commit = input
            return { output: { input: { warm: "all", rebuild: true }, receipt: result }, trust: "untrusted" }
          },
        },
      }
    }
    const clean = planned({ images: [{ repo: "a" }, { repo: "b" }], failures: [], building: [] })
    expect(await run(warm, at(null, 0), clean)).toEqual({ state: { built: 2, building: 0, failed: 0 } })
    // The recipe plans the whole warm rebuild, then commits only the planId the plan answered.
    expect(clean.calls.plan).toEqual({ warm: "all", rebuild: true })
    expect(clean.calls.commit).toEqual({ planId: "plan-warm" })

    const building = planned({ images: [{ repo: "a" }], failures: [], building: [{ repo: "b" }] })
    expect(await run(warm, at(null, 0), building)).toEqual({
      state: { built: 1, building: 1, failed: 0 },
      send: { prompt: "building: 1 (the next run joins or starts them)" },
    })

    const failed = planned({ images: [], failures: [{ repo: "a", region: "fra", error: "BUILD_FAILED", message: "the setup script exited 1" }] })
    expect(await run(warm, at(null, 0), failed)).toEqual({
      state: { built: 0, building: 0, failed: 1 },
      send: { prompt: "a (fra): BUILD_FAILED: the setup script exited 1" },
    })
    expect(failed.calls.commit).toEqual({ planId: "plan-warm" })

    // The recipe reads the receipt, not the envelope: a mock that answered the bare receipt would leave `images`
    // undefined and the recipe would throw, as it would against the real handler. This proves the mock discriminates.
    const bare = { boxd: { plan_golden: async () => ({ planId: "plan-warm" }), golden: async () => ({ images: [], failures: [], building: [] }) } }
    await expect(run(warm, at(null, 0), bare)).rejects.toThrow()
  })
})

function doesThrow(work: () => unknown): boolean {
  try {
    work()
    return false
  } catch {
    return true
  }
}
