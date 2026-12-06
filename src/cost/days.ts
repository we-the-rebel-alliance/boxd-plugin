/**
 * The local days a work's counters cover before `at`, split at every local midnight and priced, so the watcher can
 * append one cost event for each day that ended. This is #132's read of #130's counters: it adds no counter of its own,
 * and a day already reported is dropped by `appendEventOnce`'s marker.
 *
 * The counters keep each day whose midnight a phase change crossed in `hours.ended` (#251), with the exact seconds and
 * money that day had, so a work that changes phase or closes after midnight still reports the day it left. A day in
 * `ended` wins over the same day split from `hours.at`, which no longer holds it.
 */
import { isRunning, money, perHour } from "./rates.js"
import { dayStart, localDay, nextDay } from "../ledger/hours.js"
import type { CostSeconds, MeteredDay, MeteredHours, Phase } from "../ledger/types.js"
import type { Rates, Reading, Size } from "../ports.js"

export interface Pricing {
  readonly rates: Rates
  readonly size: Size
  readonly reading?: Reading
  readonly share?: number
}

const exists = (phase: Phase) => phase !== "gone" && phase !== "closed"

/** The first instant of a local `YYYY-MM-DD` day. */
function midnightOf(day: string): Date {
  const start = dayStart(day)
  if (!start) throw new Error(`"${day}" is not a local YYYY-MM-DD day`)
  return start
}

const add = (seconds: CostSeconds, phase: Phase, elapsed: number): CostSeconds => ({
  existed: seconds.existed + (exists(phase) ? elapsed : 0),
  running: seconds.running + (isRunning(phase) ? elapsed : 0),
  asleep: seconds.asleep + (phase === "asleep" ? elapsed : 0),
})

/**
 * The local days before `at` that the record's counters cover, from its first unfinished day to yesterday, split at local
 * midnight and priced at the given reading and share. A day the counters already ended is taken as it was kept; the
 * first day after those starts from the counters' `today*` figures, and every later day starts from zero.
 */
export function endedDays(hours: MeteredHours, at: Date, pricing: Pricing): MeteredDay[] {
  const today = localDay(at)
  const kept = (hours.ended ?? []).filter((entry) => entry.day < today)
  const from = kept.length > 0 ? nextDay(kept[kept.length - 1]?.day ?? hours.day) : hours.day
  const hourRate = perHour(hours.phase, pricing.size, pricing.reading ?? hours.reading, pricing.rates) * (pricing.share ?? hours.share ?? 1)
  const last = Date.parse(hours.at)
  const since = Number.isNaN(last) ? at.getTime() : Math.min(last, at.getTime())
  const days: MeteredDay[] = [...kept]
  for (let midnight = midnightOf(from); localDay(midnight) < today; midnight.setDate(midnight.getDate() + 1)) {
    const day = localDay(midnight)
    const end = new Date(midnight)
    end.setDate(end.getDate() + 1)
    const elapsed = Math.max(0, end.getTime() - Math.max(since, midnight.getTime())) / 1000
    const own = day === hours.day
    const base = own
      ? { existed: hours.todayExistedSeconds, running: hours.todayRunningSeconds, asleep: hours.todayAsleepSeconds }
      : { existed: 0, running: 0, asleep: 0 }
    days.push({
      day,
      seconds: add(base, hours.phase, elapsed),
      amount: money((own ? hours.todayCost : 0) + hourRate * (elapsed / 3600)),
      currency: own ? hours.currency : pricing.rates.currency,
      ratesSource: own ? hours.ratesSource : pricing.rates.source,
    })
  }
  return days
}
