/**
 * The programmatic Boxd synthetic fixture for plugin-contract conformance.
 *
 * Boxd declares no accounts: the plugin drives the signed-in local `boxd` CLI and the guest helper on a work's
 * machine. The fixture therefore models two sibling synthetic work profiles (`fixture-alpha` and `fixture-beta`) and
 * the provider state those operations change, without inventing an account alias. It is created through the public
 * `syntheticProviderFixture(...)` surface and is exercised directly against a strict simulated CLI transport that
 * parses the plugin's own argv builders, validates every argument and destination before dispatch, derives the
 * operation, account, target and collection from the actual request and state diff, and records one effect only when
 * that state changed.
 *
 * Pinned contract v0.8.3 has no CLI or guest transport bridge in its generic worker, and its T1 worker would otherwise
 * spawn the real `boxd` binary. The local tests never run `runConformance`, `t1`, `plugin-kit check`,
 * `plugin-kit conformance` or the old worker. They drive the fixture adapter directly and drive the byte-checked packed
 * entry through the real OpenCode 2.6.7 SDK doors with the repository's existing fake CLI and fake guest, which touch
 * no real machine, session, provider or credential.
 */
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import {
  type SyntheticAsk,
  type SyntheticAskDecision,
  type SyntheticEffectInput,
  type SyntheticExpectedEffect,
  type SyntheticProviderContext,
  type SyntheticProviderFixture,
  type SyntheticProviderFixtureSpec,
  syntheticProviderFixture
} from "@we-the-rebel-alliance/plugin-contract/conformance"
import { manifest } from "../../src/manifest.js"
import { sameJson } from "./fixture-checks.js"

/** Deterministic clock used by fixture reads and the fixed event window. */
export const BOXD_FIXTURE_NOW = Date.parse("2026-11-16T10:00:00.000Z")
/** The plugin's own fixed ledger id in created machine labels, never a real ledger's id. */
export const BOXD_FIXTURE_LEDGER = "236a236236"
/** The exact sha256 digest of the packaged guest helper this fixture simulates; a prompt requires it verbatim. */
export const BOXD_FIXTURE_HELPER_SHA256 = createHash("sha256").update(readFileSync(new URL("../../guest/guest.py", import.meta.url))).digest("hex")
/** The two sibling synthetic work profiles: no account aliases exist because the plugin declares none. */
export const BOXD_FIXTURE_WORK_PROFILES = ["fixture-alpha", "fixture-beta"] as const

export type BoxdFixtureRegion = "fra" | "nyc"

export interface BoxdFixtureMachine {
  id: string
  name: string
  region: BoxdFixtureRegion
  status: string
  vcpu: number
  labels: Record<string, string>
  sharing: "private"
  isolated: boolean
  source: string
  autoSuspend: number
  autoHibernate: number
  ignoreOutbound: string
  deleteAfter?: string
  egress?: string[]
}

export interface BoxdFixtureSession {
  sessionID: string
  machine: string
  busy: boolean
  prompts: Array<{ readonly text: string; readonly delivery: string }>
}

export interface BoxdFixtureSnapshot {
  region: BoxdFixtureRegion
  name: string
  storage: "local" | "archiving" | "archived" | "unarchiving"
  status: string
  vcpu: number
  labels: Record<string, string>
}

export interface BoxdFixtureTransfer {
  machine: string
  transfers: Array<{ readonly direction: "from" | "to"; readonly guestPath: string; readonly localPath: string }>
}

export interface BoxdFixtureCommandLog {
  machine: string
  runs: Array<{ readonly command: string; readonly timeoutSeconds: number }>
}

export interface BoxdFixtureState {
  machines: BoxdFixtureMachine[]
  sessions: BoxdFixtureSession[]
  snapshots: BoxdFixtureSnapshot[]
  transfers: BoxdFixtureTransfer[]
  commands: BoxdFixtureCommandLog[]
}

const KNOWN_MACHINE_IDS: Readonly<Record<string, string>> = {
  "oc-fixture-alpha": "vm_fixture_alpha",
  "oc-fixture-beta": "vm_fixture_beta",
  "oc-fixture-sleep": "vm_fixture_sleep",
  "oc-fixture-resume": "vm_fixture_resume",
  "oc-fixture-reassign-from": "vm_fixture_reassign",
  "oc-fixture-exec": "vm_fixture_exec",
  "oc-fixture-harvest": "vm_fixture_harvest",
  "oc-fixture-drop": "vm_fixture_drop",
  "oc-fixture-ensure": "vm_fixture_ensure",
  "oc-gb-fra-4x16-a1b2c3": "vm_fixture_golden"
}

/** Deterministic synthetic machine id for a machine name; no mutable counter leaks outside a transition path. */
export function fixtureMachineId(name: string): string {
  const known = KNOWN_MACHINE_IDS[name]
  if (known !== undefined) return known
  return `vm_fix_${createHash("sha256").update(name).digest("hex").slice(0, 12)}`
}

const baseLabels = (workId: string): Record<string, string> => ({
  owner: "boxd",
  role: "session",
  work: workId,
  ledger: BOXD_FIXTURE_LEDGER
})

function fixtureMachine(
  workId: string,
  region: BoxdFixtureRegion,
  status: string,
  over: Partial<BoxdFixtureMachine> & { readonly id: string }
): BoxdFixtureMachine {
  const { id, ...rest } = over
  return {
    id,
    name: `oc-${workId}`,
    region,
    status,
    vcpu: 2,
    labels: baseLabels(workId),
    sharing: "private",
    isolated: false,
    source: "snapshot/oc-golden-2.6.7-2x8",
    autoSuspend: 0,
    autoHibernate: 7200,
    ignoreOutbound: "off",
    ...rest
  }
}

const MACHINE_ALPHA = fixtureMachine("fixture-alpha", "fra", "running", { id: "vm_fixture_alpha" })
const MACHINE_BETA = fixtureMachine("fixture-beta", "nyc", "running", { id: "vm_fixture_beta" })
const MACHINE_SLEEP = fixtureMachine("fixture-sleep", "fra", "running", { id: "vm_fixture_sleep" })
const MACHINE_RESUME = fixtureMachine("fixture-resume", "fra", "hibernated", { id: "vm_fixture_resume" })
const MACHINE_REASSIGN = fixtureMachine("fixture-reassign-from", "fra", "running", {
  id: "vm_fixture_reassign",
  labels: baseLabels("fixture-reassign-from")
})
const MACHINE_EXEC = fixtureMachine("fixture-exec", "fra", "running", { id: "vm_fixture_exec" })
const MACHINE_HARVEST = fixtureMachine("fixture-harvest", "fra", "running", { id: "vm_fixture_harvest" })
const MACHINE_DROP = fixtureMachine("fixture-drop", "fra", "running", { id: "vm_fixture_drop" })

const SNAPSHOT_FRA = {
  region: "fra" as const,
  name: "oc-golden-2.6.7-2x8",
  storage: "local" as const,
  status: "ready",
  vcpu: 2,
  labels: { role: "session" }
}
const SNAPSHOT_NYC = {
  region: "nyc" as const,
  name: "oc-golden-2.6.7-2x8",
  storage: "local" as const,
  status: "ready",
  vcpu: 2,
  labels: { role: "session" }
}

const SESSION_ALPHA: BoxdFixtureSession = { sessionID: "ses_fixture_alpha", machine: "oc-fixture-alpha", busy: false, prompts: [] }
const SESSION_BETA: BoxdFixtureSession = { sessionID: "ses_fixture_beta", machine: "oc-fixture-beta", busy: false, prompts: [] }

const INITIAL_STATE: BoxdFixtureState = {
  machines: [
    MACHINE_ALPHA,
    MACHINE_BETA,
    MACHINE_SLEEP,
    MACHINE_RESUME,
    MACHINE_REASSIGN,
    MACHINE_EXEC,
    MACHINE_HARVEST,
    MACHINE_DROP
  ],
  sessions: [SESSION_ALPHA, SESSION_BETA],
  snapshots: [SNAPSHOT_FRA, SNAPSHOT_NYC],
  transfers: [
    { machine: "oc-fixture-harvest", transfers: [] },
    { machine: "oc-fixture-alpha", transfers: [] }
  ],
  commands: [
    { machine: "oc-fixture-exec", runs: [] },
    { machine: "oc-fixture-alpha", runs: [] }
  ]
}

/** A fresh mutable copy of the fixture's independent provider state. */
export function createFixtureState(): BoxdFixtureState {
  return structuredClone(INITIAL_STATE)
}

/** Exact positive inputs for every read, plan and action method the fixture probes. */
export const BOXD_FIXTURE_INPUTS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  status: { view: "all", limit: 10 },
  events_list: { source: "works", since: "2026-11-16T00:00:00Z", limit: 2 },
  probe: { source: "works" },
  job: { workId: "fixture-alpha" },
  read: { workId: "fixture-alpha", path: "README.md" },
  plan_ensure: { workId: "fixture-ensure", region: "fra", size: "2x8", wait: "none" },
  plan_submit: { workId: "fixture-alpha", text: "Review the fixture.", mode: "queue" },
  plan_harvest: { workId: "fixture-harvest", files: ["SUMMARY.md"] },
  plan_sleep: { workId: "fixture-sleep" },
  plan_resume: { workId: "fixture-resume" },
  plan_reassign: { from: "fixture-reassign-from", to: "fixture-reassign-to" },
  plan_golden: { region: "fra", size: "4x16" },
  plan_exec: { workId: "fixture-exec", command: ["git", "status", "--short"], timeout: 30 },
  plan_drop: { workId: "fixture-drop" }
}

const ensureMachine = fixtureMachine("fixture-ensure", "fra", "running", { id: "vm_fixture_ensure" })
const submitSessionBefore: BoxdFixtureSession = structuredClone(SESSION_ALPHA)
const submitSessionAfter: BoxdFixtureSession = {
  ...structuredClone(SESSION_ALPHA),
  busy: true,
  prompts: [{ text: "Review the fixture.", delivery: "queue" }]
}
const harvestTransferBefore = { machine: "oc-fixture-harvest", transfers: [] }
const harvestTransferAfter = {
  machine: "oc-fixture-harvest",
  transfers: [
    {
      direction: "from" as const,
      guestPath: "/home/boxd/work/fixture-harvest/SUMMARY.md",
      localPath: "/synthetic/laptop/fixture-harvest"
    }
  ]
}
const sleepBefore = structuredClone(MACHINE_SLEEP)
const sleepAfter: BoxdFixtureMachine = { ...structuredClone(MACHINE_SLEEP), status: "hibernated" }
const resumeBefore = structuredClone(MACHINE_RESUME)
const resumeAfter: BoxdFixtureMachine = { ...structuredClone(MACHINE_RESUME), status: "running" }
const reassignBefore = structuredClone(MACHINE_REASSIGN)
const reassignAfter: BoxdFixtureMachine = {
  ...structuredClone(MACHINE_REASSIGN),
  name: "oc-fixture-reassign-to",
  labels: baseLabels("fixture-reassign-to")
}
const goldenSnapshot = {
  region: "fra" as const,
  name: "oc-golden-2.6.7-4x16",
  storage: "local" as const,
  status: "ready",
  vcpu: 4,
  labels: { role: "golden-builder" }
}
const execBefore = { machine: "oc-fixture-exec", runs: [] }
const execAfter = {
  machine: "oc-fixture-exec",
  runs: [{ command: "'git' 'status' '--short'", timeoutSeconds: 30 }]
}
const dropBefore = structuredClone(MACHINE_DROP)

/** The independently declared effect and complete before/after transition for each of the nine action commits. */
export const BOXD_EXPECTED_EFFECTS: Readonly<Record<string, SyntheticExpectedEffect>> = {
  ensure: {
    operation: "boxd.machine.new",
    account: "default",
    target: "oc-fixture-ensure",
    state: { path: ["machines"], identity: { id: "vm_fixture_ensure" }, after: ensureMachine }
  },
  submit: {
    operation: "boxd.guest.prompt",
    account: "default",
    target: "ses_fixture_alpha",
    state: {
      path: ["sessions"],
      identity: { sessionID: "ses_fixture_alpha" },
      before: submitSessionBefore,
      after: submitSessionAfter
    }
  },
  harvest: {
    operation: "boxd.machine.cp",
    account: "default",
    target: "oc-fixture-harvest",
    state: {
      path: ["transfers"],
      identity: { machine: "oc-fixture-harvest" },
      before: harvestTransferBefore,
      after: harvestTransferAfter
    }
  },
  sleep: {
    operation: "boxd.machine.hibernate",
    account: "default",
    target: "oc-fixture-sleep",
    state: { path: ["machines"], identity: { id: "vm_fixture_sleep" }, before: sleepBefore, after: sleepAfter }
  },
  resume: {
    operation: "boxd.machine.wake",
    account: "default",
    target: "oc-fixture-resume",
    state: { path: ["machines"], identity: { id: "vm_fixture_resume" }, before: resumeBefore, after: resumeAfter }
  },
  reassign: {
    operation: "boxd.machine.rename",
    account: "default",
    target: "oc-fixture-reassign-to",
    state: { path: ["machines"], identity: { id: "vm_fixture_reassign" }, before: reassignBefore, after: reassignAfter }
  },
  golden: {
    operation: "boxd.snapshots.save",
    account: "default",
    target: "oc-golden-2.6.7-4x16",
    state: { path: ["snapshots"], identity: { region: "fra", name: "oc-golden-2.6.7-4x16" }, after: goldenSnapshot }
  },
  exec: {
    operation: "boxd.machine.exec",
    account: "default",
    target: "oc-fixture-exec",
    state: { path: ["commands"], identity: { machine: "oc-fixture-exec" }, before: execBefore, after: execAfter }
  },
  drop: {
    operation: "boxd.machine.remove",
    account: "default",
    target: "oc-fixture-drop",
    state: { path: ["machines"], identity: { id: "vm_fixture_drop" }, before: dropBefore }
  }
}

/** Deterministic fake person answer for conformance permission asks: refusal denies, every other probe approves. */
export function boxdAnswerAsk(ask: SyntheticAsk): SyntheticAskDecision {
  return ask.probe === "refusal" ? "deny" : "approve"
}

/** One OpenCode 2.6.7 MCP status shape, compatible with newer-kit `mcpStatus` controls. */
export type BoxdMcpStatus =
  | { readonly status: "connected" }
  | { readonly status: "pending" }
  | { readonly status: "disabled" }
  | { readonly status: "failed"; readonly error: string }
  | { readonly status: "needs_auth"; readonly error: string }

/** Newer-kit opt-in fixture controls kept compatible with the pinned factory. */
export interface BoxdFixtureControls {
  readonly options?: Readonly<Record<string, unknown>> | undefined
  readonly mcpStatus?: Readonly<Record<string, BoxdMcpStatus>> | undefined
}

export type BoxdFixtureFactory = (spec: SyntheticProviderFixtureSpec) => SyntheticProviderFixture

interface ExtendedFixtureSpec extends SyntheticProviderFixtureSpec {
  readonly options?: Readonly<Record<string, unknown>> | undefined
  readonly mcpStatus?: Readonly<Record<string, BoxdMcpStatus>> | undefined
}

const RESERVED_OPTIONS = new Set(["access", "accounts", "allowUntestedHost", "execution"])
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested)
  }
  return value
}

/** Exact own data descriptors, plain prototypes and recursive frozen contents, without invoking any accessor. */
function frozenPublic(value: unknown, active = new Set<object>()): boolean {
  if (value === null) return true
  if (typeof value === "string" || typeof value === "boolean") return true
  if (typeof value === "number") return Number.isFinite(value)
  if (typeof value !== "object") return false
  if (!Object.isFrozen(value) || active.has(value)) return false
  const array = Array.isArray(value)
  const keys = Reflect.ownKeys(value)
  const prototype = Object.getPrototypeOf(value)
  if (array ? prototype !== Array.prototype || keys.length !== value.length + 1 : prototype !== Object.prototype && prototype !== null) return false
  active.add(value)
  const ok = keys.every((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor === undefined || descriptor.configurable || !("value" in descriptor) || descriptor.writable) return false
    if (array && key === "length") return descriptor.enumerable === false
    return typeof key === "string" && descriptor.enumerable && frozenPublic(descriptor.value, active)
  })
  active.delete(value)
  return ok
}

const FIXTURE_REQUIRED_FIELDS = ["accounts", "expectedEffects", "inputs", "kind", "plugin", "state"] as const
const FIXTURE_OPTIONAL_FIELDS = ["options", "mcpStatus"] as const

/**
 * Validate the public result against the immutable pre-injection reference without invoking getters or checking any
 * trust marker (the injected kit owns that). It requires exact own data descriptors, recursively frozen public
 * contents, the reference plugin/state/inputs/effects/accounts, no hidden or symbol fields, and only the expected
 * newer-kit options/mcpStatus values when present.
 */
function validateFixtureResult(
  result: unknown,
  reference: {
    readonly plugin: string
    readonly accounts: readonly never[]
    readonly state: Readonly<Record<string, unknown>>
    readonly inputs: Readonly<Record<string, Readonly<Record<string, unknown>>>>
    readonly expectedEffects: Readonly<Record<string, SyntheticExpectedEffect>>
  },
  expected: { readonly options: Readonly<Record<string, unknown>>; readonly mcpStatus: Readonly<Record<string, unknown>> }
): readonly string[] {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return ["the injected factory returned no synthetic provider fixture"]
  const problems: string[] = []
  const publicFrozen = frozenPublic(result)
  if (!publicFrozen) problems.push("the result is not recursively frozen with exact own data descriptors")
  const allowed = new Set<string>([...FIXTURE_REQUIRED_FIELDS, ...FIXTURE_OPTIONAL_FIELDS])
  for (const key of Reflect.ownKeys(result)) {
    if (typeof key !== "string") problems.push(`the result carries a symbol field ${key.description ?? key.toString()}`)
    else if (!allowed.has(key)) problems.push(`the result carries unexpected field ${key}`)
  }
  const data = new Map<string, unknown>()
  for (const key of [...FIXTURE_REQUIRED_FIELDS, ...FIXTURE_OPTIONAL_FIELDS]) {
    const descriptor = Object.getOwnPropertyDescriptor(result, key)
    if (descriptor === undefined) {
      if ((FIXTURE_REQUIRED_FIELDS as readonly string[]).includes(key)) problems.push(`the result is missing field ${key}`)
      continue
    }
    if (!("value" in descriptor) || descriptor.get !== undefined || descriptor.set !== undefined) {
      problems.push(`the result field ${key} is an accessor, not a data property`)
      continue
    }
    if (descriptor.enumerable !== true || descriptor.configurable !== false || descriptor.writable !== false) {
      problems.push(`the result field ${key} is not a frozen enumerable own data property`)
    }
    data.set(key, descriptor.value)
  }
  const value = (key: string): unknown => data.get(key)
  if (value("kind") !== "synthetic-provider-fixture") problems.push("kind is not synthetic-provider-fixture")
  if (value("plugin") !== reference.plugin) problems.push(`plugin is ${String(value("plugin"))}, not ${reference.plugin}`)
  // Deep comparison can walk nested getters. It is safe only once every nested public property is proven to be an
  // enumerable frozen data property; otherwise the descriptor rejection above is the refusal and nothing is read.
  if (publicFrozen) {
    if (!isDeepStrictEqual(value("accounts"), reference.accounts)) problems.push("accounts differ from the account-free reference")
    if (!isDeepStrictEqual(value("state"), reference.state)) problems.push("state differs from the pre-injection reference")
    if (!isDeepStrictEqual(value("inputs"), reference.inputs)) problems.push("inputs differ from the pre-injection reference")
    if (!isDeepStrictEqual(value("expectedEffects"), reference.expectedEffects)) problems.push("expectedEffects differ from the pre-injection reference")
    if (data.has("options")) {
      if (!isDeepStrictEqual(value("options"), expected.options)) problems.push("options differ from the expected fixture controls")
    }
    if (data.has("mcpStatus")) {
      if (!isDeepStrictEqual(value("mcpStatus"), expected.mcpStatus)) problems.push("mcpStatus differ from the expected fixture controls")
    }
  }
  return problems
}

function controlsOf(controls: BoxdFixtureControls): BoxdFixtureControls {
  if (controls.options !== undefined) {
    if (!isRecord(controls.options)) throw new Error("SYNTHETIC_FIXTURE_INVALID: options must be an object")
    for (const key of Object.keys(controls.options)) {
      if (RESERVED_OPTIONS.has(key)) throw new Error(`SYNTHETIC_FIXTURE_INVALID: options.${key} is reserved and cannot be supplied by the fixture`)
    }
  }
  if (controls.mcpStatus !== undefined) {
    if (!isRecord(controls.mcpStatus)) throw new Error("SYNTHETIC_FIXTURE_INVALID: mcpStatus must be a map")
    for (const [name, status] of Object.entries(controls.mcpStatus)) {
      if (!isRecord(status)) throw new Error(`SYNTHETIC_FIXTURE_INVALID: mcpStatus.${name} must be an object`)
      const kind = status["status"]
      if (kind !== "connected" && kind !== "pending" && kind !== "disabled" && kind !== "failed" && kind !== "needs_auth") {
        throw new Error(`SYNTHETIC_FIXTURE_INVALID: mcpStatus.${name}.status is invalid`)
      }
      if (kind === "failed" || kind === "needs_auth") {
        if (typeof status["error"] !== "string" || status["error"].trim() === "") {
          throw new Error(`SYNTHETIC_FIXTURE_INVALID: mcpStatus.${name}.error is required`)
        }
      } else if (Object.keys(status).length !== 1) {
        throw new Error(`SYNTHETIC_FIXTURE_INVALID: mcpStatus.${name} must carry only status`)
      }
    }
  }
  return controls
}

/**
 * Build the trusted fixture with any matching public `syntheticProviderFixture` factory. An injected kit receives the
 * same exact specification and owns its own trust check; this module never fabricates a trust marker or wraps a
 * foreign return value as trusted.
 */
export function createFixture(factory?: BoxdFixtureFactory, controls?: BoxdFixtureControls): SyntheticProviderFixture
export function createFixture(controls: BoxdFixtureControls): SyntheticProviderFixture
export function createFixture(
  factory: BoxdFixtureFactory | BoxdFixtureControls = syntheticProviderFixture,
  controls: BoxdFixtureControls = {}
): SyntheticProviderFixture {
  const resolvedFactory = typeof factory === "function" ? factory : syntheticProviderFixture
  const checked = controlsOf(typeof factory === "function" ? controls : factory)
  // Capture an immutable pre-injection reference before the injected factory or any callback runs. The fixture passes
  // the factory only clones, then validates the actual result against this reference: a trusted fixture for another
  // plugin, or a boxd fixture with missing inputs, effects, state or accounts, is refused even when its own kit trusts
  // it. The injected kit still owns its own trust check; this module never creates or copies a trust marker.
  const reference = {
    plugin: manifest.plugin.name,
    accounts: deepFreeze([] as never[]),
    state: deepFreeze(createFixtureState() as unknown as Readonly<Record<string, unknown>>),
    inputs: deepFreeze(structuredClone(BOXD_FIXTURE_INPUTS)),
    expectedEffects: deepFreeze(structuredClone(BOXD_EXPECTED_EFFECTS))
  }
  const expected = deepFreeze({
    options: structuredClone(checked.options ?? {}) as Record<string, unknown>,
    mcpStatus: structuredClone(checked.mcpStatus ?? {}) as unknown as Record<string, unknown>
  })
  const spec: ExtendedFixtureSpec = deepFreeze({
    plugin: reference.plugin,
    state: structuredClone(reference.state),
    inputs: structuredClone(reference.inputs),
    expectedEffects: structuredClone(reference.expectedEffects),
    answerAsk: boxdAnswerAsk,
    ...(Object.keys(expected.options).length === 0 ? {} : { options: structuredClone(expected.options) }),
    ...(Object.keys(expected.mcpStatus).length === 0 ? {} : { mcpStatus: structuredClone(checked.mcpStatus ?? {}) })
  })
  const result: unknown = resolvedFactory(spec)
  const problems = validateFixtureResult(result, reference, expected)
  if (problems.length > 0) {
    throw new Error(`SYNTHETIC_FIXTURE_MISMATCH: the injected factory returned a different fixture (${problems.join("; ")})`)
  }
  return result as SyntheticProviderFixture
}

/** The trusted programmatic fixture consumable by the public conformance surface. */
export const boxdSyntheticFixture: SyntheticProviderFixture = createFixture()

export interface BoxdFixtureCommand {
  readonly argv: readonly string[]
  readonly stdin?: string | undefined
}

export interface BoxdFixtureCall {
  readonly bin: string
  readonly commands: readonly BoxdFixtureCommand[]
}

export interface BoxdFixtureAttempt {
  readonly bin: unknown
  readonly argv: unknown
  readonly stdin?: unknown
  /** The complete raw call exactly as supplied, including any extra top-level fields and commands. */
  readonly rawCall: unknown
  /** The complete raw command entry exactly as supplied, including unknown fields and non-object values. */
  readonly raw: unknown
  ok: boolean
  error?: string | undefined
}

export interface BoxdFixtureObservation {
  readonly operation?: string | undefined
  readonly target?: string | undefined
  readonly verb: string
}

type FlagKind = "bool" | "value" | "many" | "optional"
type Flags = Record<string, string | boolean | string[]>
interface FlagSpec {
  readonly kind: FlagKind
}
interface ParsedCli {
  readonly verb: string
  readonly flags: Flags
  readonly positionals: string[]
  readonly rest: string[] | undefined
}

const COMMON = { "--region": { kind: "value" as const }, "--json": { kind: "bool" as const } }

const VERB_FLAGS: Readonly<Record<string, Readonly<Record<string, FlagSpec>>>> = {
  "machine list": { ...COMMON, "--label": { kind: "many" } },
  "machine get": { ...COMMON },
  "machine new": {
    ...COMMON,
    "--from-snapshot": { kind: "value" },
    "--vcpu": { kind: "value" },
    "--label": { kind: "many" },
    "--auto-suspend-timeout": { kind: "value" },
    "--auto-hibernate-timeout": { kind: "value" },
    "--idle-ignore-outbound": { kind: "optional" },
    "--delete-after": { kind: "value" }
  },
  "machine wake": { ...COMMON },
  "machine hibernate": { ...COMMON },
  "machine remove": { ...COMMON, "-y": { kind: "bool" }, "--confirm": { kind: "bool" } },
  "machine rename": { ...COMMON, "-y": { kind: "bool" }, "--confirm": { kind: "bool" } },
  "machine label set": { "--region": { kind: "value" } },
  "machine exec": { ...COMMON, "--timeout": { kind: "value" } },
  "machine cp": { "--region": { kind: "value" }, "-r": { kind: "bool" }, "--mode": { kind: "value" } },
  "snapshots list": { ...COMMON },
  "snapshots save": { ...COMMON },
  "snapshots rm": { ...COMMON, "-y": { kind: "bool" }, "--confirm": { kind: "bool" } },
  "snapshots remove": { ...COMMON, "-y": { kind: "bool" }, "--confirm": { kind: "bool" } },
  "manage machine-limit": { "--json": { kind: "bool" } },
  "env list": { "--json": { kind: "bool" } }
}

const VERBS = Object.keys(VERB_FLAGS).sort((left, right) => right.split(" ").length - left.split(" ").length)

function fail(message: string): never {
  throw new Error(`UNAVAILABLE: ${message}`)
}

function parseCli(argv: readonly string[]): ParsedCli {
  if (!Array.isArray(argv) || argv.length < 2 || !argv.every((token) => typeof token === "string")) fail("a boxd fixture command must be a non-empty string argv")
  const verb = VERBS.find((candidate) => {
    const words = candidate.split(" ")
    return words.length <= argv.length && words.every((word, index) => argv[index] === word)
  })
  if (verb === undefined) fail(`the fixture does not simulate boxd command ${argv.slice(0, 3).join(" ")}`)
  const spec = VERB_FLAGS[verb!]!
  const flags: Flags = {}
  const positionals: string[] = []
  let rest: string[] | undefined
  for (let index = verb!.split(" ").length; index < argv.length; index++) {
    const token = argv[index]!
    if (token === "--") {
      rest = argv.slice(index + 1)
      break
    }
    if (token.startsWith("-") && token !== "-") {
      const equals = token.indexOf("=")
      const name = equals > 0 ? token.slice(0, equals) : token
      const inline = equals > 0 ? token.slice(equals + 1) : undefined
      const definition = spec[name]
      if (definition === undefined) fail(`${verb} has no flag ${name}`)
      if (definition.kind === "bool") {
        if (inline !== undefined) fail(`${verb} flag ${name} takes no value`)
        if (Object.hasOwn(flags, name)) fail(`${verb} repeats flag ${name}`)
        flags[name] = true
        continue
      }
      if (definition.kind === "optional") {
        if (Object.hasOwn(flags, name)) fail(`${verb} repeats flag ${name}`)
        flags[name] = inline ?? "on"
        continue
      }
      let value = inline
      if (value === undefined) {
        index += 1
        value = argv[index]
      }
      if (value === undefined) fail(`${verb} flag ${name} needs a value`)
      if (definition.kind === "many") {
        const list = Array.isArray(flags[name]) ? (flags[name] as string[]) : []
        list.push(value!)
        flags[name] = list
      } else {
        if (Object.hasOwn(flags, name)) fail(`${verb} repeats flag ${name}`)
        flags[name] = value!
      }
      continue
    }
    positionals.push(token)
  }
  return { verb: verb!, flags, positionals, rest }
}

function stringFlag(cli: ParsedCli, name: string): string | undefined {
  const value = cli.flags[name]
  if (value === undefined) return undefined
  if (typeof value !== "string") fail(`${cli.verb} flag ${name} is not a single value`)
  return value as string
}

function manyFlag(cli: ParsedCli, name: string): string[] {
  const value = cli.flags[name]
  if (value === undefined) return []
  if (!Array.isArray(value)) fail(`${cli.verb} flag ${name} is not repeatable`)
  return value as string[]
}

function booleanFlag(cli: ParsedCli, name: string): boolean {
  return cli.flags[name] === true
}

function regionOf(cli: ParsedCli, allowAll: boolean): BoxdFixtureRegion | "all" {
  const value = stringFlag(cli, "--region")
  if (value === undefined) fail(`${cli.verb} needs --region`)
  if (allowAll && value === "all") return "all"
  if (value !== "fra" && value !== "nyc") fail(`${cli.verb} has an unknown region ${String(value)}`)
  return value as BoxdFixtureRegion
}

function findMachine(state: BoxdFixtureState, region: BoxdFixtureRegion, nameOrId: string): BoxdFixtureMachine {
  const found = state.machines.find((machine) => machine.region === region && (machine.name === nameOrId || machine.id === nameOrId))
  if (found !== undefined) return found
  const elsewhere = state.machines.find((machine) => machine.name === nameOrId || machine.id === nameOrId)
  if (elsewhere !== undefined) fail(`no machine ${nameOrId} in ${region}; it is in ${elsewhere.region}`)
  fail(`no machine ${nameOrId} in ${region}`)
}

function expectPositionals(cli: ParsedCli, count: number): string[] {
  if (cli.positionals.length !== count) fail(`${cli.verb} takes ${count} positional argument(s), got ${cli.positionals.length}`)
  return cli.positionals
}

const MACHINE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/
const MACHINE_ID = /^vm_[A-Za-z0-9_]+$/
const SNAPSHOT_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/
const LABEL_KEY = /^[a-z0-9._/-]{1,63}$/
const LABEL_VALUE = /^(?:[A-Za-z0-9._/@:][A-Za-z0-9._/@:-]{0,62})?$/
const DURATION = /^\d+[smhd]$|^\d+h\d+m$/
const SESSION = /^ses_[A-Za-z0-9_-]{1,80}$/
const WORK_DIRECTORY = /^\/home\/boxd\/work\/[a-z][a-z0-9-]{0,24}$/
const GUEST_FILE = /^\/home\/boxd\/[A-Za-z0-9_./-]+$/

function labelOf(pair: string): [string, string] {
  const at = pair.indexOf("=")
  if (at <= 0) fail(`label ${pair} is not key=value`)
  const key = pair.slice(0, at)
  const value = pair.slice(at + 1)
  if (!LABEL_KEY.test(key) || !LABEL_VALUE.test(value)) fail(`label ${pair} is not a valid boxd label`)
  return [key, value]
}

function machineJson(machine: BoxdFixtureMachine): Record<string, unknown> {
  return {
    name: machine.name,
    id: machine.id,
    region: machine.region,
    status: machine.status,
    vcpu: machine.vcpu,
    memory_bytes: machine.vcpu * 1024 ** 3,
    source: machine.source,
    sharing: machine.sharing,
    labels: { ...machine.labels },
    isolated: machine.isolated ? "yes" : "no",
    auto_suspend: machine.autoSuspend === 0 ? "off" : `${machine.autoSuspend}s`,
    auto_hibernate: machine.autoHibernate === 0 ? "off" : `${machine.autoHibernate}s`,
    idle_ignore_outbound: machine.ignoreOutbound,
    delete_after: machine.deleteAfter ?? "-"
  }
}

function optionalIntegerFlag(cli: ParsedCli, name: string, fallback: number, min: number, max: number): number {
  const raw = stringFlag(cli, name)
  if (raw === undefined) return fallback
  if (!/^-?\d+$/.test(raw)) fail(`${cli.verb} flag ${name} is not an integer`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(`${cli.verb} flag ${name} is out of range ${min}..${max}`)
  return value
}

interface AppliedCommand {
  readonly verb: string
  readonly response: unknown
}

function applyCommand(state: BoxdFixtureState, command: BoxdFixtureCommand): AppliedCommand {
  if (!isRecord(command)) fail("a fixture command must be an object")
  for (const key of Object.keys(command)) if (key !== "argv" && key !== "stdin") fail(`a fixture command has unknown field ${key}`)
  if (!Array.isArray(command.argv)) fail("a fixture command needs argv")
  if (command.stdin !== undefined && typeof command.stdin !== "string") fail("a fixture command stdin must be a string")
  const cli = parseCli(command.argv)
  if (command.stdin !== undefined) fail(`${cli.verb} takes no stdin`)
  switch (cli.verb) {
    case "machine list": {
      if (booleanFlag(cli, "--json") !== true) fail("machine list needs --json")
      const region = regionOf(cli, true)
      expectPositionals(cli, 0)
      if (cli.rest !== undefined) fail("machine list takes no -- arguments")
      const rows = state.machines.filter((machine) => region === "all" || machine.region === region)
      return { verb: cli.verb, response: rows.map(machineJson) }
    }
    case "machine get": {
      if (booleanFlag(cli, "--json") !== true) fail("machine get needs --json")
      const region = regionOf(cli, false) as BoxdFixtureRegion
      const [nameOrId] = expectPositionals(cli, 1)
      if (cli.rest !== undefined) fail("machine get takes no -- arguments")
      return { verb: cli.verb, response: machineJson(findMachine(state, region, nameOrId!)) }
    }
    case "machine new": {
      if (booleanFlag(cli, "--json") !== true) fail("machine new needs --json")
      const region = regionOf(cli, false) as BoxdFixtureRegion
      const [name] = expectPositionals(cli, 1)
      if (cli.rest !== undefined) fail("machine new takes no -- arguments")
      if (!MACHINE_NAME.test(name!)) fail(`machine new has an invalid name ${name}`)
      if (state.machines.some((machine) => machine.region === region && machine.name === name)) {
        fail(`a machine named ${name} already exists in ${region}`)
      }
      const fromSnapshot = stringFlag(cli, "--from-snapshot")
      const vcpuFlag = stringFlag(cli, "--vcpu")
      let vcpu = 2
      let source = "standalone"
      const labels: Record<string, string> = {}
      if (fromSnapshot !== undefined) {
        if (vcpuFlag !== undefined) fail("machine new takes --vcpu or --from-snapshot, not both")
        if (!SNAPSHOT_NAME.test(fromSnapshot)) fail(`machine new has an invalid snapshot name ${fromSnapshot}`)
        const snapshot = state.snapshots.find((item) => item.region === region && item.name === fromSnapshot)
        if (snapshot === undefined) fail(`no snapshot ${fromSnapshot} in ${region}`)
        Object.assign(labels, snapshot!.labels)
        vcpu = snapshot!.vcpu
        source = `snapshot/${snapshot!.name}`
      } else if (vcpuFlag !== undefined) {
        if (!/^[0-9]+$/.test(vcpuFlag)) fail("machine new --vcpu is not an integer")
        vcpu = Number(vcpuFlag)
        if (vcpu !== 1 && vcpu !== 2 && vcpu !== 4 && vcpu !== 8) fail("machine new --vcpu is not 1, 2, 4 or 8")
      }
      for (const pair of manyFlag(cli, "--label")) {
        const [key, value] = labelOf(pair)
        labels[key] = value
      }
      const autoSuspend = optionalIntegerFlag(cli, "--auto-suspend-timeout", 0, 0, 86_400 * 365)
      const autoHibernate = optionalIntegerFlag(cli, "--auto-hibernate-timeout", 14_400, 0, 86_400 * 365)
      const idle = stringFlag(cli, "--idle-ignore-outbound") ?? "off"
      if (idle !== "on" && idle !== "off") fail("machine new --idle-ignore-outbound must be on or off")
      const deleteAfter = stringFlag(cli, "--delete-after")
      if (deleteAfter !== undefined && !DURATION.test(deleteAfter)) fail("machine new --delete-after is not a boxd duration")
      const id = fixtureMachineId(name!)
      if (state.machines.some((machine) => machine.id === id)) fail(`machine id ${id} already exists`)
      const machine: BoxdFixtureMachine = {
        id,
        name: name!,
        region,
        status: "running",
        vcpu,
        labels,
        sharing: "private",
        isolated: false,
        source,
        autoSuspend,
        autoHibernate,
        ignoreOutbound: idle,
        ...(deleteAfter === undefined ? {} : { deleteAfter })
      }
      state.machines.push(machine)
      return {
        verb: cli.verb,
        response: { boot: "11ms", id, name: name!, paused_automations: 0, source, url: `${name}.boxd.sh` }
      }
    }
    case "machine wake":
    case "machine hibernate": {
      if (booleanFlag(cli, "--json") !== true) fail(`${cli.verb} needs --json`)
      const region = regionOf(cli, false) as BoxdFixtureRegion
      const [nameOrId] = expectPositionals(cli, 1)
      if (cli.rest !== undefined) fail(`${cli.verb} takes no -- arguments`)
      if (!MACHINE_ID.test(nameOrId!)) fail(`${cli.verb} acts on a machine id, not ${nameOrId}`)
      const machine = findMachine(state, region, nameOrId!)
      if (cli.verb === "machine hibernate") {
        if (machine.status === "hibernated") fail(`${machine.name} is already hibernated`)
        machine.status = "hibernated"
      } else {
        if (machine.status === "running") fail(`${machine.name} is already running`)
        if (machine.status !== "hibernated" && machine.status !== "standby" && machine.status !== "stopped") fail(`${machine.name} cannot wake from ${machine.status}`)
        machine.status = "running"
      }
      return { verb: cli.verb, response: { name: machine.name, status: machine.status } }
    }
    case "machine remove": {
      if (booleanFlag(cli, "--json") !== true) fail("machine remove needs --json")
      if (!booleanFlag(cli, "-y") && !booleanFlag(cli, "--confirm")) fail("machine remove needs -y")
      const region = regionOf(cli, false) as BoxdFixtureRegion
      const [nameOrId] = expectPositionals(cli, 1)
      if (cli.rest !== undefined) fail("machine remove takes no -- arguments")
      if (!MACHINE_ID.test(nameOrId!)) fail(`machine remove acts on a machine id, not ${nameOrId}`)
      const machine = findMachine(state, region, nameOrId!)
      state.machines = state.machines.filter((item) => item.id !== machine.id)
      return { verb: cli.verb, response: { name: machine.name, status: "destroyed" } }
    }
    case "machine rename": {
      if (booleanFlag(cli, "--json") !== true) fail("machine rename needs --json")
      if (!booleanFlag(cli, "-y") && !booleanFlag(cli, "--confirm")) fail("machine rename needs -y")
      const region = regionOf(cli, false) as BoxdFixtureRegion
      const [nameOrId, to] = expectPositionals(cli, 2)
      if (cli.rest !== undefined) fail("machine rename takes no -- arguments")
      if (!MACHINE_ID.test(nameOrId!)) fail(`machine rename acts on a machine id, not ${nameOrId}`)
      if (!MACHINE_NAME.test(to!)) fail(`machine rename has an invalid name ${to}`)
      const machine = findMachine(state, region, nameOrId!)
      if (state.machines.some((item) => item.region === region && item.name === to && item.id !== machine.id)) {
        fail(`a machine named ${to} already exists in ${region}`)
      }
      if (machine.name === to) fail(`${machine.name} already has that name`)
      machine.name = to!
      return { verb: cli.verb, response: { name: machine.name, status: machine.status } }
    }
    case "machine label set": {
      const region = regionOf(cli, false) as BoxdFixtureRegion
      if (booleanFlag(cli, "--json")) fail("machine label set takes no --json")
      const [nameOrId, key, value] = expectPositionals(cli, 3)
      if (cli.rest !== undefined) fail("machine label set takes no -- arguments")
      if (!MACHINE_ID.test(nameOrId!)) fail(`machine label set acts on a machine id, not ${nameOrId}`)
      if (!LABEL_KEY.test(key!) || !LABEL_VALUE.test(value!)) fail(`machine label set has an invalid label ${key}=${value}`)
      const machine = findMachine(state, region, nameOrId!)
      if (machine.labels[key!] === value) fail(`label ${key} on ${machine.name} is already ${value}`)
      machine.labels = { ...machine.labels, [key!]: value! }
      return { verb: cli.verb, response: `label ${key}=${value} set` }
    }
    case "machine cp": {
      const region = regionOf(cli, false) as BoxdFixtureRegion
      if (booleanFlag(cli, "--json")) fail("machine cp takes no --json")
      if (booleanFlag(cli, "-r")) fail("the fixture machine cp does not simulate -r trees")
      if (stringFlag(cli, "--mode") !== undefined) fail("the fixture machine cp does not simulate --mode uploads")
      const [source, target] = expectPositionals(cli, 2)
      if (cli.rest !== undefined) fail("machine cp takes no -- arguments")
      if (source === undefined || target === undefined) fail("machine cp needs a source and a destination")
      const remote = /^([a-z0-9][a-z0-9-]{0,62}):(\/.*)$/.exec(source)
      if (remote === null) fail("the fixture machine cp only simulates a guest to laptop copy")
      if (!target.startsWith("/") || target.split("/").includes("..")) fail("machine cp needs an absolute local destination without ..")
      const machine = findMachine(state, region, remote![1]!)
      if (machine.id !== remote![1] && machine.name !== remote![1]) fail(`machine cp destination does not name ${machine.name}`)
      if (machine.status !== "running") fail(`${machine.name} is ${machine.status}; a copy needs a running machine`)
      const guestPath = remote![2]!
      if (!GUEST_FILE.test(guestPath) || guestPath.split("/").includes("..")) fail(`machine cp guest path ${guestPath} is not a valid guest file`)
      const workId = machine.name.startsWith("oc-") ? machine.name.slice("oc-".length) : ""
      const guestRoot = `/home/boxd/work/${workId}/`
      if (!guestPath.startsWith(guestRoot)) fail(`machine cp guest path ${guestPath} is outside ${machine.name}'s work tree`)
      let entry = state.transfers.find((item) => item.machine === machine.name)
      if (entry === undefined) {
        entry = { machine: machine.name, transfers: [] }
        state.transfers.push(entry)
      }
      entry.transfers.push({ direction: "from", guestPath, localPath: target! })
      return { verb: cli.verb, response: `copied ${source} → ${target}\n` }
    }
    case "snapshots list": {
      if (booleanFlag(cli, "--json") !== true) fail("snapshots list needs --json")
      const region = regionOf(cli, true)
      expectPositionals(cli, 0)
      if (cli.rest !== undefined) fail("snapshots list takes no -- arguments")
      const rows = state.snapshots
        .filter((snapshot) => region === "all" || snapshot.region === region)
        .map((snapshot) => ({ name: snapshot.name, region: snapshot.region, storage: snapshot.storage, status: snapshot.status, version: 1 }))
      return { verb: cli.verb, response: rows }
    }
    case "snapshots save": {
      if (booleanFlag(cli, "--json") !== true) fail("snapshots save needs --json")
      const region = regionOf(cli, false) as BoxdFixtureRegion
      const [nameOrId, name] = expectPositionals(cli, 2)
      if (cli.rest !== undefined) fail("snapshots save takes no -- arguments")
      if (!MACHINE_ID.test(nameOrId!)) fail(`snapshots save acts on a machine id, not ${nameOrId}`)
      if (!SNAPSHOT_NAME.test(name!)) fail(`snapshots save has an invalid snapshot name ${name}`)
      const machine = findMachine(state, region, nameOrId!)
      if (state.snapshots.some((snapshot) => snapshot.region === region && snapshot.name === name)) {
        fail(`snapshot ${name} already exists in ${region}`)
      }
      state.snapshots.push({
        region,
        name: name!,
        storage: "local",
        status: "ready",
        vcpu: machine.vcpu,
        labels: { ...machine.labels }
      })
      return { verb: cli.verb, response: { name: name!, status: "ready", version: 1 } }
    }
    case "snapshots rm":
    case "snapshots remove": {
      if (booleanFlag(cli, "--json") !== true) fail(`${cli.verb} needs --json`)
      if (!booleanFlag(cli, "-y") && !booleanFlag(cli, "--confirm")) fail(`${cli.verb} needs -y`)
      const region = regionOf(cli, false) as BoxdFixtureRegion
      const [name] = expectPositionals(cli, 1)
      if (cli.rest !== undefined) fail(`${cli.verb} takes no -- arguments`)
      if (!SNAPSHOT_NAME.test(name!)) fail(`${cli.verb} has an invalid snapshot name ${name}`)
      if (!state.snapshots.some((snapshot) => snapshot.region === region && snapshot.name === name)) fail(`no snapshot ${name} in ${region}`)
      state.snapshots = state.snapshots.filter((snapshot) => !(snapshot.region === region && snapshot.name === name))
      return { verb: cli.verb, response: { deleted: name! } }
    }
    case "manage machine-limit": {
      if (booleanFlag(cli, "--json") !== true) fail("manage machine-limit needs --json")
      if (cli.positionals.length !== 0 || cli.rest !== undefined) fail("manage machine-limit takes no arguments")
      const inUse = (region: BoxdFixtureRegion) => state.machines.filter((machine) => machine.region === region).length
      return {
        verb: cli.verb,
        response: { regions: [{ region: "fra", limit: 300, in_use: inUse("fra") }, { region: "nyc", limit: 300, in_use: inUse("nyc") }] }
      }
    }
    case "env list": {
      if (booleanFlag(cli, "--json") !== true) fail("env list needs --json")
      if (cli.positionals.length !== 0 || cli.rest !== undefined) fail("env list takes no arguments")
      return { verb: cli.verb, response: { env: [], secret: [] } }
    }
    default:
      return fail(`the fixture does not simulate ${cli.verb}`)
  }
}

const GUEST_PROMPT_COMMAND = "python3 /home/boxd/.boxd-plugin/guest.py"

function execTarget(state: BoxdFixtureState, cli: ParsedCli): { readonly machine: BoxdFixtureState["machines"][number]; readonly text: string; readonly timeoutSeconds: number } {
  if (stringFlag(cli, "--timeout") === undefined) fail("machine exec needs --timeout")
  if (booleanFlag(cli, "--json")) fail("the fixture exec only simulates the non-json run")
  const timeoutSeconds = optionalIntegerFlag(cli, "--timeout", 60, 1, 600)
  const region = regionOf(cli, false) as BoxdFixtureRegion
  const [nameOrId] = expectPositionals(cli, 1)
  if (cli.rest === undefined || cli.rest.length !== 1) fail("machine exec needs one command after --")
  const text = cli.rest[0]!
  if (text.trim() === "") fail("machine exec needs a non-empty command")
  const machine = findMachine(state, region, nameOrId!)
  if (machine.status !== "running") fail(`${machine.name} is ${machine.status}; the fixture exec only runs on a running machine`)
  return { machine, text, timeoutSeconds }
}

function applyExecPrompt(state: BoxdFixtureState, machine: BoxdFixtureState["machines"][number], stdin: string): AppliedCommand {
  let request: unknown
  try {
    request = JSON.parse(stdin)
  } catch {
    fail("the fixture guest stdin is not JSON")
  }
  if (!isRecord(request)) return fail("the fixture guest request must be an object")
  const allowed = new Set(["action", "helper", "directory", "sessionId", "title", "text", "delivery"])
  for (const key of Object.keys(request)) if (!allowed.has(key)) fail(`the fixture guest request has unknown field ${key}`)
  if (request["action"] !== "prompt") fail(`the fixture guest only simulates prompt, not ${String(request["action"])}`)
  // guest.py main requires the exact packaged helper digest for a change action, and action_prompt requires an explicit
  // delivery and reports "started" when the session was idle, "queue"/"steer" only when it was already running.
  if (request["helper"] !== BOXD_FIXTURE_HELPER_SHA256) {
    fail("the fixture guest helper must be the exact packed guest.py sha256")
  }
  const workId = machine.name.startsWith("oc-") ? machine.name.slice("oc-".length) : ""
  if (typeof request["directory"] !== "string" || !WORK_DIRECTORY.test(request["directory"]) || request["directory"] !== `/home/boxd/work/${workId}`) {
    fail(`the fixture prompt directory must be /home/boxd/work/${workId}`)
  }
  const sessionId = request["sessionId"]
  if (typeof sessionId !== "string" || !SESSION.test(sessionId)) fail("the fixture prompt needs a valid sessionId")
  const session = state.sessions.find((item) => item.sessionID === sessionId)
  if (session === undefined) fail(`the fixture has no session ${sessionId}`)
  if (session!.machine !== machine.name) fail(`session ${sessionId} belongs to ${session!.machine}, not ${machine.name}`)
  if (request["title"] !== undefined && (typeof request["title"] !== "string" || request["title"].length > 200)) fail("the fixture prompt title must be a string of at most 200 characters")
  const text = request["text"]
  if (typeof text !== "string" || text.trim() === "") fail("the fixture prompt needs non-empty text")
  const delivery = request["delivery"]
  if (typeof delivery !== "string" || (delivery !== "steer" && delivery !== "queue" && delivery !== "interrupt")) {
    fail(`the fixture prompt has an invalid delivery ${String(delivery)}`)
  }
  const wasBusy = session!.busy
  const interrupted = delivery === "interrupt" && wasBusy
  const running = wasBusy && delivery !== "interrupt"
  session!.prompts.push({ text: text as string, delivery: delivery as string })
  session!.busy = true
  const answerDelivery = running ? (delivery === "queue" ? "queue" : "steer") : "started"
  return {
    verb: "machine exec",
    response: {
      protocol: 1,
      ok: true,
      sessionId,
      delivery: answerDelivery,
      interrupted,
      inboxId: `msg_fixture_${session!.prompts.length}`,
      waitingBefore: 0
    }
  }
}

function applyExec(state: BoxdFixtureState, command: BoxdFixtureCommand, cli: ParsedCli): AppliedCommand {
  const target = execTarget(state, cli)
  if (target.text === GUEST_PROMPT_COMMAND) {
    if (command.stdin === undefined) fail("the fixture guest helper exec needs its JSON request on stdin")
    return applyExecPrompt(state, target.machine, command.stdin)
  }
  if (command.stdin !== undefined) fail("the fixture ordinary machine exec takes no stdin; the guest prompt needs the exact guest helper command")
  if (/^python3 \/home\/boxd\/\.boxd-plugin\//.test(target.text)) {
    fail(`the fixture guest exec must be exactly ${GUEST_PROMPT_COMMAND} with its JSON request on stdin`)
  }
  let entry = state.commands.find((item) => item.machine === target.machine.name)
  if (entry === undefined) {
    entry = { machine: target.machine.name, runs: [] }
    state.commands.push(entry)
  }
  entry.runs.push({ command: target.text, timeoutSeconds: target.timeoutSeconds })
  return { verb: "machine exec", response: { stdout: "", stderr: "", code: 0, command: target.text, timeout: target.timeoutSeconds } }
}

const MUTATING_VERBS = new Set([
  "machine new",
  "machine wake",
  "machine hibernate",
  "machine remove",
  "machine rename",
  "machine label set",
  "machine exec",
  "machine cp",
  "snapshots save",
  "snapshots rm",
  "snapshots remove"
])

const COLLECTIONS = ["machines", "sessions", "snapshots", "transfers", "commands"] as const

function deriveEffect(
  before: BoxdFixtureState,
  after: BoxdFixtureState,
  applied: readonly AppliedCommand[]
): { readonly operation: string; readonly target: string } | undefined {
  const changed = COLLECTIONS.filter((key) => !sameJson(before[key], after[key]))
  if (changed.length === 0) return undefined
  if (changed.length > 1) fail(`the fixture call changed more than one state collection: ${changed.join(", ")}`)
  const collection = changed[0]!
  const verbs = applied.map((entry) => entry.verb)
  if (collection === "machines") {
    const added = after.machines.filter((machine) => !before.machines.some((item) => item.id === machine.id))
    const removed = before.machines.filter((machine) => !after.machines.some((item) => item.id === machine.id))
    const modified = after.machines.filter((machine) => {
      const prior = before.machines.find((item) => item.id === machine.id)
      return prior !== undefined && !sameJson(prior, machine)
    })
    if (added.length === 1 && removed.length === 0 && modified.length === 0) {
      if (!verbs.includes("machine new")) fail("a machine was added without a machine new command")
      return { operation: "boxd.machine.new", target: added[0]!.name }
    }
    if (removed.length === 1 && added.length === 0 && modified.length === 0) {
      if (!verbs.includes("machine remove")) fail("a machine was removed without a machine remove command")
      return { operation: "boxd.machine.remove", target: removed[0]!.name }
    }
    if (modified.length === 1 && added.length === 0 && removed.length === 0) {
      const prior = before.machines.find((item) => item.id === modified[0]!.id)!
      const next = modified[0]!
      if (prior.name !== next.name) {
        if (!verbs.includes("machine rename")) fail("a machine name changed without a machine rename command")
        return { operation: "boxd.machine.rename", target: next.name }
      }
      if (prior.status !== next.status) {
        if (prior.status === "running" && next.status === "hibernated" && verbs.includes("machine hibernate")) {
          return { operation: "boxd.machine.hibernate", target: next.name }
        }
        if (prior.status !== "running" && next.status === "running" && verbs.includes("machine wake")) {
          return { operation: "boxd.machine.wake", target: next.name }
        }
        fail(`unsupported machine status transition ${prior.status} -> ${next.status}`)
      }
      if (!sameJson(prior.labels, next.labels)) {
        if (!verbs.includes("machine label set")) fail("machine labels changed without a machine label set command")
        return { operation: "boxd.machine.label.set", target: next.name }
      }
      fail("a machine changed in an unsupported way")
    }
    return fail("the fixture call changed more than one machine")
  }
  if (collection === "snapshots") {
    const added = after.snapshots.filter((snapshot) => !before.snapshots.some((item) => item.region === snapshot.region && item.name === snapshot.name))
    const removed = before.snapshots.filter((snapshot) => !after.snapshots.some((item) => item.region === snapshot.region && item.name === snapshot.name))
    if (added.length === 1 && removed.length === 0) {
      if (!verbs.includes("snapshots save")) fail("a snapshot was added without a snapshots save command")
      return { operation: "boxd.snapshots.save", target: added[0]!.name }
    }
    if (removed.length === 1 && added.length === 0) {
      if (!verbs.includes("snapshots rm") && !verbs.includes("snapshots remove")) fail("a snapshot was removed without a snapshots rm command")
      return { operation: "boxd.snapshots.rm", target: removed[0]!.name }
    }
    return fail("the fixture call changed more than one snapshot")
  }
  if (collection === "sessions") {
    const modified = after.sessions.filter((session) => {
      const prior = before.sessions.find((item) => item.sessionID === session.sessionID)
      return prior !== undefined && !sameJson(prior, session)
    })
    if (modified.length !== 1) return fail("the fixture call changed more than one session")
    const next = modified[0]!
    if (!verbs.includes("machine exec")) fail("a session changed without a machine exec prompt command")
    return { operation: "boxd.guest.prompt", target: next.sessionID }
  }
  if (collection === "transfers") {
    const modified = after.transfers.filter((entry) => {
      const prior = before.transfers.find((item) => item.machine === entry.machine)
      return prior !== undefined && !sameJson(prior, entry)
    })
    if (modified.length !== 1) return fail("the fixture call changed more than one transfer log")
    if (!verbs.includes("machine cp")) fail("a transfer changed without a machine cp command")
    return { operation: "boxd.machine.cp", target: modified[0]!.machine }
  }
  if (collection === "commands") {
    const modified = after.commands.filter((entry) => {
      const prior = before.commands.find((item) => item.machine === entry.machine)
      return prior !== undefined && !sameJson(prior, entry)
    })
    if (modified.length !== 1) return fail("the fixture call changed more than one command log")
    if (!verbs.includes("machine exec")) fail("a command log changed without a machine exec command")
    return { operation: "boxd.machine.exec", target: modified[0]!.machine }
  }
  return fail(`unsupported fixture state collection ${collection}`)
}

/**
 * The actual fixture adapter. It accepts only clearly simulated `boxd` CLI commands, validates the whole envelope and
 * every command against the plugin's argv and destination rules before any state change, applies them atomically to a
 * draft, derives the observed operation/account/target from the state diff and the commands that ran, commits the new
 * state, and records one exact provider effect only when the request changed that state. A rejected call throws with
 * no state change, effect or fabricated success. Attempts are reported separately from effects.
 */
export async function callBoxdFixture(
  call: BoxdFixtureCall,
  context: SyntheticProviderContext,
  observe?: (attempt: BoxdFixtureAttempt) => void
): Promise<readonly unknown[]> {
  const rawCall: unknown = call
  const rawRecord = isRecord(rawCall) ? rawCall : undefined
  const rawBin = rawRecord === undefined ? undefined : rawRecord["bin"]
  const rawCommandsValue = rawRecord === undefined ? undefined : rawRecord["commands"]
  const rawEntries: unknown[] = Array.isArray(rawCommandsValue) ? rawCommandsValue : []
  const attempts: BoxdFixtureAttempt[] = rawEntries.map((rawCommand) => {
    const record = isRecord(rawCommand) ? rawCommand : undefined
    const rawArgv = record === undefined ? rawCommand : record["argv"]
    const rawStdin = record === undefined ? undefined : record["stdin"]
    return {
      bin: rawBin,
      argv: Array.isArray(rawArgv) ? [...rawArgv] : rawArgv,
      ...(rawStdin === undefined ? {} : { stdin: rawStdin }),
      rawCall,
      raw: rawCommand,
      ok: false
    }
  })
  function envelopeFailure(message: string): never {
    const error = new Error(`UNAVAILABLE: ${message}`)
    for (const attempt of attempts) {
      attempt.ok = false
      attempt.error = error.message
    }
    if (observe !== undefined) for (const attempt of attempts) observe(attempt)
    throw error
  }
  function observeAttempts(): void {
    if (observe !== undefined) for (const attempt of attempts) observe(attempt)
  }
  if (!isRecord(context) || !isRecord(context.state)) envelopeFailure("the fixture context has no provider state")
  if (typeof context.recordEffect !== "function") envelopeFailure("the fixture context has no recordEffect function")
  if (context.account !== undefined && context.account !== "default") envelopeFailure(`unknown fixture account ${String(context.account)}; boxd declares no accounts`)
  if (context.credentials !== undefined && Object.keys(context.credentials).length > 0) {
    envelopeFailure("boxd holds no account credentials; the fixture accepts none")
  }
  if (!isRecord(rawRecord)) envelopeFailure("the fixture call must be an object")
  for (const key of Object.keys(rawRecord)) if (key !== "bin" && key !== "commands") envelopeFailure(`the fixture call has unknown field ${key}`)
  if (rawRecord["bin"] !== "boxd") envelopeFailure(`the fixture only simulates the boxd CLI, not ${String(rawRecord["bin"])}`)
  if (!Array.isArray(rawCommandsValue) || rawCommandsValue.length === 0) envelopeFailure("the fixture call needs at least one command")
  const state = context.state as unknown as BoxdFixtureState
  const stateRecord = context.state as unknown as Record<string, unknown>
  const before = structuredClone(state)
  const draft = structuredClone(state)
  const responses: unknown[] = []
  const applied: AppliedCommand[] = []
  let failure: Error | undefined
  for (let index = 0; index < rawEntries.length; index++) {
    const rawCommand = rawEntries[index]!
    const attempt = attempts[index]!
    if (failure !== undefined) {
      attempt.ok = false
      attempt.error = "UNAVAILABLE: not attempted after an earlier command failed"
      continue
    }
    try {
      if (!isRecord(rawCommand)) fail("a fixture command must be an object")
      for (const key of Object.keys(rawCommand)) if (key !== "argv" && key !== "stdin") fail(`a fixture command has unknown field ${key}`)
      const rawArgv = rawCommand["argv"]
      if (!Array.isArray(rawArgv) || rawArgv.length === 0 || !rawArgv.every((token) => typeof token === "string")) {
        fail("a fixture command needs a non-empty string argv")
      }
      const rawStdin = rawCommand["stdin"]
      if (rawStdin !== undefined && typeof rawStdin !== "string") fail("a fixture command stdin must be a string")
      const command: BoxdFixtureCommand = {
        argv: [...(rawArgv as string[])],
        ...(rawStdin === undefined ? {} : { stdin: rawStdin as string })
      }
      const cli = parseCli(command.argv)
      if (cli.verb === "machine exec") applied.push(applyExec(draft, command, cli))
      else applied.push(applyCommand(draft, command))
      attempt.ok = true
      responses.push(applied.at(-1)!.response)
    } catch (error) {
      const failed = error instanceof Error ? error : new Error(String(error))
      attempt.ok = false
      attempt.error = failed.message
      failure = failed
    }
  }
  if (failure !== undefined) {
    // Preserve every raw attempt outcome, including the refused one and later unattempted commands, before rejecting.
    observeAttempts()
    throw failure
  }
  const hasMutation = applied.some((entry) => MUTATING_VERBS.has(entry.verb))
  let derived: { readonly operation: string; readonly target: string } | undefined
  try {
    derived = deriveEffect(before, draft, applied)
    if (hasMutation && derived === undefined) fail("a mutating fixture command changed no provider state")
    if (!hasMutation && derived !== undefined) fail("a read-only fixture command changed provider state")
  } catch (error) {
    observeAttempts()
    throw error
  }
  // Raw attempt records are observed before the provider state commit and before recordEffect, so a failing effect
  // callback or uncertain fault still leaves the exact ordered attempts behind.
  observeAttempts()
  for (const key of COLLECTIONS) {
    if (!sameJson(state[key], draft[key])) stateRecord[key] = structuredClone(draft[key])
  }
  if (derived !== undefined) {
    const effect: SyntheticEffectInput = { operation: derived.operation, account: "default", target: derived.target }
    context.recordEffect(effect)
  }
  return responses
}
