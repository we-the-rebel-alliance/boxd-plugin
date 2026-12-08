// The docs and the source name the releases the package actually runs on: no page, error next step or guest comment
// pins an OpenCode release other than the ones `package.json` declares, and every `/boxd` command a next step sends a
// person to is the one command the plugin registers. A release bump edits the manifest and the constants, and these
// tests fail if a page or a comment was left behind.
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const read = (path: string) => readFileSync(join(ROOT, path), "utf8")

const pkg = JSON.parse(read("package.json")) as {
  devDependencies: Record<string, string>
  capabilities: { plugin: { host: { opencode: string; tested: string[] } } }
}
const HOST_RANGE: string = pkg.capabilities.plugin.host.opencode
const TESTED: readonly string[] = pkg.capabilities.plugin.host.tested

function pagesIn(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return pagesIn(path)
    return entry.name.endsWith(".md") ? [path] : []
  })
}

/** Every release the page names, outside fenced blocks and inline code: `2.4.1` in prose, not `>=2.4.1 <2.5.0`. */
function releasesIn(text: string): string[] {
  const prose = text.replace(/(```|~~~).*?\1/gs, "").replace(/<!--.*?-->/gs, "").replace(/`[^`\n]*`/g, "")
  return [...prose.matchAll(/\b(\d+\.\d+\.\d+)\b/g)].map((match) => match[1]!)
}

describe("the docs name the tested OpenCode release", () => {
  test("the manifest, the constants and the dev dependencies agree", () => {
    expect(TESTED.length).toBeGreaterThan(0)
    for (const version of TESTED) expect(pkg.devDependencies["@opencode/plugin"]).toBe(version)
    expect(HOST_RANGE).toBe(">=2.4.1 <2.5.0")
  })

  test("no page or the README names an OpenCode release the package does not test, apart from its own history", () => {
    // The upgrading guide and the switchover guide describe the build a host is leaving behind, and the changelog is
    // the release history: a release there is what happened, not what this build runs on.
    const history = new Set(["docs/guides/upgrading.md", "docs/guides/switchover.md", "CHANGELOG.md"])
    const stale: string[] = []
    for (const path of ["README.md", ...pagesIn(join(ROOT, "docs")).map((page) => relative(ROOT, page))]) {
      if (history.has(path)) continue
      for (const release of releasesIn(read(path))) {
        // A boxd CLI version, a contract version or a plugin version is another number: only a release inside the
        // host's own minor range is an OpenCode pin.
        if (/^2\.4\.\d+$/.test(release) && !TESTED.includes(release)) stale.push(`${path}: ${release}`)
      }
    }
    expect(stale).toEqual([])
  })

  test("the guest helper's comment names the tested release", () => {
    const helper = read("guest/guest.py")
    const named = [...helper.matchAll(/@opencode\/plugin (\d+\.\d+\.\d+)/g)].map((match) => match[1]!)
    expect(named.length).toBeGreaterThan(0)
    for (const release of named) expect(TESTED).toContain(release)
  })
})

describe("every next step names the command the plugin registers", () => {
  test("the plugin registers exactly one command, /boxd", () => {
    const command = read("src/constants.ts").match(/COMMAND_STEM = "([^"]+)"/)?.[1]
    expect(command).toBe("boxd")
    const registered = read("src/status.ts").match(/name: COMMAND_STEM/g) ?? []
    expect(registered.length).toBe(1)
  })

  test("no error's next step sends a person to a slash command the plugin does not register", () => {
    // Only the command form: a slash at the start of a word, as a person types it, never a path such as `src/x.ts`.
    const named = [...read("src/errors.ts").matchAll(/(?<![\w./])\/(boxd[a-z-]*)/g)].map((match) => match[1]!)
    expect(named.length).toBeGreaterThan(0)
    expect(named.filter((name) => name !== "boxd")).toEqual([])
  })

  test("a page names no slash command but /boxd", () => {
    const found: string[] = []
    for (const path of ["README.md", ...pagesIn(join(ROOT, "docs")).map((page) => relative(ROOT, page))]) {
      const text = read(path).replace(/<!--.*?-->/gs, "")
      for (const match of text.matchAll(/(?<=\s)\/(boxd[a-z-]*)/g)) {
        if (match[1] !== "boxd") found.push(`${path}: /${match[1]}`)
      }
    }
    expect(found).toEqual([])
  })
})
