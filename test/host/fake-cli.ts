// The test side of `fake-boxd.mjs`: one folder with the fake laptop `boxd` and `opencode`, the fake guest's own
// `opencode`, the state file, and the machine disks. A test seeds machines, snapshots, limits and faults, and reads
// back the calls, the spawns and what changed. Unit tests, the host harness and the spawn-count harness share it.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { acquire as acquireLock, release as releaseLock } from "./fake-lock.mjs"

export type FakeRegion = "fra" | "nyc"

export interface FakeMachine {
  id: string
  name: string
  region: FakeRegion
  status: string
  vcpu: number
  labels: Record<string, string>
  sharing: string
  isolated: boolean
  source: string
  autoSuspend: number
  autoHibernate: number
  ignoreOutbound: string
  deleteAfter?: string
  /** The machine's complete egress allowlist, when a call set one. */
  egress?: string[]
  backupsPeriod?: string
  backupsRetention?: string
  /** boxd's VM agent does not answer: every exec fails with "cannot connect to VM agent" until a reboot. */
  agentSilent?: boolean
  /** A woken machine's OpenCode server is not listening yet: this many guest actions still see it down. */
  downPolls?: number
}

export interface FakeSnapshot {
  region: FakeRegion
  name: string
  storage: string
  status: string
  vcpu: number
  labels: Record<string, string>
  disk?: string
}

/** One injected failure: the next call of its verb prints this and exits with `code` (after `hang` ms, if set). */
export interface FakeFault {
  stderr?: string
  stdout?: string
  code?: number
  hang?: number
}

export interface FakeState {
  machines: FakeMachine[]
  snapshots: FakeSnapshot[]
  log: string[]
  version: string
  port: number
  root: string
  nextId: number
  limits?: Partial<Record<FakeRegion | "org", number>>
  limitShape?: "regions" | "org"
  usage?: unknown
  billing?: unknown
  secrets?: unknown[]
  /** Variables the guest's helper sees, beside the ones the fake keeps out of it (tokens, keys and secrets). */
  guestEnv?: Record<string, string>
  /** The loopback guest server a slot's helper talks to, when one machine holds several. */
  guestPorts?: Record<string, number>
  faults?: Record<string, FakeFault[]>
  latencyMs?: [number, number]
  /** Regions the organisation has not enabled: every machine and snapshot command there is refused. */
  disabledRegions?: FakeRegion[]
  /** The listing carries machine ids (upstream ask U14). */
  listIds?: boolean
  /** The listing carries `isolated`, as boxd will once it is there (upstream ask U14). */
  listIsolation?: boolean
  /** `machine new --json` answers with this name instead of the one asked for: a create the plugin must not brand. */
  createAnswersName?: string
  /** `--help` answers as the in-VM CLI. */
  inVm?: boolean
  /** A resize leaves the VM agent silent until a reboot (#14 §6). */
  resizeSilencesAgent?: boolean
  /** Downloads cut off half-way, one per entry: true fails the copy, "silent" lands half the file and exits 0. */
  cutCopies?: Array<boolean | "silent">
  /** A machine woken by `machine wake` starts with its OpenCode server down for this many guest actions. */
  wakeDownPolls?: number
  wokenByExec?: string[]
  laptopSessions?: Record<string, { title: string; messages: number }>
}

/** One child as the fake binaries logged it. */
export interface FakeSpawn {
  readonly id: string
  /** The fake's own pid: the runner starts it as a process group leader, so it is also its group's id. */
  readonly pid: number
  readonly call: string | null
  readonly bin: "boxd" | "opencode"
  readonly argv: readonly string[]
  /** For an exec of the guest helper: the action its request asked for (`prompt`, `phase`…). */
  readonly action?: string
  /** For an exec of the guest helper: the complete raw stdin request as logged before any base injection. */
  readonly stdin?: string
  readonly startedAt: number
  readonly endedAt: number
  /** The fake process's exit code when its end was logged. */
  readonly code?: number | undefined
}

export interface FakeCli {
  readonly dir: string
  readonly bin: string
  readonly opencodeBin: string
  readonly statePath: string
  read(): FakeState
  update(change: (state: FakeState) => void): void
  /** A machine in a region, as boxd would hold it after a create. */
  machine(input: Partial<FakeMachine> & { name: string; region?: FakeRegion }): FakeMachine
  snapshot(input: Partial<FakeSnapshot> & { name: string; region?: FakeRegion }): void
  fault(verb: string, fault: FakeFault): void
  /** Where the machine's disk is on this laptop: a guest path `p` is at `join(disk(m), p)`. */
  disk(machine: FakeMachine | string): string
  /** Every boxd call but `--help`, as one argv string each. */
  calls(): string[]
  spawns(): FakeSpawn[]
  dispose(): void
}

const SCRIPT = fileURLToPath(new URL("./fake-boxd.mjs", import.meta.url))

/** The fake guest's `opencode`: its version from the machine's disk, `upgrade` writes it, `serve` returns at once. */
const GUEST_OPENCODE = `#!/bin/sh
case "$1" in
  --version) cat "$BOXD_FAKE_ROOT/.opencode-version" ;;
  upgrade) if [ "$2" != "--major" ]; then echo "$2" > "$BOXD_FAKE_ROOT/.opencode-version"; fi ;;
  *) exit 0 ;;
esac
`

/** `timeout <seconds> <command…>`: the command's own exit, or 124 when the bound ran out, as coreutils answers. */
const GUEST_TIMEOUT = `#!/usr/bin/env python3
import subprocess, sys
try:
    sys.exit(subprocess.run(sys.argv[2:], timeout=float(sys.argv[1])).returncode)
except subprocess.TimeoutExpired:
    sys.exit(124)
`

export function startFakeCli(options: { readonly dir?: string; readonly version?: string; readonly guestPort?: number; readonly latencyMs?: [number, number] } = {}): FakeCli {
  const dir = options.dir ?? realpathSync(mkdtempSync(join(realpathSync(tmpdir()), "boxd-fake-")))
  mkdirSync(join(dir, "guest-bin"), { recursive: true })
  const statePath = join(dir, "state.json")
  const shim = (name: string, extra: string) => {
    const path = join(dir, name)
    writeFileSync(path, `#!/bin/sh\nBOXD_FAKE_STATE=${JSON.stringify(statePath)} exec ${JSON.stringify(process.execPath)} ${JSON.stringify(SCRIPT)}${extra} "$@"\n`)
    chmodSync(path, 0o755)
    return path
  }
  const bin = shim("boxd", "")
  const opencodeBin = shim("opencode", " --as-opencode")
  writeFileSync(join(dir, "guest-bin", "opencode"), GUEST_OPENCODE)
  chmodSync(join(dir, "guest-bin", "opencode"), 0o755)
  // The guest's coreutils `timeout`, which the helper's detached clone uses, for a test machine that has none (macOS).
  if (!Bun.which("timeout")) {
    writeFileSync(join(dir, "guest-bin", "timeout"), GUEST_TIMEOUT)
    chmodSync(join(dir, "guest-bin", "timeout"), 0o755)
  }
  const root = join(dir, "disks")
  mkdirSync(root, { recursive: true })
  const initial: FakeState = {
    machines: [],
    snapshots: [],
    log: [],
    version: options.version ?? "2.6.7",
    port: options.guestPort ?? 0,
    root,
    nextId: 0,
    ...(options.latencyMs ? { latencyMs: options.latencyMs } : {}),
  }
  writeFileSync(statePath, JSON.stringify(initial))
  writeFileSync(`${statePath}.spawns.jsonl`, "")

  const read = () => JSON.parse(readFileSync(statePath, "utf8")) as FakeState
  /** The same lock the fake binaries take, so a test's change never races a running call. */
  const update = (change: (state: FakeState) => void) => {
    const lock = `${statePath}.lock`
    acquireLock(lock)
    try {
      const state = read()
      change(state)
      writeFileSync(`${statePath}.test.tmp`, JSON.stringify(state))
      renameSync(`${statePath}.test.tmp`, statePath)
    } finally {
      releaseLock(lock)
    }
  }
  const disk = (machine: FakeMachine | string) => join(root, typeof machine === "string" ? machine : machine.id)

  return {
    dir,
    bin,
    opencodeBin,
    statePath,
    read,
    update,
    machine(input) {
      let made!: FakeMachine
      update((state) => {
        state.nextId += 1
        made = {
          id: `vm_${String(state.nextId).padStart(4, "0")}`,
          region: "fra",
          status: "running",
          vcpu: 2,
          labels: {},
          sharing: "private",
          isolated: false,
          source: "standalone",
          autoSuspend: 0,
          autoHibernate: 7200,
          ignoreOutbound: "off",
          ...input,
        }
        state.machines.push(made)
        mkdirSync(join(disk(made), "home", "boxd"), { recursive: true })
        if (!existsSync(join(disk(made), ".opencode-version"))) writeFileSync(join(disk(made), ".opencode-version"), `${state.version}\n`)
      })
      return made
    },
    snapshot(input) {
      update((state) => { state.snapshots.push({ region: "fra", storage: "local", status: "ready", vcpu: 2, labels: {}, ...input }) })
    },
    fault(verb, fault) {
      update((state) => {
        state.faults ??= {}
        state.faults[verb] ??= []
        state.faults[verb]!.push(fault)
      })
    },
    disk,
    calls: () => read().log,
    spawns() {
      const lines = readFileSync(`${statePath}.spawns.jsonl`, "utf8").split("\n").filter(Boolean)
      const starts = new Map<string, { id: string; pid: number; call: string | null; bin: "boxd" | "opencode"; argv: string[]; at: number }>()
      const ends = new Map<string, { readonly at: number; readonly code?: number }>()
      const actions = new Map<string, string>()
      const stdins = new Map<string, string>()
      for (const line of lines) {
        const entry = JSON.parse(line) as { phase: "start" | "end" | "action"; id: string; pid: number; call: string | null; bin: "boxd" | "opencode"; argv: string[]; at: number; action?: string; stdin?: string; code?: number }
        if (entry.phase === "start") starts.set(entry.id, entry)
        else if (entry.phase === "action") {
          if (typeof entry.action === "string") actions.set(entry.id, entry.action)
          if (typeof entry.stdin === "string") stdins.set(entry.id, entry.stdin)
        } else ends.set(entry.id, { at: entry.at, ...(entry.code === undefined ? {} : { code: entry.code }) })
      }
      return [...starts.values()].map((start) => ({
        id: start.id,
        pid: start.pid,
        call: start.call,
        bin: start.bin,
        argv: start.argv,
        ...(actions.has(start.id) ? { action: actions.get(start.id)! } : {}),
        ...(stdins.has(start.id) ? { stdin: stdins.get(start.id)! } : {}),
        startedAt: start.at,
        endedAt: ends.get(start.id)?.at ?? Number.POSITIVE_INFINITY,
        ...(ends.get(start.id)?.code === undefined ? {} : { code: ends.get(start.id)!.code }),
      }))
    },
    dispose() {
      if (!options.dir) rmSync(dir, { recursive: true, force: true })
    },
  }
}
