/**
 * Metered spend for the seven paid boxd actions: real resolved targets, finite ceilings, honest previews and truthful
 * commit usage. Nothing here calls a provider on a preview path.
 *
 * A paid operation is a create, wake, resize, reboot, rename or golden builder build. Every paid action asks before
 * running. Optional ceilings in `spendCeiling` (daily or machineHours) or `budget` with action "refuse" are enforced in
 * the preview and again immediately before the provider mutation; a missing ceiling never refuses. The preview never
 * spends.
 */
import { join } from "node:path"
import { BoxdError, boxdError } from "../errors.js"
import { writeJsonAtomic } from "../ledger/fsx.js"
import { hoursAt, localDay } from "../ledger/hours.js"
import type { Options } from "../options.js"
import { SIZE_VCPU, type CallTag, type OpContext, type Rates, type Region, type Size, type WorkLabels } from "../ports.js"
import type { CostPort, FleetServices } from "../services.js"
import type { WorkRecord } from "../ledger/types.js"
import {
  DISK_GIB_ESTIMATE,
  DEFAULT_READING,
  formatUsdMicros,
  money,
  perHour,
  provenanceOf,
  PUBLIC_RATES,
  PUBLIC_RATE_PROVENANCE,
  sumProductsToUsdMicrosCeil,
  usdMicrosOf,
  type EurConversion,
  type RateProvenance,
} from "./rates.js"

export type PaidOperationKind =
  | "machine.create"
  | "machine.wake"
  | "machine.resize"
  | "machine.reboot"
  | "machine.rename"
  | "golden.build"
  | "registry.create"
  | "registry.wake"

export interface PaidOperation {
  readonly kind: PaidOperationKind
  readonly workId?: string
  readonly machine?: string
  readonly region?: string
  readonly size?: Size
  readonly labels?: WorkLabels
  /** A finite upper bound in machine-hours for this operation, when one exists (a golden builder's 2 h lease). */
  readonly hoursMax?: number | null
  readonly createsMachine?: boolean
  /** Preview only: why this branch may or may not happen. */
  readonly optional?: boolean
  readonly condition?: string
  readonly note?: string
}

export interface SpendFacts {
  readonly operation: string
  readonly labels?: WorkLabels
  readonly maxHours?: number | null
  readonly maxCost?: number | null
  readonly createsMachine?: boolean
}

export interface SpendCaps {
  readonly daily?: number
  readonly machineHours?: number
  readonly labels?: ReadonlyArray<{ readonly match: string; readonly daily?: number; readonly machineHours?: number }>
}

export interface SpendCeilingInfo {
  readonly configured: boolean
  readonly enforceable: boolean
  readonly source: string
  readonly action?: "warn" | "refuse"
  readonly caps: SpendCaps
  readonly missing?: string
  readonly used?: { readonly machineHours?: number; readonly daily?: number | null }
  readonly remaining?: { readonly machineHours?: number; readonly daily?: number | null }
  readonly note?: string
}

export interface SpendRateQuote {
  readonly rates: Rates
  readonly provenance: RateProvenance
  readonly usdMicros: { readonly vcpuHour: number; readonly ramGiBHour: number; readonly diskGiBHour: number } | null
  readonly conversion?: EurConversion
  readonly priceKnown: boolean
  readonly problem?: string
}

export interface SpendOperationView {
  readonly kind: PaidOperationKind
  readonly workId?: string
  readonly machine?: string
  readonly region?: string
  readonly size?: Size
  readonly condition?: string
  readonly optional: boolean
  readonly hoursMax: number | null
  readonly hourlyEstimate: number | null
  readonly hourlyMaximum: number | null
  readonly usdMicros: { readonly hourlyEstimate: number | null; readonly hourlyMaximum: number | null } | null
  readonly note?: string
}

export interface SpendCostPreview {
  readonly billable: boolean
  readonly charge: "none" | "conditional" | "confirmed"
  readonly operations: readonly SpendOperationView[]
  readonly currency: string | null
  readonly priceKnown: boolean
  readonly rates: {
    readonly vcpuHour: number
    readonly ramGiBHour: number
    readonly diskGiBHour: number
    readonly ratesSource: "usage" | "public"
  } | null
  readonly rateProvenance: RateProvenance | null
  readonly usdMicros: { readonly vcpuHour: number; readonly ramGiBHour: number; readonly diskGiBHour: number } | null
  readonly conversion?: EurConversion
  readonly estimate: { readonly perHour: number | null; readonly basis: string } | null
  readonly maximum: {
    readonly hours: number | null
    readonly perHour: number | null
    readonly amount: number | null
    readonly guaranteed: boolean
    readonly unknown: readonly string[]
    readonly usdMicros: { readonly perHour: number | null; readonly amount: number | null } | null
  } | null
  readonly ceiling: SpendCeilingInfo
  readonly allowed: boolean
  readonly refusal?: { readonly code: string; readonly message: string; readonly next: string }
  readonly unknown: readonly string[]
  readonly notes: readonly string[]
}

export interface SpendUsageReport {
  readonly state: "uncharged" | "uncertain"
  readonly settlement: "uncharged" | "uncertain"
  readonly uncertain: boolean
  readonly billable: boolean
  readonly operations: readonly SpendOperationView[]
  readonly rates: {
    readonly vcpuHour: number
    readonly ramGiBHour: number
    readonly diskGiBHour: number
    readonly ratesSource: "usage" | "public"
  } | null
  readonly rateProvenance: RateProvenance | null
  readonly usdMicros: { readonly vcpuHour: number; readonly ramGiBHour: number; readonly diskGiBHour: number } | null
  readonly conversion?: EurConversion
  readonly estimate: {
    readonly kind: "ledger-estimate" | "plan-estimate"
    readonly amount: number | null
    readonly currency: string | null
    readonly ratesSource: "usage" | "public"
    readonly basis: string
  } | null
  readonly maximum: SpendCostPreview["maximum"]
  readonly measured: {
    readonly source: "plugin ledger counters"
    readonly independent: false
    readonly seconds: { readonly existed: number; readonly running: number; readonly asleep: number }
    readonly works: ReadonlyArray<{ readonly workId: string; readonly seconds: { readonly existed: number; readonly running: number; readonly asleep: number }; readonly estimate: { readonly amount: number | null; readonly currency: string; readonly ratesSource: "usage" | "public" } }>
    readonly note: string
  } | null
  readonly metered: { readonly status: "not-needed" | "unknown"; readonly amount: null; readonly currency: null; readonly source: "boxd manage usage"; readonly reason: string }
  readonly charged: { readonly status: "not-needed" | "unknown"; readonly amount: null; readonly currency: null; readonly source: "boxd manage billing activity"; readonly reason: string }
  readonly reason: string | null
  readonly next: string | null
  readonly reconciliation: { readonly tool: "boxd_status"; readonly input: { readonly include: readonly ["cost"]; readonly day: string }; readonly note: string } | null
  readonly reservation: { readonly id: string | null; readonly state: "none" | "retained-uncertain"; readonly recorded: boolean } | null
}

export interface SpendCeilingReceipt {
  readonly info: SpendCeilingInfo
}

type SpendServices = {
  readonly options: Options
  readonly ledger?: FleetServices["ledger"]
  readonly watch?: FleetServices["watch"]
  readonly cost?: FleetServices["cost"]
  readonly clock?: FleetServices["clock"]
  readonly ledgerRoot?: string
}

const round6 = (value: number) => Math.round(value * 1_000_000) / 1_000_000
const sizeRam = (size: Size) => Number(size.split("x")[1] ?? 0)

/** Rate provenance and exact marker for a cost port, with the recorded public table as fallback. */
export function rateQuote(cost?: unknown, usdPerEur?: number): SpendRateQuote {
  let rates: Rates = PUBLIC_RATES.EUR
  let asOf: string | undefined
  const candidate = cost as { spendInfo?: () => { readonly rates: Rates; readonly asOf?: string }; rates?: () => Rates } | undefined
  try {
    if (candidate && typeof candidate.spendInfo === "function") {
      const info = candidate.spendInfo()
      rates = info.rates
      asOf = info.asOf
    } else if (candidate && typeof candidate.rates === "function") {
      rates = candidate.rates()
      asOf = (candidate as { ratesAsOf?: string }).ratesAsOf
    }
  } catch {
    rates = PUBLIC_RATES.EUR
  }
  const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0
  const valid = typeof rates.currency === "string" && rates.currency.trim() !== "" && positive(rates.vcpuHour) && positive(rates.ramGiBHour) && positive(rates.diskGiBHour)
  const provenance = valid ? provenanceOf(rates, asOf) : PUBLIC_RATE_PROVENANCE
  if (!valid) {
    return { rates, provenance, usdMicros: null, priceKnown: false, problem: "The rate card has no positive finite vCPU, memory and disk rates in a named currency." }
  }
  const usd = usdMicrosOf(rates, usdPerEur)
  if ((rates.currency === "USD" || (rates.currency === "EUR" && usdPerEur !== undefined)) && usd.value === null) {
    return { rates, provenance, usdMicros: null, priceKnown: false, problem: usd.problem ?? "A positive rate did not convert to whole microdollars." }
  }
  return { rates, provenance, usdMicros: usd.value, ...(usd.conversion ? { conversion: usd.conversion } : {}), priceKnown: true }
}

/** The finite ceiling configured for this plugin, if any. */
export function ceilingOf(options: Options, labels?: WorkLabels): SpendCeilingInfo {
  const sources: string[] = []
  let daily: number | undefined
  let machineHours: number | undefined
  const labelCaps: Array<{ match: string; daily?: number; machineHours?: number }> = []
  const minDefined = (left: number | undefined, right: number | undefined) => (left === undefined ? right : right === undefined ? left : Math.min(left, right))
  if (options.spendCeiling) {
    sources.push("spendCeiling")
    daily = minDefined(daily, options.spendCeiling.daily)
    machineHours = minDefined(machineHours, options.spendCeiling.machineHours)
  }
  if (options.budget) {
    const budget = options.budget
    if (budget.action === "refuse") {
      sources.push("budget")
      daily = minDefined(daily, budget.daily)
      machineHours = minDefined(machineHours, budget.machineHours)
      for (const entry of budget.labels ?? []) {
        const at = entry.match.indexOf("=")
        if (at <= 0) continue
        const key = entry.match.slice(0, at) as keyof WorkLabels
        const value = entry.match.slice(at + 1)
        if (labels?.[key] !== value) continue
        if (entry.daily !== undefined || entry.machineHours !== undefined) {
          labelCaps.push({ match: entry.match, ...(entry.daily !== undefined ? { daily: entry.daily } : {}), ...(entry.machineHours !== undefined ? { machineHours: entry.machineHours } : {}) })
        }
      }
    } else if (!options.spendCeiling) {
      sources.push("budget")
    }
  }
  const caps: SpendCaps = {
    ...(daily !== undefined ? { daily } : {}),
    ...(machineHours !== undefined ? { machineHours } : {}),
    ...(labelCaps.length > 0 ? { labels: labelCaps } : {}),
  }
  const enforceable = daily !== undefined || machineHours !== undefined || labelCaps.length > 0
  const configured = options.spendCeiling !== undefined || options.budget !== undefined
  let missing: string | undefined
  if (!enforceable) {
    if (!configured) missing = "No spendCeiling or refusing budget is set; each paid action asks before running."
    else if (options.budget && options.budget.action === "warn" && !options.spendCeiling) missing = "budget.action is warn, which does not refuse; each paid action asks before running."
    else missing = "The configured budget or spendCeiling has no applicable finite daily or machineHours cap for this target; each paid action asks before running."
  }
  return {
    configured,
    enforceable,
    source: sources.length > 0 ? sources.join(" + ") : "none",
    ...(options.budget ? { action: options.budget.action } : {}),
    caps,
    ...(missing ? { missing } : {}),
  }
}

/** One preview/commit operation's hourly values from the rate quote and resolved size. */
function hourlyOf(target: Pick<PaidOperation, "size">, quote: SpendRateQuote): { estimate: number | null; maximum: number | null; usdEstimate: number | null; usdMaximum: number | null } {
  if (!quote.priceKnown || target.size === undefined) return { estimate: null, maximum: null, usdEstimate: null, usdMaximum: null }
  const size = target.size
  const vcpu = SIZE_VCPU[size]
  const ram = sizeRam(size)
  const rates = quote.rates
  const estimate = money(perHour("idle", size, DEFAULT_READING, rates))
  const maximum = round6(vcpu * rates.vcpuHour + ram * rates.ramGiBHour + DISK_GIB_ESTIMATE * rates.diskGiBHour)
  if (quote.usdMicros !== null) {
    if (quote.conversion !== undefined) {
      return {
        estimate,
        maximum,
        usdEstimate: sumProductsToUsdMicrosCeil(
          [
            [DEFAULT_READING.residentGiB, rates.ramGiBHour],
            [DISK_GIB_ESTIMATE, rates.diskGiBHour],
          ],
          quote.conversion.usdPerEur,
        ),
        usdMaximum: sumProductsToUsdMicrosCeil(
          [
            [vcpu, rates.vcpuHour],
            [ram, rates.ramGiBHour],
            [DISK_GIB_ESTIMATE, rates.diskGiBHour],
          ],
          quote.conversion.usdPerEur,
        ),
      }
    }
    const hex = quote.usdMicros
    const estimateMicros = DEFAULT_READING.residentGiB * hex.ramGiBHour + DISK_GIB_ESTIMATE * hex.diskGiBHour
    const maxMicros = vcpu * hex.vcpuHour + ram * hex.ramGiBHour + DISK_GIB_ESTIMATE * hex.diskGiBHour
    return {
      estimate,
      maximum,
      usdEstimate: Number.isSafeInteger(estimateMicros) && estimateMicros > 0 ? estimateMicros : null,
      usdMaximum: Number.isSafeInteger(maxMicros) && maxMicros > 0 ? maxMicros : null,
    }
  }
  return { estimate, maximum, usdEstimate: null, usdMaximum: null }
}

function refusalFor(code: "SPEND_UNBOUNDED" | "SPEND_UNPRICED" | "BUDGET_REACHED" | "SPEND_CHANGED", message?: string, details?: Readonly<Record<string, unknown>>) {
  const error = new BoxdError(code as never, message as never, details)
  return { code, message: error.what, next: error.next }
}

function safePhase(services: SpendServices, record: WorkRecord | undefined, workId: string): "asleep" | "running" | "gone" | "unknown" {
  const snap = services.watch?.snapshot?.().works.find((work) => work.workId === workId)
  if (snap) {
    if (snap.phase === "asleep") return "asleep"
    if (snap.phase === "gone" || snap.phase === "closed") return "gone"
    return "running"
  }
  if (record?.hours?.phase === "asleep" || (record?.hours === undefined && record?.slept !== undefined)) return "asleep"
  if (record?.hours?.phase === "gone" || record?.hours?.phase === "closed") return "gone"
  if (record?.hours) return "running"
  return "unknown"
}

async function recordOf(services: SpendServices, workId: string): Promise<WorkRecord | undefined> {
  if (!services.ledger || typeof workId !== "string") return undefined
  try {
    return await services.ledger.get(workId, { call: { callId: "spend-preview", source: "boxd_status" } })
  } catch {
    return undefined
  }
}

function itemIds(input: Readonly<Record<string, unknown>>): string[] {
  if (Array.isArray(input.works)) {
    return input.works.flatMap((item) => {
      if (typeof item === "string") return [item]
      if (typeof item === "object" && item !== null && typeof (item as { workId?: unknown }).workId === "string") return [(item as { workId: string }).workId]
      return []
    })
  }
  if (typeof input.workId === "string") return [input.workId]
  return []
}

function itemsOf(input: Readonly<Record<string, unknown>>): Array<Record<string, unknown>> {
  if (Array.isArray(input.works)) {
    return input.works.flatMap((item) => (typeof item === "object" && item !== null && !Array.isArray(item) ? [item as Record<string, unknown>] : []))
  }
  return [input]
}

/** Which configured option(s) set a refusing cap for `field`. */
export function ceilingOptionNames(options: Pick<Options, "spendCeiling" | "budget">, field: "daily" | "machineHours"): string {
  const names: string[] = []
  if (options.spendCeiling?.[field] !== undefined) names.push(`spendCeiling.${field}`)
  if (options.budget?.action === "refuse" && options.budget[field] !== undefined) names.push(`budget.${field}`)
  return names.length > 0 ? names.join(" / ") : field
}

/** Resolve the real targets of an action's paid branches from the input, options, ledger and watcher alone. */
export async function resolveSpendTargets(
  services: SpendServices,
  commit: string,
  input: Readonly<Record<string, unknown>>,
  registryPlan?: { readonly machine: string; readonly region?: Region },
): Promise<{ readonly targets: PaidOperation[]; readonly notes: string[] }> {
  const targets: PaidOperation[] = []
  const notes: string[] = []
  const add = (target: PaidOperation) => targets.push(target)
  const options = services.options
  if (commit === "ensure") {
    if (input.select === "registry") {
      if (input.dryRun !== true) add({ kind: "registry.wake", machine: "the ledger registry machine", optional: true, condition: "if the registry machine is hibernated", note: "dryRun never wakes a registry" })
      else notes.push("select registry with dryRun reads only an already running registry.")
      return { targets, notes }
    }
    if (input.select === "orphans") {
      add({ kind: "machine.wake", machine: "matched orphan machines", optional: true, condition: "only a hibernated orphan is woken; running orphans are adopted without a charge", size: undefined })
      return { targets, notes }
    }
    for (const raw of itemsOf(input)) {
      const workId = typeof raw.workId === "string" ? raw.workId : ""
      const record = workId ? await recordOf(services, workId) : undefined
      const relabelOnly = record?.state === "open" && raw.labels !== undefined && Object.keys(raw).every((key) => key === "workId" || key === "labels")
      if (relabelOnly) {
        notes.push(`The relabel of ${workId} wakes nothing and creates nothing; it has no machine charge.`)
        continue
      }
      const labels = (raw.labels as WorkLabels | undefined) ?? record?.labels
      if (record?.state === "open" && record.machineId !== null && record.region !== null) {
        const phase = safePhase(services, record, workId)
        if (phase === "asleep") add({ kind: "machine.wake", workId, machine: record.machine, region: record.region, size: record.size, labels, hoursMax: null })
        else if (phase === "unknown") add({ kind: "machine.wake", workId, machine: record.machine, region: record.region, size: record.size, labels, optional: true, condition: "if the machine is hibernated", hoursMax: null })
        const asked = typeof raw.size === "string" ? (raw.size as Size) : undefined
        if (asked !== undefined && asked !== record.size) add({ kind: "machine.resize", workId, machine: record.machine, region: record.region, size: asked, labels, hoursMax: null })
        if (raw.repair === "reboot") add({ kind: "machine.reboot", workId, machine: record.machine, region: record.region, size: record.size, labels, optional: true, condition: "if the VM agent does not answer", hoursMax: null })
        if (phase !== "asleep" && phase !== "unknown" && asked === undefined && raw.repair === undefined) notes.push(`The work ${workId} already has a running machine; converging it adds no new machine charge.`)
        continue
      }
      const size = (typeof raw.size === "string" ? (raw.size as Size) : undefined) ?? record?.size ?? options.size
      const region = typeof raw.region === "string" && raw.region !== "auto" ? raw.region : undefined
      if (record?.pendingCreate !== undefined) {
        add({ kind: "machine.create", workId, machine: record.machine, ...(region ? { region } : {}), size, labels, optional: true, condition: "if the claimed create has not landed yet", createsMachine: true, hoursMax: null })
      } else if (typeof raw.machine === "string") {
        add({ kind: "machine.create", workId, machine: `oc-shared-${raw.machine}`, ...(region ? { region } : {}), size, labels, optional: true, condition: "if the shared machine does not exist yet", createsMachine: true, hoursMax: null })
      } else {
        add({ kind: "machine.create", workId, machine: workId ? `oc-${workId}` : "new machine", ...(region ? { region } : {}), size, labels, createsMachine: true, hoursMax: null })
      }
      if (options.buildGolden === "auto") {
        add({ kind: "golden.build", machine: "golden builder", ...(region ? { region } : {}), size, optional: true, condition: "if the golden image is missing", hoursMax: 2 })
      }
    }
    if (registryPlan !== undefined) {
      add({
        kind: "registry.create",
        machine: registryPlan.machine,
        ...(registryPlan.region ? { region: registryPlan.region } : {}),
        createsMachine: true,
        optional: true,
        condition: "if no registry machine exists yet",
        hoursMax: null,
        note: "ledger backup registry machine (default size)",
      })
    }
    return { targets, notes }
  }
  if (commit === "submit" || commit === "harvest" || commit === "exec") {
    if (commit === "harvest" && input.select !== undefined && input.dryRun !== true) {
      add({ kind: "machine.wake", machine: "matched works' machines", size: undefined, optional: true, condition: "only a hibernated machine is woken" })
      return { targets, notes }
    }
    if (commit === "harvest" && input.select !== undefined && input.dryRun === true) {
      notes.push("A dryRun selector reads matches only and changes nothing.")
      return { targets, notes }
    }
    for (const workId of itemIds(input)) {
      const record = await recordOf(services, workId)
      if (!record) {
        if (services.ledger === undefined) {
          add({ kind: "machine.wake", workId, machine: `oc-${workId}`, size: options.size, optional: true, condition: "if the work's machine exists and is asleep", hoursMax: null })
        }
        continue
      }
      const phase = safePhase(services, record, workId)
      const asleep = phase === "asleep"
      if (asleep) {
        if (commit === "exec" && input.wake !== true) {
          notes.push(`The machine of ${workId} is asleep and wake is false, so the call refuses MACHINE_ASLEEP without charging.`)
          continue
        }
        add({ kind: "machine.wake", workId, machine: record.machine, ...(record.region ? { region: record.region } : {}), size: record.size, labels: record.labels, hoursMax: null })
      } else if (phase === "unknown") {
        add({ kind: "machine.wake", workId, machine: record.machine, ...(record.region ? { region: record.region } : {}), size: record.size, labels: record.labels, optional: true, condition: "if the machine is asleep", hoursMax: null })
      } else {
        notes.push(`The work ${workId} already has a running machine; this adds no new machine charge.${commit === "submit" ? " The guest model's own provider spend is outside boxd machine billing and is not measured here." : ""}`)
      }
    }
    return { targets, notes }
  }
  if (commit === "resume") {
    for (const workId of itemIds(input)) {
      const record = await recordOf(services, workId)
      if (!record) {
        if (services.ledger === undefined) {
          add({ kind: "machine.wake", workId, machine: `oc-${workId}`, size: options.size, optional: true, condition: "if the work exists and its machine is asleep", hoursMax: null })
          add({ kind: "machine.create", workId, machine: `oc-${workId}`, size: options.size, optional: true, condition: "if the work exists and its machine is gone", createsMachine: true, hoursMax: null })
        }
        continue
      }
      const phase = safePhase(services, record, workId)
      const labels = record.labels
      if (phase === "asleep") add({ kind: "machine.wake", workId, machine: record.machine, ...(record.region ? { region: record.region } : {}), size: record.size, labels, hoursMax: null })
      else if (phase === "gone") {
        add({ kind: "machine.create", workId, machine: record.machine, ...(record.region ? { region: record.region } : {}), size: record.size, labels, createsMachine: true, hoursMax: null })
        if (options.buildGolden === "auto") add({ kind: "golden.build", machine: "golden builder", ...(record.region ? { region: record.region } : {}), size: record.size, optional: true, condition: "if the recorded image is missing", hoursMax: 2 })
      } else if (phase === "unknown") {
        add({ kind: "machine.wake", workId, machine: record.machine, ...(record.region ? { region: record.region } : {}), size: record.size, labels, optional: true, condition: "if the machine is asleep", hoursMax: null })
        add({ kind: "machine.create", workId, machine: record.machine, ...(record.region ? { region: record.region } : {}), size: record.size, labels, optional: true, condition: "if the machine is gone", createsMachine: true, hoursMax: null })
      } else notes.push(`The work ${workId} already has a running machine; resuming it adds no new machine charge.`)
    }
    return { targets, notes }
  }
  if (commit === "reassign") {
    const from = typeof input.from === "string" ? input.from : ""
    const record = from ? await recordOf(services, from) : undefined
    add({
      kind: "machine.rename",
      workId: from,
      machine: record?.machine ?? (from ? `oc-${from}` : "machine"),
      ...(record?.region ? { region: record.region } : {}),
      size: record?.size ?? options.size,
      labels: record?.labels,
      optional: record?.state !== "open" || record.machineId === null,
      condition: record?.state !== "open" || record.machineId === null ? "if this is an open work with a recorded machine" : undefined,
      hoursMax: null,
    })
    return { targets, notes }
  }
  if (commit === "golden") {
    if (input.prune === true) {
      notes.push("A prune removes snapshots for good but runs no builder and has no machine charge.")
      return { targets, notes }
    }
    const size = (typeof input.size === "string" ? (input.size as Size) : undefined) ?? options.size
    const named = typeof input.region === "string" && input.region !== "all" ? (input.region as Region) : undefined
    const regions = named ? [named] : options.regions
    const rebuild = input.rebuild === true
    if (input.warm === "all") {
      for (const repo of options.warm) {
        for (const region of regions) {
          add({ kind: "golden.build", machine: "golden builder", region, size, optional: !rebuild, condition: rebuild ? undefined : "if the warm image is missing", note: `Warm image for ${repo.repo}`, hoursMax: 2 })
        }
      }
      for (const region of regions) add({ kind: "golden.build", machine: "golden builder", region, size, optional: true, condition: "if the version's golden image is missing", hoursMax: 2 })
      if (options.warm.length === 0) notes.push("No warm repositories are configured, so a warm rebuild has no builder.")
      return { targets, notes }
    }
    if (typeof input.repo === "string") {
      for (const region of regions) {
        add({ kind: "golden.build", machine: "golden builder", region, size, optional: !rebuild, condition: rebuild ? undefined : "if the warm image is missing", hoursMax: 2 })
        add({ kind: "golden.build", machine: "golden builder", region, size, optional: true, condition: "if the version's golden image is missing", hoursMax: 2 })
      }
      return { targets, notes }
    }
    for (const region of regions) add({ kind: "golden.build", machine: "golden builder", region, size, optional: !rebuild, condition: rebuild ? undefined : "if the golden image is missing", hoursMax: 2 })
    return { targets, notes }
  }
  return { targets, notes }
}

function operationsView(targets: readonly PaidOperation[], quote: SpendRateQuote): SpendOperationView[] {
  return targets.map((target) => {
    const hourly = hourlyOf(target, quote)
    const hoursMax = target.kind === "golden.build" ? (target.hoursMax ?? 2) : (target.hoursMax ?? null)
    return {
      kind: target.kind,
      ...(target.workId !== undefined ? { workId: target.workId } : {}),
      ...(target.machine !== undefined ? { machine: target.machine } : {}),
      ...(target.region !== undefined ? { region: target.region } : {}),
      ...(target.size !== undefined ? { size: target.size } : {}),
      ...(target.condition !== undefined ? { condition: target.condition } : {}),
      optional: target.optional === true,
      hoursMax,
      hourlyEstimate: hourly.estimate,
      hourlyMaximum: hourly.maximum,
      ...(quote.usdMicros !== null ? { usdMicros: { hourlyEstimate: hourly.usdEstimate, hourlyMaximum: hourly.usdMaximum } } : { usdMicros: null }),
      ...(target.note !== undefined ? { note: target.note } : {}),
    }
  })
}

async function todayHoursOf(services: SpendServices, labels?: WorkLabels): Promise<number | undefined> {
  if (!services.ledger) return undefined
  try {
    const records = await services.ledger.list({ closed: true }, { call: { callId: "spend-preview", source: "boxd_status" } })
    const now = services.clock?.now() ?? new Date()
    const day = localDay(now)
    return records.reduce((sum, record) => {
      if (labels) {
        const wanted = Object.entries(labels).filter(([, value]) => value !== undefined)
        const matched = wanted.length === 0 || wanted.every(([key, value]) => record.labels?.[key as keyof WorkLabels] === value)
        if (!matched || Object.keys(labels).length === 0) return sum
      }
      const hours = hoursAt(record, now, rateQuote(services.cost).rates)
      return hours.day === day ? sum + Math.max(0, hours.todayRunningSeconds ?? 0) / 3600 : sum
    }, 0)
  } catch {
    return undefined
  }
}

/** Build the structured preview cost for a spend action; this never calls a provider. */
export async function previewSpend(
  services: SpendServices,
  commit: string,
  input: Readonly<Record<string, unknown>>,
  registryPlan?: { readonly machine: string; readonly region?: Region },
): Promise<SpendCostPreview> {
  const quote = rateQuote(services.cost, services.options.usdPerEur)
  const { targets, notes } = await resolveSpendTargets(services, commit, input, registryPlan)
  const operations = operationsView(targets, quote)
  const ceiling = ceilingOf(services.options, targets.find((target) => target.labels !== undefined)?.labels)
  const hasPaid = operations.length > 0
  const charge: SpendCostPreview["charge"] = !hasPaid ? "none" : operations.some((operation) => !operation.optional) ? "confirmed" : "conditional"
  const sizedOps = operations.filter((operation) => operation.hourlyEstimate !== null && operation.hourlyMaximum !== null)
  const knownSizes = operations.length > 0 && sizedOps.length === operations.length
  const estimatePerHour = hasPaid && sizedOps.length > 0 ? round6(sizedOps.reduce((sum, operation) => sum + (operation.hourlyEstimate ?? 0), 0)) : null
  const maxPerHour = hasPaid && sizedOps.length > 0 ? round6(sizedOps.reduce((sum, operation) => sum + (operation.hourlyMaximum ?? 0), 0)) : null
  const maxHours = hasPaid && operations.every((operation) => operation.hoursMax !== null) ? operations.reduce((sum, operation) => sum + (operation.hoursMax ?? 0), 0) : null
  const maxAmount = maxPerHour !== null && maxHours !== null ? round6(maxPerHour * maxHours) : null
  const unknown: string[] = []
  if (hasPaid && !quote.priceKnown && quote.problem) unknown.push(quote.problem)
  if (hasPaid && quote.provenance.gap) unknown.push(quote.provenance.gap)
  if (hasPaid && !knownSizes) unknown.push("One or more paid targets has no resolved machine size, so its hourly price is unknown until commit.")
  if (hasPaid) unknown.push("Written disk is billed per GiB and is estimated at 20 GiB in the maximum, not bounded by it.")
  if (operations.some((operation) => operation.kind !== "golden.build")) unknown.push("Machine running time continues until it is hibernated or dropped; no call bounds it by itself.")
  for (const note of notes) unknown.push(note)

  const usedHours = ceiling.caps.machineHours !== undefined ? await todayHoursOf(services, targets.find((target) => target.labels !== undefined)?.labels) : undefined
  const usedInfo: SpendCeilingInfo = {
    ...ceiling,
    ...(usedHours !== undefined && ceiling.caps.machineHours !== undefined
      ? {
          used: { machineHours: round6(usedHours) },
          remaining: { machineHours: Math.max(0, ceiling.caps.machineHours - usedHours) },
        }
      : ceiling.caps.daily !== undefined
        ? { note: "The daily cost ceiling is revalidated against boxd usage and the rate card immediately before dispatch." }
        : {}),
  }

  let allowed = true
  let refusal: SpendCostPreview["refusal"]
  if (hasPaid) {
    if (!quote.priceKnown) {
      allowed = false
      refusal = refusalFor("SPEND_UNPRICED", quote.problem)
    } else if (usedHours !== undefined && ceiling.caps.machineHours !== undefined) {
      const confirmedHours = operations.filter((operation) => !operation.optional).reduce((sum, operation) => sum + (operation.hoursMax ?? 0), 0)
      if (usedHours >= ceiling.caps.machineHours || (confirmedHours > 0 && usedHours + confirmedHours > ceiling.caps.machineHours)) {
        const optionName = ceilingOptionNames(services.options, "machineHours")
        allowed = false
        refusal = refusalFor("BUDGET_REACHED", `Today's machine-hours (${round6(usedHours).toFixed(2)} h)${confirmedHours > 0 ? ` plus this plan's ${round6(confirmedHours).toFixed(2)} h bound` : ""} exceed the configured limit ${optionName} (${ceiling.caps.machineHours.toFixed(2)} h); nothing was charged.`, {
          operation: commit,
          option: optionName,
          bound: confirmedHours > 0 ? round6(confirmedHours) : null,
          machineHours: { today: round6(usedHours), cap: ceiling.caps.machineHours },
        })
      }
    }
    if (allowed && ceiling.caps.daily !== undefined) {
      const cached = (services.cost as { cachedBudget?: () => { readonly today?: number | null; readonly daily?: number } | undefined } | undefined)?.cachedBudget?.()
      if (cached !== undefined && typeof cached.today === "number" && cached.today >= ceiling.caps.daily) {
        const optionName = ceilingOptionNames(services.options, "daily")
        allowed = false
        refusal = refusalFor("BUDGET_REACHED", `Today's machine cost (${quote.rates.currency} ${cached.today.toFixed(2)}) has reached the configured limit ${optionName} (${quote.rates.currency} ${ceiling.caps.daily.toFixed(2)}); nothing was charged.`, {
          operation: commit,
          option: optionName,
          today: cached.today,
          daily: ceiling.caps.daily,
        })
      }
    }
  }

  const usdPerHour = (() => {
    if (quote.usdMicros === null || maxPerHour === null || maxPerHour === 0) return null
    if (quote.conversion !== undefined) {
      if (!knownSizes) return null
      const terms = operations.flatMap((operation) => {
        if (operation.size === undefined) return []
        return [
          [SIZE_VCPU[operation.size], quote.rates.vcpuHour],
          [sizeRam(operation.size), quote.rates.ramGiBHour],
          [DISK_GIB_ESTIMATE, quote.rates.diskGiBHour],
        ]
      })
      return sumProductsToUsdMicrosCeil(terms, quote.conversion.usdPerEur)
    }
    return operations.every((operation) => operation.usdMicros?.hourlyMaximum !== null)
      ? operations.reduce((sum, operation) => sum + (operation.usdMicros?.hourlyMaximum ?? 0), 0)
      : null
  })()
  const usdAmount = (() => {
    if (quote.usdMicros === null || maxPerHour === null || maxHours === null) return null
    if (quote.conversion !== undefined) {
      if (!knownSizes) return null
      const terms = operations.flatMap((operation) => {
        if (operation.size === undefined || operation.hoursMax === null) return []
        return [
          [operation.hoursMax, SIZE_VCPU[operation.size], quote.rates.vcpuHour],
          [operation.hoursMax, sizeRam(operation.size), quote.rates.ramGiBHour],
          [operation.hoursMax, DISK_GIB_ESTIMATE, quote.rates.diskGiBHour],
        ]
      })
      return sumProductsToUsdMicrosCeil(terms, quote.conversion.usdPerEur)
    }
    return operations.every((operation) => operation.usdMicros?.hourlyMaximum !== null)
      ? operations.reduce((sum, operation) => sum + (operation.usdMicros?.hourlyMaximum ?? 0) * (operation.hoursMax ?? 0), 0)
      : null
  })()
  return {
    billable: hasPaid,
    charge,
    operations,
    currency: quote.priceKnown ? quote.rates.currency : null,
    priceKnown: quote.priceKnown,
    rates: quote.priceKnown
      ? { vcpuHour: quote.rates.vcpuHour, ramGiBHour: quote.rates.ramGiBHour, diskGiBHour: quote.rates.diskGiBHour, ratesSource: quote.rates.source }
      : null,
    rateProvenance: quote.provenance,
    usdMicros: quote.usdMicros,
    ...(quote.conversion ? { conversion: quote.conversion } : {}),
    estimate: hasPaid && estimatePerHour !== null ? { perHour: estimatePerHour, basis: "idle estimate at the current rate card and 1 GiB default reading plus 20 GiB disk estimate" } : null,
    maximum: hasPaid
      ? {
          hours: maxHours,
          perHour: maxPerHour,
          amount: maxAmount,
          guaranteed: false,
          unknown: [
            ...(maxHours === null ? ["the operation's running time is not bounded"] : []),
            "written disk beyond the 20 GiB estimate",
          ],
          usdMicros: quote.usdMicros !== null && maxPerHour !== null ? { perHour: usdPerHour, amount: usdAmount } : null,
        }
      : null,
    ceiling: usedInfo,
    allowed,
    ...(refusal ? { refusal } : {}),
    unknown,
    notes,
  }
}

/** The preview cost used as the approved bound in a commit's plan context. */
export interface SpendPlanBound {
  readonly cost: SpendCostPreview
}

/** The detailed spend preview carried in a plan's output, beside the register's numeric cost bound. */
export function planPreviewCost(plan: unknown): SpendCostPreview | undefined {
  const answer = plan as { readonly output?: { readonly cost?: unknown }; readonly cost?: unknown } | undefined
  const candidate = answer?.output?.cost ?? answer?.cost
  return typeof candidate === "object" && candidate !== null && !Array.isArray(candidate) ? (candidate as SpendCostPreview) : undefined
}

export type PreviewCostBound =
  | { readonly usd_micros: number; readonly kind: "bound" }
  | { readonly kind: "unknown"; readonly unit: string; readonly limit?: number; readonly estimate?: number; readonly note?: string }

/**
 * The cost bound a spend preview states for the register. Only uncharged calls and exact safe-integer USD totals report
 * `usd_micros`; hourly or non-USD billing reports `{ kind: "unknown", unit, estimate?, limit?, note? }`, never 0.
 */
export function previewCostBound(cost: SpendCostPreview | undefined): PreviewCostBound {
  if (cost === undefined || !cost.billable) return { usd_micros: 0, kind: "bound" }
  const amount = cost.maximum?.usdMicros?.amount
  if (typeof amount === "number" && Number.isFinite(amount) && Number.isSafeInteger(amount) && amount >= 0) {
    return { usd_micros: amount, kind: "bound" }
  }
  const currency = typeof cost.currency === "string" && cost.currency.trim() !== "" ? cost.currency.trim() : undefined
  const unit = (currency ? `${currency} per hour` : "machine-hour").slice(0, 40)
  const estimate = cost.estimate?.perHour
  const limit = cost.maximum?.perHour
  const hasEstimate = typeof estimate === "number" && Number.isFinite(estimate) && estimate >= 0
  const hasLimit = typeof limit === "number" && Number.isFinite(limit) && limit >= 0
  const notes: string[] = []
  if (cost.maximum?.hours !== null && cost.maximum?.hours !== undefined && cost.maximum.amount !== null) {
    notes.push(`bounded at ${cost.maximum.hours} h (max ${currency ?? "unit"} ${cost.maximum.amount})`)
  }
  if (cost.conversion !== undefined && typeof cost.maximum?.usdMicros?.perHour === "number") {
    notes.push(`at ${cost.conversion.usdPerEur} USD/EUR = USD ${formatUsdMicros(cost.maximum.usdMicros.perHour)}/h`)
  } else if (currency === "EUR" && cost.conversion === undefined) {
    notes.push('set option "usdPerEur" for signed grants')
  }
  if (cost.operations.some((op) => op.kind === "registry.create")) {
    notes.push("registry machine rate is additional (default size)")
  } else if (!hasEstimate && !hasLimit) {
    notes.push(currency ? "size unknown until commit; bills until stopped or dropped" : "price unknown; bills until stopped or dropped")
  }
  const note = notes.length > 0 ? notes.join("; ").slice(0, 160) : undefined
  return {
    kind: "unknown",
    unit,
    ...(hasEstimate ? { estimate } : {}),
    ...(hasLimit ? { limit } : {}),
    ...(note !== undefined ? { note } : {}),
  }
}

const paidOperations = new Map<string, PaidOperation[]>()
const planBounds = new Map<string, SpendPlanBound>()
const MAX_TRACES = 512

function trimMap<T>(map: Map<string, T>): void {
  while (map.size > MAX_TRACES) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

/** Remember the preview's cost bound for the commit that uses its planId. */
export function rememberPlanBound(callId: string | undefined, cost: SpendCostPreview): void {
  if (!callId) return
  planBounds.set(callId, { cost })
  trimMap(planBounds)
}

/** Drop the plan bound after the commit ends. */
export function forgetPlanBound(callId: string | undefined): void {
  if (callId) planBounds.delete(callId)
}

/** Clear any paid-operation trace before a handler run. */
export function clearPaidOperations(callId: string | undefined): void {
  if (callId) paidOperations.delete(callId)
}

/** Record a paid operation that was actually dispatched successfully by its provider call. */
export function notePaid(callId: string | undefined, operation: PaidOperation): void {
  if (!callId) return
  const list = paidOperations.get(callId)
  if (list) list.push(operation)
  else paidOperations.set(callId, [operation])
  trimMap(paidOperations)
}

/** Take the paid operations recorded for one call. */
export function takePaidOperations(callId: string | undefined): PaidOperation[] {
  if (!callId) return []
  const list = paidOperations.get(callId) ?? []
  paidOperations.delete(callId)
  return list
}

async function fallbackAssertSpend(services: SpendServices, op: OpContext, facts: SpendFacts, ceiling: SpendCeilingInfo): Promise<void> {
  const cost = services.cost as (CostPort & { assertBudget?: (call: CallTag) => Promise<void> }) | undefined
  if (ceiling.caps.daily !== undefined && (!cost || typeof cost.assertBudget !== "function")) {
    const optionName = ceilingOptionNames(services.options, "daily")
    const missing = `The configured limit ${optionName} cannot be measured without a cost service or an owner/admin usage read; remove ${optionName}, configure machineHours, or sign in as an owner or admin.`
    throw boxdError("SPEND_UNBOUNDED", missing, { operation: facts.operation, option: optionName, missing })
  }
  if (cost && typeof cost.assertBudget === "function") await cost.assertBudget(op.call)
  const caps = ceiling.caps
  if (caps.machineHours !== undefined) {
    const used = await todayHoursOf(services, facts.labels)
    if (used !== undefined) {
      if (used >= caps.machineHours || (facts.maxHours != null && used + facts.maxHours > caps.machineHours)) {
        const optionName = ceilingOptionNames(services.options, "machineHours")
        throw boxdError("BUDGET_REACHED", `Today's machine-hours, ${round6(used).toFixed(2)} h, ${facts.maxHours != null ? `plus this operation's ${facts.maxHours.toFixed(2)} h bound, ` : ""}have reached the configured limit ${optionName} (${caps.machineHours.toFixed(2)} h). A call that would make a machine run is refused.`, {
          operation: facts.operation,
          option: optionName,
          bound: facts.maxHours ?? null,
          machineHours: { today: round6(used), cap: caps.machineHours },
        })
      }
    }
  }
  if (caps.daily !== undefined && cost && typeof cost.budget === "function") {
    let state: Awaited<ReturnType<CostPort["budget"]>>
    try {
      state = await cost.budget(op.call)
    } catch {
      state = undefined
    }
    if (state?.daily !== undefined && state.today !== null) {
      if (state.today >= state.daily || (facts.maxCost != null && state.today + facts.maxCost > state.daily)) {
        const optionName = ceilingOptionNames(services.options, "daily")
        throw boxdError("BUDGET_REACHED", `Today's machine cost, ${state.today.toFixed(2)}${facts.maxCost != null ? `, plus this operation's ${facts.maxCost.toFixed(2)} bound,` : ""} has reached the configured limit ${optionName} (${state.daily.toFixed(2)}). A call that would make a machine run is refused.`, {
          operation: facts.operation,
          option: optionName,
          bound: facts.maxCost ?? null,
          today: state.today,
          daily: state.daily,
        })
      }
    }
  }
}

/** Revalidate any configured ceiling and current price immediately before a paid provider mutation; never dispatches itself. */
export async function guardPaid(services: SpendServices, op: OpContext, operation: PaidOperation): Promise<void> {
  const quote = rateQuote(services.cost, services.options.usdPerEur)
  if (!quote.priceKnown) throw boxdError("SPEND_UNPRICED", quote.problem ?? "The price for this paid machine operation could not be established.", { operation: operation.kind })
  const ceiling = ceilingOf(services.options, operation.labels)
  const plan = planBounds.get(op.call.callId)?.cost
  if (plan) {
    if (plan.charge === "none" || ceilInPlan(plan, operation) === false) {
      throw boxdError("SPEND_CHANGED", `The plan showed no paid ${operation.kind} on this target, and the state changed before commit; plan again before spending. Nothing was charged.`, { operation: operation.kind })
    }
  }
  if (!ceiling.enforceable) return
  const hourly = hourlyOf(operation, quote)
  const hoursBound = operation.kind === "golden.build" ? (operation.hoursMax ?? 2) : 1
  const maxCost = hourly.maximum === null ? null : round6(hourly.maximum * hoursBound)
  const facts: SpendFacts = {
    operation: operation.kind,
    ...(operation.labels !== undefined ? { labels: operation.labels } : {}),
    maxHours: operation.hoursMax ?? null,
    maxCost,
    ...(operation.createsMachine === true ? { createsMachine: true } : {}),
  }
  const cost = services.cost as (CostPort & { assertSpend?: (context: CallTag, facts: SpendFacts) => Promise<SpendCeilingReceipt> }) | undefined
  if (cost && typeof cost.assertSpend === "function") await cost.assertSpend(op.call, facts)
  else await fallbackAssertSpend(services, op, facts, ceiling)
}

function ceilInPlan(plan: SpendCostPreview, operation: PaidOperation): boolean {
  if (plan.operations.length === 0) return false
  if (plan.operations.some((entry) => entry.kind === operation.kind && (!entry.optional || plan.charge === "conditional"))) return true
  return plan.charge !== "none"
}

/** Build a commit's truthful usage answer from the operations actually dispatched in this call. */
export async function commitSpendUsage(services: SpendServices, _commit: string, call: { readonly id?: string; readonly plan?: unknown }, operations: readonly PaidOperation[]): Promise<SpendUsageReport> {
  const quote = rateQuote(services.cost, services.options.usdPerEur)
  const planCost = planPreviewCost(call.plan)
  const views = operationsView(operations, quote)
  const rates = quote.priceKnown
    ? { vcpuHour: quote.rates.vcpuHour, ramGiBHour: quote.rates.ramGiBHour, diskGiBHour: quote.rates.diskGiBHour, ratesSource: quote.rates.source }
    : null
  const rateProvenance = quote.priceKnown ? quote.provenance : null
  const base = {
    operations: views,
    rates,
    rateProvenance,
    usdMicros: quote.usdMicros,
    ...(quote.conversion ? { conversion: quote.conversion } : {}),
    maximum: planCost?.maximum ?? null,
  }
  if (operations.length === 0) {
    return {
      ...base,
      maximum: null,
      state: "uncharged",
      settlement: "uncharged",
      uncertain: false,
      billable: false,
      estimate: null,
      measured: null,
      metered: { status: "not-needed", amount: null, currency: null, source: "boxd manage usage", reason: "No paid provider operation was dispatched; nothing is owed for this call." },
      charged: { status: "not-needed", amount: null, currency: null, source: "boxd manage billing activity", reason: "No paid provider operation was dispatched; nothing is owed for this call." },
      reason: null,
      next: null,
      reconciliation: null,
      reservation: null,
    }
  }
  const workIds = [...new Set(operations.flatMap((operation) => (operation.workId === undefined ? [] : [operation.workId])))]
  const now = services.clock?.now() ?? new Date()
  const records = []
  for (const workId of workIds) {
    const record = await recordOf(services, workId)
    if (!record) continue
    const hours = hoursAt(record, now, quote.rates)
    records.push({ workId, hours })
  }
  const works = records.map(({ workId, hours }) => {
    const cost = hours.cost ?? 0
    return {
      workId,
      seconds: {
        existed: Math.max(0, Math.round(hours.existedSeconds)),
        running: Math.max(0, Math.round(hours.runningSeconds)),
        asleep: Math.max(0, Math.round(hours.asleepSeconds ?? 0)),
      },
      estimate: {
        amount: cost > 0 ? money(cost) : null,
        currency: hours.currency ?? quote.rates.currency,
        ratesSource: hours.ratesSource ?? quote.rates.source,
      },
    }
  })
  const totals = works.reduce(
    (sum, work) => ({
      existed: sum.existed + work.seconds.existed,
      running: sum.running + work.seconds.running,
      asleep: sum.asleep + work.seconds.asleep,
      amount: round6(sum.amount + (work.estimate.amount ?? 0)),
    }),
    { existed: 0, running: 0, asleep: 0, amount: 0 },
  )
  const measured = {
    source: "plugin ledger counters" as const,
    independent: false as const,
    seconds: { existed: totals.existed, running: totals.running, asleep: totals.asleep },
    works,
    dispatched: operations.length,
    note: works.length > 0
      ? "Measured locally from ledger phase changes and guest readings; not independently verified provider billing usage."
      : "No ledger work counters exist for this operation (for example a golden builder); the dispatched operation count is local, and no provider billing usage was read.",
  }
  const estimateAmount = works.length > 0 && totals.amount > 0 ? totals.amount : null
  const estimate = estimateAmount !== null
    ? {
        kind: "ledger-estimate" as const,
        amount: estimateAmount,
        currency: works[0]?.estimate.currency ?? quote.rates.currency,
        ratesSource: works[0]?.estimate.ratesSource ?? quote.rates.source,
        basis: "ledger phase counters priced at the current rate card; an estimate, not a charge",
      }
    : planCost?.estimate != null
      ? {
          kind: "plan-estimate" as const,
          amount: planCost.maximum?.amount ?? null,
          currency: planCost.currency,
          ratesSource: quote.rates.source,
          basis: "the preview's numeric bound is retained as an estimate; no elapsed ledger charge is available yet",
        }
      : null
  const closed = new Date(now)
  closed.setDate(closed.getDate() - 1)
  const day = localDay(closed)
  const reservationId = call.id ?? null
  let recorded = false
  if (services.ledgerRoot !== undefined) {
    try {
      const safe = encodeURIComponent(reservationId ?? "unnamed")
      await writeJsonAtomic(join(services.ledgerRoot, "v1", "spend-reservations", `${safe}.json`), {
        format: 1,
        callId: reservationId,
        state: "retained-uncertain",
        at: now.toISOString(),
        operations: views.map((operation) => ({ kind: operation.kind, workId: operation.workId, machine: operation.machine, region: operation.region, size: operation.size, hoursMax: operation.hoursMax, hourlyMaximum: operation.hourlyMaximum })),
        rates: base.rates,
        rateProvenance: base.rateProvenance,
        estimate,
        measured,
        next: "Reconcile the next closed local day with boxd_status({ include: [\"cost\"], day: \"<YYYY-MM-DD>\" }) once boxd marks that day's usage complete; do not retry the paid operation.",
      })
      recorded = true
    } catch {
      recorded = false
    }
  }
  return {
    ...base,
    state: "uncertain",
    settlement: "uncertain",
    uncertain: true,
    billable: true,
    estimate,
    measured,
    reservation: { id: reservationId, state: "retained-uncertain", recorded },
    metered: {
      status: "unknown",
      amount: null,
      currency: null,
      source: "boxd manage usage",
      reason: "Provider metered usage is not read synchronously by this commit and boxd's usage read is owner/admin-only and lags completion.",
    },
    charged: {
      status: "unknown",
      amount: null,
      currency: null,
      source: "boxd manage billing activity",
      reason: "Provider billing activity settles asynchronously and is not read synchronously by this commit.",
    },
    reason: "A paid provider operation was dispatched, and no independently verified post-dispatch measured usage settled its cost; the reservation remains unsettled and uncertain.",
    next: "Do not retry the paid operation. Reconcile the next closed local day with boxd_status({ include: [\"cost\"], day: \"<YYYY-MM-DD>\" }) once boxd marks that day's usage complete.",
    reconciliation: {
      tool: "boxd_status",
      input: { include: ["cost"], day },
      note: "The day's metered and charged figures are authoritative once boxd marks the day complete; the commit's own ledger figures are an estimate only.",
    },
  }
}
