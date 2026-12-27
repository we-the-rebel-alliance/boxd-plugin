/**
 * The ledger's durable copy on a registry machine (boxd-plugin#129): `oc-reg-<ledgerId>`, labelled `owner=boxd`,
 * `role=registry` and `ledger=<id>`, made on first need in the region of the ledger's oldest work that boxd has not
 * refused, else in the first region the option `regions` allows that the organisation has enabled, with scheduled disk
 * backups every 24 hours and boxd's own auto-hibernate left on.
 *
 * The watcher's sweep calls `sync`: it copies the `ledger-id` file, every work record, every stored export, the patch
 * and each `untracked/` set whose digest changed, and never a lock, a temp file, `index.json` or `events.jsonl`. A file
 * is copied whole over its old copy, and an `untracked/` set moves only after all of its files arrived, so a failed
 * copy leaves the last good copy as it was. No tool call waits for the copy.
 *
 * Two OpenCode processes may share one ledger (`docs/guides/switchover.md`), so the copy is one process at a time:
 * `sync` takes `registry.lock` beside the ledger and skips its tick when a live process holds it, reads `registry.json`
 * again under that lock (the other process's copy is the state this one continues from), and writes it back before it
 * lets the lock go. `boxd_ensure({ select: "registry" })` holds the same lock around its restore, so a sweep's copy
 * never uploads a work list made of the works a restore has written so far.
 */
import { createHash, randomBytes } from "node:crypto"
import { lstat, readdir, readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { guardPaid, notePaid } from "../cost/spend.js"
import { BoxdError, boxdError, isBoxdError } from "../errors.js"
import { digestFile, ensureDir, errnoOf, exists, remove, writeJsonAtomic, type Digest } from "../ledger/fsx.js"
import { acquireLock, type LockHandle } from "../ledger/lock.js"
import { LEDGER_PATHS, WORK_FILES } from "../ledger/types.js"
import type { WorkRecord } from "../ledger/types.js"
import { asleep, untilRunning } from "../fleet/sessions-common.js"
import { REGIONS, REGISTRY_LABELS, REGISTRY_PREFIX, TIMEOUTS, type ChangeTarget, type MachineId, type MachineName, type MachineRow, type MachineStatus, type OpContext, type Region } from "../ports.js"
import type { RegistryStatus } from "../results.js"
import type { CoreServices } from "../services.js"

/** The registry's folder on its machine: one folder per ledger id, mirroring the laptop's ledger root below it. */
export const REGISTRY_HOME = "/home/boxd/.boxd-plugin/registry"
/** The registry machine's scheduled disk backups. */
export const REGISTRY_BACKUPS = "24h"
/** A complete copy older than one sweep says so in status; the watcher sweeps every minute. */
export const REGISTRY_LAG_MS = 60_000
/** The local cache of what the registry holds; not part of the ledger itself. */
const STATE_FILE = "registry.json"
/** The local state's format; a bump copies the whole ledger again, which rewrites an older copy's layout. */
const STATE_FORMAT = 2
/** The manifest's format, which a rebuilt operator's restore reads. */
const MANIFEST_FORMAT = 1
const WORK_ID = /^[a-z][a-z0-9-]{0,24}$/
const EXPORT = /^ses_[A-Za-z0-9_-]{1,80}\.json$/

interface FileStamp extends Digest {
  /** A folder is moved only after every file in it arrived. */
  readonly folder?: true
}

interface CopyState {
  readonly format: typeof STATE_FORMAT
  readonly ledgerId: string
  readonly machine: { readonly name: MachineName; readonly region: Region; readonly id: MachineId }
  /** Whether `backups.period` was already set on this machine. */
  readonly configured: boolean
  lastCopyAt?: string
  works: readonly string[]
  files: Readonly<Record<string, FileStamp>>
  failure?: { readonly at: string; readonly reason: string }
}

/** One local file or folder the registry holds, and where it is on this laptop. */
interface Entry {
  readonly key: string
  readonly source: string
  readonly stamp: FileStamp
}

export interface RegistrySyncOptions {
  /** Whether this sync may create a new registry machine when none exists. Defaults to true for direct callers. */
  readonly create?: boolean
}

export interface Registry {
  /** One copy attempt: adopt or (when allowed) make the machine, then copy whatever changed. Never throws. */
  sync(context: OpContext, options?: RegistrySyncOptions): Promise<void>
  /** What status shows, or undefined until the first attempt. */
  status(): RegistryStatus | undefined
}

type RegistryCore = Pick<CoreServices, "ledger" | "boxd" | "runner" | "clock" | "ledgerRoot" | "report" | "options">

const reasonOf = (error: unknown) => (error instanceof Error ? (error.message.split("\n")[0] ?? error.message).slice(0, 200) : String(error).slice(0, 200))

const stampEqual = (left: FileStamp | undefined, right: FileStamp) => left !== undefined && left.bytes === right.bytes && left.sha256 === right.sha256 && left.folder === right.folder

/** A single-quoted shell word for a path the plugin itself made (absolute, no spaces, no quotes). */
const shell = (word: string) => `'${word.replace(/'/g, `'\\''`)}'`

/** boxd exec starts in /home/boxd: a path under it is relative there, which the fake CLI's guest disk also understands. */
const inHome = (path: string) => (path.startsWith("/home/boxd/") ? path.slice("/home/boxd/".length) : path)

/** boxd's refusal of a create whose name is taken in that region: another process made this ledger's registry first. */
const TAKEN = /\balready exists\b/i

export function createRegistry(core: RegistryCore): Registry {
  let state: CopyState | undefined
  let startedAt: number | undefined
  let running: Promise<void> | undefined

  const now = () => core.clock.now()
  const statePath = () => join(core.ledgerRoot, STATE_FILE)
  const lockPath = () => join(core.ledgerRoot, LEDGER_PATHS.registryLock)
  const remoteRoot = (ledgerId: string) => `${REGISTRY_HOME}/${ledgerId}`

  /**
   * `registry.json` as it is on disk now: another process sharing this ledger may have copied since this one last read
   * it, and its files and `lastCopyAt` are the state this copy continues from.
   */
  async function load(): Promise<void> {
    state = undefined
    try {
      const parsed = JSON.parse(await readFile(statePath(), "utf8")) as Partial<CopyState>
      if (
        parsed.format === STATE_FORMAT &&
        typeof parsed.ledgerId === "string" &&
        parsed.machine &&
        typeof parsed.machine.name === "string" &&
        typeof parsed.machine.region === "string" &&
        typeof parsed.machine.id === "string"
      ) {
        state = {
          format: STATE_FORMAT,
          ledgerId: parsed.ledgerId,
          machine: { name: parsed.machine.name, region: parsed.machine.region, id: parsed.machine.id },
          configured: parsed.configured === true,
          ...(typeof parsed.lastCopyAt === "string" ? { lastCopyAt: parsed.lastCopyAt } : {}),
          works: Array.isArray(parsed.works) ? parsed.works.filter((id): id is string => typeof id === "string" && WORK_ID.test(id)) : [],
          files: parsed.files && typeof parsed.files === "object" ? (parsed.files as Record<string, FileStamp>) : {},
          ...(parsed.failure && typeof parsed.failure.at === "string" && typeof parsed.failure.reason === "string" ? { failure: parsed.failure } : {}),
        }
      }
    } catch (error) {
      if (errnoOf(error) !== "ENOENT") core.report("registry", `The registry's local state could not be read: ${reasonOf(error)}.`)
    }
  }

  async function save(): Promise<void> {
    if (!state) return
    await writeJsonAtomic(statePath(), state)
  }

  /** The regions the option `regions` from `src/watch.ts` allows: the fallback and every retry stay among them. */
  const allowed = (): readonly Region[] => REGIONS.filter((region) => core.options.regions.includes(region))

  /**
   * The regions a registry may be placed in now: the allowed ones minus the regions boxd has refused for this
   * organisation (`boxd.notEnabled`). The option `regions` bounds the fallback and the retry; a record that already
   * names an enabled region places the registry there, as the fleet keeps a work in its own region.
   */
  function enabled(): readonly Region[] {
    const off = core.boxd.notEnabled()
    return allowed().filter((region) => !off.has(region))
  }

  /**
   * The region of the ledger's oldest work that names one the organisation has enabled: a record whose create was
   * refused `region-not-enabled` holds no machine there, and neither does a record whose region boxd says is not
   * enabled, so both are passed over.
   */
  function firstRegion(records: readonly WorkRecord[]): Region | undefined {
    const off = core.boxd.notEnabled()
    const sorted = [...records].sort((left, right) => {
      const at = Date.parse(left.createdAt)
      const other = Date.parse(right.createdAt)
      return (Number.isNaN(at) ? Number.MAX_SAFE_INTEGER : at) - (Number.isNaN(other) ? Number.MAX_SAFE_INTEGER : other) || left.workId.localeCompare(right.workId)
    })
    return sorted.find((record) => record.region !== null && record.pendingCreate?.refused === undefined && !off.has(record.region))?.region ?? undefined
  }

  /**
   * Where the registry machine goes: the oldest work's enabled region, else the first enabled region the option
   * `regions` allows. Undefined when every allowed region is one boxd has refused.
   */
  function place(records: readonly WorkRecord[]): Region | undefined {
    return firstRegion(records) ?? enabled()[0]
  }

  /** The listing row of this ledger's registry, by its name and its labels. */
  function rowOf(machines: readonly MachineRow[], ledgerId: string): MachineRow | undefined {
    const name = `${REGISTRY_PREFIX}${ledgerId}`
    return machines.find((machine) => machine.name === name && machine.labels.role === REGISTRY_LABELS.role && machine.labels.ledger === ledgerId)
  }

  /** The registry machine as this attempt read it: its target, the status that same answer showed, and its backup setting. */
  interface Ensured {
    readonly target: ChangeTarget
    readonly status: MachineStatus
    readonly configured: boolean
  }

  /**
   * The registry machine, adopted when it exists and (when `allowCreate` is true) made in `region` when it does not. A
   * create boxd refuses as a region the organisation has not enabled made no machine: the region is ruled out and the
   * registry is placed in the next enabled region in this same attempt, rather than failing every sweep on it.
   */
  async function ensureMachine(region: Region, ledgerId: string, context: OpContext, allowCreate: boolean): Promise<Ensured | undefined> {
    const name = `${REGISTRY_PREFIX}${ledgerId}` as MachineName
    const listing = await core.boxd.list({ maxAgeMs: TIMEOUTS.phaseListingMaxAgeMs }, context)
    const row = rowOf(listing.machines, ledgerId)
    if (row) return adopt(row.region, ledgerId, context)
    if (!allowCreate) return undefined
    const tried = new Set<Region>()
    for (let where: Region | undefined = region; where !== undefined; where = enabled().find((candidate) => !tried.has(candidate))) {
      tried.add(where)
      try {
        const create = { kind: "registry.create" as const, machine: name, region: where, createsMachine: true, hoursMax: null }
        const created = await core.runner.withMachineLock({ create: { region: where, name } }, context, async () => {
          await guardPaid(core, context, create)
          const made = await core.boxd.create({ kind: "registry", region: where, name, ledger: ledgerId }, context)
          notePaid(context.call.callId, create)
          return made
        })
        return { target: created.owned.target, status: created.owned.status, configured: false }
      } catch (error) {
        // Another process sharing this ledger made this ledger's registry between the listing and the create: take it.
        if (error instanceof BoxdError && TAKEN.test(error.what)) {
          const found = await core.boxd.get(where, name, context).catch(() => undefined)
          if (found) return adopt(where, ledgerId, context)
        }
        // The CLI port added the region to `notEnabled`, so `enabled()` now leaves it out and the next pass places the
        // registry elsewhere. With every allowed region refused, the throw below covers all of them.
        if (!isBoxdError(error, "REGION_DISABLED")) throw error
      }
    }
    throw boxdError("REGION_DISABLED", `Every region the option "regions" allows is one boxd says the organisation has not enabled, so the machine ${name} was not made.`)
  }

  /** This ledger's registry in `region`, read again and checked by the labels that make it this ledger's, until it is one. */
  async function adopt(region: Region, ledgerId: string, context: OpContext): Promise<Ensured> {
    const name = `${REGISTRY_PREFIX}${ledgerId}` as MachineName
    const info = await core.boxd.get(region, name, context)
    if (info.name !== name || info.labels.role !== REGISTRY_LABELS.role || info.labels.ledger !== ledgerId) {
      throw new Error(`The machine named ${name} in ${region} is not this ledger's registry.`)
    }
    const owned = await core.boxd.checkOwned(region, name, info.id, context)
    return { target: owned.target, status: owned.status, configured: state?.machine.id === info.id && state.configured }
  }

  /**
   * A sleeping registry machine woken before a copy, and every machine still `starting` waited for: `machine cp` does
   * not wake a cold machine, and a copy to one still booting fails. Only a copy that has something to send calls this,
   * so an idle registry stays hibernated (boxd-plugin#246). The caller holds the machine lock.
   */
  async function readyForCopy(ensured: Ensured, context: OpContext): Promise<void> {
    if (asleep(ensured.status)) {
      const wake = { kind: "registry.wake" as const, machine: ensured.target.name, region: ensured.target.region, hoursMax: null }
      await guardPaid(core, context, wake)
      await core.boxd.wake(ensured.target, context)
      notePaid(context.call.callId, wake)
    }
    if (asleep(ensured.status) || ensured.status === "starting") await untilRunning(core, ensured.target, context)
  }

  /** Sets the backup schedule once per machine; a failed setting is retried by the next sweep. */
  async function configure(target: ChangeTarget, already: boolean, context: OpContext): Promise<boolean> {
    if (already) return true
    await core.runner.withMachineLock({ id: target.machineId }, context, () => core.boxd.setBackups(target, REGISTRY_BACKUPS, context))
    return true
  }

  /** Every ledger file the copy holds: the id, records, exports, patches and each untracked set. */
  async function entries(): Promise<Entry[]> {
    const found: Entry[] = []
    const add = async (key: string, source: string): Promise<boolean> => {
      try {
        const stamp = await digestFile(source)
        found.push({ key, source, stamp })
        return true
      } catch (error) {
        if (errnoOf(error) === "ENOENT") return false
        throw error
      }
    }
    await add("ledger-id", join(core.ledgerRoot, LEDGER_PATHS.id))
    let names: string[] = []
    try {
      names = await readdir(join(core.ledgerRoot, LEDGER_PATHS.works))
    } catch (error) {
      if (errnoOf(error) !== "ENOENT") throw error
    }
    for (const workId of names.filter((name) => WORK_ID.test(name)).sort()) {
      const folder = join(core.ledgerRoot, LEDGER_PATHS.works, workId)
      await add(`v1/works/${workId}/${WORK_FILES.record}`, join(folder, WORK_FILES.record))
      let exports: string[] = []
      try {
        exports = await readdir(join(folder, WORK_FILES.exports))
      } catch (error) {
        if (errnoOf(error) !== "ENOENT" && errnoOf(error) !== "ENOTDIR") throw error
      }
      for (const name of exports.filter((file) => EXPORT.test(file)).sort()) {
        await add(`v1/works/${workId}/${WORK_FILES.exports}/${name}`, join(folder, WORK_FILES.exports, name))
      }
      await add(`v1/works/${workId}/${WORK_FILES.patch}`, join(folder, WORK_FILES.patch))
      const untracked = await folderEntry(workId, join(folder, WORK_FILES.untracked))
      if (untracked) found.push(untracked)
    }
    return found.sort((left, right) => left.key.localeCompare(right.key))
  }

  /** One `untracked/` set as a single digest, so it moves only when the set changed. */
  async function folderEntry(workId: string, source: string): Promise<Entry | undefined> {
    if (!(await exists(source))) return undefined
    const hash = createHash("sha256")
    let bytes = 0
    const walk = async (dir: string, prefix: string): Promise<void> => {
      for (const name of (await readdir(dir)).sort()) {
        const path = join(dir, name)
        const info = await lstat(path)
        if (info.isDirectory()) await walk(path, prefix ? `${prefix}/${name}` : name)
        else if (info.isFile()) {
          const digest = await digestFile(path)
          bytes += digest.bytes
          hash.update(`${prefix ? `${prefix}/` : ""}${name}\0${digest.sha256}\n`)
        }
      }
    }
    await walk(source, "")
    return { key: `v1/works/${workId}/${WORK_FILES.untracked}`, source, stamp: { bytes, sha256: hash.digest("hex"), folder: true } }
  }

  /**
   * Stages every changed file, folder and the manifest, then moves them in one shell step: a copy that fails leaves
   * every old file and folder exactly as it was. boxd exec starts in /home/boxd, so its paths are relative there.
   */
  async function stageAndSwap(target: ChangeTarget, ledgerId: string, changed: readonly Entry[], manifest: string, context: OpContext): Promise<void> {
    const root = remoteRoot(ledgerId)
    const stageRoot = `${root}/.stage-${randomBytes(6).toString("hex")}`
    const directories = new Set<string>([inHome(root)])
    try {
      for (const entry of changed) {
        const stage = `${stageRoot}/${entry.key}`
        // boxd nests a copied folder under the path it is given, so a set is uploaded to its parent to land at its key.
        if (entry.stamp.folder) await core.boxd.copyTree(target, entry.source, dirname(stage), context)
        else await core.boxd.copyTo(target, entry.source, stage, context)
        directories.add(inHome(dirname(`${root}/${entry.key}`)))
      }
      const stagedManifest = `${stageRoot}/registry.json`
      await core.boxd.copyTo(target, manifest, stagedManifest, context)
      const script = ["set -e", ...[...directories].sort().map((directory) => `mkdir -p ${shell(directory)}`)]
      for (const entry of changed) {
        const stage = `${stageRoot}/${entry.key}`
        const destination = `${root}/${entry.key}`
        if (!entry.stamp.folder) {
          script.push(`mv -f ${shell(inHome(stage))} ${shell(inHome(destination))}`)
          continue
        }
        const old = `${destination}.old-${randomBytes(6).toString("hex")}`
        script.push(`rm -rf ${shell(inHome(old))}`)
        script.push(`if [ -d ${shell(inHome(destination))} ]; then mv ${shell(inHome(destination))} ${shell(inHome(old))}; fi`)
        script.push(`if mv ${shell(inHome(stage))} ${shell(inHome(destination))}; then rm -rf ${shell(inHome(old))}; else if [ -d ${shell(inHome(old))} ] && [ ! -e ${shell(inHome(destination))} ]; then mv ${shell(inHome(old))} ${shell(inHome(destination))}; fi; exit 1; fi`)
      }
      script.push(`mv -f ${shell(inHome(stagedManifest))} ${shell(inHome(`${root}/registry.json`))}`)
      script.push(`rm -rf ${shell(inHome(stageRoot))}`)
      const moved = await core.boxd.exec(target, script.join("; "), { timeoutSeconds: Math.ceil((TIMEOUTS.helperChange * 2) / 1000), json: true }, context)
      if (moved.code !== 0) throw new Error(`The registry could not move its staged copy into place: ${moved.stdout.slice(-200) || `exit ${moved.code}`}`)
    } catch (error) {
      await core.boxd.exec(target, `rm -rf ${shell(inHome(stageRoot))}`, { timeoutSeconds: Math.ceil(TIMEOUTS.helperChange / 1000), json: true }, context).catch(() => undefined)
      throw error
    }
  }

  /** The whole copy, holding `registry.lock` so no other process sharing this ledger copies at the same time. Never throws. */
  async function attempt(context: OpContext, allowCreate: boolean): Promise<void> {
    let lock: LockHandle | null = null
    try {
      await ensureDir(core.ledgerRoot)
      lock = await acquireLock(lockPath(), { purpose: "registry", waitMs: 0, ...(context.signal ? { signal: context.signal } : {}) })
      // Another live process is copying this ledger now: it has this tick's work, and its next one has the next change.
      if (!lock) return
      await copy(context, allowCreate)
      // Only the holder writes `registry.json`: one taken over meanwhile has its own state, and this one would undo it.
      if (await lock.holds()) await save()
      core.report("registry", undefined)
    } catch (error) {
      const at = now().toISOString()
      const reason = reasonOf(error)
      // The failure is this holder's state too, written before the lock goes and never over a successor's copy.
      if (lock && state && (await lock.holds().catch(() => false))) {
        state = { ...state, failure: { at, reason } }
        await save().catch(() => undefined)
      }
      // A stop is not a failed copy: nothing was attempted.
      if (!context.signal?.aborted) core.report("registry", `The ledger copy to its registry failed at ${at}: ${reason}.`)
    } finally {
      await lock?.release().catch(() => undefined)
    }
  }

  /** One pass under the lock: read the state as it is on disk, then copy whatever changed. Throws on failure. */
  async function copy(context: OpContext, allowCreate: boolean): Promise<void> {
    // The state another process may have written since this one last read it: its files never move twice.
    await load()
    // Without permission to create a registry, stay idle until one exists (no boxd listing or machine creation).
    if (!allowCreate && !state) return
    startedAt ??= now().getTime()
    const records = await core.ledger.list({ closed: true }, context)
    // The first work that names a region makes the registry; before that there is no region to place it in.
    if (!records.some((record) => record.region !== null)) return
    // The oldest work that names a region boxd has enabled, else the first enabled region: a registry is placed only
    // where a machine can be made, never in a region the organisation has refused (boxd-plugin#248).
    const region = place(records)
    if (!region) {
      core.report("registry", `The ledger copy to its registry is off: boxd says the organisation has enabled none of the regions the option "regions" allows (${allowed().join(", ")}).`)
      return
    }
    const ledgerId = await core.ledger.id(context)
    if (state && state.ledgerId !== ledgerId) state = undefined
    const ensured = await ensureMachine(region, ledgerId, context, allowCreate)
    if (!ensured) return
    const configured = await configure(ensured.target, ensured.configured, context)
    // A copy state belongs to one machine: a new or replaced registry starts empty and receives the whole ledger.
    const previous = state?.ledgerId === ledgerId && state.machine.id === ensured.target.machineId ? state : undefined
    state = {
      format: STATE_FORMAT,
      ledgerId,
      machine: { name: ensured.target.name, region: ensured.target.region, id: ensured.target.machineId },
      configured,
      ...(previous?.lastCopyAt ? { lastCopyAt: previous.lastCopyAt } : {}),
      works: previous?.works ?? [],
      files: previous?.files ?? {},
      ...(previous?.failure ? { failure: previous.failure } : {}),
    }
    const found = await entries()
    const changed = found.filter((entry) => !stampEqual(state?.files[entry.key], entry.stamp))
    const at = now().toISOString()
    const works = found.flatMap((entry) => {
      const workId = /^v1\/works\/([a-z][a-z0-9-]{0,24})\/work\.json$/.exec(entry.key)?.[1]
      return workId ? [workId] : []
    })
    if (changed.length) {
      const manifest = join(core.ledgerRoot, `.registry-manifest.${randomBytes(6).toString("hex")}.tmp`)
      try {
        await writeJsonAtomic(manifest, { format: MANIFEST_FORMAT, ledgerId, at, works, files: Object.fromEntries(found.map((entry) => [entry.key, entry.stamp])) })
        await core.runner.withMachineLock({ id: ensured.target.machineId }, context, async () => {
          await readyForCopy(ensured, context)
          await stageAndSwap(ensured.target, ledgerId, changed, manifest, context)
        })
      } finally {
        await remove(manifest)
      }
    }
    state = {
      format: STATE_FORMAT,
      ledgerId,
      machine: state.machine,
      configured,
      lastCopyAt: at,
      works,
      files: Object.fromEntries(found.map((entry) => [entry.key, entry.stamp])),
    }
  }

  return {
    async sync(context, options) {
      if (running) return running
      const allowCreate = options?.create ?? true
      running = attempt(context, allowCreate).finally(() => {
        running = undefined
      })
      return running
    },
    status() {
      if (!state) return undefined
      const at = now().getTime()
      const last = state.lastCopyAt === undefined ? Number.NaN : Date.parse(state.lastCopyAt)
      let warning: string | undefined
      if (state.failure && (Number.isNaN(last) || Date.parse(state.failure.at) >= last)) warning = `The ledger copy to its registry failed at ${state.failure.at}: ${state.failure.reason}.`
      else if (!Number.isNaN(last) && at - last > REGISTRY_LAG_MS) warning = `The ledger copy to its registry is more than one sweep behind: its last complete copy was at ${state.lastCopyAt}.`
      else if (Number.isNaN(last) && startedAt !== undefined && at - startedAt > REGISTRY_LAG_MS) warning = "The ledger copy to its registry has not completed a copy yet."
      return {
        machine: state.machine.name,
        region: state.machine.region,
        ...(state.lastCopyAt ? { lastCopyAt: state.lastCopyAt } : {}),
        works: state.works,
        ...(warning ? { warning } : {}),
      }
    },
  }
}
