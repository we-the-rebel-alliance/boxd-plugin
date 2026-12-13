/**
 * Cost lines in the plugin's durable local spool (principles decision 0053 §§9, 16): each daily `WorkEventCost` the
 * watcher appends is also written as one 18-field `cost.line@2` CloudEvent to the plugin's `events.jsonl` spool, and
 * the host's shipper sends it with the host's credential. The plugin never opens OTLP itself.
 *
 * The line carries the work's `product` label as `app` and `role` as `service` (defaulting to `boxd` and `works`), the
 * ledger's daily machine hours and estimated amount, `ratesSource` as `price_version`, and a 12-hex digest of
 * `<workId>:<day>` as `request_id`. Nothing content-bearing or person-identifying is written.
 */
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  type CostLine,
  createEvent,
  createEventLog,
  type EventLog,
  type TelemetryEvent,
} from "@we-the-rebel-alliance/plugin-contract/telemetry"
import { PLUGIN_ID } from "../constants.js"
import type { WorkRecord } from "../ledger/types.js"
import { VERSION } from "../manifest.js"
import type { Rates, WorkEvent } from "../ports.js"

/** The watcher's sink: one cost event, and the rates it was priced at. */
export interface CostTelemetry {
  send(record: WorkRecord, event: WorkEvent, rates: Rates, signal?: AbortSignal): Promise<void>
}

export interface SpoolCostOptions {
  /** The JSON Lines spool file; defaults to `<data root>/opencode/plugin-data/boxd/events.jsonl`. */
  readonly path?: string
}

/** The default spool path matching `plugin-contract` (`$XDG_DATA_HOME/opencode/plugin-data/<plugin>/events.jsonl`). */
export function defaultTelemetryPath(pluginId = PLUGIN_ID): string {
  const data = process.env["XDG_DATA_HOME"] || join(homedir(), ".local", "share")
  return join(data, "opencode", "plugin-data", pluginId, "events.jsonl")
}

/** The one decimal place a quantity keeps: six is enough for a second of a day. */
const rounded = (value: number, places = 6): number => (Number.isFinite(value) ? Math.round(value * 10 ** places) / 10 ** places : 0)

/**
 * One work's daily cost event as one 18-field `cost.line@2` record. Undefined for an event that is not a daily cost:
 * the whole-life event at close repeats days the daily lines already carry.
 */
export function costLine(record: WorkRecord, event: WorkEvent, _rates?: Rates): CostLine | undefined {
  const cost = event.cost
  if (cost === undefined || cost.day === "life") return undefined
  const labels = event.labels ?? {}
  const hours = cost.seconds.existed / 3600
  const quantity = rounded(hours)
  const amount = Math.max(0, rounded(cost.amount, 4))
  const digest = createHash("sha256").update(`${record.workId}:${cost.day}`).digest("hex")
  const app = labels.product?.trim()
  const service = labels.role?.trim()
  return {
    payer: null,
    org: null,
    plan: null,
    app: app || PLUGIN_ID,
    service: service || "works",
    meter: "machine.hours",
    quantity,
    unit_price: quantity > 0 ? rounded(amount / quantity) : 0,
    cost: amount,
    currency: cost.currency.trim().toLowerCase(),
    provider: PLUGIN_ID,
    sub_provider: null,
    model: null,
    price_version: cost.ratesSource,
    request_id: digest.slice(0, 12),
    host: null,
    agent: null,
    session: null,
  }
}

/** One validated `cost.line@2` CloudEvent for a daily cost event, with a deterministic 64-hex id per work and day. */
export function costLineEvent(record: WorkRecord, event: WorkEvent, rates?: Rates): TelemetryEvent | undefined {
  const fields = costLine(record, event, rates)
  if (fields === undefined) return undefined
  const id = createHash("sha256").update(`${record.workId}:${event.cost!.day}`).digest("hex")
  return createEvent({
    id,
    type: "cost.line@2",
    source: { component: PLUGIN_ID, version: VERSION },
    time: event.at,
    fields: fields as unknown as Readonly<Record<string, unknown>>,
  })
}

/** Writes each daily cost event as one validated `cost.line@2` CloudEvent into the local spool. */
export class SpoolCostTelemetry implements CostTelemetry {
  readonly path: string
  readonly #log: EventLog

  constructor(options: SpoolCostOptions = {}) {
    this.path = options.path ?? defaultTelemetryPath(PLUGIN_ID)
    this.#log = createEventLog({ path: this.path })
  }

  async send(record: WorkRecord, event: WorkEvent, rates: Rates): Promise<void> {
    const item = costLineEvent(record, event, rates)
    if (item === undefined) return
    const result = this.#log.append(item)
    if (!result.ok) {
      const detail = result.reason === "invalid" ? result.problems.join("; ") : "the telemetry spool is unavailable"
      throw new Error(`the telemetry spool refused cost.line@2 (${detail})`)
    }
  }
}
