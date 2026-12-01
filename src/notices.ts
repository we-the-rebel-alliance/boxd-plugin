/**
 * Package D's notices (design §3.13): one short line posted into a work's root coordinator session when works change
 * phase. Package D owns this file; the watcher (`src/watch.ts`) feeds it every event it sees.
 *
 * - **Who gets them:** only the session recorded as the work's `session.notify`, the root coordinator that started or
 *   last drove it. It is checked again just before posting: a session that is gone, archived, or now has a parent gets
 *   no notice; its works' subscriptions are cleared, and status's health records it. A wake the host refuses is posted
 *   once more as queue only, and then dropped the same way.
 * - **Once per subscriber:** each target session has a durable cursor, the highest event sequence a delivered notice
 *   covered (`src/notice-cursors.ts`). Events at or below it are skipped, so a restart, a watcher replay or a re-sweep
 *   posts nothing again. The cursor moves only after the synthetic post is accepted, so a refused post is retried and
 *   never counted as delivered; two works with different coordinators keep independent cursors.
 * - **How often:** changes are coalesced per target, a target gets at most one notice per 60 s, and one notice names at
 *   most 20 works, then "and N more", and points at `boxd_status({ since })`. A queued item keeps the anchor of the
 *   first unseen change for `since` and the newest sequence the notice covers, so the cursor can advance past both.
 * - **Only to an idle target:** a notice waits while the target session runs, so a message read after a long run names
 *   the phase current then, not the one it had when the run began. The held changes keep their first unseen anchor and
 *   the newest phase per work until the target is idle.
 * - **What they say:** only the plugin's own words. Work ids (checked against the work-id pattern), phases and
 *   outcomes from their fixed sets, codes from the §5 table (anything else is `RUN_FAILED`), and a cursor. Never
 *   `lastText` or any other guest text, because a notice lands in the coordinator's context.
 */
import { isCode } from "./errors.js"
import type { NoticeCursors } from "./notice-cursors.js"
import type { Notices as NoticeMode } from "./options.js"
import { PHASES, type SavedState } from "./ledger/types.js"
import type { WorkEvent } from "./ports.js"
import { reasonOf } from "./redact.js"
import type { SessionAccess } from "./services.js"

/** A target gets at most one notice per this long. */
export const NOTICE_INTERVAL_MS = 60_000
/** One notice names at most this many works. */
export const NOTICE_MAX_WORKS = 20
/** Status's health keeps this many dropped notices. */
const DROPPED_KEPT = 20

const WORK_ID = /^[a-z][a-z0-9-]{0,24}$/
const OUTCOMES = new Set(["completed", "failed", "aborted"])
const ASLEEP_BY: Readonly<Record<string, string>> = { boxd_sleep: "boxd_sleep", automation: "automation", "idle-or-cli": "idle" }

/** A dropped notice, for status's `health.notices`: the session, why, and when. Plugin words only. */
export interface DroppedNotice {
  readonly session: string
  readonly dropped: string
  readonly at: string
}

export interface Pending {
  /** The newest change's fields, with `seq` the anchor: the first change this notice has not delivered yet. */
  readonly event: WorkEvent
  readonly saved: SavedState
  /** The newest sequence this item covers; the event's own `seq` when it is the only change (as in the text tests). */
  readonly covered?: number
}

export interface NoticeDeps {
  readonly mode: () => NoticeMode
  readonly sessions: Pick<SessionAccess, "get" | "synthetic">
  readonly now: () => Date
  /** The durable high-water mark per target session; updated only after the host accepts a notice. */
  readonly cursors: NoticeCursors
  /**
   * Clears `session.notify` on every open work that names this session, after a drop; `cause` says the session is gone
   * (its works are orphans), and is absent when the host only refused the notice. Never throws.
   */
  readonly unsubscribe: (session: string, cause?: GoneCause) => Promise<void>
  /** Records a problem for status's notices area. Never throws. */
  readonly report?: (problem: string) => void
}

/** One work's change in a notice: `review-api idle (completed, not saved)`. Plugin words only. */
export function noticeItem(event: WorkEvent, saved: SavedState): string | undefined {
  if (!WORK_ID.test(event.workId) || !PHASES.includes(event.to)) return undefined
  const code = event.code === undefined ? undefined : isCode(event.code) ? event.code : "RUN_FAILED"
  if (event.to === "idle") {
    const outcome = event.outcome && OUTCOMES.has(event.outcome) ? event.outcome : null
    // A failed run, or an idle work with a code (its session is missing), reads as status's attention does.
    if (outcome === "failed" || code) return `${event.workId} failed (${code ?? "RUN_FAILED"})`
    const facts = [...(outcome ? [outcome] : []), saved === "fresh" ? "saved" : "not saved"]
    return `${event.workId} idle (${facts.join(", ")})`
  }
  if (event.to === "asleep") {
    const by = event.asleepBy ? ASLEEP_BY[event.asleepBy] : undefined
    return `${event.workId} asleep${by ? ` (${by})` : ""}`
  }
  if (event.needsInput === "form" || event.needsInput === "permission") return `${event.workId} ${event.to} (waits on a ${event.needsInput})`
  return `${event.workId} ${event.to}${code ? ` (${code})` : ""}`
}

/**
 * The notice for one target: at most 20 works, then "and N more", and the cursor to read the rest with. `delivered` is
 * the target's highest covered sequence: the notice never points behind it, even when the first queued change was
 * already covered by an earlier notice from another process.
 */
export function noticeText(items: readonly Pending[], delivered = 0): string | undefined {
  const lines = items.map((item) => noticeItem(item.event, item.saved)).filter((line): line is string => line !== undefined)
  if (!lines.length) return undefined
  const since = Math.max(delivered, Math.min(...items.map((item) => item.event.seq)) - 1)
  const shown = lines.slice(0, NOTICE_MAX_WORKS)
  const more = lines.length - shown.length
  const works = `${lines.length} ${lines.length === 1 ? "work" : "works"} changed`
  return `boxd: ${works} — ${shown.join("; ")}${more > 0 ? `; and ${more} more` : ""}. boxd_status({ since: ${since} }) has the details.`
}

/**
 * True for the host's answer that a session does not exist (`Session.NotFoundError` on every tested host). Only this
 * answer means "gone": any other error from `ctx.session.get` (a busy host, a hiccup) says nothing about the session.
 */
export function isNotFound(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const { name, _tag: tag, message } = error as { name?: unknown; _tag?: unknown; message?: unknown }
  return [name, tag].some((value) => typeof value === "string" && /NotFound/i.test(value)) || (typeof message === "string" && /\bnot found\b/i.test(message))
}

/** What the host says about a session: present (and a root, not archived), gone for good, or unknown for now. */
export type GoneCause = "deleted" | "archived" | "reparented"
export type TargetCheck =
  | { readonly state: "ok"; readonly running: boolean }
  | { readonly state: "gone"; readonly why: string; readonly cause: GoneCause }
  | { readonly state: "unknown" }

const GONE: Readonly<Record<GoneCause, string>> = { deleted: "the session is gone", archived: "the session is archived", reparented: "the session now has a parent" }
const gone = (cause: GoneCause): TargetCheck => ({ state: "gone", why: GONE[cause], cause })

/** A host time as epoch milliseconds: the API may hand a number, a Date, an ISO string or an Effect DateTime. */
const instantOf = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (value instanceof Date) return value.getTime()
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? undefined : parsed
  }
  if (value && typeof value === "object" && "epochMilliseconds" in value) {
    const epoch = (value as { readonly epochMilliseconds?: unknown }).epochMilliseconds
    return typeof epoch === "number" && Number.isFinite(epoch) ? epoch : undefined
  }
  return undefined
}

/** True while the session's most recent execution has started and its last one has not ended after it. */
const runningNow = (time: { readonly busy?: unknown; readonly idle?: unknown } | undefined): boolean => {
  const busy = instantOf(time?.busy)
  const idle = instantOf(time?.idle)
  return busy !== undefined && (idle === undefined || busy > idle)
}

export async function checkTarget(sessions: Pick<SessionAccess, "get">, target: string): Promise<TargetCheck> {
  let info: { readonly parentID?: unknown; readonly time?: { readonly archived?: unknown; readonly busy?: unknown; readonly idle?: unknown } } | undefined
  try {
    info = (await sessions.get({ sessionID: target } as never)) as typeof info
  } catch (error) {
    return isNotFound(error) ? gone("deleted") : { state: "unknown" }
  }
  if (!info) return gone("deleted")
  if (info.time?.archived !== undefined && info.time.archived !== null) return gone("archived")
  if (typeof info.parentID === "string" && info.parentID !== "") return gone("reparented")
  return { state: "ok", running: runningNow(info.time) }
}

export class NoticeQueue {
  private readonly pending = new Map<string, Map<string, Pending>>()
  private readonly lastSent = new Map<string, number>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly flushing = new Set<Promise<void>>()
  private readonly droppedList: DroppedNotice[] = []
  /** Targets whose notice is being checked or posted: a second post for one waits for it, then for its minute. */
  private readonly inFlight = new Set<string>()
  private stopped = false
  /** While a sweep runs, nothing is posted: its changes go out together when it ends. */
  private held = 0
  private readonly deps: NoticeDeps

  constructor(deps: NoticeDeps) {
    this.deps = deps
  }

  /** Queues one event for its work's coordinator; the newest change per work wins. */
  enqueue(event: WorkEvent, target: string | undefined, saved: SavedState): void {
    if (this.stopped || !target || this.deps.mode() === "off") return
    const works = this.pending.get(target) ?? new Map<string, Pending>()
    const earlier = works.get(event.workId)
    // The newest change per work, with the anchor of the first change still unseen and the newest sequence it covers.
    works.set(event.workId, {
      event: earlier ? { ...event, seq: Math.min(earlier.event.seq, event.seq) } : event,
      saved,
      covered: Math.max(event.seq, earlier?.covered ?? 0),
    })
    this.pending.set(target, works)
    this.schedule(target)
  }

  /** Holds every post until `release`, so one sweep's changes coalesce into one notice per target. */
  hold(): void {
    this.held += 1
  }

  release(): void {
    this.held = Math.max(0, this.held - 1)
    if (this.held === 0) for (const target of this.pending.keys()) this.schedule(target)
  }

  dropped(): readonly DroppedNotice[] {
    return [...this.droppedList]
  }

  /** Posts every target that is due now, without waiting for its timer: for tests and for disposal. */
  async flushDue(): Promise<void> {
    await Promise.all([...this.pending.keys()].filter((target) => this.due(target) <= 0).map((target) => this.flush(target)))
    await Promise.all([...this.flushing])
  }

  async stop(): Promise<void> {
    this.stopped = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    await Promise.all([...this.flushing])
  }

  private due(target: string): number {
    const last = this.lastSent.get(target)
    return last === undefined ? 0 : last + NOTICE_INTERVAL_MS - this.deps.now().getTime()
  }

  private schedule(target: string): void {
    if (this.timers.has(target)) return
    const timer = setTimeout(() => {
      this.timers.delete(target)
      void this.flush(target)
    }, Math.max(0, this.due(target)))
    timer.unref?.()
    this.timers.set(target, timer)
  }

  private flush(target: string): Promise<void> {
    const run = this.post(target).finally(() => this.flushing.delete(run))
    this.flushing.add(run)
    return run
  }

  private async post(target: string): Promise<void> {
    if (this.stopped || this.held > 0 || this.inFlight.has(target)) return
    const works = this.pending.get(target)
    if (!works?.size) return
    if (this.due(target) > 0) return this.schedule(target)
    this.inFlight.add(target)
    try {
      await this.send(target, works)
    } finally {
      this.inFlight.delete(target)
      // A change that arrived meanwhile waits for this target's next minute.
      if (!this.stopped && this.pending.get(target)?.size) this.schedule(target)
    }
  }

  private async send(target: string, works: Map<string, Pending>): Promise<void> {
    this.pending.delete(target)
    const items = [...works.entries()].sort((a, b) => a[1].event.seq - b[1].event.seq)
    const mode = this.deps.mode()
    if (!items.length || mode === "off") return
    let delivered = 0
    try {
      delivered = await this.deps.cursors.covered(target)
    } catch (error) {
      // No cursor is known: deliver rather than lose the change, and say why a repeat is possible.
      this.deps.report?.(`A notice cursor could not be read, so a change may be announced twice: ${reasonOf(error)}.`)
    }
    // An event at or below the saved cursor is settled: a previous notice, in this process or another, covered it.
    const unseen = items.filter(([, item]) => (item.covered ?? item.event.seq) > delivered)
    if (!unseen.length) return
    const text = noticeText(unseen.map(([, item]) => item), delivered)
    if (!text) return
    // The minute starts now, before any await, so no second notice can pass the check meanwhile.
    this.lastSent.set(target, this.deps.now().getTime())
    const check = await checkTarget(this.deps.sessions, target)
    if (check.state === "gone") return this.drop(target, check.why, check.cause)
    if (check.state === "unknown" || check.running) {
      // The host did not say, or the session is running: keep the unseen changes (newer ones win) and try at the next
      // minute. A notice read after a long run then names the phase current when it is read, not the one before it.
      const later = this.pending.get(target) ?? new Map<string, Pending>()
      for (const [workId, item] of unseen) if (!later.has(workId)) later.set(workId, item)
      this.pending.set(target, later)
      return
    }
    const post = (resume: boolean) => this.deps.sessions.synthetic({ sessionID: target, text, description: "boxd notice", delivery: "queue", resume } as never)
    try {
      await post(mode === "wake")
    } catch {
      if (mode !== "wake") return this.drop(target, "the host refused the notice")
      try {
        // A wake the host refused (a conflict, the session ended or locked): once more, queue only.
        await post(false)
      } catch {
        return this.drop(target, "the host refused the notice twice")
      }
    }
    // Only an accepted post moves the cursor: a refused one is retried, and its change is never counted as delivered.
    const covered = Math.max(...unseen.map(([, item]) => item.covered ?? item.event.seq))
    try {
      await this.deps.cursors.advance(target, covered)
    } catch (error) {
      this.deps.report?.(`A notice was delivered but its cursor was not saved, so a restart may repeat it: ${reasonOf(error)}.`)
    }
  }

  private async drop(target: string, why: string, cause?: GoneCause): Promise<void> {
    this.droppedList.push({ session: target, dropped: why, at: this.deps.now().toISOString() })
    if (this.droppedList.length > DROPPED_KEPT) this.droppedList.splice(0, this.droppedList.length - DROPPED_KEPT)
    await this.deps.unsubscribe(target, cause)
  }
}
