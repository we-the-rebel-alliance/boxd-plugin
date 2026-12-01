// The development tree carries no release inside a published advisory. One dependency pins an affected release
// exactly, so package.json holds the whole tree past it with an override, and a regeneration that drops the override
// puts the affected release back. Both are checked here: the lockfile at every depth, and the override that keeps it
// there. An advisory is never ignored or allow-listed.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))

type Release = readonly [number, number, number]

type Advisory = {
  readonly id: string
  readonly name: string
  /** The first release the advisory covers. */
  readonly from: Release
  /** The first release that leaves it. */
  readonly fixed: Release
}

// Each line names an advisory, the package it covers and the range it covers. A new advisory adds a line and nothing
// else: the lockfile must resolve nothing inside the range, and an override must not put a covered release back.
const ADVISORIES: Advisory[] = [
  {
    id: "GHSA-ghv9-86vm-4v8m",
    name: "cross-spawn",
    // CVE-2026-137199: a batch file cross-spawn starts on Windows can carry a command of its own.
    from: [7, 0, 0],
    fixed: [7, 1, 0],
  },
]

const readJson = (path: string) => JSON.parse(readFileSync(join(ROOT, path), "utf8")) as unknown

const lock = readJson("package-lock.json") as { packages: Record<string, { version?: string }> }
const manifest = readJson("package.json") as { overrides?: Record<string, string> }

function release(text: string): Release | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(text)
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])]
}

function compare(left: Release, right: Release): number {
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2]
}

/** Every place the lockfile resolves a package, at the top level or under another package. */
function resolved(name: string): { path: string; version: string }[] {
  return Object.entries(lock.packages)
    .filter(([path]) => path !== "" && path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length) === name)
    .map(([path, entry]) => ({ path, version: entry.version ?? "" }))
}

describe("the lockfile is past every published advisory", () => {
  for (const advisory of ADVISORIES) {
    test(`${advisory.name} resolves nothing in ${advisory.id}`, () => {
      const places = resolved(advisory.name)
      expect(places.length).toBeGreaterThan(0)
      const covered = places.filter(({ version }) => {
        const found = release(version)
        return found === undefined || (compare(found, advisory.from) >= 0 && compare(found, advisory.fixed) < 0)
      })
      expect(covered).toEqual([])
    })

    test(`the override holds ${advisory.name} past ${advisory.id}`, () => {
      const override = manifest.overrides?.[advisory.name]
      expect(override).toBeDefined()
      const found = release(override ?? "")
      if (found === undefined) throw new Error(`the override of ${advisory.name} is not a release: ${String(override)}`)
      expect({ name: advisory.name, override, past: compare(found, advisory.fixed) >= 0 }).toEqual({
        name: advisory.name,
        override,
        past: true,
      })
    })
  }
})
