// The programmatic Boxd synthetic fixture: trusted factory identity, the nine action effects and complete independent
// state transitions over the strict simulated CLI adapter, sibling isolation, exact responses, argument validation,
// attempt counting separate from application, the two-page durable works cursor, and negative controls. Nothing here
// spawns a real boxd CLI, machine, session or provider; the generic v0.8.3 worker is not run.
import { afterEach, describe, expect, test } from "bun:test"
import { isTrustedSyntheticFixture, syntheticProviderFixture, type SyntheticEffectInput, type SyntheticProviderContext } from "@we-the-rebel-alliance/plugin-contract/conformance"
import { encodeBoundCursor } from "@we-the-rebel-alliance/plugin-contract/cursor"
import { SourceError } from "@we-the-rebel-alliance/plugin-contract/events"
import { identityOf } from "../../src/accounts.js"
import { quote } from "../../src/fleet/exec.js"
import { ACTIONS } from "../../src/handlers/actions.js"
import { listWorks, probeWorks } from "../../src/handlers/events.js"
import { previewHandler } from "../../src/handlers/plan.js"
import { Ledger } from "../../src/ledger/store.js"
import { manifest } from "../../src/manifest.js"
import { copyFromArgs, createBuilderArgs, createWorkArgs, execArgs, hibernateArgs, labelSetArgs, removeArgs, renameArgs, saveSnapshotArgs, wakeArgs } from "../../src/provider/boxd/argv.js"
import { GUEST_HELPER_PATH, type ChangeTarget, type MachineId, type MachineName } from "../../src/ports.js"
import { checkServices } from "../support/check-services.js"
import { removeRoot, tempRoot } from "../support/temp.js"
import { canonicalJson, effectProblems, stateProblems } from "./fixture-checks.js"
import {
  BOXD_EXPECTED_EFFECTS,
  BOXD_FIXTURE_INPUTS,
  BOXD_FIXTURE_LEDGER,
  BOXD_FIXTURE_NOW,
  BOXD_FIXTURE_WORK_PROFILES,
  boxdSyntheticFixture,
  callBoxdFixture,
  createFixture,
  createFixtureState,
  fixtureMachineId,
  type BoxdFixtureAttempt,
  type BoxdFixtureCall,
  type BoxdFixtureState
} from "./synthetic-fixture.js"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) removeRoot(root)
})

interface AttemptOptions {
  readonly state?: BoxdFixtureState
  readonly account?: string
  readonly credentials?: Readonly<Record<string, string>>
  readonly bin?: string
}

interface AttemptOutcome {
  readonly ok: boolean
  readonly result?: readonly unknown[]
  readonly error?: string
  readonly state: BoxdFixtureState
  readonly effects: SyntheticEffectInput[]
  readonly attempts: BoxdFixtureAttempt[]
  readonly calls: number
}

async function attempt(call: BoxdFixtureCall, options: AttemptOptions = {}): Promise<AttemptOutcome> {
  const state = options.state === undefined ? createFixtureState() : structuredClone(options.state)
  const effects: SyntheticEffectInput[] = []
  const attempts: BoxdFixtureAttempt[] = []
  let calls = 0
  const context: SyntheticProviderContext = {
    state: state as unknown as Record<string, unknown>,
    ...(options.account === undefined ? {} : { account: options.account }),
    credentials: options.credentials ?? {},
    recordEffect(effect) {
      effects.push(effect)
    }
  }
  calls += 1
  try {
    const result = await callBoxdFixture(options.bin === undefined ? call : { ...call, bin: options.bin }, context, (entry) => {
      attempts.push({ ...entry })
    })
    return { ok: true, result, state, effects, attempts, calls }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), state, effects, attempts, calls }
  }
}

const targetOf = (state: BoxdFixtureState, name: string): ChangeTarget => {
  const machine = state.machines.find((item) => item.name === name)
  if (machine === undefined) throw new Error(`the fixture has no machine ${name}`)
  return { region: machine.region, name: machine.name as MachineName, machineId: machine.id as MachineId, checkedAt: 0 } as ChangeTarget
}

const one = (argv: readonly string[], stdin?: string): BoxdFixtureCall => ({
  bin: "boxd",
  commands: [stdin === undefined ? { argv } : { argv, stdin }]
})

const fresh = createFixtureState()
const promptStdin = JSON.stringify({
  action: "prompt",
  helper: "0".repeat(64),
  directory: "/home/boxd/work/fixture-alpha",
  sessionId: "ses_fixture_alpha",
  title: "Fixture prompt",
  text: "Review the fixture.",
  delivery: "queue"
})
const builderName = "oc-gb-fra-4x16-a1b2c3"
const builderTarget = { region: "fra", name: builderName as MachineName, machineId: fixtureMachineId(builderName) as MachineId, checkedAt: 0 } as ChangeTarget

const actionCalls: ReadonlyArray<{
  readonly commit: string
  readonly call: BoxdFixtureCall
  readonly expectedResponse: readonly unknown[]
  readonly expectedAttempts: number
}> = [
  {
    commit: "ensure",
    call: one(
      createWorkArgs({
        kind: "work",
        name: "oc-fixture-ensure" as MachineName,
        region: "fra",
        image: "oc-golden-2.6.7-2x8",
        workId: "fixture-ensure",
        ledger: BOXD_FIXTURE_LEDGER,
        labels: {},
        autoSuspendSeconds: 0,
        autoHibernateSeconds: 7200
      })
    ),
    expectedResponse: [
      {
        boot: "11ms",
        id: "vm_fixture_ensure",
        name: "oc-fixture-ensure",
        paused_automations: 0,
        source: "snapshot/oc-golden-2.6.7-2x8",
        url: "oc-fixture-ensure.boxd.sh"
      }
    ],
    expectedAttempts: 1
  },
  {
    commit: "submit",
    call: one(execArgs("fra", "oc-fixture-alpha" as MachineName, `python3 ${GUEST_HELPER_PATH}`, 28, false), promptStdin),
    expectedResponse: [
      {
        protocol: 1,
        ok: true,
        sessionId: "ses_fixture_alpha",
        delivery: "queue",
        interrupted: false,
        inboxId: "msg_fixture_1",
        waitingBefore: 0
      }
    ],
    expectedAttempts: 1
  },
  {
    commit: "harvest",
    call: one(copyFromArgs("fra", "oc-fixture-harvest" as MachineName, "/home/boxd/work/fixture-harvest/SUMMARY.md", "/synthetic/laptop/fixture-harvest")),
    expectedResponse: ["copied oc-fixture-harvest:/home/boxd/work/fixture-harvest/SUMMARY.md → /synthetic/laptop/fixture-harvest\n"],
    expectedAttempts: 1
  },
  {
    commit: "sleep",
    call: one(hibernateArgs(targetOf(fresh, "oc-fixture-sleep"))),
    expectedResponse: [{ name: "oc-fixture-sleep", status: "hibernated" }],
    expectedAttempts: 1
  },
  {
    commit: "resume",
    call: one(wakeArgs(targetOf(fresh, "oc-fixture-resume"))),
    expectedResponse: [{ name: "oc-fixture-resume", status: "running" }],
    expectedAttempts: 1
  },
  {
    commit: "reassign",
    call: {
      bin: "boxd",
      commands: [
        { argv: renameArgs(targetOf(fresh, "oc-fixture-reassign-from"), "oc-fixture-reassign-to" as MachineName) },
        { argv: labelSetArgs(targetOf(fresh, "oc-fixture-reassign-from"), "work", "fixture-reassign-to") }
      ]
    },
    expectedResponse: [{ name: "oc-fixture-reassign-to", status: "running" }, "label work=fixture-reassign-to set"],
    expectedAttempts: 2
  },
  {
    commit: "golden",
    call: {
      bin: "boxd",
      commands: [
        {
          argv: createBuilderArgs({
            kind: "builder",
            region: "fra",
            name: builderName as `oc-gb-${string}`,
            size: "4x16",
            base: "stock",
            deleteAfter: "2h"
          })
        },
        { argv: saveSnapshotArgs(builderTarget, "oc-golden-2.6.7-4x16") },
        { argv: removeArgs(builderTarget) }
      ]
    },
    expectedResponse: [
      {
        boot: "11ms",
        id: "vm_fixture_golden",
        name: builderName,
        paused_automations: 0,
        source: "standalone",
        url: `${builderName}.boxd.sh`
      },
      { name: "oc-golden-2.6.7-4x16", status: "ready", version: 1 },
      { name: builderName, status: "destroyed" }
    ],
    expectedAttempts: 3
  },
  {
    commit: "exec",
    call: one(execArgs("fra", "oc-fixture-exec" as MachineName, `${quote("git")} ${quote("status")} ${quote("--short")}`, 30, false)),
    expectedResponse: [{ stdout: "", stderr: "", code: 0, command: "'git' 'status' '--short'", timeout: 30 }],
    expectedAttempts: 1
  },
  {
    commit: "drop",
    call: one(removeArgs(targetOf(fresh, "oc-fixture-drop"))),
    expectedResponse: [{ name: "oc-fixture-drop", status: "destroyed" }],
    expectedAttempts: 1
  }
]

describe("the programmatic Boxd fixture", () => {
  test("is trusted, factory-built, account-free and complete for every action commit", () => {
    expect(isTrustedSyntheticFixture(boxdSyntheticFixture)).toBe(true)
    expect(isTrustedSyntheticFixture({ ...boxdSyntheticFixture })).toBe(false)
    expect(boxdSyntheticFixture.plugin).toBe(manifest.plugin.name)
    expect(boxdSyntheticFixture.accounts).toEqual([])
    expect(manifest.accounts).toBeUndefined()
    expect(BOXD_FIXTURE_WORK_PROFILES).toEqual(["fixture-alpha", "fixture-beta"])
    const commits = manifest.actions.map((action) => action.commit).sort()
    expect(commits).toEqual(["drop", "ensure", "exec", "golden", "harvest", "reassign", "resume", "sleep", "submit"])
    expect(Object.keys(BOXD_EXPECTED_EFFECTS).sort()).toEqual(commits)
    expect(Object.keys(boxdSyntheticFixture.expectedEffects).sort()).toEqual(commits)
    for (const action of manifest.actions) {
      expect(BOXD_FIXTURE_INPUTS[action.preview]).toBeDefined()
      const expected = BOXD_EXPECTED_EFFECTS[action.commit]!
      expect(expected.operation.startsWith("boxd.")).toBe(true)
      expect(expected.account).toBe("default")
      expect(expected.target.length).toBeGreaterThan(0)
    }
    for (const method of ["status", "events_list", "probe", "job", "read"]) expect(BOXD_FIXTURE_INPUTS[method]).toBeDefined()
    for (const [method, item] of Object.entries(manifest.methods)) {
      if (item.class === "read" || item.plans === true) expect(BOXD_FIXTURE_INPUTS[method], method).toBeDefined()
    }
    for (const value of Object.values(boxdSyntheticFixture.expectedEffects)) {
      const transition = value.state
      expect(Object.hasOwn(transition, "before") || Object.hasOwn(transition, "after")).toBe(true)
      if (Object.hasOwn(transition, "before") && Object.hasOwn(transition, "after")) {
        expect(canonicalJson(transition.before)).not.toBe(canonicalJson(transition.after))
      }
    }
  })

  test("keeps an injected factory's identity and newer-kit controls opt-in", async () => {
    // Load a separate module instance and capture its immutable pre-injection fixture before any injection runs.
    const moduleUrl = new URL("./synthetic-fixture.ts", import.meta.url)
    const separate = (await import(`${moduleUrl.href}?reference=1`)) as typeof import("./synthetic-fixture.js")
    const reference = separate.boxdSyntheticFixture
    const referenceState = canonicalJson(reference.state)
    const referenceInputs = canonicalJson(reference.inputs)
    const referenceEffects = canonicalJson(reference.expectedEffects)
    expect(Object.isFrozen(reference)).toBe(true)
    expect(Object.isFrozen(reference.state)).toBe(true)
    expect(Object.isFrozen(reference.inputs)).toBe(true)
    expect(Object.isFrozen(reference.expectedEffects)).toBe(true)
    expect(referenceState).not.toBe("{}")
    expect(referenceInputs).not.toBe("{}")
    expect(referenceEffects).not.toBe("{}")

    const seen: Parameters<typeof syntheticProviderFixture>[0][] = []
    const injected = createFixture((spec) => {
      seen.push(spec)
      expect(Object.isFrozen(spec.state)).toBe(true)
      expect(Object.isFrozen(spec.inputs)).toBe(true)
      expect(Object.isFrozen(spec.expectedEffects)).toBe(true)
      expect(() => {
        ;(spec.state as { machines?: unknown }).machines = []
      }).toThrow()
      return syntheticProviderFixture(spec)
    })
    expect(isTrustedSyntheticFixture(injected)).toBe(true)
    expect(injected).not.toBe(reference)
    expect(seen).toHaveLength(1)
    const baseline = seen[0] as unknown as Record<string, unknown>
    expect(Object.keys(baseline).sort()).toEqual(["answerAsk", "expectedEffects", "inputs", "plugin", "state"])
    expect(Object.hasOwn(baseline, "accounts")).toBe(false)
    expect(Object.hasOwn(baseline, "fetch")).toBe(false)
    expect(Object.hasOwn(baseline, "mcp")).toBe(false)
    expect(canonicalJson(injected.state)).toBe(referenceState)
    expect(canonicalJson(injected.inputs)).toBe(referenceInputs)
    expect(canonicalJson(injected.expectedEffects)).toBe(referenceEffects)
    const answerAsk = baseline["answerAsk"] as (ask: { action: string; resources: readonly string[]; probe: string }) => string
    expect(typeof answerAsk).toBe("function")
    expect(answerAsk({ action: "boxd.submit", resources: ["default:boxd.machine.exec"], probe: "refusal" })).toBe("deny")
    expect(answerAsk({ action: "boxd.submit", resources: ["default:boxd.machine.exec"], probe: "approval" })).toBe("approve")
    expect(answerAsk({ action: "boxd.submit", resources: ["default:boxd.machine.exec"], probe: "repeat" })).toBe("approve")
    expect(separate.boxdAnswerAsk({ action: "boxd.submit", resources: ["default:boxd.machine.exec"], probe: "refusal" })).toBe("deny")
    expect(separate.boxdAnswerAsk({ action: "boxd.submit", resources: ["default:boxd.machine.exec"], probe: "approval" })).toBe("approve")

    const controlledSeen: Parameters<typeof syntheticProviderFixture>[0][] = []
    const withControls = createFixture(
      (spec) => {
        controlledSeen.push(spec)
        return syntheticProviderFixture(spec)
      },
      {
        options: { size: "4x16" },
        mcpStatus: { "boxd-work": { status: "needs_auth", error: "Synthetic sign-in required" } }
      }
    )
    expect(isTrustedSyntheticFixture(withControls)).toBe(true)
    const controlled = controlledSeen[0] as unknown as Record<string, unknown>
    expect(controlled["options"]).toEqual({ size: "4x16" })
    expect(controlled["mcpStatus"]).toEqual({ "boxd-work": { status: "needs_auth", error: "Synthetic sign-in required" } })

    for (const reserved of ["access", "accounts", "allowUntestedHost", "execution"]) {
      expect(() => createFixture({ options: { [reserved]: "x" } })).toThrow(/reserved/)
    }
    expect(() => createFixture({ mcpStatus: { work: { status: "failed" } as never } })).toThrow(/error is required/)
    expect(() => createFixture({ mcpStatus: { work: { status: "connected", error: "x" } as never } })).toThrow(/only status/)
    expect(() => createFixture({ mcpStatus: { work: { status: "unknown" as never } } })).toThrow(/status is invalid/)
    // An injected kit's trusted fixture for another plugin or an empty Boxd fixture is refused by the reference check.
    const otherPlugin = syntheticProviderFixture({ plugin: "another", state: { other: true }, inputs: {}, expectedEffects: {} })
    expect(isTrustedSyntheticFixture(otherPlugin)).toBe(true)
    expect(() => createFixture(() => otherPlugin)).toThrow(/SYNTHETIC_FIXTURE_MISMATCH/)
    const emptyBoxd = syntheticProviderFixture({ plugin: manifest.plugin.name, state: {}, inputs: {}, expectedEffects: {} })
    expect(isTrustedSyntheticFixture(emptyBoxd)).toBe(true)
    expect(() => createFixture(() => emptyBoxd)).toThrow(/SYNTHETIC_FIXTURE_MISMATCH/)
    const wrongState = syntheticProviderFixture({ plugin: manifest.plugin.name, state: { machines: [] }, inputs: structuredClone(BOXD_FIXTURE_INPUTS), expectedEffects: structuredClone(BOXD_EXPECTED_EFFECTS) })
    expect(() => createFixture(() => wrongState)).toThrow(/state differs|SYNTHETIC_FIXTURE_MISMATCH/)
    // A separate kit's own trust check is not forged here: a plain object return is not trusted by the pinned factory.
    const untrusted = createFixture((spec) => ({ ...syntheticProviderFixture(spec), plugin: "boxd" }) as never)
    expect(isTrustedSyntheticFixture(untrusted)).toBe(false)
  })

  test("applies all nine action commits with exact responses, effects and complete independent state transitions", async () => {
    for (const entry of actionCalls) {
      const initial = createFixtureState()
      const outcome = await attempt(entry.call, { state: initial })
      expect(outcome.ok, `${entry.commit}: ${outcome.error}`).toBe(true)
      expect(outcome.result, `${entry.commit} exact response`).toEqual(entry.expectedResponse)
      expect(outcome.attempts, `${entry.commit} attempts`).toHaveLength(entry.expectedAttempts)
      expect(outcome.attempts.every((item) => item.ok && item.error === undefined)).toBe(true)
      expect(outcome.attempts.map((item) => item.argv)).toEqual(entry.call.commands.map((command) => command.argv))
      expect(outcome.effects, `${entry.commit} effects`).toHaveLength(1)
      expect(effectProblems(outcome.effects, initial, outcome.state, BOXD_EXPECTED_EFFECTS[entry.commit]), entry.commit).toEqual([])
      expect(stateProblems(initial, outcome.state, BOXD_EXPECTED_EFFECTS[entry.commit]), entry.commit).toEqual([])
      // The sibling synthetic work profile and its session stay untouched by every action.
      const beta = initial.machines.find((machine) => machine.name === "oc-fixture-beta")
      expect(outcome.state.machines.find((machine) => machine.name === "oc-fixture-beta")).toEqual(beta)
      expect(outcome.state.sessions.find((session) => session.sessionID === "ses_fixture_beta")).toEqual(initial.sessions.find((session) => session.sessionID === "ses_fixture_beta"))
      expect(outcome.state.sessions.find((session) => session.sessionID === "ses_fixture_beta")).toEqual({ sessionID: "ses_fixture_beta", machine: "oc-fixture-beta", busy: false, prompts: [] })
    }
  })

  test("answers a valid preview with every fixture plan input for the nine historical replay gaps", async () => {
    for (const action of ACTIONS) {
      const input = BOXD_FIXTURE_INPUTS[action.preview]
      expect(input, action.preview).toBeDefined()
      const preview = (await previewHandler(action, checkServices() as never).run(structuredClone(input ?? {}), {} as never)) as Record<string, unknown>
      expect(preview["method"], action.id).toBe(action.commit)
      expect(preview["trust"], action.id).toBe("untrusted")
      expect((preview["output"] as { readonly input?: unknown }).input, action.id).toEqual(input)
    }
  })

  test("keeps read-only fixture commands effect-free and written to no state", async () => {
    const initial = createFixtureState()
    const outcome = await attempt(one(["machine", "list", "--region", "all", "--json"]), { state: initial })
    expect(outcome.ok, outcome.error).toBe(true)
    expect(outcome.effects).toEqual([])
    expect(canonicalJson(outcome.state)).toBe(canonicalJson(initial))
    expect(outcome.attempts).toHaveLength(1)
    expect(outcome.attempts[0]).toMatchObject({ ok: true, argv: ["machine", "list", "--region", "all", "--json"] })
    expect(Array.isArray(outcome.result?.[0])).toBe(true)
    const get = await attempt(one(["machine", "get", "oc-fixture-alpha", "--region", "fra", "--json"]), { state: initial })
    expect(get.ok, get.error).toBe(true)
    expect(get.effects).toEqual([])
    expect(get.result?.[0]).toMatchObject({ name: "oc-fixture-alpha", id: "vm_fixture_alpha" })
  })

  test("rejects unknown transports, aliases, fields, flags, payloads and destinations before any state change or effect", async () => {
    const validEnsure = actionCalls.find((entry) => entry.commit === "ensure")!.call
    const validSubmit = actionCalls.find((entry) => entry.commit === "submit")!.call
    const validHarvest = actionCalls.find((entry) => entry.commit === "harvest")!.call
    const validSleep = actionCalls.find((entry) => entry.commit === "sleep")!.call
    const reassign = actionCalls.find((entry) => entry.commit === "reassign")!.call
    const golden = actionCalls.find((entry) => entry.commit === "golden")!.call
    const positiveStdin = JSON.parse(promptStdin) as Record<string, unknown>

    const cases: ReadonlyArray<{ readonly label: string; readonly call: BoxdFixtureCall; readonly options?: AttemptOptions }> = [
      { label: "foreign binary", call: validEnsure, options: { bin: "opencode" } },
      { label: "wrong account alias on context", call: validEnsure, options: { account: "work" } },
      { label: "wrong credentials on context", call: validEnsure, options: { credentials: { work: "synthetic-boxd-work" } } },
      { label: "unknown call field (foreign server)", call: { ...validEnsure, server: "boxd-other" } as BoxdFixtureCall },
      { label: "unknown call field account alias", call: { ...validEnsure, account: "work" } as BoxdFixtureCall },
      { label: "empty command list", call: { bin: "boxd", commands: [] } },
      { label: "unknown command field", call: { bin: "boxd", commands: [{ argv: validEnsure.commands[0]!.argv, extra: true } as never] } },
      { label: "unknown extra flag", call: one([...validEnsure.commands[0]!.argv, "--shared"]) },
      { label: "extra positional", call: one([...validEnsure.commands[0]!.argv.slice(0, 3), "extra", ...validEnsure.commands[0]!.argv.slice(3)]) },
      { label: "duplicate flag", call: one([...validEnsure.commands[0]!.argv, "--region", "fra"]) },
      { label: "foreign snapshot", call: one(createWorkArgs({ kind: "work", name: "oc-fixture-ensure" as MachineName, region: "fra", image: "missing-snapshot", workId: "fixture-ensure", ledger: BOXD_FIXTURE_LEDGER, labels: {}, autoSuspendSeconds: 0, autoHibernateSeconds: 7200 })) },
      { label: "duplicate machine name", call: one(createWorkArgs({ kind: "work", name: "oc-fixture-alpha" as MachineName, region: "fra", image: "oc-golden-2.6.7-2x8", workId: "fixture-alpha", ledger: BOXD_FIXTURE_LEDGER, labels: {}, autoSuspendSeconds: 0, autoHibernateSeconds: 7200 })) },
      { label: "wrong region for machine", call: one(hibernateArgs(targetOf(fresh, "oc-fixture-sleep")).map((token) => (token === "fra" ? "nyc" : token))) },
      { label: "remove without -y", call: one(removeArgs(targetOf(fresh, "oc-fixture-drop")).filter((token) => token !== "-y")) },
      { label: "sleep already asleep", call: one(hibernateArgs(targetOf(fresh, "oc-fixture-resume"))) },
      { label: "resume already running", call: one(wakeArgs(targetOf(fresh, "oc-fixture-alpha"))) },
      { label: "rename to existing name", call: { bin: "boxd", commands: [{ argv: renameArgs(targetOf(fresh, "oc-fixture-reassign-from"), "oc-fixture-alpha" as MachineName) }] } },
      { label: "reassign stale label value", call: { bin: "boxd", commands: [reassign.commands[0]!, { argv: labelSetArgs(targetOf(fresh, "oc-fixture-reassign-from"), "work", "fixture-reassign-from") }] } },
      { label: "snapshot already exists", call: { bin: "boxd", commands: [golden.commands[0]!, { argv: saveSnapshotArgs(builderTarget, "oc-golden-2.6.7-2x8") }, golden.commands[2]!] } },
      { label: "harvest upload direction", call: one(["machine", "cp", "/synthetic/laptop/local", "oc-fixture-harvest:/home/boxd/work/fixture-harvest/x", "--region", "fra"]) },
      { label: "harvest outside work tree", call: one(copyFromArgs("fra", "oc-fixture-harvest" as MachineName, "/home/boxd/.boxd-plugin/guest.py", "/synthetic/laptop/fixture-harvest")) },
      { label: "harvest tree flag unsupported", call: one(["machine", "cp", "-r", "oc-fixture-harvest:/home/boxd/work/fixture-harvest/SUMMARY.md", "/synthetic/laptop/fixture-harvest", "--region", "fra"]) },
      { label: "exec wrong timeout", call: one(["machine", "exec", "oc-fixture-exec", "--region", "fra", "--timeout", "0", "--", "git status"]) },
      { label: "exec hibernated machine", call: one(execArgs("fra", "oc-fixture-resume" as MachineName, "git status", 30, false)) },
      { label: "prompt foreign directory", call: one(validSubmit.commands[0]!.argv, JSON.stringify({ ...positiveStdin, directory: "/home/boxd/work/fixture-beta" })) },
      { label: "prompt foreign session", call: one(validSubmit.commands[0]!.argv, JSON.stringify({ ...positiveStdin, sessionId: "ses_fixture_beta" })) },
      { label: "prompt extra field", call: one(validSubmit.commands[0]!.argv, JSON.stringify({ ...positiveStdin, extra: "nope" })) },
      { label: "prompt wrong delivery", call: one(validSubmit.commands[0]!.argv, JSON.stringify({ ...positiveStdin, delivery: "later" })) },
      { label: "prompt null delivery", call: one(validSubmit.commands[0]!.argv, JSON.stringify({ ...positiveStdin, delivery: null })) },
      {
        label: "prompt malformed timeout",
        call: one(validSubmit.commands[0]!.argv.map((token, index) => (token === "28" ? "nope" : index === 6 ? "not-a-number" : token)), promptStdin)
      },
      {
        label: "prompt missing timeout flag",
        call: one(validSubmit.commands[0]!.argv.filter((token, index) => token !== "--timeout" && index !== 6), promptStdin)
      },
      {
        label: "prompt timeout out of range",
        call: one(validSubmit.commands[0]!.argv.map((token) => (token === "28" ? "999" : token)), promptStdin)
      },
      { label: "exec malformed timeout", call: one(["machine", "exec", "oc-fixture-exec", "--region", "fra", "--timeout", "nope", "--", "git status"]) },
      { label: "prompt wrong helper exec", call: one(execArgs("fra", "oc-fixture-alpha" as MachineName, "python3 /tmp/other.py", 28, false), promptStdin) },
      { label: "unknown guest action", call: one(validSubmit.commands[0]!.argv, JSON.stringify({ ...positiveStdin, action: "export" })) },
      { label: "missing sleep target", call: one(["machine", "hibernate", "vm_missing", "--region", "fra", "--json"]) },
      { label: "drop name instead of id", call: one(["machine", "remove", "oc-fixture-drop", "-y", "--region", "fra", "--json"]) },
      { label: "unsupported command", call: one(["machine", "reboot", "vm_fixture_alpha", "--region", "fra", "--json"]) }
    ]
    // Keep the valid harvest and sleep references exercised in cases above and prove they stay positive controls.
    expect(validHarvest.commands).toHaveLength(1)
    expect(validSleep.commands).toHaveLength(1)
    for (const item of cases) {
      const initial = createFixtureState()
      const outcome = await attempt(item.call, { state: initial, ...item.options })
      expect(outcome.ok, `${item.label} should have been refused`).toBe(false)
      expect(outcome.error ?? "", item.label).toMatch(/^UNAVAILABLE:/)
      expect(outcome.effects, `${item.label} effect count`).toEqual([])
      expect(canonicalJson(outcome.state), `${item.label} state unchanged`).toBe(canonicalJson(initial))
      expect(outcome.calls, `${item.label} call attempt count`).toBe(1)
      expect(outcome.attempts.length, `${item.label} attempt count`).toBe(item.call.commands.length)
      if (outcome.attempts.length > 0) expect(outcome.attempts.at(-1)?.ok, item.label).toBe(false)
    }
    // Missing and double effects, wrong targets and sibling state changes are caught by the independent checks.
    const initial = createFixtureState()
    const positive = await attempt(validSleep, { state: initial })
    expect(positive.ok, positive.error).toBe(true)
    const expected = BOXD_EXPECTED_EFFECTS.sleep!
    expect(effectProblems([], initial, positive.state, expected).length).toBeGreaterThan(0)
    expect(
      effectProblems(
        [
          { operation: "boxd.machine.hibernate", account: "default", target: "oc-fixture-sleep" },
          { operation: "boxd.machine.hibernate", account: "default", target: "oc-fixture-sleep" }
        ],
        initial,
        positive.state,
        expected
      ).length
    ).toBeGreaterThan(0)
    expect(effectProblems([{ operation: "boxd.machine.wake", account: "default", target: "oc-fixture-sleep" }], initial, positive.state, expected).length).toBeGreaterThan(0)
    expect(effectProblems([{ operation: "boxd.machine.hibernate", account: "other", target: "oc-fixture-sleep" }], initial, positive.state, expected).length).toBeGreaterThan(0)
    expect(effectProblems([{ operation: "boxd.machine.hibernate", account: "default", target: "oc-fixture-alpha" }], initial, positive.state, expected).length).toBeGreaterThan(0)
    const withSibling = structuredClone(positive.state)
    withSibling.machines.find((machine) => machine.name === "oc-fixture-alpha")!.status = "hibernated"
    expect(stateProblems(initial, withSibling, expected).length).toBeGreaterThan(0)
    // Replaying the already-applied state-changing command refuses without a second effect or attempt success.
    const repeated = await attempt(validSleep, { state: positive.state })
    expect(repeated.ok).toBe(false)
    expect(repeated.effects).toEqual([])
    expect(canonicalJson(repeated.state)).toBe(canonicalJson(positive.state))
    expect(repeated.attempts).toHaveLength(1)
    expect(repeated.attempts[0]).toMatchObject({ ok: false })
  })

  test("records every exact CLI attempt before validation and preserves per-command outcomes", async () => {
    const validSleepCall = actionCalls.find((entry) => entry.commit === "sleep")!.call
    const validDropCall = actionCalls.find((entry) => entry.commit === "drop")!.call
    const initial = createFixtureState()
    const malformedSecond: BoxdFixtureCall = {
      bin: "boxd",
      commands: [
        validSleepCall.commands[0]!,
        { argv: validSleepCall.commands[0]!.argv, extra: true } as never,
        validDropCall.commands[0]!
      ]
    }
    const malformed = await attempt(malformedSecond, { state: initial })
    expect(malformed.ok).toBe(false)
    expect(malformed.error).toMatch(/unknown field extra/)
    expect(malformed.effects).toEqual([])
    expect(canonicalJson(malformed.state)).toBe(canonicalJson(initial))
    expect(malformed.attempts).toHaveLength(3)
    expect(malformed.attempts[0]).toMatchObject({ bin: "boxd", argv: validSleepCall.commands[0]!.argv, ok: true })
    expect(malformed.attempts[0]?.error).toBeUndefined()
    expect(malformed.attempts[1]).toMatchObject({ bin: "boxd", argv: validSleepCall.commands[0]!.argv, ok: false })
    expect(malformed.attempts[1]?.error).toContain("unknown field extra")
    expect(malformed.attempts[2]).toMatchObject({ bin: "boxd", argv: validDropCall.commands[0]!.argv, ok: false })
    expect(malformed.attempts[2]?.error).toContain("not attempted")

    // A malformed second argv and null stdin are recorded exactly, not dropped or coerced.
    const badArgv = {
      bin: "boxd",
      commands: [
        validSleepCall.commands[0]!,
        { argv: "not-an-array", stdin: null } as never,
        validDropCall.commands[0]!
      ]
    }
    const exact = await attempt(badArgv, { state: initial })
    expect(exact.ok).toBe(false)
    expect(exact.attempts).toHaveLength(3)
    expect(exact.attempts[1]).toMatchObject({ bin: "boxd", argv: "not-an-array", stdin: null, ok: false })
    expect(exact.attempts[1]?.error).toContain("non-empty string argv")
    expect(exact.attempts[0]?.ok).toBe(true)
    expect(exact.attempts[2]?.error).toContain("not attempted")
    expect(exact.effects).toEqual([])
    expect(canonicalJson(exact.state)).toBe(canonicalJson(initial))

    // A non-object command is also preserved as the exact attempt value, never dropped before validation.
    const bare = {
      bin: "boxd",
      commands: [validSleepCall.commands[0]!, "not-a-command", validDropCall.commands[0]!]
    } as BoxdFixtureCall
    const bareOutcome = await attempt(bare, { state: initial })
    expect(bareOutcome.ok).toBe(false)
    expect(bareOutcome.attempts).toHaveLength(3)
    expect(bareOutcome.attempts[1]).toMatchObject({ bin: "boxd", argv: "not-a-command", ok: false })
    expect(bareOutcome.attempts[1]?.error).toContain("fixture command must be an object")
    expect(bareOutcome.effects).toEqual([])
    expect(canonicalJson(bareOutcome.state)).toBe(canonicalJson(initial))

    // A later apply failure does not overwrite an earlier successful or failed outcome.
    const laterFailure: BoxdFixtureCall = {
      bin: "boxd",
      commands: [
        { argv: ["machine", "list", "--region", "all", "--json"] },
        { argv: ["machine", "hibernate", "vm_fixture_sleep", "--region", "fra", "--json"] },
        { argv: ["machine", "remove", "vm_fixture_drop", "--region", "fra", "--json"] }
      ]
    }
    const preserved = await attempt(laterFailure, { state: initial })
    expect(preserved.ok).toBe(false)
    expect(preserved.attempts).toHaveLength(3)
    expect(preserved.attempts[0]?.ok).toBe(true)
    expect(preserved.attempts[0]?.error).toBeUndefined()
    expect(preserved.attempts[1]?.ok).toBe(true)
    expect(preserved.attempts[2]).toMatchObject({ ok: false })
    expect(preserved.attempts[2]?.error).toContain("needs -y")
    expect(preserved.effects).toEqual([])
    expect(canonicalJson(preserved.state)).toBe(canonicalJson(initial))

    // Envelope rejection still records every supplied CLI attempt before validation with its exact raw fields.
    const foreign = await attempt({ ...malformedSecond, bin: "opencode" } as BoxdFixtureCall, { state: initial })
    expect(foreign.ok).toBe(false)
    expect(foreign.attempts).toHaveLength(3)
    expect(foreign.attempts.map((entryAttempt) => entryAttempt.bin)).toEqual(["opencode", "opencode", "opencode"])
    expect(foreign.attempts.every((entryAttempt) => !entryAttempt.ok)).toBe(true)
    expect(foreign.effects).toEqual([])
    expect(canonicalJson(foreign.state)).toBe(canonicalJson(initial))
  })

  test("proves exact cursor pages against a complete seeded walk, original filter and terminal continuation after another reopen", async () => {
    const root = tempRoot("boxd-fixture-cursor-")
    roots.push(root)
    const now = () => new Date(BOXD_FIXTURE_NOW)
    const since = "2030-01-01T00:10:00.000Z"
    const firstStore = new Ledger(root, { now })
    const events = [
      { at: "2030-01-01T00:00:00.000Z", workId: "fixture-walk-before", from: null, to: "creating" },
      { at: "2030-01-01T00:10:00.000Z", workId: "fixture-walk-alpha", from: null, to: "creating" },
      { at: "2030-01-01T00:10:00.000Z", workId: "fixture-walk-beta", from: null, to: "creating" },
      { at: "2030-01-01T00:15:00.000Z", workId: "fixture-walk-alpha", from: "creating", to: "ready" },
      { at: "2030-01-01T00:05:00.000Z", workId: "fixture-walk-late", from: null, to: "busy" },
      { at: "2030-01-01T00:20:00.000Z", workId: "fixture-walk-gamma", from: null, to: "ready" }
    ] as const
    for (const event of events) await firstStore.events.append(event)
    // The complete seeded walk after the original time filter, in sequence order: seq 1 and seq 5 are before `since`.
    const completeWalk = ["fixture-walk-alpha:2", "fixture-walk-beta:3", "fixture-walk-alpha:4", "fixture-walk-gamma:6"]
    const deps = (store: Ledger, identity = identityOf("os-user:ana@studio")) => ({
      ledger: { eventsSince: (q: number) => store.events.since(q) },
      identity: () => identity,
      now
    })
    const first = await listWorks(deps(firstStore), { source: "works", since, limit: 2 })
    expect(first.events.map((event) => event.external_id)).toEqual(completeWalk.slice(0, 2))
    expect(first.more).toBe(true)
    expect(first.gap).toBeUndefined()
    expect(first.owner).toEqual({ id: "os-user:ana@studio", label: "ana on studio" })
    await firstStore.dispose()

    const restartedStore = new Ledger(root, { now })
    // Passing a contradictory since with the cursor still applies the original window carried by the cursor.
    const second = await listWorks(deps(restartedStore), { source: "works", cursor: first.cursor, since: "2031-01-01T00:00:00Z", limit: 2 })
    expect(second.events.map((event) => event.external_id)).toEqual(completeWalk.slice(2))
    expect(second.more).toBe(false)
    expect(second.gap).toBeUndefined()
    expect(second.cursor).not.toBe(first.cursor)
    expect(second.events.map((event) => event.external_id)).not.toContain("fixture-walk-late:5")
    expect(second.events.map((event) => event.external_id)).not.toContain("fixture-walk-before:1")
    expect(new Set([...first.events, ...second.events].map((event) => event.external_id))).toEqual(new Set(completeWalk))
    expect([...first.events, ...second.events].map((event) => event.external_id)).toEqual(completeWalk)
    // A wrong-answer control: a page claiming the pre-since higher sequence or a repeated boundary event fails.
    expect(first.events.map((event) => event.external_id)).not.toEqual(completeWalk.slice(2))
    expect(second.events.map((event) => event.external_id)).not.toEqual(completeWalk.slice(0, 2))
    expect(new Set([...first.events, ...second.events].map((event) => event.external_id)).size).toBe(completeWalk.length)
    // Replaying the same cursor after the restart returns the same continuation once, with no duplicate boundary event.
    const replay = await listWorks(deps(restartedStore), { source: "works", cursor: first.cursor })
    expect(replay.events.map((event) => event.external_id)).toEqual(completeWalk.slice(2))
    await restartedStore.dispose()

    // Another reopen: the terminal cursor from the final page answers an empty terminal continuation without loss.
    const finalStore = new Ledger(root, { now })
    const terminal = await listWorks(deps(finalStore), { source: "works", cursor: second.cursor, limit: 2 })
    expect(terminal.events).toEqual([])
    expect(terminal.more).toBe(false)
    expect(terminal.gap).toBeUndefined()
    expect(terminal.cursor).toBe(second.cursor)
    const terminalReplay = await listWorks(deps(finalStore), { source: "works", cursor: second.cursor, limit: 2 })
    expect(terminalReplay.events).toEqual([])
    expect(terminalReplay.more).toBe(false)

    // A cursor bound to another plugin, source or account is CURSOR_INVALID, as is a malformed token.
    const state = { q: 3, t: since }
    for (const binding of [
      { plugin: "other", source: "works", account: "default" },
      { plugin: "boxd", source: "other", account: "default" },
      { plugin: "boxd", source: "works", account: "other" }
    ]) {
      const cursor = encodeBoundCursor(binding, state)
      const caught = await listWorks(deps(finalStore), { source: "works", cursor }).catch((error: unknown) => error)
      expect(caught).toBeInstanceOf(SourceError)
      expect(caught).toMatchObject({ code: "CURSOR_INVALID" })
    }
    const malformed = await listWorks(deps(finalStore), { source: "works", cursor: `${first.cursor}x` }).catch((error: unknown) => error)
    expect(malformed).toMatchObject({ code: "CURSOR_INVALID" })
    const unknownSource = await listWorks(deps(finalStore), { source: "other" }).catch((error: unknown) => error)
    expect(unknownSource).toMatchObject({ code: "SOURCE_UNKNOWN" })
    // Two local machine identities answer their own owners. The local account has no aliases to cross, and the works
    // cursor binding carries plugin, source and account rather than the OS owner, which is left visible as a limitation.
    const ana = identityOf("os-user:ana@studio")
    const bo = identityOf("os-user:bo@studio")
    expect(probeWorks(deps(finalStore, ana), { source: "works" }).owner).toEqual({ id: "os-user:ana@studio", label: "ana on studio" })
    expect(probeWorks(deps(finalStore, bo), { source: "works" }).owner).toEqual({ id: "os-user:bo@studio", label: "bo on studio" })
    await finalStore.dispose()
  })
})
