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
// The two words are banned at a word edge, where an edge is start or end of line, or any byte that is not a letter or
// a digit, so an ordinary English word that merely contains the same letters still passes.

import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"

const first = "jel" + "ly"
const second = "to" + "qan"
const NAMES = [first, second]
const EDGE = "(?<![A-Za-z0-9])"
const TAIL = "(?![A-Za-z0-9])"
const PATTERN = new RegExp(`(${EDGE}(?:${NAMES.join("|")})[A-Za-z0-9._+-]*${TAIL})|(${EDGE}(?:${NAMES.join("|")})${TAIL})`, "gi")

// History and built output keep the words they were written with; a lockfile records what shipped.
const SKIP = new Set(["CHANGELOG.md", "package-lock.json", "bun.lockb"])
// Built output is not source: the bundle carries whatever the contract's own modules carry, and the organisation's
// check reads `dist/` as built output too.
const SKIP_DIRS = new Set(["node_modules", "dist", "site", ".venv", ".git"])

const tracked = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" })
  .split("\n")
  .filter((path) => path !== "")

const findings = []
for (const path of tracked) {
  if (SKIP.has(path.split("/").pop() ?? "")) continue
  if (path.split("/").some((part) => SKIP_DIRS.has(part))) continue
  for (const match of path.matchAll(PATTERN)) findings.push({ path, what: match[0], where: "its path" })
  let text
  try {
    text = readFileSync(path, "utf8")
  } catch {
    continue
  }
  text.split("\n").forEach((line, index) => {
    for (const match of line.matchAll(PATTERN)) findings.push({ path, what: match[0], where: `line ${index + 1}` })
  })
}

for (const finding of findings) console.error(`${finding.path}: \`${finding.what}\`, a product name this repository carries in ${finding.where}`)
if (findings.length > 0) {
  console.error(`\nbrand: ${findings.length} finding${findings.length === 1 ? "" : "s"}: a plugin is host-neutral and names no product of ours`)
  process.exit(1)
}
console.log("brand: ok")
