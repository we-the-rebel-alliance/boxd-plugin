/**
 * The preview half of every declared action (contract §8): a read method, `plans: true`, that writes nothing.
 *
 * A preview runs the commit's own rules over the input alone (src/handlers/preview.ts), so an input a commit would
 * refuse is refused before anyone confirms it: the `select` and list/single rules from `selectionOf`, each item's keys
 * and values, and the combinations a commit refuses outright. A refusal reads the contract's error form, because the
 * preview's body is wrapped in `guarded`.
 *
 * It answers the plan the commit runs: the method that commits it, the exact input it will run, and what it will
 * change. The register mints the planId, keeps that answer, and hands it to the commit as `call.plan`; the commit runs
 * only the input the person reviewed.
 *
 * What a preview names is the change, in the words a person reads, from the input alone: the work, its machine, and the
 * effect. It never carries the guest's text, which is data.
 */
import type { MethodCall, MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { FleetServices, Selectors, ToolRuns } from "../services.js"
import { selectionOf, type SelectionSpec } from "../call.js"
import { PLAN_ANSWER, type ActionSpec } from "./actions.js"
import { CHECKS } from "./checks.js"
import { CHANGES } from "./preview.js"
import { guarded } from "./run.js"

/** How each action's commit reads its `select`, so the preview applies the same rule before anyone confirms. */
const SELECTS: Readonly<Record<string, SelectionSpec>> = {
  ensure: { id: "boxd_ensure", list: true, selects: ["orphans", "registry"] },
  submit: { id: "boxd_submit", list: true },
  harvest: { id: "boxd_harvest", list: true, selects: ["unsaved-finished", "adopted-idle"] },
  sleep: { id: "boxd_sleep", list: true, selects: ["idle", "finished"] },
  resume: { id: "boxd_resume", list: true },
  drop: { id: "boxd_drop", list: true, selects: ["saved-finished", "adopted-idle"] },
}

/** The preview of one action: its description, its schema and the plan it answers. */
export function previewHandler(spec: ActionSpec, services: FleetServices, runs?: ToolRuns, selectors?: Selectors): MethodHandler {
  const changes = CHANGES[spec.commit]
  return {
    description: `Preview tools.boxd.${spec.commit}: show what it would change, and write nothing. It answers the plan the commit runs, so pass the planId it answers to tools.boxd.${spec.commit}.`,
    input: spec.input,
    output: PLAN_ANSWER,
    run: (input, call: MethodCall) =>
      guarded(async () => {
        const value = { ...input }
        // A selector is resolved for the dry run alone: the plan's stored input keeps the select the person passed,
        // so the commit re-resolves it through the register's own assertion and its answer names the selector.
        const selector = selectors === undefined ? undefined : spec.commit === "harvest" ? selectors.boxd_harvest : spec.commit === "drop" ? selectors.boxd_drop : undefined
        const resolved = selector !== undefined && typeof value.select === "string"
          ? await selector(value.select as never, call as never)
          : undefined
        // The commit's own `select` and list/single rules, so a plan the commit would refuse is refused here.
        const select = SELECTS[spec.commit]
        if (select !== undefined) selectionOf(select, value)
        await CHECKS[spec.commit]?.(value, { services })
        const dryRun = value.dryRun !== true
          ? undefined
          : resolved !== undefined && resolved.length === 0
            ? { state: "done", counts: {}, results: [], ...(typeof value.select === "string" ? { select: value.select } : {}), dryRun: true }
            : runs === undefined
              ? undefined
              : await runs[`boxd_${spec.commit}` as keyof ToolRuns](
                  (resolved === undefined || resolved.length === 0 ? value : { ...value, select: undefined, works: [...resolved] }) as never,
                  call as never,
                )
        return {
          method: spec.commit,
          output: { input: value, ...(dryRun === undefined ? {} : { dryRun }) },
          changes: changes === undefined ? [] : changes(value),
          ...(spec.effect === "spend" ? { cost: "A machine bills by the hour until it is dropped or hibernated." } : {}),
          trust: "untrusted" as const,
        }
      }),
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
