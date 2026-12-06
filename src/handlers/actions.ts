/**
 * The nine declared actions: one preview and one commit for each write the plugin offers (contract §8).
 *
 * Every write-capable tool is a declared action, so a person can offer it from an app: the preview is a `plans: true`
 * read that writes nothing and answers what the change would do, and the write method commits exactly that plan. A
 * preview validates its input with the same `check*` and input schema the commit runs, so an input a commit would
 * refuse is refused before anyone is asked to confirm it, and the commit runs only what the preview showed.
 *
 * The effects are the contract's four: `boxd.ensure`, `boxd.resume` and `boxd.golden` spend money because they may
 * create, resize or reboot a machine and a builder; `boxd.exec` and `boxd.reassign` reach more than this machine;
 * `boxd.drop` is irreversible because the machine is gone; the rest are local.
 */
import type { JsonSchema } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { checkDrop } from "../fleet/drop.js"
import { checkExec } from "../fleet/exec.js"
import { checkHarvest } from "../fleet/harvest.js"
import { checkSubmit } from "../fleet/submit.js"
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
} from "./schemas.js"

/** One declared action: its id, its effect, the two methods, the schemas both doors check, and the commit's own check. */
export interface ActionSpec {
  readonly id: string
  readonly effect: "local" | "notify" | "spend" | "irreversible"
  readonly preview: string
  readonly commit: string
  readonly input: JsonSchema
  readonly output: JsonSchema
  /**
   * The commit's own input check, run by the preview. A method that also takes a list form or a `select` names its works
   * at commit time, so its per-item check runs there and `checksSingle` is false.
   */
  readonly check?: (input: Record<string, unknown>) => unknown
  /** Whether `check` covers the whole input, the single form alone: true unless the method is also a list form. */
  readonly checksSingle?: boolean
}

const ANSWER = { type: "object", additionalProperties: true } as const

/**
 * Every declared action, in the order a person reads them. `title` is not a key the pinned contract defines yet
 * (plugin-contract#159 adds it), so the human label lives in the preview's description, which every door carries.
 */
export const ACTIONS: readonly ActionSpec[] = [
  { id: "boxd.ensure", effect: "spend", preview: "plan_ensure", commit: "ensure", input: ENSURE_INPUT, output: ANSWER },
  { id: "boxd.submit", effect: "local", preview: "plan_submit", commit: "submit", input: SUBMIT_INPUT, output: ANSWER, check: checkSubmit, checksSingle: false },
  { id: "boxd.harvest", effect: "local", preview: "plan_harvest", commit: "harvest", input: HARVEST_INPUT, output: ANSWER, check: checkHarvest, checksSingle: false },
  { id: "boxd.sleep", effect: "local", preview: "plan_sleep", commit: "sleep", input: SLEEP_INPUT, output: ANSWER },
  { id: "boxd.resume", effect: "spend", preview: "plan_resume", commit: "resume", input: RESUME_INPUT, output: ANSWER },
  { id: "boxd.reassign", effect: "notify", preview: "plan_reassign", commit: "reassign", input: REASSIGN_INPUT, output: ANSWER },
  { id: "boxd.golden", effect: "spend", preview: "plan_golden", commit: "golden", input: GOLDEN_INPUT, output: ANSWER },
  { id: "boxd.exec", effect: "notify", preview: "plan_exec", commit: "exec", input: EXEC_INPUT, output: ANSWER, check: checkExec },
  { id: "boxd.drop", effect: "irreversible", preview: "plan_drop", commit: "drop", input: DROP_INPUT, output: ANSWER, check: checkDrop, checksSingle: false },
]
