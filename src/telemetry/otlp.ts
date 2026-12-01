/**
 * Cost lines over OTLP/HTTP (principles decision 0017, boxd-plugin#179): with a collector set in the environment, each
 * `WorkEventCost` the watcher appends is also one `cost.line` log record, so the factory's machine cost sits beside its
 * model spend. With no endpoint nothing leaves the machine.
 *
 * The line follows the `cost.line` shape: the work's labels are its app and service, boxd's rates are the unit
 * prices, and `ratesSource` is the price version. The data is the record's body, as the host writes its events, and the
 * envelope is attributes. Nothing content-bearing is sent: no prompt, reply, file, address or secret, only the work's
 * machine, its identifiers and its priced time.
 */
import { createHash } from "node:crypto"
import type { WorkRecord } from "../ledger/types.js"
import { VERSION } from "../manifest.js"
import type { Rates, WorkEvent } from "../ports.js"

/** The OTLP/HTTP endpoint's variables, in OpenTelemetry's own names. */
export const OTLP_ENDPOINT_ENV = "OTEL_EXPORTER_OTLP_ENDPOINT"
export const OTLP_LOGS_ENDPOINT_ENV = "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"
export const OTLP_HEADERS_ENV = "OTEL_EXPORTER_OTLP_HEADERS"

/** The watcher's sink: one cost event, and the rates it was priced at. */
export interface CostTelemetry {
  send(record: WorkRecord, event: WorkEvent, rates: Rates, signal?: AbortSignal): Promise<void>
}

export interface OtlpOptions {
  /** The full OTLP/HTTP logs URL, such as `https://telemetry.example/v1/logs`. */
  readonly endpoint: string
  /** Headers every request carries, the collector's token included. */
  readonly headers?: Readonly<Record<string, string>>
  /** The local owner's id, the payer the collector pseudonymises. */
  readonly payer: string
  /** The transport; `globalThis.fetch` when absent. */
  readonly fetch?: typeof fetch
  /** How long one request may wait (default 10 seconds). */
  readonly timeoutMs?: number
}

/** One line's data, before it is wrapped in an OTLP log record. */
export interface CostLine {
  readonly id: string
  readonly name: "cost.line"
  readonly at: string
  readonly data: Readonly<Record<string, unknown>>
}

const DEFAULT_TIMEOUT_MS = 10_000
const SEVERITY_NUMBER = 9
const SEVERITY_TEXT = "INFO"

/** The one decimal place a quantity keeps: six is enough for a second of a day. */
const rounded = (value: number, places = 6): number => (Number.isFinite(value) ? Math.round(value * 10 ** places) / 10 ** places : 0)

const text = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

/** The collector's logs URL: the logs variable as given, or the base with `/v1/logs` added. */
export function otlpEndpoint(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const logs = text(env[OTLP_LOGS_ENDPOINT_ENV])
  if (logs !== undefined) return checkedUrl(OTLP_LOGS_ENDPOINT_ENV, logs, false)
  const base = text(env[OTLP_ENDPOINT_ENV])
  return base === undefined ? undefined : checkedUrl(OTLP_ENDPOINT_ENV, base, true)
}

function checkedUrl(name: string, value: string, append: boolean): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${name} must be an http or https URL`)
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`${name} must be an http or https URL`)
  if (url.username || url.password) throw new Error(`${name} must not carry a user name or password`)
  if (append && !url.pathname.endsWith("/v1/logs")) url.pathname = `${url.pathname.replace(/\/$/u, "")}/v1/logs`
  return url.toString()
}

/** The headers variable, in OpenTelemetry's form: comma-separated `key=value`, values percent-encoded. */
export function otlpHeaders(value: string | undefined): Record<string, string> {
  const raw = text(value)
  if (raw === undefined) return {}
  const headers: Record<string, string> = {}
  for (const pair of raw.split(",")) {
    const item = pair.trim()
    if (!item) continue
    const at = item.indexOf("=")
    if (at <= 0) throw new Error(`${OTLP_HEADERS_ENV} must be comma-separated key=value pairs`)
    const key = item.slice(0, at).trim()
    let header: string
    try {
      header = decodeURIComponent(item.slice(at + 1).trim())
    } catch {
      throw new Error(`${OTLP_HEADERS_ENV} has a value that is not percent-encoded text`)
    }
    if (!key || /[\r\n]/u.test(key) || /[\r\n]/u.test(header)) throw new Error(`${OTLP_HEADERS_ENV} names an invalid header`)
    headers[key] = header
  }
  return headers
}

/** This environment's collector, or undefined when it names none. A value that cannot be used throws, to be reported. */
export function telemetryFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  payer: string,
  options: Pick<OtlpOptions, "fetch" | "timeoutMs"> = {},
): CostTelemetry | undefined {
  const endpoint = otlpEndpoint(env)
  if (endpoint === undefined) return undefined
  return new OtlpCostTelemetry({
    endpoint,
    headers: otlpHeaders(env[OTLP_HEADERS_ENV]),
    payer,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  })
}

/**
 * One work's daily cost event as one `cost.line`: the labels name the app and service, the amount and existed hours
 * give the effective hourly price, and boxd's rates travel beside it, labelled by `ratesSource`. Undefined for an
 * event that is not a daily cost: the whole-life event at close repeats days the daily lines already carry.
 */
export function costLine(record: WorkRecord, event: WorkEvent, rates: Rates, payer: string): CostLine | undefined {
  const cost = event.cost
  if (cost === undefined || cost.day === "life") return undefined
  const labels = event.labels ?? {}
  const hours = cost.seconds.existed / 3600
  const quantity = rounded(hours)
  const amount = rounded(cost.amount, 4)
  const id = createHash("sha256").update(`${record.workId}:${cost.day}`).digest("hex")
  return {
    id,
    name: "cost.line",
    at: event.at,
    data: {
      payer,
      app: labels.product ?? "boxd",
      service: labels.role ?? "works",
      meter: "machine.hours",
      quantity,
      unit_price: quantity > 0 ? rounded(amount / quantity) : 0,
      cost: amount,
      currency: cost.currency,
      provider: "boxd",
      price_version: cost.ratesSource,
      request_id: id,
      host: record.machine,
      ...(record.session?.rootId ? { session: record.session.rootId } : {}),
      at: event.at,
      day: cost.day,
      ...(labels.feature ? { feature: labels.feature } : {}),
      ...(labels.task ? { task: labels.task } : {}),
      seconds: { existed: cost.seconds.existed, running: cost.seconds.running, asleep: cost.seconds.asleep },
      ...(rates.currency === cost.currency
        ? { rates: { currency: rates.currency, vcpu_hour: rates.vcpuHour, ram_gib_hour: rates.ramGiBHour, disk_gib_hour: rates.diskGiBHour } }
        : {}),
    },
  }
}

/** OTLP/HTTP JSON's log record for one line: the data as the body, the envelope as attributes. */
export function logsPayload(line: CostLine): Record<string, unknown> {
  return {
    resourceLogs: [
      {
        resource: {
          attributes: [
            stringAttribute("service.name", "boxd"),
            stringAttribute("service.version", VERSION),
            stringAttribute("telemetry.sdk.name", "boxd-plugin"),
            stringAttribute("telemetry.sdk.language", "nodejs"),
            stringAttribute("telemetry.sdk.version", VERSION),
          ],
        },
        scopeLogs: [
          {
            scope: { name: "boxd.ledger", version: VERSION },
            logRecords: [
              {
                timeUnixNano: nanos(line.at),
                observedTimeUnixNano: nanos(line.at),
                severityNumber: SEVERITY_NUMBER,
                severityText: SEVERITY_TEXT,
                body: { stringValue: JSON.stringify(line.data) },
                eventName: line.name,
                attributes: [
                  stringAttribute("specversion", "1.0"),
                  stringAttribute("id", line.id),
                  stringAttribute("source", "boxd/ledger"),
                  stringAttribute("type", line.name),
                  stringAttribute("time", line.at),
                  stringAttribute("datacontenttype", "application/json"),
                  stringAttribute("event.name", line.name),
                ],
              },
            ],
          },
        ],
      },
    ],
  }
}

const stringAttribute = (key: string, value: string) => ({ key, value: { stringValue: value } })

/** RFC 3339 as nanoseconds since the epoch, without a floating-point multiply. */
function nanos(at: string): string {
  const millis = Date.parse(at)
  if (!Number.isFinite(millis)) throw new Error("a cost line's time is not a valid RFC 3339 time")
  return (BigInt(millis) * 1_000_000n).toString()
}

/** The one send: one POST to the collector, no retry and no queue. A failure reaches the watcher's report. */
export class OtlpCostTelemetry implements CostTelemetry {
  readonly #endpoint: string
  readonly #headers: Readonly<Record<string, string>>
  readonly #payer: string
  readonly #fetch: typeof fetch
  readonly #timeoutMs: number

  constructor(options: OtlpOptions) {
    this.#endpoint = options.endpoint
    this.#headers = options.headers ?? {}
    this.#payer = options.payer
    this.#fetch = options.fetch ?? globalThis.fetch
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  }

  async send(record: WorkRecord, event: WorkEvent, rates: Rates, signal?: AbortSignal): Promise<void> {
    const line = costLine(record, event, rates, this.#payer)
    if (line === undefined) return
    const timeout = AbortSignal.timeout(this.#timeoutMs)
    const response = await this.#fetch(this.#endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.#headers },
      body: JSON.stringify(logsPayload(line)),
      signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    })
    await response.body?.cancel().catch(() => undefined)
    if (!response.ok) throw new Error(`the OTLP collector refused the cost line (HTTP ${response.status})`)
  }
}
