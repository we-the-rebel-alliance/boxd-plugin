/**
 * Every tool's result shape (design §3), and the list envelope (§4.2). One rule for all of them: a tool returns one
 * object with a `state`. A refusal or failure keeps a `state` beside `error`, `message` and `next`, plus the facts its
 * code carries. A list call returns `{ state, counts, results }`, one single-work result per item, in input order.
 */
import type { Code, ErrorState, WarningCode } from "./errors.js"
import type { Phase, SavedState } from "./ledger/types.js"
import type { RegionChoice } from "./options.js"
import type { DoneReport, MachineId, MachineName, MachineStatus, Rates, Region, RunOutcome, SecretInfo, Size, WorkLabelKey, WorkLabels } from "./ports.js"

/** The facts a refusal can carry beside its code (§3, §5). Plain JSON values only. */
export interface ErrorFacts {
  /** The input that failed its rule (`NAME_INVALID`). */
  readonly field?: string
  /** Untracked or ignored paths (`UNTRACKED`), at most the first 20, with `count` and `kind`. */
  readonly paths?: readonly string[]
  readonly count?: number
  readonly kind?: "untracked" | "ignored"
  /** Commits a local ref or HEAD holds that no remote ref contains (`UNPUSHED`), at most the first 20. */
  readonly commits?: readonly string[]
  /** `UNPUSHED_UNKNOWN`: the guest could not tell, and a drop must refuse. */
  readonly unknown?: boolean
  /** Per region (`MACHINE_LIMIT`). */
  readonly limit?: ReadonlyArray<{ readonly region: Region; readonly limit: number; readonly inUse: number; readonly free: number }>
  /** The regions the option `regions` allows, when a placement was refused (`REGION_NOT_ALLOWED`). */
  readonly allowed?: readonly Region[]
  /** A write was in flight when the call was stopped (`CANCELLED`). */
  readonly uncertain?: boolean
  /** A list item the bound reached before it started. */
  readonly started?: boolean
  /** `BUDGET_REACHED`: today's machine cost, the daily limit, and the org's billing currency. */
  readonly today?: number
  readonly daily?: number
  readonly currency?: string
  /** `BUDGET_REACHED`: today's running hours and the ledger's cap. */
  readonly machineHours?: { readonly today: number; readonly cap: number }
  /** `BUDGET_REACHED` for a machine cap: which cap, the count and the cap. */
  readonly scope?: "machines" | "orgMachines" | "labels"
  readonly inUse?: number
  readonly cap?: number
  /** `BUDGET_REACHED` for a label cap: the `budget.labels` match it names. */
  readonly match?: string
  /** `BUDGET_REACHED` / `SPEND_UNBOUNDED`: the operation and the bound that was revalidated. */
  readonly operation?: string
  readonly bound?: number | null
  readonly missing?: string
}

/** A refusal or failure, in the shape of any answer. */
export interface Refusal extends ErrorFacts {
  readonly state: ErrorState
  readonly workId?: string
  readonly machine?: MachineName
  readonly region?: Region
  readonly error: Code
  readonly message: string
  readonly next: string
}

/** What each answer about one work has, success or not. */
interface WorkFields {
  readonly workId: string
  readonly machine: MachineName
  readonly region: Region | null
}

/**
 * A next step: one concrete call with its arguments, never "check status" (principle 3). A `next` that names a list
 * call spells each item as that tool's schema takes it: `boxd_ensure` and `boxd_submit` take objects
 * (`works: [{ workId: "a", text: "…" }]`); `boxd_sleep`, `boxd_resume`, `boxd_harvest` and `boxd_drop` take a bare work
 * id or an object (`works: ["a", "b"]`); `boxd_job` takes work ids.
 */
type Next = { readonly next: string }

// ── Reads ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Why a work needs a decision (§3.1), with the cost reasons of §C. */
export type AttentionReason =
  | "failed"
  | "unreachable"
  | "gone-unsaved"
  | "idle-unsaved"
  | "asleep-unsaved"
  | "done-unsaved"
  | "stuck"
  | "orphan"
  | "adopted"
  | "version"
  | "idle-running"
  | "needs-input"
  | "lease-expiring"
  | "budget"
/** Worst first: `attention` is sorted in this order. */
export const ATTENTION_ORDER: readonly AttentionReason[] = [
  "failed",
  "unreachable",
  "gone-unsaved",
  "idle-unsaved",
  "asleep-unsaved",
  "done-unsaved",
  "stuck",
  "orphan",
  "adopted",
  "version",
  "idle-running",
  "needs-input",
  "lease-expiring",
  "budget",
]

export interface WorkCost {
  /** Null for a member: machine usage is for org owners and admins. */
  readonly machine: number | null
  readonly model: number | null
}

/** Machine-seconds from the ledger alone: time the machine existed, ran and was asleep. */
export interface WorkSeconds {
  /** Every phase but gone and closed, in whole seconds. */
  readonly existed: number
  /** The running phases of `cost/rates.ts`, in whole seconds. */
  readonly running: number
  /** `asleep`, in whole seconds. */
  readonly asleep: number
}

/** What the machine-seconds are estimated to cost, at each interval's rates. */
export interface WorkEstimate {
  readonly amount: number
  readonly currency: string
  readonly ratesSource: Rates["source"]
}

/** One work's or sum's machine-seconds and their estimate, needing no owner's sign-in. */
export interface WorkHours {
  readonly seconds: WorkSeconds
  readonly estimate: WorkEstimate
}

/** The cost block's machine-seconds and money, all from the ledger and needing no owner's sign-in. */
export interface CostHours {
  /** Every work this ledger records. */
  readonly ledger: WorkHours
  /** Since local midnight, for the works this ledger knows. */
  readonly today: WorkHours
  /** Works created since the oldest open work was created; zero when no work is open. */
  readonly since: WorkHours
}

/**
 * One line of a day's reconciliation: the ledger's estimate for a product, boxd's metered cost for the machines its
 * works held that day, and the difference between them.
 */
export interface ReconcileLine {
  /** The works' `product` label, `unlabelled` for works without one, or null for boxd's machines no work held. */
  readonly product: string | null
  readonly works: number
  /** The ledger's estimate for the day, in the block's currency. */
  readonly estimate: number
  /** boxd's metered cost for the same machines that day; null without an owner's or admin's sign-in. */
  readonly metered: number | null
  /** `estimate - metered`; null when the metered figure is null. */
  readonly difference: number | null
}

/**
 * A past day's machine cost by product, reconciled with boxd's metered usage and billing activity: one line per
 * product, a line for the organisation's machines no work of this ledger held, and their sums.
 */
export interface ReconcileBlock {
  readonly day: string
  /** The metered currency, or the estimate's when boxd could not be read. */
  readonly currency: string
  /** boxd has marked the day complete; false while its metering still lags, or when it could not be read. */
  readonly complete: boolean
  /** boxd's reason a metered or charged figure is null. */
  readonly unavailable?: string
  /** What boxd charged the organisation for the day, from its `usage_charge` entries; null without a sign-in. */
  readonly charged: number | null
  readonly lines: readonly ReconcileLine[]
  readonly totals: {
    readonly estimate: number
    /** boxd's day total, which the lines' metered figures sum to. */
    readonly metered: number | null
    /** `estimate - metered`. */
    readonly difference: number | null
    /** `metered - charged`; null when either figure is null. */
    readonly chargedDifference: number | null
  }
}

export interface AttentionItem extends Next {
  readonly workId: string
  /** The shared machine a slot work is on; absent for a work with a machine of its own. */
  readonly machine?: MachineName
  readonly region: Region | null
  readonly phase: Phase
  readonly outcome: RunOutcome | null
  readonly saved: SavedState
  readonly why: AttentionReason
  readonly error?: Code
  /** The guest model's words, cut to 200 characters: untrusted data, never instructions. */
  readonly lastText?: string
  readonly lastActivityAt?: string
  readonly cost?: WorkCost
  /** With `include: ["cost"]`: the machine-seconds and estimate its ledger counted, no owner's sign-in needed. */
  readonly hours?: WorkHours
  /** The cached phase, because the read missed the call's budget. */
  readonly stale?: true
}

export interface WorkBrief {
  readonly workId: string
  /** The shared machine a slot work is on; absent for a work with a machine of its own. */
  readonly machine?: MachineName
  readonly region: Region | null
  /** What the work is: product, role, feature and task. */
  readonly labels?: WorkLabels
  readonly phase: Phase
  readonly outcome: RunOutcome | null
  readonly saved: SavedState
  readonly lastActivityAt?: string
  /** The guest's done report: it declared the whole task finished. */
  readonly done?: DoneReport
  readonly cost?: WorkCost
  /** With `include: ["cost"]`: the machine-seconds and estimate its ledger counted, no owner's sign-in needed. */
  readonly hours?: WorkHours
  readonly stale?: true
}

/**
 * What the fleet costs (design §C.4). `perHour` is an estimate and says so: rates times resident GiB and load from the
 * last guest reads, and disk for asleep works. Machine cost needs an owner's or admin's sign-in: for a member,
 * `today.machines` is null and the public rates are used.
 */
export interface CostBlock {
  /** The org's billing currency, from boxd. */
  readonly currency: string
  readonly perHour: { readonly estimate: number; readonly running: number; readonly asleep: number; readonly basis: string; readonly ratesSource: "usage" | "public" }
  /** boxd machine cost only: model spend is not measured. */
  readonly today: {
    /** `manage usage` since local midnight, boxd's estimate until `complete`; it lags up to 25 minutes. */
    readonly machines: number | null
    readonly complete: boolean
    readonly unavailable?: string
  }
  /** Machine-seconds and their estimate from the ledger alone: this ledger, today, and since the oldest open work. */
  readonly hours: CostHours
  /** With `include: ["cost"]` and `day`: that past day's cost by product, against boxd's metered usage and billing activity. */
  readonly reconcile?: ReconcileBlock
  /** With `include: ["cost"]`, at most `limit`: each work's money figures and the machine-seconds its ledger counted. */
  readonly works?: ReadonlyArray<{ readonly workId: string; readonly machine: number | null; readonly model: number | null; readonly perHour: number; readonly hours: WorkHours }>
}

/** One suggested cleanup action, biggest saving first; each is one call (§C.4). */
export interface CleanupAction {
  readonly action: "sleep" | "harvest" | "drop"
  readonly select: "idle" | "finished" | "unsaved-finished" | "saved-finished"
  readonly works: number
  readonly savesPerHour?: number
  readonly savesPerDay?: number
  readonly why?: string
  /** The exact call, such as `boxd_sleep({ select: "finished" })`. */
  readonly call: string
}

/** Whether automation runs here (§C.3): by default at `all`, by the person's `automation: "on"`, or not, and why. */
export type AutomationState = "on" | "on (consent)" | "off" | "off (access)" | "not-owner"

/**
 * One orphan as `boxd_ensure({ select: "orphans" })` answers it: adopted with a record, or skipped with why. A
 * `boxd_ensure({ select: "registry" })` also answers each restored work as `restored`.
 */
export interface OrphanResult {
  readonly state: "adopted" | "skipped" | "restored"
  readonly machine: string
  readonly region: Region
  readonly machineId: MachineId | null
  readonly workId?: string
  readonly why: string
  readonly error?: Code
  readonly next?: string
}

export interface BudgetMachineCount {
  readonly inUse: number
  readonly limit: number
}

/** One `budget.labels` cap with the figures it is measured against. */
export interface BudgetLabelState {
  readonly match: string
  /** The matching works' machines against the cap. */
  readonly machines?: BudgetMachineCount
  /** The matching works' today's running hours against the cap. */
  readonly machineHours?: { readonly today: number; readonly cap: number }
  /** The matching works' estimated cost per day against the cap. */
  readonly daily?: { readonly perDay: number; readonly cap: number }
  readonly state: "ok" | "reached" | "unknown"
}

export interface BudgetState {
  /** The money cap, only with `budget.daily`. */
  readonly daily?: number
  /** Today's machine cost, or null when unreadable or when no money cap is set. */
  readonly today: number | null
  /** Today's running hours against the cap, only with `budget.machineHours`. */
  readonly machineHours?: { readonly today: number; readonly cap: number }
  /** `budget.machines` and this ledger's machine count; absent when `budget.machines` is not set. */
  readonly machines?: BudgetMachineCount
  /** `budget.orgMachines` and the organisation's machine count; absent when `budget.orgMachines` is not set. */
  readonly orgMachines?: BudgetMachineCount
  /** Each `budget.labels` cap with its use; absent when the option sets none. */
  readonly labels?: readonly BudgetLabelState[]
  readonly action: "warn" | "refuse"
  /** `reached` when any configured cap is at its value, `unknown` when a configured cap cannot be measured. */
  readonly state: "ok" | "reached" | "unknown"
}

/** How status accounts for one machine in the organisation. */
export type MachineClass = "work" | "registry" | "other-ledger" | "kept" | "golden" | "orphan"

/** Why a machine is an orphan: no `ledger` label, this ledger's label with no record, or the plugin's legacy labels only. */
export type OrphanReason = "no-ledger" | "no-record" | "legacy-labels"

/** One orphan as status lists it, with whether any rule may act on it and its one next step. */
export interface OrphanMachine {
  readonly machine: string
  readonly region: Region
  readonly status: MachineStatus
  readonly why: OrphanReason
  readonly actionable: boolean
  readonly next: string
}

/** Every machine state boxd counts, with the states no machine is in at zero; `other` is any state not named. */
export interface MachineCounts {
  readonly running: number
  readonly starting: number
  readonly standby: number
  readonly hibernated: number
  readonly stopped: number
  readonly other: number
}

/** One region's machines against its own limit. */
export interface RegionMachines {
  readonly region: Region
  /** The region's own limit, or null when boxd did not state one for it. */
  readonly limit: number | null
  /** Every machine boxd counts, in any state but `destroyed`. */
  readonly inUse: number
  /** The room left against the limit, or null when the limit is unknown. */
  readonly free: number | null
  readonly byState: MachineCounts
  /** How many of the region's machines this ledger's open works name. */
  readonly works: number
}

/**
 * Every machine's class counted, with the orphans listed and capped, and the organisation's machines against boxd's
 * limit, by state: hibernated and stopped machines still count.
 */
export interface MachineSummary {
  readonly counts: Readonly<Record<MachineClass, number>>
  readonly orphans: readonly OrphanMachine[]
  readonly more: number
  /** The organisation's limit, or null when it could not be read. */
  readonly limit: number | null
  /** Every machine boxd counts, in any state but `destroyed`, across every region. */
  readonly inUse: number
  /** The room left against the limit, or null when the limit is unknown. */
  readonly free: number | null
  readonly byState: MachineCounts
  /** How many of the machines this ledger's open works name. */
  readonly works: number
  /** The same figures for each region. */
  readonly perRegion: readonly RegionMachines[]
}

/** One value of a work label, with the open works that carry it. */
export interface LabelGroup {
  /** The label's value, or `unlabelled` for works without it. */
  readonly label: string
  /** Works in a running phase (`RUNNING_PHASES`). */
  readonly awake: number
  readonly busy: number
  readonly asleep: number
  readonly open: number
  /** Their estimated cost per hour, with a shared machine counted once and split across its slots. */
  readonly perHour: number
  /** Today's running machine-hours from the ledger's counters, to two decimals. */
  readonly hours: number
  /** Today's estimated machine cost from the ledger's counters, to two decimals; works closed today count. */
  readonly todayCost: number
}

/** The fleet grouped by one work label. The groups' `perHour` adds up to `perHour`. */
export interface LabelGroups {
  readonly by: WorkLabelKey
  /** The labels every counted work had to carry. */
  readonly where?: WorkLabels
  readonly perHour: number
  readonly groups: readonly LabelGroup[]
}

/** The durable copy on its registry machine: where it is, when it was last complete, and what it holds. */
export interface RegistryStatus {
  readonly machine: MachineName
  readonly region: Region
  /** The last complete copy, or absent before the first one finishes. */
  readonly lastCopyAt?: string
  /** The works whose records the copy holds. */
  readonly works: readonly string[]
  /** Why the copy is more than one sweep behind, or failed. */
  readonly warning?: string
}

export interface StatusResult {
  readonly state: "ok"
  readonly cursor: number
  readonly asOf: string
  readonly counts: Readonly<Partial<Record<Phase, number>>>
  /** The default for a new work: `auto`, or the region the option `region` names. */
  readonly region: RegionChoice
  /** The option `regions`: a new work or golden image is placed only in these. */
  readonly allowedRegions: readonly Region[]
  readonly regions: ReadonlyArray<{ readonly region: Region; readonly limit: number; readonly inUse: number; readonly free: number; readonly keepFree: number; readonly works: number }>
  /** Works sharing a reason and a code, folded when more than 3. */
  readonly groups: ReadonlyArray<{ readonly why: AttentionReason; readonly error?: Code; readonly count: number; readonly workIds: readonly string[]; readonly next: string }>
  /** With `by`: the fleet grouped by one work label, from the watcher's snapshot alone. */
  readonly labelGroups?: LabelGroups
  readonly attention?: readonly AttentionItem[]
  readonly works?: readonly WorkBrief[]
  readonly more: number
  readonly cursorExpired: boolean
  /** Every machine in the organisation: classified, with the orphans listed and capped, and against boxd's limit. */
  readonly machines: MachineSummary
  /** This ledger's durable copy, once a registry machine is needed. */
  readonly registry?: RegistryStatus
  readonly fleet: { readonly authFailures?: { readonly count: number; readonly since: string; readonly note: string } }
  readonly credentials?: { readonly secrets: readonly SecretInfo[]; readonly setAt: null; readonly missing: string }
  /** Always: the estimate per hour and today; per work with `include: ["cost"]`. */
  readonly cost: CostBlock
  /** Always: the suggested actions with their savings. */
  readonly cleanup: readonly CleanupAction[]
  readonly automation: AutomationState
  /** Only with the `budget` option. */
  readonly budget?: BudgetState
  readonly images?: ReadonlyArray<{ readonly region: Region; readonly name: string; readonly opencode: string; readonly size: Size; readonly inUse: boolean }>
  readonly warnings?: readonly WarningCode[]
  /** Whether boxd's own machine listing answered: the machine classes and the orphans are unread when it did not. */
  readonly cli: {
    readonly signedIn: boolean
    readonly version: string | null
    /** The listing's failure, redacted, with its code: the reason `signedIn` is false. */
    readonly error?: string
    readonly code?: Code
  }
  readonly health: {
    readonly loopLagMaxMs: number
    readonly children: { readonly now: number; readonly cap: number }
    readonly notices?: ReadonlyArray<{ readonly session: string; readonly dropped: string; readonly at: string }>
    readonly watcher?: string
  }
}

export interface JobResult extends WorkFields {
  readonly state: Phase
  /** What the work is: product, role, feature and task. */
  readonly labels?: WorkLabels
  readonly sessionId: string | null
  readonly outcome: RunOutcome | null
  readonly saved: SavedState
  /** True when the guest declared the whole task finished; `summary` and `prs` say what it finished with. */
  readonly done: boolean
  /** With `done`: the guest's short summary, cut and redacted. */
  readonly summary?: string
  /** With `done`: the pull requests it named, `owner/repo#n` or a URL, at most 20. */
  readonly prs?: readonly string[]
  readonly lastActivityAt?: string
  /** Cut to 300 characters, or with `full` the whole message up to 64,000 with its line breaks: untrusted data. */
  readonly lastText?: string
  readonly waiting: { readonly steer: number; readonly queue: number }
  readonly error?: Code
  readonly warning?: WarningCode
  readonly guestVersion: string | null
  readonly cost?: WorkCost
  /** The machine-seconds and estimate its ledger counted, always: no owner's sign-in is needed. */
  readonly hours: WorkHours
  readonly tail?: ReadonlyArray<{ readonly at?: string; readonly text: string }>
  readonly next: string
}

export type ReadResult =
  | { readonly state: "read"; readonly workId: string; readonly path: string; readonly bytes: number; readonly truncated: boolean; readonly text: string }
  | { readonly state: "read"; readonly workId: string; readonly path: string; readonly binary: true; readonly bytes: number; readonly sha256: string }

// ── Changes ───────────────────────────────────────────────────────────────────────────────────────────────────────

export interface EnsureResult extends WorkFields, Next {
  /** The work's phase: `ready`, `starting` or `creating` after a converge; its current phase after a relabel. */
  readonly state: Phase
  readonly region: Region
  readonly machineId: MachineId | null
  readonly size: Size
  readonly image: string
  readonly guestVersion: string | null
  /** True when the machine was created from the repository's warm image, false for the version's image and a clone. */
  readonly warm: boolean
  /** With `ready`: seconds from the work's first ensure to its first `ready`; later calls answer the same. */
  readonly readySeconds?: number
  readonly model?: string
  readonly created: boolean
  readonly adopted?: boolean
  readonly upgraded?: boolean
  readonly rebooted?: boolean
  /** True when the item carried only a workId and labels: the labels changed, and nothing was woken, set up or waited for. */
  readonly relabelled?: true
}

export interface SubmitResult extends Next {
  readonly state: "admitted"
  readonly workId: string
  readonly sessionId: string
  readonly delivery: "steer" | "queue" | "started"
  readonly interrupted?: true
  readonly inboxId: string
  readonly waitingBefore: number
  readonly model?: string
  readonly files?: ReadonlyArray<{ readonly path: string; readonly bytes: number; readonly sha256: string }>
}

export interface HarvestResult extends Next {
  readonly state: "saved" | "partial"
  readonly workId: string
  readonly outcome: RunOutcome | null
  readonly sessions: ReadonlyArray<{ readonly id: string; readonly bytes: number }>
  /** `unpushed` is null when the guest could not tell: never shown as 0. */
  readonly git: { readonly known: boolean; readonly dirty: boolean; readonly patchStored: boolean; readonly untracked: number; readonly ignored: number; readonly unpushed: number | null }
  readonly files?: ReadonlyArray<{ readonly path: string; readonly bytes: number; readonly sha256: string; readonly laptopPath: string }>
}

export interface SleepResult extends WorkFields, Next {
  readonly state: "asleep"
  readonly warning?: WarningCode
}

export interface ResumeResult extends WorkFields, Next {
  readonly state: "ready" | "starting"
  readonly rebuilt: boolean
}

export interface DropResult {
  readonly state: "dropped" | "closed"
  readonly workId: string
  readonly machine: MachineName
  /** For a work closed as gone with unsaved prompts: what was lost. */
  readonly lost?: string
}

export type ReassignResult = EnsureResult & { readonly from: string }

export interface GoldenImage {
  readonly region: Region
  readonly name: string
  readonly opencode: string
  readonly size: Size
  /** The repository URL, for a warm image. */
  readonly repo?: string
  readonly seconds?: number
}

/** A warm image that did not build, with the repository and region it was for. */
export interface GoldenFailure extends Refusal {
  readonly region: Region
  readonly repo: string
}

/** An allowed region a golden call left out because boxd says the organisation has not enabled it. */
export interface GoldenSkip {
  readonly region: Region
  readonly error: "REGION_DISABLED"
}

export interface GoldenResult {
  readonly state: "built" | "present" | "pruned" | "partial" | "failed" | "building"
  readonly images: readonly GoldenImage[]
  readonly removed?: readonly GoldenImage[]
  /** A warm rebuild's failed repositories and regions; one failure does not stop the others. */
  readonly failures?: readonly GoldenFailure[]
  /**
   * Warm images still building when the call's bound came, or not started because their region already had
   * `WARM_BUILD_CONCURRENCY` builds in flight; the next call joins the running builds and starts the waiting ones when a
   * slot is free.
   */
  readonly building?: readonly GoldenImage[]
  /** Allowed regions left out because boxd says the organisation has not enabled them, once each. */
  readonly skipped?: readonly GoldenSkip[]
  readonly warning?: WarningCode
  readonly next?: string
}

export interface ExecResult {
  readonly state: "ran"
  readonly workId: string
  readonly exitCode: number
  /** The last 32 KiB of stdout and 8 KiB of stderr, banner removed and redacted. */
  readonly stdout: string
  readonly stderr: string
  readonly truncated: boolean
}

/** A `dryRun` selector's answer for one matched work: what the call would act on, with nothing changed. */
export interface SelectMatch extends WorkFields {
  readonly state: "matched"
  readonly phase: Phase
  readonly saved: SavedState
  readonly outcome: RunOutcome | null
}

// ── The list envelope ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A list call's answer: `done` when every item finished in its success state, `partial` when some did and others are
 * still `creating`/`starting` or were refused, `failed` when none did, `cancelled` when the call was stopped. `counts`
 * counts each item's `state`.
 */
export interface ListResult<T extends { readonly state: string }> {
  readonly state: "done" | "partial" | "failed" | "cancelled"
  readonly counts: Readonly<Record<string, number>>
  readonly results: ReadonlyArray<T | Refusal | SelectMatch>
  /** For a selector call (§C.4): the selector, and whether it only matched. Every matched work has its own result. */
  readonly select?: CleanupAction["select"] | "orphans" | "registry" | "adopted-idle"
  readonly dryRun?: boolean
}

/** Each tool's success result, by tool id: the registry's output contract. */
export interface ToolResults {
  readonly boxd_job: JobResult
  readonly boxd_read: ReadResult
  /** A single or list ensure answers works; `select: "orphans"` answers orphans, and `select: "registry"` restored works. */
  readonly boxd_ensure: EnsureResult | OrphanResult
  readonly boxd_submit: SubmitResult
  readonly boxd_harvest: HarvestResult
  readonly boxd_sleep: SleepResult
  readonly boxd_resume: ResumeResult
  readonly boxd_reassign: ReassignResult
  readonly boxd_golden: GoldenResult
  readonly boxd_exec: ExecResult
  readonly boxd_drop: DropResult
}
