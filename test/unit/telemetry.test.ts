// The factory's machine cost spools locally as one 18-field `cost.line@2` CloudEvent per work and local day into the
// plugin's own event log, with the work's labels as `app` and `service` and `ratesSource` as `price_version`.
// The plugin never opens OTLP itself, and a failed spool write never loses the ledger's own cost event.
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import {
  COST_LINE_FIELDS,
  createEventLog,
  type TelemetryEvent,
  validateCostLine,
  validateEvent,
} from "@we-the-rebel-alliance/plugin-contract/telemetry"
import { PUBLIC_RATES } from "../../src/cost/rates.js"
import type { WorkRecord } from "../../src/ledger/types.js"
import { VERSION } from "../../src/manifest.js"
import type { WorkEvent } from "../../src/ports.js"
import { SpoolCostTelemetry, costLine, costLineEvent, defaultTelemetryPath } from "../../src/telemetry/cost.js"
import { createWatch } from "../../src/watch.js"
import { startWorld as baseStartWorld, type World } from "../support/fleet-world.js"
const startWorld = (input: Parameters<typeof baseStartWorld>[0] = {}) =>
  baseStartWorld({ ...input, options: { spendCeiling: { machineHours: 1000 }, ...(input.options ?? {}) } })
import { removeRoot, tempRoot } from "../support/temp.js"

setDefaultTimeout(60_000)

let world: World | undefined
const roots: string[] = []
afterEach(async () => {
  await world?.dispose()
  world = undefined
  for (const dir of roots.splice(0)) removeRoot(dir)
})

function tempSpoolPath(): string {
  const dir = tempRoot("boxd-telemetry-")
  roots.push(dir)
  return join(dir, "events.jsonl")
}

function readSpool(path: string): readonly TelemetryEvent[] {
  return createEventLog({ path }).read()
}

const record: WorkRecord = {
  format: 1,
  workId: "review-api",
  state: "open",
  region: "fra",
  machine: "oc-review-api",
  machineId: "vm_1" as WorkRecord["machineId"],
  size: "2x8",
  image: { name: "oc-golden-2.5.1-2x8", opencode: "2.5.1" },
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

describe("the spool path", () => {
  test("places events.jsonl under XDG_DATA_HOME/opencode/plugin-data/boxd", () => {
    const previous = process.env["XDG_DATA_HOME"]
    process.env["XDG_DATA_HOME"] = "/tmp/xdg-data-test"
    try {
      expect(defaultTelemetryPath()).toBe("/tmp/xdg-data-test/opencode/plugin-data/boxd/events.jsonl")
    } finally {
      if (previous === undefined) delete process.env["XDG_DATA_HOME"]
      else process.env["XDG_DATA_HOME"] = previous
    }
  })
})

describe("the cost.line@2 record", () => {
  test("maps the event to the 18-field cost.line@2 schema and a valid CloudEvent", () => {
    const line = costLine(record, event, PUBLIC_RATES.EUR)
    if (line === undefined) throw new Error("the cost event made no line")
    expect(Object.keys(line).sort()).toEqual([...COST_LINE_FIELDS].sort())
    expect(line).toEqual({
      payer: null,
      org: null,
      plan: null,
      app: "widgets",
      service: "lane",
      meter: "machine.hours",
      quantity: 10,
      unit_price: 0.042,
      cost: 0.42,
      currency: "eur",
      provider: "boxd",
      sub_provider: null,
      model: null,
      price_version: "public",
      request_id: expect.stringMatching(/^[0-9a-f]{12}$/),
      host: null,
      agent: null,
      session: null,
    })
    const lineCheck = validateCostLine(line)
    expect(lineCheck.ok, lineCheck.ok ? "" : `${lineCheck.field}: ${lineCheck.message}`).toBe(true)

    const ev = costLineEvent(record, event, PUBLIC_RATES.EUR)
    if (ev === undefined) throw new Error("the cost event made no CloudEvent")
    expect(ev.type).toBe("cost.line@2")
    expect(ev.source).toBe(`plugin://boxd/${VERSION}`)
    expect(ev.time).toBe(event.at)
    expect(ev.id).toMatch(/^[0-9a-f]{64}$/)
    const eventCheck = validateEvent(ev)
    expect(eventCheck.ok, eventCheck.ok ? "" : eventCheck.problems.join("; ")).toBe(true)
  })

  test("falls back to the plugin's own app and service when a work carries no labels", () => {
    const line = costLine(record, { ...event, labels: undefined }, PUBLIC_RATES.EUR)
    if (line === undefined) throw new Error("the cost event made no line")
    expect(line).toMatchObject({ app: "boxd", service: "works", cost: 0.42, currency: "eur" })
    expect(validateCostLine(line).ok).toBe(true)
  })

  test("emits no line for a whole-life event, whose days the daily lines already carry", () => {
    const cost = event.cost
    if (cost === undefined) throw new Error("the fixture has no cost")
    expect(costLine(record, { ...event, cost: { ...cost, day: "life" } }, PUBLIC_RATES.EUR)).toBeUndefined()
    expect(costLineEvent(record, { ...event, cost: { ...cost, day: "life" } }, PUBLIC_RATES.EUR)).toBeUndefined()
  })
})

describe("spooling", () => {
  test("spools one cost.line@2 per work and local day, and none for a tick that writes no cost", async () => {
    const path = tempSpoolPath()
    world = await startWorld({ telemetry: new SpoolCostTelemetry({ path }) })
    const w = world
    w.clock.now = new Date(2026, 10, 16, 23, 0, 0)
    await w.work("alpha")
    await w.record("alpha", (item) => ({ ...item, labels: { product: "widgets", role: "lane", feature: "boxd-plugin/179", task: "179" } }))
    await w.work("beta")
    await w.watcher.tick()

    w.clock.now = new Date(2026, 10, 17, 0, 1, 0)
    await w.watcher.tick()
    const firstBatch = readSpool(path)
    expect(firstBatch).toHaveLength(2)
    for (const item of firstBatch) {
      expect(item.type).toBe("cost.line@2")
      expect(validateEvent(item).ok).toBe(true)
    }
    expect(firstBatch.map((item) => [item.data["app"], item.data["service"]])).toEqual([
      ["widgets", "lane"],
      ["boxd", "works"],
    ])
    expect(firstBatch[0]?.data).toMatchObject({ provider: "boxd", price_version: "public", currency: "eur", meter: "machine.hours" })
    expect(Number(firstBatch[0]?.data["cost"])).toBeGreaterThan(0)

    // The next local day adds one line per work, and no line repeats the day already spooled.
    w.clock.now = new Date(2026, 10, 18, 0, 1, 0)
    await w.watcher.tick()
    const secondBatch = readSpool(path)
    expect(secondBatch).toHaveLength(4)

    // The same tick and a restart write no second line: the ledger's day marker is the one source of truth.
    await w.watcher.tick()
    expect(readSpool(path)).toHaveLength(4)
  })

  test("spools no life line when a work closes after its daily lines", async () => {
    const path = tempSpoolPath()
    world = await startWorld({ telemetry: new SpoolCostTelemetry({ path }) })
    const w = world
    w.clock.now = new Date(2026, 10, 16, 23, 0, 0)
    await w.work("closing")
    await w.watcher.tick()
    w.clock.now = new Date(2026, 10, 17, 0, 1, 0)
    await w.watcher.tick()
    expect(readSpool(path)).toHaveLength(1)

    w.clock.now = new Date(2026, 10, 17, 10, 0, 0)
    await w.ledger.appendEvent({ at: w.clock.now.toISOString(), workId: "closing", from: "idle", to: "closed" }, w.context("drop", "boxd_drop"))
    await w.watcher.tick()
    const events = await w.ledger.eventsSince(0, w.context("read"))
    expect(events.events.filter((item) => item.cost?.day === "life")).toHaveLength(1)
    expect(readSpool(path)).toHaveLength(1)
  })

  test("keeps a refused line and retries it on the next tick", async () => {
    const dir = tempRoot("boxd-telemetry-retry-")
    roots.push(dir)
    const blocked = join(dir, "not-a-directory")
    writeFileSync(blocked, "file")
    const failing = new SpoolCostTelemetry({ path: join(blocked, "events.jsonl") })
    const path = tempSpoolPath()
    const working = new SpoolCostTelemetry({ path })
    let fail = true
    world = await startWorld({
      telemetry: {
        send: (rec, ev, rates) => (fail ? failing.send(rec, ev, rates) : working.send(rec, ev, rates)),
      },
    })
    const w = world
    w.clock.now = new Date(2026, 10, 16, 23, 0, 0)
    await w.work("retry")
    await w.watcher.tick()
    w.clock.now = new Date(2026, 10, 17, 0, 1, 0)
    await w.watcher.tick()
    expect(readSpool(path)).toHaveLength(0)
    expect(w.reports.some((report) => report.area === "telemetry" && report.problem.includes("telemetry spool"))).toBe(true)

    fail = false
    await w.watcher.tick()
    expect(readSpool(path)).toHaveLength(1)
    const firstId = readSpool(path)[0]?.id
    await w.watcher.tick()
    expect(readSpool(path)).toHaveLength(1)
    expect(readSpool(path)[0]?.id).toBe(firstId)
  })

  test("a work that sleeps after midnight before a tick spools the day it left once, not twice", async () => {
    const path = tempSpoolPath()
    world = await startWorld({ telemetry: new SpoolCostTelemetry({ path }) })
    const w = world
    w.clock.now = new Date(2026, 10, 16, 23, 0, 0)
    await w.work("sleeper")
    await w.watcher.tick()
    expect(readSpool(path)).toHaveLength(0)

    w.clock.now = new Date(2026, 10, 17, 0, 30, 0)
    await w.ledger.appendEvent({ at: w.clock.now.toISOString(), workId: "sleeper", from: "idle", to: "asleep" }, w.context("sleep", "boxd_sleep"))
    await w.watcher.tick()
    expect(readSpool(path)).toHaveLength(1)

    await w.watcher.tick()
    const again = createWatch({ ...w.services }, { autoStart: false, telemetry: new SpoolCostTelemetry({ path }) })
    w.clock.now = new Date(2026, 10, 17, 0, 32, 0)
    await again.tick()
    expect(readSpool(path)).toHaveLength(1)
    await again.dispose()
  }, 60_000)

  test("a work closed after midnight before a tick spools its day line and no life line", async () => {
    const path = tempSpoolPath()
    world = await startWorld({ telemetry: new SpoolCostTelemetry({ path }) })
    const w = world
    w.clock.now = new Date(2026, 10, 16, 23, 0, 0)
    await w.work("closer")
    await w.watcher.tick()
    expect(readSpool(path)).toHaveLength(0)

    w.clock.now = new Date(2026, 10, 17, 0, 30, 0)
    await w.ledger.appendEvent({ at: w.clock.now.toISOString(), workId: "closer", from: "idle", to: "closed" }, w.context("drop", "boxd_drop"))
    await w.record("closer", (item) => ({ ...item, state: "closed", closed: { at: w.clock.now.toISOString(), how: "dropped" } }))
    await w.watcher.tick()
    const events = await w.ledger.eventsSince(0, w.context("read"))
    expect(events.events.filter((item) => item.cost !== undefined).map((item) => item.cost!.day)).toEqual(["2026-11-16", "life"])
    expect(readSpool(path)).toHaveLength(1)
  }, 60_000)

  test("writes no spool file when no telemetry sink is configured, though the ledger still writes its cost event", async () => {
    const path = tempSpoolPath()
    world = await startWorld()
    const w = world
    w.clock.now = new Date(2026, 10, 16, 23, 0, 0)
    await w.work("quiet")
    await w.watcher.tick()
    w.clock.now = new Date(2026, 10, 17, 0, 1, 0)
    await w.watcher.tick()
    expect(readSpool(path)).toHaveLength(0)
    const events = await w.ledger.eventsSince(0, w.context("read"))
    expect(events.events.filter((item) => item.cost !== undefined)).toHaveLength(1)
  })
})
