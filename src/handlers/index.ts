/** The one handler table `contract.register` wires through every door (contract §9). */
import type { HandlerTable, MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import { clearPaidOperations, commitSpendUsage, forgetPlanBound, planPreviewCost, rememberPlanBound, takePaidOperations, type SpendUsageReport } from "../cost/spend.js"
import { boxdError } from "../errors.js"
import { contractFailure, contractUncertainFailure } from "./refusals.js"
import type { FleetServices, Selectors, ToolRuns } from "../services.js"
import { ACTIONS } from "./actions.js"
import { dropHandler } from "./drop.js"
import { ensureHandler } from "./ensure.js"
import { eventsHandlers, type SourceDeps } from "./events.js"
import { execHandler } from "./exec.js"
import { goldenHandler } from "./golden.js"
import { harvestHandler } from "./harvest.js"
import { jobHandler } from "./job.js"
import { previewHandler } from "./plan.js"
import { readHandler } from "./read.js"
import { reassignHandler } from "./reassign.js"
import { resumeHandler } from "./resume.js"
import { sleepHandler } from "./sleep.js"
import { statusHandler, type StatusDeps } from "./status.js"
import { submitHandler } from "./submit.js"

export interface HandlerDeps {
  readonly runs: ToolRuns
  readonly selectors: Selectors
  readonly source: SourceDeps
  readonly status: StatusDeps
  /** The fleet services a preview's check reads, so the preview and the commit run one validation path. */
  readonly services: FleetServices
}

/**
 * Attach a spend commit's truthful usage to its output and enforce the preview's plan bound on the actual paid
 * branch. The contract's top-level `cost` field is omitted because this plugin's detailed usage report has a
 * plugin-specific shape; the report travels under `output.usage`, which the action output schema declares.
 */
function withSpendCommit(handler: MethodHandler, commit: string, services: FleetServices): MethodHandler {
  return {
    ...handler,
    run: async (input, call) => {
      const planCost = planPreviewCost(call.plan)
      if (planCost !== undefined) rememberPlanBound(call.id, planCost)
      clearPaidOperations(call.id)
      try {
        if (planCost?.allowed === false && planCost.charge === "confirmed" && planCost.refusal !== undefined) {
          throw contractFailure(boxdError(planCost.refusal.code as never, planCost.refusal.message))
        }
        const result = (await handler.run(input, call)) as { readonly output?: Record<string, unknown>; readonly trust?: "untrusted" }
        const operations = takePaidOperations(call.id)
        const usage = await commitSpendUsage(services, commit, call, operations)
        const output = { ...(result.output ?? {}), usage }
        return { ...result, output }
      } catch (error) {
        const operations = takePaidOperations(call.id)
        if (operations.length > 0) {
          let usage: SpendUsageReport | undefined
          try {
            usage = await commitSpendUsage(services, commit, call, operations)
          } catch {
            usage = undefined
          }
          if (usage !== undefined) throw contractUncertainFailure(error, usage)
        }
        clearPaidOperations(call.id)
        throw error
      } finally {
        forgetPlanBound(call.id)
      }
    },
  }
}

export function createHandlers(deps: HandlerDeps): HandlerTable {
  const source = eventsHandlers(deps.source)
  const table: Record<string, MethodHandler> = {
    status: statusHandler(deps.status),
    events_list: source.events_list,
    probe: source.probe,
    job: jobHandler(deps.runs),
    read: readHandler(deps.runs),
    ensure: ensureHandler(deps.runs, deps.services),
    submit: submitHandler(deps.runs),
    harvest: harvestHandler(deps.runs, deps.selectors),
    sleep: sleepHandler(deps.runs, deps.selectors),
    resume: resumeHandler(deps.runs),
    reassign: reassignHandler(deps.runs),
    golden: goldenHandler(deps.runs),
    exec: execHandler(deps.runs),
    drop: dropHandler(deps.runs, deps.selectors),
    ...Object.fromEntries(ACTIONS.map((action) => [action.preview, previewHandler(action, deps.services, deps.runs, deps.selectors)])),
  }
  for (const action of ACTIONS) {
    if (!action.effects.includes("spend")) continue
    const handler = table[action.commit]
    if (handler !== undefined) table[action.commit] = withSpendCommit(handler, action.commit, deps.services)
  }
  return table
}
