/**
 * The nine declared actions: one preview and one commit for each write the plugin offers (contract §8).
 *
 * Every write-capable tool is a declared action, so a person can offer it from an app: the preview is a `plans: true`
 * read that writes nothing and answers what the change would do, and the write method commits exactly that plan. A
 * preview validates its input with the same `select` rules and item checks the commit runs, so an input a commit would
 * refuse is refused before anyone is asked to confirm it, and the commit runs only what the preview showed.
 *
 * The effects are the contract's four: `boxd.ensure`, `boxd.resume` and `boxd.golden` spend money because they may
 * create, resize or reboot a machine and a builder; `boxd.exec` and `boxd.reassign` reach more than this machine;
 * `boxd.drop` is irreversible because the machine is gone; the rest are local.
 *
 * Each `input` is the commit's own schema, so a client validates a call and renders its fields before the plan runs;
 * `titled` gives every property, at every depth, the `title` invariant 4 asks for.
 */
import type { JsonSchema } from "@we-the-rebel-alliance/plugin-contract/manifest"
import {
  DROP_INPUT,
  ENSURE_INPUT,
  EXEC_INPUT,
  GOLDEN_INPUT,
  HARVEST_INPUT,
  REASSIGN_INPUT,
  RESUME_INPUT,
  SLEEP_INPUT,
  SUBMIT_INPUT,
  titled,
} from "./schemas.js"

/** One declared action: its id, its effect, the two methods, and the schemas both doors check. */
export interface ActionSpec {
  readonly id: string
  readonly effect: "local" | "notify" | "spend" | "irreversible"
  readonly preview: string
  readonly commit: string
  readonly input: JsonSchema
  readonly output: JsonSchema
}

/**
 * What an action's `output` is, and what both halves of it answer under `output`: the exact input that runs, and, on
 * the commit, the write's own receipt.
 *
 * §8 gives a preview `{ method, output, changes?, cost?, trust }` and a commit `{ output, trust }`, and a host's `act`
 * checks each answer's `output` against this one schema, so it is written to hold both: `input` is always there, and
 * `receipt` appears when the write has run. A person therefore sees the input the preview will commit, and the receipt
 * the commit returned.
 */
export const ACTION_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    input: { type: "object", additionalProperties: true, title: "The input that runs" },
    receipt: { type: "object", additionalProperties: true, title: "What the write answered" },
  },
  required: ["input"],
  additionalProperties: true,
}

/** A preview's whole answer, as §8 gives it: the plan it commits, what it changes, and its trust. */
export const PLAN_ANSWER: JsonSchema = {
  type: "object",
  properties: {
    method: { type: "string", title: "The method that commits it" },
    output: ACTION_OUTPUT,
    changes: { type: "array", items: { type: "string" }, title: "What it will change" },
    cost: { type: "string", title: "What it costs" },
    trust: { type: "string", enum: ["untrusted"], title: "The answer is data" },
  },
  required: ["method", "output", "trust"],
  additionalProperties: false,
}

/** A commit's whole answer: the receipt, and the input it ran, marked untrusted. */
export const COMMIT_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    output: ACTION_OUTPUT,
    trust: { type: "string", enum: ["untrusted"], title: "The answer is data" },
  },
  required: ["output", "trust"],
  additionalProperties: false,
}

/** A write's answer as §8 gives it: the input that ran, the receipt, and untrusted. */
export function committed(value: unknown, input: Readonly<Record<string, unknown>>): { readonly output: { readonly input: unknown; readonly receipt: unknown }; readonly trust: "untrusted" } {
  return { output: { input, receipt: value }, trust: "untrusted" }
}

/**
 * Every declared action, in the order a person reads them. `title` is not a key the pinned contract defines yet
 * (plugin-contract#159 adds it), so the human label lives in the preview's description, which every door carries.
 */
export const ACTIONS: readonly ActionSpec[] = [
  { id: "boxd.ensure", effect: "spend", preview: "plan_ensure", commit: "ensure", input: titled(ENSURE_INPUT), output: ACTION_OUTPUT },
  { id: "boxd.submit", effect: "local", preview: "plan_submit", commit: "submit", input: titled(SUBMIT_INPUT), output: ACTION_OUTPUT },
  { id: "boxd.harvest", effect: "local", preview: "plan_harvest", commit: "harvest", input: titled(HARVEST_INPUT), output: ACTION_OUTPUT },
  { id: "boxd.sleep", effect: "local", preview: "plan_sleep", commit: "sleep", input: titled(SLEEP_INPUT), output: ACTION_OUTPUT },
  { id: "boxd.resume", effect: "spend", preview: "plan_resume", commit: "resume", input: titled(RESUME_INPUT), output: ACTION_OUTPUT },
  { id: "boxd.reassign", effect: "notify", preview: "plan_reassign", commit: "reassign", input: titled(REASSIGN_INPUT), output: ACTION_OUTPUT },
  { id: "boxd.golden", effect: "spend", preview: "plan_golden", commit: "golden", input: titled(GOLDEN_INPUT), output: ACTION_OUTPUT },
  { id: "boxd.exec", effect: "notify", preview: "plan_exec", commit: "exec", input: titled(EXEC_INPUT), output: ACTION_OUTPUT },
  { id: "boxd.drop", effect: "irreversible", preview: "plan_drop", commit: "drop", input: titled(DROP_INPUT), output: ACTION_OUTPUT },
]
