/**
 * `boxd_sleep` (design §3.7, §C.3): hibernate a work's machine, by its recorded id. It always works, saved or not: a
 * work that cannot be harvested must still have an exit from billing. An unsaved last prompt is recorded as
 * `UNHARVESTED_SLEEP`. One `machine get` (the by-id check) and one `machine hibernate`; no config write, because the
 * platform bounds were set at creation. A slot work stops only its own server, and the shared machine is hibernated
 * only once every open work on it is asleep, decided under the machine's lock. Package C2 owns this file.
 */
import { BoxdError } from "../errors.js"
import type { Phase, SleptBy, WorkRecord } from "../ledger/types.js"
import type { ChangeTarget, MachineId, MachineName, OpContext, Owned, Region } from "../ports.js"
import type { SleepResult } from "../results.js"
import { watchHandle } from "../watch.js"
import { doneOf } from "./model.js"
import { asleep, machineOf, nowIso, openRecord, withTarget, withWarning, type WorkContext, type Services } from "./sessions-common.js"

export interface SleepItem {
  readonly workId: string
}

export async function sleepWork(services: Services, item: SleepItem, context: WorkContext): Promise<SleepResult> {
  const { op } = context
  const by: SleptBy = context.by === "automation" ? "automation" : "boxd_sleep"
  /** The shared machine whose hibernation is decided after this work's record says asleep. */
  let shared: { readonly region: Region; readonly machine: MachineName; readonly machineId: MachineId } | undefined
  /** The phase before this sleep, read from the record so a repeat does not append a second asleep event. */
  let from: Phase | null = null
  return services.ledger.update(
    [item.workId],
    async (current) => {
      const record = openRecord(current.get(item.workId), item.workId)
      const machine = await machineOf(services, record, op)
      from = record.slept !== undefined ? "asleep" : (services.watch.snapshot().works.find((work) => work.workId === item.workId)?.phase ?? null)
      if (record.slot === true) shared = { region: machine.region, machine: record.machine, machineId: machine.machineId }
      // A machine already asleep is slept: no second hibernate, and never an exec that would wake it. A slot work stops
      // only its own server; the machine goes when every open work on it is asleep (after this record is written).
      await withTarget(services, record, machine, op, async (owned) =>
        asleep(owned.status) ? undefined : record.slot === true ? services.guest.stop(owned.target, { slot: record.workId }, op).then(() => undefined) : hibernate(services, owned.target, op),
      )
      const at = nowIso(services)
      const unsaved = record.lastSubmit !== undefined && services.ledger.saved(record) !== "fresh"
      // A done report a read has seen but no write has kept yet rides along, so it survives the sleep.
      const done = doneOf(record, watchHandle(services.watch)?.observed(record.workId))
      const next: WorkRecord = {
        ...record,
        machineId: machine.machineId,
        slept: { at, by },
        touchedAt: at,
        ...(done ? { done } : {}),
        ...(unsaved ? { warnings: withWarning(record.warnings, "UNHARVESTED_SLEEP", at) } : {}),
      }
      const result: SleepResult = {
        state: "asleep",
        workId: record.workId,
        machine: record.machine,
        region: machine.region,
        ...(unsaved ? { warning: "UNHARVESTED_SLEEP" as const } : {}),
        next: unsaved
          ? `The last prompt is not saved on this laptop. When you need it: boxd_resume({ workId: "${record.workId}" }), then boxd_harvest({ workId: "${record.workId}" }).`
          : `It keeps its disk, memory and session; boxd_submit({ workId: "${record.workId}", text }) wakes it, and boxd_drop({ workId: "${record.workId}" }) destroys it.`,
      }
      return { write: [next], value: result }
    },
    op,
  ).then(async (result) => {
    await recordAsleep(services, item.workId, by, from, op)
    if (shared) await hibernateSharedIfAllAsleep(services, shared, op)
    return result
  })
}

/**
 * Hibernates a shared machine once every open work on it is asleep, under its lock; a work still awake keeps it
 * running for its slot. A machine others have already removed, or one whose hibernation failed, leaves the works asleep
 * and is reported, never un-slept.
 */
async function hibernateSharedIfAllAsleep(
  services: Services,
  shared: { readonly region: Region; readonly machine: MachineName; readonly machineId: MachineId },
  op: OpContext,
): Promise<void> {
  try {
    await services.runner.withMachineLock({ id: shared.machineId }, op, async () => {
      const open = (await services.ledger.list({}, op)).filter((other) => other.state === "open" && other.machine === shared.machine && other.region === shared.region)
      if (open.length === 0 || open.some((other) => other.slot !== true || other.slept === undefined)) return
      let owned: Owned
      try {
        owned = await services.boxd.checkOwned(shared.region, shared.machine, shared.machineId, op)
      } catch (error) {
        if (error instanceof BoxdError && error.code === "BOXD_FAILED" && (error.details.kind === "missing" || error.details.kind === "elsewhere")) return
        throw error
      }
      if (!asleep(owned.status)) await hibernate(services, owned.target, op)
    })
  } catch (error) {
    services.report("sleep", `The shared machine ${shared.machine} kept running after its last work slept: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Hibernates. A machine that is already hibernated may refuse a second hibernate: a refusal is read back with one
 * `machine get`, and a machine that is hibernated counts as slept.
 */
async function hibernate(services: Services, target: ChangeTarget, op: OpContext): Promise<void> {
  try {
    await services.boxd.hibernate(target, op)
  } catch (error) {
    if (!(error instanceof BoxdError) || error.code !== "BOXD_FAILED") throw error
    const info = await services.boxd.get(target.region, target.machineId, op).catch(() => undefined)
    if (info?.status !== "hibernated") throw error
  }
}

/** The phase change, in the event log: an idle work's phase changes only by a change tool, which records it. */
async function recordAsleep(services: Services, workId: string, by: SleptBy, from: Phase | null, op: OpContext): Promise<void> {
  if (from === "asleep") return
  await services.ledger.appendEvent({ at: nowIso(services), workId, from, to: "asleep", asleepBy: by }, op).catch((error) => {
    services.report("events", `The asleep event for ${workId} was not recorded: ${error instanceof Error ? error.message : String(error)}`)
  })
}
