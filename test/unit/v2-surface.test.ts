// The v2 contract surface of the plugin: manifest metadata, least-privilege source reads and refusal before any call,
// the account-free presentation, missing-prerequisite recovery, and the shipped skill and tool references. Everything
// runs against synthetic manifests, fake hosts and local fixtures; no provider, credential or live host is touched.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { statusAnswer } from "@we-the-rebel-alliance/plugin-contract/accounts"
import { consentHash, manifestHash, type InstalledManifest } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { connectionPage, connectionView, parsePresentation } from "@we-the-rebel-alliance/plugin-contract/presentation"
import { read } from "@we-the-rebel-alliance/plugin-contract/read"
import { boxdError } from "../../src/errors.js"
import { createHandlers } from "../../src/handlers/index.js"
import { statusHandler } from "../../src/handlers/status.js"
import { CHANGED_CAPABILITY } from "../../src/handlers/run.js"
import { manifest, PACKAGE, VERSION } from "../../src/manifest.js"
import { parseOptions } from "../../src/options.js"
import { readSkills } from "../../src/skills.js"
import { fleet } from "../support/fleet.js"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const readJson = (path: string) => JSON.parse(readFileSync(join(ROOT, path), "utf8")) as Record<string, unknown>
const call = { unguardedAgents: async () => ({ ok: true, agents: [] }) } as never

describe("the v2 manifest", () => {
  test("declares version 2, the exact host, no accounts and the reviewed method, source and action counts", () => {
    expect(manifest.version).toBe(2)
    expect(manifest.plugin.host).toEqual({ opencode: "2.6.7", tested: [] })
    expect(manifest.accounts).toBeUndefined()
    expect(Object.hasOwn(manifest.options, "properties")).toBe(true)
    expect((manifest.options as { properties: Record<string, unknown> }).properties).not.toHaveProperty("accounts")
    expect(Object.keys(manifest.methods)).toHaveLength(23)
    expect(manifest.sources).toHaveLength(3)
    expect(manifest.actions).toHaveLength(9)
    expect(Object.keys(manifest.events)).toEqual(["changed"])
    const parsed = parseOptions({})
    expect(parsed.access).toBe("all")
    expect(parsed.allowUntestedHost).toBe(false)
  })

  test("keeps every tool description single-line within 300 characters and the namespace within 400", () => {
    const handlers = createHandlers({ runs: {}, selectors: {}, source: {}, status: {}, services: {} } as never)
    for (const [name, handler] of Object.entries(handlers)) {
      const description = handler.description
      expect({ name, length: description.length, usable: description.length > 0 && description.length <= 300 && !/[\r\n]/.test(description) }).toEqual({ name, length: description.length, usable: true })
    }
    expect(manifest.plugin.summary.length).toBeLessThanOrEqual(400)
    expect(manifest.plugin.summary).not.toMatch(/[\r\n]/)
    for (const action of manifest.actions) {
      expect({ action: action.id, usable: action.description.length > 0 && action.description.length <= 300 && !/[\r\n]/.test(action.description) }).toEqual({ action: action.id, usable: true })
    }
  })

  test("classifies every source as personal work data, with least-privilege operations and one real bus signal", () => {
    expect(manifest.sources).toEqual([
      expect.objectContaining({
        id: "boxd.works",
        kind: "events",
        category: "work",
        private: true,
        signals: ["bus"],
        cost: { class: "free" },
        operations: ["boxd.local.ledger.read"],
        method: "events_list",
        input: { source: "works" },
      }),
      expect.objectContaining({
        id: "boxd.works.list",
        kind: "snapshot",
        category: "work",
        private: true,
        cost: { class: "free" },
        operations: ["boxd.local.ledger.read", "boxd.machine.list"],
        method: "status",
        input: { list: "works" },
      }),
      expect.objectContaining({
        id: "boxd.machines.list",
        kind: "snapshot",
        category: "work",
        private: true,
        cost: { class: "free" },
        operations: ["boxd.local.ledger.read", "boxd.machine.list", "boxd.manage.machine-limit"],
        method: "status",
        input: { list: "machines" },
      }),
    ])
    const snapshot = manifest.sources.find((source) => source.id === "boxd.works.list")
    expect(snapshot?.kind === "snapshot" ? snapshot.params : undefined).toBeUndefined()
    const machines = manifest.sources.find((source) => source.id === "boxd.machines.list")
    expect(machines?.kind === "snapshot" ? machines.params : undefined).toBeUndefined()
    expect(machines?.kind === "snapshot" ? machines.output : undefined).toBe("x-boxd/machines")
    expect(machines?.signals).toBeUndefined()
    expect(snapshot?.signals).toBeUndefined()
    const feed = manifest.sources[0]
    expect(feed?.signals).toEqual(["bus"])
    expect(CHANGED_CAPABILITY).toBe(feed?.id)
    for (const source of manifest.sources) {
      const method = manifest.methods[source.method]
      expect(method?.class).toBe("read")
      for (const operation of source.operations) expect(method?.operations).toContain(operation)
      expect(new Set(source.operations).size).toBe(source.operations.length)
    }
  })

  test("gives every action copy, explicit reversibility, combined unique effects and titled inputs", () => {
    for (const action of manifest.actions) {
      expect(action.title.trim().length).toBeGreaterThan(0)
      expect(action.description.trim().length).toBeGreaterThan(0)
      expect(typeof action.reversible).toBe("boolean")
      expect(action.reversible).toBe(false)
      expect(action.undo).toBeUndefined()
      expect(action.effects.length).toBeGreaterThan(0)
      expect(new Set(action.effects).size).toBe(action.effects.length)
      if (action.effects.includes("local")) expect(action.effects).toEqual(["local"])
      if (action.effects.includes("irreversible")) expect(action.reversible).toBe(false)
      expect(Object.hasOwn(action, "effect")).toBe(false)
    }
    expect(manifest.actions.find((action) => action.id === "boxd.drop")?.effects).toEqual(["irreversible"])
    expect(manifest.actions.find((action) => action.id === "boxd.reassign")?.effects).toEqual(["spend"])
    expect(manifest.actions.find((action) => action.id === "boxd.golden")?.effects).toEqual(["spend", "irreversible"])
  })

  test("supplies at least one real skill whose tool references all resolve to declared methods", () => {
    const skills = readSkills()
    expect(skills.length).toBeGreaterThanOrEqual(1)
    const methods = new Set(Object.keys(manifest.methods))
    for (const skill of skills) {
      expect(skill.description.length).toBeGreaterThan(0)
      expect(skill.description.length).toBeLessThanOrEqual(300)
      for (const [, method] of skill.content.matchAll(/tools\.boxd\.([a-z][a-z0-9_]*)/g)) expect(methods.has(method!)).toBe(true)
    }
  })
})

describe("account-free presentation and missing-prerequisite recovery", () => {
  test("presents no provider sign-in, stays neutral, and renders neutral and alternate synthetic host brands", () => {
    const presentation = parsePresentation(readJson("presentation.v1.json"), manifest)
    expect(presentation.provider).toEqual({ id: "boxd", label: "boxd" })
    expect(presentation.connection).toBeUndefined()
    const base = { presentation, stage: "ready" as const }
    expect(connectionView(base)).toMatchObject({ stage: "ready", title: "Ready", body: "This plugin needs no separate sign-in.", access: [] })
    expect(() => connectionView({ ...base, stage: "review" })).toThrow(/no account flow/)
    const neutral = connectionPage(base)
    expect(neutral).toContain("Ready")
    expect(neutral).not.toContain("Sign in")
    expect(neutral).not.toContain("Connect")
    const first = connectionPage({ ...base, brand: { name: "Sample Host" } })
    const second = connectionPage({ ...base, brand: { name: "Alternate Workspace" } })
    expect(first).toContain("Sample Host")
    expect(first).not.toContain("Alternate Workspace")
    expect(second).toContain("Alternate Workspace")
    expect(second).not.toContain("Sample Host")
    const answer = statusAnswer({ manifest, version: VERSION, hostVersion: "2.6.7", accounts: [], problems: [], unguardedAgents: { ok: true, agents: [] } })
    expect(answer).toMatchObject({ accounts: [], state: "ready", nextStep: null, host: { version: "2.6.7", range: "2.6.7", tested: [] } })
  })

  test("reports a missing CLI or sign-in without credentials, then recovers to ready", async () => {
    const missing = (await statusHandler({
      hostVersion: "2.6.7",
      problems: () => [],
      fleet: async () => Promise.reject(boxdError("BOXD_MISSING", "the boxd CLI is not on PATH.")),
      works: async () => fleet(),
    }).run({}, call)) as Record<string, unknown>
    expect(missing).toMatchObject({ state: "error" })
    expect(String(missing["nextStep"])).toContain("boxd CLI")
    const signedOut = (await statusHandler({
      hostVersion: "2.6.7",
      problems: () => [],
      fleet: async () => fleet({ cli: { signedIn: false, version: null, code: "BOXD_MISSING", error: "not signed in" } }),
      works: async () => fleet(),
    }).run({}, call)) as Record<string, unknown>
    expect(signedOut).toMatchObject({ state: "error" })
    expect(String(signedOut["nextStep"])).toContain("boxd auth login")
    const recovered = await statusHandler({
      hostVersion: "2.6.7",
      problems: () => [],
      fleet: async () => fleet(),
      works: async () => fleet(),
    }).run({}, call)
    expect(recovered).toMatchObject({ state: "ready", nextStep: null, accounts: [] })
  })
})

describe("least-privilege source reads under the v2 contract", () => {
  const installed = (): InstalledManifest => ({ package: PACKAGE, version: VERSION, directory: ROOT, manifest, hash: manifestHash(manifest) })
  const context = { now: Date.UTC(2026, 11, 22, 12, 0, 0), timeZone: "UTC" }
  const grant = (source: string, over: Record<string, unknown> = {}) => ({ consumer: "notes", source, account: "default", manifestHash: installed().hash, ...over })

  function fakeHost(
    answer: unknown = { data: { items: [], editable: false }, asOf: "2026-12-23T12:00:00.000Z", trust: "untrusted" },
    byMethod: Readonly<Record<string, unknown>> = {},
  ) {
    const calls: Array<{ method: string; input: Record<string, unknown>; rules: readonly unknown[] }> = []
    let closed = 0
    let opened = 0
    let openedRules: readonly unknown[] = []
    const evidence = (query: { readonly source: string; readonly account: string; readonly consumer: string; readonly grantId: string }) => ({
      principal: "prn_test",
      consumer: query.consumer,
      tenant: "tenant-test",
      destination: { id: "personal-test", kind: "personal", authorized: true },
      bindingId: "bnd_test",
      plugin: "boxd",
      package: PACKAGE,
      version: VERSION,
      source: query.source,
      account: query.account,
      credentialId: "cred_test",
      identity: { issuer: "https://id.example.test/tenant-test", subject: "boxd:u-ana" },
      manifestHash: installed().hash,
      consentHash: consentHash(manifest),
      packageHash: `sha256:${"c".repeat(64)}`,
      grantId: query.grantId,
      grantRevision: 1,
      selection: { kind: "whole" },
      expiresAt: "2027-01-01T00:00:00Z",
      authorities: [],
      authorisedParams: {},
    })
    return {
      calls,
      closed: () => closed,
      opened: () => opened,
      rules: () => openedRules,
      host: {
        policy: {
          authority: {
            now: () => Date.parse("2026-12-23T12:00:00.000Z"),
            resolve: async (query: { readonly source: string; readonly account: string; readonly consumer: string; readonly grantId: string }) => ({ ok: true, evidence: evidence(query) }),
          },
        },
        async openSession({ rules }: { rules: readonly unknown[] }) {
          opened++
          openedRules = rules
          return {
            sessionID: "ses_read_synthetic",
            async close() {
              closed++
            },
            rules,
          }
        },
        async status() {
          return { accounts: [] }
        },
        async call(request: { method: string; input: Record<string, unknown> }) {
          calls.push({ method: request.method, input: request.input, rules: [] })
          return Object.hasOwn(byMethod, request.method) ? byMethod[request.method] : answer
        },
      },
    }
  }

  test("refuses a revoked, wrong-consumer, stale-manifest or widened-scope read before any provider call", async () => {
    const fake = fakeHost()
    for (const request of [
      { source: "boxd.works", grant: grant("boxd.works", { disabled: true }) },
      { source: "boxd.works", grant: grant("boxd.works"), consumer: "other" },
      { source: "boxd.works", grant: grant("boxd.works", { manifestHash: `sha256:${"0".repeat(64)}` }) },
      { source: "boxd.works", grant: grant("boxd.works"), scope: { channel: ["x"] } },
    ]) {
      const outcome = await read(fake.host as never, {
        installed: installed(),
        source: request.source,
        grant: request.grant,
        consumer: request.consumer ?? "notes",
        policy: { grantId: "grn_read" },
        ...(request.scope ? { scope: request.scope } : {}),
        context,
      })
      expect(outcome.ok).toBe(false)
      if (!outcome.ok) expect(["SOURCE_DISABLED", "PERMISSION_DENIED", "SCHEMA_VIOLATION"]).toContain(outcome.failure.code)
    }
    expect(fake.calls).toEqual([])
  })

  test("refuses undeclared snapshot params and sends the fixed input for the whole works snapshot", async () => {
    const fake = fakeHost()
    const refused = await read(fake.host as never, {
      installed: installed(),
      source: "boxd.works.list",
      grant: grant("boxd.works.list"),
      consumer: "notes",
      policy: { grantId: "grn_read" },
      params: { limit: 5 },
      context,
    })
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.failure.code).toBe("SCHEMA_VIOLATION")
    expect(fake.calls).toEqual([])
    const allowed = await read(fake.host as never, {
      installed: installed(),
      source: "boxd.works.list",
      grant: grant("boxd.works.list"),
      consumer: "notes",
      policy: { grantId: "grn_read" },
      pick: ["items"],
      context,
    })
    expect(allowed).toMatchObject({ ok: true, kind: "snapshot", snapshot: { data: { items: [] }, trust: "untrusted" } })
    expect(fake.calls).toEqual([{ method: "status", input: { list: "works" }, rules: [] }])
    expect(fake.opened()).toBe(1)
    expect(fake.closed()).toBe(1)
    expect(fake.rules()).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "boxd.status", resource: "*", effect: "allow" },
      { action: "boxd.read", resource: "default:boxd.local.ledger.read", effect: "allow" },
      { action: "boxd.read", resource: "default:boxd.machine.list", effect: "allow" },
    ])
  })

  test("sends the fixed machines input and checks the machine summary against its inline schema", async () => {
    const summary = {
      counts: { work: 1, registry: 0, "other-ledger": 0, kept: 0, golden: 0, orphan: 0 },
      orphans: [],
      more: 0,
      limit: 600,
      inUse: 1,
      free: 599,
      byState: { running: 1, starting: 0, standby: 0, hibernated: 0, stopped: 0, other: 0 },
      works: 1,
      perRegion: [{ region: "fra", limit: 300, inUse: 1, free: 299, byState: { running: 1, starting: 0, standby: 0, hibernated: 0, stopped: 0, other: 0 }, works: 1 }],
    }
    const machinesAnswer = { data: summary, asOf: "2026-12-23T12:00:00.000Z", trust: "untrusted" }
    const fake = fakeHost(undefined, { status: machinesAnswer })
    const allowed = await read(fake.host as never, {
      installed: installed(),
      source: "boxd.machines.list",
      grant: grant("boxd.machines.list"),
      consumer: "notes",
      policy: { grantId: "grn_machines" },
      pick: ["counts"],
      context,
    })
    expect(allowed).toMatchObject({ ok: true, kind: "snapshot", snapshot: { data: { counts: summary.counts }, trust: "untrusted" } })
    expect(fake.calls).toEqual([{ method: "status", input: { list: "machines" }, rules: [] }])
    expect(fake.rules()).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "boxd.status", resource: "*", effect: "allow" },
      { action: "boxd.read", resource: "default:boxd.local.ledger.read", effect: "allow" },
      { action: "boxd.read", resource: "default:boxd.machine.list", effect: "allow" },
      { action: "boxd.read", resource: "default:boxd.manage.machine-limit", effect: "allow" },
    ])
  })
})
