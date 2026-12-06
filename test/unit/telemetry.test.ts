// The factory's machine cost leaves as one `cost.line` per work and local day over OTLP/HTTP when a collector is set,
// with the work's labels as app and service, boxd's rates as the unit prices and `ratesSource` as the price version.
// With no endpoint nothing is sent, and a refused collector never loses the ledger's own cost event.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { PUBLIC_RATES } from "../../src/cost/rates.js"
import type { WorkRecord } from "../../src/ledger/types.js"
import type { WorkEvent } from "../../src/ports.js"
import { createWatch } from "../../src/watch.js"
import {
  OTLP_ENDPOINT_ENV,
  OTLP_LOGS_ENDPOINT_ENV,
  OtlpCostTelemetry,
  costLine,
  logsPayload,
  otlpEndpoint,
  otlpHeaders,
  telemetryFromEnv,
} from "../../src/telemetry/otlp.js"
import { startWorld, type World } from "../support/fleet-world.js"

setDefaultTimeout(60_000)

let world: World | undefined
const servers: Server[] = []
afterEach(async () => {
  await world?.dispose()
  world = undefined
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()))
})

interface Collected {
  readonly url: string
  readonly requests: ReadonlyArray<{ readonly body: Record<string, unknown>; readonly headers: IncomingMessage["headers"]; readonly status: number }>
  readonly records: () => ReadonlyArray<Record<string, unknown>>
}

/** A stub collector: what the plugin posts to `/v1/logs`, and nothing else. */
async function collector(respond: number | ((request: number) => number) = 200): Promise<Collected> {
  const requests: Array<{ body: Record<string, unknown>; headers: IncomingMessage["headers"]; status: number }> = []
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let text = ""
    request.setEncoding("utf8")
    request.on("data", (chunk: string) => (text += chunk))
    request.on("end", () => {
      const status = typeof respond === "function" ? respond(requests.length + 1) : respond
      requests.push({ body: JSON.parse(text) as Record<string, unknown>, headers: request.headers, status })
      response.writeHead(status, { "content-type": "application/json" })
      response.end("{}")
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("the stub collector has no port")
  const records = () =>
    requests.flatMap((request) => {
      const resources = request.body.resourceLogs as Array<{ scopeLogs: Array<{ logRecords: Array<Record<string, unknown>> }> }>
      return resources.flatMap((resource) => resource.scopeLogs.flatMap((scope) => scope.logRecords))
    })
  return {
    url: `http://127.0.0.1:${address.port}/v1/logs`,
    requests,
    records,
  }
}

function lineOf(request: Collected["requests"][number]): Record<string, unknown> {
  const resources = request.body.resourceLogs as Array<{ scopeLogs: Array<{ logRecords: Array<{ body?: { stringValue?: string } }> }> }>
  const body = resources[0]?.scopeLogs[0]?.logRecords[0]?.body?.stringValue
  if (typeof body !== "string") throw new Error("the request holds no cost line")
  return JSON.parse(body) as Record<string, unknown>
}

const record: WorkRecord = {
  format: 1,
  workId: "review-api",
  state: "open",
  region: "fra",
  machine: "oc-review-api",
  machineId: "vm_1" as WorkRecord["machineId"],
  size: "2x8",
  image: { name: "oc-golden-2.4.1-2x8", opencode: "2.4.1" },
  laptopDirectory: "/tmp/work",
  guestDirectory: "/home/boxd/work/review-api",
  createdAt: "2026-11-16T22:00:00.000Z",
  session: { rootId: "ses_review_api" },
}

const event: WorkEvent = {
  seq: 9,
  at: "2026-11-17T00:01:00.000Z",
  workId: "review-api",
  from: "idle",
  to: "idle",
  cost: {
    day: "2026-11-16",
    seconds: { existed: 36_000, running: 21_600, asleep: 3_600 },
    amount: 0.42,
    currency: "EUR",
    ratesSource: "public",
  },
  labels: { product: "widgets", role: "lane", feature: "boxd-plugin/179", task: "179" },
}

describe("the collector setting", () => {
  test("is off with no endpoint, and adds the logs path to a base URL", () => {
    expect(telemetryFromEnv({})).toBeUndefined()
    expect(telemetryFromEnv({ [OTLP_ENDPOINT_ENV]: "   " })).toBeUndefined()
    expect(otlpEndpoint({ [OTLP_ENDPOINT_ENV]: "http://127.0.0.1:4318" })).toBe("http://127.0.0.1:4318/v1/logs")
    expect(otlpEndpoint({ [OTLP_ENDPOINT_ENV]: "https://collector.example/otlp/" })).toBe("https://collector.example/otlp/v1/logs")
    expect(otlpEndpoint({ [OTLP_ENDPOINT_ENV]: "https://collector.example/v1/logs" })).toBe("https://collector.example/v1/logs")
    expect(otlpEndpoint({ [OTLP_LOGS_ENDPOINT_ENV]: "https://collector.example/custom/logs" })).toBe("https://collector.example/custom/logs")
    expect(otlpEndpoint({ [OTLP_ENDPOINT_ENV]: "https://base.example", [OTLP_LOGS_ENDPOINT_ENV]: "https://logs.example/v1/logs" })).toBe(
      "https://logs.example/v1/logs",
    )
    for (const value of ["not a url", "ftp://collector.example", "https://user:secret@collector.example"]) {
      expect(() => otlpEndpoint({ [OTLP_ENDPOINT_ENV]: value })).toThrow()
    }
  })

  test("reads the headers in OpenTelemetry's form and refuses a malformed one", () => {
    expect(otlpHeaders(undefined)).toEqual({})
    expect(otlpHeaders("x-tenant=hello%20world, x-scope=read")).toEqual({ "x-tenant": "hello world", "x-scope": "read" })
    for (const value of ["authorization", "=Bearer", "x-tenant=bad%zz", "x-tenant=a\r\nb"]) expect(() => otlpHeaders(value)).toThrow()
  })
})

describe("the cost line", () => {
  test("maps the event to a cost.line: labels, rates, price version and work identifiers", () => {
    const line = costLine(record, event, PUBLIC_RATES.EUR)
    if (line === undefined) throw new Error("the cost event made no line")
    expect(line.name).toBe("cost.line")
    expect(line.data).toMatchObject({
      app: "widgets",
      service: "lane",
      meter: "machine.hours",
      quantity: 10,
      unit_price: 0.042,
      cost: 0.42,
      currency: "EUR",
      provider: "boxd",
      price_version: "public",
      at: event.at,
      day: "2026-11-16",
      feature: "boxd-plugin/179",
      task: "179",
      seconds: { existed: 36_000, running: 21_600, asleep: 3_600 },
      rates: { currency: "EUR", vcpu_hour: 0.039, ram_gib_hour: 0.012, disk_gib_hour: 0.00008 },
    })
    expect(line.data.request_id).toMatch(/^[0-9a-f]{12}$/)
    expect(line.id).toMatch(/^[0-9a-f]{64}$/)
    expect(line.data).not.toHaveProperty("payer")
    expect(line.data).not.toHaveProperty("host")
    expect(line.data).not.toHaveProperty("session")

    const payload = logsPayload(line) as { resourceLogs: Array<{ scopeLogs: Array<{ logRecords: Array<Record<string, unknown>> }> }> }
    const sent = payload.resourceLogs[0]?.scopeLogs[0]?.logRecords[0]
    if (sent === undefined) throw new Error("the payload holds no log record")
    expect(sent.eventName).toBe("cost.line")
    expect((sent.attributes as Array<{ key: string; value: { stringValue: string } }>).find((attribute) => attribute.key === "event.name")?.value.stringValue).toBe(
      "cost.line",
    )
    expect(JSON.parse((sent.body as { stringValue: string }).stringValue)).toMatchObject({ app: "widgets", cost: 0.42 })
  })

  test("falls back to the plugin's own app and service when a work carries no labels", () => {
    const line = costLine(record, { ...event, labels: undefined }, PUBLIC_RATES.EUR)
    if (line === undefined) throw new Error("the cost event made no line")
    expect(line.data).toMatchObject({ app: "boxd", service: "works", cost: 0.42 })
  })

  test("leaves out rates in another currency rather than pricing the line twice", () => {
    const line = costLine(record, event, PUBLIC_RATES.USD)
    if (line === undefined) throw new Error("the cost event made no line")
    expect(line.data.rates).toBeUndefined()
    expect(line.data).toMatchObject({ currency: "EUR", unit_price: 0.042, cost: 0.42 })
  })

  test("sends no line for a whole-life event, whose days the daily lines already carry", () => {
    const cost = event.cost
    if (cost === undefined) throw new Error("the fixture has no cost")
    expect(costLine(record, { ...event, cost: { ...cost, day: "life" } }, PUBLIC_RATES.EUR)).toBeUndefined()
  })
})

describe("sending", () => {
  test("sends one line per work and local day, and none for a tick that writes no cost", async () => {
    const fake = await collector()
    world = await startWorld({
      telemetry: new OtlpCostTelemetry({ endpoint: fake.url }),
    })
    const w = world
    w.clock.now = new Date(2026, 10, 16, 23, 0, 0)
    await w.work("alpha")
    await w.record("alpha", (item) => ({ ...item, labels: { product: "widgets", role: "lane", feature: "boxd-plugin/179", task: "179" } }))
    await w.work("beta")
    await w.watcher.tick()

    w.clock.now = new Date(2026, 10, 17, 0, 1, 0)
    await w.watcher.tick()
    expect(fake.records()).toHaveLength(2)
    const lines = fake.records().map((item) => JSON.parse((item.body as { stringValue: string }).stringValue) as Record<string, unknown>)
    expect(lines.map((line) => [line.app, line.service, line.day])).toEqual([
      ["widgets", "lane", "2026-11-16"],
      ["boxd", "works", "2026-11-16"],
    ])
    expect(lines[0]).toMatchObject({ provider: "boxd", price_version: "public", currency: "EUR", meter: "machine.hours" })
    const first = lines[0]
    if (first === undefined) throw new Error("the first work's line is missing")
    expect(first.cost).toBeGreaterThan(0)
    expect((first.rates as Record<string, number>).vcpu_hour).toBe(0.039)
    expect(fake.requests[0]?.headers["content-type"]).toBe("application/json")

    // The next local day adds one line per work, and no line repeats the day already sent.
    w.clock.now = new Date(2026, 10, 18, 0, 1, 0)
    await w.watcher.tick()
    expect(fake.records()).toHaveLength(4)
    const days = fake
      .records()
      .map((item) => JSON.parse((item.body as { stringValue: string }).stringValue) as Record<string, unknown>)
      .map((line) => `${String(line.app)}:${String(line.day)}`)
    expect(new Set(days)).toEqual(new Set(["widgets:2026-11-16", "boxd:2026-11-16", "widgets:2026-11-17", "boxd:2026-11-17"]))

    // The same tick and a restart write no second line: the ledger's day marker is the one source of truth.
    await w.watcher.tick()
    expect(fake.records()).toHaveLength(4)
  })

  test("sends no life line when a work closes after its daily lines", async () => {
    const fake = await collector()
    world = await startWorld({
      telemetry: new OtlpCostTelemetry({ endpoint: fake.url }),
    })
    const w = world
    w.clock.now = new Date(2026, 10, 16, 23, 0, 0)
    await w.work("closing")
    await w.watcher.tick()
    w.clock.now = new Date(2026, 10, 17, 0, 1, 0)
    await w.watcher.tick()
    expect(fake.records()).toHaveLength(1)

    w.clock.now = new Date(2026, 10, 17, 10, 0, 0)
    await w.ledger.appendEvent({ at: w.clock.now.toISOString(), workId: "closing", from: "idle", to: "closed" }, w.context("drop", "boxd_drop"))
    await w.watcher.tick()
    const events = await w.ledger.eventsSince(0, w.context("read"))
    expect(events.events.filter((item) => item.cost?.day === "life")).toHaveLength(1)
    expect(fake.records()).toHaveLength(1)
  })

  test("keeps a refused line and sends it again on the next tick", async () => {
    const fake = await collector((request) => (request === 1 ? 500 : 200))
    world = await startWorld({
      telemetry: new OtlpCostTelemetry({ endpoint: fake.url }),
    })
    const w = world
    w.clock.now = new Date(2026, 10, 16, 23, 0, 0)
    await w.work("retry")
    await w.watcher.tick()
    w.clock.now = new Date(2026, 10, 17, 0, 1, 0)
    await w.watcher.tick()
    expect(fake.requests.map((request) => request.status)).toEqual([500])
    const first = fake.requests[0]
    if (first === undefined) throw new Error("the refused request is missing")
    const refused = lineOf(first)

    // The next tick sends the same line again, and a success clears it from the queue.
    await w.watcher.tick()
    expect(fake.requests.map((request) => request.status)).toEqual([500, 200])
    const second = fake.requests[1]
    if (second === undefined) throw new Error("the retried request is missing")
    expect(lineOf(second).request_id).toBe(refused.request_id)
    await w.watcher.tick()
    expect(fake.requests).toHaveLength(2)
  })

  test("a work that sleeps after midnight before a tick sends the day it left once, not twice", async () => {
    const fake = await collector()
    world = await startWorld({
      telemetry: new OtlpCostTelemetry({ endpoint: fake.url }),
    })
    const w = world
    w.clock.now = new Date(2026, 10, 16, 23, 0, 0)
    await w.work("sleeper")
    await w.watcher.tick()
    expect(fake.records()).toHaveLength(0)

    // The phase changes after local midnight, and the day it left is kept until a tick writes it.
    w.clock.now = new Date(2026, 10, 17, 0, 30, 0)
    await w.ledger.appendEvent({ at: w.clock.now.toISOString(), workId: "sleeper", from: "idle", to: "asleep" }, w.context("sleep", "boxd_sleep"))
    await w.watcher.tick()
    const days = fake
      .records()
      .map((item) => JSON.parse((item.body as { stringValue: string }).stringValue) as Record<string, unknown>)
      .map((line) => line.day)
    expect(days).toEqual(["2026-11-16"])

    // The next tick and a restart write and send nothing more for that day.
    await w.watcher.tick()
    const again = createWatch({ ...w.services }, { autoStart: false })
    w.clock.now = new Date(2026, 10, 17, 0, 32, 0)
    await again.tick()
    expect(fake.records()).toHaveLength(1)
    await again.dispose()
  }, 60_000)

  test("a work closed after midnight before a tick sends its day's line and no life line", async () => {
    const fake = await collector()
    world = await startWorld({
      telemetry: new OtlpCostTelemetry({ endpoint: fake.url }),
    })
    const w = world
    w.clock.now = new Date(2026, 10, 16, 23, 0, 0)
    await w.work("closer")
    await w.watcher.tick()
    expect(fake.records()).toHaveLength(0)

    // It closes after local midnight, before any further tick, so the day it left and its life are both due.
    w.clock.now = new Date(2026, 10, 17, 0, 30, 0)
    await w.ledger.appendEvent({ at: w.clock.now.toISOString(), workId: "closer", from: "idle", to: "closed" }, w.context("drop", "boxd_drop"))
    await w.record("closer", (record) => ({ ...record, state: "closed", closed: { at: w.clock.now.toISOString(), how: "dropped" } }))
    await w.watcher.tick()
    // The ledger holds the day and the life, and only the day became a line.
    const events = await w.ledger.eventsSince(0, w.context("read"))
    expect(events.events.filter((item) => item.cost !== undefined).map((item) => item.cost!.day)).toEqual(["2026-11-16", "life"])
    const days = fake
      .records()
      .map((item) => JSON.parse((item.body as { stringValue: string }).stringValue) as Record<string, unknown>)
      .map((line) => line.day)
    expect(days).toEqual(["2026-11-16"])
  }, 60_000)

  test("sends nothing when the environment names no endpoint, though the ledger still writes its cost event", async () => {
    const fake = await collector()
    expect(telemetryFromEnv({})).toBeUndefined()
    world = await startWorld()
    const w = world
    w.clock.now = new Date(2026, 10, 16, 23, 0, 0)
    await w.work("quiet")
    await w.watcher.tick()
    w.clock.now = new Date(2026, 10, 17, 0, 1, 0)
    await w.watcher.tick()
    expect(fake.records()).toHaveLength(0)
    const events = await w.ledger.eventsSince(0, w.context("read"))
    expect(events.events.filter((item) => item.cost !== undefined)).toHaveLength(1)
  })

  test("a refused collector keeps the ledger's cost event and reports the failure", async () => {
    const fake = await collector(500)
    world = await startWorld({
      telemetry: new OtlpCostTelemetry({ endpoint: fake.url }),
    })
    const w = world
    w.clock.now = new Date(2026, 10, 16, 23, 0, 0)
    await w.work("refused")
    await w.watcher.tick()
    w.clock.now = new Date(2026, 10, 17, 0, 1, 0)
    await w.watcher.tick()
    expect(fake.requests).toHaveLength(1)
    const events = await w.ledger.eventsSince(0, w.context("read"))
    expect(events.events.filter((item) => item.cost !== undefined)).toHaveLength(1)
    expect(w.reports.some((report) => report.area === "telemetry" && report.problem.includes("HTTP 500"))).toBe(true)
  })
})
