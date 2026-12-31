/**
 * Writes `fixtures/conformance.json` from the plugin's own handlers: the page, the probe, the works snapshot, the status
 * answer, the declared actions' plans and receipts, the RPC replay inputs and the grant cases.
 *
 * The fixture is committed, and `test/conformance/fixture.test.ts` fails when it drifts from what this function answers
 * now, so a change to a handler or to a manifest cannot leave the recording behind. Write it again with
 * `BOXD_RECORD=1 bun test test/conformance/fixture.test.ts`; without the variable the test only compares. Every section
 * this file writes is what the tests read back, so the recording command exits 0 on a fixture that had drifted.
 */
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { statusAnswer } from "@we-the-rebel-alliance/plugin-contract/accounts"
import { ACTIONS } from "../../src/handlers/actions.js"
import { listWorks, probeWorks } from "../../src/handlers/events.js"
import { previewHandler } from "../../src/handlers/plan.js"
import { manifest, PACKAGE, VERSION } from "../../src/manifest.js"
import type { WorkBrief } from "../../src/results.js"
import type { WorkEvent } from "../../src/ports.js"
import { machinesSnapshot, worksSnapshot } from "../../src/status.js"
import { grantCases, hostKey, PREVIEW_INPUTS } from "./actions-fixture.js"
import { checkServices } from "./check-services.js"
import { fleet as fleetFixture } from "./fleet.js"

const ROOT = new URL("../..", import.meta.url).pathname
const FIXTURE = join(ROOT, "fixtures", "conformance.json")

/** The identity the recorded page and probe answer for: one local account, as a probe reports this machine. */
const OWNER = { id: "os-user:ana@studio", label: "ana on studio" }

/** The instant the recording says it was read at: fixed, so a recording is the same file every time. */
export const RECORDED_AS_OF = "2026-11-16T10:00:00.000Z"

/** The three events the recorded page holds, from `ready` to `idle` with a completed run. */
const EVENTS: readonly WorkEvent[] = [
  { seq: 1, at: "2026-11-16T09:30:00.000Z", workId: "review-api", from: null, to: "ready" },
  { seq: 2, at: "2026-11-16T09:40:00.000Z", workId: "review-api", from: "ready", to: "busy" },
  { seq: 3, at: "2026-11-16T09:50:00.000Z", workId: "review-api", from: "busy", to: "idle", outcome: "completed" },
]

/** The two works the recorded snapshot holds: one finished and saved, one asleep and stale. */
export const RECORDED_WORKS: readonly WorkBrief[] = [
  {
    workId: "review-api",
    region: "fra",
    phase: "idle",
    outcome: "completed",
    saved: "fresh",
    done: {
      at: "2026-11-16T09:50:00.000Z",
      summary: "The API is reviewed and its tests pass.",
      prs: ["https://github.com/example/api/pull/7"],
    },
    lastActivityAt: "2026-11-16T09:50:00.000Z",
  },
  { workId: "docs", region: "nyc", phase: "asleep", outcome: null, saved: "stale", lastActivityAt: "2026-11-15T18:00:00.000Z" },
]

/** The deps the recorded page and probe run against: the events above, this machine's identity and the fixed instant. */
export const recordedDeps = {
  ledger: {
    eventsSince: async (q: number) => ({ events: EVENTS.filter((event) => event.seq > q), cursor: 3, cursorExpired: false }),
  },
  identity: () => ({ id: OWNER.id, label: OWNER.label }),
  now: () => new Date(RECORDED_AS_OF),
}

/** The input the recorded page was asked for: the works source from that day's start, ten at a time. */
export const RECORDED_PAGE_INPUT = { source: "works", since: "2026-11-16T00:00:00Z", limit: 10 }

/** The machine summary the recorded machines snapshot holds: one open work and one actionable orphan. */
const RECORDED_MACHINES = fleetFixture({
  asOf: RECORDED_AS_OF,
  machines: {
    counts: { work: 1, registry: 0, "other-ledger": 0, kept: 0, golden: 0, orphan: 1 },
    orphans: [{ machine: "oc-stray", region: "nyc", status: "hibernated", why: "legacy-labels", actionable: true, next: 'boxd_ensure({ workId: "stray" }) adopts it' }],
    more: 0,
    limit: 600,
    inUse: 2,
    free: 598,
    byState: { running: 1, starting: 0, standby: 0, hibernated: 1, stopped: 0, other: 0 },
    works: 1,
    perRegion: [
      { region: "fra", limit: 300, inUse: 1, free: 299, byState: { running: 1, starting: 0, standby: 0, hibernated: 0, stopped: 0, other: 0 }, works: 1 },
      { region: "nyc", limit: 300, inUse: 1, free: 299, byState: { running: 0, starting: 0, standby: 0, hibernated: 1, stopped: 0, other: 0 }, works: 0 },
    ],
  },
})

/** The page, both probes, the works and machines snapshots, as the handlers answer them now. */
export async function sourceRecordings(): Promise<Record<string, unknown>> {
  const page = await listWorks(recordedDeps, RECORDED_PAGE_INPUT)
  const probe = probeWorks(recordedDeps, { source: "works" })
  const snapshot = worksSnapshot({ asOf: RECORDED_AS_OF, works: RECORDED_WORKS } as never)
  const machines = machinesSnapshot(RECORDED_MACHINES)
  return {
    // A case carries no `name`: the key is redacted as personal data by the kit's recorder, so the recording keeps only
    // what the kit would not change, and the file it writes is the file the test compares.
    "boxd.works": {
      cases: [{ input: RECORDED_PAGE_INPUT, expect: "page", answer: page }],
      probe: { answer: probe },
    },
    "boxd.works.list": { probe: { answer: probe }, snapshot: { answer: snapshot } },
    "boxd.machines.list": { snapshot: { answer: machines } },
  }
}

/** The plugin status answer, from the manifest and the version this package installs. */
export function statusRecording(): Record<string, unknown> {
  const answer = statusAnswer({
    manifest,
    version: VERSION,
    hostVersion: manifest.plugin.host.opencode,
    accounts: [],
    problems: [],
    unguardedAgents: { ok: true, agents: [] },
  })
  return answer as unknown as Record<string, unknown>
}

/** The plan each declared action's preview answers, with no planId: the register mints that. */
export interface ActionRecording {
  readonly id: string
  readonly preview: { readonly answer: unknown }
  readonly commit: { readonly answer: unknown }
}

export async function actionRecordings(): Promise<readonly ActionRecording[]> {
  const recorded = []
  for (const action of ACTIONS) {
    const input = PREVIEW_INPUTS[action.preview] ?? {}
    const plan = (await previewHandler(action, checkServices() as never).run(input, {} as never)) as Record<string, unknown>
    // §8's preview answer carries no `method`: the register adds it, and the fixture keeps only the fields it defines.
    const { method: _method, ...answer } = plan
    recorded.push({
      id: action.id,
      preview: { answer },
      // A constructed §8 commit answer: it carries only the plan's input, the one thing a fixture can know without a
      // machine, and is not a handler answer or host replay result. The other eight actions have no host replay proof
      // here; submit has its host RPC proof in test/host/submit-replay.test.ts.
      commit: { answer: { output: { input: (answer["output"] as { readonly input?: unknown }).input }, trust: "untrusted" } },
    })
  }
  return recorded
}

/** The RPC replay inputs: each planning method's own, which T1 runs to mint the planId its commit takes. */
export function rpcInputs(): Record<string, Record<string, unknown>> {
  return Object.fromEntries(ACTIONS.map((action) => [action.preview, PREVIEW_INPUTS[action.preview] ?? {}]))
}

/** What the recording is, in one sentence: the fixture's own `$comment`. */
export const RECORDED_COMMENT = [
  "Recorded from the plugin's own handlers: one local account, the works source's page and probe, the works and",
  "machines snapshots, the status answer, the declared actions' plans and receipts, the grant cases and the inputs each non-read",
  "method is refused with over RPC.",
].join(" ")

/** The fixture with the actions, the grants and the new replay inputs folded in, in a stable key order. */
export async function recordedFixture(): Promise<Record<string, unknown>> {
  const keys = hostKey()
  const next: Record<string, unknown> = {}
  // Every section is written from the handlers or the manifest, never copied from the file being replaced, so a
  // recording repairs a drifted section instead of carrying it forward.
  next["$comment"] = RECORDED_COMMENT
  next["plugin"] = PACKAGE
  next["namespace"] = manifest.plugin.summary
  next["sources"] = await sourceRecordings()
  next["actions"] = await actionRecordings()
  // The bus events the manifest declares, so a drifted list is repaired rather than copied, then the status answer.
  next["events"] = { emitted: Object.keys(manifest.events), status: statusRecording() }
  next["grants"] = { publicKey: keys.publicKey, cases: grantCases(keys) }
  next["rpc"] = { inputs: rpcInputs() }
  return next
}

/** Write the fixture, as `BOXD_RECORD=1` asks. */
export async function writeFixture(): Promise<void> {
  writeFileSync(FIXTURE, `${JSON.stringify(await recordedFixture(), null, 2)}\n`)
}
