/** `golden`: build, list or prune golden images. */
import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { ToolRuns } from "../services.js"
import { COMMIT_OUTPUT, committed } from "./actions.js"
import { commitHandler } from "./plan.js"
import { callOf, guarded, method, nudge, settle } from "./run.js"
import { GOLDEN_INPUT } from "./schemas.js"

const DESCRIPTION =
  'Build, list or prune golden and warm images (or warm: "all"); a builder bills hourly and asks first (spendCeiling is optional). Never builds in a disabled or disallowed region. Present images stay unless rebuild is true; prune deletes unused images. Bases with credentials are refused.'

export function goldenHandler(runs: ToolRuns): MethodHandler {
  return commitHandler(
    method(DESCRIPTION, GOLDEN_INPUT, COMMIT_OUTPUT, (input, call) =>
      guarded(async () => {
        const value = await settle(() => runs.boxd_golden(input, callOf(call)))
        await nudge(call)
        return committed(value, input)
      })),
    "golden",
  )
}
