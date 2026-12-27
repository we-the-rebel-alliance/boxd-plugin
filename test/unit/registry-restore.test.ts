// The registry restore (boxd-plugin#131): choose the registry, refuse a ledger with records, check every digest
// before writing, and a dry run that lists what it would restore and adopt.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { acquireLock } from "../../src/ledger/lock.js"
import { LEDGER_PATHS } from "../../src/ledger/types.js"
import { machineRuns } from "../../src/fleet/machines.js"
import { ACTIONS } from "../../src/handlers/actions.js"
import { previewHandler } from "../../src/handlers/plan.js"
import { createRegistry } from "../../src/registry/index.js"
import type { Listing, OpContext } from "../../src/ports.js"
import type { ListResult, OrphanResult } from "../../src/results.js"
import { startWorld as baseStartWorld, type World } from "../support/fleet-world.js"
const startWorld = (input: Parameters<typeof baseStartWorld>[0] = {}) =>
  baseStartWorld({ ...input, options: { spendCeiling: { machineHours: 1000 }, automation: "on", ...(input.options ?? {}) } })

setDefaultTimeout(60_000)

let world: World | undefined
afterEach(async () => {
  await world?.dispose()
  world = undefined
})

const registryOf = (w: World) => w.counter.fake.read().machines.find((machine) => machine.labels.role === "registry" && machine.status !== "destroyed")!
const remote = (w: World, machine: { id: string }, ledgerId: string, path: string) => join(w.counter.fake.disk(machine.id), "home/boxd/.boxd-plugin/registry", ledgerId, path)
const runsOf = (w: World) => machineRuns(w.services, { intervalMs: 50 })
const call = () => ({ sessionID: "ses_coordinator", agent: "build", messageID: "msg_1", id: "call_registry_restore", signal: new AbortController().signal, via: "rpc" as const })

async function copied(w: World, workIds: readonly string[]): Promise<{ readonly ledgerId: string; readonly registry: ReturnType<typeof registryOf> }> {
  await w.watcher.tick()
  const ledgerId = await w.ledger.id(w.context("id"))
  const registry = registryOf(w)
  for (const workId of workIds) {
    expect(existsSync(remote(w, registry, ledgerId, `v1/works/${workId}/work.json`))).toBe(true)
  }
  return { ledgerId, registry }
}

const restoredIds = (result: ListResult<OrphanResult>) => result.results.flatMap((item) => (item.state === "restored" && item.workId ? [item.workId] : []))
const adoptedIds = (result: ListResult<OrphanResult>) => result.results.flatMap((item) => (item.state === "adopted" && item.workId ? [item.workId] : []))

/** The registry machine's own fields the fresh read checks, as the fake state holds them. */
type RegistryState = { labels: Record<string, string>; sharing: string; isolated: boolean }

/** No ledger file was written: no id and no works tree. */
const notWritten = (w: World) => {
  expect(existsSync(join(w.root, "ledger-id"))).toBe(false)
  expect(existsSync(join(w.root, "v1", "works"))).toBe(false)
}

describe("boxd_ensure select registry", () => {
  test("restores the records from the registry copy, then adopts a work made after the last copy", async () => {
    world = await startWorld()
    const w = world
    await w.work("first")
    const untracked = join(w.root, "v1", "works", "first", "untracked", "src", "new.ts")
    mkdirSync(join(w.root, "v1", "works", "first", "untracked", "src"), { recursive: true })
    writeFileSync(untracked, "export const value = 1\n")
    const { ledgerId, registry } = await copied(w, ["first"])
    expect(readFileSync(remote(w, registry, ledgerId, "v1/works/first/untracked/src/new.ts"), "utf8")).toBe("export const value = 1\n")
    expect(existsSync(remote(w, registry, ledgerId, "v1/works/first/untracked/untracked"))).toBe(false)
    await w.work("later")
    rmSync(w.root, { recursive: true, force: true })

    const result = (await runsOf(w).boxd_ensure({ select: "registry" }, call())) as ListResult<OrphanResult>
    expect(result).toMatchObject({ select: "registry", state: "done" })
    expect(restoredIds(result)).toEqual(["first"])
    expect(adoptedIds(result)).toEqual(["later"])
    expect((await w.ledger.list({ closed: true }, w.context("list"))).map((record) => record.workId).sort()).toEqual(["first", "later"])
    expect(await w.ledger.currentId(w.context("id"))).toBe(ledgerId)
    expect(readFileSync(untracked, "utf8")).toBe("export const value = 1\n")
    expect(existsSync(join(w.root, "v1", "works", "first", "untracked", "untracked"))).toBe(false)
  })

  test("refuses two registries without a ledger id, and restores the one it names", async () => {
    world = await startWorld()
    const w = world
    await w.work("first")
    const { ledgerId, registry } = await copied(w, ["first"])
    expect(registry.labels.ledger).toBe(ledgerId)
    w.counter.fake.machine({ name: "oc-reg-aaaaaaaaaa", region: "nyc", labels: { owner: "boxd", role: "registry", ledger: "aaaaaaaaaa" } })
    rmSync(w.root, { recursive: true, force: true })

    const runs = runsOf(w)
    await expect(runs.boxd_ensure({ select: "registry" }, call())).rejects.toThrow(/REGISTRY_AMBIGUOUS/)
    const result = (await runs.boxd_ensure({ select: "registry", ledger: ledgerId }, call())) as ListResult<OrphanResult>
    expect(restoredIds(result)).toEqual(["first"])
  })

  test("refuses a ledger that already has records, and changes nothing", async () => {
    world = await startWorld()
    const w = world
    await w.work("first")
    const before = readFileSync(join(w.root, "v1", "works", "first", "work.json"), "utf8")

    await expect(runsOf(w).boxd_ensure({ select: "registry" }, call())).rejects.toThrow(/REGISTRY_NOT_EMPTY/)
    expect(readFileSync(join(w.root, "v1", "works", "first", "work.json"), "utf8")).toBe(before)
  })

  test("a digest mismatch writes nothing", async () => {
    world = await startWorld()
    const w = world
    await w.work("first")
    const { ledgerId, registry } = await copied(w, ["first"])
    const path = remote(w, registry, ledgerId, "v1/works/first/work.json")
    writeFileSync(path, `${readFileSync(path, "utf8")} `)
    rmSync(w.root, { recursive: true, force: true })

    await expect(runsOf(w).boxd_ensure({ select: "registry" }, call())).rejects.toThrow(/REGISTRY_INVALID/)
    expect(existsSync(join(w.root, "ledger-id"))).toBe(false)
    expect(existsSync(join(w.root, "v1", "works", "first", "work.json"))).toBe(false)
  })

  test("refuses a registry whose labels change before the fresh read, and writes nothing", async () => {
    const changes: Array<(machine: RegistryState) => void> = [
      (machine) => {
        machine.labels.owner = "not-boxd"
      },
      (machine) => {
        machine.labels.ledger = "abcdef1234"
      },
    ]
    for (const change of changes) {
      world = await startWorld()
      const w = world
      await w.work("first")
      await copied(w, ["first"])
      rmSync(w.root, { recursive: true, force: true })
      const runs = machineRuns(
        {
          ...w.services,
          boxd: {
            ...w.services.boxd,
            async list(settings: { readonly maxAgeMs: number }, context: OpContext): Promise<Listing> {
              const listing = await w.services.boxd.list(settings, context)
              w.counter.fake.update((state) => {
                const machine = state.machines.find((entry) => entry.labels.role === "registry")
                if (machine) change(machine)
              })
              return listing
            },
          },
        },
        { intervalMs: 50 },
      )
      await expect(runs.boxd_ensure({ select: "registry" }, call())).rejects.toThrow(/REGISTRY_INVALID/)
      notWritten(w)
      await w.dispose()
      world = undefined
    }
  })

  test("refuses a registry that is shared or isolated, and writes nothing", async () => {
    const changes: Array<(machine: RegistryState) => void> = [
      (machine) => {
        machine.sharing = "shared"
      },
      (machine) => {
        machine.isolated = true
      },
    ]
    for (const change of changes) {
      world = await startWorld()
      const w = world
      await w.work("first")
      await copied(w, ["first"])
      w.counter.fake.update((state) => {
        const machine = state.machines.find((entry) => entry.labels.role === "registry")
        if (machine) change(machine)
      })
      rmSync(w.root, { recursive: true, force: true })
      await expect(runsOf(w).boxd_ensure({ select: "registry" }, call())).rejects.toThrow(/REGISTRY_INVALID/)
      notWritten(w)
      await w.dispose()
      world = undefined
    }
  })

  test("a dry run lists the records and the later orphan, and writes nothing", async () => {
    world = await startWorld()
    const w = world
    await w.work("first")
    await copied(w, ["first"])
    await w.work("later")
    rmSync(w.root, { recursive: true, force: true })

    const result = (await runsOf(w).boxd_ensure({ select: "registry", dryRun: true }, call())) as ListResult<OrphanResult>
    expect(result).toMatchObject({ select: "registry", dryRun: true, state: "done" })
    const ids = result.results.flatMap((item) => ("workId" in item && item.workId ? [item.workId] : []))
    expect(ids).toEqual(expect.arrayContaining(["first", "later"]))
    expect(result.results.find((item) => "workId" in item && item.workId === "later")).toMatchObject({ state: "skipped" })
    expect(existsSync(join(w.root, "ledger-id"))).toBe(false)
    expect(existsSync(join(w.root, "v1", "works", "first", "work.json"))).toBe(false)
  })

  test("restores from a hibernated registry: it wakes the machine, waits until it runs, then copies", async () => {
    world = await startWorld()
    const w = world
    await w.work("first")
    const { ledgerId, registry } = await copied(w, ["first"])
    const copiedRecord = readFileSync(remote(w, registry, ledgerId, "v1/works/first/work.json"), "utf8")
    w.counter.fake.update((state) => {
      state.machines.find((entry) => entry.id === registry.id)!.status = "hibernated"
    })
    rmSync(w.root, { recursive: true, force: true })
    w.counter.reset()

    const result = (await runsOf(w).boxd_ensure({ select: "registry" }, call())) as ListResult<OrphanResult>
    expect(result).toMatchObject({ select: "registry", state: "done" })
    expect(restoredIds(result)).toEqual(["first"])
    expect(w.counter.fake.read().machines.find((entry) => entry.id === registry.id)!.status).toBe("running")
    const spawns = w.counter.spawns()
    const wake = spawns.find((spawn) => spawn.verb === "machine wake")
    expect(wake).toBeDefined()
    const firstCopy = spawns.find((spawn) => spawn.verb === "machine cp")
    expect(firstCopy).toBeDefined()
    // Between the wake and the copy, a fresh listing shows the machine running: the wait, not just the wake.
    expect(spawns.some((spawn) => spawn.verb === "machine list" && spawn.startedAt >= wake!.endedAt && spawn.endedAt <= firstCopy!.startedAt)).toBe(true)
    expect(readFileSync(join(w.root, "v1", "works", "first", "work.json"), "utf8")).toBe(copiedRecord)
    expect(await w.ledger.currentId(w.context("id"))).toBe(ledgerId)
  })

  test("a dry run refuses a registry that is not running, without waking, copying or writing anything", async () => {
    for (const status of ["hibernated", "starting", "other"] as const) {
      world = await startWorld()
      const w = world
      await w.work("first")
      const { ledgerId, registry } = await copied(w, ["first"])
      w.counter.fake.update((state) => {
        state.machines.find((entry) => entry.id === registry.id)!.status = status
      })
      rmSync(w.root, { recursive: true, force: true })
      w.counter.reset()

      const error = await runsOf(w)
        .boxd_ensure({ select: "registry", dryRun: true }, call())
        .then(
          () => undefined,
          (reason: unknown) => reason,
        )
      expect(error).toMatchObject({ code: status === "starting" ? "MACHINE_STARTING" : "MACHINE_ASLEEP" })
      expect(() => readFileSync(remote(w, registry, ledgerId, "v1/works/first/work.json"), "utf8")).not.toThrow()
      expect(w.counter.fake.read().machines.find((entry) => entry.id === registry.id)!.status).toBe(status)
      expect(w.counter.spawns().some((spawn) => spawn.verb === "machine wake" || spawn.verb === "machine cp")).toBe(false)
      notWritten(w)
      await w.dispose()
      world = undefined
    }
  })

  test("the preview's dry run leaves a hibernated registry asleep and writes nothing", async () => {
    world = await startWorld()
    const w = world
    await w.work("first")
    const { ledgerId, registry } = await copied(w, ["first"])
    w.counter.fake.update((state) => {
      state.machines.find((entry) => entry.id === registry.id)!.status = "hibernated"
    })
    rmSync(w.root, { recursive: true, force: true })
    w.counter.reset()
    const runs = runsOf(w)
    const ensure = ACTIONS.find((entry) => entry.commit === "ensure")!
    const error = await previewHandler(ensure, w.services, { boxd_ensure: runs.boxd_ensure } as never)
      .run({ select: "registry", dryRun: true }, call() as never)
      .then(
        () => undefined,
        (reason: unknown) => reason,
      )
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toMatch(/hibernated, and a dry run never wakes/)
    expect(() => readFileSync(remote(w, registry, ledgerId, "v1/works/first/work.json"), "utf8")).not.toThrow()
    expect(w.counter.fake.read().machines.find((entry) => entry.id === registry.id)!.status).toBe("hibernated")
    expect(w.counter.spawns().some((spawn) => spawn.verb === "machine wake" || spawn.verb === "machine cp")).toBe(false)
    notWritten(w)
  })
})

describe("a restore and a sync that start at once", () => {
  test("a sync started mid-restore copies nothing, and the next one copies every restored work", async () => {
    world = await startWorld()
    const w = world
    await w.work("first")
    await w.work("second")
    const { ledgerId } = await copied(w, ["first", "second"])
    rmSync(w.root, { recursive: true, force: true })
    const registry = createRegistry(w.services)
    // Hold the restore after its first record: a sweep's tick can run in that window, with the second record unwritten.
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    let imports = 0
    const slow = {
      ...w.services,
      ledger: {
        ...w.services.ledger,
        async importRecord(...args: Parameters<typeof w.services.ledger.importRecord>) {
          const record = await w.services.ledger.importRecord(...args)
          imports += 1
          if (imports === 1) await gate
          return record
        },
      },
    }
    const restore = machineRuns(slow, { intervalMs: 50 }).boxd_ensure({ select: "registry" }, call())
    while (imports === 0) await Bun.sleep(10)
    w.counter.reset()
    await registry.sync(w.context("registry", "watcher"))
    // The restore holds registry.lock: no file, and no manifest, moved while its works were half written.
    expect(w.counter.spawns().filter((spawn) => spawn.verb === "machine cp")).toEqual([])
    expect(w.reports.filter((report) => report.area === "registry")).toEqual([])
    release()
    const result = (await restore) as ListResult<OrphanResult>
    expect(restoredIds(result)).toEqual(["first", "second"])
    // The restore is over: the next tick copies the whole ledger, every work in one manifest.
    w.counter.reset()
    await registry.sync(w.context("registry", "watcher"))
    const machine = registryOf(w)
    const manifest = JSON.parse(readFileSync(remote(w, machine, ledgerId, "registry.json"), "utf8")) as { works: string[] }
    expect([...manifest.works].sort()).toEqual(["first", "second"])
  })

  test("a restore waits out a sweep that holds registry.lock, then writes the whole copy", async () => {
    world = await startWorld()
    const w = world
    await w.work("first")
    await copied(w, ["first"])
    rmSync(w.root, { recursive: true, force: true })
    mkdirSync(w.root, { recursive: true })
    const held = await acquireLock(join(w.root, LEDGER_PATHS.registryLock), { purpose: "registry", waitMs: 0 })
    expect(held).not.toBeNull()
    const restore = runsOf(w).boxd_ensure({ select: "registry" }, call())
    // A live holder keeps the restore out; it waits, and lands when the holder lets go.
    let settled = false
    void restore.then(
      () => (settled = true),
      () => (settled = true),
    )
    await Bun.sleep(150)
    expect(settled).toBe(false)
    notWritten(w)
    await held!.release()
    const result = (await restore) as ListResult<OrphanResult>
    expect(result.state).toBe("done")
    expect(restoredIds(result)).toEqual(["first"])
    expect(existsSync(join(w.root, "v1", "works", "first", "work.json"))).toBe(true)
  })

  test("a sync holds registry.lock across its copy, so a restore never reads a half-written ledger", async () => {
    world = await startWorld()
    const w = world
    await w.work("first")
    // The sync's lock is held while it copies: the restore cannot start on a state that is part written.
    const readings: boolean[] = []
    const services = {
      ...w.services,
      boxd: {
        ...w.services.boxd,
        async copyTo(...args: Parameters<typeof w.services.boxd.copyTo>) {
          readings.push(existsSync(join(w.root, LEDGER_PATHS.registryLock, "owner.json")))
          return w.services.boxd.copyTo(...args)
        },
      },
    }
    await createRegistry(services).sync(w.context("registry", "watcher"))
    expect(readings.length).toBeGreaterThan(0)
    expect(readings.every((locked) => locked)).toBe(true)
    expect(existsSync(join(w.root, LEDGER_PATHS.registryLock))).toBe(false)
  })
})
