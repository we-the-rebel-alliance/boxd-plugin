/**
 * The per-action checks a preview runs, and the sentences it answers (contract §8).
 *
 * A preview must refuse every input its commit refuses, before anyone is asked to confirm it, so these checks are the
 * commit's own rules over the input alone: the `select` and list/single rules from `selectionOf`, each item's keys and
 * values, and the combinations a commit refuses outright. A check here is synchronous and touches no port: it validates
 * what it can, and the commit still runs its whole check over the same input.
 *
 * Each `CHANGES` entry names the change in the words a person reads, from the input alone, so a preview never carries
 * the guest's text, which is data.
 */
import { boxdError } from "../errors.js"
import { assertRepo, assertRef, assertSharedMachine, assertWorkLabels } from "../names.js"
import { LIST_MAX_ITEMS, REGIONS, SIZES } from "../ports.js"
import { WORK_PATTERN } from "../call.js"

const WORK_ID = new RegExp(WORK_PATTERN)
const LEDGER = /^[0-9a-f]{10}$/
const SNAPSHOT = /^[a-z0-9][a-z0-9._-]{0,63}$/
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/
const ENV_LIMIT = 64
const EMAIL = /^[^\s@<>]+@[^\s@<>]+$/
const REF = /^[A-Za-z0-9._/-]{1,120}$/
const INPUT = (field: string) => boxdError("NAME_INVALID", `${field} must be true or false.`, { field })
const plain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/** A single-form method's `workId`, which the commit's own item check reads first. */
function workId(value: unknown, field = "workId"): void {
  if (typeof value !== "string" || !WORK_ID.test(value)) throw boxdError("NAME_INVALID", `${field} must be a short lowercase work id: a letter, then up to 24 lowercase letters, digits or hyphens.`, { field })
}

/** True when `value` is a boolean; every input that takes one is checked here, as the commit checks it. */
function boolean(value: unknown, field: string): void {
  if (value !== undefined && typeof value !== "boolean") throw INPUT(field)
}

/** A choice from a closed list, as the commit's `choice` reads it. */
function choice(value: unknown, values: readonly string[], field: string): void {
  if (value !== undefined && (typeof value !== "string" || !values.includes(value))) {
    throw boxdError("NAME_INVALID", `${field} must be one of ${values.map((entry) => `"${entry}"`).join(", ")}.`, { field })
  }
}

/** The keys an item may carry, and none other: the commit refuses an unknown key before anything runs. */
const ENSURE_KEYS = new Set(["workId", "machine", "region", "size", "model", "git", "repo", "ref", "directory", "title", "env", "labels", "wait", "repair", "adopt"])

/** One ensure item's keys and values, as `parseItem` checks them, without the port reads a preview cannot make. */
function ensureItem(raw: unknown, prefix: string): void {
  if (!plain(raw)) throw boxdError("NAME_INVALID", `${prefix || "The input"} must be an object with a workId.`, { field: prefix || "workId" })
  for (const key of Object.keys(raw)) if (!ENSURE_KEYS.has(key)) throw boxdError("NAME_INVALID", `${prefix}${key} is not an input of boxd_ensure.`, { field: `${prefix}${key}` })
  if (typeof raw.workId !== "string" || !WORK_ID.test(raw.workId)) {
    throw boxdError("NAME_INVALID", `${prefix}workId must be a short lowercase work id: a letter, then up to 24 lowercase letters, digits or hyphens.`, { field: `${prefix}workId` })
  }
  if (raw.machine !== undefined) {
    if (typeof raw.machine !== "string") throw boxdError("NAME_INVALID", `${prefix}machine must be a shared machine name.`, { field: `${prefix}machine` })
    assertSharedMachine(raw.machine)
  }
  choice(raw.region, ["auto", ...REGIONS], `${prefix}region`)
  choice(raw.size, SIZES, `${prefix}size`)
  choice(raw.wait, ["ready", "created", "none"], `${prefix}wait`)
  choice(raw.repair, ["reboot"], `${prefix}repair`)
  boolean(raw.adopt, `${prefix}adopt`)
  if (raw.git !== undefined) {
    const git = raw.git
    if (!plain(git) || typeof git.name !== "string" || !git.name.trim() || typeof git.email !== "string" || !EMAIL.test(git.email) || /[\n\r\0]/.test(git.name + git.email)) {
      throw boxdError("NAME_INVALID", `${prefix}git must be { name, email } with a non-empty name and an email address.`, { field: `${prefix}git` })
    }
  }
  if (raw.ref !== undefined && raw.repo === undefined) throw boxdError("NAME_INVALID", `${prefix}ref is taken only with repo.`, { field: `${prefix}ref` })
  if (raw.repo !== undefined) {
    if (typeof raw.repo !== "string") throw boxdError("NAME_INVALID", `${prefix}repo must be an https://github.com/owner/repo URL.`, { field: `${prefix}repo` })
    assertRepo(raw.repo)
    if (raw.ref !== undefined) {
      if (typeof raw.ref !== "string" || !REF.test(raw.ref) || raw.ref.split("/").includes("..")) throw boxdError("NAME_INVALID", `${prefix}ref must be a branch or tag name.`, { field: `${prefix}ref` })
      assertRef(raw.ref)
    }
  }
  if (raw.directory !== undefined && (typeof raw.directory !== "string" || raw.directory === "")) throw boxdError("NAME_INVALID", `${prefix}directory must be a laptop folder.`, { field: `${prefix}directory` })
  if (raw.title !== undefined && (typeof raw.title !== "string" || raw.title.length > 200 || /[\n\r\0]/.test(raw.title))) throw boxdError("NAME_INVALID", `${prefix}title must be one line of at most 200 characters.`, { field: `${prefix}title` })
  if (raw.env !== undefined) {
    if (!Array.isArray(raw.env) || raw.env.length > ENV_LIMIT || !raw.env.every((name) => typeof name === "string" && ENV_NAME.test(name))) {
      throw boxdError("NAME_INVALID", `${prefix}env must be a list of at most ${ENV_LIMIT} variable names, each uppercase letters, digits and underscores, such as "GH_TOKEN".`, { field: `${prefix}env` })
    }
    if (raw.env.includes("OPENCODE_PASSWORD")) throw boxdError("NAME_INVALID", `${prefix}env cannot declare OPENCODE_PASSWORD: the guest sets it.`, { field: `${prefix}env` })
  }
  if (raw.labels !== undefined) assertWorkLabels(raw.labels, `${prefix}labels`)
}

/** A list form's `works`, each item checked, and no id twice: the commit refuses that before anything bills. */
function ensureWorks(works: unknown): void {
  if (!Array.isArray(works) || works.length < 1 || works.length > LIST_MAX_ITEMS) throw boxdError("NAME_INVALID", `works must be a list of 1 to ${LIST_MAX_ITEMS} objects with a workId.`, { field: "works" })
  const seen = new Set<string>()
  works.forEach((raw, index) => {
    ensureItem(raw, `works[${index}].`)
    const id = (raw as Record<string, unknown>).workId as string
    if (seen.has(id)) throw boxdError("NAME_INVALID", `works[${index}].workId "${id}" appears twice; name each work once.`, { field: `works[${index}].workId` })
    seen.add(id)
  })
}

/** `select`, `ledger`, `workIds` and `limit`, which only one select takes, as `runEnsure` refuses them. */
function ensureSelect(input: Readonly<Record<string, unknown>>): void {
  if (input.select === "registry") {
    if (input.workIds !== undefined || input.limit !== undefined) throw boxdError("NAME_INVALID", `${input.workIds !== undefined ? "workIds" : "limit"} is taken only with select: "orphans".`, { field: input.workIds !== undefined ? "workIds" : "limit" })
    if (input.ledger !== undefined && (typeof input.ledger !== "string" || !LEDGER.test(input.ledger))) throw boxdError("NAME_INVALID", 'ledger must be a ledger id: ten lowercase hex digits, such as "0123456789".', { field: "ledger" })
    return
  }
  if (input.select !== "orphans") throw boxdError("NAME_INVALID", 'select must be "orphans" or "registry".', { field: "select" })
  if (input.ledger !== undefined) throw boxdError("NAME_INVALID", 'ledger is taken only with select: "registry".', { field: "ledger" })
  const named = input.workIds
  if (named !== undefined && (!Array.isArray(named) || named.length < 1 || named.length > LIST_MAX_ITEMS || named.some((id) => typeof id !== "string" || !WORK_ID.test(id)))) {
    throw boxdError("NAME_INVALID", `workIds must be a list of 1 to ${LIST_MAX_ITEMS} work ids, each a short lowercase id such as "review-api".`, { field: "workIds" })
  }
  if (named !== undefined) {
    const seen = new Set<string>()
    for (const id of named as string[]) {
      if (seen.has(id)) throw boxdError("NAME_INVALID", `workIds names "${id}" twice; name each work once.`, { field: "workIds" })
      seen.add(id)
    }
  }
  if (input.limit !== undefined && (typeof input.limit !== "number" || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > LIST_MAX_ITEMS)) {
    throw boxdError("NAME_INVALID", `limit must be a whole number from 1 to ${LIST_MAX_ITEMS}.`, { field: "limit" })
  }
}

/** The checks a preview runs, by the commit it previews: the commit's own rules over the input alone. */
export const PREVIEW_CHECK: Readonly<Record<string, (input: Readonly<Record<string, unknown>>) => void>> = {
  ensure: (input) => {
    if (input.select !== undefined) return ensureSelect(input)
    if (input.workIds !== undefined || input.limit !== undefined) throw boxdError("NAME_INVALID", `${input.workIds !== undefined ? "workIds" : "limit"} is taken only with select: "orphans".`, { field: input.workIds !== undefined ? "workIds" : "limit" })
    if (input.works !== undefined) {
      for (const key of Object.keys(input)) if (key !== "works") throw boxdError("NAME_INVALID", `Pass ${key} inside each item of works, not beside it.`, { field: key })
      return ensureWorks(input.works)
    }
    ensureItem(input, "")
  },
  submit: (input) => {
    const item = (raw: unknown, prefix: string) => {
      if (!plain(raw)) throw boxdError("NAME_INVALID", `${prefix} must be an object with a workId and text.`, { field: `${prefix}workId` })
      if (typeof raw.text !== "string" || raw.text.trim() === "") throw boxdError("NAME_INVALID", `${prefix}text must be the prompt, a non-empty string.`, { field: `${prefix}text` })
    }
    if (input.works !== undefined) {
      if (!Array.isArray(input.works)) throw boxdError("NAME_INVALID", "works must be a list of 1 to 300 objects.", { field: "works" })
      input.works.forEach((raw, index) => {
        item(typeof raw === "string" ? { workId: raw } : raw, `works[${index}].`)
      })
      return
    }
    if (input.text !== undefined && (typeof input.text !== "string" || input.text.trim() === "")) throw boxdError("NAME_INVALID", "text must be the prompt, a non-empty string.", { field: "text" })
    choice(input.mode, ["steer", "queue", "interrupt"], "mode")
    if (input.notify !== undefined && typeof input.notify !== "boolean" && !(typeof input.notify === "string" && /^ses_[A-Za-z0-9_-]{1,80}$/.test(input.notify))) {
      throw boxdError("NAME_INVALID", "notify must be true, false or a session id (ses_...).", { field: "notify" })
    }
  },
  harvest: (input) => {
    const files = (value: unknown, field: string) => {
      if (value === undefined) return
      if (!Array.isArray(value) || !value.every((path) => typeof path === "string" && !path.startsWith("/") && !path.split("/").includes(".."))) {
        throw boxdError("NAME_INVALID", `${field} must be a list of paths inside the work tree: relative, with no "..".`, { field })
      }
      if (new Set(value as string[]).size !== (value as string[]).length) throw boxdError("NAME_INVALID", `${field} names a path twice.`, { field })
    }
    if (input.works !== undefined) {
      if (!Array.isArray(input.works)) throw boxdError("NAME_INVALID", "works must be a list of 1 to 300 objects.", { field: "works" })
      input.works.forEach((raw, index) => {
        const value = typeof raw === "string" ? { workId: raw } : raw
        if (!plain(value)) throw boxdError("NAME_INVALID", `works[${index}] must be an object with a workId.`, { field: `works[${index}].workId` })
        files(value.files, `works[${index}].files`)
      })
      return
    }
    files(input.files, "files")
    boolean(input.partial, "partial")
  },
  resume: (input) => {
    if (input.works === undefined && input.select === undefined) workId(input.workId)
    if (Array.isArray(input.works)) {
      const ids = input.works.map((item) => (typeof item === "string" ? item : plain(item) ? item.workId : undefined))
      const duplicate = ids.findIndex((id, index) => id !== undefined && ids.indexOf(id) !== index)
      if (duplicate !== -1) throw boxdError("NAME_INVALID", `works[${duplicate}] "${String(ids[duplicate])}" appears twice; name each work once.`, { field: `works[${duplicate}]` })
    }
  },
  reassign: (input) => {
    for (const key of Object.keys(input)) if (!["from", "to", "directory", "repo", "ref", "model", "git", "title"].includes(key)) throw boxdError("NAME_INVALID", `${key} is not an input of boxd_reassign.`, { field: key })
    for (const key of ["from", "to"] as const) {
      if (typeof input[key] !== "string" || !WORK_ID.test(input[key] as string)) throw boxdError("NAME_INVALID", `${key} must be a short lowercase work id.`, { field: key })
    }
    if (input.from === input.to) throw boxdError("NAME_INVALID", "from and to must be two different work ids.", { field: "to" })
    if (input.ref !== undefined && input.repo === undefined) throw boxdError("NAME_INVALID", "ref is taken only with repo.", { field: "ref" })
    if (input.repo !== undefined) {
      if (typeof input.repo !== "string") throw boxdError("NAME_INVALID", "repo must be an https://github.com/owner/repo URL.", { field: "repo" })
      assertRepo(input.repo)
      if (input.ref !== undefined) assertRef(input.ref as string)
    }
    if (input.git !== undefined) {
      const git = input.git
      if (!plain(git) || typeof git.name !== "string" || !git.name.trim() || typeof git.email !== "string" || !EMAIL.test(git.email)) {
        throw boxdError("NAME_INVALID", "git must be { name, email } with a non-empty name and an email address.", { field: "git" })
      }
    }
    if (input.directory !== undefined && (typeof input.directory !== "string" || input.directory === "")) throw boxdError("NAME_INVALID", "directory must be a laptop folder.", { field: "directory" })
  },
  golden: (input) => {
    choice(input.region, [...REGIONS, "all"], "region")
    choice(input.size, SIZES, "size")
    if (input.from !== undefined && (typeof input.from !== "string" || (input.from !== "stock" && !SNAPSHOT.test(input.from)))) throw boxdError("NAME_INVALID", 'from must be "stock" or a boxd snapshot name.', { field: "from" })
    boolean(input.rebuild, "rebuild")
    boolean(input.prune, "prune")
    const warm = input.warm !== undefined
    const prune = input.prune === true
    if (warm) {
      if (input.warm !== "all") throw boxdError("NAME_INVALID", 'warm must be "all".', { field: "warm" })
      if (input.repo !== undefined) throw boxdError("NAME_INVALID", 'a warm rebuild takes no repo: it covers every repository in the plugin option "warm".', { field: "warm" })
      if (prune) throw boxdError("NAME_INVALID", 'prune removes images by name; it cannot be combined with "warm".', { field: "warm" })
      if (input.region !== undefined && input.region !== "all") throw boxdError("NAME_INVALID", 'a warm rebuild covers every region the plugin option "regions" allows, so "region" cannot name one.', { field: "warm" })
      if (input.size !== undefined) throw boxdError("NAME_INVALID", 'a warm rebuild uses the plugin option "size", so "size" cannot be passed.', { field: "warm" })
      if (input.from !== undefined) throw boxdError("NAME_INVALID", 'a warm rebuild starts from its version\'s golden image, so "from" cannot be passed.', { field: "warm" })
    }
    if (input.repo !== undefined) {
      if (typeof input.repo !== "string") throw boxdError("NAME_INVALID", "repo must be an https://github.com/owner/repo URL listed in the plugin option \"warm\".", { field: "repo" })
      assertRepo(input.repo)
      if (prune) throw boxdError("NAME_INVALID", 'prune removes golden images by name; it cannot be combined with "repo".', { field: "repo" })
      if (input.from !== undefined) throw boxdError("NAME_INVALID", 'a warm image starts from its OpenCode version\'s golden image, so "from" cannot be combined with "repo".', { field: "repo" })
    }
  },
  exec: (input) => {
    // `exec` is a single form: it names one work and takes no `works` or `select`.
    workId(input.workId)
    const command = input.command
    if (!Array.isArray(command) || command.length === 0 || !command.every((arg) => typeof arg === "string") || command[0] === "") {
      throw boxdError("NAME_INVALID", 'command must be a list of strings, the command first, such as ["git", "status"].', { field: "command" })
    }
    if (command.some((arg: string) => arg.includes("\u0000"))) throw boxdError("NAME_INVALID", "command must not hold a NUL character.", { field: "command" })
    if (input.timeout !== undefined && (typeof input.timeout !== "number" || !Number.isInteger(input.timeout) || input.timeout < 1 || input.timeout > 600)) throw boxdError("NAME_INVALID", "timeout must be a whole number from 1 to 600.", { field: "timeout" })
    boolean(input.wake, "wake")
  },
  drop: (input) => {
    if (input.works === undefined && input.select === undefined) workId(input.workId)
    boolean(input.confirmGone, "confirmGone")
  },
  sleep: (input) => {
    if (input.works === undefined && input.select === undefined) workId(input.workId)
  },
}

/** The change each action's preview describes, by its commit method. */
export const CHANGES: Readonly<Record<string, (input: Readonly<Record<string, unknown>>) => readonly string[]>> = {
  ensure: (input) => [
    `Converge ${named(input)} into a work: create or take its machine oc-<id>, set up its repository and its git identity, and wait for its guest's OpenCode unless wait says otherwise.`,
    "A new machine bills until it is dropped or hibernated, and a golden or warm image is built first when the region and size have none.",
  ],
  submit: (input) => [
    `Copy ${count(input.files, "file")} into the tree, then admit ${one(input.text)} on ${named(input)} guest OpenCode in mode ${text(input.mode) ?? "steer"}.`,
    "The guest's model runs it and reaches this machine only through the notice configured in \"notices\".",
  ],
  harvest: (input) => [
    `Export ${named(input)} sessions, copy ${count(input.files, "path")} back here, and store its git patch and untracked files.`,
    "The last good copy is replaced only once the new one is verified.",
  ],
  sleep: (input) => [`Hibernate ${named(input)} machine: it keeps its disk, memory and session, bills only for disk, and the next submit wakes it.`],
  resume: (input) => [
    `Wake ${named(input)} machine, or rebuild it from its recorded image and import its saved transcript when it is gone.`,
    "A rebuild creates a machine, which bills until it is dropped or hibernated.",
  ],
  reassign: (input) => [
    `Rename and relabel the machine of the work ${text(input.from) ?? "the input names"} to the work ${text(input.to) ?? "the input names"}.`,
    "The rename reboots the machine, and it is refused unless the work has no session, no uploaded files and a clean tree.",
  ],
  golden: (input) => [
    `Build, save, prune or list golden and warm images${input.repo === undefined ? "" : ` for ${text(input.repo)}`}${input.region === undefined ? "" : ` in ${text(input.region)}`}${input.size === undefined ? "" : ` at ${text(input.size)}`}.`,
    "A build runs on a short-lived builder machine, which bills until it is removed, and never saves a work's machine.",
  ],
  exec: (input) => [
    `Run ${command(input.command)} on ${named(input)} machine and return the exit code and its output.`,
    "It asks even at access all, and it refuses a hibernated machine unless wake is true.",
  ],
  drop: (input) => [
    `Destroy ${named(input)} machine and close the work.`,
    "Every commit, path and session mark must already be saved or pushed, or the call refuses; once dropped the machine is gone.",
  ],
}

/** The work an input names, as a person reads it: "the work review-api", "the 3 works", "every work select reads". */
function named(input: Readonly<Record<string, unknown>>): string {
  const workId = input.workId
  if (typeof workId === "string") return `the work ${workId}`
  if (Array.isArray(input.works)) {
    const count = input.works.length
    if (count === 1) {
      const only = input.works[0]
      const id = typeof only === "string" ? only : plain(only) && typeof only.workId === "string" ? only.workId : undefined
      return id === undefined ? "the work" : `the work ${id}`
    }
    return `the ${count} works`
  }
  if (typeof input.select === "string") return `every work select "${input.select}" matches`
  return "the work"
}

/** `the 3 files`, or `no files`, as a person reads it. */
function count(value: unknown, what: string): string {
  const length = Array.isArray(value) ? value.length : 0
  return `${length} ${what}${length === 1 ? "" : "s"}`
}

/** A prompt or a selection, cut to one line and quoted, never the guest's text. */
function one(value: unknown): string {
  if (typeof value !== "string") return "the prompt"
  const line = value.split("\n")[0]?.trim() ?? ""
  return line === "" ? "the prompt" : `the prompt "${line.length > 60 ? `${line.slice(0, 60)}...` : line}"`
}

/** An input value as one line, or undefined. */
function text(value: unknown): string | undefined {
  return typeof value === "string" ? value.split("\n")[0] : undefined
}

/** A command as a person reads it: its argv, quoted. */
function command(value: unknown): string {
  return Array.isArray(value) && value.every((part) => typeof part === "string") ? `\`${value.join(" ")}\`` : "the command"
}
