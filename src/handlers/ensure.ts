/** `ensure`: make a work exist, set up and ready, and converge an existing work to the input. */
import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import { selectionOf } from "../call.js"
import type { FleetServices, ToolRuns } from "../services.js"
import { watchHandle } from "../watch.js"
import { COMMIT_OUTPUT, committed } from "./actions.js"
import { commitHandler, plannedRegistry } from "./plan.js"
import { callOf, guarded, method, nudge, settle } from "./run.js"
import { ENSURE_INPUT } from "./schemas.js"

const SPEC = { id: "boxd_ensure", list: true, selects: ["orphans", "registry"] } as const

const DESCRIPTION =
  "Make a work exist, set up and ready, or converge it: placement, warm or golden image, repo and setup; select orphans or registry restores. Only workId and labels relabels an open work. Creating, resizing or waking bills hourly and asks before running; an optional spendCeiling caps it."

export function ensureHandler(runs: ToolRuns, services?: FleetServices): MethodHandler {
  return commitHandler(
    method(DESCRIPTION, ENSURE_INPUT, COMMIT_OUTPUT, (input, call) =>
      guarded(async () => {
        selectionOf(SPEC, input)
        const value = await settle(() => runs.boxd_ensure(input, callOf(call)))
        if (services !== undefined && plannedRegistry(call.plan) !== undefined) {
          const op = { call: { callId: call.id, source: "boxd_ensure" as const }, signal: call.signal }
          await watchHandle(services.watch)?.syncRegistry(op, { create: true })
        }
        await nudge(call)
        return committed(value, input)
      })),
    "ensure",
  )
}
