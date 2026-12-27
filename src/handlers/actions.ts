/**
 * The nine declared actions: one preview and one commit for each write the plugin offers (contract §8).
 *
 * Every write-capable tool is a declared action, so a person can offer it from an app: the preview is a `plans: true`
 * read that writes nothing and answers what the change would do, and the write method commits exactly that plan. A
 * preview validates its input with the same `select` rules and item checks the commit runs, so an input a commit would
 * refuse is refused before anyone is asked to confirm it, and the commit runs only what the preview showed.
 *
 * The effects are the contract's four: `boxd.ensure`, `boxd.submit`, `boxd.harvest`, `boxd.resume`, `boxd.reassign`,
 * `boxd.golden` and `boxd.exec` may spend money because they create, resize, reopen, wake, rename or reboot a machine,
 * or build a builder; `boxd.golden` also prunes images for good; `boxd.drop` is irreversible because the machine is
 * gone; `boxd.sleep` is local. No action reaches another person.
 *
 * Each `input` is the commit's own schema, so a client validates a call and renders its fields before the plan runs;
 * `titled` gives every property, at every depth, the `title` invariant 4 asks for.
 */
import type { ActionEffect, JsonSchema } from "@we-the-rebel-alliance/plugin-contract/manifest"
import {
  DROP_INPUT,
  ENSURE_INPUT,
  EXEC_INPUT,
  GOLDEN_INPUT,
  HARVEST_INPUT,
  REASSIGN_INPUT,
  RESUME_INPUT,
  SLEEP_INPUT,
  SUBMIT_INPUT,
  titled,
} from "./schemas.js"

/** One declared action: its id, copy, consequences, two methods, and the schemas both doors check. */
export interface ActionSpec {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly reversible: boolean
  readonly effects: readonly ActionEffect[]
  readonly preview: string
  readonly commit: string
  readonly input: JsonSchema
  readonly output: JsonSchema
}

/**
 * The structured cost of a spend action. A preview shows resolved targets, numeric estimates, the finite ceiling and
 * what stays unknown; a commit keeps the same shape and adds its truthful settled or unsettled usage. Exact USD rates
 * carry whole microdollars, and EUR rates convert up to whole microdollars only when the operator sets `usdPerEur`.
 */
const NULLABLE_STRING = { anyOf: [{ type: "string" }, { type: "null" }] }
const NULLABLE_NUMBER = { anyOf: [{ type: "number" }, { type: "null" }] }
const RATE_PROVENANCE_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    source: { type: "string" },
    date: { type: "string" },
    basis: { type: "string" },
    gap: { type: "string" },
  },
  required: ["source", "date", "basis"],
  additionalProperties: false,
}
const RATES_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    vcpuHour: { type: "number" },
    ramGiBHour: { type: "number" },
    diskGiBHour: { type: "number" },
    ratesSource: { type: "string", enum: ["usage", "public"] },
  },
  required: ["vcpuHour", "ramGiBHour", "diskGiBHour", "ratesSource"],
  additionalProperties: false,
}
const USD_MICROS_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    vcpuHour: { type: "integer", minimum: 1 },
    ramGiBHour: { type: "integer", minimum: 1 },
    diskGiBHour: { type: "integer", minimum: 1 },
  },
  required: ["vcpuHour", "ramGiBHour", "diskGiBHour"],
  additionalProperties: false,
}
const CONVERSION_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    currency: { type: "string", enum: ["EUR"] },
    usdPerEur: { type: "number" },
    rounding: { type: "string", enum: ["ceil"] },
  },
  required: ["currency", "usdPerEur", "rounding"],
  additionalProperties: false,
}
const SPEND_OPERATION_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    kind: { type: "string" },
    workId: { type: "string" },
    machine: { type: "string" },
    region: { type: "string" },
    size: { type: "string" },
    condition: { type: "string" },
    optional: { type: "boolean" },
    hoursMax: NULLABLE_NUMBER,
    hourlyEstimate: NULLABLE_NUMBER,
    hourlyMaximum: NULLABLE_NUMBER,
    usdMicros: { anyOf: [{ type: "object" }, { type: "null" }] },
    note: { type: "string" },
  },
  required: ["kind", "optional", "hoursMax", "hourlyEstimate", "hourlyMaximum"],
  additionalProperties: false,
}
const SPEND_MAXIMUM_SCHEMA: JsonSchema = {
  anyOf: [
    { type: "null" },
    {
      type: "object",
      properties: {
        hours: NULLABLE_NUMBER,
        perHour: NULLABLE_NUMBER,
        amount: NULLABLE_NUMBER,
        guaranteed: { type: "boolean" },
        unknown: { type: "array", items: { type: "string" } },
        usdMicros: { anyOf: [{ type: "object" }, { type: "null" }] },
      },
      required: ["hours", "perHour", "amount", "guaranteed", "unknown", "usdMicros"],
      additionalProperties: false,
    },
  ],
}
const SPEND_CEILING_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    configured: { type: "boolean" },
    enforceable: { type: "boolean" },
    source: { type: "string" },
    action: { type: "string", enum: ["warn", "refuse"] },
    caps: { type: "object", additionalProperties: true },
    missing: { type: "string" },
    used: { type: "object", additionalProperties: true },
    remaining: { type: "object", additionalProperties: true },
    note: { type: "string" },
  },
  required: ["configured", "enforceable", "source", "caps"],
  additionalProperties: false,
}
export const SPEND_COST_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    billable: { type: "boolean" },
    charge: { type: "string", enum: ["none", "conditional", "confirmed"] },
    operations: { type: "array", items: SPEND_OPERATION_SCHEMA },
    currency: NULLABLE_STRING,
    priceKnown: { type: "boolean" },
    rates: { anyOf: [RATES_SCHEMA, { type: "null" }] },
    rateProvenance: { anyOf: [RATE_PROVENANCE_SCHEMA, { type: "null" }] },
    usdMicros: { anyOf: [USD_MICROS_SCHEMA, { type: "null" }] },
    conversion: CONVERSION_SCHEMA,
    estimate: { anyOf: [{ type: "null" }, { type: "object", additionalProperties: true }] },
    maximum: SPEND_MAXIMUM_SCHEMA,
    ceiling: SPEND_CEILING_SCHEMA,
    allowed: { type: "boolean" },
    refusal: { type: "object", additionalProperties: true },
    unknown: { type: "array", items: { type: "string" } },
    notes: { type: "array", items: { type: "string" } },
  },
  required: ["billable", "charge", "operations", "currency", "priceKnown", "rates", "rateProvenance", "usdMicros", "estimate", "maximum", "ceiling", "allowed", "unknown", "notes"],
  additionalProperties: false,
}
const SPEND_BOUND_SCHEMA: JsonSchema = {
  anyOf: [
    {
      type: "object",
      properties: {
        usd_micros: { type: "integer", minimum: 0, title: "USD micros bound" },
        kind: { type: "string", enum: ["bound"], title: "Cost role" },
      },
      required: ["usd_micros"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["unknown"], title: "Unknown price role" },
        unit: { type: "string", minLength: 1, maxLength: 40, title: "Billing unit" },
        limit: { type: "number", minimum: 0, title: "Unit upper limit" },
        estimate: { type: "number", minimum: 0, title: "Estimated rate or amount" },
        note: { type: "string", maxLength: 160, title: "Price note" },
      },
      required: ["kind", "unit"],
      additionalProperties: false,
    },
  ],
}

const SPEND_USAGE_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    state: { type: "string", enum: ["uncharged", "uncertain"] },
    settlement: { type: "string", enum: ["uncharged", "uncertain"] },
    uncertain: { type: "boolean" },
    billable: { type: "boolean" },
    operations: { type: "array", items: SPEND_OPERATION_SCHEMA },
    rates: { anyOf: [RATES_SCHEMA, { type: "null" }] },
    rateProvenance: { anyOf: [RATE_PROVENANCE_SCHEMA, { type: "null" }] },
    usdMicros: { anyOf: [USD_MICROS_SCHEMA, { type: "null" }] },
    conversion: CONVERSION_SCHEMA,
    estimate: { anyOf: [{ type: "null" }, { type: "object", additionalProperties: true }] },
    maximum: SPEND_MAXIMUM_SCHEMA,
    measured: { anyOf: [{ type: "null" }, { type: "object", additionalProperties: true }] },
    metered: { type: "object", additionalProperties: true },
    charged: { type: "object", additionalProperties: true },
    reason: NULLABLE_STRING,
    next: NULLABLE_STRING,
    reconciliation: { anyOf: [{ type: "null" }, { type: "object", additionalProperties: true }] },
    reservation: { anyOf: [{ type: "null" }, { type: "object", additionalProperties: true }] },
  },
  required: ["state", "settlement", "uncertain", "billable", "operations", "rates", "rateProvenance", "usdMicros", "estimate", "maximum", "measured", "metered", "charged", "reason", "next", "reconciliation", "reservation"],
  additionalProperties: false,
}

/**
 * What an action's `output` is, and what both halves of it answer under `output`: the exact input that runs, and, on
 * the commit, the write's own receipt.
 *
 * §8 gives a preview `{ method, output, changes?, cost?, trust }` and a commit `{ output, cost?, trust }`, and a host's `act`
 * checks each answer's `output` against this one schema, so it is written to hold both: `input` is always there, and
 * `receipt` appears when the write has run. A person therefore sees the input the preview will commit, and the receipt
 * the commit returned.
 */
export const ACTION_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    input: { type: "object", additionalProperties: true, title: "The input that runs" },
    receipt: { type: "object", additionalProperties: true, title: "What the write answered" },
    usage: { type: "object", additionalProperties: true, title: "The spend usage of this commit", description: "For a spend action, the structured usage report: uncharged or uncertain with estimates, measured ledger counters, metered and charged status and reconciliation." },
  },
  required: ["input"],
  additionalProperties: true,
}

/** A preview's whole answer, as §8 gives it: the plan it commits, what it changes, and its trust. */
export const PLAN_ANSWER: JsonSchema = {
  type: "object",
  properties: {
    method: { type: "string", title: "The method that commits it" },
    output: ACTION_OUTPUT,
    changes: { type: "array", items: { type: "string" }, title: "What it will change" },
    cost: SPEND_BOUND_SCHEMA,
    trust: { type: "string", enum: ["untrusted"], title: "The answer is data" },
  },
  required: ["method", "output", "trust"],
  additionalProperties: false,
}

/** A commit's whole answer: the receipt, the cost usage of a spend action, and the input it ran, marked untrusted. */
export const COMMIT_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    output: ACTION_OUTPUT,
    cost: SPEND_USAGE_SCHEMA,
    trust: { type: "string", enum: ["untrusted"], title: "The answer is data" },
  },
  required: ["output", "trust"],
  additionalProperties: false,
}

/** A write's answer as §8 gives it: the input that ran, the receipt, and untrusted. */
export function committed(value: unknown, input: Readonly<Record<string, unknown>>): { readonly output: { readonly input: unknown; readonly receipt: unknown }; readonly trust: "untrusted" } {
  return { output: { input, receipt: value }, trust: "untrusted" }
}

/** Every declared action, in the order a person reads them, with the same metadata the manifest carries. */
export const ACTIONS: readonly ActionSpec[] = [
  {
    id: "boxd.ensure",
    title: "Ensure a work",
    description:
      "Make a work exist and ready, or converge an existing work to the requested machine, repository and settings; creating, resizing or waking a machine bills by the hour.",
    reversible: false,
    effects: ["spend"],
    preview: "plan_ensure",
    commit: "ensure",
    input: titled(ENSURE_INPUT),
    output: ACTION_OUTPUT,
  },
  {
    id: "boxd.submit",
    title: "Submit a prompt",
    description: "Copy any named files into a work and admit one prompt on its guest OpenCode; a hibernated machine is woken and bills while it runs.",
    reversible: false,
    effects: ["spend"],
    preview: "plan_submit",
    commit: "submit",
    input: titled(SUBMIT_INPUT),
    output: ACTION_OUTPUT,
  },
  {
    id: "boxd.harvest",
    title: "Harvest a work",
    description:
      "Bring a work's sessions, named files, git patch and untracked files back here, replacing the stored transcript only after each copy is verified; a hibernated machine is woken and bills while it runs.",
    reversible: false,
    effects: ["spend"],
    preview: "plan_harvest",
    commit: "harvest",
    input: titled(HARVEST_INPUT),
    output: ACTION_OUTPUT,
  },
  {
    id: "boxd.sleep",
    title: "Sleep a work",
    description: "Hibernate the work's machine: it keeps its disk, memory and session and bills only for disk; a shared machine hibernates when every work on it is asleep.",
    reversible: false,
    effects: ["local"],
    preview: "plan_sleep",
    commit: "sleep",
    input: titled(SLEEP_INPUT),
    output: ACTION_OUTPUT,
  },
  {
    id: "boxd.resume",
    title: "Resume a work",
    description: "Wake the work's machine, or rebuild it from its recorded image and saved transcript when it is gone; a rebuild or wake makes the machine bill by the hour.",
    reversible: false,
    effects: ["spend"],
    preview: "plan_resume",
    commit: "resume",
    input: titled(RESUME_INPUT),
    output: ACTION_OUTPUT,
  },
  {
    id: "boxd.reassign",
    title: "Reassign a work",
    description: "Move an unstarted work's machine to a new work id by renaming and relabelling it, which wakes or reboots the machine and bills by the hour.",
    reversible: false,
    effects: ["spend"],
    preview: "plan_reassign",
    commit: "reassign",
    input: titled(REASSIGN_INPUT),
    output: ACTION_OUTPUT,
  },
  {
    id: "boxd.golden",
    title: "Build golden images",
    description: "Build, save, prune or list golden and warm images; a builder machine bills by the hour and a prune removes unused images for good.",
    reversible: false,
    effects: ["spend", "irreversible"],
    preview: "plan_golden",
    commit: "golden",
    input: titled(GOLDEN_INPUT),
    output: ACTION_OUTPUT,
  },
  {
    id: "boxd.exec",
    title: "Run a command on a work",
    description: "Run one command with a timeout on a work's machine and return its exit code and redacted output; it asks even at access all, and waking a hibernated machine bills by the hour.",
    reversible: false,
    effects: ["spend"],
    preview: "plan_exec",
    commit: "exec",
    input: titled(EXEC_INPUT),
    output: ACTION_OUTPUT,
  },
  {
    id: "boxd.drop",
    title: "Drop a work",
    description: "Destroy a work's machine and close the work once the harvest and git guard prove every commit, path and session is saved.",
    reversible: false,
    effects: ["irreversible"],
    preview: "plan_drop",
    commit: "drop",
    input: titled(DROP_INPUT),
    output: ACTION_OUTPUT,
  },
]
