// The registry restore (boxd-plugin#131): choose the registry, refuse a ledger with records, check every digest
// before writing, and a dry run that lists what it would restore and adopt.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { machineRuns } from "../../src/fleet/machines.js"
import type { Listing, OpContext } from "../../src/ports.js"
import type { ListResult, OrphanResult } from "../../src/results.js"
import { startWorld, type World } from "../support/fleet-world.js"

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
    for (const dryRun of [false, true]) {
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

      const result = (await runsOf(w).boxd_ensure({ select: "registry", ...(dryRun ? { dryRun: true } : {}) }, call())) as ListResult<OrphanResult>
      expect(result).toMatchObject({ select: "registry", state: "done" })
      // A dry run lists the record it would restore; the restore itself names it restored.
      const listed = result.results.flatMap((item) => ("workId" in item && item.workId ? [item.workId] : []))
      expect(listed).toEqual(["first"])
      if (!dryRun) expect(restoredIds(result)).toEqual(["first"])
      expect(w.counter.fake.read().machines.find((entry) => entry.id === registry.id)!.status).toBe("running")
      const spawns = w.counter.spawns()
      const wake = spawns.find((spawn) => spawn.verb === "machine wake")
      expect(wake).toBeDefined()
      const firstCopy = spawns.find((spawn) => spawn.verb === "machine cp")
      expect(firstCopy).toBeDefined()
      // Between the wake and the copy, a fresh listing shows the machine running: the wait, not just the wake.
      expect(spawns.some((spawn) => spawn.verb === "machine list" && spawn.startedAt >= wake!.endedAt && spawn.endedAt <= firstCopy!.startedAt)).toBe(true)
      if (dryRun) {
        notWritten(w)
      } else {
        expect(readFileSync(join(w.root, "v1", "works", "first", "work.json"), "utf8")).toBe(copiedRecord)
        expect(await w.ledger.currentId(w.context("id"))).toBe(ledgerId)
      }
      await w.dispose()
      world = undefined
    }
  })
})
