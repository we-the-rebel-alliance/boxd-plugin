// The recorded conformance fixture against the plugin's own handlers: the page, the probe, the works list snapshot and
// the status answer in fixtures/conformance.json are what the handlers answer, and every non-read method records the
// input the contract's RPC confirmation check is refused with.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { statusAnswer } from "@we-the-rebel-alliance/plugin-contract/accounts"
import { manifest, PACKAGE, VERSION } from "../../src/manifest.js"
import { listWorks, probeWorks } from "../../src/handlers/events.js"
import { worksSnapshot } from "../../src/status.js"
import type { WorkBrief } from "../../src/results.js"
import type { WorkEvent } from "../../src/ports.js"
import { actionRecordings, recordedFixture, rpcInputs, writeFixture } from "../support/record-fixture.js"

interface RecordedFixture {
  readonly plugin: string
  readonly namespace: string
  readonly actions?: readonly { readonly id: string; readonly preview: { readonly answer?: unknown }; readonly commit: { readonly answer?: unknown } }[]
  readonly grants?: { readonly cases: readonly { readonly name: string }[] }
  readonly events: { readonly status: Record<string, unknown>; readonly emitted?: readonly string[] }
  readonly sources: Record<string, { readonly cases: { readonly input: Record<string, unknown>; readonly answer: unknown }[]; readonly probe: { readonly answer: unknown }; readonly snapshot: { readonly answer: unknown } }>
  readonly rpc: { readonly inputs: Record<string, Record<string, unknown>> }
}

const fixture = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "fixtures", "conformance.json"), "utf8")) as RecordedFixture
const owner = { id: "os-user:ana@studio", label: "ana on studio" }
const identity = () => ({ id: owner.id, label: owner.label })
const now = () => new Date("2026-11-16T10:00:00.000Z")
const events: readonly WorkEvent[] = [
  { seq: 1, at: "2026-11-16T09:30:00.000Z", workId: "review-api", from: null, to: "ready" },
  { seq: 2, at: "2026-11-16T09:40:00.000Z", workId: "review-api", from: "ready", to: "busy" },
  { seq: 3, at: "2026-11-16T09:50:00.000Z", workId: "review-api", from: "busy", to: "idle", outcome: "completed" },
]
const ledger = { eventsSince: async (q: number) => ({ events: events.filter((event) => event.seq > q), cursor: 3, cursorExpired: false }) }
const deps = { ledger, identity, now }
const works: readonly WorkBrief[] = [
  {
    workId: "review-api",
    region: "fra",
    phase: "idle",
    outcome: "completed",
    saved: "fresh",
    done: { at: "2026-11-16T09:50:00.000Z", summary: "The API is reviewed and its tests pass.", prs: ["https://github.com/example/api/pull/7"] },
    lastActivityAt: "2026-11-16T09:50:00.000Z",
  },
  { workId: "docs", region: "nyc", phase: "asleep", outcome: null, saved: "stale", lastActivityAt: "2026-11-15T18:00:00.000Z" },
]

describe("the recorded conformance fixture", () => {
  test("is the installed package's, and declares no plugin-held accounts", () => {
    expect(fixture.plugin).toBe(PACKAGE)
    expect(fixture).not.toHaveProperty("accounts")
    expect(fixture.namespace).toBe(manifest.plugin.summary)
  })

  test("records the page, the probe and the snapshot the handlers answer", async () => {
    const page = await listWorks(deps, fixture.sources["boxd.works"].cases[0].input)
    expect(page as unknown).toEqual(fixture.sources["boxd.works"].cases[0].answer)
    expect(probeWorks(deps, { source: "works" }) as unknown).toEqual(fixture.sources["boxd.works"].probe.answer)
    expect(worksSnapshot({ asOf: "2026-11-16T10:00:00.000Z", works } as never) as unknown).toEqual(fixture.sources["boxd.works.list"].snapshot.answer)
  })

  test("records the status answer the contract's statusAnswer builds", () => {
    const answer = statusAnswer({ manifest, version: VERSION, hostVersion: "2.4.5", accounts: [], problems: [], unguardedAgents: { ok: true, agents: [] } })
    expect(answer as unknown).toEqual(fixture.events.status)
  })

  test("records a plan input for every planning method, which the RPC confirmation replays", () => {
    const plans = Object.entries(manifest.methods)
      .filter(([, item]) => item.plans === true)
      .map(([method]) => method)
      .sort()
    expect(plans.length).toBeGreaterThan(0)
    expect(Object.keys(fixture.rpc.inputs).sort()).toEqual(plans)
  })

  test("declares a preview and a commit for every write-capable method", () => {
    const writes = Object.entries(manifest.methods)
      .filter(([name, item]) => item.class !== "read" && !name.startsWith("mcp:"))
      .map(([name]) => name)
      .sort()
    const declared = manifest.actions.map((action) => action.commit).sort()
    expect(declared).toEqual(writes)
    for (const action of manifest.actions) {
      expect(manifest.methods[action.preview]?.plans).toBe(true)
      expect(manifest.methods[action.commit]?.commits).toBe(action.preview)
    }
  })

  test("records every action's plan and the five grant cases #40 names", async () => {
    expect(fixture.actions?.map((action) => action.id).sort()).toEqual(manifest.actions.map((action) => action.id).sort())
    for (const action of fixture.actions ?? []) {
      expect(action.preview.answer).toBeDefined()
      expect(action.commit.answer).toBeDefined()
    }
    // The committed previews are the ones the handlers answer now, and the replay inputs are the plans' own.
    expect(await actionRecordings()).toEqual(fixture.actions as never)
    expect(rpcInputs()).toEqual(fixture.rpc.inputs)
    expect(fixture.grants?.cases.map((entry) => entry.name)).toEqual(["valid", "wrong-aud", "replayed", "expired", "digest-mismatch"])
  })

  test("is the recording the recorder writes, apart from the host key each recording mints", async (): Promise<void> => {
    const recorded = await recordedFixture()
    if (process.env["BOXD_RECORD"] === "1") return writeFixture()
    // The grants carry a fresh key and signature per recording, so the test compares the shape it knows: every other
    // section is byte-for-byte what the handlers answer.
    const { grants: committed, ...rest } = fixture as unknown as Record<string, unknown>
    const { grants: fresh, ...now } = recorded
    expect(now as unknown as Record<string, Record<string, unknown>>).toEqual(rest as Record<string, Record<string, unknown>>)
    expect((fresh as { cases: readonly { readonly name: string }[] }).cases.map((entry) => entry.name)).toEqual(
      (committed as { cases: readonly { readonly name: string }[] }).cases.map((entry) => entry.name),
    )
  })

  test("declares the one emitted bus event", () => {
    expect(fixture.events.emitted).toEqual(["changed"])
    expect(Object.keys(manifest.events)).toEqual(["changed"])
  })
})
