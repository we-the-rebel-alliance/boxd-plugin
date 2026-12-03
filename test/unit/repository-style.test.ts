// The repository reads to the organisation's repository style: the README's sections in order, the MkDocs site whose
// nav resolves, the docs dependencies pinned, the docs job that CI needs and the Pages workflow, every relative link
// resolving, and none of the standard's legacy words in prose. A published package named as its identifier in code
// formatting is allowed, so prose() removes inline code before the legacy words are matched.
import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const DOCS = join(ROOT, "docs")

const read = (path: string) => readFileSync(join(ROOT, path), "utf8")
const exists = (path: string) => existsSync(join(ROOT, path))

/** The `run` scripts of a workflow's steps, in order across its jobs. */
function stepScripts(path: string): string[] {
  const workflow = parse(read(path)) as {
    jobs?: Record<string, { steps?: { run?: unknown }[] }>
  }
  return Object.values(workflow.jobs ?? {}).flatMap((job) =>
    (job.steps ?? []).map((step) => (typeof step.run === "string" ? step.run : "")),
  )
}

/** The first step script and trimmed line that match the pattern, with the script's place in the workflow. */
function findLine(path: string, pattern: RegExp): { readonly at: number; readonly line: string } | undefined {
  const scripts = stepScripts(path)
  for (const [at, script] of scripts.entries()) {
    for (const line of script.split("\n")) {
      if (pattern.test(line.trim())) return { at, line: line.trim() }
    }
  }
  return undefined
}

function pagesIn(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return pagesIn(path)
    return entry.name.endsWith(".md") ? [path] : []
  })
}

/** The text outside fenced code blocks, HTML comments and inline code. */
function prose(text: string): string {
  return text.replace(/(```|~~~).*?\1/gs, "").replace(/<!--.*?-->/gs, "").replace(/`[^`\n]*`/g, "")
}

const SECTIONS = ["What it does", "Contract", "Highlights", "30-second start", "Documentation", "Development", "Release", "Licence"]

// The five lines every README's contract holds, each starting with its bold label.
const CONTRACT = ["For", "Not for", "Publishes", "Consumes", "Run by"]

// The standard's legacy words that this repository may name. The old app names are left to the organisation's own
// `scripts/repository-check`, because a plugin is host-neutral and the kit refuses an app name in its code.
const LEGACY: [RegExp, string][] = [
  [/(?<!@)\bjoe-broadhead\/(?:opencode-[a-z0-9-]+|messaging|heyjelly-deploy|[a-z0-9-]+-plugin)\b/, "an old repository path"],
  [/(?<![\w/@])opencode-mem(?:ory)?\b/, "opencode-mem"],
  [/@joe-broadhead\/[a-z0-9-]+/, "a package name outside code"],
  [/\bParley\b/, "Parley"],
  [/\bMneme\b/, "Mneme"],
  [/\b(?:split from|formerly|moved from|renamed from)\b/i, "history"],
  [/#\d+\b/, "an issue or pull-request number"],
  [/\bD\d{3,4}\b/, "a decision number"],
  [/\bADR\b/, "an architecture decision record"],
]

const METADATA = ["README.md", "mkdocs.yml", "AGENTS.md", "CONTRIBUTING.md", "SECURITY.md", "package.json"]

describe("repository style", () => {
  test("the README has the standard's sections, in order", () => {
    const heads = [...prose(read("README.md")).matchAll(/^##\s+(.+)$/gm)].map((match) => match[1].trim())
    const positions = SECTIONS.map((section) => heads.findIndex((head) => head.toLowerCase().startsWith(section.toLowerCase())))
    expect(positions.filter((position) => position < 0)).toEqual([])
    expect([...positions].sort((a, b) => a - b)).toEqual(positions)
    expect(prose(read("README.md")).match(/^#\s+./m)).not.toBeNull()
  })

  test("the README states the contract right after What it does, with its five lines", () => {
    const text = read("README.md").replace(/(```|~~~).*?\1/gs, "").replace(/<!--.*?-->/gs, "")
    const start = text.search(/^##\s+Contract\s*$/m)
    expect(start).toBeGreaterThanOrEqual(0)
    const after = text.slice(start + text.slice(start).indexOf("\n"))
    const end = after.search(/^##\s+/m)
    const body = end < 0 ? after : after.slice(0, end)
    for (const label of CONTRACT) {
      const line = body.match(new RegExp(`^\\s*[-*]\\s+\\*\\*${label}:\\*\\*(.*)$`, "m"))
      expect({ label, found: line !== null }).toEqual({ label, found: true })
      expect({ label, text: line?.[1].trim() ?? "" }).not.toEqual({ label, text: "" })
    }
    const heads = [...prose(read("README.md")).matchAll(/^##\s+(.+)$/gm)].map((match) => match[1].trim())
    expect(heads.indexOf("Contract")).toBe(heads.indexOf("What it does") + 1)
  })

  test("the docs site has the contract page under Reference", () => {
    expect(exists("docs/reference/contract.md")).toBe(true)
    const nav = read("mkdocs.yml").slice(read("mkdocs.yml").indexOf("\nnav:"))
    const reference = nav.slice(nav.indexOf("  - Reference:"), nav.indexOf("  - Development:"))
    expect(reference).toContain("Contract: reference/contract.md")
  })

  test("no legacy word appears in the metadata files or in docs/", () => {
    const texts = METADATA.filter(exists).map((path) => [path, read(path)] as const)
    const docs = pagesIn(DOCS)
      .map((path) => [relative(ROOT, path), readFileSync(path, "utf8")] as const)
      .filter(([path]) => !/(^|\/)(?:decisions|adr|adrs)\//.test(path))
    const found: string[] = []
    for (const [path, text] of [...texts, ...docs]) {
      const body = prose(text)
      for (const [pattern, what] of LEGACY) {
        const match = body.match(pattern)
        if (match) found.push(`${path}: ${what} (${match[0]})`)
      }
    }
    expect(found).toEqual([])
  })

  test("the MkDocs site has the Material theme, a pinned requirements file and a nav that resolves", () => {
    expect(exists("mkdocs.yml")).toBe(true)
    expect(exists("docs/index.md")).toBe(true)
    expect(exists("docs/requirements.txt")).toBe(true)
    expect(read("mkdocs.yml")).toContain("name: material")
    const requirements = read("docs/requirements.txt")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"))
    expect(requirements.length).toBeGreaterThan(0)
    for (const requirement of requirements) expect(requirement).toContain("==")

    const nav = read("mkdocs.yml").slice(read("mkdocs.yml").indexOf("\nnav:"))
    const targets = [...nav.matchAll(/^\s+-\s+[^:\n]+:\s+(\S+\.md)\s*$/gm)].map((match) => match[1])
    expect(targets.length).toBeGreaterThan(0)
    for (const target of targets) expect({ target, exists: exists(join("docs", target)) }).toEqual({ target, exists: true })
  })

  test("CI calls the org's reusable plugin check, keeps the extra gate and ci fails closed", () => {
    const workflow = parse(read(".github/workflows/ci.yml"))
    const plugin = workflow.jobs.plugin
    expect(plugin.uses).toBe(
      "we-the-rebel-alliance/.github/.github/workflows/reusable-plugin-ci.yml@494b0603415be54b4028b4c33e4f64b1a3d98266",
    )
    expect(plugin.with).toEqual({ runner: "boxd-public", install: true })

    const contract = workflow.jobs.contract
    expect(contract["runs-on"]).toBe("boxd-public")
    expect(JSON.stringify(contract.steps)).toContain("node scripts/check.mjs conformance record prover host pack")

    const aggregate = workflow.jobs.ci
    const needs = Array.isArray(aggregate.needs) ? aggregate.needs : [aggregate.needs]
    expect([...needs].sort()).toEqual(["contract", "plugin"])
    // Without this condition a failed needed job skips ci, and a skipped required check passes.
    expect(aggregate.if).toBe("always()")
    const steps = JSON.stringify(aggregate.steps)
    expect(steps).toContain("needs.plugin.result")
    expect(steps).toContain("needs.contract.result")
    expect(steps).toContain("exit 1")

    const triggers = workflow.on as
      | { pull_request?: unknown; push?: { branches?: string[] }; merge_group?: unknown }
      | undefined
    expect(triggers?.pull_request).toBeDefined()
    expect(triggers?.push?.branches).toContain("master")
    expect(triggers?.merge_group).toBeDefined()
    expect(workflow.concurrency.group).toBe("ci-${{ github.workflow }}-${{ github.ref }}")
    expect(workflow.concurrency["cancel-in-progress"]).toBe("${{ github.ref != 'refs/heads/master' }}")
  })

  test("a second workflow publishes the site through the org's reusable workflow", () => {
    const workflow = parse(read(".github/workflows/docs.yml"))
    const pages = workflow.jobs.pages
    expect(pages.uses).toBe(
      "we-the-rebel-alliance/.github/.github/workflows/reusable-docs-publish.yml@494b0603415be54b4028b4c33e4f64b1a3d98266",
    )
    expect(pages.with).toEqual({ runner: "boxd-public" })
    // A job-level permissions block sets every scope it does not name to none, and a called workflow can only
    // narrow its caller's token. reusable-docs-publish.yml declares contents: read, so the caller must grant it.
    expect(pages.permissions).toEqual({ contents: "read", pages: "write", "id-token": "write" })
    const triggers = workflow.on as { push?: { branches?: string[] }; workflow_dispatch?: unknown } | undefined
    expect(triggers?.push?.branches).toContain("master")
    expect(triggers?.workflow_dispatch).toBeDefined()
  })

  test("the Release's SHA256SUMS names bare files, so sha256sum -c passes on a download", () => {
    const write = findLine(".github/workflows/release.yml", /sha256sum\b.*> .*SHA256SUMS\)?$/)
    if (write === undefined) throw new Error("release.yml writes no SHA256SUMS")
    expect(write.line).toBe("(cd release && sha256sum ./*.tgz ./conformance.json > SHA256SUMS)")
    const check = findLine(".github/workflows/release.yml", /sha256sum -c SHA256SUMS\)?$/)
    if (check === undefined) throw new Error("release.yml does not check SHA256SUMS")
    expect(check.line).toBe("(cd release && sha256sum -c SHA256SUMS)")
    expect(check.at).toBeGreaterThan(write.at)

    const directory = mkdtempSync(join(tmpdir(), "release-sums-"))
    const download = mkdtempSync(join(tmpdir(), "release-download-"))
    try {
      mkdirSync(join(directory, "release"))
      writeFileSync(join(directory, "release", "example-0.0.0.tgz"), "the tarball")
      writeFileSync(join(directory, "release", "conformance.json"), "{}\n")
      execFileSync("bash", ["-c", `set -euo pipefail\n${write.line}\n${check.line}`], {
        cwd: directory,
        stdio: "pipe",
      })
      const sums = readFileSync(join(directory, "release", "SHA256SUMS"), "utf8").trim().split("\n")
      expect(sums.length).toBe(2)
      for (const line of sums) {
        const name = line.split(/\s+/).slice(1).join(" ")
        expect(name).toMatch(/^\.\/[^/]+$/)
      }
      for (const file of ["example-0.0.0.tgz", "conformance.json", "SHA256SUMS"]) {
        copyFileSync(join(directory, "release", file), join(download, file))
      }
      execFileSync("sha256sum", ["-c", "SHA256SUMS"], { cwd: download, stdio: "pipe" })
    } finally {
      rmSync(directory, { recursive: true, force: true })
      rmSync(download, { recursive: true, force: true })
    }
  })

  test("every relative link in the README and in docs/ resolves", () => {
    const broken: string[] = []
    for (const path of ["README.md", ...pagesIn(DOCS).map((page) => relative(ROOT, page))]) {
      const text = prose(read(path))
      for (const match of text.matchAll(/\]\(([^)\s]+)\)/g)) {
        const target = match[1]
        if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#")) continue
        const file = target.split("#", 1)[0].split("?", 1)[0]
        if (!file) continue
        const resolved = resolve(ROOT, dirname(path), file)
        if (!existsSync(resolved)) broken.push(`${path}: ${target}`)
        if (path.startsWith("docs/") && (relative(DOCS, resolved).startsWith("..") || relative(DOCS, resolved) === "")) broken.push(`${path}: ${target} leaves docs/`)
      }
    }
    expect(broken).toEqual([])
  })
})
