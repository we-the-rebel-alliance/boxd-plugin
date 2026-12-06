/**
 * A past day's machine cost by product, reconciled with boxd's metered usage and billing activity (#134, #197). The
 * estimate is the ledger's own: the watcher's cost event for the day when it wrote one, else the counters' part of that
 * day, closed works included. The metered figure is one `manage usage` read for the day's local midnight to the next,
 * matched to works by machine id; a shared machine's cost is split across its slot works in proportion to their
 * estimates, so it is counted once. The charged figure is one `manage billing activity` read for the same window: its
 * `usage_charge` entries summed, since that is what boxd actually charged the organisation. The line with
 * `product: null` is the rest of boxd's day total that no work of this ledger held, so the lines sum to boxd's total.
 */
import { boxdError } from "../errors.js"
import { dayStart } from "../ledger/hours.js"
import type { WorkRecord } from "../ledger/types.js"
import type { BillingActivity, Rates, Usage, WorkEvent } from "../ports.js"
import type { ReconcileBlock, ReconcileLine } from "../results.js"
import { endedDays } from "./days.js"
import { money } from "./rates.js"

/** The line for works without a `product` label. */
export const UNLABELLED = "unlabelled"

/** A local `YYYY-MM-DD`'s bounds, in boxd's own time form. */
export function dayBounds(day: string): { readonly start: Date; readonly end: Date; readonly since: string; readonly until: string } {
  const start = dayStart(day)
  if (!start) throw boxdError("NAME_INVALID", `day "${day}" is not a local YYYY-MM-DD date.`, { field: "day" })
  const end = new Date(start)
  end.setDate(end.getDate() + 1)
  const iso = (value: Date) => value.toISOString().replace(/\.\d{3}Z$/, "Z")
  return { start, end, since: iso(start), until: iso(end) }
}

/** Whether the work's machine existed during the day: created before its end, and not closed before its start. */
function overlaps(record: WorkRecord, start: number, end: number): boolean {
  const created = Date.parse(record.createdAt)
  if (!Number.isNaN(created) && created >= end) return false
  const closed = record.closed === undefined ? Number.NaN : Date.parse(record.closed.at)
  return Number.isNaN(closed) || closed > start
}

/**
 * The work's estimate for the day, from the cost event when the watcher wrote one, else from its counters. A day a phase
 * change kept on the record is exact (#251), so a work whose counters have moved past midnight still answers for the day
 * it left; otherwise the counters are split at that day as before.
 */
function estimateOf(record: WorkRecord, event: WorkEvent | undefined, day: string, end: Date, rates: Rates): number {
  if (event?.cost !== undefined) return event.cost.amount
  const hours = record.hours
  if (!hours) return 0
  const kept = (hours.ended ?? []).find((entry) => entry.day === day)
  if (kept) return kept.amount
  const last = Date.parse(hours.at)
  // Counters counted from a change after the day's end no longer hold that day; its event would.
  if (!Number.isNaN(last) && last >= end.getTime()) return 0
  const found = endedDays(hours, end, {
    rates,
    size: record.size,
    ...(hours.reading ? { reading: hours.reading } : {}),
    ...(hours.share !== undefined ? { share: hours.share } : {}),
  }).find((entry) => entry.day === day)
  return found?.amount ?? 0
}

const byProduct = (a: string, b: string) =>
  a === UNLABELLED ? (b === UNLABELLED ? 0 : 1) : b === UNLABELLED ? -1 : a.localeCompare(b)

/** A difference rounded like money, with `-0` read as zero. */
const difference = (estimate: number, metered: number) => money(estimate - metered) || 0

/** What boxd charged for the window: its `usage_charge` entries only, whose signed amounts are negative. */
function chargedOf(billing: BillingActivity): number | null {
  if (!billing.available) return null
  return money(billing.entries.filter((entry) => entry.kind === "usage_charge").reduce((sum, entry) => sum - entry.amount, 0))
}

/**
 * One machine's metered cost across the works that held it, in proportion to their estimates, or evenly when they have
 * none. The last share takes the rounding remainder, so the shares add up to the machine's figure exactly.
 */
function split(cost: number, holders: ReadonlyArray<{ readonly estimate: number }>): number[] {
  const total = holders.reduce((sum, holder) => sum + Math.max(0, holder.estimate), 0)
  const values = holders.map((holder, index) =>
    index === holders.length - 1 ? 0 : money(cost * (total > 0 ? Math.max(0, holder.estimate) / total : 1 / holders.length)),
  )
  values[values.length - 1] = money(cost - values.reduce((sum, value) => sum + value, 0))
  return values
}

/** The day's reconciliation, from records, the day's cost events, one usage read and one billing activity read. */
export function reconcileDay(input: {
  readonly day: string
  readonly start: Date
  readonly end: Date
  readonly records: readonly WorkRecord[]
  readonly events: readonly WorkEvent[]
  readonly usage: Usage
  readonly billing: BillingActivity
  readonly rates: Rates
}): ReconcileBlock {
  const { day, start, end, records, events, usage, billing, rates } = input
  const charged = usage.available ? chargedOf(billing) : null
  const unavailable = usage.available ? (billing.available ? undefined : billing.reason) : usage.reason
  const costOf = new Map<string, WorkEvent>()
  for (const event of events) if (event.cost?.day === day) costOf.set(event.workId, event)
  const works = records.filter((record) => overlaps(record, start.getTime(), end.getTime())).map((record) => ({
    workId: record.workId,
    product: record.labels?.product ?? UNLABELLED,
    machineId: record.machineId,
    estimate: estimateOf(record, costOf.get(record.workId), day, end, rates),
  }))
  const products = new Map<string, { works: number; estimate: number }>()
  for (const work of works) {
    const line = products.get(work.product) ?? { works: 0, estimate: 0 }
    products.set(work.product, { works: line.works + 1, estimate: line.estimate + work.estimate })
  }
  const productsSorted = [...products.entries()].sort((a, b) => byProduct(a[0], b[0]))

  if (!usage.available) {
    const lines: ReconcileLine[] = productsSorted.map(([product, line]) => ({
      product,
      works: line.works,
      estimate: money(line.estimate),
      metered: null,
      difference: null,
    }))
    return {
      day,
      currency: rates.currency,
      complete: false,
      ...(unavailable === undefined ? {} : { unavailable }),
      charged,
      lines,
      totals: { estimate: money(lines.reduce((sum, line) => sum + line.estimate, 0)), metered: null, difference: null, chargedDifference: null },
    }
  }

  // Each machine's metered cost goes to the works that held it, split as the ledger splits it: in proportion to their
  // estimates, or evenly when they have none. A machine with no work here is the rest of boxd's total.
  const byMachine = new Map<string, Array<{ product: string; estimate: number }>>()
  for (const work of works) {
    if (work.machineId === null) continue
    byMachine.set(work.machineId, [...(byMachine.get(work.machineId) ?? []), { product: work.product, estimate: work.estimate }])
  }
  const metered = new Map<string, number>()
  let matched = 0
  for (const machine of usage.machines) {
    const holders = byMachine.get(machine.machineId)
    if (holders === undefined || holders.length === 0) continue
    matched += machine.cost
    const values = split(machine.cost, holders)
    holders.forEach((holder, index) => {
      metered.set(holder.product, (metered.get(holder.product) ?? 0) + (values[index] ?? 0))
    })
  }
  const lines: ReconcileLine[] = productsSorted.map(([product, line]) => {
    const estimate = money(line.estimate)
    const figures = money(metered.get(product) ?? 0)
    return { product, works: line.works, estimate, metered: figures, difference: difference(estimate, figures) }
  })
  const unheld = money(usage.total - matched)
  lines.push({ product: null, works: 0, estimate: 0, metered: unheld, difference: difference(0, unheld) })
  const estimate = lines.reduce((sum, line) => sum + line.estimate, 0)
  const total = lines.reduce((sum, line) => sum + (line.metered ?? 0), 0)
  return {
    day,
    currency: usage.currency,
    complete: usage.complete,
    ...(unavailable === undefined ? {} : { unavailable }),
    charged,
    lines,
    totals: {
      estimate: money(estimate),
      metered: money(total),
      difference: difference(estimate, total),
      chargedDifference: charged === null ? null : difference(total, charged),
    },
  }
}
