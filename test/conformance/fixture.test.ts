// The recorded conformance fixture against the plugin's own handlers: the page, the probe, the works list snapshot and
// the status answer in fixtures/conformance.json are what the handlers answer, and every non-read method records the
// input the contract's RPC confirmation check is refused with.
//
// `BOXD_RECORD=1` records first, before any comparison, so the command writes a fixture that had drifted and then
// compares the file it just wrote. Without it the test only compares, and a drift fails here.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { manifest, PACKAGE } from "../../src/manifest.js"
import {
  actionRecordings,
  RECORDED_AS_OF,
  RECORDED_PAGE_INPUT,
  RECORDED_WORKS,
  recordedDeps,
  recordedFixture,
  rpcInputs,
  sourceRecordings,
  statusRecording,
  writeFixture,
} from "../support/record-fixture.js"

interface RecordedAction {
  readonly id: string
  readonly preview: { readonly answer?: unknown }
  readonly commit: { readonly answer?: unknown }
}

interface RecordedSource {
  readonly cases?: { readonly input: Record<string, unknown>; readonly answer: unknown }[]
  readonly probe?: { readonly answer: unknown }
  readonly snapshot?: { readonly answer: unknown }
}

interface RecordedFixture {
  readonly plugin: string
  readonly namespace: string
  readonly actions?: readonly RecordedAction[]
  readonly grants?: { readonly cases: readonly { readonly name: string }[] }
  readonly events: { readonly status: Record<string, unknown>; readonly emitted?: readonly string[] }
  readonly sources: Record<string, RecordedSource>
  readonly rpc: { readonly inputs: Record<string, Record<string, unknown>> }
}

const RECORDING = process.env["BOXD_RECORD"] === "1"
const PATH = join(import.meta.dir, "..", "..", "fixtures", "conformance.json")
if (RECORDING) await writeFixture()
const fixture = JSON.parse(readFileSync(PATH, "utf8")) as RecordedFixture

describe("the recorded conformance fixture", () => {
  test("is the installed package's, and declares no plugin-held accounts", () => {
    expect(fixture.plugin).toBe(PACKAGE)
    expect(fixture).not.toHaveProperty("accounts")
    expect(fixture.namespace).toBe(manifest.plugin.summary)
  })

  test("records the page, both probes and the works snapshot the handlers answer", async () => {
    expect(fixture.sources).toEqual((await sourceRecordings()) as never)
    // The recorded page is the one the recorded input asks for, so a caller can replay it.
    expect(fixture.sources["boxd.works"].cases?.[0]?.input).toEqual(RECORDED_PAGE_INPUT)
  })

  test("records the status answer the contract's statusAnswer builds", () => {
    expect(fixture.events.status).toEqual(statusRecording())
  })

  test("records a plan input for every planning method, which the RPC confirmation replays", () => {
    const plans = Object.entries(manifest.methods)
      .filter(([, item]) => item.plans === true)
      .map(([method]) => method)
      .sort()
    expect(plans.length).toBeGreaterThan(0)
    expect(Object.keys(fixture.rpc.inputs).sort()).toEqual(plans)
    expect(rpcInputs()).toEqual(fixture.rpc.inputs)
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
    // The committed previews are the ones the handlers answer now.
    expect(await actionRecordings()).toEqual(fixture.actions as never)
    const grantNames = ["valid", "wrong-aud", "replayed", "expired", "digest-mismatch"]
    expect(fixture.grants?.cases.map((entry) => entry.name)).toEqual(grantNames)
  })

  test("is the recording the recorder writes, apart from the host key each recording mints", async () => {
    // One recording, made once: the grants carry a fresh key and signature per recording, so the test compares their
    // case names and leaves the signature to `npx plugin-kit record --check`. Every other section is what the handlers
    // and the manifest answer now, so a drifted one fails here.
    const now = (await recordedFixture()) as Record<string, unknown>
    const { grants: committed } = fixture as unknown as Record<string, unknown>
    const { grants: fresh } = now
    const withoutGrants = (value: unknown) =>
      Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([key]) => key !== "grants"))
    expect(withoutGrants(now)).toEqual(withoutGrants(fixture))
    expect((fresh as { cases: readonly { readonly name: string }[] }).cases.map((entry) => entry.name)).toEqual(
      (committed as { cases: readonly { readonly name: string }[] }).cases.map((entry) => entry.name),
    )
  })

  test("declares the one emitted bus event", () => {
    expect(fixture.events.emitted).toEqual(["changed"])
    expect(Object.keys(manifest.events)).toEqual(["changed"])
  })

  test("records the fixed instant and the two works the snapshot holds, so the recording repeats", async () => {
    expect(RECORDED_AS_OF).toBe("2026-11-16T10:00:00.000Z")
    expect(RECORDED_WORKS.map((work) => work.workId)).toEqual(["review-api", "docs"])
    // The deps the recording runs against answer that day's events, not this machine's.
    const page = (await recordedDeps.ledger.eventsSince(0)) as { events: readonly { seq: number }[] }
    expect(page.events.map((event) => event.seq)).toEqual([1, 2, 3])
    expect(recordedDeps.now().toISOString()).toBe(RECORDED_AS_OF)
  })
})
