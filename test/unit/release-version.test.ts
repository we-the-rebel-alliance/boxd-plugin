// The release carries one version wherever a consumer reads it: package.json and its lock, the recorded status answer
// the conformance fixture holds, and every install line in the README and docs that names a tag. A release prep edits
// them together, so a missed line fails here rather than at an install.
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const read = (path: string) => readFileSync(join(ROOT, path), "utf8")

const pkg = JSON.parse(read("package.json")) as { version: string }
const lock = JSON.parse(read("package-lock.json")) as { version: string; packages: Record<string, { version?: string }> }
const fixture = JSON.parse(read("fixtures/conformance.json")) as { events: { status: { version: string } } }

function pagesIn(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return pagesIn(path)
    return entry.name.endsWith(".md") ? [path] : []
  })
}

describe("the release version", () => {
  test("is the package's in the lock file and in the recorded status answer", () => {
    expect(lock.version).toBe(pkg.version)
    expect(lock.packages[""]?.version).toBe(pkg.version)
    expect(fixture.events.status.version).toBe(pkg.version)
  })

  test("is the tag every install line in the README and docs names", () => {
    const tag = `v${pkg.version}`
    const stale: string[] = []
    for (const path of ["README.md", ...pagesIn(join(ROOT, "docs")).map((page) => relative(ROOT, page))]) {
      for (const match of read(path).matchAll(/github:we-the-rebel-alliance\/boxd-plugin#((?:beta-)?v\d+\.\d+\.\d+(?:-beta(?:\.\d+)?)?)/g)) {
        if (match[1] !== tag) stale.push(`${path}: ${match[0]}`)
      }
    }
    expect(stale).toEqual([])
  })
})
