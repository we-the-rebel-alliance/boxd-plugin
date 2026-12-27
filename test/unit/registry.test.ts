// The ledger's durable copy on its registry machine (boxd-plugin#129): one machine in the first work's region, its
// labels and daily backups, an incremental copy by digest, a failed copy that leaves the last good copy whole, its own
// machine class, and the status warning when it falls behind or fails.
import { afterEach, describe, expect, test, setDefaultTimeout } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { acquireLock } from "../../src/ledger/lock.js"
import { LEDGER_PATHS } from "../../src/ledger/types.js"
import { createRegistry } from "../../src/registry/index.js"
import { fleetStatus, statusInput } from "../../src/fleet/status.js"
import { classifyMachines, machineSummary } from "../../src/fleet/orphans.js"
import { machineCounts } from "../../src/cost/machines.js"
import type { WorkRecord } from "../../src/ledger/types.js"
import type { Listing, MachineRow } from "../../src/ports.js"
import { startWorld as baseStartWorld, type World } from "../support/fleet-world.js"
const startWorld = (input: Parameters<typeof baseStartWorld>[0] = {}) =>
  baseStartWorld({ ...input, options: { spendCeiling: { machineHours: 1000 }, automation: "on", ...(input.options ?? {}) } })

setDefaultTimeout(60_000)

let world: World | undefined
afterEach(async () => {
  await world?.dispose()
  world = undefined
})

const registryOf = (w: World) => w.counter.fake.read().machines.find((machine) => machine.labels.role === "registry" && machine.status !== "destroyed")
const remote = (w: World, machine: { id: string }, ledgerId: string, path: string) => join(w.counter.fake.disk(machine.id), "home/boxd/.boxd-plugin/registry", ledgerId, path)
const local = (w: World, path: string) => readFileSync(join(w.root, path), "utf8")
const cpCalls = (w: World) => w.counter.spawns().filter((spawn) => spawn.verb === "machine cp").map((spawn) => spawn.argv.join(" "))

describe("the registry machine", () => {
  test("is made once in the first work's region, labelled, with daily backups, and holds the record and ledger id", async () => {
    world = await startWorld()
    const w = world
    await w.work("first")
    await w.watcher.tick()
    const ledgerId = await w.ledger.id(w.context("id"))
    const machine = registryOf(w)!
    expect(machine.name).toBe(`oc-reg-${ledgerId}`)
    expect(machine.region).toBe("fra")
    expect(machine.labels).toEqual({ owner: "boxd", role: "registry", ledger: ledgerId })
    expect(machine.backupsPeriod).toBe("24h")
    expect(w.watcher.registry.status()).toMatchObject({ machine: `oc-reg-${ledgerId}`, region: "fra", works: ["first"] })
    expect(readFileSync(remote(w, machine, ledgerId, "ledger-id"), "utf8")).toBe(local(w, "ledger-id"))
    expect(readFileSync(remote(w, machine, ledgerId, "v1/works/first/work.json"), "utf8")).toBe(local(w, "v1/works/first/work.json"))
    expect(w.watcher.registry.status()!.lastCopyAt).toBeDefined()
    // A second sweep finds the same machine and makes no second one.
    await w.watcher.tick()
    expect(w.counter.fake.read().machines.filter((entry) => entry.labels.role === "registry")).toHaveLength(1)
  })

  test("skips the oldest work's region when its create was refused there, and is made in the next work's region", async () => {
    world = await startWorld()
    const w = world
    await w.bulk([
      {
        workId: "refused-nyc",
        region: "nyc",
        createdAt: "2026-11-01T10:00:00.000Z",
        pendingCreate: { at: "2026-11-01T10:00:00.000Z", image: "oc-golden-2.5.1-2x8", refused: { at: "2026-11-01T10:00:01.000Z", why: "region-not-enabled" } },
      },
      { workId: "later-fra", region: "fra", createdAt: "2026-11-02T10:00:00.000Z" },
    ])
    await w.watcher.tick()
    const ledgerId = await w.ledger.id(w.context("id"))
    const machine = registryOf(w)
    expect(machine?.name).toBe(`oc-reg-${ledgerId}`)
    expect(machine?.region).toBe("fra")
    expect(w.watcher.registry.status()).toMatchObject({ machine: `oc-reg-${ledgerId}`, region: "fra" })
    expect(w.watcher.registry.status()?.warning).toBeUndefined()
  })

  test("passes over a work's region boxd already refused as not enabled, without asking boxd for a create there", async () => {
    world = await startWorld()
    const w = world
    w.counter.fake.update((state) => {
      state.disabledRegions = ["nyc"]
    })
    // An earlier call in this process learnt nyc is not enabled: the record carries no refused claim of its own.
    await expect(w.services.boxd.get("nyc", "oc-elsewhere", w.context("seed", "boxd_status"))).rejects.toThrow(/REGION_DISABLED/)
    expect(w.services.boxd.notEnabled()).toEqual(new Set(["nyc"]))
    await w.bulk([{ workId: "only-nyc", region: "nyc", createdAt: "2026-11-01T10:00:00.000Z" }])
    await w.watcher.tick()
    const ledgerId = await w.ledger.id(w.context("id"))
    const machine = registryOf(w)
    expect(machine?.name).toBe(`oc-reg-${ledgerId}`)
    expect(machine?.region).toBe("fra")
    // firstRegion passed the disabled region over, so no create was even tried there.
    expect(w.counter.fake.calls().filter((call) => call.startsWith("machine new"))).toHaveLength(1)
    expect(w.counter.fake.calls().some((call) => call.startsWith("machine new") && call.includes("--region nyc"))).toBe(false)
    expect(w.watcher.registry.status()).toMatchObject({ machine: `oc-reg-${ledgerId}`, region: "fra" })
    expect(w.watcher.registry.status()?.warning).toBeUndefined()
  })

  test("retries a create boxd refuses as a region the organisation has not enabled, and is made in an enabled one", async () => {
    world = await startWorld()
    const w = world
    w.counter.fake.update((state) => {
      state.disabledRegions = ["nyc"]
    })
    await w.bulk([{ workId: "only-nyc", region: "nyc", createdAt: "2026-11-01T10:00:00.000Z" }])
    await w.watcher.tick()
    const ledgerId = await w.ledger.id(w.context("id"))
    const machine = registryOf(w)
    expect(machine?.name).toBe(`oc-reg-${ledgerId}`)
    expect(machine?.region).toBe("fra")
    // The refused create in nyc was tried once, then the registry was made in fra in the same attempt.
    expect(w.counter.fake.calls().filter((call) => call.startsWith("machine new")).map((call) => call.split(" --region ")[1]?.split(" ")[0])).toEqual(["nyc", "fra"])
    expect(w.watcher.registry.status()).toMatchObject({ machine: `oc-reg-${ledgerId}`, region: "fra", works: ["only-nyc"] })
    expect(w.watcher.registry.status()?.warning).toBeUndefined()
  })

  test("the fallback stays inside options.regions, and when every allowed region is refused nothing is made and the report says so", async () => {
    // Only fra is allowed: a work whose region was refused still places the registry in fra, and never in the region
    // the option leaves out.
    world = await startWorld({ options: { regions: ["fra"] } })
    const w = world
    await w.bulk([
      {
        workId: "refused-nyc",
        region: "nyc",
        createdAt: "2026-11-01T10:00:00.000Z",
        pendingCreate: { at: "2026-11-01T10:00:00.000Z", image: "oc-golden-2.5.1-2x8", refused: { at: "2026-11-01T10:00:01.000Z", why: "region-not-enabled" } },
      },
    ])
    await w.watcher.tick()
    const ledgerId = await w.ledger.id(w.context("id"))
    expect(registryOf(w)?.region).toBe("fra")
    expect(w.counter.fake.calls().some((call) => call.startsWith("machine new") && call.includes("--region nyc"))).toBe(false)
    expect(w.watcher.registry.status()).toMatchObject({ machine: `oc-reg-${ledgerId}`, region: "fra" })

    // Only nyc is allowed and the organisation has not enabled it: no machine is made anywhere, and the report is off.
    await w.dispose()
    world = await startWorld({ options: { regions: ["nyc"] } })
    const off = world
    off.counter.fake.update((state) => {
      state.disabledRegions = ["nyc"]
    })
    // An earlier call learnt nyc is not enabled, so the sweep has nothing left to place the registry in.
    await expect(off.services.boxd.get("nyc", "oc-elsewhere", off.context("seed", "boxd_status"))).rejects.toThrow(/REGION_DISABLED/)
    await off.bulk([
      {
        workId: "refused-nyc",
        region: "nyc",
        createdAt: "2026-11-01T10:00:00.000Z",
        pendingCreate: { at: "2026-11-01T10:00:00.000Z", image: "oc-golden-2.5.1-2x8", refused: { at: "2026-11-01T10:00:01.000Z", why: "region-not-enabled" } },
      },
    ])
    await off.watcher.tick()
    expect(off.counter.fake.read().machines.filter((machine) => machine.labels.role === "registry")).toEqual([])
    expect(off.counter.fake.calls().some((call) => call.startsWith("machine new"))).toBe(false)
    expect(off.watcher.registry.status()).toBeUndefined()
    expect(off.reports.filter((report) => report.area === "registry")).toMatchObject([
      { problem: expect.stringContaining("enabled none of the regions the option \"regions\" allows (nyc)") },
    ])
  })

  test("when every allowed region is refused only after the place, the create is not retried outside options.regions", async () => {
    world = await startWorld({ options: { regions: ["nyc"] } })
    const w = world
    w.counter.fake.update((state) => {
      state.disabledRegions = ["nyc"]
    })
    await w.bulk([{ workId: "only-nyc", region: "nyc", createdAt: "2026-11-01T10:00:00.000Z" }])
    await w.watcher.tick()
    // The one create was in nyc, the only region the option allows; boxd refused it and no machine was made anywhere.
    expect(w.counter.fake.calls().filter((call) => call.startsWith("machine new")).map((call) => call.split(" --region ")[1]?.split(" ")[0])).toEqual(["nyc"])
    expect(w.counter.fake.read().machines.filter((machine) => machine.labels.role === "registry")).toEqual([])
    expect(w.watcher.registry.status()).toBeUndefined()
    expect(w.reports.filter((report) => report.area === "registry")).toMatchObject([
      { problem: expect.stringContaining("Every region the option \"regions\" allows is one boxd says the organisation has not enabled") },
    ])
  })

  test("a replaced registry machine receives the whole copy, never an empty current one", async () => {
    world = await startWorld()
    const w = world
    await w.work("first")
    const bytes = "{\"info\":{\"id\":\"ses_first\"}}\n"
    const staged = await w.ledger.stageFile("first", "exports/ses_first.json", w.context("stage", "boxd_harvest"))
    await Bun.write(staged.path, bytes)
    await w.ledger.commitFile(staged, { bytes: Buffer.byteLength(bytes), sha256: createHash("sha256").update(bytes).digest("hex") }, w.context("commit", "boxd_harvest"))
    await w.watcher.tick()
    const ledgerId = await w.ledger.id(w.context("id"))
    const lost = registryOf(w)!
    const oldCopyAt = w.watcher.registry.status()!.lastCopyAt!
    expect(readFileSync(remote(w, lost, ledgerId, "v1/works/first/work.json"), "utf8")).toBe(local(w, "v1/works/first/work.json"))
    w.counter.fake.update((state) => {
      state.machines.find((machine) => machine.id === lost.id)!.status = "destroyed"
    })
    // A listing is shared for 10 s; a fresh sweep takes one after it ages out.
    await Bun.sleep(2_100)
    // The first copy to the replacement fails: status must not carry the old machine's complete copy.
    w.counter.fake.fault("machine cp", { stderr: "error: connection reset during copy" })
    await w.watcher.tick()
    const made = registryOf(w)!
    expect(made.id).not.toBe(lost.id)
    const failed = w.watcher.registry.status()!
    expect(failed.machine).toBe(`oc-reg-${ledgerId}`)
    expect(failed.lastCopyAt).not.toBe(oldCopyAt)
    expect(failed.lastCopyAt).toBeUndefined()
    expect(failed.warning).toContain("failed")
    expect(existsSync(remote(w, made, ledgerId, "v1/works/first/work.json"))).toBe(false)
    // The next sweep stages and moves the whole ledger to the new machine.
    await w.watcher.tick()
    expect(readFileSync(remote(w, made, ledgerId, "ledger-id"), "utf8")).toBe(local(w, "ledger-id"))
    expect(readFileSync(remote(w, made, ledgerId, "v1/works/first/work.json"), "utf8")).toBe(local(w, "v1/works/first/work.json"))
    expect(readFileSync(remote(w, made, ledgerId, "v1/works/first/exports/ses_first.json"), "utf8")).toBe(bytes)
    const status = w.watcher.registry.status()!
    expect(status).toMatchObject({ machine: `oc-reg-${ledgerId}`, works: ["first"] })
    expect(status.lastCopyAt).toBeDefined()
    expect(status.warning).toBeUndefined()
  })

  test("moves only what changed, by digest, and leaves the last good copy whole when a copy fails", async () => {
    world = await startWorld()
    const w = world
    await w.work("first")
    await w.watcher.tick()
    const ledgerId = await w.ledger.id(w.context("id"))
    const machine = registryOf(w)!
    const before = readFileSync(remote(w, machine, ledgerId, "v1/works/first/work.json"), "utf8")
    // Nothing changed: no file is copied again.
    w.counter.reset()
    await w.watcher.tick()
    expect(cpCalls(w).filter((call) => !call.includes("registry.json"))).toEqual([])
    // One record changes: its file moves, the ledger id does not.
    await w.record("first", (record) => ({ ...record, title: "changed" }))
    w.counter.reset()
    await w.watcher.tick()
    const moved = cpCalls(w)
    expect(moved.some((call) => call.includes("v1/works/first/work.json"))).toBe(true)
    expect(moved.some((call) => call.includes("ledger-id"))).toBe(false)
    const after = readFileSync(remote(w, machine, ledgerId, "v1/works/first/work.json"), "utf8")
    expect(after).not.toBe(before)
    expect(after).toBe(local(w, "v1/works/first/work.json"))
    // The next copy of that file fails: the registry keeps the last good copy, and status says so.
    await w.record("first", (record) => ({ ...record, title: "later" }))
    w.counter.fake.fault("machine cp", { stderr: "error: connection reset during copy" })
    await w.watcher.tick()
    expect(readFileSync(remote(w, machine, ledgerId, "v1/works/first/work.json"), "utf8")).toBe(after)
    expect(w.watcher.registry.status()!.warning).toContain("failed")
    const fleet = await fleetStatus(w.services, statusInput({}), { tag: { callId: "status-registry", source: "boxd_status" }, guestReads: false })
    expect(fleet.registry?.warning).toContain("failed")
    // The next sweep copies it, and the warning clears.
    await w.watcher.tick()
    expect(readFileSync(remote(w, machine, ledgerId, "v1/works/first/work.json"), "utf8")).toBe(local(w, "v1/works/first/work.json"))
    expect(w.watcher.registry.status()!.warning).toBeUndefined()
  })

  test("warns when the last complete copy is more than one sweep behind", async () => {
    world = await startWorld()
    const w = world
    await w.work("first")
    await w.watcher.tick()
    const copied = w.watcher.registry.status()!.lastCopyAt!
    w.clock.now = new Date(Date.parse(copied) + 61_000)
    expect(w.watcher.registry.status()!.warning).toContain("more than one sweep behind")
    const fleet = await fleetStatus(w.services, statusInput({}), { tag: { callId: "status-lag", source: "boxd_status" }, guestReads: false })
    expect(fleet.registry?.lastCopyAt).toBe(copied)
    expect(fleet.registry?.warning).toContain("more than one sweep behind")
    await w.watcher.tick()
    expect(w.watcher.registry.status()!.warning).toBeUndefined()
  })

  test("an unchanged sync leaves a hibernated registry hibernated, and wakes nothing", async () => {
    world = await startWorld()
    const w = world
    await w.work("first")
    await w.watcher.tick()
    const machine = registryOf(w)!
    w.counter.fake.update((state) => {
      state.machines.find((entry) => entry.id === machine.id)!.status = "hibernated"
    })
    w.counter.reset()
    await w.watcher.tick()
    expect(w.counter.fake.read().machines.find((entry) => entry.id === machine.id)!.status).toBe("hibernated")
    expect(w.counter.spawns().filter((spawn) => spawn.verb === "machine wake")).toEqual([])
    expect(cpCalls(w)).toEqual([])
    // The idle sweep still says its last complete copy stands, with no warning.
    expect(w.watcher.registry.status()!.warning).toBeUndefined()
  })

  test("a changed work wakes a hibernated registry, waits until it runs, then copies the file byte for byte", async () => {
    world = await startWorld()
    const w = world
    await w.work("first")
    await w.watcher.tick()
    const ledgerId = await w.ledger.id(w.context("id"))
    const machine = registryOf(w)!
    w.counter.fake.update((state) => {
      state.machines.find((entry) => entry.id === machine.id)!.status = "hibernated"
    })
    await w.record("first", (record) => ({ ...record, title: "changed while asleep" }))
    w.counter.reset()
    await w.watcher.tick()
    expect(w.counter.fake.read().machines.find((entry) => entry.id === machine.id)!.status).toBe("running")
    const spawns = w.counter.spawns()
    const wake = spawns.find((spawn) => spawn.verb === "machine wake")
    expect(wake).toBeDefined()
    const firstCopy = spawns.find((spawn) => spawn.verb === "machine cp")
    expect(firstCopy).toBeDefined()
    // Between the wake and the copy, a fresh listing shows the machine running: the wait, not just the wake.
    expect(spawns.some((spawn) => spawn.verb === "machine list" && spawn.startedAt >= wake!.endedAt && spawn.endedAt <= firstCopy!.startedAt)).toBe(true)
    expect(readFileSync(remote(w, machine, ledgerId, "v1/works/first/work.json"), "utf8")).toBe(local(w, "v1/works/first/work.json"))
    expect(w.watcher.registry.status()!.warning).toBeUndefined()
  })
})

describe("two processes sharing one ledger", () => {
  test("a sync skips its tick when another live holder holds registry.lock, without copying or reporting", async () => {
    world = await startWorld()
    const w = world
    await w.work("first")
    const held = await acquireLock(join(w.root, LEDGER_PATHS.registryLock), { purpose: "registry", waitMs: 0 })
    expect(held).not.toBeNull()
    w.counter.reset()
    const registry = createRegistry(w.services)
    await registry.sync(w.context("registry", "watcher"))
    expect(w.counter.spawns().filter((spawn) => spawn.verb === "machine cp")).toEqual([])
    expect(registryOf(w)).toBeUndefined()
    expect(w.reports.filter((report) => report.area === "registry")).toEqual([])
    expect(registry.status()).toBeUndefined()
    // Once the other process lets go, the same instance copies the ledger.
    await held!.release()
    await registry.sync(w.context("registry", "watcher"))
    expect(registryOf(w)).toBeDefined()
    expect(registry.status()?.works).toEqual(["first"])
  })

  test("a second instance reads the state the first wrote and copies no unchanged file again", async () => {
    world = await startWorld()
    const w = world
    // Both processes start before either copies, as two OpenCode services sharing this ledger do.
    const second = createRegistry(w.services)
    await second.sync(w.context("registry", "watcher"))
    expect(existsSync(join(w.root, "registry.json"))).toBe(false)
    await w.work("first")
    const first = createRegistry(w.services)
    await first.sync(w.context("registry", "watcher"))
    const machine = registryOf(w)!
    expect(first.status()?.works).toEqual(["first"])
    // The second process reads `registry.json` again under the lock: it must not copy the files the first one copied.
    w.counter.reset()
    await second.sync(w.context("registry", "watcher"))
    expect(cpCalls(w).filter((call) => !call.includes("registry.json"))).toEqual([])
    expect(w.counter.fake.read().machines.filter((entry) => entry.labels.role === "registry")).toHaveLength(1)
    expect(second.status()?.machine).toBe(`oc-reg-${await w.ledger.id(w.context("id"))}`)
    expect(second.status()?.works).toEqual(["first"])
    // The state on disk is the second process's too: it saw the first one's copy complete.
    const state = JSON.parse(readFileSync(join(w.root, "registry.json"), "utf8")) as { machine: { id: string } }
    expect(state.machine.id).toBe(machine.id)
  })

  test("a sync after another process's copy copies only what changed since that copy", async () => {
    world = await startWorld()
    const w = world
    await w.work("first")
    const first = createRegistry(w.services)
    await first.sync(w.context("registry", "watcher"))
    const machine = registryOf(w)!
    const ledgerId = await w.ledger.id(w.context("id"))
    // The second process reads `registry.json` once, then the first process copies a change the second one has not seen.
    const second = createRegistry(w.services)
    await second.sync(w.context("registry", "watcher"))
    await w.record("first", (record) => ({ ...record, title: "from the first process" }))
    await first.sync(w.context("registry", "watcher"))
    const copied = readFileSync(remote(w, machine, ledgerId, "v1/works/first/work.json"), "utf8")
    expect(copied).toBe(local(w, "v1/works/first/work.json"))
    // The second process reads that file again under the lock: the first one's copy is not moved a second time.
    w.counter.reset()
    await second.sync(w.context("registry", "watcher"))
    expect(cpCalls(w).filter((call) => !call.includes("registry.json"))).toEqual([])
    expect(readFileSync(remote(w, machine, ledgerId, "v1/works/first/work.json"), "utf8")).toBe(copied)
    // A change it has not seen is the one thing it moves.
    await w.record("first", (record) => ({ ...record, title: "from the second process" }))
    w.counter.reset()
    await second.sync(w.context("registry", "watcher"))
    expect(cpCalls(w).filter((call) => call.includes("v1/works/first/work.json"))).toHaveLength(1)
    expect(readFileSync(remote(w, machine, ledgerId, "v1/works/first/work.json"), "utf8")).toBe(local(w, "v1/works/first/work.json"))
  })

  test("adopts the registry another process made between its listing and its create", async () => {
    world = await startWorld()
    const w = world
    await w.work("first")
    const ledgerId = await w.ledger.id(w.context("id"))
    // Another process sharing this ledger makes the registry after this one's listing, so its create is refused.
    w.counter.fake.fault("machine new", { stderr: `error: a machine named "oc-reg-${ledgerId}" already exists in fra` })
    let other: ReturnType<typeof w.counter.fake.machine> | undefined
    const services = {
      ...w.services,
      boxd: {
        ...w.services.boxd,
        async list(...args: Parameters<typeof w.services.boxd.list>): Promise<Listing> {
          const listing = await w.services.boxd.list(...args)
          // The other process's registry appears only after this process read the listing.
          other ??= w.counter.fake.machine({ name: `oc-reg-${ledgerId}`, region: "fra", labels: { owner: "boxd", role: "registry", ledger: ledgerId } })
          return listing
        },
      },
    }
    const registry = createRegistry(services)
    await registry.sync(w.context("registry", "watcher"))
    expect(w.reports.filter((report) => report.area === "registry")).toEqual([])
    expect(other).toBeDefined()
    expect(registry.status()?.machine as string).toBe(other!.name)
    expect(readFileSync(remote(w, other!, ledgerId, "v1/works/first/work.json"), "utf8")).toBe(local(w, "v1/works/first/work.json"))
  })
})

describe("the registry machine's class", () => {
  const row = (name: string, labels: Record<string, string>): MachineRow => ({
    name,
    region: "fra",
    id: null,
    status: "running",
    size: "2x8",
    labels,
    sharing: "private",
    isolated: false,
  })

  test("is never an orphan, never adoptable and never counted against budget.machines", () => {
    const ledgerId = "0123456789"
    const registry = row(`oc-reg-${ledgerId}`, { owner: "boxd", role: "registry", ledger: ledgerId })
    const work = row("oc-lane", { owner: "boxd", role: "session", work: "lane", ledger: ledgerId })
    const record = { format: 1, workId: "lane", state: "open", region: "fra", machine: "oc-lane" } as unknown as WorkRecord
    const classified = classifyMachines([registry, work], [record], ledgerId, [])
    expect(classified.map((item) => [item.row.name, item.machineClass, item.actionable])).toEqual([
      [registry.name, "registry", false],
      [work.name, "work", false],
    ])
    expect(machineSummary(classified, 10).counts).toEqual({ work: 1, registry: 1, "other-ledger": 0, kept: 0, golden: 0, orphan: 0 })
    expect(machineSummary(classified, 10).orphans).toEqual([])
    const counts = machineCounts({ takenAt: Date.now(), fresh: true, machines: [registry, work] }, ledgerId, [])
    expect(counts).toEqual({ ledger: 1, org: 2 })
  })

  test("a registry in another ledger is still a registry, not another ledger's work or an orphan", () => {
    const ledgerId = "0123456789"
    const classified = classifyMachines([row("oc-reg-abcdef1234", { role: "registry", owner: "boxd", ledger: "abcdef1234" })], [], ledgerId, [])
    expect(classified[0]).toMatchObject({ machineClass: "registry", actionable: false })
  })

  test("a work's export and untracked set are copied byte for byte", async () => {
    world = await startWorld()
    const w = world
    await w.work("first")
    const folder = join(w.root, "v1", "works", "first")
    const bytes = "{\"info\":{\"id\":\"ses_first\"}}\n"
    const staged = await w.ledger.stageFile("first", "exports/ses_first.json", w.context("stage", "boxd_harvest"))
    await Bun.write(staged.path, bytes)
    await w.ledger.commitFile(staged, { bytes: Buffer.byteLength(bytes), sha256: createHash("sha256").update(bytes).digest("hex") }, w.context("commit", "boxd_harvest"))
    mkdirSync(join(folder, "untracked", "src"), { recursive: true })
    writeFileSync(join(folder, "untracked", "src", "new.ts"), "export const value = 1\n")
    await w.watcher.tick()
    const ledgerId = await w.ledger.id(w.context("id"))
    const machine = registryOf(w)!
    expect(readFileSync(remote(w, machine, ledgerId, "v1/works/first/exports/ses_first.json"), "utf8")).toBe(bytes)
    expect(readFileSync(remote(w, machine, ledgerId, "v1/works/first/untracked/src/new.ts"), "utf8")).toBe("export const value = 1\n")
    expect(existsSync(remote(w, machine, ledgerId, "v1/works/first/untracked/untracked"))).toBe(false)
    expect(existsSync(join(folder, "exports", "ses_first.json"))).toBe(true)
  })

  test("a state written by an older build sends the whole ledger again and rewrites a nested set", async () => {
    world = await startWorld()
    const w = world
    await w.work("first")
    const folder = join(w.root, "v1", "works", "first")
    mkdirSync(join(folder, "untracked", "src"), { recursive: true })
    writeFileSync(join(folder, "untracked", "src", "new.ts"), "export const value = 1\n")
    await w.watcher.tick()
    const ledgerId = await w.ledger.id(w.context("id"))
    const machine = registryOf(w)!
    const workFile = remote(w, machine, ledgerId, "v1/works/first/work.json")
    const remoteSet = remote(w, machine, ledgerId, "v1/works/first/untracked")
    // The local state of a v0.1.0 to v0.1.2 operator, and its copy, nested by the old machine cp -r.
    const statePath = join(w.root, "registry.json")
    const state = JSON.parse(readFileSync(statePath, "utf8"))
    writeFileSync(statePath, JSON.stringify({ ...state, format: 1 }))
    rmSync(workFile)
    mkdirSync(join(remoteSet, "untracked", "src"), { recursive: true })
    writeFileSync(join(remoteSet, "untracked", "src", "new.ts"), "old\n")
    await createRegistry(w.services).sync(w.context("registry"))
    expect(readFileSync(workFile, "utf8")).toBe(local(w, "v1/works/first/work.json"))
    expect(readFileSync(join(remoteSet, "src", "new.ts"), "utf8")).toBe("export const value = 1\n")
    expect(existsSync(join(remoteSet, "untracked"))).toBe(false)
  })

})
