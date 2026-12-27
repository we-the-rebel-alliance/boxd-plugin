/**
 * Package D's watcher and notices (design §3.13): the sweep, `events.jsonl`, the notices to each work's root
 * coordinator, and the event stream package E consumes. Package D owns this file, `src/notices.ts` and
 * `src/fleet/model.ts`. `src/index.ts` calls `createWatch` once and disposes it with the plugin.
 *
 * - **A local tick every 60 s** (no CLI call): it reads the ledger's index and tails `events.jsonl`, only when the file
 *   changed, so an event a change tool or another OpenCode process appended reaches the subscribers and the notices.
 * - **A sweep, while any open work is busy, creating or starting** (or idle and running inside its `autoSleepMinutes`
 *   window, for automation): one `machine list --region all --json`, then one read-only `phase` read for each busy work
 *   the listing just showed `running`, in the background pool (at most 4 at once, one per machine). It never reads an
 *   idle, ready or asleep guest, because an inbound exec resets the machine's idle clock, and it never uploads anything.
 *   The sweep runs every 60 s, or every twice its own duration when that is longer.
 * - **A phase change, or a wait for input that starts or clears, is appended** to `events.jsonl` (`unreachable` after
 *   two failed reads in a row, `gone` after two listings in a row without the machine), handed to every subscriber in
 *   `seq` order, and queued as a notice; the queue's durable cursor per coordinator (`src/notice-cursors.ts`) keeps each
 *   change to one delivery. A wait whose phase stays the same appends one event with `from` equal to `to`.
 * - **A cost event is appended once** for each local day that ended, from the ledger's counters, and once for a work's
 *   whole life when it closes. It carries one `cost` object and keeps `from` equal to `to`; subscribers and notices see
 *   only phase changes, while `events_list` reads the figures.
 * - **Every tick that appended or tailed an event** calls `changed` once, after all its events, so the works source's
 *   subscribers can re-read. A tick with nothing new calls nothing, and a failed call never loses the event.
 * - **It stops** sweeping when nothing is busy, when the plugin is disposed, and after three failed sweeps in a row
 *   (`boxd_status`'s `health.watcher` says why; the next status call starts it again).
 */
import { statSync } from "node:fs"
import { join } from "node:path"
import { allowed } from "./cost/shared.js"
import { endedDays } from "./cost/days.js"
import { PUBLIC_RATES } from "./cost/rates.js"
import { hoursAt, localDay } from "./ledger/hours.js"
import { LEDGER_PATHS, type CostSeconds, type MeteredDay, type Phase, type WorkRecord } from "./ledger/types.js"
import { base, codeOf, notRead, observe, observeFailure, outcomeOf, phaseOf, promptedSince, readGuest, recordPhase, STATUS_TEXT_LIMIT, wantsRead, type Observed } from "./fleet/model.js"
import { FileNoticeCursors } from "./notice-cursors.js"
import { checkTarget, NoticeQueue, type DroppedNotice, type GoneCause } from "./notices.js"
import type { DoneReport, FleetSnapshot, FleetWatch, Listing, OpContext, Rates, Reading, WorkEvent, WorkEventCost, WorkSnapshot } from "./ports.js"
import { TIMEOUTS } from "./ports.js"
import { reasonOf } from "./redact.js"
import { createRegistry, type Registry } from "./registry/index.js"
import type { CoreServices, Dispose } from "./services.js"
import type { CostTelemetry } from "./telemetry/cost.js"

/** The sweep's interval, and the local tick's. */
export const WATCH_INTERVAL_MS = 60_000
/** The watcher does not read a guest that status or a job read this recently. */
const WATCH_READ_REUSE_MS = 30_000
/** Failed sweeps in a row before the watcher stops and says why. */
const STOP_AFTER_FAILURES = 3
/** Late automation reads: the watcher keeps sweeping this long past `autoSleepMinutes` for an idle running work. */
const AUTOMATION_SLACK_MS = 2 * 60_000

/** What package D's status and job read and feed: the watcher's knowledge, shared in-process. */
export interface WatchHandle {
  /** What the plugin last observed of a work's guest, or undefined. */
  observed(workId: string): Observed | undefined
  /** Records a guest read made by status or a job: the watcher appends the change at its next sweep. */
  remember(workId: string, observed: Observed): void
  /** Tails the event log and returns the newest cursor. */
  cursor(context: OpContext): Promise<number>
  /** Starts the watcher again when it stopped, and makes it sweep soon when there is something to watch. */
  kick(): void
  health(): { readonly notices: readonly DroppedNotice[]; readonly watcher?: string }
  /** Why a work is an orphan: its coordinator session is gone, archived or under another session (§3.13, §C.3). */
  orphaned(workId: string): WorkSnapshot["orphaned"]
  /** The ledger's durable copy on its registry machine, once a copy was attempted. */
  registry(): ReturnType<Registry["status"]>
  /** Ensures or syncs the ledger's durable copy; `create: true` permits creating the registry machine. */
  syncRegistry(context: OpContext, options?: { readonly create?: boolean }): Promise<void>
}

const handles = new WeakMap<FleetWatch, WatchHandle>()

/** The handle behind a watcher this module built; undefined for any other `FleetWatch`. */
export const watchHandle = (watch: FleetWatch): WatchHandle | undefined => handles.get(watch)

export interface WatchOptions {
  /** Start the timer at once (the plugin) or not (tests, which call `tick`). */
  readonly autoStart?: boolean
  readonly intervalMs?: number
  /** The rates a cost event prices its figures at; boxd's public EUR rates when absent. */
  readonly rates?: () => Rates
  /** The sink each cost event's `cost.line@2` goes to; absent, cost events stay only in the ledger. */
  readonly telemetry?: CostTelemetry
  /** Called once after a tick that appended or tailed at least one event: the plugin nudges the works source with the contract's `changed`. */
  readonly changed?: () => void | Promise<void>
}

export interface Watcher {
  readonly watch: FleetWatch
  readonly dispose: Dispose
  readonly handle: WatchHandle
  readonly registry: Registry
  /** One tick now: the local read, and a sweep when there is something to watch. */
  tick(): Promise<void>
  /** Posts the notices that are due now. */
  flushNotices(): Promise<void>
}

const ACTIVE: ReadonlySet<Phase> = new Set<Phase>(["busy", "creating", "starting", "unreachable"])

/** What a work is waiting on, as its events carry it: only `busy` and `idle` events name an input. */
type Waiting = NonNullable<WorkEvent["needsInput"]>

const waitingOf = (phase: Phase, observed: Observed | undefined): Waiting | undefined =>
  phase === "busy" || phase === "idle" ? observed?.needsInput : undefined

export function createWatch(core: CoreServices, options: WatchOptions = {}): Watcher {
  const auto = options.autoStart ?? true
  const interval = options.intervalMs ?? WATCH_INTERVAL_MS
  const now = () => core.clock.now()
  const rates = (): Rates => options.rates?.() ?? PUBLIC_RATES.EUR
  const observed = new Map<string, Observed>()
  /** The last phase and wait the event log holds per work, and when. */
  /** `seenAt` is when this process learned it (`Date.now()`, the listing's clock). */
  const logged = new Map<string, { readonly phase: Phase; readonly needsInput?: Waiting; readonly at: string; readonly seenAt: number }>()
  const records = new Map<string, WorkRecord>()
  const listeners = new Set<(event: WorkEvent) => void>()
  /** Sequence numbers this process already handed out, so the tail does not hand them out twice. */
  const dispatched = new Set<number>()
  /** Works whose coordinator is gone: written only here, from the sweep, a dropped notice, or `sessionGone`. */
  const orphans = new Map<string, NonNullable<WorkSnapshot["orphaned"]>>()
  /** Cost lines the collector has not accepted yet: sent again on each tick until it does. */
  const pendingCosts = new Map<number, { readonly record: WorkRecord; readonly event: WorkEvent; readonly rate: Rates }>()
  /** The listing that last counted a work's machine as absent. */
  const absentListing = new Map<string, number>()
  const abort = new AbortController()
  let cursor = 0
  let seeded = false
  let logStamp = ""
  let listingAt: string | undefined
  let sweepFailures = 0
  let problem: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = !auto
  let disposed = false
  let lastSweepMs = 0
  /** Whether the sweep that just ran saw its listing and finished: a failed one leaves the registry copy for the next. */
  let sweepSucceeded = true
  let current: Promise<void> | undefined
  let calls = 0
  const registry = createRegistry(core)

  const notices = new NoticeQueue({
    mode: () => core.options.notices,
    sessions: core.sessions,
    now,
    cursors: new FileNoticeCursors(core.ledgerRoot),
    unsubscribe: (session, cause) => orphan(session, cause),
    report: (problem) => core.report("notices", problem),
  })

  /**
   * A coordinator session is gone: its open works are marked orphaned (when `cause` says it is gone, rather than that
   * the host refused a notice), and their `session.notify` is cleared. Never throws.
   */
  async function orphan(session: string, cause?: GoneCause): Promise<void> {
    const ids = [...records.values()].filter((record) => record.state === "open" && record.session?.notify === session).map((record) => record.workId)
    if (cause) for (const id of ids) if (!orphans.has(id)) orphans.set(id, { why: cause, session, at: now().toISOString() })
    if (!ids.length) return
    try {
      await core.ledger.update(
        ids,
        async (current) => ({
          write: [...current.values()].flatMap((record) => {
            if (!record || record.session?.notify !== session) return []
            const { notify: _gone, ...rest } = record.session
            return [{ ...record, session: rest }]
          }),
          value: undefined,
        }),
        context(),
      )
    } catch (error) {
      core.report("notices", `A notice target could not be unsubscribed: ${reasonOf(error)}.`)
    }
  }

  function context(): OpContext {
    return { call: { callId: `watcher-${++calls}`, source: "watcher" }, pool: "background", signal: abort.signal }
  }

  function phaseNow(record: WorkRecord): Phase {
    return observed.get(record.workId)?.phase ?? logged.get(record.workId)?.phase ?? (record.state === "closed" ? "closed" : recordPhase(record))
  }

  function dispatch(event: WorkEvent, notice: boolean, record = records.get(event.workId)): void {
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch (error) {
        core.report("watch-subscriber", `A watcher subscriber failed: ${reasonOf(error)}.`)
      }
    }
    if (!notice) return
    notices.enqueue(event, record?.session?.notify, record ? core.ledger.saved(record) : "none")
  }

  /** What an event says, kept unless a guest read since is newer. */
  function learn(event: WorkEvent): void {
    logged.set(event.workId, {
      phase: event.to,
      at: event.at,
      seenAt: Date.now(),
      ...(event.needsInput ? { needsInput: event.needsInput } : {}),
    })
    const previous = observed.get(event.workId)
    if (previous?.readAt !== undefined && previous.readAt >= Date.parse(event.at)) return
    const at = new Date(event.at)
    // The newest event's wait replaces what was known, so an event without one clears it.
    const { needsInput: _cleared, ...rest } = base(previous, event.to, at)
    observed.set(event.workId, {
      ...rest,
      outcome: event.to === "idle" ? (event.outcome ?? null) : (previous?.outcome ?? null),
      ...(event.code !== undefined ? { code: event.code as Observed["code"] } : {}),
      ...(event.needsInput ? { needsInput: event.needsInput } : {}),
      ...(event.reading ? { reading: { ...event.reading, at: event.at } } : {}),
    })
  }

  /**
   * Seeds once from the ledger's cached phases (the `to` of each work's last event) and the last kept event per work, so
   * a wait already logged survives a restart, then tails the log whenever the file changed. Nothing is dispatched on the
   * seed. Answers how many events it handed out.
   */
  async function sync(op: OpContext): Promise<number> {
    // The events of one tail go out together: nothing is posted until the whole page is dispatched.
    notices.hold()
    try {
      return await tail(op)
    } finally {
      notices.release()
    }
  }

  async function tail(op: OpContext): Promise<number> {
    if (!seeded) {
      const phases = await core.ledger.phases({}, op)
      const kept = await core.ledger.eventsSince(0, op)
      const lastEvent = new Map<string, WorkEvent>()
      for (const event of kept.events) lastEvent.set(event.workId, event)
      const at = now()
      for (const [workId, entry] of phases) {
        if (entry.phase === null) continue
        const event = lastEvent.get(workId)
        // Known from the index, not from a read or an event this process saw: it never blocks a listing. The wait comes
        // from the last kept event, so a wait this process did not see is not appended again after a restart.
        logged.set(workId, {
          phase: entry.phase,
          at: new Date(0).toISOString(),
          seenAt: 0,
          ...(event !== undefined && event.to === entry.phase && event.needsInput ? { needsInput: event.needsInput } : {}),
        })
        if (!observed.has(workId)) observed.set(workId, base(undefined, entry.phase, at))
      }
      cursor = kept.cursor
      seeded = true
      logStamp = stampOf()
      return 0
    }
    const stamp = stampOf()
    if (stamp === logStamp) return 0
    const page = await core.ledger.eventsSince(cursor, op)
    let tailed = 0
    for (const event of page.events) {
      if (event.seq <= cursor || dispatched.has(event.seq)) continue
      // A cost event is a figure for `events_list`, not a phase change: the watcher's subscribers and notices see only
      // the changes they act on.
      if (event.cost) continue
      learn(event)
      // A work a change tool just closed has left the open list: its record still names its coordinator.
      const record = records.get(event.workId) ?? (await core.ledger.get(event.workId, op).catch(() => undefined))
      dispatch(event, true, record)
      tailed += 1
    }
    cursor = Math.max(cursor, page.cursor)
    for (const seq of dispatched) if (seq <= cursor) dispatched.delete(seq)
    logStamp = stamp
    return tailed
  }

  /** The event log's size and mtime: the tail reads the log only when this changed. */
  function stampOf(): string {
    try {
      const info = statSync(join(core.ledgerRoot, LEDGER_PATHS.events))
      return `${info.size}:${info.mtimeMs}`
    } catch {
      return "absent"
    }
  }

  function wantsSweep(open: readonly WorkRecord[]): boolean {
    const at = now().getTime()
    const window = core.options.autoSleepMinutes * 60_000 + AUTOMATION_SLACK_MS
    return open.some((record) => {
      if (record.pendingCreate) return true
      const phase = phaseNow(record)
      if (ACTIVE.has(phase)) return true
      if (promptedSince(record, observed.get(record.workId))) return true
      if ((phase === "idle" || phase === "ready") && core.options.autoSleepMinutes > 0) {
        const since = Date.parse(observed.get(record.workId)?.since ?? "")
        return !Number.isNaN(since) && at - since < window
      }
      return false
    })
  }

  async function append(record: WorkRecord, phase: Phase, obs: Observed | undefined, op: OpContext): Promise<void> {
    const before = logged.get(record.workId)
    const outcome = phase === "idle" ? outcomeOf(record, obs) : undefined
    const done = phase === "idle" ? obs?.done : undefined
    const needsInput = waitingOf(phase, obs)
    // An idle event carries a code for a failed run, and for any code the observation has (a missing session).
    const code = phase === "idle" ? (outcome === "failed" || obs?.code ? codeOf(record, obs) : undefined) : phase === "unreachable" ? obs?.code : undefined
    const sleptByPlugin = record.slept && (!before || Date.parse(record.slept.at) >= Date.parse(before.at))
    const event: Omit<WorkEvent, "seq"> = {
      at: now().toISOString(),
      workId: record.workId,
      // A wait that starts or clears keeps the phase, so its event's `from` equals its `to`.
      from: before?.phase ?? null,
      to: phase,
      ...(phase === "idle" ? { outcome: outcome ?? null } : {}),
      ...(done ? { done: true as const } : {}),
      ...(code ? { code } : {}),
      ...(phase === "asleep" ? { asleepBy: sleptByPlugin ? record.slept!.by : "idle-or-cli" } : {}),
      ...(needsInput ? { needsInput } : {}),
      ...(obs?.reading && (phase === "busy" || phase === "idle") ? { reading: { residentGiB: obs.reading.residentGiB, load1: obs.reading.load1 } } : {}),
    }
    const line = await core.ledger.appendEvent(event, op)
    dispatched.add(line.seq)
    logged.set(record.workId, {
      phase: line.to,
      at: line.at,
      seenAt: Date.now(),
      ...(line.needsInput ? { needsInput: line.needsInput } : {}),
    })
    // A first sight of a work the log never named is a fact to record, not news for its coordinator.
    dispatch(line, line.from !== null)
    // The record keeps the report, so a restart, a sleep and a harvest keep it; the tick then nudges the source changed.
    if (done) await recordDone(record, done, op)
  }

  /** The local day before `at`. */
  function dayBefore(at: Date): string {
    const before = new Date(at)
    before.setDate(before.getDate() - 1)
    return localDay(before)
  }

  /**
   * The local days before `until` that the record's counters cover and no event has reported, oldest first: the days a
   * phase change kept in `hours.ended`, then the days still split from the counters' own last change.
   */
  function dueDays(record: WorkRecord, until: Date, reading: Reading | undefined): readonly MeteredDay[] {
    if (!record.hours) return []
    const today = localDay(until)
    const created = localDay(new Date(record.createdAt))
    const pricing = { rates: rates(), size: record.size, ...(reading ? { reading } : {}) }
    return endedDays(record.hours, until, pricing)
      .filter((entry) => entry.day < today && entry.day >= created && (record.costDay === undefined || entry.day > record.costDay))
      .sort((a, b) => a.day.localeCompare(b.day))
  }

  /** Sends one cost line; a refusal keeps it for the next tick. Never throws. */
  async function sendCost(record: WorkRecord, event: WorkEvent, rate: Rates, op: OpContext): Promise<boolean> {
    if (options.telemetry === undefined) return true
    try {
      await options.telemetry.send(record, event, rate, op.signal)
      pendingCosts.delete(event.seq)
      return true
    } catch (error) {
      pendingCosts.set(event.seq, { record, event, rate })
      if (!abort.signal.aborted) core.report("telemetry", `The cost line for ${record.workId} was not sent and will be retried: ${reasonOf(error)}.`)
      return false
    }
  }

  /** Tries every cost line still waiting, oldest first; a failure leaves the rest for the next tick. */
  async function retryCosts(op: OpContext): Promise<void> {
    if (options.telemetry === undefined || pendingCosts.size === 0) return
    for (const item of [...pendingCosts.values()].sort((one, other) => one.event.seq - other.event.seq)) {
      if (abort.signal.aborted) return
      if (!(await sendCost(item.record, item.event, item.rate, op))) return
    }
  }

  /** Appends one cost event, once for its day or life: 1 when it was written, 0 when not. Sends its `cost.line` when it is a day, if a collector is set. Never throws. */
  async function appendCost(record: WorkRecord, cost: WorkEventCost, rate: Rates, op: OpContext, at = now().toISOString()): Promise<number> {
    const phase = record.state === "closed" ? "closed" : (logged.get(record.workId)?.phase ?? record.hours?.phase ?? phaseNow(record))
    const labels = record.labels && Object.keys(record.labels).length > 0 ? { labels: record.labels } : {}
    try {
      const line = await core.ledger.appendEventOnce({ at, workId: record.workId, from: phase, to: phase, cost, ...labels }, cost.day === "life" ? "life" : "day", cost.day, op)
      if (line === undefined) return 0
      await sendCost(record, line, rate, op)
      return 1
    } catch (error) {
      if (!abort.signal.aborted) core.report("watch", `The watcher could not write ${record.workId}'s cost event: ${reasonOf(error)}.`)
      return 0
    }
  }

  /**
   * Writes the cost events that are due: one per work for each local day that ended, open or closed, and one life event
   * for each closed work. An open work is bounded by now; a closed one by its close, and it reports the days before that
   * from the counters and from the days a crossing kept, so a work that closed after midnight still has its day events.
   * A record whose day or life is already written writes nothing, so a restart or a second watcher adds no duplicate.
   * Answers how many it wrote.
   */
  async function reportCosts(open: readonly WorkRecord[], closed: readonly WorkRecord[], op: OpContext): Promise<number> {
    const at = now()
    const today = localDay(at)
    const rate = rates()
    let wrote = 0
    for (const record of open) {
      const reading = observed.get(record.workId)?.reading
      const days = dueDays(record, at, reading)
      for (const day of days) wrote += await appendCost(record, day, rate, op)
      if (record.hours) continue
      // A work recorded before midnight with no phase change yet still existed: report a day of no machine time.
      const created = Date.parse(record.createdAt)
      if (Number.isNaN(created) || localDay(new Date(created)) >= today) continue
      const day = dayBefore(at)
      if (record.costDay !== undefined && day <= record.costDay) continue
      const seconds: CostSeconds = { existed: 0, running: 0, asleep: 0 }
      wrote += await appendCost(record, { day, seconds, amount: 0, currency: rate.currency, ratesSource: rate.source }, rate, op)
    }
    for (const record of closed) {
      if (record.costLife) continue
      const closedAt = record.closed?.at === undefined ? at : new Date(record.closed.at)
      const until = Number.isNaN(closedAt.getTime()) ? at : closedAt
      const reading = observed.get(record.workId)?.reading
      // The days it left before its close, from its counters and from the days a crossing kept.
      for (const day of dueDays(record, until, reading)) wrote += await appendCost(record, day, rate, op, until.toISOString())
      const hours = hoursAt(record, at, rate)
      const cost: WorkEventCost = {
        day: "life",
        seconds: { existed: hours.existedSeconds, running: hours.runningSeconds, asleep: hours.asleepSeconds ?? 0 },
        amount: hours.cost ?? 0,
        currency: hours.currency ?? rate.currency,
        ratesSource: hours.ratesSource ?? rate.source,
      }
      wrote += await appendCost(record, cost, rate, op, until.toISOString())
    }
    return wrote
  }

  /** Keeps a done report the sweep saw in the record; a later prompt wins over it. Never throws. */
  async function recordDone(record: WorkRecord, done: DoneReport, op: OpContext): Promise<void> {
    if (record.done?.at === done.at) return
    try {
      await core.ledger.update(
        [record.workId],
        async (current) => {
          const now = current.get(record.workId)
          const submitted = now?.lastSubmit ? Date.parse(now.lastSubmit.at) : Number.NaN
          if (now?.state !== "open" || now.done?.at === done.at || (!Number.isNaN(submitted) && submitted > Date.parse(done.at))) return { write: [], value: undefined }
          return { write: [{ ...now, done }], value: undefined }
        },
        op,
      )
    } catch (error) {
      if (!abort.signal.aborted) core.report("watch", `The done report for ${record.workId} was not recorded: ${reasonOf(error)}.`)
    }
  }

  /**
   * `listedAt` is when `open` was read from the ledger: a phase the sweep takes from those records is only that new, so a
   * prompt that lands while the sweep runs is still newer than what the sweep observed, and the next read sees it.
   */
  async function sweep(open: readonly WorkRecord[], listedAt: Date, op: OpContext): Promise<number> {
    const started = Date.now()
    sweepSucceeded = false
    let listing: Listing
    try {
      listing = await core.boxd.list({ maxAgeMs: TIMEOUTS.readListingMaxAgeMs }, op)
      sweepFailures = 0
      problem = undefined
    } catch (error) {
      if (abort.signal.aborted) return 0
      sweepFailures += 1
      problem = `The watcher's machine listing failed ${sweepFailures} ${sweepFailures === 1 ? "time" : "times"} in a row: ${reasonOf(error)}.`
      if (sweepFailures >= STOP_AFTER_FAILURES) {
        problem = `The watcher stopped after ${sweepFailures} failed sweeps in a row: ${reasonOf(error)}. boxd_status starts it again.`
        stopped = true
      }
      return 0
    }
    let appended = 0
    listingAt = new Date(listing.takenAt).toISOString()
    const at = now().getTime()
    const reads = open.filter((record) => wantsRead(record, listing, observed.get(record.workId), at, WATCH_READ_REUSE_MS))
    /** Works this sweep's guest read answered: their phase is news newer than any listing. */
    const readNow = new Set<string>()
    await Promise.all(
      reads.map(async (record) => {
        const previous = observed.get(record.workId)
        try {
          observed.set(record.workId, observe(await readGuest(core, record, listing, {}, op), previous, now(), STATUS_TEXT_LIMIT))
          readNow.add(record.workId)
        } catch (error) {
          // A read the read rule refused learned nothing: the work keeps what was known, and the listing decides below.
          if (abort.signal.aborted || notRead(error)) return
          observed.set(record.workId, observeFailure(error, previous, phaseOf(record, listing, previous), now()))
        }
      }),
    )
    for (const record of open) {
      if (abort.signal.aborted) return appended
      const previous = observed.get(record.workId)
      let phase = phaseOf(record, listing, previous)
      let absent = 0
      if (phase === "gone" && record.region !== null) {
        // The same shared listing seen twice is one listing, not two.
        const counted = absentListing.get(record.workId) === listing.takenAt
        absentListing.set(record.workId, listing.takenAt)
        absent = (previous?.absent ?? 0) + (counted ? 0 : 1)
        // One listing without the machine is not enough: it takes two in a row. Until then the work keeps what was known.
        if (absent < 2) {
          observed.set(record.workId, { ...(previous ?? base(undefined, recordPhase(record), listedAt)), absent })
          continue
        }
      }
      if (absent === 0) absentListing.delete(record.workId)
      if (!previous || previous.phase !== phase || previous.absent !== absent) observed.set(record.workId, { ...base(previous, phase, readNow.has(record.workId) ? now() : listedAt), absent })
      const last = logged.get(record.workId)
      // A wait that starts or clears is a change of its own, with the phase unchanged.
      if (last?.phase === phase && last.needsInput === waitingOf(phase, observed.get(record.workId))) continue
      // A listing taken before the log's newest word on this work (a sleep a change tool just recorded) never
      // contradicts it; the next sweep's listing decides.
      if (last && last.seenAt > listing.takenAt && !readNow.has(record.workId)) continue
      try {
        await append(record, phase, observed.get(record.workId), op)
        appended += 1
      } catch (error) {
        if (abort.signal.aborted) return appended
        core.report("watch", `The watcher could not record a change: ${reasonOf(error)}.`)
      }
    }
    await checkTargets(open)
    lastSweepMs = Date.now() - started
    sweepSucceeded = true
    return appended
  }

  /** The ground truth for orphans (§C.3): each notice target, read locally with no CLI call. */
  async function checkTargets(open: readonly WorkRecord[]): Promise<void> {
    const targets = new Set(open.map((record) => record.session?.notify).filter((target): target is string => typeof target === "string"))
    for (const target of targets) {
      // Only the host's own "not found", an archive or a new parent orphans the works; any other error says nothing.
      const check = await checkTarget(core.sessions, target)
      if (check.state === "gone") await orphan(target, check.cause)
    }
  }

  /** A work subscribed to a live coordinator again (a model-path call) is no longer an orphan. */
  function clearOrphans(): void {
    for (const [workId, flag] of orphans) {
      const record = records.get(workId)
      if (!record || record.state !== "open" || (record.session?.notify && record.session.notify !== flag.session)) orphans.delete(workId)
    }
  }

  /** Tells the works source's subscribers, once per tick, that it appended or tailed an event. Never throws. */
  async function notifyChanged(events: number): Promise<void> {
    if (events === 0 || disposed) return
    try {
      await options.changed?.()
    } catch (error) {
      core.report("watch", `The changed nudge for the works source failed: ${reasonOf(error)}.`)
    }
  }

  async function tick(): Promise<void> {
    if (disposed) return
    if (current) return current
    let events = 0
    const run = (async () => {
      const op = context()
      try {
        const listedAt = now()
        const all = await core.ledger.list({ closed: true }, op)
        const closed = all.filter((record) => record.state === "closed" || record.hours?.phase === "closed")
        const list = all.filter((record) => record.state === "open" && record.hours?.phase !== "closed")
        for (const id of [...records.keys()]) if (!list.some((record) => record.workId === id)) records.delete(id)
        for (const record of list) records.set(record.workId, record)
        clearOrphans()
        events += await sync(op)
        await retryCosts(op)
        const open = list
        events += await reportCosts(open, closed, op)
        sweepSucceeded = true
        if (!(auto && stopped) && wantsSweep(open)) {
          notices.hold()
          try {
            events += await sweep(open, listedAt, op)
          } finally {
            notices.release()
          }
        }
        // A failed listing leaves the registry copy for the next sweep: one failure does not become two.
        // Never sync at read-only or without automation consent; only create when automation is explicitly "on".
        if (sweepSucceeded && core.options.access !== "read-only" && allowed(core.options)) {
          await registry.sync(op, { create: core.options.automation === "on" })
        }
      } catch (error) {
        if (!abort.signal.aborted) core.report("watch", `The watcher's tick failed: ${reasonOf(error)}.`)
      } finally {
        await notifyChanged(events)
      }
    })()
    current = run
    try {
      await run
    } finally {
      current = undefined
    }
  }

  function schedule(delay: number): void {
    if (disposed || timer || stopped) return
    timer = setTimeout(() => {
      timer = undefined
      void tick().finally(() => schedule(Math.max(interval, 2 * lastSweepMs)))
    }, delay)
    timer.unref?.()
  }

  const handle: WatchHandle = {
    observed: (workId) => observed.get(workId),
    remember(workId, value) {
      observed.set(workId, value)
    },
    async cursor(op) {
      await sync(op)
      return cursor
    },
    kick() {
      if (disposed || !auto) return
      if (stopped) {
        stopped = false
        sweepFailures = 0
      }
      schedule(0)
    },
    health: () => ({ notices: notices.dropped(), ...(problem ? { watcher: problem } : {}) }),
    orphaned: (workId) => orphans.get(workId),
    registry: () => registry.status(),
    syncRegistry: (context, syncOptions) => registry.sync(context, syncOptions),
  }

  const watch: FleetWatch = {
    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    snapshot(): FleetSnapshot {
      const works: WorkSnapshot[] = []
      for (const record of records.values()) {
        if (record.state !== "open") continue
        const obs = observed.get(record.workId)
        const phase = phaseNow(record)
        works.push({
          workId: record.workId,
          region: record.region,
          machine: record.machine,
          machineId: record.machineId,
          size: record.size,
          ...(record.labels && Object.keys(record.labels).length > 0 ? { labels: record.labels } : {}),
          phase,
          hours: hoursAt(record, now(), rates()),
          outcome: outcomeOf(record, obs),
          saved: core.ledger.saved(record),
          ...(obs?.needsInput ? { needsInput: obs.needsInput } : {}),
          ...(obs?.reading ? { reading: obs.reading } : {}),
          ...((phase === "idle" || phase === "ready") && obs?.since ? { idleSince: obs.since } : {}),
          ...(record.touchedAt ? { touchedAt: record.touchedAt } : {}),
          ...(record.session?.notify ? { notify: record.session.notify } : {}),
          ...(orphans.has(record.workId) ? { orphaned: orphans.get(record.workId)! } : {}),
        })
      }
      return { asOf: listingAt ?? new Date(0).toISOString(), works }
    },
    sessionGone(sessionID, why) {
      void orphan(sessionID, why).catch(() => undefined)
    },
  }
  handles.set(watch, handle)

  if (auto) {
    // The first tick waits a moment, so the plugin's start is not held up by the ledger read.
    schedule(1_000)
  }

  return {
    watch,
    handle,
    registry,
    tick,
    flushNotices: () => notices.flushDue(),
    dispose: async () => {
      disposed = true
      abort.abort()
      if (timer) clearTimeout(timer)
      timer = undefined
      await current?.catch(() => undefined)
      await notices.stop()
      listeners.clear()
    },
  }
}
