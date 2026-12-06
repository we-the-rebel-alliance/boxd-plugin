/** `status`: the contract's status answer, and the `boxd.works.list` snapshot a consumer reads with `{ list: "works" }`. */
import { NO_ACCOUNTS, STATUS_SCHEMA, statusAnswer } from "@we-the-rebel-alliance/plugin-contract/accounts"
import type { JsonSchema } from "@we-the-rebel-alliance/plugin-contract/manifest"
import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import { boxdError } from "../errors.js"
import { manifest, VERSION } from "../manifest.js"
import { REGIONS, WORK_LABEL_KEYS } from "../ports.js"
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
          hours: WORK_HOURS,
        },
        required: ["workId", "machine", "model", "perHour", "hours"],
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

const LABELS: JsonSchema = {
  type: "object",
  properties: { product: { type: "string" }, role: { type: "string" }, feature: { type: "string" }, task: { type: "string" } },
  additionalProperties: false,
}

/** One work as view: "all" lists it, with everything a consumer needs to choose its next call. */
const WORK_COST: JsonSchema = {
  type: "object",
  properties: {
    machine: { anyOf: [{ type: "number" }, { type: "null" }] },
    model: { anyOf: [{ type: "number" }, { type: "null" }] },
  },
  required: ["machine", "model"],
  additionalProperties: false,
}

const WORK_PROPERTIES: Record<string, JsonSchema> = {
  workId: { type: "string" },
  machine: { type: "string" },
  region: { anyOf: [{ type: "string" }, { type: "null" }] },
  labels: LABELS,
  phase: { type: "string" },
  outcome: { anyOf: [{ type: "string" }, { type: "null" }] },
  saved: { type: "string" },
  lastActivityAt: { type: "string" },
  done: {
    type: "object",
    properties: { at: { type: "string" }, summary: { type: "string" }, prs: { type: "array", items: { type: "string" } } },
    required: ["at", "summary", "prs"],
    additionalProperties: false,
  },
  // With include: ["cost"]: the work's machine and model cost, and its machine-seconds.
  cost: WORK_COST,
  hours: WORK_HOURS,
  stale: { type: "boolean", enum: [true] },
}

const WORK_ITEM_SCHEMA: JsonSchema = {
  type: "object",
  properties: WORK_PROPERTIES,
  required: ["workId", "region", "phase", "outcome", "saved"],
  additionalProperties: false,
}

/** One work as view: "attention" lists it: the work plus why it needs a call and that call. */
const ATTENTION_ITEM_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    ...WORK_PROPERTIES,
    why: { type: "string" },
    error: { type: "string" },
    lastText: { type: "string" },
    next: { type: "string" },
  },
  required: ["workId", "region", "phase", "outcome", "saved", "why", "next"],
  additionalProperties: false,
}

/** One folded group: many works that share a reason and a code, with the one call that serves them all. */
const GROUP_ITEM_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    why: { type: "string" },
    error: { type: "string" },
    count: { type: "integer", minimum: 1 },
    workIds: { type: "array", items: { type: "string" } },
    next: { type: "string" },
  },
  required: ["why", "count", "workIds", "next"],
  additionalProperties: false,
}

/** The works a status call answers, the plugin's own shape, in three forms: `works` for view: "all", `attention` with its `groups` for "attention", and the counts alone. */
const WORKS_OUTPUT: JsonSchema = {
  anyOf: [
    {
      type: "object",
      properties: {
        state: { type: "string", enum: ["ok"] },
        asOf: { type: "string", minLength: 1 },
        counts: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
        works: { type: "array", items: WORK_ITEM_SCHEMA },
        more: { type: "integer", minimum: 0 },
        trust: { type: "string", enum: ["untrusted"] },
      },
      required: ["state", "asOf", "counts", "works", "more", "trust"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        state: { type: "string", enum: ["ok"] },
        asOf: { type: "string", minLength: 1 },
        counts: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
        attention: { type: "array", items: ATTENTION_ITEM_SCHEMA },
        groups: { type: "array", items: GROUP_ITEM_SCHEMA },
        more: { type: "integer", minimum: 0 },
        trust: { type: "string", enum: ["untrusted"] },
      },
      required: ["state", "asOf", "counts", "attention", "groups", "more", "trust"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        state: { type: "string", enum: ["ok"] },
        asOf: { type: "string", minLength: 1 },
        counts: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
        more: { type: "integer", minimum: 0 },
        trust: { type: "string", enum: ["untrusted"] },
      },
      required: ["state", "asOf", "counts", "more", "trust"],
      additionalProperties: false,
    },
  ],
}

/** One machine class's count; a class no machine is in is still stated, at 0. */
const MACHINE_CLASSES = ["work", "registry", "other-ledger", "kept", "golden", "orphan"] as const

const ORPHAN: JsonSchema = {
  type: "object",
  properties: {
    machine: { type: "string", minLength: 1 },
    region: { type: "string", enum: [...REGIONS] },
    status: { type: "string", minLength: 1 },
    why: { type: "string", enum: ["no-ledger", "no-record", "legacy-labels"] },
    actionable: { type: "boolean" },
    next: { type: "string", minLength: 1 },
  },
  required: ["machine", "region", "status", "why", "actionable", "next"],
  additionalProperties: false,
}

const MACHINE_SUMMARY: JsonSchema = {
  type: "object",
  properties: {
    counts: {
      type: "object",
      properties: Object.fromEntries(MACHINE_CLASSES.map((name) => [name, { type: "integer", minimum: 0 }])),
      required: [...MACHINE_CLASSES],
      additionalProperties: false,
    },
    orphans: { type: "array", items: ORPHAN },
    more: { type: "integer", minimum: 0 },
    limit: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] },
    inUse: { type: "integer", minimum: 0 },
    free: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] },
    byState: {
      type: "object",
      properties: Object.fromEntries(["running", "starting", "standby", "hibernated", "stopped", "other"].map((name) => [name, { type: "integer", minimum: 0 }])),
      required: ["running", "starting", "standby", "hibernated", "stopped", "other"],
      additionalProperties: false,
    },
    works: { type: "integer", minimum: 0 },
    perRegion: {
      type: "array",
      items: {
        type: "object",
        properties: {
          region: { type: "string", enum: [...REGIONS] },
          limit: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] },
          inUse: { type: "integer", minimum: 0 },
          free: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] },
          byState: {
            type: "object",
            properties: Object.fromEntries(["running", "starting", "standby", "hibernated", "stopped", "other"].map((name) => [name, { type: "integer", minimum: 0 }])),
            required: ["running", "starting", "standby", "hibernated", "stopped", "other"],
            additionalProperties: false,
          },
          works: { type: "integer", minimum: 0 },
        },
        required: ["region", "limit", "inUse", "free", "byState", "works"],
        additionalProperties: false,
      },
    },
  },
  required: ["counts", "orphans", "more", "limit", "inUse", "free", "byState", "works", "perRegion"],
  additionalProperties: false,
}

/**
 * The machines answer: the classes, the orphans and the limit figures. A call that also names view or limit carries the
 * works it asked for, and one that also includes "cost" carries the cost block, so every figure a caller asked for
 * arrives in one answer instead of needing a second call.
 */
const MACHINES_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    state: { type: "string", enum: ["ok"] },
    asOf: { type: "string", minLength: 1 },
    machines: MACHINE_SUMMARY,
    cost: COST,
    counts: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
    works: { type: "array", items: WORK_ITEM_SCHEMA },
    attention: { type: "array", items: ATTENTION_ITEM_SCHEMA },
    groups: { type: "array", items: GROUP_ITEM_SCHEMA },
    more: { type: "integer", minimum: 0 },
    trust: { type: "string", enum: ["untrusted"] },
  },
  required: ["state", "asOf", "machines", "trust"],
  additionalProperties: false,
}

const OUTPUT: JsonSchema = { anyOf: [STATUS_SCHEMA, LIST, LABEL_GROUPS, COST_OUTPUT, WORKS_OUTPUT, MACHINES_OUTPUT] }

/**
 * The works answer: the fleet read's own `works` or `attention` items and `more`, with the counts, for the views that
 * list them. The items are the plugin's values, already screened and cut where the fleet read builds them. The attention
 * view also carries `groups`: works that share a reason and a code fold into one line above three, and without it the
 * per-work list could be empty while many works need a decision.
 */
function worksAnswer(fleet: StatusResult): Record<string, unknown> {
  return {
    state: "ok",
    asOf: fleet.asOf,
    counts: fleet.counts,
    ...(fleet.works ? { works: fleet.works } : {}),
    ...(fleet.attention ? { attention: fleet.attention, groups: fleet.groups } : {}),
    more: fleet.more,
    trust: "untrusted" as const,
  }
}

const DESCRIPTION =
  "The plugin's own state: its host range, its problems, the agents that lack its access rules, and the one next step. It holds no account or credential; sign in with the boxd CLI, and use probe for the local machine identity. It never reads a guest, so it never wakes a machine. Pass view with attention (the default: the works that need a decision, worst first, each with its why and one next call; more than three that share a reason and a code fold into one groups line with its count, work ids and one next call), all (every open work with its labels, region, phase, outcome, saved state, done report, lastActivityAt and, for a slot work, its shared machine) or counts (the fleet's figures only), and limit (1 to 300) to bound attention or all; more counts the works beyond the limit. A call that names neither view nor limit answers the plugin status. Pass by with product, role, feature or task to group the open works by that label: the answer carries groups with awake, busy, asleep, open, cost per hour, today's running hours and today's estimated machine cost for each value, and where narrows the count to works carrying those labels. A work closed today still adds its cost. Pass include: [\"cost\"] for the cost block, and with day, a past local YYYY-MM-DD, reconcile that day's machine cost by product with boxd's metered usage and what it charged: the answer then carries cost.reconcile with its lines, charged, totals and complete. Pass include: [\"machines\"] for the organisation's machine classes and its limit figures: machines counts every machine by class (a work here, a registry machine, another ledger's work, kept, a golden builder or an orphan), inUse, free, byState and perRegion against boxd's limit, and works; machines.orphans lists the machines no work owns, each with its region, state, why, whether a rule may act on it and its one next call, actionable first and bounded by limit, with machines.more counting the rest. A call that names view or limit beside include: [\"machines\"] carries the works too, and one that names cost carries both blocks. Pass list: \"works\" for the works list (id, phase and whether the work is done) a consumer binds as the boxd.works.list snapshot. For the fleet's counts, cost and per-work next calls, a person runs /boxd and an agent uses boxd_job or boxd_events_list."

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
        const wantsMachines = includes.includes("machines")
        const wantsLabels = input.by !== undefined || input.where !== undefined
        // view and limit ask for the fleet's works, a shape of the plugin's own; a status call that names neither by,
        // where, include nor view answers the contract's plugin status at the end.
        const wantsWorks = input.view !== undefined || input.limit !== undefined
        const fleet = await deps.fleet(input).then(
          (value) => ({ value }) as const,
          (error: unknown) => ({ error }) as const,
        )
        if (wantsMachines) {
          if ("error" in fleet) throw fleet.error
          // A listing that failed leaves no machine to classify: answering all zeros would read as a fleet with no
          // orphan at all, which is exactly what an operator must not be told. Refuse with the listing's own reason.
          if (!fleet.value.cli.signedIn) {
            throw boxdError(
              fleet.value.cli.code ?? "BOXD_FAILED",
              `boxd's machine listing failed (${fleet.value.cli.error ?? "no reason given"}), so no machine could be classified and no orphan is known.`,
            )
          }
          // The works answer and the cost block come along when the call asked for them, so one call answers every
          // figure it named. Without them the answer is the machine classes, the orphans and the limit figures alone.
          // A day asks for the reconciliation, which the answer must carry: the cost-only branch below checks the same.
          if (wantsCost && input.day !== undefined && !fleet.value.cost.reconcile) throw new Error("the status read did not answer the reconciliation it was asked for")
          return {
            state: "ok",
            asOf: fleet.value.asOf,
            machines: fleet.value.machines,
            ...(wantsCost ? { cost: fleet.value.cost } : {}),
            ...(wantsWorks ? worksAnswer(fleet.value) : {}),
            trust: "untrusted" as const,
          }
        }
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
        if (wantsWorks) {
          if ("error" in fleet) throw fleet.error
          return worksAnswer(fleet.value)
        }
        const problems = [...deps.problems()]
        if ("error" in fleet) problems.push(`the boxd CLI could not answer its machine listing: ${fleet.error instanceof Error ? fleet.error.message.split("\n", 1)[0] : String(fleet.error)}`)
        else if (!fleet.value.cli.signedIn) problems.push("the boxd CLI is not signed in; run boxd auth login, then read status again.")
        return statusAnswer({ manifest, version: VERSION, hostVersion: deps.hostVersion, accounts: NO_ACCOUNTS, problems, unguardedAgents: await call.unguardedAgents() })
      })
    },
  }
}
