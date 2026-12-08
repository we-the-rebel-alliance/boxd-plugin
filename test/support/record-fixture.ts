/**
 * Writes `fixtures/conformance.json` from the plugin's own handlers: the page, the probe, the works snapshot, the status
 * answer, the declared actions' plans and receipts, the RPC replay inputs and the grant cases.
 *
 * The fixture is committed, and `test/conformance/fixture.test.ts` fails when it drifts from what this function answers
 * now, so a change to a handler or to a manifest cannot leave the recording behind. Write it again with
 * `BOXD_RECORD=1 bun test test/conformance/fixture.test.ts`; without the variable the test only compares.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ACTIONS } from "../../src/handlers/actions.js"
import { previewHandler } from "../../src/handlers/plan.js"
import { VERSION } from "../../src/manifest.js"
import { grantCases, hostKey, PREVIEW_INPUTS } from "./actions-fixture.js"
import { checkServices } from "./check-services.js"

const ROOT = new URL("../..", import.meta.url).pathname
const FIXTURE = join(ROOT, "fixtures", "conformance.json")

/** The plan each declared action's preview answers, with no planId: the register mints that. */
export async function actionRecordings(): Promise<readonly { readonly id: string; readonly preview: { readonly answer: unknown }; readonly commit: { readonly answer: unknown } }[]> {
  const recorded = []
  for (const action of ACTIONS) {
    const input = PREVIEW_INPUTS[action.preview] ?? {}
    const plan = (await previewHandler(action, checkServices() as never).run(input, {} as never)) as Record<string, unknown>
    // §8's preview answer carries no `method`: the register adds it, and the fixture keeps only the fields it defines.
    const { method: _method, ...answer } = plan
    recorded.push({
      id: action.id,
      preview: { answer },
      // The commit's answer is its own receipt in §8's shape: the handler's answer under `output`, marked untrusted.
      // It carries the plan's input, the one thing a fixture can know without a machine, so `act`'s commit phase checks
      // the same two fields the real commit answers.
      commit: { answer: { output: { input: (answer["output"] as { readonly input?: unknown }).input }, trust: "untrusted" } },
    })
  }
  return recorded
}

/** The RPC replay inputs: each planning method's own, which T1 runs to mint the planId its commit takes. */
export function rpcInputs(): Record<string, Record<string, unknown>> {
  return Object.fromEntries(ACTIONS.map((action) => [action.preview, PREVIEW_INPUTS[action.preview] ?? {}]))
}

/** The fixture with the actions, the grants and the new replay inputs folded in, in a stable key order. */
export async function recordedFixture(): Promise<Record<string, unknown>> {
  const current = JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, unknown>
  const keys = hostKey()
  const next: Record<string, unknown> = {}
  for (const key of ["$comment", "plugin", "namespace", "sources"]) if (current[key] !== undefined) next[key] = current[key]
  next["actions"] = await actionRecordings()
  // The status answer records the version that answered it, so a version bump is part of the recording.
  const events = current["events"] as Record<string, unknown> | undefined
  if (events !== undefined) {
    const status = events["status"] as Record<string, unknown> | undefined
    next["events"] = status === undefined ? events : { ...events, status: { ...status, version: VERSION } }
  }
  next["grants"] = { publicKey: keys.publicKey, cases: grantCases(keys) }
  next["rpc"] = { inputs: rpcInputs() }
  return next
}

/** Write the fixture, as `BOXD_RECORD=1` asks. */
export async function writeFixture(): Promise<void> {
  writeFileSync(FIXTURE, `${JSON.stringify(await recordedFixture(), null, 2)}\n`)
}
