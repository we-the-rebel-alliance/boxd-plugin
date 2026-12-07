#!/usr/bin/env node
// The brand guard (principle 4.5): a plugin names no product of ours.
//
// The plugin is host-neutral: it runs on any OpenCode host, for any deployment, and nothing it ships names the products
// built on it. This check reads every tracked file and every file not yet added, and fails on one occurrence of a
// product name, in any case. It reads the paths too: a file named after a product names it just as plainly as a line of
// code.
//
// The names are assembled from fragments, so this file holds none of them and needs no exemption of its own.
//
// The first two names are matched without a word boundary before them, so a compound such as a joined two-word host or
// an old repository path is caught as well as the bare word. The third is matched on non-alphanumeric edges only, so an
// ordinary English word that merely contains the same letters, such as "prune", still passes.
//
//   scripts/check-brand.mjs              check the tree
//   scripts/check-brand.mjs --self-test  prove a planted name, a name in a comment, a compound and the clean word behave
//                                        as the rule says, then remove the plants

import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const first = "jel" + "ly"
const second = "to" + "qan"
const third = "ru" + "ne"
// The first two are banned anywhere, substrings included, so a compound name is caught. The third only on a word edge.
const PATTERN = new RegExp(`(${first}[A-Za-z0-9._+-]*)|(${second}[A-Za-z0-9._+-]*)|(?<![A-Za-z0-9])${third}(?![A-Za-z0-9])`, "gi")

// A lockfile records what shipped, and the bundle carries whatever the contract's own modules carry: the
// organisation's own check reads `dist/` as built output too. Every other file, the changelog included, is scanned
// (boxd-plugin#274 invariant 5 names the changelog).
const SKIP = new Set(["package-lock.json", "bun.lockb"])
const SKIP_DIRS = new Set(["node_modules", "dist", "site", ".venv", ".git"])

/** Every finding in one file's text and path, as `{ path, what, where }`. */
export function scan(path, text) {
  const findings = []
  for (const match of path.matchAll(PATTERN)) findings.push({ path, what: match[0], where: "its path" })
  text.split("\n").forEach((line, index) => {
    for (const match of line.matchAll(PATTERN)) findings.push({ path, what: match[0], where: `line ${index + 1}` })
  })
  return findings
}

/** Every finding in the repository at `root`, from the files git tracks and the ones it does not yet track. */
export function guard(root) {
  const tracked = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter((path) => path !== "")
  const findings = []
  for (const path of tracked) {
    if (SKIP.has(path.split("/").pop() ?? "")) continue
    if (path.split("/").some((part) => SKIP_DIRS.has(part))) continue
    let text
    try {
      text = readFileSync(join(root, path), "utf8")
    } catch {
      findings.push(...scan(path, ""))
      continue
    }
    findings.push(...scan(path, text))
  }
  return findings
}

/** Plant each case the rule names, prove the guard answers it, and remove the plants. */
function selfTest(root) {
  const directory = join(root, "brand-selftest")
  const cases = [
    { name: "a planted name", file: "planted.ts", text: `export const ${first}Name = 1\n`, caught: true },
    { name: "a name in a comment", file: "comment.md", text: `A sentence about ${second}.\n`, caught: true },
    { name: "a compound name", file: "compound.txt", text: `hey${first}-deploy\n`, caught: true },
    { name: "a name in a path", file: `${first}-config.json`, text: "{}\n", caught: true },
    { name: "the third name, standing alone", file: "third.ts", text: `A sentence about ${third}.\n`, caught: true },
    { name: "a word that contains the third name", file: "clean.ts", text: "const pruned = 1\n", caught: false },
    { name: "a clean file", file: "clean.md", text: "Nothing to see here.\n", caught: false },
  ]
  const problems = []
  try {
    mkdirSync(directory, { recursive: true })
    for (const item of cases) {
      const path = join(directory, item.file)
      writeFileSync(path, item.text)
      const caught = scan(join("brand-selftest", item.file), item.text).length > 0
      if (caught !== item.caught) problems.push(`--self-test: ${item.name} was ${caught ? "caught" : "not caught"}, and it should ${item.caught ? "" : "not "}be`)
      rmSync(path)
    }
    // The guard itself, over the same plants, so `--self-test` proves `guard(root)`'s own `git ls-files` and skips: a
    // plant at the root is caught, and one under a skipped directory (dist) is not.
    const land = join(directory, "land.ts")
    const inside = join(directory, "dist", "land.ts")
    writeFileSync(land, `export const planted = ${JSON.stringify(`${first}Name`)}\n`)
    mkdirSync(join(directory, "dist"), { recursive: true })
    writeFileSync(inside, `export const skipped = ${JSON.stringify(`${first}Name`)}\n`)
    const caughtPaths = guard(root).map((finding) => finding.path)
    if (!caughtPaths.some((path) => path.endsWith("brand-selftest/land.ts"))) problems.push("--self-test: guard(root) did not catch a plant git sees")
    if (caughtPaths.some((path) => path.includes("brand-selftest/dist/"))) problems.push("--self-test: guard(root) caught a plant under a skipped directory")
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem)
    process.exit(1)
  }
  console.log(`brand: self-test ok (${cases.length} cases, and guard(root) itself)`)
}

const root = process.cwd()
if (process.argv.includes("--self-test")) selfTest(root)
else {
  const findings = guard(root)
  for (const finding of findings) console.error(`${finding.path}: \`${finding.what}\`, a product name this repository carries in ${finding.where}`)
  if (findings.length > 0) {
    console.error(`\nbrand: ${findings.length} finding${findings.length === 1 ? "" : "s"}: a plugin is host-neutral and names no product of ours`)
    process.exit(1)
  }
  console.log("brand: ok")
}
