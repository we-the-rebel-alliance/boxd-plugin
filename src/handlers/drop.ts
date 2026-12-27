/** `drop`: destroy the work's machine and close the work, behind the whole data-safety guard. */
import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import { selectionOf } from "../call.js"
import type { Selectors, ToolRuns } from "../services.js"
import { COMMIT_OUTPUT, committed } from "./actions.js"
import { commitHandler, plannedResolvedWorks } from "./plan.js"
import { callOf, guarded, method, nudge, settle } from "./run.js"
import { DROP_INPUT } from "./schemas.js"

const SPEC = { id: "boxd_drop", list: true, selects: ["saved-finished", "adopted-idle"] } as const

const DESCRIPTION =
  "Destroy the work's machine by recorded id and close the work, only once the harvest and git guard prove every session, path and commit saved. select: \"saved-finished\" or \"adopted-idle\"; run harvest with the same select first. Nothing automatic ever drops a work."

export function dropHandler(runs: ToolRuns, _selectors: Selectors): MethodHandler {
  return commitHandler(
    method(DESCRIPTION, DROP_INPUT, COMMIT_OUTPUT, (input, call) =>
      guarded(async () => {
        const select = selectionOf(SPEC, input)
        let matched: readonly string[] | undefined
        if (select !== undefined) {
          const planned = plannedResolvedWorks(call.plan)
          if (planned === undefined) {
            throw new Error('PLAN_INVALID: the drop plan carries no resolved works for its selector, so nothing ran. Next step: call plan_drop and commit the planId it answers.')
          }
          matched = planned
        }
        const value = await settle(() => runs.boxd_drop(input, callOf(call, matched)))
        await nudge(call)
        return committed(value, input)
      })),
    "drop",
  )
}
