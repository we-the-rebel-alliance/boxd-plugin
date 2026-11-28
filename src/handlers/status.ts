/** `status`: the contract's status answer, and the `boxd.works.list` snapshot a consumer reads with `{ list: "works" }`. */
import { NO_ACCOUNTS, STATUS_SCHEMA, statusAnswer } from "@we-the-rebel-alliance/plugin-contract/accounts"
import type { JsonSchema } from "@we-the-rebel-alliance/plugin-contract/manifest"
import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import { manifest, VERSION } from "../manifest.js"
import { WORK_LABEL_KEYS } from "../ports.js"
import type { StatusResult } from "../results.js"
import { worksSnapshot } from "../status.js"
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
  },
  required: ["label", "awake", "busy", "asleep", "open", "perHour", "hours"],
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

const OUTPUT: JsonSchema = { anyOf: [STATUS_SCHEMA, LIST, LABEL_GROUPS] }

const DESCRIPTION =
  "The plugin's own state: its host range, its problems, the agents that lack its access rules, and the one next step. It holds no account or credential; sign in with the boxd CLI, and use probe for the local machine identity. It never reads a guest, so it never wakes a machine. Pass by with product, role, feature or task to group the open works by that label: the answer carries groups with awake, busy, asleep, open, cost per hour and today's running hours for each value, and where narrows the count to works carrying those labels. Pass list: \"works\" for the works list (id, phase and whether the work is done) a consumer binds as the boxd.works.list snapshot. For the fleet's counts, cost and per-work next calls, a person runs /boxd and an agent uses boxd_job or boxd_events_list."

/** The status handler. */
export function statusHandler(deps: StatusDeps): MethodHandler {
  return {
    description: DESCRIPTION,
    input: STATUS_INPUT,
    output: OUTPUT,
    async run(input, call) {
      if (input.list === "works") {
        const works = await deps.works().then(
          (value) => ({ value }) as const,
          () => ({ error: true }) as const,
        )
        return worksSnapshot("value" in works ? works.value : null)
      }
      const wantsLabels = input.by !== undefined || input.where !== undefined
      const fleet = await deps.fleet(input).then(
        (value) => ({ value }) as const,
        (error: unknown) => ({ error }) as const,
      )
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
    },
  }
}
