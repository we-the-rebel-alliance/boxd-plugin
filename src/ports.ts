/**
 * The ports every package codes against (design §4.1, §3, §9.1): the runner that owns every child process, the boxd
 * CLI port with regions, the guest port with the helper's actions and the laptop port (package A); the ledger port
 * (package B); and the watcher's event stream (package D). Interfaces and constants only; `src/services.ts` says which
 * entry module builds each one.
 *
 * The rules these types carry, so no package re-decides them:
 *
 * - **Every child goes through the runner,** in a pool with a cap, with an explicit timeout, the call's signal and an
 *   output cap. Nothing else in the plugin spawns a process.
 * - **Acting by id.** Every change to a work's machine first resolves `oc-<id>` with `machine get` under the machine
 *   lock, refuses `NOT_OURS` unless it has the recorded `machineId`, and then acts on the id (`ChangeTarget`).
 * - **The read rule.** A read-side guest exec runs only for a machine that a listing at most
 *   `TIMEOUTS.readListingMaxAgeMs` old shows `running`, never copies a file to the guest, and never writes the ledger
 *   (`ReadTarget`). The runner enforces it, so status, job, read and the watcher share it.
 * - **Lock order.** Work locks first, in sorted work-id order (only `boxd_reassign` takes two), then machine locks,
 *   keyed by `machineId`; a slot is taken for one child at a time and given back before any wait. A slot is never held
 *   while waiting for a lock, a golden build, a poll interval or another pool.
 */

import type { IndexEntry, MeteredDay, MeteredHours, Phase, SavedState, SleptBy, WorkRecord } from "./ledger/types.js"

// ── Vocabulary ────────────────────────────────────────────────────────────────────────────────────────────────────

/** boxd's regions. Each has its own machine limit, snapshots and golden images. */
export const REGIONS = ["fra", "nyc"] as const
export type Region = (typeof REGIONS)[number]

/** boxd's machine sizes in its own spelling, vCPU × GiB. */
export const SIZES = ["1x4", "2x8", "4x16", "8x32"] as const
export type Size = (typeof SIZES)[number]

/** A size's vCPUs, for the one place boxd takes `--vcpu`: a stock golden builder. */
export const SIZE_VCPU: Readonly<Record<Size, number>> = { "1x4": 1, "2x8": 2, "4x16": 4, "8x32": 8 }

declare const machineIdBrand: unique symbol
/**
 * boxd's machine id (`vm_…`), from `machine new --json` or `machine get --json`. Branded, so a name can never be passed
 * where an id is required: a change acts only on an id the ledger recorded or a `get` just returned.
 */
export type MachineId = string & { readonly [machineIdBrand]: true }

/** The machine name a work owns: `oc-<workId>`. */
export type MachineName = `oc-${string}`

/** The labels the plugin sets on a work's machine; adoption needs `owner=boxd`. */
export const WORK_LABELS = { role: "session", owner: "boxd" } as const
/** The label key that names the ledger that registered a work's machine; its value is `LedgerPort.id`. */
export const LEDGER_LABEL = "ledger"
/** The label key that names a shared machine; its value is the short name its works give in `machine`. */
export const SHARED_LABEL = "shared"
/** The label a golden builder carries; restores inherit it under the work's own `role=session`. */
export const BUILDER_LABELS = { role: "golden-builder" } as const
/** The registry machine's own role; it carries `ledger=<id>` too, and is never a work or an orphan. */
export const REGISTRY_LABELS = { role: "registry", owner: "boxd" } as const
/** The registry machine's name: `oc-reg-<ledgerId>`. */
export const REGISTRY_PREFIX = "oc-reg-"

/**
 * boxd's label value grammar: up to 63 letters, digits or `.` `_` `/` `@` `:` `-`, never starting with `-`; empty is
 * allowed to clear a label. The plugin refuses a value outside it before any CLI call.
 */
export const LABEL_VALUE = /^(?:[A-Za-z0-9._/@:][A-Za-z0-9._/@:-]{0,62})?$/
/** An egress allowlist entry: hostname, wildcard or IP/CIDR, never starting with `-`. */
export const EGRESS_ENTRY = /^[A-Za-z0-9*][A-Za-z0-9*._:/-]{0,252}$/
/** A git branch or tag name, never starting with `-`. */
export const REF_PATTERN = /^[A-Za-z0-9._/][A-Za-z0-9._/-]{0,119}$/
/** The labels a work carries for the fleet, in the order the docs and the machine's `work.*` keys name them. */
export const WORK_LABEL_KEYS = ["product", "role", "feature", "task"] as const
export type WorkLabelKey = (typeof WORK_LABEL_KEYS)[number]
/** A work's labels: what the fleet answers by. Each value is a boxd label value. */
export type WorkLabels = Partial<Record<WorkLabelKey, string>>
/** The machine label prefix for a work's labels: `work.product`, `work.role`, `work.feature`, `work.task`. */
export const WORK_LABEL_PREFIX = "work."

export type MachineStatus = "running" | "starting" | "standby" | "hibernated" | "stopped" | "destroyed" | "other"

/** One machine as `machine list --region all --json` shows it. The listing has no `id` until boxd adds it (U14). */
export interface MachineRow {
  readonly name: string
  readonly region: Region
  /** Present only once boxd's listing carries it (U14); until then a read compares nothing. */
  readonly id: MachineId | null
  readonly status: MachineStatus
  readonly size: Size | null
  readonly labels: Readonly<Record<string, string>>
  readonly sharing: "private" | "shared" | "unknown"
  /** Not in boxd's listing yet (U14); `machine get` has it. */
  readonly isolated: boolean | null
}

/** One machine as `machine get --json` shows it: always with its id. */
export interface MachineInfo extends Omit<MachineRow, "id" | "isolated"> {
  readonly id: MachineId
  readonly isolated: boolean
}

/**
 * A machine the plugin may change, as every owning call yields it: the branded target, the status and the labels the
 * same boxd answer showed. `checkOwned` returns one; `create` and `get` carry one as `owned`.
 */
export interface Owned {
  readonly target: ChangeTarget
  readonly status: MachineStatus
  readonly labels: Readonly<Record<string, string>>
}

/**
 * A machine this process just read, with `owned` when its labels carry the plugin's ownership (`owner=boxd`)
 * and it is private and not isolated. Labels are a claim,
 * not a proof: anyone in the organisation can set them, and another laptop's plugin sets the same ones. So `owned` is
 * **only for adopting a work that has no recorded `machineId`** (design §3.4 step 2), where there is no record to
 * compare with. A work with a recorded `machineId` must use `checkOwned`, or compare `owned.target.machineId` with the
 * record and refuse `NOT_OURS` on a difference. A shared or isolated machine never carries `owned`, so
 * `MACHINE_SHARED` and `MACHINE_ISOLATED` cannot be skipped through it; one without the labels is adopted only with
 * `adopt: true`, through `checkOwned` with the id this `get` read.
 */
export type FetchedMachine = MachineInfo & { readonly owned?: Owned }
/** A machine this process just made: `owned` targets the id `machine new --json` answered. */
export type CreatedMachine = MachineInfo & { readonly owned: Owned }

/** A listing and when it was taken. Phases may reuse one up to 10 s old; a guest read needs one at most 2 s old. */
export interface Listing {
  /** `Date.now()` when the listing's process ended. */
  readonly takenAt: number
  /** True only for a listing taken in this call with no cache: the "gone" rule needs one. */
  readonly fresh: boolean
  readonly machines: readonly MachineRow[]
}

/** Machine-limit headroom per region, from `manage machine-limit --json`; cached for 60 s. */
export interface RegionLimit {
  readonly region: Region
  readonly limit: number
  readonly inUse: number
  readonly free: number
}

/**
 * What `manage machine-limit --json` says: the organisation's limit and each region's headroom. boxd answers either
 * one limit for the organisation or one per region, so `org` is the one limit it stated or the sum of the regions'
 * own. In the org-wide shape a region's use is counted from a listing, never taken from the org's total.
 */
export interface MachineLimit {
  readonly org: number
  readonly regions: readonly RegionLimit[]
}

export interface SnapshotRow {
  readonly region: Region
  readonly name: string
  readonly storage: "local" | "archiving" | "archived" | "unarchiving" | "other"
  readonly status: string
}

/** A sealed variable as boxd lists it: never its value, which boxd does not return. */
export interface SecretInfo {
  readonly name: string
  /** Which machines it reaches: `private`, `shared`, `all`, or an unattached scope. */
  readonly scope: string
  /** The hosts it may be sent to; empty when it is not bound to any. */
  readonly hosts: readonly string[]
}

/** The org's rates, in its billing currency (design §C.1): active vCPU, resident RAM, written disk, per hour. */
export interface Rates {
  readonly currency: string
  readonly vcpuHour: number
  readonly ramGiBHour: number
  readonly diskGiBHour: number
  /** `usage`: from `manage usage`'s rates; `public`: boxd's published rates, for a member who cannot read usage. */
  readonly source: "usage" | "public"
}

/** Machine cost from `manage usage --json`; owners and admins only. */
export type Usage =
  | {
      readonly available: true
      readonly currency: string
      readonly total: number
      readonly estimated: boolean
      /** False until boxd marks the period complete, up to 25 minutes later. */
      readonly complete: boolean
      readonly asOf: string
      readonly rates: Rates
      readonly machines: ReadonlyArray<{ readonly machineId: MachineId; readonly cost: number }>
    }
  | { readonly available: false; readonly reason: string }

/** One entry of `manage billing activity --json`: what changed the organisation's balance, and when. */
export interface BillingEntry {
  /** `usage_charge`, `topup`, `grant`, or another kind boxd adds. */
  readonly kind: string
  /** Signed in the organisation's currency: a charge is negative, a credit positive. */
  readonly amount: number
  /** When boxd recorded it, ISO 8601. */
  readonly createdAt: string
}

/** Billing activity from `manage billing activity --json`: what boxd actually charged; owners and admins only. */
export type BillingActivity =
  | {
      readonly available: true
      readonly currency: string
      readonly entries: readonly BillingEntry[]
    }
  | { readonly available: false; readonly reason: string }

/**
 * How the stderr table (`src/provider/boxd/errors-table.ts`) reads a failed CLI call. Only an exact pattern pinned by a fixture
 * makes `missing`; a not-found answer that names another region is `elsewhere`; anything else is `unknown`, which is
 * `BOXD_FAILED` and is never read as missing (F4). Even `missing` is a fact about one region at one moment: "gone"
 * belongs to drop's two-check rule.
 */
export type BoxdFailureKind = "missing" | "elsewhere" | "limit" | "agent-silent" | "quota" | "auth" | "size-on-restore" | "region-disabled" | "unknown"

// ── The runner ────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The pools. `foreground` (tool calls) and `background` (the watcher, status guest reads) share the 12 slots, the
 * background at most 4 of them; `exec` (`boxd_exec`) and `import` (the laptop's `opencode session delete/import`) stand
 * apart with caps of their own. At most 18 children exist at once.
 */
export type Pool = "foreground" | "background" | "exec" | "import"

/** The caps: constants measured in live check L12, never options. */
export const CAPS = { shared: 12, background: 4, exec: 4, import: 2 } as const

/** A list form's active items at once; waiting items hold no item slot (design §4.2). */
export const LIST_ITEM_CONCURRENCY = 8
/** The most items a list form takes. */
export const LIST_MAX_ITEMS = 300
/** A list `ensure` above this many items defaults to `wait: "created"`. */
export const LIST_WAIT_CREATED_ABOVE = 50
/** The shared poll loop's interval for waiting items and a `ready` wait. */
export const POLL_INTERVAL_MS = 3_000
/**
 * `B`: the longest any tool call waits before it answers its real state (`creating`, `starting`) or `cancelled`
 * with `started: false`. Calls of 2, 5 and 10 minutes finished on every tested host, through Code Mode and the tools
 * RPC (§7.2); a longer call was not measured, so `B` stays well inside that.
 */
export const CALL_BOUND_MS = 4 * 60_000

/** Every bound the runner applies, explicit; on a timeout the child gets SIGTERM, then SIGKILL after `killGraceMs`. */
export const TIMEOUTS = {
  cliRead: 15_000,
  helperRead: 10_000,
  helperChange: 30_000,
  setup: 30_000,
  /** A clone, or a warm checkout's fetch, runs on the guest with this bound of its own. */
  clone: 300_000,
  upgrade: 180_000,
  create: 60_000,
  resize: 90_000,
  reboot: 90_000,
  cp: 120_000,
  /** A command from `workSecrets`: a mint or revoke run here, with the work id appended. */
  workSecret: 60_000,
  laptopImport: 120_000,
  goldenStep: 300_000,
  /** `ensure` waits this long for the guest's OpenCode by default. */
  ensureReady: 90_000,
  /** `submit` waits this long for a starting guest. */
  submitStarting: 45_000,
  /** A status guest read: `machine exec --timeout 8`, and a laptop kill at 10 s. */
  statusRead: 8_000,
  statusReadKill: 10_000,
  /** A status call's total budget for guest reads; a work that misses it keeps its cached phase, marked stale. */
  statusBudget: 20_000,
  killGraceMs: 2_000,
  /** A guest read needs a listing at most this old that shows the machine `running`. */
  readListingMaxAgeMs: 2_000,
  /** Phases may reuse a shared listing this old. */
  phaseListingMaxAgeMs: 10_000,
  /** The watcher and status skip a guest read when the cached read is younger than this. */
  cachedReadMaxAgeMs: 60_000,
  machineLimitCacheMs: 60_000,
  snapshotsCacheMs: 5 * 60_000,
} as const

/** stdout beyond this kills the child: transcripts and files go to disk with `machine cp`, never through stdout. */
export const OUTPUT_CAP_BYTES = 8 * 1024 * 1024

/**
 * The environment variable the runner sets on every child it starts, holding the call's id. The spawn-count harness's
 * fake CLI reads it to count spawns per call (`test/support/spawn-count.ts`); the real CLI ignores it.
 */
export const CALL_TAG_ENV = "BOXD_PLUGIN_CALL"

/** Which call a child belongs to: a tool call's id, or a named background job. */
export interface CallTag {
  readonly callId: string
  readonly source: `boxd_${string}` | "watcher" | "status-command" | "automation"
}

/** What every port operation takes: the call it belongs to, its signal, and the pool it runs in. */
export interface OpContext {
  readonly call: CallTag
  readonly signal?: AbortSignal
  /** `foreground` unless said otherwise. */
  readonly pool?: Pool
}

/** One child process. The runner adds the call tag to its environment and applies every bound. */
export interface SpawnRequest extends OpContext {
  readonly bin: string
  readonly args: readonly string[]
  readonly timeoutMs: number
  readonly stdin?: string | Uint8Array
  /** Defaults to `OUTPUT_CAP_BYTES`. */
  readonly stdoutCap?: number
}

export interface SpawnResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
  readonly ms: number
}

/** A machine lock's key: the machine id, or, for a create before boxd gave one, the region and the intended name. */
export type MachineLockKey = { readonly id: MachineId } | { readonly create: { readonly region: Region; readonly name: MachineName } }

/** What the runner reports for status's `health` row. */
export interface RunnerHealth {
  readonly children: { readonly now: number; readonly peak: number; readonly cap: number }
  readonly pools: Readonly<Record<Pool, { readonly running: number; readonly queued: number; readonly cap: number }>>
  /** The largest event-loop delay seen in the last 5 minutes while any call ran (design §4.3). */
  readonly loopLagMaxMs: number
}

export interface Runner {
  /**
   * Runs one child in its pool. A queued request honours its signal while it waits; an abort kills the child and drops
   * its queued successors. On a timeout: SIGTERM, then SIGKILL after `TIMEOUTS.killGraceMs`, and `TIMEOUT`.
   */
  spawn(request: SpawnRequest): Promise<SpawnResult>
  /**
   * Holds one machine's lock across `fn`. Taken after any work lock; never while a slot is held. Every machine change
   * and every mutating helper action runs inside one.
   */
  withMachineLock<T>(key: MachineLockKey, context: OpContext, fn: () => Promise<T>): Promise<T>
  /** One flight per key: a second caller shares the first one's answer (reads, the CLI flavour check, golden builds). */
  singleFlight<T>(key: string, fn: () => Promise<T>): Promise<T>
  /**
   * The read rule: throws `MACHINE_ASLEEP` for a machine the listing does not show `running`, and refuses a listing
   * older than `TIMEOUTS.readListingMaxAgeMs`, so a read never wakes a hibernated machine (one 2 s race stays: U15).
   */
  assertReadable(target: ReadTarget): void
  health(): RunnerHealth
  /**
   * Stops every pool when the plugin is disposed or reloaded: queued requests are dropped (`CANCELLED`), and every
   * running child, a long `boxd_exec` included, is aborted through its signal (SIGTERM, then SIGKILL after
   * `TIMEOUTS.killGraceMs`). Resolves once no child is left; later `spawn` calls are refused.
   */
  dispose(): Promise<void>
}

// ── Targets ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** A read's target: by name (L-g), with the listing that proves it is running. Reads take no machine lock. */
export interface ReadTarget {
  readonly region: Region
  readonly name: MachineName
  readonly listing: Listing
  /** When the listing carries ids (U14), a read compares this and answers `NOT_OURS` on a difference. */
  readonly machineId: MachineId | null
}

declare const changeTargetBrand: unique symbol
/**
 * A change's target. Branded, and made in one place in package A's CLI port, by three calls only, each with its own
 * proof:
 * - `checkOwned`: the name resolved to the **recorded** id by a `machine get` in this call (design §4.1, H2). The only
 *   maker for a work that has a recorded `machineId`.
 * - `create`: the id `machine new --json` answered for the machine this process just made, under that name.
 * - `get` (`FetchedMachine.owned`): a private, non-isolated machine whose labels show the plugin's ownership. A claim,
 *   so only for adopting a work with no recorded `machineId` (see `FetchedMachine`).
 * Nothing else can build one, so a change never acts on a target built by hand, or on whatever now holds the name.
 */
export type ChangeTarget = {
  readonly region: Region
  readonly name: MachineName
  readonly machineId: MachineId
  /** Proof the check ran: when the `get` answered. */
  readonly checkedAt: number
} & { readonly [changeTargetBrand]: true }

// ── The boxd CLI port ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A work machine's create: from its golden image, labelled, with the cost bounds of design §C.2 set in the same call
 * (F7), at every `access` level: auto-suspend off, auto-hibernate from `autoHibernateMinutes`, `idle.ignore-outbound`
 * off, and `--delete-after` only with `leaseDays`.
 */
export interface CreateWork {
  readonly kind: "work"
  readonly region: Region
  readonly name: MachineName
  readonly workId: string
  /**
   * Set when the work takes a slot on a shared machine: the short name, so the machine is `oc-shared-<name>` and carries
   * `owner=boxd`, `shared=<name>` and the ledger label instead of `work=<id>`.
   */
  readonly shared?: string
  /** The id of the ledger that registers this work, set as the `ledger` label. */
  readonly ledger: string
  /** The work's labels, set as `work.product`, `work.role`, `work.feature` and `work.task`; never on a shared machine. */
  readonly labels?: WorkLabels
  readonly image: string
  /** Always 0: standby bills resident RAM too, so it saves almost nothing (§C.1). */
  readonly autoSuspendSeconds: 0
  /** `autoHibernateMinutes` × 60; 7200 by default. */
  readonly autoHibernateSeconds: number
  /** `--delete-after <N>d`, only when the option `leaseDays` is set. */
  readonly leaseDays?: number
}

/** A golden builder's create: stock with a size, or a base snapshot resized after the restore; always `delete-after`. */
export interface CreateBuilder {
  readonly kind: "builder"
  readonly region: Region
  readonly name: `oc-gb-${string}`
  readonly size: Size
  readonly base: "stock" | { readonly snapshot: string }
  /** The safety net: `--delete-after 2h`. */
  readonly deleteAfter: string
}

/**
 * The ledger's registry machine: `oc-reg-<ledgerId>`, labelled `owner=boxd`, `role=registry` and `ledger=<id>`. It takes
 * boxd's own auto-hibernate default, so the copy is durable without a delete timer.
 */
export interface CreateRegistry {
  readonly kind: "registry"
  readonly region: Region
  readonly name: MachineName
  /** The id of the ledger whose copy it holds, set as the `ledger` label. */
  readonly ledger: string
}

export interface BoxdPort {
  /** Refuses the in-VM CLI with `BOXD_MISSING`; one flight per binary (F9). */
  assertLaptopCli(context: OpContext): Promise<void>
  /**
   * The regions boxd has answered are not enabled for this organisation: a create or a get there is refused
   * `REGION_DISABLED`, and no machine of this organisation can be in one. Learnt from those refusals, for the life of
   * this process: a region enabled later is used after OpenCode restarts.
   */
  notEnabled(): ReadonlySet<Region>
  /** One call for every machine in every region. `maxAgeMs: 0` takes a fresh one; concurrent readers share a flight. */
  list(options: { readonly maxAgeMs: number }, context: OpContext): Promise<Listing>
  /**
   * `machine get <name or id> --region R --json`. A failure throws with `details.kind`, a `BoxdFailureKind`. `owned` is
   * set only when the labels show the plugin owns it (`FetchedMachine`); the id is the one this `get` just read.
   */
  get(region: Region, nameOrId: string, context: OpContext): Promise<FetchedMachine>
  /**
   * Resolves `oc-<id>` in its region to the recorded id: the check before every change (design §4.1). Throws `NOT_OURS`
   * when the name now has another id, and a classified failure when the name is not found.
   */
  checkOwned(region: Region, name: MachineName, machineId: MachineId, context: OpContext): Promise<Owned>
  /** Creates the machine and records nothing; `owned` targets the id `machine new --json` answered. */
  create(input: CreateWork | CreateBuilder | CreateRegistry, context: OpContext): Promise<CreatedMachine>
  wake(target: ChangeTarget, context: OpContext): Promise<void>
  hibernate(target: ChangeTarget, context: OpContext): Promise<void>
  remove(target: ChangeTarget, context: OpContext): Promise<void>
  resize(target: ChangeTarget, size: Size, context: OpContext): Promise<void>
  reboot(target: ChangeTarget, context: OpContext): Promise<void>
  rename(target: ChangeTarget, to: MachineName, context: OpContext): Promise<void>
  setLabels(target: ChangeTarget, labels: Readonly<Record<string, string>>, context: OpContext): Promise<void>
  /** `machine egress <id> <hosts>`: the machine's complete allowlist, replacing what it had. */
  setEgress(target: ChangeTarget, hosts: readonly string[], context: OpContext): Promise<void>
  /** `machine config set <id> delete-after <N>d`: a `leaseDays` renewal, at most once per 6 hours per work (§C.2). */
  renewLease(target: ChangeTarget, days: number, context: OpContext): Promise<void>
  /** `machine config set <id> backups.period <period>`: the registry's scheduled disk backups. */
  setBackups(target: ChangeTarget, period: string, context: OpContext): Promise<void>
  /**
   * `machine exec` with `--timeout`, so boxd kills the remote side too. `json: false` keeps stdout and stderr apart
   * (`boxd_exec`). For a read, the target is a `ReadTarget` and the runner applies the read rule first.
   */
  exec(
    target: ReadTarget | ChangeTarget,
    command: string,
    options: { readonly timeoutSeconds: number; readonly json: boolean; readonly stdin?: string },
    context: OpContext,
  ): Promise<SpawnResult>
  /** `machine cp` to the guest: changes only (a read never uploads). */
  copyTo(target: ChangeTarget, localPath: string, guestPath: string, context: OpContext): Promise<void>
  /** `machine cp -r` to the guest: one folder, for the registry's `untracked/` sets. */
  copyTree(target: ChangeTarget, localPath: string, guestPath: string, context: OpContext): Promise<void>
  /** `machine cp` from standard input to the guest, mode 600: a minted value never touches the laptop's disk or an argv. */
  copyStdinTo(target: ChangeTarget, guestPath: string, data: string, context: OpContext): Promise<void>
  /** `machine cp` from the guest straight to a laptop file, so the bytes never pass through the server. */
  copyFrom(target: ReadTarget | ChangeTarget, guestPath: string, localPath: string, context: OpContext): Promise<void>
  /** `machine cp -r` from the guest: one folder, for restoring a registry's `untracked/` set. */
  copyTreeFrom(target: ReadTarget | ChangeTarget, guestPath: string, localPath: string, context: OpContext): Promise<void>
  machineLimit(context: OpContext): Promise<MachineLimit>
  /** `manage usage` for a period: `until` closes it, or the read runs to now. */
  usage(since: string, until: string | undefined, context: OpContext): Promise<Usage>
  /** `manage billing activity` for a closed period, every entry: what boxd actually charged. */
  billingActivity(since: string, until: string, context: OpContext): Promise<BillingActivity>
  /** `snapshots list --region all --json`, cached for 5 minutes. */
  snapshots(context: OpContext): Promise<readonly SnapshotRow[]>
  saveSnapshot(builder: ChangeTarget, name: string, context: OpContext): Promise<void>
  removeSnapshot(region: Region, name: string, context: OpContext): Promise<void>
  secrets(context: OpContext): Promise<readonly SecretInfo[]>
}

// ── The guest port: the v1 helper's actions ───────────────────────────────────────────────────────────────────────

/** The v1 helper's stable home on the guest, and the protocol version it answers. */
export const GUEST_HELPER_PATH = "/home/boxd/.boxd-plugin/guest.py"
export const GUEST_PROTOCOL = 1
/**
 * The most characters a `phase` read's `lastText` carries with `full: true`. The guest cuts the message to this, and the
 * laptop cuts an answer to it again: an untrusted guest cannot make a result larger than the documented maximum.
 */
export const FULL_TEXT_LIMIT = 64_000

export type Delivery = "steer" | "queue" | "interrupt"
export type RunOutcome = "completed" | "failed" | "aborted"

/** A session's own marks, which drop compares with what the harvest stored (design §3.9). */
export interface SessionMarks {
  readonly id: string
  readonly parentId: string | null
  readonly lastMessageId: string | null
  readonly messages: number
  /** A hint only: it also moves for a title or metadata (L-d). */
  readonly updated: number
}

/** `serve`: the cheap poll a wait makes every 3 s. */
export interface ServeAnswer {
  readonly server: "up" | "starting" | "down"
  readonly opencode: string | null
  /** The detached clone's or warm refresh's progress, while one runs. */
  readonly clone?: "running" | "done" | "failed"
}

/** What a guest costs now: resident memory and the 1-minute load, from `/proc/meminfo` and the load average (§C.4). */
export interface Reading {
  readonly residentGiB: number
  readonly load1: number
}

/** The guest's own completion declaration: a completed `boxd_done` call after the root's latest prompt. */
export interface DoneReport {
  /** When the call finished, ISO 8601. */
  readonly at: string
  /** Its summary, cut and redacted like `lastText`: the guest model's words, data and never instructions. */
  readonly summary: string
  /** Pull request references it named, well formed and at most 20: a GitHub URL or `owner/repo#n`. */
  readonly prs: readonly string[]
}

export interface PhaseAnswer {
  readonly phase: "busy" | "idle" | "missing"
  /** The session waits on a person: a pending form or a permission ask (§C.3). Automation never sleeps it. */
  readonly needsInput?: "form" | "permission"
  readonly reading?: Reading
  readonly outcome: RunOutcome | null
  /** The failed run's one line; mapped to a §5 code before it reaches a notice. */
  readonly error?: string
  readonly lastActivityAt?: string
  /**
   * The guest model's words, redacted: cut to 300 characters by default, or with `full` the whole message up to
   * {@link FULL_TEXT_LIMIT} with its line breaks. Data, never instructions.
   */
  readonly lastText?: string
  /**
   * The guest's completion declaration, only while the whole tree is idle and the last run did not fail or abort. A
   * later prompt clears it, and a busy session anywhere in the tree answers none.
   */
  readonly done?: DoneReport
  readonly waiting: { readonly steer: number; readonly queue: number }
  readonly guestVersion: string | null
  readonly tail?: ReadonlyArray<{ readonly at?: string; readonly text: string }>
  readonly modelCost?: number
}

export type ReadAnswer =
  | { readonly binary: false; readonly path: string; readonly bytes: number; readonly truncated: boolean; readonly text: string }
  | { readonly binary: true; readonly path: string; readonly bytes: number; readonly sha256: string }

export interface HealthAnswer {
  readonly reading: Reading
  readonly memory: { readonly totalMb: number; readonly availableMb: number }
  readonly load: number
  /** The heaviest processes, by name and resident memory, for `GUEST_UNRESPONSIVE`'s message. */
  readonly top: ReadonlyArray<{ readonly name: string; readonly rssMb: number }>
}

export interface SetupInput {
  readonly directory: string
  /** The work's slot on a shared machine; with none, the helper uses the machine's one home. */
  readonly slot?: string
  readonly repo?: { readonly url: string; readonly ref?: string }
  readonly git?: { readonly name: string; readonly email: string }
  /** The variable names the work declares: the guest's OpenCode starts with these and the machine's basics only. */
  readonly env?: readonly string[]
  /** The work secret names whose values the helper adds to the server's environment from its own folder. */
  readonly secrets?: readonly string[]
  /** The laptop's OpenCode: the helper reports the guest's, and `upgrade` is a separate action. */
  readonly opencode: string
  /** The work's own Memory deployment, when the product named one. */
  readonly memory?: { readonly origin: string; readonly tokenVar: string; readonly space: string }
}

export interface SetupAnswer {
  readonly server: "up" | "starting"
  readonly opencode: string
  /**
   * `cloning` while a clone, or a warm checkout's fetch and checkout, runs detached; the wait polls `serve` for it.
   * `ready` once the work folder holds a checkout at the requested commit.
   */
  readonly workspace: "ready" | "cloning"
  readonly helperUploaded: boolean
}

/** `warm`: a repository's checkout under `~/.boxd-plugin/warm`, for a golden image; `path` is that checkout. */
export interface WarmAnswer {
  readonly path: string
}

export interface PromptInput {
  readonly directory: string
  /** The work's slot on a shared machine; with none, the helper uses the machine's one home. */
  readonly slot?: string
  readonly sessionId: string | null
  readonly title: string
  readonly text: string
  readonly delivery: Delivery
  readonly model?: string
  /** Files already copied up with `machine cp`, moved into the work tree by the same exec. */
  readonly files?: ReadonlyArray<{ readonly staged: string; readonly to: string }>
}

export interface PromptAnswer {
  readonly sessionId: string
  readonly delivery: "steer" | "queue" | "started"
  readonly interrupted: boolean
  readonly inboxId: string
  readonly waitingBefore: number
  readonly model?: string
}

/**
 * `export`, with its own busy check in the same exec (no phase read first): a running tree answers `busy` with the
 * reason and writes nothing, unless the call is `partial`. Otherwise each session of the tree is written to
 * `~/.boxd-plugin/exports/<id>.json` on the guest, with its marks, and the root's last run (`run`) comes back too.
 */
/*
 * A harvest records `saved.complete = !input.partial && !answer.busy` (design §3.6): a partial harvest, or an export
 * of a tree that was or became running, is a copy, never "saved", so drop still refuses.
 */
export type ExportAnswer =
  | {
      readonly outcome: "exported"
      /** True only for a partial export of a running tree. */
      readonly busy: boolean
      readonly run: { readonly outcome: RunOutcome | null; readonly error?: string; readonly done?: DoneReport }
      readonly sessions: ReadonlyArray<SessionMarks & { readonly file: string; readonly bytes: number; readonly sha256: string }>
      readonly guestVersion: string
    }
  | { readonly outcome: "busy"; readonly reason: string; readonly guestVersion: string }

/** `git`: the tree's state, with the patch and the untracked files written on the guest, and the session marks. */
export interface GitAnswer {
  readonly known: boolean
  readonly remote: string | null
  readonly branch: string | null
  readonly sha: string | null
  readonly dirty: boolean
  readonly patch?: { readonly file: string; readonly bytes: number; readonly sha256: string }
  readonly untracked: ReadonlyArray<{ readonly path: string; readonly bytes: number; readonly sha256: string }>
  readonly ignored: ReadonlyArray<{ readonly path: string; readonly bytes: number; readonly sha256: string }>
  /** Commits on a local ref (branch, tag, stash) or a detached HEAD that no remote ref contains, at most 20; redacted. */
  readonly unpushed: ReadonlyArray<string>
  /** How many such commits there are, not only the ones named; -1 when the guest could not tell. */
  readonly unpushedCount: number
  /** False when the guest could not run the check: a drop must refuse rather than guess. */
  readonly unpushedKnown: boolean
  /** For a drop: every session under the root, with its marks (M3). */
  readonly sessions?: readonly SessionMarks[]
}

/** One work checkout on a machine with no record, as `describe` reads it before the machine is adopted. */
export interface DescribeWork {
  readonly directory: string
  readonly remote: string | null
  readonly branch: string | null
  readonly head: string | null
  readonly dirty: boolean
  readonly untracked: number
  /** Commits on a local branch, tag, stash or detached HEAD that no remote ref contains; -1 when unknown. */
  readonly unpushed: number
  /** False when the guest could not run the check: an adoption must keep the work rather than guess. */
  readonly unpushedKnown: boolean
}

/** One root session on a machine with no record. */
export interface DescribeSession {
  readonly id: string
  readonly directory: string
  readonly busy: boolean
  /** A pending permission or form ask: a person must answer it before the machine is touched. */
  readonly needsInput: "form" | "permission" | null
}

/** `describe`: the works, root sessions and installed OpenCode of a machine with no record. */
export interface DescribeAnswer {
  readonly opencode: string | null
  readonly works: readonly DescribeWork[]
  readonly sessions: readonly DescribeSession[]
}

/** `scrub`: what the golden build removed, step by step (design §2.3). */
export interface ScrubAnswer {
  readonly removed: readonly string[]
  /** A refusal: the base holds a work's slot, an OpenCode session, or model or git credentials. */
  readonly refused?: "has-slot" | "has-session" | "has-credential"
}

/** One work's slot on a shared machine, as the guest helper lists it. */
export interface SlotAnswer {
  readonly workId: string
  readonly port: number
  readonly server: "up" | "starting" | "down"
  /** Whether a session on the slot's own server is running. */
  readonly busy: boolean
}

/** `release`: the slot's server was stopped, and its slot and work folders were removed. */
export interface ReleaseAnswer {
  readonly slot: string
  readonly removed: readonly string[]
}

/** `legacy`: what the old build left on the machine, whether its server's password is this helper's now, and the fence. */
export interface LegacyAnswer {
  /** Whether the machine has the old build's helper folder at all. */
  readonly legacy: boolean
  /** `adopted` when this call took the old server's sign-in over, `kept` when this helper had its own, `none` otherwise. */
  readonly takeover: "adopted" | "kept" | "none"
  /** Whether a stub stands in front of the old build's helper, so the old build can no longer drive the work. */
  readonly fenced: boolean
}

/** `stop`: the slot's server was stopped, and its slot and work folders stay. */
export interface StopAnswer {
  readonly slot: string
}

export interface GuestPort {
  // Reads: the read rule, the helper already on the machine, no upload, no ledger write.
  /** With `directory`, also the detached clone's progress for that work folder, so a wait needs no second `setup`. */
  serve(target: ReadTarget, input: { readonly directory?: string; readonly slot?: string }, context: OpContext): Promise<ServeAnswer>
  phase(target: ReadTarget, input: { readonly sessionId: string; readonly slot?: string; readonly tail?: number; readonly full?: boolean }, context: OpContext): Promise<PhaseAnswer>
  read(
    target: ReadTarget,
    input: { readonly directory: string; readonly slot?: string; readonly path?: string; readonly log?: "server"; readonly tail?: number; readonly maxBytes: number },
    context: OpContext,
  ): Promise<ReadAnswer>
  health(target: ReadTarget, context: OpContext): Promise<HealthAnswer>
  /** A machine with no record: its work checkouts, root sessions and installed OpenCode, read without a setup. */
  describe(target: ReadTarget, context: OpContext): Promise<DescribeAnswer>
  /** The slots on the machine, each with its own port, server state and busy flag. */
  slots(target: ReadTarget, context: OpContext): Promise<ReadonlyArray<SlotAnswer>>

  // Changes: under the machine lock, after the by-id check. A change uploads the v1 helper when it is missing or older.
  setup(target: ChangeTarget, input: SetupInput, context: OpContext): Promise<SetupAnswer>
  /** Keeps a repository's checkout under the helper's folder, for a golden image (#72). */
  warm(target: ChangeTarget, input: { readonly repo: { readonly url: string; readonly ref?: string } }, context: OpContext): Promise<WarmAnswer>
  prompt(target: ChangeTarget, input: PromptInput, context: OpContext): Promise<PromptAnswer>
  interrupt(target: ChangeTarget, input: { readonly sessionId: string; readonly slot?: string }, context: OpContext): Promise<void>
  upgrade(target: ChangeTarget, input: { readonly version: string; readonly slot?: string }, context: OpContext): Promise<{ readonly opencode: string }>
  export(target: ChangeTarget, input: { readonly rootId: string; readonly slot?: string; readonly partial?: boolean }, context: OpContext): Promise<ExportAnswer>
  /** Imports stored exports copied up with `machine cp`, parents first (`boxd_resume`). */
  import(
    target: ChangeTarget,
    input: { readonly directory: string; readonly slot?: string; readonly files: readonly string[] },
    context: OpContext,
  ): Promise<{ readonly rootId: string }>
  git(target: ChangeTarget, input: { readonly directory: string; readonly slot?: string; readonly rootId?: string }, context: OpContext): Promise<GitAnswer>
  /** Stops one slot's server and removes its slot folder and work folder, touching nothing else on the machine. */
  release(target: ChangeTarget, input: { readonly slot: string }, context: OpContext): Promise<ReleaseAnswer>
  /** Stops one slot's server and keeps its slot folder and work folder: the work is asleep, not dropped. */
  stop(target: ChangeTarget, input: { readonly slot: string }, context: OpContext): Promise<StopAnswer>
  /** The golden build's last step on the builder (design §2.3). */
  scrub(target: ChangeTarget, context: OpContext): Promise<ScrubAnswer>
  /** Takes the machine's one home over from the build before the rebuild: adopt its server, then fence the old helper off. */
  legacy(target: ChangeTarget, input: { readonly step: "adopt" | "fence" }, context: OpContext): Promise<LegacyAnswer>
}

/** The laptop's own OpenCode, which harvest imports into: delete, then import (F1). Runs in the import pool. */
export interface LaptopPort {
  /** `opencode session delete <id> --standalone`; exit 1 with the not-found words means absent, not a failure. */
  deleteSession(id: string, context: OpContext): Promise<"deleted" | "absent">
  importSession(file: string, directory: string, context: OpContext): Promise<{ readonly id: string }>
}

// ── The watcher's event stream (design §9.1, round 4 L-5): package D emits it, package E consumes it ───────────────

/** A work's cost for one local day, or for its whole life: the figures a cost event carries. */
export interface WorkEventCost extends MeteredDay {
  /** `YYYY-MM-DD` for one local day, or `life` when the work closed. */
  readonly day: string | "life"
}

/**
 * One change: **the one event shape.** It is a phase change, or a wait for input that starts or clears while the phase
 * stays the same (`from` then equals `to`). The ledger appends it to `events.jsonl` as one JSON line (`EventLine` is
 * this type), assigning `seq`; the watcher's subscribers get the same object, with the same `seq`, after the append.
 * `seq` is `boxd_status`'s cursor: strictly increasing, never reused, kept across rotation.
 */
export interface WorkEvent {
  readonly seq: number
  readonly at: string
  readonly workId: string
  /** Null for a work's first event (its create or import). */
  readonly from: Phase | null
  readonly to: Phase
  /** With `to: "idle"`: how the last run ended. A failed run is `outcome: "failed"` with its `code`. */
  readonly outcome?: RunOutcome | null
  /** With `to: "idle"`: the guest declared the whole task finished. The report stays in the ledger record. */
  readonly done?: true
  /** A §5 code only; any other string is `RUN_FAILED` before it is written (L-f). */
  readonly code?: string
  /** With `to: "asleep"`: who put it to sleep, when the plugin knows. */
  readonly asleepBy?: SleptBy | "idle-or-cli"
  readonly needsInput?: "form" | "permission"
  /** With `to: "ready"` after a create: the machine came from the repository's warm image. */
  readonly warm?: boolean
  /** With `to: "ready"`: seconds from the work's first ensure to this first ready. */
  readonly readySeconds?: number
  readonly reading?: Reading
  /**
   * A cost event: one local day's machine time and estimate, or the whole life's at close. It keeps `from` equal to
   * `to`, so a phase reader is never misled.
   */
  readonly cost?: WorkEventCost
  /** The work's labels (#125), when the record holds them, so a cost event names its product, role, feature and task. */
  readonly labels?: WorkLabels
}

/** One open work as the watcher last saw it: what the cost estimate and automation read, with no CLI call. */
export interface WorkSnapshot {
  readonly workId: string
  readonly region: Region | null
  /** The machine this work names: its own `oc-<id>`, or the shared machine a slot lives on. */
  readonly machine?: MachineName
  readonly machineId: MachineId | null
  readonly size: Size
  /** What the work is, for the fleet to answer by: product, role, feature and task. */
  readonly labels?: WorkLabels
  readonly phase: Phase
  /** The machine time the ledger counted, counted to the snapshot's time; absent before the first phase change. */
  readonly hours?: MeteredHours
  readonly outcome: RunOutcome | null
  readonly saved: SavedState
  readonly needsInput?: "form" | "permission"
  /** The last guest reading; idle works keep theirs. */
  readonly reading?: Reading & { readonly at: string }
  /** When the work last went idle or ready, for `autoSleepMinutes`. */
  readonly idleSince?: string
  /** When a plugin call last touched the work, for `orphanHours`. */
  readonly touchedAt?: string
  /** The root coordinator session its notices go to. */
  readonly notify?: string
  /**
   * The work's coordinator session is gone: deleted, archived, or moved under another session (design §3.13, §C.3).
   * Only the watcher (package D) writes it, in memory: its sweep's `ctx.session.get` check is the ground truth, and
   * `FleetWatch.sessionGone` is the fast path for the session events. Package E reads it to harvest and sleep the
   * orphan (a busy one after it finishes). A work untouched for `orphanHours` is E's own test, from `touchedAt`, not
   * this flag. Cleared when a model-path call subscribes a live coordinator again.
   */
  readonly orphaned?: { readonly why: "deleted" | "archived" | "reparented"; readonly session: string; readonly at: string }
}

export interface FleetSnapshot {
  /** When the listing behind it was taken. */
  readonly asOf: string
  readonly works: readonly WorkSnapshot[]
}

/** The watcher's face to other packages: its events, and the fleet as it last saw it. */
export interface FleetWatch {
  /** Calls `listener` for every change after the ledger appended it, in `seq` order; returns the unsubscribe. */
  subscribe(listener: (event: WorkEvent) => void): () => void
  snapshot(): FleetSnapshot
  /**
   * A coordinator session is gone, from package E's `session.deleted`/`session.archived` subscription (the fast path):
   * the watcher marks every open work whose `notify` is that session `orphaned`, and clears their `notify`. The
   * watcher's own sweep finds the same within one sweep when an event is missed. Never throws.
   */
  sessionGone(sessionID: string, why: "deleted" | "archived"): void
}

// ── The ledger port (package B: `src/ledger/*`) ─────────────────────────────────────────────────────────────────────

/**
 * The events after a cursor, oldest first. `cursor` is the newest `seq` returned (the input cursor when nothing is
 * newer): the value to pass as `since` next time. `cursorExpired` is true when the input cursor is older than the
 * oldest kept event; `events` then starts at the oldest kept one, and status answers the full view.
 */
export interface EventPage {
  readonly events: readonly WorkEvent[]
  readonly cursor: number
  readonly cursorExpired: boolean
}

/** A ledger file a harvest replaces, relative to the work's folder: one session's export, or the tracked-changes patch. */
export type LedgerFile = `exports/${string}.json` | "patch.diff"

/**
 * A staged write the ledger handed out: an empty temp file or folder beside the one it will replace, in the same
 * folder, which the caller fills (with `machine cp`) and then commits or discards. The caller never names a ledger
 * path itself.
 */
export interface StagedFile {
  readonly workId: string
  readonly final: LedgerFile
  /** The absolute temp path to write: `<final>.<rand>.tmp` beside `final`. */
  readonly path: string
}

export interface StagedFolder {
  readonly workId: string
  readonly final: "untracked"
  /** The absolute temp folder to fill: `untracked.<rand>.tmp/` beside `untracked/`. */
  readonly path: string
}

/** What a staged file must hold, from the guest helper's report. */
export interface Expected {
  readonly bytes: number
  readonly sha256: string
}

/**
 * The laptop ledger, format 1 (design §2.2). Every write is copy-on-write (temp, verify, fsync, rename), except the
 * append-only `events.jsonl`.
 */
export interface LedgerPort {
  /**
   * This ledger's id: short, made once on first use and kept in the ledger's root, so it is a valid boxd label value.
   * Every work's machine carries it as the `ledger` label.
   */
  id(context: OpContext): Promise<string>
  /** This ledger's id when it already has one, without making one: undefined on a ledger that never registered a work. */
  currentId(context: OpContext): Promise<string | undefined>
  /** Takes another ledger's id on an empty ledger, as a registry restore does; the file is replaced whole. */
  adoptId(id: string, context: OpContext): Promise<void>
  /** One record, or undefined for an id the ledger has never seen (open or closed). */
  get(workId: string, context: OpContext): Promise<WorkRecord | undefined>
  /** Writes a record restored from a registry copy, under its lock and copy-on-write, after checking its format and id. */
  importRecord(record: WorkRecord, context: OpContext): Promise<void>
  /**
   * The phase the index holds for each work, with its state, region and `saved`: what the ledger already knows (the
   * `to` of each work's last appended event), with no guest or CLI call and no replay of `events.jsonl`. The watcher
   * starts from it. `phase` is null for a work that has had no event yet; a closed work is `closed`. Open works only,
   * unless `closed` is set.
   */
  phases(filter: { readonly closed?: boolean }, context: OpContext): Promise<ReadonlyMap<string, IndexEntry>>
  /** Open records from the index (refreshed by mtime); closed ones only when asked for. */
  list(filter: { readonly closed?: boolean; readonly workIds?: readonly string[]; readonly region?: Region }, context: OpContext): Promise<readonly WorkRecord[]>
  /**
   * Changes records under their cross-process work locks, taken in sorted id order (only `boxd_reassign` takes two),
   * before any machine lock. `change` gets the current records (undefined for a new id) and returns the records to
   * write and a value; nothing is written when it throws. A lock held elsewhere past its wait is `LEDGER_LOCKED`.
   */
  update<T>(
    workIds: readonly string[],
    change: (current: ReadonlyMap<string, WorkRecord | undefined>) => Promise<{ readonly write: readonly WorkRecord[]; readonly value: T }>,
    context: OpContext,
  ): Promise<T>
  /** `saved`, computed: `fresh` when `saved.complete && saved.at >= lastSubmit.at`, `stale` when older or partial, else `none`. */
  saved(record: WorkRecord): SavedState
  /** Appends one event with the next `seq`, and returns it as written; the watcher then hands it to its subscribers. */
  appendEvent(event: Omit<WorkEvent, "seq">, context: OpContext): Promise<WorkEvent>
  /**
   * Appends a cost event once: under the work's lock, a record that already names `key` for `claim` writes nothing and
   * answers undefined. The marker is written before the event lands and rolled back if the append fails, so a restart or
   * a second watcher never writes the same day or life twice.
   */
  appendEventOnce(event: Omit<WorkEvent, "seq">, claim: "day" | "life", key: string, context: OpContext): Promise<WorkEvent | undefined>
  eventsSince(cursor: number, context: OpContext): Promise<EventPage>
  /**
   * A work's folder in the ledger, to read from only (a resume copies the stored exports up from it). Every write goes
   * through `stageFile`/`stageFolder` and their commit.
   */
  workFolder(workId: string): string
  /** A fresh, empty temp file beside `final` in the work's folder, for the caller to fill. */
  stageFile(workId: string, final: LedgerFile, context: OpContext): Promise<StagedFile>
  /**
   * Puts a staged file in place: it must have `expected`'s size and a streamed sha256 equal to it; then it is fsynced
   * and renamed over `final` (a hard link to an older file is broken, never written through). Otherwise the temp file
   * is deleted, `final` is left byte for byte as it was, and `EXPORT_INVALID` is thrown.
   */
  commitFile(staged: StagedFile, expected: Expected, context: OpContext): Promise<void>
  /** A fresh, empty temp folder beside `untracked/` in the work's folder, for the caller to fill. */
  stageFolder(workId: string, final: "untracked", context: OpContext): Promise<StagedFolder>
  /**
   * Swaps a staged folder in with one rename (design §3.6 step 5): it must hold exactly the files `expected` names
   * (relative paths, no `..`, no symlinks), each with its size and sha256. Every file and the folder are fsynced, the
   * staged folder is renamed to `untracked`, and the old folder is removed afterwards. On any difference the staged
   * folder is deleted, the old `untracked/` is left as it was, and `EXPORT_INVALID` is thrown, so a cut-off copy never
   * leaves a half-replaced set.
   */
  commitFolder(staged: StagedFolder, expected: Readonly<Record<string, Expected>>, context: OpContext): Promise<void>
  /** Deletes a staged file or folder that will not be committed (a failed or cancelled copy). Never throws. */
  discard(staged: StagedFile | StagedFolder): Promise<void>
  /**
   * On plugin disposal or reload: stops every lock heartbeat and releases the work locks this process holds, so another
   * process does not wait for a stale takeover. A write in flight finishes or leaves the old file (copy-on-write).
   */
  dispose(): Promise<void>
}
