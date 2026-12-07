/**
 * The one input check for each declared action (contract §8), shared by the preview and the commit.
 *
 * Preview-then-commit is only honest if a commit refuses nothing that its preview accepted: a preview must refuse every
 * input the commit would refuse, before anyone is asked to confirm it or sign a grant. So the check lives here once, and
 * both sides call it: the preview runs it and writes nothing, and the commit runs the same function before it acts.
 *
 * A check validates the input alone. It reads a port only where the commit's own check does (the ensure item's directory
 * is resolved against the laptop's roots, as `parseItem` resolves it), and it never touches a machine, a guest or the
 * ledger: a preview must change nothing.
 */
import { boxdError } from "../errors.js"
import { assertWorkIdInput, listItems, oneOf, optionalBoolean, optionalInteger, optionalString } from "../fleet/sessions-common.js"
import { checkDrop } from "../fleet/drop.js"
import { checkExec } from "../fleet/exec.js"
import { checkHarvest } from "../fleet/harvest.js"
import { checkSubmit } from "../fleet/submit.js"
import { parseItem } from "../fleet/ensure.js"
import { checkGolden } from "../fleet/golden.js"
import { parseReassign } from "../fleet/reassign.js"
import { parseResume } from "../fleet/resume.js"
import { LIST_MAX_ITEMS } from "../ports.js"
import type { FleetServices } from "../services.js"

/** A single-form method's `workId`, as the commit's own item check reads it. */
export const checkWorkId = (input: Readonly<Record<string, unknown>>): string => assertWorkIdInput(input.workId)

/** What every check gets: the services a commit's own check reads, and which form the input names. */
export interface CheckContext {
  readonly services: FleetServices
}

/**
 * The check each action's commit runs on the input alone, before it acts. It throws the commit's own `NAME_INVALID` (or
 * the code its check throws) and answers nothing a preview needs beyond "this input will run".
 *
 * Each entry is the commit's own check, not a copy: `drop`, `exec`, `submit` and `harvest` call the exported `check*`
 * their run calls, `ensure` and `reassign` call `parseItem`, `golden` calls `checkGolden`, and `resume` calls
 * `parseResume`. `submit`, `harvest`, `sleep`, `drop` and `resume` take a `works` list, which `listItems` checks item by
 * item and refuses a duplicate `workId` in.
 */
export type ActionCheck = (input: Readonly<Record<string, unknown>>, context: CheckContext) => Promise<void>

/** The `select` a method takes, so its `select` and `works` rules are checked before anything runs. */
const SELECTS: Readonly<Record<string, readonly string[]>> = {
  ensure: ["orphans", "registry"],
  harvest: ["unsaved-finished", "adopted-idle"],
  sleep: ["idle", "finished"],
  drop: ["saved-finished", "adopted-idle"],
}

/**
 * Exactly one of `workId`, `works` and (where the method has selectors) `select`, with `dryRun` only with `select`, as
 * `selectionOf` reads it. `exec` is a single form: it names one work and takes neither `works` nor `select`.
 */
function selection(commit: string, input: Readonly<Record<string, unknown>>, list: boolean): void {
  const select = input.select
  const selects = SELECTS[commit]
  if (select !== undefined) {
    if (selects === undefined) throw boxdError("NAME_INVALID", `boxd_${commit} takes no select.`, { field: "select" })
    oneOf(select, selects, "select")
  }
  if (input.dryRun !== undefined) {
    if (select === undefined) throw boxdError("NAME_INVALID", "dryRun is taken only with select.", { field: "dryRun" })
    optionalBoolean(input.dryRun, "dryRun")
  }
  if (!list) return
  const named = (["workId", "works", "select"] as const).filter((key) => input[key] !== undefined)
  if (named.length !== 1) {
    const ways = selects === undefined ? "workId or works" : "workId, works or select"
    throw boxdError("NAME_INVALID", `Pass exactly one of ${ways}${named.length ? `, not ${named.join(" and ")}` : ""}.`, { field: named[1] ?? "workId" })
  }
}

/**
 * A `works` list, each item checked by the commit's own check, with a duplicate `workId` refused: `listItems` is the
 * commit's own list reader, so the preview and the commit read a list the same way, including a bare work id where the
 * tool's schema allows the shorthand.
 */
function each(works: unknown, shorthand: boolean, check: (item: Record<string, unknown>, index: number) => unknown): void {
  listItems(works, shorthand, (item) => {
    check(item, 0)
    return item
  })
}

/** Every action's check, keyed by the commit method it previews. */
export const CHECKS: Readonly<Record<string, ActionCheck>> = {
  ensure: async (input, { services }) => {
    selection("ensure", input, true)
    if (input.select !== undefined) return
    if (input.works !== undefined) {
      for (const key of Object.keys(input)) if (key !== "works") throw boxdError("NAME_INVALID", `Pass ${key} inside each item of works, not beside it.`, { field: key })
      if (!Array.isArray(input.works) || input.works.length < 1 || input.works.length > LIST_MAX_ITEMS) {
        throw boxdError("NAME_INVALID", `works must be a list of 1 to ${LIST_MAX_ITEMS} objects with a workId.`, { field: "works" })
      }
      const seen = new Set<string>()
      for (const [index, raw] of input.works.entries()) {
        const item = await parseItem(raw, services, "ready", `works[${index}].`)
        if (seen.has(item.workId)) throw boxdError("NAME_INVALID", `works[${index}].workId "${item.workId}" appears twice; name each work once.`, { field: `works[${index}].workId` })
        seen.add(item.workId)
      }
      return
    }
    await parseItem(input, services, "ready")
  },
  submit: async (input) => {
    selection("submit", input, true)
    // A `select` names its works at commit time, from the registry's match, so there is no item here to check.
    if (input.select !== undefined) return
    if (input.works !== undefined) return each(input.works, false, (raw) => checkSubmit(raw))
    checkSubmit(input)
  },
  harvest: async (input) => {
    selection("harvest", input, true)
    if (input.select !== undefined) return
    if (input.works !== undefined) return each(input.works, true, (raw) => checkHarvest(raw))
    checkHarvest(input)
  },
  sleep: async (input) => {
    selection("sleep", input, true)
    if (input.select !== undefined) return
    if (input.works !== undefined) return each(input.works, true, (raw) => checkWorkId(raw))
    checkWorkId(input)
  },
  resume: async (input) => {
    selection("resume", input, true)
    if (input.select !== undefined) return
    await parseResume(input)
  },
  reassign: async (input, { services }) => {
    selection("reassign", input, false)
    await parseReassign(services, input)
  },
  golden: async (input, { services }) => {
    selection("golden", input, false)
    checkGolden({ options: services.options }, input)
    optionalInteger(input.timeout, "timeout", 1, 3_600)
    optionalString(input.title, "title", 200)
  },
  exec: async (input) => {
    selection("exec", input, false)
    checkExec(input)
  },
  drop: async (input) => {
    selection("drop", input, true)
    if (input.select !== undefined) return
    if (input.works !== undefined) return each(input.works, true, (raw) => checkDrop(raw))
    checkDrop(input)
  },
}

