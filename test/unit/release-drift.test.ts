// The docs and the source name the releases the package actually runs on: the manifest and `src/constants.ts` agree, no
// page, error next step or guest comment pins an OpenCode release the package does not test, and no page or next step
// names a slash command but the one the plugin registers. The upgrading guide's one mention of the earlier build's
// `/boxd-cleanup` says it is gone, and is the one exception. A release bump edits the manifest and the constants, and
// these tests fail if a page or a comment was left behind.
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { SUPPORTED_HOST, TESTED_HOSTS } from "../../src/constants.js"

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

/**
 * Every slash command form on a page, inside inline code as well as in prose, as a person types it: a `/boxd` at the
 * start of a word, never a path such as `src/x.ts` or a URL's `//boxd`.
 */
const COMMANDS = /(?<![\w./])\/(boxd[a-z-]*)/g

const commandNamesIn = (text: string): string[] => {
  const body = text.replace(/<!--.*?-->/gs, "")
  return [...body.matchAll(COMMANDS)].map((match) => match[1]!)
}

describe("the docs name the tested OpenCode release", () => {
  test("the manifest, the constants and the dev dependencies agree", () => {
    expect(TESTED.length).toBeGreaterThan(0)
    // The constants are what the plugin runs from and the manifest is what the host reads: a bump edits both together.
    expect(TESTED_HOSTS).toEqual(TESTED)
    expect(SUPPORTED_HOST).toBe(HOST_RANGE)
    for (const version of TESTED) {
      for (const dependency of ["@opencode/client", "@opencode/plugin", "@opencode/sdk"]) {
        expect({ dependency, version: pkg.devDependencies[dependency] }).toEqual({ dependency, version })
      }
    }
  })

  test("no page or the README names an OpenCode release the package does not test", () => {
    const stale: string[] = []
    for (const path of ["README.md", ...pagesIn(join(ROOT, "docs")).map((page) => relative(ROOT, page))]) {
      for (const release of releasesIn(read(path))) {
        // A boxd CLI version, a contract version or a plugin version is another number, and the changelog is the
        // release history: only a release inside the host's own minor range in a page is an OpenCode pin.
        if (/^2\.\d+\.\d+$/.test(release) && !TESTED.includes(release)) stale.push(`${path}: ${release}`)
      }
    }
    expect(stale).toEqual([])
  })

  test("the guest helper names the tested release where it pins one", () => {
    const helper = read("guest/guest.py")
    const pins = [/@opencode\/plugin (\d+\.\d+\.\d+)/g, /version must be a release such as (\d+\.\d+\.\d+)/g]
    // The `upgrade` refusal names an example release too, and an example a host may copy is as good as a pin.
    for (const pin of pins) {
      const named = [...helper.matchAll(pin)].map((match) => match[1]!)
      expect(named.length).toBeGreaterThan(0)
      for (const release of named) expect(TESTED).toContain(release)
    }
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
    // The whole file, not a backtick-stripped copy: a `next` in a template literal or a quoted string is still a
    // command a person will read, and `COMMANDS` already ignores a path or a URL.
    const named = commandNamesIn(read("src/errors.ts"))
    expect(named.length).toBeGreaterThan(0)
    expect(named.filter((name) => name !== "boxd")).toEqual([])
  })

  test("no page names a slash command but /boxd, and the pages do name /boxd", () => {
    // The upgrading guide names the earlier build's `/boxd-cleanup` once, to say it is gone.
    const earlier = new Map([["docs/guides/upgrading.md", new Set(["boxd-cleanup"])]])
    const found: string[] = []
    let boxd = 0
    for (const path of ["README.md", ...pagesIn(join(ROOT, "docs")).map((page) => relative(ROOT, page))]) {
      const named = commandNamesIn(read(path))
      boxd += named.filter((name) => name === "boxd").length
      for (const name of named) {
        if (name === "boxd" || earlier.get(path)?.has(name) === true) continue
        found.push(`${path}: /${name}`)
      }
    }
    // A guard that matched nothing would pass whatever a page said.
    expect(boxd).toBeGreaterThan(0)
    expect(found).toEqual([])
  })
})
