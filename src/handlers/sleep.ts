/** `sleep`: hibernate the work's machine. */
import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import { selectionOf } from "../call.js"
import type { Selectors, ToolRuns } from "../services.js"
import { COMMIT_OUTPUT, committed } from "./actions.js"
import { commitHandler } from "./plan.js"
import { callOf, guarded, method, nudge, settle } from "./run.js"
import { SLEEP_INPUT } from "./schemas.js"

const SPEC = { id: "boxd_sleep", list: true, selects: ["idle", "finished"] } as const

const DESCRIPTION =
  'Hibernate the work\'s machine: it keeps disk, memory and session, bills only for disk, and the next submit wakes it. Works saved or not, warning when unsaved. select: "finished" (idle works whose run ended) or "idle".'

export function sleepHandler(runs: ToolRuns, selectors: Selectors): MethodHandler {
  return commitHandler(
    method(DESCRIPTION, SLEEP_INPUT, COMMIT_OUTPUT, (input, call) =>
      guarded(async () => {
        const select = selectionOf(SPEC, input)
        let matched: readonly string[] | undefined
        if (select !== undefined) matched = await selectors.boxd_sleep(select as "idle" | "finished", callOf(call))
        const value = await settle(() => runs.boxd_sleep(input, callOf(call, matched)))
        await nudge(call)
        return committed(value, input)
      })),
    "sleep",
  )
}
