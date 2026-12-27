/**
 * `boxd_ensure` (design §3.4), owned by package C1: make a work exist, set up and ready, in one call, and converge an
 * existing work to the input. The machinery here (adopting or creating in one region, the VM agent rule, setup, the
 * session reads and the wait) is shared with `boxd_resume` and `boxd_reassign`.
 *
 * The state machine, per work:
 *
 * - **Known work:** its recorded region and machine id. The name is resolved to the id (`checkOwned`) under the
 *   machine lock before anything changes. Asleep: woken (after the budget check). Another size: resized only when the
 *   session is idle (`SESSION_BUSY`). Then `setup`, an upgrade in place when the
 *   guest's OpenCode differs and the session is idle, and the wait.
 * - **Relabel:** an item that carries only `workId` and `labels` on an open work changes the record's labels and its
 *   machine's `work.*` labels, under the work's and the machine's locks, and nothing else: no wake, budget check,
 *   resize, setup, secret, lease or wait. A record this ledger has closed is `NOT_OURS`; an id it has never seen is
 *   still a new work.
 * - **No machine id yet:** one all-region listing taken in this call. **A work's machine is only ever made in one
 *   region:** the region the listing shows `oc-<id>` in, else the region the record holds (a create that may have
 *   landed, `pendingCreate`), else a new pick that is claimed in the record under the work's lock before anything is
 *   built or created, so a second call, here or in another process, takes the same region. A new pick considers only
 *   the regions the option `regions` allows, and a create for a claim outside it is refused `REGION_NOT_ALLOWED`: the
 *   allowlist pins placement, while a machine that landed there is still adopted and a work that lives there still
 *   converges. In a known region, one `machine get oc-<id>` under the name's machine lock comes first, and a machine
 *   that landed there is adopted. A create boxd refuses because the name is taken is adopted the same way. Since boxd
 *   keeps names unique per region, no path makes a second `oc-<id>`. Adoption needs the plugin's labels
 *   (`owner=boxd` with `work=<id>`), or `adopt: true`; two regions holding the name are `NOT_OURS`.
 * - **A region the organisation has not enabled** (boxd-plugin#71): boxd's refusal is a fact about the organisation, so
 *   the region is ruled out for this process and the work is placed among the allowed regions that are left, in the
 *   same call. A claim in that region made no machine: the record marks its create refused, a later ensure places the
 *   work without a `machine get` there, and a drop closes it as gone without one.
 * - **The VM agent** (#14 §6): `cannot connect to VM agent` on a machine this plugin created, resized or renamed in the
 *   last 10 minutes and has not rebooted since is rebooted once, and the step retried. Otherwise `AGENT_UNREACHABLE`,
 *   unless the input says `repair: "reboot"`.
 * - **The bound:** before each active step (a create, a wake, a resize, `setup`, an upgrade) the item checks that the
 *   step's own bound ends before the call's bound `B`; otherwise it answers `creating` or `starting` with the call that
 *   carries on, and starts nothing.
 * - **The wait** (`wait: "ready"`): one `serve` read with the work folder (the server, and the detached clone's
 *   progress) every 3 s in the call's shared poll loop, holding no item slot, for at most 90 s and never past `B`. A
 *   read the read rule did not make (the machine not running yet, a listing that aged in the queue) is "not ready
 *   yet", never a failure; a work still coming up answers `starting`, which the next call probes fresh.
 * - **A shared machine:** with `machine: "<name>"` the work takes a slot on `oc-shared-<name>`. The first work that
 *   names it creates it at that work's region and size; later works join it under the machine lock, and
 *   `slotsPerMachine` caps its open works. Its works send their slot to `setup` and `serve`, and a work never moves
 *   between its own machine and a shared one.
 */
import { createHash } from "node:crypto"
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { guardPaid, notePaid } from "../cost/spend.js"
import { BoxdError, boxdError, inField, isBoxdError } from "../errors.js"
import type { RegionChoice } from "../options.js"
import { assertModel, assertRepo, assertSharedMachine, assertWorkLabels, machineWorkLabels, readWorkLabels, sharedAliasOf, sharedMachineName, workDirectory } from "../names.js"
import { resolveLaptopPath, rootsOf } from "../paths.js"
import {
  EGRESS_ENTRY,
  LIST_MAX_ITEMS,
  LIST_WAIT_CREATED_ABOVE,
  REF_PATTERN,
  REGIONS,
  REGISTRY_LABELS,
  SIZES,
  TIMEOUTS,
  LEDGER_LABEL,
  SHARED_LABEL,
  WORK_LABEL_PREFIX,
  WORK_LABELS,
  type BoxdPort,
  type ChangeTarget,
  type DescribeAnswer,
  type Expected,
  type FetchedMachine,
  type LedgerFile,
  type Listing,
  type MachineId,
  type MachineInfo,
  type MachineName,
  type MachineRow,
  type OpContext,
  type Owned,
  type ReadTarget,
  type Region,
  type RegionLimit,
  type SetupAnswer,
  type Size,
  type WorkEvent,
  type WorkLabels,
} from "../ports.js"
import type { Phase, WorkRecord } from "../ledger/types.js"
import { LEDGER_FORMAT, LEDGER_PATHS } from "../ledger/types.js"
import { digestFile, ensureDir, type Digest } from "../ledger/fsx.js"
import { acquireLock } from "../ledger/lock.js"
import { WORK_LOCK_WAIT_MS } from "../ledger/store.js"
import { REGISTRY_HOME } from "../registry/index.js"
import type { EnsureResult, ListResult, OrphanResult } from "../results.js"
import type { FleetServices } from "../services.js"
import type { CallContext } from "../call.js"
import { imageName, STILL_BUILDING, type Golden } from "./golden.js"
import { runList, runOne, type ItemContext } from "./list.js"
import { phaseOf } from "./model.js"
import { beforeRebuild, classReason, classifyMachines, orphanNext, type Classified } from "./orphans.js"
import { mintWorkSecrets } from "./secrets.js"
import { omit, openRecord, pause, setupInputOf, untilRunning } from "./sessions-common.js"
import { inUseOf, limitAtCreate, pickRegion, regionsText, type InFlight, type InUse } from "./regions.js"
import { warmImageName } from "./warm.js"

/** A machine the plugin created, resized or renamed this recently may be rebooted once on its own (#14 §6). */
export const AGENT_REBOOT_WINDOW_MS = 10 * 60_000
/** A lease is renewed at most this often per work (§C.2). */
export const LEASE_RENEW_MS = 6 * 60 * 60_000
/** The most steps the root-session walk takes (§3.5). */
const ROOT_WALK_STEPS = 16

const WORK_ID = /^[a-z][a-z0-9-]{0,24}$/
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/
const ENV_LIMIT = 64
const EMAIL = /^[^\s@<>]+@[^\s@<>]+$/
const ITEM_KEYS = new Set(["workId", "machine", "region", "size", "model", "git", "repo", "ref", "base", "egress", "memory", "directory", "title", "env", "labels", "wait", "repair", "adopt"])
const EGRESS_LIMIT = 32
const MEMORY_ORIGIN = /^https:\/\/[A-Za-z0-9][A-Za-z0-9.-]*(:[0-9]{1,5})?$/

/**
 * One create at a time: a create's reservation, budget check and record claim run before the next create checks. Without
 * it, two calls starting at once could each pass a cap that allows only one of them.
 */
export class CreateGate {
  #tail: Promise<void> = Promise.resolve()

  async hold<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.#tail
    let release!: () => void
    this.#tail = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await fn()
    } finally {
      release()
    }
  }
}

/** What every C1 run shares: the services, this process's creates in flight, the golden builds, the recent changes. */
export interface Machines {
  readonly services: FleetServices
  readonly inFlight: InFlight
  /** Serialises the budget check and record claim of creates that start at once. */
  readonly starting: CreateGate
  readonly golden: Golden
  /** When this process last created, resized or renamed each machine: the VM agent rule's window. */
  readonly changed: Map<MachineId, number>
  readonly now: () => number
  /** The call bound `B` for a call starting now. */
  readonly bound: () => number
  /** How long ensure and resume wait for the guest's OpenCode: `TIMEOUTS.ensureReady`. */
  readonly readyMs: number
  readonly intervalMs?: number
}

/** The list runner's settings for one call: its bound, the poll interval, the clock. */
export const listSettings = (machines: Machines) => ({ boundMs: machines.bound(), ...(machines.intervalMs !== undefined ? { intervalMs: machines.intervalMs } : {}), now: machines.now })

export type Wait = "ready" | "created" | "none"

/** One `ensure` item, checked. */
export interface EnsureItem {
  readonly workId: string
  /** The short name of a shared machine: the work takes a slot on `oc-shared-<machine>`. */
  readonly machine?: string
  readonly region?: RegionChoice
  readonly size?: Size
  readonly model?: string
  readonly git?: { readonly name: string; readonly email: string }
  readonly repo?: { readonly url: string; readonly ref?: string }
  /** The branch the work starts from and its pull request targets. */
  readonly base?: string
  /** The hosts the work may reach: its complete egress allowlist. */
  readonly egress?: readonly string[]
  /** The work's own Memory deployment, when the product named one. */
  readonly memory?: { readonly origin: string; readonly tokenVar: string; readonly space: string }
  /** The laptop folder, resolved inside the project or an allowed root; undefined keeps the recorded one. */
  readonly directory?: string
  readonly title?: string
  /** The variable names the work declares; an empty list declares none. */
  readonly env?: readonly string[]
  /** What the work is; an empty object clears them, and omitting the field keeps the recorded ones. */
  readonly labels?: WorkLabels
  readonly wait: Wait
  readonly repair: boolean
  readonly adopt: boolean
  /** True when the item carried only a workId and labels: an open work is relabelled, nothing else. */
  readonly relabel: boolean
}

const invalid = (field: string, message: string) => boxdError("NAME_INVALID", message, { field })
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/** Checks one item, as the single form or a list's `works[index]`. Nothing runs before every item passes. */
export async function parseItem(raw: unknown, services: FleetServices, defaultWait: Wait, prefix = ""): Promise<EnsureItem> {
  if (!isObject(raw)) throw invalid(prefix || "workId", `${prefix || "The input"} must be an object with a workId.`)
  const field = (name: string) => `${prefix}${name}`
  for (const key of Object.keys(raw)) if (!ITEM_KEYS.has(key)) throw invalid(field(key), `${field(key)} is not an input of boxd_ensure.`)
  const { workId } = raw
  if (typeof workId !== "string" || !WORK_ID.test(workId)) throw invalid(field("workId"), `${field("workId")} must be a short lowercase work id: a letter, then up to 24 lowercase letters, digits or hyphens.`)
  let machine: string | undefined
  if (raw.machine !== undefined) {
    const value = raw.machine
    if (typeof value !== "string") throw invalid(field("machine"), `${field("machine")} must be a shared machine name.`)
    machine = await inField(field("machine"), () => assertSharedMachine(value))
  }
  const choice = (name: string, values: readonly string[]) => {
    const value = raw[name]
    if (value !== undefined && (typeof value !== "string" || !values.includes(value))) throw invalid(field(name), `${field(name)} must be one of ${values.map((entry) => `"${entry}"`).join(", ")}.`)
    return value as string | undefined
  }
  const region = choice("region", ["auto", ...REGIONS]) as RegionChoice | undefined
  if (region !== undefined && region !== "auto" && !services.options.regions.includes(region)) {
    throw boxdError("REGION_NOT_ALLOWED", `The input region "${region}" is outside the plugin option "regions", which allows only ${regionsText(services.options.regions)}; nothing was created.`, {
      field: field("region"),
      region,
      allowed: services.options.regions,
    })
  }
  const size = choice("size", SIZES) as Size | undefined
  const wait = (choice("wait", ["ready", "created", "none"]) as Wait | undefined) ?? defaultWait
  const repair = choice("repair", ["reboot"]) === "reboot"
  if (raw.adopt !== undefined && typeof raw.adopt !== "boolean") throw invalid(field("adopt"), `${field("adopt")} must be true or false.`)
  const model = raw.model === undefined ? undefined : await inField(field("model"), () => (typeof raw.model === "string" ? assertModel(raw.model) : assertModel(String(raw.model))))
  let git: EnsureItem["git"]
  if (raw.git !== undefined) {
    const value = raw.git
    if (!isObject(value) || typeof value.name !== "string" || !value.name.trim() || typeof value.email !== "string" || !EMAIL.test(value.email) || /[\n\r\0]/.test(value.name + value.email)) {
      throw invalid(field("git"), `${field("git")} must be { name, email } with a non-empty name and an email address.`)
    }
    git = { name: value.name, email: value.email }
  }
  if (raw.ref !== undefined && raw.repo === undefined) throw invalid(field("ref"), `${field("ref")} is taken only with repo.`)
  let repo: EnsureItem["repo"]
  if (raw.repo !== undefined) {
    const url = await inField(field("repo"), () => (typeof raw.repo === "string" ? assertRepo(raw.repo) : assertRepo("")))
    if (raw.ref !== undefined && (typeof raw.ref !== "string" || !REF_PATTERN.test(raw.ref) || raw.ref.split("/").includes(".."))) throw invalid(field("ref"), `${field("ref")} must be a branch or tag name not starting with "-".`)
    repo = { url, ...(raw.ref !== undefined ? { ref: raw.ref as string } : {}) }
  }
  let base: string | undefined
  if (raw.base !== undefined) {
    if (typeof raw.base !== "string" || !REF_PATTERN.test(raw.base) || raw.base.split("/").includes("..")) throw invalid(field("base"), `${field("base")} must be a branch name not starting with "-".`)
    base = raw.base
  }
  let egress: readonly string[] | undefined
  if (raw.egress !== undefined) {
    if (!Array.isArray(raw.egress) || raw.egress.length > EGRESS_LIMIT || !raw.egress.every((host) => typeof host === "string" && EGRESS_ENTRY.test(host))) {
      throw invalid(field("egress"), `${field("egress")} must be a list of at most ${EGRESS_LIMIT} hostnames, wildcards or addresses.`)
    }
    egress = [...new Set(raw.egress as string[])].sort()
  }
  let memory: EnsureItem["memory"]
  if (raw.memory !== undefined) {
    if (!isObject(raw.memory)) throw invalid(field("memory"), `${field("memory")} must be an object with origin, tokenVar and space.`)
    const { origin, tokenVar, space } = raw.memory
    if (typeof origin !== "string" || !MEMORY_ORIGIN.test(origin)) throw invalid(`${field("memory")}.origin`, `${field("memory")}.origin must be an https origin with no path.`)
    if (typeof tokenVar !== "string" || !ENV_NAME.test(tokenVar)) throw invalid(`${field("memory")}.tokenVar`, `${field("memory")}.tokenVar must be a variable name.`)
    if (typeof space !== "string" || space === "" || space.length > 200) throw invalid(`${field("memory")}.space`, `${field("memory")}.space must be 1 to 200 characters.`)
    memory = { origin, tokenVar, space }
  }
  let directory: string | undefined
  if (raw.directory !== undefined) {
    if (typeof raw.directory !== "string" || raw.directory === "") throw invalid(field("directory"), `${field("directory")} must be a laptop folder.`)
    directory = await inField(field("directory"), () => resolveLaptopPath(raw.directory as string, rootsOf(services.projectDirectory, services.options.allowedRoots)))
  }
  if (raw.title !== undefined && (typeof raw.title !== "string" || raw.title.length > 200 || /[\n\r\0]/.test(raw.title))) throw invalid(field("title"), `${field("title")} must be one line of at most 200 characters.`)
  let env: readonly string[] | undefined
  if (raw.env !== undefined) {
    if (!Array.isArray(raw.env) || raw.env.length > ENV_LIMIT || !raw.env.every((name) => typeof name === "string" && ENV_NAME.test(name))) {
      throw invalid(field("env"), `${field("env")} must be a list of at most ${ENV_LIMIT} variable names, each uppercase letters, digits and underscores, such as "GH_TOKEN".`)
    }
    if (raw.env.includes("OPENCODE_PASSWORD")) throw invalid(field("env"), `${field("env")} cannot declare OPENCODE_PASSWORD: the guest sets it.`)
    env = [...new Set(raw.env as string[])].sort()
  }
  const labels = raw.labels === undefined ? undefined : assertWorkLabels(raw.labels, field("labels"))
  // Only workId and labels: an existing work is relabelled without a wake, setup or wait. Any other key keeps the full
  // path, and a work the ledger has never seen is still made with its labels.
  const relabel = labels !== undefined && Object.keys(raw).every((key) => key === "workId" || key === "labels")
  return {
    workId,
    ...(machine ? { machine } : {}),
    ...(region ? { region } : {}),
    ...(size ? { size } : {}),
    ...(model ? { model } : {}),
    ...(git ? { git } : {}),
    ...(repo ? { repo } : {}),
    ...(base ? { base } : {}),
    ...(egress ? { egress } : {}),
    ...(memory ? { memory } : {}),
    ...(directory ? { directory } : {}),
    ...(raw.title !== undefined ? { title: raw.title as string } : {}),
    ...(env ? { env } : {}),
    ...(labels ? { labels } : {}),
    wait,
    repair,
    adopt: raw.adopt === true,
    relabel,
  }
}

// ── Shared machinery ──────────────────────────────────────────────────────────────────────────────────────────────

export const opOf = (call: CallContext, source: `boxd_${string}`, signal: AbortSignal = call.signal): OpContext => ({ call: { callId: call.id, source }, signal })

/**
 * A step the call has no time for before its bound: the item answers `state` now, with the call that carries on, and
 * starts nothing. Thrown by `roomFor`, answered by the run that started the item.
 */
export class NotNow extends Error {
  readonly state: "creating" | "starting"
  readonly why: string

  constructor(state: "creating" | "starting", why: string) {
    super(why)
    this.state = state
    this.why = why
  }
}

/** Throws `NotNow` unless the step's own bound ends before the call's bound and the item holds its slot. */
export function roomFor(context: ItemContext, stepMs: number, state: "creating" | "starting", why: string): void {
  if (!context.room(stepMs)) throw new NotNow(state, why)
}

/**
 * A machine carries the plugin's labels for this work: the owner and `work=<id>` (L-b), and no other ledger's `ledger`
 * label: a machine another ledger registered is that operator's live work, not one to take over. The owner and work
 * rule is the boxd port's `ownsLabels`, for the work being adopted.
 */
export function carriesLabels(labels: Readonly<Record<string, string>>, workId: string, ledgerId: string): boolean {
  return labels.work === workId && labels.owner === WORK_LABELS.owner && (labels[LEDGER_LABEL] === undefined || labels[LEDGER_LABEL] === ledgerId)
}

/**
 * The labels a machine still needs to be this work's: owner, role, work and the ledger that registers it, and its
 * `work.*` labels when the record has them. Another ledger's label is replaced only by an explicit `adopt: true`;
 * otherwise it stays as the evidence it is. A `work.*` label the record no longer has is set empty.
 */
export function missingLabels(labels: Readonly<Record<string, string>>, workId: string, ledgerId: string, adopt = false, workLabels?: WorkLabels): Record<string, string> {
  const wanted: Record<string, string> = { ...WORK_LABELS, work: workId }
  if (adopt || labels[LEDGER_LABEL] === undefined) wanted[LEDGER_LABEL] = ledgerId
  Object.assign(wanted, workLabelChanges(labels, workLabels))
  return Object.fromEntries(Object.entries(wanted).filter(([key, value]) => labels[key] !== value))
}

/** The `work.*` labels a machine still needs for a record's work labels; a label the record no longer has is set empty. */
export function workLabelChanges(labels: Readonly<Record<string, string>>, workLabels: WorkLabels | undefined): Record<string, string> {
  if (workLabels === undefined) return {}
  const wanted = machineWorkLabels(workLabels)
  for (const key of Object.keys(labels)) {
    if (key.startsWith(WORK_LABEL_PREFIX) && !(key in wanted)) wanted[key] = ""
  }
  return Object.fromEntries(Object.entries(wanted).filter(([key, value]) => labels[key] !== value))
}

/** A shared machine carries the plugin's owner, its short shared name and the ledger, and no other ledger's label. */
function carriesSharedLabels(labels: Readonly<Record<string, string>>, shared: string, ledgerId: string): boolean {
  return labels.owner === WORK_LABELS.owner && labels[SHARED_LABEL] === shared && (labels[LEDGER_LABEL] === undefined || labels[LEDGER_LABEL] === ledgerId)
}

/** The labels a shared machine still needs: owner, role, shared and the ledger that registers its works. */
function missingSharedLabels(labels: Readonly<Record<string, string>>, shared: string, ledgerId: string, adopt = false): Record<string, string> {
  const wanted: Record<string, string> = { ...WORK_LABELS, [SHARED_LABEL]: shared }
  if (adopt || labels[LEDGER_LABEL] === undefined) wanted[LEDGER_LABEL] = ledgerId
  return Object.fromEntries(Object.entries(wanted).filter(([key, value]) => labels[key] !== value))
}

/** Refuses a slot when the shared machine already holds `slotsPerMachine` open works, other than this one. */
async function assertSlotRoom(machines: Machines, shared: string, workId: string, op: OpContext): Promise<void> {
  const name = sharedMachineName(shared)
  const open = (await machines.services.ledger.list({}, op)).filter((record) => record.state === "open" && record.slot === true && record.machine === name && record.workId !== workId)
  const cap = machines.services.options.slotsPerMachine
  if (open.length >= cap) {
    throw boxdError("SLOTS_FULL", `The shared machine ${name} already holds ${open.length} open works, and the plugin option "slotsPerMachine" is ${cap}; nothing was changed.`, {
      machine: name,
      works: open.length,
      cap,
    })
  }
}

const sleeping = (status: string) => status === "hibernated" || status === "standby" || status === "stopped"

/**
 * True for a guest read the read rule did not make, rather than one that failed: the machine is not running in the
 * listing (`MACHINE_ASLEEP`, `kind: "not-readable"`), the read waited in the runner's queue past the listing's 2 s
 * (`kind: "listing-stale"`, `rule: "listing-age"`), or the fresh listing the read needed failed (`kind:
 * "listing-failed"`). It is "not read yet", never a guest failure.
 */
export function notReadYet(error: unknown): boolean {
  if (!(error instanceof BoxdError)) return false
  const kind = error.details.kind
  return error.code === "MACHINE_ASLEEP" || kind === "not-readable" || kind === "listing-stale" || kind === "listing-failed" || error.details.rule === "listing-age"
}

/** One read, made again once when the read rule did not make it; undefined when it still could not be made. */
export async function readOnce<T>(read: () => Promise<T>): Promise<T | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await read()
    } catch (error) {
      if (!notReadYet(error)) throw error
    }
  }
  return undefined
}

export type Reboot = false | "agent-silent" | "repair"

/**
 * Runs a step that talks to the guest, inside the machine's lock. When boxd's VM agent does not answer, the machine is
 * rebooted once and the step retried, if the input asked for a repair, or if this plugin created, resized or renamed
 * the machine in the last 10 minutes and has not rebooted it since (nothing can be running yet). Otherwise
 * `AGENT_UNREACHABLE`. The reboot is recorded by `guestStep`, after the lock is given back (work locks come first).
 */
export async function withAgent<T>(machines: Machines, target: ChangeTarget, input: { readonly workId: string; readonly repair: boolean }, op: OpContext, step: () => Promise<T>): Promise<{ readonly value: T; readonly rebooted: Reboot }> {
  try {
    return { value: await step(), rebooted: false }
  } catch (error) {
    if (!(error instanceof BoxdError) || error.code !== "AGENT_UNREACHABLE") throw error
    const changedAt = machines.changed.get(target.machineId)
    const record = await machines.services.ledger.get(input.workId, op)
    const lastReboot = Math.max(0, ...(record?.reboots ?? []).map((reboot) => Date.parse(reboot.at)))
    const ours = changedAt !== undefined && machines.now() - changedAt <= AGENT_REBOOT_WINDOW_MS && lastReboot < changedAt
    if (!input.repair && !ours) {
      throw boxdError("AGENT_UNREACHABLE", `boxd's VM agent on ${target.name} in ${target.region} does not answer, and the plugin has not changed this machine in the last 10 minutes, so it does not reboot it by itself.`)
    }
    const reboot = { kind: "machine.reboot" as const, workId: input.workId, machine: target.name, region: target.region, ...(record?.size ? { size: record.size } : {}), ...(record?.labels ? { labels: record.labels } : {}), hoursMax: null }
    await guardPaid(machines.services, op, reboot)
    await machines.services.boxd.reboot(target, op)
    notePaid(op.call.callId, reboot)
    // A reboot this rule made is the one it allows: the next silence answers AGENT_UNREACHABLE.
    machines.changed.delete(target.machineId)
    return { value: await step(), rebooted: input.repair ? "repair" : "agent-silent" }
  }
}

/** A guest step under the machine's lock with the VM agent rule, then the reboot it made recorded in `reboots`. */
export async function guestStep<T>(machines: Machines, target: ChangeTarget, input: { readonly workId: string; readonly repair: boolean }, op: OpContext, step: () => Promise<T>): Promise<{ readonly value: T; readonly rebooted: boolean }> {
  const result = await machines.services.runner.withMachineLock({ id: target.machineId }, op, () => withAgent(machines, target, input, op, step))
  if (result.rebooted) {
    const at = new Date(machines.now()).toISOString()
    const why = result.rebooted
    await machines.services.ledger.update(
      [input.workId],
      async (current) => {
        const now = current.get(input.workId)
        return { write: now ? [{ ...now, reboots: [...(now.reboots ?? []), { at, why }] }] : [], value: undefined }
      },
      op,
    )
  }
  return { value: result.value, rebooted: result.rebooted !== false }
}

/** A read target from a listing at most 2 s old: what the read rule needs. */
export async function readTarget(machines: Machines, region: Region, name: MachineName, machineId: MachineId | null, op: OpContext): Promise<ReadTarget> {
  try {
    return { region, name, listing: await machines.services.boxd.list({ maxAgeMs: TIMEOUTS.readListingMaxAgeMs }, op), machineId }
  } catch (error) {
    // The listing a read needs failed, not the guest: the read was not made (`kind: "listing-failed"`), as the CLI
    // port says when its own refresh fails, so a wait keeps waiting and a session read is tried once more.
    // A signed-out or missing CLI (`BOXD_MISSING`) is no reason to wait: only a transient failure is marked.
    if (!(error instanceof BoxdError) || (error.code !== "BOXD_FAILED" && error.code !== "TIMEOUT")) throw error
    throw boxdError(error.code, `${error.what.replace(/\.$/, "")}; nothing was read.`, { ...error.details, kind: "listing-failed", retryable: true })
  }
}

/**
 * The work's session now, from one phase read, made again once when the read rule did not make it: `none` without a
 * recorded session, `unknown` when it still could not be read. A read that was not made is never taken for busy,
 * missing or failed.
 */
export async function sessionState(machines: Machines, record: WorkRecord, target: ChangeTarget, op: OpContext): Promise<"none" | "busy" | "idle" | "missing" | "unknown"> {
  const sessionId = record.session?.rootId
  if (!sessionId) return "none"
  try {
    const answer = await readOnce(async () => {
      const read = await readTarget(machines, target.region, target.name, target.machineId, op)
      return machines.services.guest.phase(read, { sessionId, ...(record.slot === true ? { slot: record.workId } : {}) }, op)
    })
    return answer === undefined ? "unknown" : answer.phase
  } catch (error) {
    if (error instanceof BoxdError && error.code === "SESSION_MISSING") return "missing"
    throw error
  }
}

/** One `setup` exec under the machine lock, behind the VM agent rule. */
export async function runSetup(machines: Machines, target: ChangeTarget, record: WorkRecord, input: { readonly workId: string; readonly repair: boolean }, op: OpContext) {
  const { guest, hostVersion } = machines.services
  return guestStep(machines, target, input, op, () => guest.setup(target, setupInputOf(record, hostVersion), op))
}

/**
 * The wait for the guest's OpenCode and the clone, in the call's poll loop, holding no item slot: one `serve` read with
 * the work folder per tick, on a listing at most 2 s old. A read the read rule did not make is "not ready yet". A
 * clone that failed is reported by one more `setup`, which answers `GUEST_WORKSPACE` with its reason. Answers `ready`,
 * or `starting` once `readyMs` or the call's bound pass.
 */
export async function waitReady(machines: Machines, context: ItemContext, target: ChangeTarget, record: WorkRecord, first: SetupAnswer, input: { readonly workId: string; readonly repair: boolean }, op: OpContext) {
  let rebooted = false
  let opencode = first.opencode
  if (first.server === "up" && first.workspace === "ready") return { state: "ready" as const, opencode, rebooted }
  const until = Math.min(machines.now() + machines.readyMs, context.deadline)
  const serveOnce = async (): Promise<boolean> => {
    try {
      const served = await machines.services.guest.serve(
        await readTarget(machines, target.region, target.name, target.machineId, op),
        { directory: record.guestDirectory, ...(record.slot === true ? { slot: record.workId } : {}) },
        op,
      )
      if (served.opencode) opencode = served.opencode
      if (served.clone === "failed") await runSetup(machines, target, record, input, op)
      return served.server === "up" && served.clone !== "running"
    } catch (error) {
      if (notReadYet(error)) return false
      throw error
    }
  }
  const ready = await context.poll(async () => {
    try {
      return (await serveOnce()) || undefined
    } catch (error) {
      if (!(error instanceof BoxdError) || error.code !== "AGENT_UNREACHABLE") throw error
      // The VM agent rule, under the machine's lock: a reboot once when the plugin just made or changed the machine.
      const retried = await guestStep(machines, target, input, op, serveOnce)
      rebooted ||= retried.rebooted
      return retried.value || undefined
    }
  }, until)
  return { state: ready ? ("ready" as const) : ("starting" as const), opencode, rebooted }
}

/** The root of a session's tree: the coordinator a work's notices go to (§3.5). Undefined when the walk fails. */
export async function rootSession(machines: Machines, sessionID: string): Promise<string | undefined> {
  let current = sessionID
  try {
    for (let step = 0; step < ROOT_WALK_STEPS; step++) {
      const info = (await machines.services.sessions.get({ sessionID: current as never })) as { readonly parentID?: string } | undefined
      if (!info) return undefined
      if (!info.parentID) return current
      current = info.parentID
    }
  } catch (error) {
    machines.services.report("notices", `The coordinator of session ${sessionID} could not be read (${error instanceof Error ? error.message : String(error)}); its works keep their earlier subscription.`)
  }
  return undefined
}

/** Appends a phase change; a failure is recorded for status and never fails the call. */
export async function recordPhase(machines: Machines, workId: string, from: Phase | null, to: Phase, op: OpContext, facts: Pick<WorkEvent, "warm" | "readySeconds"> = {}): Promise<void> {
  try {
    await machines.services.ledger.appendEvent({ at: new Date(machines.now()).toISOString(), workId, from, to, ...facts }, op)
  } catch (error) {
    machines.services.report("events", `The phase change of ${workId} to ${to} was not recorded (${error instanceof Error ? error.message : String(error)}).`)
  }
}

/** This process's creates a listing asked for at `since` cannot show: in flight, or landed after it was asked for. */
export function createsInFlight(machines: Machines, since: number): number {
  return REGIONS.reduce((sum, region) => sum + machines.inFlight.of(region, since), 0)
}

/** The machine and label caps before a create (§C.5); a wake is never checked here, because it makes no new machine. */
export async function checkCreateBudget(
  machines: Machines,
  op: OpContext,
  listing: Listing,
  inFlight: number,
  extra: { readonly labels?: WorkLabels; readonly createsMachine?: boolean } = {},
): Promise<void> {
  if (machines.services.options.budget) await machines.services.cost.assertCreateBudget(op.call, { listing, inFlight, ...extra })
}

/** A new record for a work, before its create or its adoption. */
export function newRecord(
  machines: Machines,
  input: {
    readonly workId: string
    readonly region: Region
    readonly size: Size
    readonly image: string
    readonly laptopDirectory: string
    readonly machine?: MachineName
    readonly slot?: boolean
    readonly warm?: boolean
  } & Partial<Pick<WorkRecord, "repo" | "git" | "env" | "labels" | "model" | "title">>,
): WorkRecord {
  const at = new Date(machines.now()).toISOString()
  return {
    format: LEDGER_FORMAT,
    workId: input.workId,
    state: "open",
    region: input.region,
    machine: input.machine ?? (`oc-${input.workId}` as MachineName),
    machineId: null,
    ...(input.slot ? { slot: true as const } : {}),
    size: input.size,
    image: { name: input.image, opencode: machines.services.hostVersion },
    laptopDirectory: input.laptopDirectory,
    guestDirectory: workDirectory(input.workId),
    ...(input.repo ? { repo: input.repo } : {}),
    ...(input.git ? { git: input.git } : {}),
    ...(input.env ? { env: input.env } : {}),
    ...(input.labels !== undefined ? { labels: input.labels } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.title ? { title: input.title } : {}),
    ...(input.warm ? { warm: true } : {}),
    tracked: true,
    createdAt: at,
    touchedAt: at,
  }
}

/** Writes one record from the current one under the work's lock. */
export async function patch(machines: Machines, workId: string, op: OpContext, change: (current: WorkRecord | undefined) => WorkRecord): Promise<WorkRecord> {
  return machines.services.ledger.update([workId], async (current) => {
    const next = change(current.get(workId))
    return { write: [next], value: next }
  }, op)
}

/** The lease of §C.2 at create, as the record keeps it. */
export function leaseAt(machines: Machines): WorkRecord["lease"] | undefined {
  const days = machines.services.options.leaseDays
  if (days <= 0) return undefined
  const now = machines.now()
  return { days, renewedAt: new Date(now).toISOString(), expiresAt: new Date(now + days * 86_400_000).toISOString() }
}

// ── One machine per work: adopt in a known region, or create there ────────────────────────────────────────────────

/** A work's machine, adopted or made: what boxd answered, and the target that answer proves. */
export interface Landed {
  readonly info: MachineInfo
  readonly owned: Owned
  readonly created: boolean
}

/** How long a create refused as taken waits before it reads the name again. */
const TAKEN_REREAD_MS = 1_000

/** boxd's refusal of a create whose name is taken in that region. */
const TAKEN = /\balready exists\b/i
const taken = (error: unknown) => error instanceof BoxdError && TAKEN.test(error.what)

/** `machine get oc-<id> --region R`: the machine, or undefined when boxd answers its exact not-found words there. */
async function fetchIfThere(machines: Machines, region: Region, name: MachineName, op: OpContext): Promise<FetchedMachine | undefined> {
  try {
    return await machines.services.boxd.get(region, name, op)
  } catch (error) {
    if (error instanceof BoxdError && error.details.kind === "missing") return undefined
    throw error
  }
}

/**
 * Takes a machine that is there as this work's: only with the plugin's labels or `adopt: true`, never shared or
 * isolated. A shared machine is taken when it carries its own labels and has room for one more work. Only for a work
 * with **no recorded machine id**: a `get`'s `owned` rests on labels, which are not proof of ownership, so a work with a
 * recorded id is only ever resolved by `checkOwned` against that id.
 */
async function land(
  machines: Machines,
  found: FetchedMachine,
  input: { readonly workId: string; readonly adopt: boolean; readonly shared?: string; readonly size?: Size },
  op: OpContext,
): Promise<Landed> {
  const ledgerId = await machines.services.ledger.id(op)
  if (input.shared !== undefined) {
    if (!carriesSharedLabels(found.labels, input.shared, ledgerId) && !input.adopt) {
      throw boxdError("NOT_OURS", `${found.name} in ${found.region} does not carry this plugin's labels for the shared machine ${input.shared} (owner=boxd and shared=${input.shared}), or carries another ledger's label, so it is not joined.`, {
        region: found.region,
      })
    }
    if (input.size !== undefined && found.size !== null && input.size !== found.size) {
      throw boxdError("NAME_INVALID", `The shared machine ${found.name} is ${found.size}, and this call asked for ${input.size}; a work never resizes a shared machine. Omit size, or pass ${found.size}.`, {
        field: "size",
      })
    }
  } else if (!carriesLabels(found.labels, input.workId, ledgerId) && !input.adopt) {
    throw boxdError("NOT_OURS", `${found.name} in ${found.region} does not carry this plugin's labels (owner=boxd and work=${input.workId}), or carries another ledger's label, so it is not adopted. Pass adopt: true to take it over.`, { region: found.region })
  }
  if (found.sharing === "shared") throw boxdError("MACHINE_SHARED", `${found.name} in ${found.region} is shared with the organisation.`)
  if (found.isolated) throw boxdError("MACHINE_ISOLATED", `${found.name} in ${found.region} is isolated.`)
  if (input.shared !== undefined) {
    // Many open works record a shared machine, so it is never "another work's": only its free slot matters.
    await assertSlotRoom(machines, input.shared, input.workId, op)
  } else {
    // A machine another open work records is that work's, whatever its name or labels say, even with adopt: true.
    const holder = (await machines.services.ledger.list({}, op)).find((other) => other.workId !== input.workId && other.machineId === found.id)
    if (holder) {
      throw boxdError("NOT_OURS", `${found.name} in ${found.region} is machine ${found.id}, which the open work ${holder.workId} records, so it is not adopted, even with adopt: true. Rename it back to ${holder.machine}, or boxd_reassign.`, { region: found.region })
    }
  }
  // The port withholds `owned` for a machine without the labels; with adopt: true it is resolved to the id this get read.
  const owned = found.owned ?? (await machines.services.boxd.checkOwned(found.region, found.name as MachineName, found.id, op))
  return { info: found, owned, created: false }
}

/** Adopts `oc-<id>` in `region`, or a shared machine by its name, if it is there: one `get` under the name's machine lock. */
export async function adoptAt(
  machines: Machines,
  input: { readonly workId: string; readonly region: Region; readonly adopt: boolean; readonly shared?: string; readonly size?: Size },
  op: OpContext,
): Promise<Landed | undefined> {
  const name = input.shared !== undefined ? sharedMachineName(input.shared) : (`oc-${input.workId}` as MachineName)
  return machines.services.runner.withMachineLock({ create: { region: input.region, name } }, op, async () => {
    const found = await fetchIfThere(machines, input.region, name, op)
    return found ? land(machines, found, input, op) : undefined
  })
}

/**
 * Creates `oc-<id>` in `region` from `image`, or a shared machine, with the §C.2 bounds, under the name's machine lock. A
 * create boxd refuses because the name is taken there adopts the machine that holds it; a limit refusal answers every
 * region's numbers.
 */
export async function createAt(
  machines: Machines,
  input: {
    readonly workId: string
    readonly region: Region
    readonly image: string
    readonly adopt: boolean
    readonly used: InUse
    /** A shared machine's short name: the create makes `oc-shared-<name>` and the work takes a slot on it. */
    readonly shared?: string
    /** The size the work asked for, checked against a shared machine that a concurrent create already made. */
    readonly size?: Size
    /** The work's labels, set as `work.*` labels on a machine of its own; a shared machine never carries them. */
    readonly labels?: WorkLabels
    readonly reserved?: (landed: boolean) => void
    /** The work has a recorded machine id (a rebuild): a machine that holds the name is not adopted, it is `NOT_OURS`. */
    readonly recordedId?: MachineId | null
  },
  context: ItemContext,
  op: OpContext,
): Promise<Landed> {
  const { boxd, runner, options } = machines.services
  const name = input.shared !== undefined ? sharedMachineName(input.shared) : (`oc-${input.workId}` as MachineName)
  return runner.withMachineLock({ create: { region: input.region, name } }, op, async () => {
    roomFor(context, TIMEOUTS.create, "creating", `there is not enough time left in this call for a create (${TIMEOUTS.create / 1000} s)`)
    if (input.shared !== undefined) await assertSlotRoom(machines, input.shared, input.workId, op)
    // The reservation the region pick made, so creates picked at once count each other; else one of its own.
    const end = input.reserved ?? machines.inFlight.reserve(input.region)
    let landed = false
    try {
      const lease = options.leaseDays > 0 ? options.leaseDays : undefined
      const ledgerId = await machines.services.ledger.id(op)
      const create = {
        kind: "machine.create" as const,
        workId: input.workId,
        machine: name,
        region: input.region,
        size: input.size ?? options.size,
        ...(input.labels !== undefined && input.shared === undefined ? { labels: input.labels } : {}),
        createsMachine: true,
        hoursMax: null,
      }
      await guardPaid(machines.services, op, create)
      const made = await boxd.create(
        {
          kind: "work",
          region: input.region,
          name,
          workId: input.workId,
          ...(input.shared !== undefined ? { shared: input.shared } : {}),
          ...(input.shared === undefined && input.labels !== undefined ? { labels: input.labels } : {}),
          ledger: ledgerId,
          image: input.image,
          autoSuspendSeconds: 0,
          autoHibernateSeconds: options.autoHibernateMinutes * 60,
          ...(lease ? { leaseDays: lease } : {}),
        },
        op,
      )
      landed = true
      notePaid(op.call.callId, create)
      machines.changed.set(made.id, machines.now())
      return { info: made, owned: made.owned, created: true }
    } catch (error) {
      // A create that timed out may have landed: it stays counted as one.
      if (error instanceof BoxdError && error.code === "CREATE_UNCERTAIN") landed = true
      if (taken(error)) {
        let found = await fetchIfThere(machines, input.region, name, op)
        // boxd's get can lag its own refusal: read once more after a pause, when the call has room for it.
        if (!found && context.room(TAKEN_REREAD_MS + TIMEOUTS.cliRead)) {
          await pause(TAKEN_REREAD_MS, op.signal)
          found = await fetchIfThere(machines, input.region, name, op)
        }
        if (found && input.recordedId) {
          throw boxdError("NOT_OURS", `${name} in ${input.region} is machine ${found.id}, not the recorded ${input.recordedId}, and it appeared while this work's machine was being rebuilt; nothing was created.`)
        }
        if (found) return land(machines, found, input, op)
        // Taken, but not shown yet: the same call again finds it (never BOXD_FAILED for a machine that is there).
        throw new NotNow("creating", `boxd refused ${name} in ${input.region} because the name is taken, but its machine get does not show that machine yet`)
      }
      if (error instanceof BoxdError && error.code === "MACHINE_LIMIT") {
        const limits = await boxd.machineLimit(op).then((answer) => answer.regions, () => [])
        throw limitAtCreate(error, input.region, limits, input.used, machines.inFlight, options.regions, boxd.notEnabled())
      }
      throw error
    } finally {
      end(landed)
    }
  })
}

/** boxd's refusal of a region the organisation has not enabled: no machine was made there, and none can be. */
const regionDisabled = (error: unknown): error is BoxdError => isBoxdError(error, "REGION_DISABLED")

/**
 * Marks the work's claimed region as one boxd refused because the organisation has not enabled it: the create made no
 * machine. A later ensure or drop reads the mark instead of asking boxd for a machine in that region (boxd-plugin#71).
 * Answers false for a work with no record, whose pick refused before anything was claimed: nothing was created there.
 */
async function recordRefusedRegion(machines: Machines, workId: string, op: OpContext): Promise<boolean> {
  const at = new Date(machines.now()).toISOString()
  return machines.services.ledger.update<boolean>(
    [workId],
    async (current) => {
      const now = current.get(workId)
      if (!now) return { write: [], value: false }
      return { write: [{ ...now, pendingCreate: { at: now.pendingCreate?.at ?? at, image: now.pendingCreate?.image ?? now.image.name, refused: { at, why: "region-not-enabled" } } }], value: true }
    },
    op,
  )
}

/**
 * The region a work's machine is made in, claimed in its record under the work's lock with `pendingCreate`. A record
 * that already holds a region (a create that may have landed, here or in another process) keeps it, whatever `want`
 * says; `held` is then true and the caller looks there first. A claim boxd refused as a region the organisation has not
 * enabled made no machine, so the new pick replaces it.
 */
export async function claimRegion(machines: Machines, workId: string, want: Region, fresh: (region: Region) => WorkRecord, image: string, op: OpContext): Promise<{ readonly region: Region; readonly held: boolean; readonly record: WorkRecord }> {
  type Claim = { readonly region: Region; readonly held: boolean; readonly record: WorkRecord }
  return machines.services.ledger.update<Claim>(
    [workId],
    async (current) => {
      const now = current.get(workId)
      if (now?.state === "open" && now.region !== null && now.pendingCreate?.refused === undefined && !machines.services.boxd.notEnabled().has(now.region)) {
        const record: WorkRecord = { ...now, pendingCreate: now.pendingCreate ?? { at: new Date(machines.now()).toISOString(), image } }
        return { write: [record], value: { region: now.region, held: true, record } }
      }
      const record: WorkRecord = { ...fresh(want), pendingCreate: { at: new Date(machines.now()).toISOString(), image } }
      return { write: [record], value: { region: want, held: false, record } }
    },
    op,
  )
}

// ── boxd_ensure ───────────────────────────────────────────────────────────────────────────────────────────────────

interface Converged {
  readonly target: ChangeTarget
  readonly record: WorkRecord
  readonly created: boolean
  readonly adopted: boolean
  readonly woke: boolean
  /** The machine's labels as the create or get showed them. */
  readonly machineLabels?: Readonly<Record<string, string>>
}

/** Resizes a machine to `size` when its session is idle; `SESSION_BUSY` when it runs (a resize reboots). */
async function resizeIfIdle(machines: Machines, record: WorkRecord, target: ChangeTarget, size: Size, context: ItemContext, op: OpContext): Promise<void> {
  const session = await sessionState(machines, record, target, op)
  if (session === "busy") throw boxdError("SESSION_BUSY", `${record.workId}'s session is running, and a resize to ${size} reboots the machine.`)
  if (session === "unknown") throw boxdError("MACHINE_STARTING", `${record.workId}'s session could not be read yet, so it is not resized to ${size} now.`)
  roomFor(context, TIMEOUTS.resize, "starting", `there is not enough time left in this call for a resize (${TIMEOUTS.resize / 1000} s)`)
  const resize = { kind: "machine.resize" as const, workId: record.workId, machine: target.name, region: target.region, size, ...(record.labels ? { labels: record.labels } : {}), hoursMax: null }
  await guardPaid(machines.services, op, resize)
  await machines.services.boxd.resize(target, size, op)
  notePaid(op.call.callId, resize)
  machines.changed.set(target.machineId, machines.now())
}

/** After an adoption: the labels, a wake and the size asked for, under the machine's lock. */
async function settleAdopted(machines: Machines, landed: Landed, record: WorkRecord, item: EnsureItem, context: ItemContext, op: OpContext): Promise<Converged> {
  const { boxd, runner, ledger } = machines.services
  const target = landed.owned.target
  const ledgerId = await ledger.id(op)
  const shared = record.slot === true ? sharedAliasOf(record.machine) : undefined
  const asleep = sleeping(landed.owned.status)
  const resizeTo = shared === undefined && item.size && landed.info.size && item.size !== landed.info.size ? item.size : undefined
  let labels: Readonly<Record<string, string>> = landed.info.labels
  await runner.withMachineLock({ id: target.machineId }, op, async () => {
    const missing = shared !== undefined ? missingSharedLabels(landed.info.labels, shared, ledgerId, item.adopt) : missingLabels(landed.info.labels, item.workId, ledgerId, item.adopt, record.labels)
    if (Object.keys(missing).length > 0) {
      await boxd.setLabels(target, missing, op)
      labels = { ...labels, ...missing }
    }
    if (asleep) {
      roomFor(context, TIMEOUTS.helperChange, "starting", "there is not enough time left in this call to wake the machine")
      const wake = { kind: "machine.wake" as const, workId: record.workId, machine: target.name, region: target.region, size: record.size, ...(record.labels ? { labels: record.labels } : {}), hoursMax: null }
      await guardPaid(machines.services, op, wake)
      await boxd.wake(target, op)
      notePaid(op.call.callId, wake)
    }
    if (resizeTo) await resizeIfIdle(machines, record, target, resizeTo, context, op)
  })
  const settled = resizeTo ? await patch(machines, item.workId, op, (now) => ({ ...(now ?? record), size: resizeTo! })) : record
  return { target, record: settled, created: false, adopted: true, woke: asleep, machineLabels: labels }
}

/**
 * Records a landed machine's id at once, before any other step can fail. A machine this call made records the image it
 * was made from (`created`); an adopted one keeps the image the record held.
 */
async function recordLanded(machines: Machines, item: EnsureItem, landed: Landed, base: WorkRecord, size: Size, op: OpContext, created?: { readonly image: string; readonly warm: boolean }): Promise<WorkRecord> {
  const lease = landed.created ? leaseAt(machines) : undefined
  return patch(machines, item.workId, op, (now) => {
    const current = now?.state === "open" ? now : base
    const { pendingCreate: _landed, warm: wasWarm, ...rest } = current
    const warm = landed.created && created ? created.warm : wasWarm === true
    return {
      ...rest,
      ...(item.labels !== undefined ? { labels: item.labels } : {}),
      state: "open",
      region: landed.info.region,
      machineId: landed.info.id,
      size: landed.info.size ?? size,
      ...(landed.created && created ? { image: { name: created.image, opencode: machines.services.hostVersion } } : {}),
      ...(warm ? { warm: true } : {}),
      ...(lease ? { lease } : {}),
    } as WorkRecord
  })
}

/** Creates or adopts the machine of a work that has no machine id yet; `building` while its image builds. */
async function createOrAdopt(machines: Machines, item: EnsureItem, context: ItemContext, op: OpContext, previous: WorkRecord | undefined): Promise<Converged | { readonly building: { readonly region: Region; readonly size: Size; readonly image: string } }> {
  const { boxd, options, hostVersion } = machines.services
  const shared = item.machine ?? (previous?.slot === true ? sharedAliasOf(previous.machine) : undefined)
  if (previous?.slot === true && shared === undefined) throw boxdError("NOT_OURS", `${previous.machine} is recorded as a shared machine, but its name is not oc-shared-<name>; nothing was changed.`)
  const name = shared !== undefined ? sharedMachineName(shared) : (`oc-${item.workId}` as MachineName)
  const size = item.size ?? (shared !== undefined && previous?.slot === true ? previous.size : options.size)
  const labels = item.labels ?? previous?.labels
  const laptopDirectory = item.directory ?? previous?.laptopDirectory ?? machines.services.projectDirectory
  const imageFor = (at: Size) => imageName(options.goldenPrefix, hostVersion, at)
  const versionImage = imageFor(size)
  const repo = item.repo ?? previous?.repo
  // A repository's warm image exists only for this laptop's OpenCode and the work's size; without a repository the
  // version's golden image is the only image a work can come from.
  const warmImage = repo && hostVersion !== null ? warmImageName(options.goldenPrefix, repo.url, hostVersion, size) : undefined
  const fresh = (region: Region, image: string = versionImage, warm = false, actual: Size = size) =>
    newRecord(machines, {
      workId: item.workId,
      region,
      size: actual,
      image,
      warm,
      laptopDirectory,
      ...(shared !== undefined ? { machine: name, slot: true } : {}),
      ...(repo ? { repo } : {}),
      ...((item.git ?? options.git) ? { git: item.git ?? options.git } : {}),
      ...(item.env ? { env: item.env } : {}),
      ...(item.labels !== undefined ? { labels: item.labels } : {}),
      ...(item.model ? { model: item.model } : {}),
      ...(item.title ? { title: item.title } : {}),
    })

  const asked = machines.now()
  const listing = await boxd.list({ maxAgeMs: 0 }, op)
  const found = listing.machines.filter((row) => row.name === name)
  if (found.length > 1) {
    throw boxdError("NOT_OURS", `${name} exists in ${found.map((row) => row.region).join(" and ")}; ${shared !== undefined ? "a shared machine" : "a work"} has one machine, so nothing was changed. Remove or rename one of them with boxd machine.`, {
      regions: found.map((row) => row.region),
    })
  }
  const shown = found[0]
  if (shown) {
    if (shared !== undefined && item.region !== undefined && item.region !== "auto" && item.region !== shown.region) {
      throw boxdError("NAME_INVALID", `The shared machine ${name} is in ${shown.region}, and this call asked for ${item.region}; a work never moves a shared machine between regions. Omit region, or pass ${shown.region}.`, {
        field: "region",
      })
    }
    if (shared !== undefined && item.size !== undefined && shown.size !== null && item.size !== shown.size) {
      throw boxdError("NAME_INVALID", `The shared machine ${name} is ${shown.size}, and this call asked for ${item.size}; a work never resizes a shared machine. Omit size, or pass ${shown.size}.`, {
        field: "size",
      })
    }
    const ledgerId = await machines.services.ledger.id(op)
    const labels = shared !== undefined ? carriesSharedLabels(shown.labels, shared, ledgerId) : carriesLabels(shown.labels, item.workId, ledgerId)
    if (!labels && !item.adopt) {
      throw boxdError(
        "NOT_OURS",
        shared !== undefined
          ? `${name} in ${shown.region} does not carry this plugin's labels (owner=boxd and shared=${shared}), or carries another ledger's label, so it is not joined. Pass adopt: true to take it over.`
          : `${name} in ${shown.region} does not carry this plugin's labels (owner=boxd and work=${item.workId}), or carries another ledger's label, so it is not adopted. Pass adopt: true to take it over.`,
        { region: shown.region },
      )
    }
  }
  const adopted = async (landed: Landed) => {
    // An adopted machine's image is unknown: the record keeps its own, or the version's, never a warm claim.
    const actual = shared !== undefined ? (landed.info.size ?? size) : size
    const base = shared !== undefined ? fresh(landed.info.region, imageFor(actual), false, actual) : fresh(landed.info.region, versionImage, false)
    const record = await recordLanded(machines, item, landed, previous?.state === "open" ? previous : base, size, op)
    return settleAdopted(machines, landed, record, item, context, op)
  }
  // A region already refused for this organisation, or one the record's own create was refused in, is a fact no call
  // has to ask boxd for again (boxd-plugin#71).
  const refused = previous?.pendingCreate?.refused !== undefined && previous.region !== null ? previous.region : undefined
  const notEnabled = (): ReadonlySet<Region> => {
    const regions = new Set(boxd.notEnabled())
    if (refused !== undefined) regions.add(refused)
    return regions
  }
  // Where the machine is, or was being made: there first, and adopted if it is there. A claim in a region boxd has
  // ruled out holds no machine, so there is nothing to look for there.
  let where: Region | undefined = shown?.region ?? previous?.region ?? undefined
  if (where !== undefined && shown === undefined && notEnabled().has(where)) where = undefined
  if (where) {
    try {
      const there = await adoptAt(machines, { workId: item.workId, region: where, adopt: item.adopt, ...(shared !== undefined ? { shared, ...(item.size !== undefined ? { size: item.size } : {}) } : {}) }, op)
      if (there) return adopted(there)
    } catch (error) {
      // The listing shows no machine anywhere, and boxd says the record's region is not enabled for the organisation:
      // its create made none, so the claim may move to another region.
      if (!regionDisabled(error) || shown !== undefined || previous === undefined) throw error
      await recordRefusedRegion(machines, item.workId, op)
      where = undefined
    }
  }

  // A new machine: the budget, the region (claimed in the record), the image, then the create there. A create boxd
  // refuses as a region the organisation has not enabled made no machine: the region is ruled out and the work is
  // placed again among the regions that are left, in this same call.
  const initialRegion = item.region !== undefined && item.region !== "auto" ? item.region : (previous?.region ?? undefined)
  await guardPaid(machines.services, op, {
    kind: "machine.create",
    workId: item.workId,
    machine: name,
    ...(initialRegion ? { region: initialRegion } : {}),
    size,
    ...(labels ? { labels } : {}),
    createsMachine: true,
    hoursMax: null,
  })
  const used = inUseOf(listing.machines, asked)
  const snapshots = await machines.golden.images(op)
  const allowed = options.regions
  // The region pick prefers a region that holds the warm image this work may use, and only falls back to the version
  // image when no allowed region holds one (or the pick keeps the warm region for the margin in `pickRegion`).
  const warmRegions = new Set(REGIONS.filter((region) => allowed.includes(region) && warmImage !== undefined && snapshots.some((row) => row.region === region && row.name === warmImage)))
  const canWarm = warmImage !== undefined && warmRegions.size > 0
  const imageRegions = canWarm ? warmRegions : new Set(REGIONS.filter((region) => allowed.includes(region) && snapshots.some((row) => row.region === region && row.name === versionImage)))
  const imageAt = (region: Region) => (canWarm && warmRegions.has(region) ? warmImage! : versionImage)
  let limits: readonly RegionLimit[] | undefined
  const limitsOf = async () => (limits ??= (await boxd.machineLimit(op)).regions)
  let place: Region | undefined = where
  for (let attempt = 0; ; attempt++) {
    let reserved: ((landed: boolean) => void) | undefined
    try {
      // The pick, its reservation, the budget and the record claim are one step: items starting at once count each other.
      const { claim, want } = await machines.starting.hold(async () => {
        const picked = place ?? pickRegion({ choice: item.region ?? options.region, limits: place ? [] : await limitsOf(), keepFree: options.keepFree, inFlight: machines.inFlight, used, withImage: imageRegions, allowed, notEnabled: notEnabled() })
        reserved = machines.inFlight.reserve(picked)
        // The reservation is this create's own; every other create the listing cannot show counts against the cap.
        await checkCreateBudget(machines, op, listing, createsInFlight(machines, used.since) - 1, {
          ...(labels ? { labels } : {}),
          createsMachine: true,
        })
        return { claim: await claimRegion(machines, item.workId, picked, (region) => fresh(region, imageAt(region), imageAt(region) === warmImage), imageAt(picked), op), want: picked }
      })
      const region = claim.region
      if (region !== want) {
        reserved?.(false)
        reserved = undefined
      }
      if (claim.held && region !== where) {
        // Another call claimed a region first: its machine may have landed there.
        const there = await adoptAt(machines, { workId: item.workId, region, adopt: item.adopt, ...(shared !== undefined ? { shared, ...(item.size !== undefined ? { size: item.size } : {}) } : {}) }, op)
        if (there) return await adopted(there)
      }
      if (!allowed.includes(region)) {
        // The pick and the image set are both filtered to the allowlist, so this is a region an earlier call claimed in
        // the record while it was allowed: finishing that claim is new placement, and it stays refused.
        throw boxdError("REGION_NOT_ALLOWED", `This work's record claims region "${region}", where no machine landed, and the plugin option "regions" allows only ${regionsText(allowed)}; the create would be new placement outside it, so nothing was built or created. Add "${region}" to "regions" and call again.`, {
          region,
          allowed,
        })
      }
      let image = imageAt(region)
      let warm = canWarm && image === warmImage
      if (!snapshots.some((row) => row.region === region && row.name === image)) {
        // A warm image is never built here: a work falls back to the version's image and a clone instead.
        if (warm) {
          image = versionImage
          warm = false
        }
        if (!snapshots.some((row) => row.region === region && row.name === image)) {
          if (options.buildGolden === "never") throw boxdError("GOLDEN_MISSING", `No golden image ${image} in ${region}, and buildGolden is "never".`, { region, size })
          const built = await context.waiting(() => machines.golden.build({ region, size, base: options.goldenBase, name: image }, { signal: context.signal, until: context.deadline, callId: op.call.callId }))
          if (built === STILL_BUILDING) return { building: { region, size, image } }
        }
      }
      const landed = await createAt(
        machines,
        {
          workId: item.workId,
          region,
          image,
          adopt: item.adopt,
          used,
          ...(shared !== undefined ? { shared, ...(item.size !== undefined ? { size: item.size } : {}) } : {}),
          ...(item.labels !== undefined ? { labels: item.labels } : {}),
          ...(reserved ? { reserved } : {}),
        },
        context,
        op,
      )
      if (!landed.created) return await adopted(landed)
      const record = await recordLanded(machines, item, landed, claim.record, size, op, { image, warm })
      await recordPhase(machines, item.workId, null, "creating", op)
      return { target: landed.owned.target, record, created: true, adopted: false, woke: false, machineLabels: landed.info.labels }
    } catch (error) {
      // boxd's refusal of the region made no machine: mark the claim refused and place again among the regions left.
      // A pick that refused before this work had a record created nothing, so the refusal itself is the answer.
      if (!regionDisabled(error)) throw error
      if (!(await recordRefusedRegion(machines, item.workId, op))) throw error
      if (attempt >= REGIONS.length - 1) throw error
      place = undefined
    } finally {
      // A pick that made no create (adopted, still building, refused) stops counting; a create already ended it.
      reserved?.(false)
    }
  }
}

/** Resolves a known work's machine by its recorded id, and wakes it when it sleeps. */
async function known(machines: Machines, record: WorkRecord & { readonly region: Region; readonly machineId: MachineId }, item: EnsureItem, context: ItemContext, op: OpContext): Promise<Converged> {
  const { boxd, runner } = machines.services
  const region = record.region
  const id = record.machineId
  const checked = await runner.withMachineLock({ id }, op, async () => {
    let owned: Owned
    try {
      owned = await boxd.checkOwned(region, record.machine, id, op)
    } catch (error) {
      if (error instanceof BoxdError && error.details.kind === "missing") {
        // One region's answer is not "gone" (§3.9): resume checks every region, and rebuilds only a machine gone everywhere.
        throw boxdError("BOXD_FAILED", `${record.machine} was not found in ${region}. boxd_resume({ workId: "${record.workId}" }) checks every region, and rebuilds it only when it is gone everywhere.`, { kind: "missing" })
      }
      if (error instanceof BoxdError && error.details.kind === "elsewhere") {
        throw boxdError("NOT_OURS", `${record.machine} is not in ${region}, where this work's machine was recorded; boxd says a machine by that name is in ${String(error.details.region)}.`)
      }
      throw error
    }
    const target = owned.target
    let woke = false
    if (sleeping(owned.status)) {
      roomFor(context, TIMEOUTS.helperChange, "starting", "there is not enough time left in this call to wake the machine")
      const wake = { kind: "machine.wake" as const, workId: record.workId, machine: target.name, region: record.region, size: record.size, ...(record.labels ? { labels: record.labels } : {}), hoursMax: null }
      await guardPaid(machines.services, op, wake)
      await boxd.wake(target, op)
      notePaid(op.call.callId, wake)
      woke = true
    }
    // Another size: only for an idle session, because a resize reboots.
    const resized = item.size !== undefined && item.size !== record.size
    if (resized) await resizeIfIdle(machines, record, target, item.size!, context, op)
    return { target, woke, resized, labels: owned.labels }
  })
  // The ledger after the machine's lock is given back: work locks are always taken first (§4.1).
  const current: WorkRecord = checked.resized ? await patch(machines, record.workId, op, (now) => ({ ...(now ?? record), size: item.size! })) : record
  return { target: checked.target, record: current, created: false, adopted: false, woke: checked.woke, machineLabels: checked.labels }
}

/** The phase of an open record whose own machine this call read, without a guest read. */
function phaseWith(record: WorkRecord, owned: Owned): Phase {
  const listing: Listing = {
    takenAt: owned.target.checkedAt,
    fresh: false,
    machines: [
      {
        name: owned.target.name,
        region: owned.target.region,
        id: owned.target.machineId,
        status: owned.status,
        size: record.size,
        labels: owned.labels,
        sharing: "private",
        isolated: null,
      },
    ],
  }
  return phaseOf(record, listing, undefined)
}

/**
 * An ensure that only relabels an open work: the record's labels, and on a machine of its own its `work.*` labels.
 * Nothing else runs: no wake, budget check, resize, setup, secret or lease, and no wait. The machine is read by id
 * under its lock, so a machine of another id is still `NOT_OURS`, and its state gives the answer's phase.
 */
async function relabel(machines: Machines, workId: string, labels: WorkLabels, op: OpContext): Promise<EnsureResult> {
  const { boxd, runner } = machines.services
  const current = await patch(machines, workId, op, (now) => {
    const record = openRecord(now, workId)
    return { ...record, labels, touchedAt: new Date(machines.now()).toISOString() }
  })
  let phase: Phase = current.machineId === null && current.pendingCreate !== undefined ? "creating" : phaseOf(current, undefined, undefined)
  if (current.slot !== true && current.region !== null && current.machineId !== null) {
    const region = current.region
    const id = current.machineId
    phase = await runner.withMachineLock({ id }, op, async () => {
      const owned = await boxd.checkOwned(region, current.machine, id, op)
      const changes = workLabelChanges(owned.labels, labels)
      if (Object.keys(changes).length > 0) await boxd.setLabels(owned.target, changes, op)
      return phaseWith(current, owned)
    })
  }
  return {
    state: phase,
    workId,
    machine: current.machine,
    region: current.region ?? REGIONS[0],
    machineId: current.machineId,
    size: current.size,
    image: current.image.name,
    guestVersion: current.image.opencode,
    warm: current.warm === true,
    created: false,
    relabelled: true,
    next: `boxd_job({ workId: "${workId}" }) reads it`,
  }
}

/** The input's settings, recorded: the default model, the git identity, the declared variables, the repository, the folder and the title. */
function withInput(machines: Machines, record: WorkRecord, item: EnsureItem, notify: string | undefined): WorkRecord {
  return {
    ...record,
    ...(item.model ? { model: item.model } : {}),
    ...(item.git ? { git: item.git } : record.git === undefined && machines.services.options.git ? { git: machines.services.options.git } : {}),
    ...(item.env ? { env: item.env } : {}),
    ...(item.labels !== undefined ? { labels: item.labels } : {}),
    ...(item.repo
      ? { repo: { ...item.repo, ...(item.base ? { ref: item.base } : {}) } }
      : item.base && record.repo
        ? { repo: { ...record.repo, ref: item.base } }
        : {}),
    ...(item.base ? { base: item.base } : {}),
    ...(item.egress ? { egress: item.egress } : {}),
    ...(item.memory ? { memory: item.memory } : {}),
    ...(item.directory ? { laptopDirectory: item.directory } : {}),
    ...(item.title ? { title: item.title } : {}),
    ...(notify ? { session: { ...record.session, notify } } : {}),
    touchedAt: new Date(machines.now()).toISOString(),
  }
}

/** The allowlist a work's record asks for: its own hosts and its Memory origin's host; undefined when it asks for none. */
function egressOf(record: WorkRecord): readonly string[] | undefined {
  if (record.egress === undefined && record.memory === undefined) return undefined
  const hosts = new Set(record.egress ?? [])
  if (record.memory !== undefined) hosts.add(new URL(record.memory.origin).hostname)
  return [...hosts].sort()
}

/** Renews the `leaseDays` timer when it is older than 6 hours (§C.2). */
async function renewLease(machines: Machines, record: WorkRecord, target: ChangeTarget, op: OpContext): Promise<WorkRecord> {
  const days = machines.services.options.leaseDays
  if (days <= 0) return record
  if (record.lease && machines.now() - Date.parse(record.lease.renewedAt) < LEASE_RENEW_MS) return record
  await machines.services.runner.withMachineLock({ id: target.machineId }, op, () => machines.services.boxd.renewLease(target, days, op))
  const lease = leaseAt(machines)!
  return patch(machines, record.workId, op, (now) => ({ ...(now ?? record), lease }))
}

/** The call that carries on for a work this call left `creating` or `starting`. */
const again = (workId: string, why: string) => `boxd_ensure({ workId: "${workId}" }): ${why}; it repeats nothing that was done.`

/**
 * The machine an early answer names, before the work has a target: the recorded machine, else the shared machine the item
 * names, else the work's own machine. A slot work never names `oc-<workId>`, which no create makes for it.
 */
function namedMachine(item: EnsureItem, record: WorkRecord | undefined): MachineName {
  if (record !== undefined) return record.machine
  return item.machine !== undefined ? sharedMachineName(item.machine) : (`oc-${item.workId}` as MachineName)
}

/** One work, start to finish: the result, or a coded refusal thrown. */
export async function ensureOne(machines: Machines, item: EnsureItem, context: ItemContext, call: CallContext, finishRename?: (record: WorkRecord, op: OpContext) => Promise<WorkRecord>): Promise<EnsureResult> {
  const op = opOf(call, "boxd_ensure", context.signal)
  const { ledger, hostVersion, guest } = machines.services
  let record = await ledger.get(item.workId, op)
  if (item.base !== undefined && item.repo === undefined && record?.repo === undefined) {
    throw invalid("base", "base needs repo on a work the ledger does not hold: there is no repository to move to that branch.")
  }
  // A reassign that stopped half-way (this id is its `to`, or its `from`) is finished first (§3.10).
  if (record?.state === "open" && finishRename) record = await finishRename(record, op)
  const open = record?.state === "open" ? record : undefined
  if (open && open.region === null) throw boxdError("MACHINE_GONE", `${open.machine} was found in no region.`)
  // An item with only a workId and labels is a relabel of an open work, never a create or a wake. A record this ledger
  // holds but has closed is the existing not-found answer; an id it has never seen still becomes a new labelled work.
  if (item.relabel && record !== undefined && open === undefined) openRecord(record, item.workId)
  if (open && item.relabel && item.labels !== undefined) return relabel(machines, item.workId, item.labels, op)
  const notify = call.via === "model" ? await rootSession(machines, call.sessionID) : undefined
  if (open) {
    if (item.machine !== undefined) {
      const wanted = sharedMachineName(item.machine)
      if (open.slot !== true || open.machine !== wanted) {
        throw boxdError(
          "NAME_INVALID",
          open.slot === true
            ? `Work "${item.workId}" is already on the shared machine ${open.machine}; a work never moves to another shared machine. Omit machine, or pass "${sharedAliasOf(open.machine) ?? ""}".`
            : `Work "${item.workId}" already has its own machine ${open.machine}; a work never moves between its own machine and a shared one. Omit machine, or use a new work id.`,
          { field: "machine" },
        )
      }
    }
    if (open.slot === true) {
      if (item.size !== undefined && item.size !== open.size) {
        throw boxdError("NAME_INVALID", `The shared machine ${open.machine} is ${open.size}, and this call asked for ${item.size}; a work never resizes a shared machine. Omit size, or pass ${open.size}.`, { field: "size" })
      }
      if (item.region !== undefined && item.region !== "auto" && item.region !== open.region) {
        throw boxdError("NAME_INVALID", `The shared machine ${open.machine} is in ${open.region}, and this call asked for ${item.region}; a work never moves a shared machine between regions. Omit region, or pass ${open.region}.`, {
          field: "region",
        })
      }
    }
  }

  let converged: Converged | undefined
  try {
    if (open && open.region !== null && open.machineId !== null) converged = await known(machines, open as WorkRecord & { region: Region; machineId: MachineId }, item, context, op)
    else {
      // No machine id yet: a new work, a create that may have landed (pendingCreate), or an imported work whose get failed.
      const made = await createOrAdopt(machines, item, context, op, open)
      if ("building" in made) {
        return {
          state: "creating",
          workId: item.workId,
          machine: namedMachine(item, open),
          region: made.building.region,
          machineId: null,
          size: made.building.size,
          image: made.building.image,
          guestVersion: null,
          warm: false,
          created: false,
          next: again(item.workId, `the golden image ${made.building.image} is still being built in ${made.building.region}, and the next call joins that build`),
        }
      }
      converged = made
    }

    let current = await patch(machines, item.workId, op, (now) => withInput(machines, now ?? converged!.record, item, notify))
    const landed = converged!
    // A work on its own machine carries its labels as `work.*`; a slot on a shared machine records them here only.
    if (current.slot !== true && current.labels !== undefined) {
      const changes = workLabelChanges(landed.machineLabels ?? {}, current.labels)
      if (Object.keys(changes).length > 0) {
        await machines.services.runner.withMachineLock({ id: landed.target.machineId }, op, () => machines.services.boxd.setLabels(landed.target, changes, op))
      }
    }
    const egress = egressOf(current)
    if (egress !== undefined && (item.egress !== undefined || item.memory !== undefined)) {
      await machines.services.runner.withMachineLock({ id: landed.target.machineId }, op, () => machines.services.boxd.setEgress(landed.target, egress, op))
    }
    current = await mintWorkSecrets(machines.services, landed.target, current, op)
    if (!landed.created) current = await renewLease(machines, current, landed.target, op)
    const target = landed.target
    let rebooted = false
    let upgraded = false
    let guestVersion: string | null = null
    let state: EnsureResult["state"] = "starting"

    if (item.wait !== "none") {
      roomFor(context, TIMEOUTS.setup, "starting", `there is not enough time left in this call for setup (${TIMEOUTS.setup / 1000} s)`)
      const setup = await runSetup(machines, target, current, item, op)
      rebooted ||= setup.rebooted
      guestVersion = setup.value.opencode || null
      // A guest on another OpenCode is upgraded in place while its session is idle; the session database stays. An
      // upgrade this call has no time for is the next call's, so the work answers starting.
      const behind = Boolean(hostVersion && guestVersion && guestVersion !== hostVersion)
      const noTime = behind && !context.room(TIMEOUTS.upgrade)
      if (behind && !noTime) {
        const session = await sessionState(machines, current, target, op)
        if (session === "none" || session === "idle") {
          const answer = await guestStep(machines, target, item, op, () => guest.upgrade(target, { version: hostVersion!, ...(current.slot === true ? { slot: current.workId } : {}) }, op))
          rebooted ||= answer.rebooted
          guestVersion = answer.value.opencode
          upgraded = true
        }
      }
      if (item.wait === "ready") {
        const waited = await waitReady(machines, context, target, current, upgraded ? { ...setup.value, server: "starting" } : setup.value, item, op)
        rebooted ||= waited.rebooted
        state = waited.state
        if (waited.opencode) guestVersion = waited.opencode
      } else {
        state = setup.value.server === "up" && setup.value.workspace === "ready" ? "ready" : "starting"
      }
      if (noTime) state = "starting"
    }

    // An ensure is a wake: once its slot's server is started, the work is no longer asleep.
    if (item.wait !== "none" && current.slot === true && current.slept !== undefined) {
      current = await patch(machines, item.workId, op, (now) => omit(now ?? current, "slept"))
    }

    // The warm image and the seconds from the work's first ensure (its record's creation) to its first ready. The time
    // is recorded once, so a later call answers the same measurement rather than a growing one. Only a work this
    // version made is timed: an older record's first ready is unknown, and its age is not a ready measurement.
    const warm = current.warm === true
    const tracked = current.tracked === true
    let readyAt = current.readyAt
    if (state === "ready" && tracked && readyAt === undefined) {
      const at = new Date(machines.now()).toISOString()
      const prior = current
      current = await patch(machines, item.workId, op, (now) => {
        const base = now ?? prior
        return { ...base, readyAt: base.readyAt ?? at }
      })
      readyAt = current.readyAt
    }
    const readySeconds = state === "ready" && tracked && readyAt !== undefined ? Math.max(0, Math.round((Date.parse(readyAt) - Date.parse(current.createdAt)) / 1000)) : undefined
    const facts = { warm, ...(readySeconds !== undefined ? { readySeconds } : {}) }

    if (converged.created) await recordPhase(machines, item.workId, "creating", state === "ready" ? "ready" : "starting", op, facts)
    else if (converged.woke) await recordPhase(machines, item.workId, "asleep", current.session?.rootId ? "idle" : "ready", op, state === "ready" ? facts : { warm })

    return {
      state,
      workId: item.workId,
      machine: target.name,
      region: target.region,
      machineId: target.machineId,
      size: current.size,
      image: current.image.name,
      guestVersion,
      warm,
      ...(readySeconds !== undefined ? { readySeconds } : {}),
      ...(current.model ? { model: current.model } : {}),
      created: converged.created,
      ...(converged.adopted ? { adopted: true } : {}),
      ...(upgraded ? { upgraded: true } : {}),
      ...(rebooted ? { rebooted: true } : {}),
      next: state === "ready" ? `boxd_submit({ workId: "${item.workId}", text: "<the task>" })` : again(item.workId, `it waits for the guest's OpenCode${item.repo ? " and the clone" : ""}`),
    }
  } catch (error) {
    if (!(error instanceof NotNow)) throw error
    // The call's bound came before a step could start: what is known so far, and the call that carries on.
    const now = await ledger.get(item.workId, op)
    const target = converged?.target
    return {
      state: error.state,
      workId: item.workId,
      machine: target?.name ?? namedMachine(item, now),
      // A step is only ever stopped for time once the region is claimed in the record.
      region: target?.region ?? now?.region ?? REGIONS[0],
      machineId: target?.machineId ?? now?.machineId ?? null,
      size: now?.size ?? item.size ?? machines.services.options.size,
      image: now?.image.name ?? imageName(machines.services.options.goldenPrefix, hostVersion, item.size ?? machines.services.options.size),
      guestVersion: null,
      warm: now?.warm === true,
      created: converged?.created ?? false,
      next: again(item.workId, error.why),
    }
  }
}

/** One list item as the `next` spells it: `{ workId: "a" }`, or its whole input when it has more than a work id. */
function itemText(raw: unknown): string {
  const value = raw as Record<string, unknown>
  return Object.keys(value).length === 1 ? `{ workId: "${String(value.workId)}" }` : JSON.stringify(value)
}

/**
 * What the listing alone says about an orphan, before any machine is read: the skip answer, or the work id the call may
 * adopt under. `adoptOrphan` and the dry run both ask this one function, so a dry run never promises an adoption the
 * call would skip.
 */
function listingCheck(item: Classified, records: readonly WorkRecord[]): { readonly skip: { readonly why: string; readonly next?: string } } | { readonly workId: string } {
  if (item.machineClass !== "orphan") {
    // A machine this ledger already records is a work: its next step converges that work. `Classified` carries no work id
    // for a non-orphan, so the record is the only place the id is known.
    const holder = item.machineClass === "work" ? records.find((record) => (record.machineId !== null && record.machineId === item.row.id) || (record.region === item.row.region && record.machine === item.row.name)) : undefined
    return {
      skip: { why: classReason(item), next: holder ? `boxd_ensure({ workId: ${JSON.stringify(holder.workId)} }) converges it` : "leave it: an owner names it" },
    }
  }
  if (!item.actionable) return { skip: { why: classReason(item), next: orphanNext(item) } }
  const workId = item.workId
  if (!workId) return { skip: { why: "its name is not oc-<id>, so no work id can be recorded", next: 'rename it to oc-<id> with boxd machine rename, then boxd_ensure({ select: "orphans" })' } }
  if (records.some((record) => record.workId === workId)) {
    return { skip: { why: `the work ${workId} is already in this ledger`, next: `boxd_ensure({ workId: ${JSON.stringify(workId)} }) converges it` } }
  }
  if (item.row.sharing === "shared") return { skip: { why: "it is shared with the organisation", next: "leave it: a shared machine loses its guest sign-in when shared" } }
  if (item.row.isolated) return { skip: { why: "it is isolated", next: "leave it: an isolated machine has no git integration or in-VM CLI" } }
  return { workId }
}

/** A skipped orphan: the machine, why it was left alone, and the one call that adopts it later. */
function skippedOrphan(item: Classified, why: string, next: string | undefined, error?: OrphanResult["error"]): OrphanResult {
  return {
    state: "skipped",
    machine: item.row.name,
    region: item.row.region,
    machineId: item.row.id,
    ...(item.workId ? { workId: item.workId } : {}),
    why,
    ...(error ? { error } : {}),
    ...(next ? { next } : {}),
  }
}

/** The checkout a work's id names, else the first one the guest described. */
function checkoutFor(described: DescribeAnswer, workId: string) {
  const canonical = workDirectory(workId)
  return described.works.find((checkout) => checkout.directory === canonical) ?? described.works[0]
}

/** The root session in that checkout, else the first root the guest described. */
function sessionFor(described: DescribeAnswer, directory: string | undefined) {
  return described.sessions.find((session) => directory !== undefined && session.directory === directory) ?? described.sessions[0]
}

/** What an adopted machine's record says it was: no setup ran, so the machine's own facts are the record's. */
function adoptedRecord(
  machines: Machines,
  item: Classified,
  id: NonNullable<Classified["row"]["id"]>,
  workId: string,
  described: DescribeAnswer,
  checkout: ReturnType<typeof checkoutFor>,
  session: ReturnType<typeof sessionFor>,
  machineLabels: Readonly<Record<string, string>>,
): WorkRecord {
  const at = new Date(machines.now()).toISOString()
  const size = item.row.size ?? machines.services.options.size
  const version = described.opencode ?? machines.services.hostVersion
  const labels = readWorkLabels(machineLabels)
  return {
    format: LEDGER_FORMAT,
    workId,
    state: "open",
    region: item.row.region,
    machine: item.row.name as MachineName,
    machineId: id,
    size,
    image: { name: imageName(machines.services.options.goldenPrefix, version ?? "unknown", size), opencode: version },
    laptopDirectory: machines.services.projectDirectory,
    guestDirectory: checkout?.directory ?? workDirectory(workId),
    ...(checkout?.remote ? { repo: { url: checkout.remote } } : {}),
    ...(session ? { session: { rootId: session.id } } : {}),
    ...(labels ? { labels } : {}),
    createdAt: at,
    touchedAt: at,
    adopted: {
      at,
      from: "orphan",
      ...(session?.busy ? { busy: true as const } : {}),
      ...(session?.needsInput ? { needsInput: session.needsInput } : {}),
    },
  }
}

/** One `legacy` step on an orphan the old build started, under its machine's lock; a failure skips the orphan. */
async function legacyStep(machines: Machines, item: Classified, id: NonNullable<Classified["row"]["id"]>, step: "adopt" | "fence", op: OpContext): Promise<OrphanResult | undefined> {
  const { boxd, guest, runner } = machines.services
  try {
    await runner.withMachineLock({ id }, op, async () => {
      const owned = await boxd.checkOwned(item.row.region, item.row.name as MachineName, id, op)
      await guest.legacy(owned.target, { step }, op)
    })
    return undefined
  } catch (error) {
    const code = error instanceof BoxdError ? error.code : "GUEST_FAILED"
    const why = error instanceof BoxdError ? error.what : String(error)
    const doing = step === "adopt" ? "its old server was not taken over" : "the old build was not fenced off"
    return skippedOrphan(item, `${doing}: ${why}`, 'boxd_ensure({ select: "orphans" }) tries again', code)
  }
}

/**
 * One orphan: read its guest's describe, set this ledger's labels and write a record. It changes nothing on the
 * machine's tree, OpenCode or sessions: no setup, clone, upgrade or resize runs. A busy or waiting orphan is adopted
 * and left running; a describe that fails is skipped with its error, so nothing is recorded from a guess.
 */
async function adoptOrphan(machines: Machines, item: Classified, context: ItemContext, op: OpContext, records: readonly WorkRecord[], ledgerId: string): Promise<OrphanResult> {
  const { boxd, guest, ledger, runner } = machines.services
  const row = item.row
  const listed = listingCheck(item, records)
  if ("skip" in listed) return skippedOrphan(item, listed.skip.why, listed.skip.next)
  const workId = listed.workId
  // The listing carries sharing but not isolation (U14): read the machine itself before taking it over.
  const found = await boxd.get(row.region, row.name, op)
  const id = found.id
  if (found.sharing === "shared") return skippedOrphan(item, "it is shared with the organisation", "leave it: a shared machine loses its guest sign-in when shared")
  if (found.isolated) return skippedOrphan(item, "it is isolated", "leave it: an isolated machine has no git integration or in-VM CLI")
  const holder = records.find((record) => record.machineId === id)
  if (holder) return skippedOrphan(item, `machine ${id} is what the open work ${holder.workId} records`, `boxd_ensure({ workId: ${JSON.stringify(holder.workId)} }) converges it`)

  if (sleeping(row.status)) {
    if (!context.room(TIMEOUTS.helperChange)) return skippedOrphan(item, "there is not enough time left in this call to wake the machine", 'boxd_ensure({ select: "orphans" }) tries again', "MACHINE_STARTING")
    const wake = { kind: "machine.wake" as const, workId, machine: row.name, region: row.region, ...(row.size ? { size: row.size } : {}), labels: readWorkLabels(row.labels), hoursMax: null }
    await guardPaid(machines.services, op, wake)
    await runner.withMachineLock({ id }, op, async () => {
      const owned = await boxd.checkOwned(row.region, row.name as MachineName, id, op)
      await boxd.wake(owned.target, op)
    })
    notePaid(op.call.callId, wake)
  } else if (row.status !== "running") {
    return skippedOrphan(item, `the machine is ${row.status}`, `boxd machine wake ${row.name} --region ${row.region}, then boxd_ensure({ select: "orphans" })`)
  }

  // A machine the build before the rebuild started: its server's password moves to this helper first, so describe and
  // every later call speak to the same server and the same session continues.
  const legacy = beforeRebuild(row.labels)
  if (legacy) {
    const skipped = await legacyStep(machines, item, id, "adopt", op)
    if (skipped) return skipped
  }

  let described: DescribeAnswer | undefined
  try {
    const read = await readTarget(machines, row.region, row.name as MachineName, id, op)
    described = await readOnce(() => guest.describe(read, op))
  } catch (error) {
    const code = error instanceof BoxdError ? error.code : "GUEST_FAILED"
    const why = error instanceof BoxdError ? error.what : String(error)
    return skippedOrphan(item, `the guest's describe failed: ${why}`, 'boxd_ensure({ select: "orphans" }) tries again', code)
  }
  if (!described) return skippedOrphan(item, "the guest's describe was not made: the machine did not become readable", 'boxd_ensure({ select: "orphans" }) tries again', "MACHINE_STARTING")

  // The old build is fenced off before this ledger claims the machine, so the work never has two drivers.
  if (legacy) {
    const skipped = await legacyStep(machines, item, id, "fence", op)
    if (skipped) return skipped
  }

  // Labels first: a record that failed after them is found again as this ledger's orphan, and adopted next call.
  try {
    await runner.withMachineLock({ id }, op, async () => {
      const owned = await boxd.checkOwned(row.region, row.name as MachineName, id, op)
      const labels = missingLabels(row.labels, workId, ledgerId, true)
      if (Object.keys(labels).length > 0) await boxd.setLabels(owned.target, labels, op)
    })
  } catch (error) {
    const code = error instanceof BoxdError ? error.code : "BOXD_FAILED"
    const why = error instanceof BoxdError ? error.what : String(error)
    return skippedOrphan(item, `its labels were not set: ${why}`, 'boxd_ensure({ select: "orphans" }) tries again', code)
  }

  const checkout = checkoutFor(described, workId)
  const session = sessionFor(described, checkout?.directory)
  const record = adoptedRecord(machines, item, id, workId, described, checkout, session, found.labels)
  try {
    await ledger.update([workId], async (current) => {
      if (current.get(workId)?.state === "open") throw boxdError("NOT_OURS", `The work ${workId} was adopted by another call while this one read its machine; nothing was recorded.`)
      return { write: [record], value: undefined }
    }, op)
  } catch (error) {
    const code = error instanceof BoxdError ? error.code : "LEDGER_FAILED"
    const why = error instanceof BoxdError ? error.what : String(error)
    return skippedOrphan(item, `its record was not written: ${why}`, 'boxd_ensure({ select: "orphans" }) tries again', code)
  }
  const why = session?.needsInput ? "waiting on a person; adopted and left running" : session?.busy ? "busy; adopted and left running" : session ? "idle; adopted and left running" : "adopted with no root session"
  return {
    state: "adopted",
    machine: row.name,
    region: row.region,
    machineId: id,
    workId,
    why,
    next: session && !session.busy && !session.needsInput ? `boxd_submit({ workId: ${JSON.stringify(workId)}, text: "<the task>" })` : `boxd_job({ workId: ${JSON.stringify(workId)} }) reads it`,
  }
}

/**
 * The work ids and `limit` the call names, checked: both are taken only with `select: "orphans"` (the caller refuses
 * them elsewhere), and a work id is named once. `undefined` when the call names neither, which keeps the
 * whole-organisation behaviour.
 */
function orphanScope(input: Record<string, unknown>): { readonly workIds?: readonly string[]; readonly limit?: number } {
  const named = input.workIds
  const limit = input.limit
  if (named === undefined && limit === undefined) return {}
  if (named !== undefined && (!Array.isArray(named) || named.length < 1 || named.length > LIST_MAX_ITEMS || named.some((id) => typeof id !== "string" || !WORK_ID.test(id)))) {
    throw invalid("workIds", `workIds must be a list of 1 to ${LIST_MAX_ITEMS} work ids, each a short lowercase id such as "review-api".`)
  }
  if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > LIST_MAX_ITEMS)) {
    throw invalid("limit", `limit must be a whole number from 1 to ${LIST_MAX_ITEMS}.`)
  }
  const workIds = named as string[] | undefined
  if (workIds) {
    const seen = new Set<string>()
    for (const workId of workIds) {
      if (seen.has(workId)) throw invalid("workIds", `workIds names "${workId}" twice; name each work once.`)
      seen.add(workId)
    }
  }
  return { ...(workIds ? { workIds } : {}), ...(limit !== undefined ? { limit: limit as number } : {}) }
}

/**
 * The `select` a call names, checked synchronously: which arguments each select takes, and the work ids and `limit`
 * `select: "orphans"` accepts. `runEnsure` and the preview both call it, so a plan the commit would refuse is refused
 * before anyone confirms it. It reads no port and touches no machine or ledger.
 */
export function checkEnsureSelect(input: Record<string, unknown>): "orphans" | "registry" | undefined {
  const select = input.select
  if (select === undefined) {
    if (input.workIds !== undefined || input.limit !== undefined) {
      throw invalid(input.workIds !== undefined ? "workIds" : "limit", `${input.workIds !== undefined ? "workIds" : "limit"} is taken only with select: "orphans".`)
    }
    return undefined
  }
  if (select !== "orphans" && select !== "registry") throw invalid("select", 'select must be "orphans" or "registry".')
  if (select === "registry") {
    if (input.workIds !== undefined || input.limit !== undefined) throw invalid(input.workIds !== undefined ? "workIds" : "limit", `${input.workIds !== undefined ? "workIds" : "limit"} is taken only with select: "orphans".`)
    if (input.ledger !== undefined && (typeof input.ledger !== "string" || !LEDGER_ID.test(input.ledger))) {
      throw invalid("ledger", 'ledger must be a ledger id: ten lowercase hex digits, such as "0123456789".')
    }
    return select
  }
  if (input.ledger !== undefined) throw invalid("ledger", 'ledger is taken only with select: "registry".')
  orphanScope(input)
  return select
}

/** One thing a call acts on: the machine the listing has for a work id, or a work id the call named that it has none for. */
interface OrphanTarget {
  /** The run list's handle for the item: the named work id, or the machine's own. */
  readonly workId: string
  readonly item?: Classified
  /** The machines whose names are `oc-<workId>`, when more than one is an orphan: refused, never guessed. */
  readonly rivals?: readonly Classified[]
  /** Set when the call named this work id: its answer carries that id even when the machine's name says nothing. */
  readonly named?: true
}

/** The work id a listing row names: its `oc-<id>` name, else the work id of the record that holds the machine. */
function workIdOfRow(item: Classified, records: readonly WorkRecord[]): string | undefined {
  if (item.workId !== undefined) return item.workId
  const record = records.find((entry) => (entry.machineId !== null && entry.machineId === item.row.id) || (entry.region === item.row.region && entry.machine === item.row.name))
  return record?.workId
}

/** Actionable first, then machine name and region: `machineSummary`'s order, so a call takes the same batch a person sees. */
const summaryOrder = (left: Classified, right: Classified) =>
  Number(right.actionable) - Number(left.actionable) || left.row.name.localeCompare(right.row.name) || left.row.region.localeCompare(right.row.region)

/**
 * What a call acts on, in the order it acts on it: the named work ids as given, else every orphan in listing order, or in
 * a bounded batch the eligible ones in machine name then region order. `limit` cuts a named list too.
 */
function scopedOrphans(classified: readonly Classified[], records: readonly WorkRecord[], scope: { readonly workIds?: readonly string[]; readonly limit?: number }): readonly OrphanTarget[] {
  const named = scope.workIds
  if (named) {
    const byWorkId = new Map<string, Classified[]>()
    const add = (workId: string, item: Classified) => byWorkId.set(workId, [...(byWorkId.get(workId) ?? []), item])
    for (const item of classified) {
      const workId = workIdOfRow(item, records)
      if (workId !== undefined) add(workId, item)
      // A machine named oc-<id> that names no work, such as a shared one, still answers the id a person asked for: its
      // skip says what it is, rather than that no machine holds the id.
      const named = item.row.name.startsWith("oc-") ? item.row.name.slice(3) : undefined
      if (named !== undefined && WORK_ID.test(named) && named !== workId) add(named, item)
    }
    const targets = named.map((workId) => {
      const machines = [...(byWorkId.get(workId) ?? [])].sort(summaryOrder)
      const orphans = machines.filter((candidate) => candidate.machineClass === "orphan")
      const item = orphans[0] ?? machines[0]
      return { workId, named: true as const, ...(item ? { item } : {}), ...(orphans.length > 1 ? { rivals: orphans } : {}) }
    })
    return scope.limit === undefined ? targets : targets.slice(0, scope.limit)
  }
  // A bounded batch takes only the orphans it can adopt, in `machineSummary`'s order, so a shared or already-recorded
  // orphan never takes a place from one the call could adopt. Without a limit every orphan is listed, in listing order.
  const orphans = classified.filter((item) => item.machineClass === "orphan")
  const batch = scope.limit === undefined ? orphans : orphans.filter((item) => !("skip" in listingCheck(item, records))).sort(summaryOrder).slice(0, scope.limit)
  return batch.map((item) => ({ workId: item.workId ?? item.row.name, item }))
}

/** A named work id with no machine: no orphan is adopted, and the answer names the id rather than any other machine. */
function absentOrphan(target: OrphanTarget): OrphanResult {
  return {
    state: "skipped",
    machine: `oc-${target.workId}`,
    region: REGIONS[0],
    machineId: null,
    workId: target.workId,
    why: `no machine in the organisation is named oc-${target.workId}`,
    next: 'boxd_status({ view: "all" }) lists the works this ledger already holds; boxd_ensure({ select: "orphans" }) without workIds lists every orphan',
  }
}

/** A named work id that more than one orphan machine names: adopting either would guess, so neither is touched. */
function rivalOrphan(target: OrphanTarget, first: Classified): OrphanResult {
  const rivals = target.rivals ?? []
  return {
    state: "skipped",
    machine: first.row.name,
    region: first.row.region,
    machineId: first.row.id,
    workId: target.workId,
    why: `${rivals.length} orphan machines name the work ${target.workId}: ${rivals.map((item) => `${item.row.name} in ${item.row.region}`).join("; ")}`,
    next: "rename all but one with boxd machine rename, then call again",
  }
}

/** What a dry run says of an orphan: its listing-level skip, or the adoption the real call would attempt. */
function dryRunOrphan(target: OrphanTarget, records: readonly WorkRecord[]): OrphanResult {
  const first = target.rivals?.[0]
  if (first) return rivalOrphan(target, first)
  if (!target.item) return absentOrphan(target)
  const listed = listingCheck(target.item, records)
  if ("skip" in listed) return namedOrphan(skippedOrphan(target.item, listed.skip.why, listed.skip.next), target)
  return namedOrphan(skippedOrphan(target.item, "an actionable orphan; the call checks its machine and record before adopting", undefined), target)
}

/**
 * A result of a named work id: the answer carries the id the call asked for, even when the machine's own name says
 * nothing (a record's machine, a renamed one). A machine that names no work at all, such as a shared one, keeps none:
 * a work id there would claim it is one work.
 */
function namedOrphan(result: OrphanResult, target: OrphanTarget): OrphanResult {
  if (target.named !== true || target.item?.shared === true || result.workId === target.workId) return result
  return { ...result, workId: target.workId }
}

/**
 * `boxd_ensure({ select: "orphans" })`: every actionable orphan adopted, or the named work ids or the first `limit` of
 * them, with every other machine skipped with why.
 */
async function adoptOrphans(machines: Machines, input: Record<string, unknown>, call: CallContext): Promise<ListResult<OrphanResult>> {
  const op = opOf(call, "boxd_ensure")
  const { boxd, ledger, options } = machines.services
  const scope = orphanScope(input)
  const [listing, records, ledgerId] = await Promise.all([boxd.list({ maxAgeMs: 0 }, op), ledger.list({}, op), ledger.id(op)])
  const classified = classifyMachines(listing.machines, records, ledgerId, options.keep)
  const targets = scopedOrphans(classified, records, scope)
  const dryRun = input.dryRun === true
  if (dryRun) {
    const results = targets.map((target) => dryRunOrphan(target, records))
    const counts: Record<string, number> = {}
    for (const result of results) counts[result.state] = (counts[result.state] ?? 0) + 1
    return { state: "done", counts, results, select: "orphans", dryRun: true }
  }
  return runList(
    targets,
    {
      signal: call.signal,
      ...listSettings(machines),
      workId: (target) => target.workId,
      // A scoped call retries exactly the items it left, by work id: an unscoped selector could take a different batch of
      // orphans from the one this call was asked for. A call that names neither keeps the whole-selector retry.
      again: (ids) => (scope.workIds !== undefined || scope.limit !== undefined ? `boxd_ensure({ select: "orphans", workIds: [${ids.map((id) => JSON.stringify(id)).join(", ")}] })` : 'boxd_ensure({ select: "orphans" })'),
    },
    (target, context) => {
      const first = target.rivals?.[0]
      if (first) return Promise.resolve(rivalOrphan(target, first))
      if (!target.item) return Promise.resolve(absentOrphan(target))
      return adoptOrphan(machines, target.item, context, op, records, ledgerId).then((result) => namedOrphan(result, target))
    },
  ).then((result) => ({ ...result, select: "orphans" as const }))
}

// ── The registry restore (boxd_ensure select registry, boxd-plugin#131) ────────────────────────────────────────────

const LEDGER_ID = /^[0-9a-f]{10}$/
const REGISTRY_MANIFEST = "registry.json"
const REGISTRY_RECORD = /^v1\/works\/([a-z][a-z0-9-]{0,24})\/work\.json$/
const REGISTRY_KEY = /^v1\/works\/([a-z][a-z0-9-]{0,24})\/(work\.json|patch\.diff|exports\/ses_[A-Za-z0-9_-]{1,80}\.json|untracked)$/

/** One file or `untracked/` set in the registry manifest: the digest the copy must match. */
interface RegistryStamp extends Digest {
  readonly folder?: true
}

/** The manifest `createRegistry` writes at the root of a ledger's registry copy. */
interface RegistryManifest {
  readonly format: 1
  readonly ledgerId: string
  readonly at: string
  readonly works: readonly string[]
  readonly files: Readonly<Record<string, RegistryStamp>>
}

interface RegistryCandidate {
  readonly machine: MachineRow
  readonly ledgerId: string
}

async function readRegistryJson(path: string, what: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"))
  } catch (error) {
    throw boxdError("REGISTRY_INVALID", `The registry copy's ${what} is not valid JSON (${error instanceof Error ? error.message.split("\n")[0] : String(error)}); nothing was written.`)
  }
}

/** The manifest, checked before any file is written: format, ledger id, and every key a ledger file or `untracked/` set. */
function parseRegistryManifest(raw: unknown): RegistryManifest {
  const invalid = (message: string) => boxdError("REGISTRY_INVALID", message)
  if (!isObject(raw) || raw.format !== 1 || typeof raw.ledgerId !== "string" || !LEDGER_ID.test(raw.ledgerId) || !isObject(raw.files)) {
    throw invalid("The registry copy's registry.json is not a format 1 manifest with a ledger id and files; nothing was written.")
  }
  const files: Record<string, RegistryStamp> = {}
  for (const [key, value] of Object.entries(raw.files)) {
    if (
      !isObject(value) ||
      typeof value.bytes !== "number" ||
      !Number.isSafeInteger(value.bytes) ||
      value.bytes < 0 ||
      typeof value.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(value.sha256)
    ) {
      throw invalid(`The registry copy's manifest entry ${key} has no valid size and digest; nothing was written.`)
    }
    if (key === "ledger-id") {
      if (value.folder === true) throw invalid("The registry copy's ledger-id is marked as a folder; nothing was written.")
    } else {
      const match = REGISTRY_KEY.exec(key)
      if (!match) throw invalid(`The registry copy holds ${key}, which is not a ledger file; nothing was written.`)
      const folder = match[2] === "untracked"
      if ((value.folder === true) !== folder) throw invalid(`The registry copy's ${key} is ${folder ? "not" : "wrongly"} marked as a folder; nothing was written.`)
    }
    files[key] = { bytes: value.bytes, sha256: value.sha256, ...(value.folder === true ? { folder: true } : {}) }
  }
  if (!files["ledger-id"]) throw invalid("The registry copy has no ledger-id; nothing was written.")
  const works = Array.isArray(raw.works) ? raw.works.filter((id): id is string => typeof id === "string" && WORK_ID.test(id)) : []
  return { format: 1, ledgerId: raw.ledgerId, at: typeof raw.at === "string" ? raw.at : "", works, files }
}

/** Every machine that carries a registry role and a ledger id, in listing order. */
function registryCandidates(machines: readonly MachineRow[]): RegistryCandidate[] {
  return machines.flatMap((machine) => {
    const ledgerId = machine.labels.ledger
    if (machine.labels.role !== REGISTRY_LABELS.role || typeof ledgerId !== "string" || !LEDGER_ID.test(ledgerId)) return []
    return [{ machine, ledgerId }]
  })
}

const registryList = (items: readonly RegistryCandidate[]) => items.map((item) => `${item.machine.name} (${item.machine.region}, ledger ${item.ledgerId})`).join("; ")

/** The one registry to restore from, or a refusal that lists every registry so a person can name one. */
function chooseRegistry(candidates: readonly RegistryCandidate[], wanted: string | undefined): RegistryCandidate {
  const matching = wanted === undefined ? candidates : candidates.filter((item) => item.ledgerId === wanted)
  if (matching.length === 1) return matching[0] as RegistryCandidate
  const registries = matching.length > 0 ? matching : candidates
  if (matching.length > 1) {
    throw boxdError("REGISTRY_AMBIGUOUS", `More than one registry machine holds a copy${wanted ? ` of ledger ${wanted}` : ""}: ${registryList(matching)}. Nothing was changed.`, {
      field: "ledger",
      registries: registries.map((item) => ({ machine: item.machine.name, region: item.machine.region, ledger: item.ledgerId })),
    })
  }
  if (candidates.length === 0) {
    throw boxdError("REGISTRY_MISSING", "No machine in the organisation carries the registry label, so there is no ledger copy to restore.", { registries: [] })
  }
  throw boxdError("REGISTRY_MISSING", `No registry machine holds ledger ${wanted}. The organisation's registries are: ${registryList(candidates)}. Nothing was changed.`, {
    field: "ledger",
    registries: registries.map((item) => ({ machine: item.machine.name, region: item.machine.region, ledger: item.ledgerId })),
  })
}

/** The chosen machine, read fresh: its labels must still say this ledger's registry, and it must be private and not isolated. */
async function registryMachine(machines: Machines, candidate: RegistryCandidate, op: OpContext): Promise<FetchedMachine> {
  const info = await machines.services.boxd.get(candidate.machine.region, candidate.machine.name, op)
  if (info.labels.role !== REGISTRY_LABELS.role || info.labels.ledger !== candidate.ledgerId || info.labels.owner !== REGISTRY_LABELS.owner) {
    throw boxdError("REGISTRY_INVALID", `${info.name} in ${info.region} is not the registry for ledger ${candidate.ledgerId}: its labels are not owner=boxd, role=registry and ledger=${candidate.ledgerId}; nothing was written.`)
  }
  if (info.sharing === "shared" || info.isolated) {
    throw boxdError("REGISTRY_INVALID", `${info.name} in ${info.region} is ${info.sharing === "shared" ? "shared with the organisation" : "isolated"}, so its ledger copy is not private to this operator; nothing was written.`)
  }
  return info
}

/** The digest of an `untracked/` set, exactly as `createRegistry` stamps it: each file's digest and relative path, sorted. */
async function registryFolderDigest(root: string): Promise<Digest> {
  const hash = createHash("sha256")
  let bytes = 0
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const name of (await readdir(dir)).sort()) {
      const path = join(dir, name)
      const rel = prefix ? `${prefix}/${name}` : name
      const info = await lstat(path)
      if (info.isDirectory()) await walk(path, rel)
      else if (info.isFile()) {
        const digest = await digestFile(path)
        bytes += digest.bytes
        hash.update(`${rel}\0${digest.sha256}\n`)
      } else throw boxdError("REGISTRY_INVALID", `The registry copy's untracked set holds ${rel}, which is not a plain file; nothing was written.`)
    }
  }
  await walk(root, "")
  return { bytes, sha256: hash.digest("hex") }
}

/** Copies one verified `untracked/` set into a staged folder, with each file's digest for the ledger's own check. */
async function copyRegistryFolder(source: string, dest: string): Promise<Record<string, Expected>> {
  const expected: Record<string, Expected> = {}
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const name of (await readdir(dir)).sort()) {
      const path = join(dir, name)
      const rel = prefix ? `${prefix}/${name}` : name
      const info = await lstat(path)
      if (info.isDirectory()) await walk(path, rel)
      else if (info.isFile()) {
        const digest = await digestFile(path)
        expected[rel] = { bytes: digest.bytes, sha256: digest.sha256 }
        await mkdir(dirname(join(dest, rel)), { recursive: true })
        await copyFile(path, join(dest, rel))
      } else throw boxdError("REGISTRY_INVALID", `The registry copy's untracked set holds ${rel}, which is not a plain file; nothing was written.`)
    }
  }
  await walk(source, "")
  return expected
}

/**
 * Copies the copy down to a temp folder and checks every file's digest against the manifest before the ledger is
 * touched. A dry run reads only the manifest, the ledger id and the records, which is enough to list what it would
 * restore and adopt.
 */
async function downloadRegistry(
  boxd: BoxdPort,
  target: ChangeTarget,
  ledgerId: string,
  dir: string,
  op: OpContext,
  recordsOnly: boolean,
): Promise<{ readonly manifest: RegistryManifest; readonly records: WorkRecord[] }> {
  const root = `${REGISTRY_HOME}/${ledgerId}`
  const manifestPath = join(dir, REGISTRY_MANIFEST)
  try {
    await boxd.copyFrom(target, `${root}/${REGISTRY_MANIFEST}`, manifestPath, op)
  } catch (error) {
    if (error instanceof BoxdError && error.code === "BOXD_FAILED") {
      throw boxdError("REGISTRY_INVALID", `The registry machine ${target.name} has no complete ledger copy (${error.what}); nothing was written.`)
    }
    throw error
  }
  const manifest = parseRegistryManifest(await readRegistryJson(manifestPath, REGISTRY_MANIFEST))
  if (manifest.ledgerId !== ledgerId) {
    throw boxdError("REGISTRY_INVALID", `The registry copy names ledger ${manifest.ledgerId}, not ${ledgerId}; nothing was written.`)
  }
  const wanted = (key: string) => !recordsOnly || key === "ledger-id" || REGISTRY_RECORD.test(key)
  for (const [key, stamp] of Object.entries(manifest.files)) {
    if (!wanted(key)) continue
    const local = join(dir, "files", key)
    await mkdir(dirname(local), { recursive: true })
    // boxd nests a copied folder under the path it is given, so a set is downloaded to its parent to land at its key.
    if (stamp.folder) await boxd.copyTreeFrom(target, `${root}/${key}`, dirname(local), op)
    else await boxd.copyFrom(target, `${root}/${key}`, local, op)
    const actual = stamp.folder ? await registryFolderDigest(local) : await digestFile(local)
    if (actual.bytes !== stamp.bytes || actual.sha256 !== stamp.sha256) {
      throw boxdError("REGISTRY_INVALID", `The registry copy's ${key} does not match its digest (expected ${stamp.sha256}, read ${actual.sha256}); nothing was written.`)
    }
  }
  const idText = (await readFile(join(dir, "files", "ledger-id"), "utf8")).trim()
  if (idText !== manifest.ledgerId) {
    throw boxdError("REGISTRY_INVALID", `The registry copy's ledger-id holds ${idText}, not ${manifest.ledgerId}; nothing was written.`)
  }
  const records: WorkRecord[] = []
  for (const key of Object.keys(manifest.files)) {
    const match = REGISTRY_RECORD.exec(key)
    if (!match) continue
    const raw = await readRegistryJson(join(dir, "files", key), key)
    if (!isObject(raw) || raw.format !== LEDGER_FORMAT || raw.workId !== match[1]) {
      throw boxdError("REGISTRY_INVALID", `The registry copy's ${key} is not a format ${LEDGER_FORMAT} record for ${match[1]}; nothing was written.`)
    }
    records.push(raw as unknown as WorkRecord)
  }
  // An export, patch or untracked set with no record would create a work folder the ledger cannot list.
  const ids = new Set(records.map((record) => record.workId))
  for (const key of Object.keys(manifest.files)) {
    const match = REGISTRY_KEY.exec(key)
    if (match && match[2] !== "work.json" && !ids.has(match[1] as string)) {
      throw boxdError("REGISTRY_INVALID", `The registry copy holds ${key} for work ${match[1]}, which has no record; nothing was written.`)
    }
  }
  return { manifest, records }
}

/** Writes verified records, exports, patches and untracked sets through the ledger's own copy-on-write writes. */
async function writeRegistryCopy(ledger: FleetServices["ledger"], manifest: RegistryManifest, records: readonly WorkRecord[], dir: string, op: OpContext): Promise<void> {
  await ledger.adoptId(manifest.ledgerId, op)
  for (const record of records) await ledger.importRecord(record, op)
  for (const [key, stamp] of Object.entries(manifest.files)) {
    const match = REGISTRY_KEY.exec(key)
    if (!match || match[2] === "work.json") continue
    const workId = match[1] as string
    const relative = match[2] as string
    const source = join(dir, "files", key)
    if (relative === "untracked") {
      const staged = await ledger.stageFolder(workId, "untracked", op)
      try {
        const expected = await copyRegistryFolder(source, staged.path)
        await ledger.commitFolder(staged, expected, op)
      } catch (error) {
        await ledger.discard(staged)
        throw error
      }
    } else {
      const staged = await ledger.stageFile(workId, relative as LedgerFile, op)
      try {
        await copyFile(source, staged.path)
        await ledger.commitFile(staged, { bytes: stamp.bytes, sha256: stamp.sha256 }, op)
      } catch (error) {
        await ledger.discard(staged)
        throw error
      }
    }
  }
}

/** One restored work, or the dry run's promise of it. */
function restoredResult(record: WorkRecord, dryRun: boolean): OrphanResult {
  const region = record.region ?? REGIONS[0]
  return {
    state: dryRun ? "skipped" : "restored",
    workId: record.workId,
    machine: record.machine,
    region,
    machineId: record.machineId,
    why: dryRun ? "a record in the registry copy; the call restores it" : record.state === "closed" ? "restored from the registry copy; it is closed" : "restored from the registry copy",
    next: dryRun ? 'boxd_ensure({ select: "registry" }) restores it' : `boxd_job({ workId: ${JSON.stringify(record.workId)} }) reads it`,
  }
}

/** `boxd_ensure({ select: "registry" })`: restore an empty ledger from its registry machine, then adopt its later works. */
async function restoreRegistry(machines: Machines, input: Record<string, unknown>, call: CallContext): Promise<ListResult<OrphanResult>> {
  const op = opOf(call, "boxd_ensure")
  const { boxd, ledger, options } = machines.services
  // The ledger id is checked by `checkEnsureSelect`, which the caller ran before this.
  const existing = await ledger.list({ closed: true }, op)
  if (existing.length > 0) {
    throw boxdError("REGISTRY_NOT_EMPTY", `This ledger already has ${existing.length === 1 ? "1 record" : `${existing.length} records`}, so a restore would replace them; nothing was changed.`)
  }
  const listing = await boxd.list({ maxAgeMs: 0 }, op)
  const chosen = chooseRegistry(registryCandidates(listing.machines), typeof input.ledger === "string" ? input.ledger : undefined)
  const info = await registryMachine(machines, chosen, op)
  const dir = await mkdtemp(join(tmpdir(), "boxd-registry-"))
  try {
    const dryRun = input.dryRun === true
    const { manifest, records } = await machines.services.runner.withMachineLock({ id: info.id }, op, async () => {
      const owned = await boxd.checkOwned(info.region, info.name as MachineName, info.id, op)
      if (dryRun) {
        // A preview never wakes or waits on a machine: only a registry already running in this call can be read.
        if (owned.status !== "running") {
          throw boxdError(owned.status === "starting" ? "MACHINE_STARTING" : "MACHINE_ASLEEP", `${info.name} is ${owned.status}, and a dry run never wakes or waits on a machine; nothing was read or changed.`, {
            machine: info.name,
            status: owned.status,
          })
        }
      } else {
        // `machine cp` neither wakes a cold machine nor copies to one still booting: wake it, and wait until it runs.
        if (sleeping(owned.status)) {
          const wake = { kind: "registry.wake" as const, machine: owned.target.name, region: owned.target.region, hoursMax: null }
          await guardPaid(machines.services, op, wake)
          await boxd.wake(owned.target, op)
          notePaid(op.call.callId, wake)
        }
        if (sleeping(owned.status) || owned.status === "starting") await untilRunning(machines.services, owned.target, op)
      }
      return downloadRegistry(boxd, owned.target, chosen.ledgerId, dir, op, dryRun)
    })
    const restored = [...records].sort((left, right) => left.workId.localeCompare(right.workId))
    if (dryRun) {
      const orphans = classifyMachines(listing.machines, records, manifest.ledgerId, options.keep).filter((item) => item.machineClass === "orphan")
      const results: OrphanResult[] = [
        ...restored.map((record) => restoredResult(record, true)),
        ...orphans.map((item) =>
          skippedOrphan(
            item,
            item.actionable && item.workId ? "an actionable orphan; the restore adopts it after the records" : classReason(item),
            item.actionable ? undefined : orphanNext(item),
          ),
        ),
      ]
      const counts: Record<string, number> = {}
      for (const result of results) counts[result.state] = (counts[result.state] ?? 0) + 1
      return { state: "done", counts, results, select: "registry", dryRun: true }
    }
    // One copy at a time: a sweep's `registry.sync` waits out this restore, so it never uploads the works written so far.
    await ensureDir(machines.services.ledgerRoot)
    const lock = await acquireLock(join(machines.services.ledgerRoot, LEDGER_PATHS.registryLock), { purpose: "registry", waitMs: WORK_LOCK_WAIT_MS, ...(op.signal ? { signal: op.signal } : {}) })
    if (!lock) throw boxdError("LEDGER_LOCKED", "Another OpenCode process held the registry lock, so this ledger was not restored; nothing was written.")
    try {
      await writeRegistryCopy(ledger, manifest, records, dir, op)
    } finally {
      await lock.release()
    }
    const adoption = await adoptOrphans(machines, input, call)
    const results: ListResult<OrphanResult>["results"] = [...restored.map((record) => restoredResult(record, false)), ...adoption.results]
    const counts: Record<string, number> = { ...adoption.counts }
    counts.restored = (counts.restored ?? 0) + restored.length
    return {
      state: adoption.state === "done" ? "done" : adoption.state === "cancelled" ? "cancelled" : "partial",
      counts,
      results,
      select: "registry",
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** `boxd_ensure`: the single form, the list form, the orphan select, or the registry restore. */
export async function runEnsure(machines: Machines, input: Record<string, unknown>, call: CallContext, finishRename: (record: WorkRecord, op: OpContext) => Promise<WorkRecord>): Promise<EnsureResult | ListResult<EnsureResult | OrphanResult>> {
  const services = machines.services
  const settings = listSettings(machines)
  const select = checkEnsureSelect(input)
  if (select === "registry") return restoreRegistry(machines, input, call)
  if (select === "orphans") return adoptOrphans(machines, input, call)
  if (input.works === undefined) {
    const item = await parseItem(input, services, "ready")
    return runOne({ signal: call.signal, ...settings }, (context) => ensureOne(machines, item, context, call, finishRename))
  }
  const works = input.works
  if (!Array.isArray(works) || works.length < 1 || works.length > LIST_MAX_ITEMS) throw invalid("works", `works must be a list of 1 to ${LIST_MAX_ITEMS} objects with a workId.`)
  for (const key of Object.keys(input)) if (key !== "works") throw invalid(key, `Pass ${key} inside each item of works, not beside it.`)
  const defaultWait: Wait = works.length > LIST_WAIT_CREATED_ABOVE ? "created" : "ready"
  // Every item is checked before anything runs, so a bad field fails before anything bills.
  const items: EnsureItem[] = []
  for (const [index, raw] of works.entries()) items.push(await parseItem(raw, services, defaultWait, `works[${index}].`))
  const seen = new Set<string>()
  for (const [index, item] of items.entries()) {
    if (seen.has(item.workId)) throw invalid(`works[${index}].workId`, `works[${index}].workId "${item.workId}" appears twice; name each work once.`)
    seen.add(item.workId)
  }
  return runList(
    items,
    {
      signal: call.signal,
      ...settings,
      workId: (item) => item.workId,
      success: (result) => ("relabelled" in result && result.relabelled === true) || result.state === "ready" || (items.find((item) => item.workId === result.workId)?.wait !== "ready" && result.state === "starting"),
      pendingStates: ["creating", "starting"],
      // The same items again, each as it was given, so a retried item keeps its repo, model and size.
      again: (ids) => `boxd_ensure({ works: [${ids.map((id) => itemText(works[items.findIndex((item) => item.workId === id)])).join(", ")}] })`,
    },
    (item, context) => ensureOne(machines, item, context, call, finishRename),
  )
}
