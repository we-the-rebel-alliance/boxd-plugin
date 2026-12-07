// The declared actions' recordings: the fixture's `actions` and `grants` sections, made here so they cannot drift.
//
// Every declared action records its preview's answer and its commit's answer. The previews write nothing, so they are
// run against the plugin's own handlers with a fake work; a commit is the plugin's own receipt, and the fixture keeps
// one per action so the confirm-then-commit flow is proven. The grants section is a host key and the five cases #40
// names, signed for `boxd.drop`, the one action a person can offer from an app without an agent.
import { generateKeyPairSync } from "node:crypto"
import type { JsonSchema } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { signGrant } from "@we-the-rebel-alliance/plugin-contract/grant"
import { ACTIONS } from "../../src/handlers/actions.js"
import { previewHandler } from "../../src/handlers/plan.js"
import { PACKAGE } from "../../src/manifest.js"
import { checkServices } from "./check-services.js"

/** The preview each action runs, as the fixture records it: the answer, not the planId the register mints. */
export interface RecordedAction {
  readonly id: string
  readonly preview: { readonly answer: unknown }
  readonly commit: { readonly answer: unknown }
}

/** A grant case, in the shape the kit's `grants.cases` holds. */
export interface RecordedGrantCase {
  readonly name: string
  readonly token: string
  readonly input: unknown
  readonly request: Record<string, unknown>
  readonly store?: { readonly used: readonly string[] }
  readonly expect: { readonly ok: boolean; readonly code?: string }
}

const AUDIENCE = PACKAGE
const CONSUMER = "example-app"
const ACCOUNT = "default"
const NOW = 1_765_000_000
const DIGEST_INPUT = { workId: "review-api" }

/** The host key the fixture records: one Ed25519 pair, made fresh, so no committed file carries a private key. */
export function hostKey(): { readonly publicKey: string; readonly privateKey: string; readonly kid: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  return {
    kid: "boxd_fixture_host",
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  }
}

/** The grant request a recorded case replays: the action, the consumer, the account and the manifest it was signed for. */
export function grantRequest(input: unknown): Record<string, unknown> {
  return {
    act: "boxd.drop",
    actions: { "boxd.drop": "required" },
    audience: AUDIENCE,
    consumer: CONSUMER,
    capability: "boxd.drop",
    account: ACCOUNT,
    scope: {},
    manifest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
    now: NOW + 30,
    input,
  }
}

/** One compact token, signed by the fixture's own host key for one case. */
function token(key: string, kid: string, over: { readonly input?: unknown; readonly iat?: number; readonly exp?: number; readonly jti?: string; readonly audience?: string; readonly cfm?: boolean } = {}): string {
  const iat = over.iat ?? NOW
  const exp = over.exp ?? NOW + 60
  return signGrant({
    kid,
    key,
    audience: over.audience ?? AUDIENCE,
    consumer: CONSUMER,
    capability: "boxd.drop",
    account: ACCOUNT,
    act: "boxd.drop",
    manifest: grantRequest({})["manifest"] as string,
    input: over.input ?? DIGEST_INPUT,
    iat,
    exp,
    jti: over.jti ?? "jti-fixture-1",
    // The action's confirmation is required, so every case that is meant to be judged on another rule still carries
    // a person's confirmation; only the replay case would otherwise fail on the confirmation first.
    ...(over.cfm === false ? {} : { cfm: true as const }),
  })
}

/** The five cases #40 names: one that verifies and the four disagreements the old per-plugin copies had. */
export function grantCases(keys: { readonly privateKey: string; readonly kid: string }): readonly RecordedGrantCase[] {
  return [
    { name: "valid", token: token(keys.privateKey, keys.kid), input: DIGEST_INPUT, request: grantRequest(DIGEST_INPUT), store: { used: [] }, expect: { ok: true } },
    {
      name: "wrong-aud",
      token: token(keys.privateKey, keys.kid, { jti: "jti-fixture-2", audience: "someone-else" }),
      input: DIGEST_INPUT,
      request: grantRequest(DIGEST_INPUT),
      store: { used: [] },
      expect: { ok: false, code: "GRANT_AUDIENCE_MISMATCH" },
    },
    {
      name: "replayed",
      token: token(keys.privateKey, keys.kid, { jti: "jti-fixture-3" }),
      input: DIGEST_INPUT,
      request: grantRequest(DIGEST_INPUT),
      store: { used: ["jti-fixture-3"] },
      expect: { ok: false, code: "GRANT_REPLAYED" },
    },
    {
      name: "expired",
      token: token(keys.privateKey, keys.kid, { jti: "jti-fixture-4", iat: NOW - 120, exp: NOW - 60 }),
      input: DIGEST_INPUT,
      request: grantRequest(DIGEST_INPUT),
      store: { used: [] },
      expect: { ok: false, code: "GRANT_EXPIRED" },
    },
    {
      name: "digest-mismatch",
      token: token(keys.privateKey, keys.kid, { jti: "jti-fixture-5" }),
      input: { workId: "another-work" },
      request: grantRequest({ workId: "another-work" }),
      store: { used: [] },
      expect: { ok: false, code: "GRANT_DIGEST_MISMATCH" },
    },
  ]
}

/** One preview's answer for the fixture: the method it commits, its input and its changes, with no planId. */
export async function previewAnswer(preview: string, input: Record<string, unknown>): Promise<unknown> {
  const action = ACTIONS.find((entry) => entry.preview === preview)
  if (action === undefined) throw new Error(`no action previews through ${preview}`)
  const handler = previewHandler(action, checkServices() as never)
  return handler.run(input, {} as never)
}

/** The input each preview records: the smallest one its own schema accepts, so the fixture shows a real plan. */
export const PREVIEW_INPUTS: Readonly<Record<string, Record<string, unknown>>> = {
  plan_ensure: { workId: "review-api" },
  plan_submit: { workId: "review-api", text: "Review the API and report." },
  plan_harvest: { workId: "review-api" },
  plan_sleep: { workId: "review-api" },
  plan_resume: { workId: "review-api" },
  plan_reassign: { from: "review-api", to: "review-docs" },
  plan_golden: { region: "fra", size: "2x8" },
  plan_exec: { workId: "review-api", command: ["git", "status", "--short"] },
  plan_drop: { workId: "review-api" },
}

/** The output schema a preview's plan carries, so a recording shows what the commit answers. */
export const OUTPUT_SCHEMA: JsonSchema = { type: "object", additionalProperties: true }
