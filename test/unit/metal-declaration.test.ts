// The metal host reads a package's `metal` declaration to know which engine tools a plugin brings and
// what each may do. The plugin-contract manifest is a different shape, so the declaration is written
// from it here and this test keeps the two in step: one tool for every method, the same name the
// engine gives it, and the skill the plugin ships.
import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

const ROOT = join(import.meta.dir, "..", "..")
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  readonly metal: {
    readonly title: string
    readonly summary: string
    readonly tools: ReadonlyArray<{ readonly name: string; readonly permission: string; readonly effect: string; readonly readOnly: boolean }>
    readonly skills: readonly string[]
  }
  readonly capabilities: { readonly methods: Record<string, { readonly class: string }> }
}

describe("the metal declaration", () => {
  test("names one tool for every method, with the same permission and read-only class", () => {
    const tools = new Map(pkg.metal.tools.map((tool) => [tool.name, tool]))
    for (const [method, value] of Object.entries(pkg.capabilities.methods)) {
      const tool = tools.get(`boxd.${method}`)
      expect(tool, `boxd.${method} is declared`).toBeDefined()
      expect(tool!.permission).toBe(`boxd_${method}`)
      expect(tool!.readOnly).toBe(value.class === "read")
    }
    expect(pkg.metal.tools).toHaveLength(Object.keys(pkg.capabilities.methods).length)
  })

  test("declares the skill it ships, and a title and summary a card can show", () => {
    expect(pkg.metal.skills).toEqual(["boxd-sessions"])
    expect(existsSync(join(ROOT, "skills", "boxd-sessions", "SKILL.md"))).toBe(true)
    expect(pkg.metal.title.length).toBeGreaterThan(0)
    expect(pkg.metal.title.length).toBeLessThanOrEqual(60)
    expect(pkg.metal.summary.length).toBeLessThanOrEqual(120)
  })
})
