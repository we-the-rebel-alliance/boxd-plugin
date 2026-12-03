/** `status`: the contract's status answer, and the `boxd.works.list` snapshot a consumer reads with `{ list: "works" }`. */
import { NO_ACCOUNTS, STATUS_SCHEMA, statusAnswer } from "@we-the-rebel-alliance/plugin-contract/accounts"
import type { JsonSchema } from "@we-the-rebel-alliance/plugin-contract/manifest"
import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import { manifest, VERSION } from "../manifest.js"
import { WORK_LABEL_KEYS } from "../ports.js"
import type { StatusResult } from "../results.js"
import { worksSnapshot } from "../status.js"
import { guarded } from "./run.js"
import { STATUS_INPUT } from "./schemas.js"

/** What the status handler knows at setup: the installed host and its problems. */
export interface StatusDeps {
  readonly hostVersion: string
  readonly problems: () => readonly string[]
  /** One fleet read for the status answer: the listing's sign-in state, or the label groups the call asks for. */
  readonly fleet: (input?: Record<string, unknown>) => Promise<StatusResult>
  /** One fleet read for the works list snapshot: every work, newest activity first. */
  readonly works: () => Promise<StatusResult>
}

const LIST: JsonSchema = {
  type: "object",
  properties: {
    data: {
      type: "object",
      properties: {
        items: {
          type: "array",
          maxItems: 50,
          items: {
            type: "object",
            properties: { id: { type: "string", maxLength: 128 }, text: { type: "string", maxLength: 200 }, note: { type: "string", maxLength: 200 } },
            required: ["id", "text"],
            additionalProperties: false,
          },
        },
        editable: { type: "boolean", enum: [false] },
      },
      required: ["items", "editable"],
      additionalProperties: false,
    },
    asOf: { type: "string", minLength: 1 },
    trust: { type: "string", enum: ["untrusted"] },
  },
  required: ["data", "asOf", "trust"],
  additionalProperties: false,
}

const WHERE: JsonSchema = {
  type: "object",
  properties: {
    product: { type: "string" },
    role: { type: "string" },
    feature: { type: "string" },
    task: { type: "string" },
  },
  additionalProperties: false,
}

const LABEL_GROUP: JsonSchema = {
  type: "object",
  properties: {
    label: { type: "string", maxLength: 63 },
    awake: { type: "integer", minimum: 0 },
    busy: { type: "integer", minimum: 0 },
    asleep: { type: "integer", minimum: 0 },
    open: { type: "integer", minimum: 0 },
    perHour: { type: "number", minimum: 0 },
    hours: { type: "number", minimum: 0 },
    todayCost: { type: "number", minimum: 0 },
  },
  required: ["label", "awake", "busy", "asleep", "open", "perHour", "hours", "todayCost"],
  additionalProperties: false,
}

const LABEL_GROUPS: JsonSchema = {
  type: "object",
  properties: {
    state: { type: "string", enum: ["ok"] },
    asOf: { type: "string", minLength: 1 },
    by: { type: "string", enum: [...WORK_LABEL_KEYS] },
    where: WHERE,
    currency: { type: "string", minLength: 1 },
    perHour: { type: "number", minimum: 0 },
    groups: { type: "array", items: LABEL_GROUP },
  },
  required: ["state", "asOf", "by", "currency", "perHour", "groups"],
  additionalProperties: false,
}

const RECONCILE_LINE: JsonSchema = {
  type: "object",
  properties: {
    product: { anyOf: [{ type: "string" }, { type: "null" }] },
    works: { type: "integer", minimum: 0 },
    estimate: { type: "number" },
    metered: { anyOf: [{ type: "number" }, { type: "null" }] },
    difference: { anyOf: [{ type: "number" }, { type: "null" }] },
  },
  required: ["product", "works", "estimate", "metered", "difference"],
  additionalProperties: false,
}

const RECONCILE: JsonSchema = {
  type: "object",
  properties: {
    day: { type: "string" },
    currency: { type: "string", minLength: 1 },
    complete: { type: "boolean" },
    unavailable: { type: "string" },
    charged: { anyOf: [{ type: "number" }, { type: "null" }] },
    lines: { type: "array", items: RECONCILE_LINE },
    totals: {
      type: "object",
      properties: {
        estimate: { type: "number" },
        metered: { anyOf: [{ type: "number" }, { type: "null" }] },
        difference: { anyOf: [{ type: "number" }, { type: "null" }] },
        chargedDifference: { anyOf: [{ type: "number" }, { type: "null" }] },
      },
      required: ["estimate", "metered", "difference", "chargedDifference"],
      additionalProperties: false,
    },
  },
  required: ["day", "currency", "complete", "charged", "lines", "totals"],
  additionalProperties: false,
}

const WORK_HOURS: JsonSchema = {
  type: "object",
  properties: {
    seconds: {
      type: "object",
      properties: {
        existed: { type: "integer", minimum: 0 },
        running: { type: "integer", minimum: 0 },
        asleep: { type: "integer", minimum: 0 },
      },
      required: ["existed", "running", "asleep"],
      additionalProperties: false,
    },
    estimate: {
      type: "object",
      properties: {
        amount: { type: "number" },
        currency: { type: "string", minLength: 1 },
        ratesSource: { type: "string", enum: ["usage", "public"] },
      },
      required: ["amount", "currency", "ratesSource"],
      additionalProperties: false,
    },
  },
  required: ["seconds", "estimate"],
  additionalProperties: false,
}

const COST: JsonSchema = {
  type: "object",
  properties: {
    currency: { type: "string", minLength: 1 },
    perHour: {
      type: "object",
      properties: {
        estimate: { type: "number" },
        running: { type: "number" },
        asleep: { type: "number" },
        basis: { type: "string" },
        ratesSource: { type: "string", enum: ["usage", "public"] },
      },
      required: ["estimate", "running", "asleep", "basis", "ratesSource"],
      additionalProperties: false,
    },
    today: {
      type: "object",
      properties: {
        machines: { anyOf: [{ type: "number" }, { type: "null" }] },
        complete: { type: "boolean" },
        unavailable: { type: "string" },
      },
      required: ["machines", "complete"],
      additionalProperties: false,
    },
    hours: {
      type: "object",
      properties: { ledger: WORK_HOURS, today: WORK_HOURS, since: WORK_HOURS },
      required: ["ledger", "today", "since"],
      additionalProperties: false,
    },
    reconcile: RECONCILE,
    works: {
      type: "array",
      items: {
        type: "object",
        properties: {
          workId: { type: "string" },
          machine: { anyOf: [{ type: "number" }, { type: "null" }] },
          model: { anyOf: [{ type: "number" }, { type: "null" }] },
          perHour: { type: "number" },
        },
        required: ["workId", "machine", "model", "perHour"],
        additionalProperties: false,
      },
    },
  },
  required: ["currency", "perHour", "today", "hours"],
  additionalProperties: false,
}

const COST_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    state: { type: "string", enum: ["ok"] },
    asOf: { type: "string", minLength: 1 },
    cost: COST,
  },
  required: ["state", "asOf", "cost"],
  additionalProperties: false,
}

const OUTPUT: JsonSchema = { anyOf: [STATUS_SCHEMA, LIST, LABEL_GROUPS, COST_OUTPUT] }

const DESCRIPTION =
  "The plugin's own state: its host range, its problems, the agents that lack its access rules, and the one next step. It holds no account or credential; sign in with the boxd CLI, and use probe for the local machine identity. It never reads a guest, so it never wakes a machine. Pass by with product, role, feature or task to group the open works by that label: the answer carries groups with awake, busy, asleep, open, cost per hour, today's running hours and today's estimated machine cost for each value, and where narrows the count to works carrying those labels. A work closed today still adds its cost. Pass include: [\"cost\"] for the cost block, and with day, a past local YYYY-MM-DD, reconcile that day's machine cost by product with boxd's metered usage and what it charged: the answer then carries cost.reconcile with its lines, charged, totals and complete. Pass list: \"works\" for the works list (id, phase and whether the work is done) a consumer binds as the boxd.works.list snapshot. For the fleet's counts, cost and per-work next calls, a person runs /boxd and an agent uses boxd_job or boxd_events_list."

/** The status handler. */
export function statusHandler(deps: StatusDeps): MethodHandler {
  return {
    description: DESCRIPTION,
    input: STATUS_INPUT,
    output: OUTPUT,
    async run(input, call) {
      return guarded(async () => {
        if (input.list === "works") {
          const works = await deps.works().then(
            (value) => ({ value }) as const,
            () => ({ error: true }) as const,
          )
          return worksSnapshot("value" in works ? works.value : null)
        }
        const includes = Array.isArray(input.include) ? input.include : []
        const wantsCost = includes.includes("cost")
        const wantsLabels = input.by !== undefined || input.where !== undefined
        const fleet = await deps.fleet(input).then(
          (value) => ({ value }) as const,
          (error: unknown) => ({ error }) as const,
        )
        if (wantsCost) {
          if ("error" in fleet) throw fleet.error
          if (input.day !== undefined && !fleet.value.cost.reconcile) throw new Error("the status read did not answer the reconciliation it was asked for")
          return { state: "ok", asOf: fleet.value.asOf, cost: fleet.value.cost }
        }
        if (wantsLabels) {
          if ("error" in fleet) throw fleet.error
          const groups = fleet.value.labelGroups
          if (!groups) throw new Error("the status read did not answer the label groups it was asked for")
          return {
            state: "ok",
            asOf: fleet.value.asOf,
            by: groups.by,
            ...(groups.where ? { where: groups.where } : {}),
            currency: fleet.value.cost.currency,
            perHour: groups.perHour,
            groups: groups.groups,
          }
        }
        const problems = [...deps.problems()]
        if ("error" in fleet) problems.push(`the boxd CLI could not answer its machine listing: ${fleet.error instanceof Error ? fleet.error.message.split("\n", 1)[0] : String(fleet.error)}`)
        else if (!fleet.value.cli.signedIn) problems.push("the boxd CLI is not signed in; run boxd auth login, then read status again.")
        return statusAnswer({ manifest, version: VERSION, hostVersion: deps.hostVersion, accounts: NO_ACCOUNTS, problems, unguardedAgents: await call.unguardedAgents() })
      })
    },
  }
}
