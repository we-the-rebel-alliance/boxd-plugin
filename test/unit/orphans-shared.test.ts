// A shared machine that no record names is never one work (boxd-plugin#240): an `oc-shared-<name>` carries a slot per
// work, so `workIdOf` names no work for it, `classifyMachines` marks it not actionable, and `boxd_ensure` with
// `select: "orphans"` leaves it, and every slot on it, untouched.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { classifyMachines, machineSummary, workIdOf } from "../../src/fleet/orphans.js"
import type { MachineRow } from "../../src/ports.js"
import type { ListResult, OrphanResult } from "../../src/results.js"
import { startKit as baseStartKit, type Kit } from "../support/machines-kit.js"
const startKit = (input: Parameters<typeof baseStartKit>[0] = {}) =>
  baseStartKit({ ...input, options: { spendCeiling: { machineHours: 1000 }, ...(input.options ?? {}) } })

setDefaultTimeout(60_000)

const kits: Kit[] = []
afterEach(async () => {
  for (const kit of kits.splice(0)) await kit.dispose()
})
async function kit(input: Parameters<typeof startKit>[0] = {}) {
  const made = await startKit(input)
  kits.push(made)
  return made
}

const row = (name: string, labels: Readonly<Record<string, string>>): MachineRow => ({
  name,
  region: "fra",
  id: null,
  status: "running",
  size: "2x8",
  labels,
  sharing: "private",
  isolated: false,
})

const SHARED = { owner: "boxd", role: "session", shared: "common" }

describe("a shared machine is never one work", () => {
  test("workIdOf names no work for oc-shared-<name>, and still names one for oc-<id>", () => {
    expect(workIdOf("oc-shared-common")).toBeUndefined()
    expect(workIdOf("oc-review")).toBe("review")
    expect(workIdOf("ci-runner")).toBeUndefined()
  })

  test("an unrecorded oc-shared-common is an orphan that no rule may act on, whatever its labels or its sharing", () => {
    const [shared] = classifyMachines([row("oc-shared-common", SHARED)], [], "0123456789", [])
    expect(shared).toMatchObject({ machineClass: "orphan", actionable: false, shared: true })
    expect(shared?.workId).toBeUndefined()
    expect(machineSummary([shared!], 10).orphans).toEqual([
      { machine: "oc-shared-common", region: "fra", status: "running", why: "legacy-labels", actionable: false, next: "leave it: a shared machine holds a slot per work" },
    ])
    // The name alone is enough: a shared machine a create left unlabelled is still not one work.
    const [named] = classifyMachines([row("oc-shared-common", { owner: "boxd", role: "session" })], [], "0123456789", [])
    expect(named).toMatchObject({ machineClass: "orphan", actionable: false, shared: true })
    // A shared machine whose labels the build before the rebuild set is not taken over either.
    const [legacy] = classifyMachines([row("oc-shared-common", { owner: "opencode-boxd", role: "session", work: "common" })], [], "0123456789", [])
    expect(legacy).toMatchObject({ machineClass: "orphan", actionable: false })
  })

  test("select: orphans skips an unrecorded oc-shared-common, setting no work label and writing no record", async () => {
    const k = await kit()
    const shared = k.counter.fake.machine({ name: "oc-shared-common", region: "fra", labels: { ...SHARED } })
    k.reset()
    const result = (await k.runs.boxd_ensure({ select: "orphans" }, k.call())) as ListResult<OrphanResult>
    expect(result.results).toHaveLength(1)
    expect(result.results[0]).toMatchObject({
      state: "skipped",
      machine: "oc-shared-common",
      why: "it is a shared machine, which holds a slot per work",
      next: "leave it: a shared machine holds a slot per work",
    })
    expect((result.results[0] as OrphanResult).workId).toBeUndefined()
    // Nothing on the machine changed: no label, no work, no slot, no record.
    expect(k.counter.fake.read().machines.find((entry) => entry.id === shared.id)?.labels).toEqual(SHARED)
    expect(k.calls().some((call) => call.startsWith("machine label"))).toBe(false)
    expect(k.calls().some((call) => call.startsWith("machine exec"))).toBe(false)
    expect(await k.record("shared-common")).toBeUndefined()
    expect(await k.record("common")).toBeUndefined()
    expect(k.counter.fake.spawns().filter((spawn) => spawn.action)).toEqual([])
  })
})
