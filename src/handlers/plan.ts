/**
 * The preview half of every declared action (contract §8): a read method, `plans: true`, that writes nothing.
 *
 * A preview runs the commit's own input checks, so an input a commit would refuse is refused before anyone confirms it,
 * and it answers the plan the commit runs: the method that commits it, the exact input it will run, and what it will
 * change. The register mints the planId, keeps that answer, and hands it to the commit as `call.plan`; the commit runs
 * only the input the person reviewed.
 *
 * What a preview names is the change, in the words a person reads: the work, its machine, and the effect. It never
 * carries the guest's text, which is data.
 */
import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { ActionSpec } from "./actions.js"

/** The change each action's preview describes, by its commit method. */
const CHANGES: Readonly<Record<string, (input: Readonly<Record<string, unknown>>) => readonly string[]>> = {
  ensure: (input) => [
    `Converge ${named(input)} into a work: create or take its machine oc-<id>, set up its repository and its git identity, and wait for its guest's OpenCode unless wait says otherwise.`,
    "A new machine bills until it is dropped or hibernated, and a golden or warm image is built first when the region and size have none.",
  ],
  submit: (input) => [
    `Copy ${count(input.files, "file")} into the work's tree, then admit ${one(input.text)} on its guest OpenCode in mode ${text(input.mode) ?? "steer"}.`,
    "The guest's model runs it and reaches this machine only through the notice configured in \"notices\".",
  ],
  harvest: (input) => [
    `Export ${named(input)} sessions on its guest, copy ${count(input.files, "path")} back here, and store its git patch and untracked files.`,
    "The last good copy is replaced only once the new one is verified.",
  ],
  sleep: () => ["Hibernate the work's machine: it keeps its disk, memory and session, bills only for disk, and the next submit wakes it."],
  resume: (input) => [
    `Wake ${named(input)} machine, or rebuild it from its recorded image and import its saved transcript when it is gone.`,
    "A rebuild creates a machine, which bills until it is dropped or hibernated.",
  ],
  reassign: (input) => [
    `Rename and relabel ${named(input)} machine to the work ${text(input.to) ?? "the input names"}.`,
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

/** The work an input names, as a person reads it. */
function named(input: Readonly<Record<string, unknown>>): string {
  const workId = input.workId
  if (typeof workId === "string") return `the work ${workId} and `
  if (Array.isArray(input.works)) return `the ${input.works.length} works and their `
  if (typeof input.select === "string") return `every work select "${input.select}" matches and its `
  return "the work and its "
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

/** The preview of one action: its description, its schema and the plan it answers. */
export function previewHandler(spec: ActionSpec): MethodHandler {
  const changes = CHANGES[spec.commit]
  return {
    description: `Preview boxd_${spec.commit}: show what it would change, and write nothing. It answers the plan the commit runs, so pass the planId it answers to boxd_${spec.commit}.`,
    input: spec.input,
    output: { type: "object", additionalProperties: true },
    async run(input) {
      const value = { ...input }
      // The commit's own check, so an input a commit would refuse is refused before anyone confirms it. A method with a
      // list form or a select names its works at commit time, and each item is checked there.
      if (spec.checksSingle !== false) spec.check?.(value)
      return {
        method: spec.commit,
        output: { input: value },
        changes: changes === undefined ? [] : changes(value),
        ...(spec.effect === "spend" ? { cost: "A machine bills by the hour until it is dropped or hibernated." } : {}),
        trust: "untrusted" as const,
      }
    },
  }
}

/** The input a commit runs: the preview's own, which the register kept as `call.plan`. */
export function plannedInput(plan: unknown, method: string): Readonly<Record<string, unknown>> {
  const answer = plan as { readonly method?: unknown; readonly output?: { readonly input?: unknown } } | undefined
  if (answer === undefined || answer.method !== method) {
    throw new Error(`PLAN_INVALID: the plan names no ${method}, so nothing ran. Next step: call plan_${method} and commit the planId it answers.`)
  }
  const input = answer.output?.input
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error(`PLAN_INVALID: the plan carries no input for ${method}, so nothing ran. Next step: call plan_${method} and commit the planId it answers.`)
  }
  return input as Readonly<Record<string, unknown>>
}

/**
 * One commit: the write method, run with the input its own preview showed.
 *
 * The register calls a commit with `{ planId }` and hands the preview's whole answer as `call.plan`, so the write runs
 * only the input the person reviewed, and nothing a caller could change after the confirmation.
 */
export function commitHandler(handler: MethodHandler, method: string): MethodHandler {
  return { ...handler, run: (_input, call) => handler.run(plannedInput(call.plan, method), call) }
}
