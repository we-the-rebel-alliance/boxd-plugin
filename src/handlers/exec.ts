/** `exec`: run one command on a work's machine, with a timeout. */
import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { ToolRuns } from "../services.js"
import { COMMIT_OUTPUT, committed } from "./actions.js"
import { commitHandler } from "./plan.js"
import { callOf, guarded, method, nudge, settle } from "./run.js"
import { EXEC_INPUT } from "./schemas.js"

const DESCRIPTION =
  "Run one command on a work's machine with a timeout; each argument is passed exactly as given. Returns exit code and the last 32 KiB stdout and 8 KiB stderr, redacted; an unbound secret can be printed. Refuses a hibernated machine unless wake is true; asks even at access all."

export function execHandler(runs: ToolRuns): MethodHandler {
  return commitHandler(
    method(DESCRIPTION, EXEC_INPUT, COMMIT_OUTPUT, (input, call) =>
      guarded(async () => {
        const value = await settle(() => runs.boxd_exec(input, callOf(call)))
        await nudge(call)
        return committed(value, input)
      })),
    "exec",
  )
}
