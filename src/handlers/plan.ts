/**
 * The preview half of every declared action (contract §8): a read method, `plans: true`, that writes nothing.
 *
 * A preview runs the commit's own rules over the input alone (src/handlers/checks.ts), so an input a commit would
 * refuse is refused before anyone confirms it: the `select` and list/single rules from `selectionOf`, each item's keys
 * and values, and the combinations a commit refuses outright. A configured ceiling that forbids the action refuses
 * here too, naming the option, before anybody is asked.
 *
 * For `drop` with a selector, the preview resolves the exact matching works and stores them in `output.resolvedWorks`
 * so the commit destroys exactly those works. For `ensure` when no registry machine exists yet (and automation is not
 * off and access is not read-only), the preview names the registry machine in `changes` and stores `output.registryPlan`
 * so the commit creates it as part of the confirmed `ensure`.
 */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { MethodCall, MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { FleetServices, Selectors, ToolRuns } from "../services.js"
import { selectionOf, type SelectionSpec } from "../call.js"
import { previewCostBound, previewSpend } from "../cost/spend.js"
import { boxdError } from "../errors.js"
import type { WorkRecord } from "../ledger/types.js"
import { REGISTRY_PREFIX, type Region } from "../ports.js"
import { watchHandle } from "../watch.js"
import { PLAN_ANSWER, type ActionSpec } from "./actions.js"
import { CHECKS } from "./checks.js"
import { CHANGES, type PreviewContext } from "./preview.js"
import { callOf, guarded } from "./run.js"

/** How each action's commit reads its `select`, so the preview applies the same rule before anyone confirms. */
const SELECTS: Readonly<Record<string, SelectionSpec>> = {
  ensure: { id: "boxd_ensure", list: true, selects: ["orphans", "registry"] },
  submit: { id: "boxd_submit", list: true },
  harvest: { id: "boxd_harvest", list: true, selects: ["unsaved-finished", "adopted-idle"] },
  sleep: { id: "boxd_sleep", list: true, selects: ["idle", "finished"] },
  resume: { id: "boxd_resume", list: true },
  drop: { id: "boxd_drop", list: true, selects: ["saved-finished", "adopted-idle"] },
}

/** The selector each preview resolves for its dry run (and always for `drop`, so commit destroys exactly what was named). */
const PREVIEW_SELECTORS: Readonly<Record<string, keyof Selectors>> = {
  harvest: "boxd_harvest",
  sleep: "boxd_sleep",
  drop: "boxd_drop",
}

const LEDGER_ID_RE = /^[0-9a-f]{10}$/

function readLedgerIdWithoutCreating(ledgerRoot: string): string | undefined {
  try {
    const raw = readFileSync(join(ledgerRoot, "ledger-id"), "utf8").trim()
    return LEDGER_ID_RE.test(raw) ? raw : undefined
  } catch {
    return undefined
  }
}

function workIdsIn(input: Readonly<Record<string, unknown>>, extra: readonly string[] = []): string[] {
  const ids = new Set<string>(extra)
  if (typeof input.workId === "string") ids.add(input.workId)
  if (Array.isArray(input.works)) {
    for (const entry of input.works) {
      if (typeof entry === "string") ids.add(entry)
      else if (typeof entry === "object" && entry !== null && !Array.isArray(entry) && typeof (entry as { workId?: unknown }).workId === "string") {
        ids.add((entry as { workId: string }).workId)
      }
    }
  }
  return [...ids]
}

async function readRecords(services: FleetServices | undefined, ids: readonly string[]): Promise<Map<string, WorkRecord>> {
  const map = new Map<string, WorkRecord>()
  if (!services?.ledger || ids.length === 0) return map
  for (const id of ids) {
    try {
      const record = await services.ledger.get(id, { call: { callId: "plan-preview", source: "boxd_status" } })
      if (record) map.set(id, record)
    } catch {
      // A missing or unreadable record falls back to the input's own fields in the preview.
    }
  }
  return map
}

function planRegistryForEnsure(
  services: FleetServices | undefined,
  input: Readonly<Record<string, unknown>>,
  records: ReadonlyMap<string, WorkRecord>,
): { readonly machine: string; readonly region?: Region } | undefined {
  if (!services?.watch || !services.options) return undefined
  if (services.options.access === "read-only" || services.options.automation === "off") return undefined
  if (input.select !== undefined) return undefined
  const handle = watchHandle(services.watch)
  if (!handle || typeof handle.syncRegistry !== "function") return undefined
  if (handle.registry() !== undefined) return undefined
  if (typeof services.ledgerRoot === "string" && existsSync(join(services.ledgerRoot, "registry.json"))) return undefined
  const items = Array.isArray(input.works)
    ? input.works.filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null && !Array.isArray(entry))
    : [input]
  const allRelabelOnly =
    items.length > 0 &&
    items.every((item) => {
      const id = typeof item.workId === "string" ? item.workId : undefined
      const rec = id ? records.get(id) : undefined
      return rec?.state === "open" && item.labels !== undefined && Object.keys(item).every((key) => key === "workId" || key === "labels")
    })
  if (allRelabelOnly) return undefined
  const ledgerId = typeof services.ledgerRoot === "string" ? readLedgerIdWithoutCreating(services.ledgerRoot) : undefined
  const machine = ledgerId ? `${REGISTRY_PREFIX}${ledgerId}` : `${REGISTRY_PREFIX}<ledger>`
  const firstItem = items[0]
  const firstRecord = typeof firstItem?.workId === "string" ? records.get(firstItem.workId) : undefined
  const region =
    firstRecord?.region ??
    (typeof firstItem?.region === "string" && firstItem.region !== "auto" ? (firstItem.region as Region) : undefined) ??
    (services.options.region !== "auto" ? services.options.region : services.options.regions[0])
  return { machine, ...(region ? { region } : {}) }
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
        // The commit's own `select` and list/single rules, so a plan the commit would refuse is refused here.
        const select = SELECTS[spec.commit]
        if (select !== undefined) selectionOf(select, value)
        await CHECKS[spec.commit]?.(value, { services })
        // Resolve selector for dry runs, and always for `drop` so the commit destroys exactly what the preview named.
        const shouldResolve = typeof value.select === "string" && (value.dryRun === true || spec.commit === "drop")
        const selectorKey = shouldResolve ? PREVIEW_SELECTORS[spec.commit] : undefined
        const selector =
          selectors === undefined || selectorKey === undefined
            ? undefined
            : (selectors[selectorKey] as unknown as (select: string, call: never) => Promise<readonly string[]>)
        const resolved = selector !== undefined && typeof value.select === "string" ? await selector(value.select, callOf(call) as never) : undefined
        const records = await readRecords(services, workIdsIn(value, resolved ?? []))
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
        const registryPlan = spec.commit === "ensure" ? planRegistryForEnsure(services, value, records) : undefined
        const cost = spec.effects.includes("spend") ? await previewSpend(services as never, spec.commit, value, registryPlan) : undefined
        if (cost !== undefined && !cost.allowed && cost.refusal !== undefined) {
          throw boxdError(cost.refusal.code as never, cost.refusal.message)
        }
        const resolvedWorks =
          spec.commit === "drop" && resolved !== undefined
            ? resolved.map((workId) => ({ workId, machine: records.get(workId)?.machine ?? `oc-${workId}` }))
            : undefined
        const previewContext: PreviewContext = {
          ...(resolvedWorks === undefined ? {} : { resolvedWorks }),
          records,
          ...(cost === undefined ? {} : { cost }),
          ...(services?.options === undefined ? {} : { options: services.options }),
          ...(registryPlan === undefined ? {} : { registryPlan }),
        }
        return {
          method: spec.commit,
          output: {
            input: value,
            ...(dryRun === undefined ? {} : { dryRun }),
            ...(cost === undefined ? {} : { cost }),
            ...(spec.commit === "drop" && resolved !== undefined ? { resolvedWorks: [...resolved] } : {}),
            ...(registryPlan === undefined ? {} : { registryPlan }),
          },
          changes: changes === undefined ? [] : changes(value, previewContext),
          ...(cost === undefined ? {} : { cost: previewCostBound(cost) }),
          trust: "untrusted" as const,
        }
      }),
  }
}

/** The resolved work IDs a `drop` plan carries for its selector, or undefined when absent. */
export function plannedResolvedWorks(plan: unknown): readonly string[] | undefined {
  const output = (plan as { readonly output?: { readonly resolvedWorks?: unknown } } | undefined)?.output
  const works = output?.resolvedWorks
  if (!Array.isArray(works) || !works.every((entry) => typeof entry === "string")) return undefined
  return works
}

/** The registry plan an `ensure` preview named in its question, or undefined when absent. */
export function plannedRegistry(plan: unknown): { readonly machine: string; readonly region?: Region } | undefined {
  const output = (plan as { readonly output?: { readonly registryPlan?: unknown } } | undefined)?.output
  const registryPlan = output?.registryPlan
  if (typeof registryPlan !== "object" || registryPlan === null || Array.isArray(registryPlan)) return undefined
  const machine = (registryPlan as { readonly machine?: unknown }).machine
  if (typeof machine !== "string" || machine === "") return undefined
  const region = (registryPlan as { readonly region?: unknown }).region
  return typeof region === "string" ? { machine, region: region as Region } : { machine }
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
