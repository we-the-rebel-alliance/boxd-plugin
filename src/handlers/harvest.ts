/** `harvest`: bring the work's transcript and files back here. */
import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import { selectionOf } from "../call.js"
import type { Selectors, ToolRuns } from "../services.js"
import { COMMIT_OUTPUT, committed } from "./actions.js"
import { commitHandler } from "./plan.js"
import { callOf, guarded, method, nudge, settle } from "./run.js"
import { HARVEST_INPUT } from "./schemas.js"

const SPEC = { id: "boxd_harvest", list: true, selects: ["unsaved-finished", "adopted-idle"] } as const

const DESCRIPTION =
  'Bring the work\'s transcript and files back: export, verify and replace local copies; save git patch and untracked files. Keeps the last good copy until verified. Needs an idle session unless partial. select: "unsaved-finished" or "adopted-idle".'

export function harvestHandler(runs: ToolRuns, selectors: Selectors): MethodHandler {
  return commitHandler(
    method(DESCRIPTION, HARVEST_INPUT, COMMIT_OUTPUT, (input, call) =>
      guarded(async () => {
        const select = selectionOf(SPEC, input)
        let matched: readonly string[] | undefined
        if (select !== undefined) matched = await selectors.boxd_harvest(select as "unsaved-finished" | "adopted-idle", callOf(call))
        const value = await settle(() => runs.boxd_harvest(input, callOf(call, matched)))
        await nudge(call)
        return committed(value, input)
      })),
    "harvest",
  )
}
