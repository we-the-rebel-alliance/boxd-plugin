// The contract's own `act` against this plugin on a real 2.6.7 host: an app with no agent previews a write and commits
// it under a host-signed grant, which `register` verifies and spends once.
//
// This is the proof the review asked for and the fixture's shape cannot give: `act` runs the real preview method, mints
// a real planId, signs a real Ed25519 grant for `{ planId }`, and checks both answers against the action's declared
// schema. With no grant the commit is refused; a grant for another plan's digest is refused. The store's single use is
// proved on its own, where the verifier's code is visible.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { act } from "@we-the-rebel-alliance/plugin-contract/act"
import { manifestHash } from "@we-the-rebel-alliance/plugin-contract/manifest"
import { signGrant } from "@we-the-rebel-alliance/plugin-contract/grant"
import type { ReadHost } from "@we-the-rebel-alliance/plugin-contract/read"
import { manifest, PACKAGE, VERSION } from "../../src/manifest.js"
import { change, cleanup, session, startHost as baseStartHost, until, type Host } from "./harness.js"
const startHost = (input: Parameters<typeof baseStartHost>[0] = {}) =>
  baseStartHost({ ...input, options: { spendCeiling: { machineHours: 100 }, ...(input.options ?? {}) } })

setDefaultTimeout(120_000)
afterAll(cleanup)

const CAPABILITIES = manifest
// `manifestHash` already answers `sha256:<hex>`, which is the form a grant binds.
const MANIFEST_HASH = manifestHash(CAPABILITIES)

/** The host's action key: a fresh Ed25519 pair, whose public half the plugin is given through `actionKeys`. */
function hostKey(directory: string): { readonly kid: string; readonly publicKey: string; readonly privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  const kid = "host_fixture"
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString()
  const secret = privateKey.export({ type: "pkcs8", format: "pem" }).toString()
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, "action-keys.json"), `${JSON.stringify({ keys: { [kid]: pem } }, null, 2)}\n`)
  return { kid, publicKey: pem, privateKey: secret }
}

/**
 * The plugin's own package as `act` reads it, with the manifest the built bundle carries. The directory is this test
 * file's own, not the process's working directory: the suite changes that to a temp home, and a file that finishes
 * first removes it.
 */
function installed() {
  return { package: PACKAGE, version: VERSION, directory: join(import.meta.dir, "..", ".."), manifest: CAPABILITIES, hash: MANIFEST_HASH }
}

/** A grant for one action: the consumer, the account and the manifest the person consented to. */
const grantFor = (action: string) => ({ consumer: "example-app", action, account: "default", manifestHash: MANIFEST_HASH })

/** The host `act` reads: it calls the plugin's RPC with `{ sessionID, input, grant?, consumer? }`, as a host does. */
function hostOf(host: Host): ReadHost {
  const rpc = host.client.rpc as unknown as { call: (request: object) => Promise<{ output: Record<string, unknown> }> }
  // The status read runs in an opened session, as the contract's own host does it.
  let statusSession: string | undefined
  return {
    policy: {} as never,
    /** The plugin's status, which `act` fences an account from: no accounts here, so the fence names none. */
    async status() {
      statusSession ??= (await host.client.sessions.create({ agent: "build", location: host.location })).id
      const answer = await rpc.call({ rpcID: "boxd", method: "status", input: { sessionID: statusSession, input: {} }, location: host.location })
      return answer.output
    },
    async openSession() {
      return { sessionID: await until("a session", async () => (await host.client.sessions.create({ agent: "build", location: host.location })).id), close: async () => undefined }
    },
    async call(request) {
      const pending = rpc.call({
        rpcID: "boxd",
        method: request.method,
        input: { sessionID: request.sessionID, input: request.input, ...(request.grant === undefined ? {} : { grant: request.grant }), ...(request.consumer === undefined ? {} : { consumer: request.consumer }) },
        location: host.location,
      })
      let settled = false
      const poll = (async () => {
        while (!settled) {
          const listed = await host.client.permission.list({ sessionID: request.sessionID }).catch(() => [])
          for (const item of listed) {
            const id = (item as { id?: string }).id
            if (typeof id === "string") {
              await host.client.permission.reply({ sessionID: request.sessionID, requestID: id, decision: "reject" }).catch(() => undefined)
            }
          }
          if (!settled) await Bun.sleep(10)
        }
      })()
      const answer = await pending.finally(() => {
        settled = true
      })
      await poll.catch(() => undefined)
      return answer.output
    },
  }
}

/** The commit's token: the planId digest, one consumer, one account and the manifest. */
function tokenOf(keys: { readonly kid: string; readonly privateKey: string }, planId: string, action: string): string {
  const iat = Math.floor(Date.now() / 1000)
  return signGrant({
    kid: keys.kid,
    key: keys.privateKey,
    audience: PACKAGE,
    consumer: "example-app",
    capability: action,
    account: "default",
    act: action,
    manifest: MANIFEST_HASH,
    input: { planId },
    iat,
    exp: iat + 60,
    jti: `jti-act-${planId.slice(0, 12)}`,
    cfm: true,
  })
}

describe("the grant store", () => {
  test("consumes a jti once, across processes, and prunes only what expired", async () => {
    const { createGrantStore } = await import("../../src/grant.js")
    const root = mkdtempSync(join(realpathSync("/tmp"), "boxd-act-grant-"))
    const store = createGrantStore(root)
    const claims = {
      jti: "jti-once-1",
      aud: PACKAGE,
      consumer: "example-app",
      capability: "boxd.drop",
      account: "default",
      scope: {},
      act: "boxd.drop",
      digest: `sha256:${"a".repeat(64)}`,
      manifest: MANIFEST_HASH,
      iat: 1,
      exp: Math.floor(Date.now() / 1000) + 60,
    }
    expect(await store.consume(claims)).toBe(true)
    expect(await store.consume(claims)).toBe(false)
    // A second store over the same root sees the receipt: the record is the file, not this process's memory.
    const other = createGrantStore(root)
    expect(await other.consume(claims)).toBe(false)
    // A receipt is kept a day past its grant's `exp`, so a clock that ran behind cannot revive a spent grant.
    const exp = Math.floor(Date.now() / 1000) + 60
    expect(await store.prune(exp)).toBe(0)
    expect(await store.prune(exp + 86_400)).toBe(0)
    expect(await store.prune(exp + 86_401)).toBe(1)
    expect(await store.consume(claims)).toBe(true)
  })
})

describe("the contract's act against this plugin", () => {
  test("previews with the act's input, then commits under a host-signed grant", async () => {
    const dir = mkdtempSync(join(realpathSync("/tmp"), "boxd-act-"))
    const keys = hostKey(dir)
    const host = await startHost({ options: { actionKeys: join(dir, "action-keys.json") } })
    try {
      const read = hostOf(host)
      const action = "boxd.drop"
      const preview = await act(read, { installed: installed(), action, grant: grantFor(action), consumer: "example-app", phase: "preview", input: { workId: "review-api" } })
      if (!preview.ok || preview.phase !== "preview") throw new Error(`the preview failed: ${JSON.stringify(preview)}`)
      expect(preview.ok).toBe(true)
      expect(preview.preview.trust).toBe("untrusted")
      expect(preview.preview.method).toBe("drop")
      expect(preview.preview.changes?.length).toBeGreaterThan(0)

      const commit = await act(read, {
        installed: installed(),
        action,
        grant: grantFor(action),
        consumer: "example-app",
        phase: "commit",
        planId: preview.preview.planId,
        grantToken: tokenOf(keys, preview.preview.planId, action),
      })
      // The grant verified in `register` and the commit reached its own handler: the plugin's guard then refuses the work
      // this fixture never made. A grant or schema failure would read GRANT_INVALID or SCHEMA_VIOLATION, so the refusal
      // the plugin wrote is what proves the whole path ran.
      if (commit.ok) throw new Error("boxd.drop on a work that does not exist should have been refused")
      expect(commit.failure.code).toBe("INPUT_INVALID")
      expect(commit.failure.message).toContain("No open work has the id")
    } finally {
      await host.close()
    }
  })

  test("refuses a paid commit under a host-signed grant, because its price in euros is no exact USD bound", async () => {
    const dir = mkdtempSync(join(realpathSync("/tmp"), "boxd-act-"))
    const keys = hostKey(dir)
    const host = await startHost({ options: { actionKeys: join(dir, "action-keys.json") } })
    try {
      const read = hostOf(host)
      const action = "boxd.ensure"
      const preview = await act(read, { installed: installed(), action, grant: grantFor(action), consumer: "example-app", phase: "preview", input: { workId: "review-api" } })
      if (!preview.ok || preview.phase !== "preview") throw new Error(`${action} preview failed: ${JSON.stringify(preview)}`)
      const commit = await act(read, {
        installed: installed(),
        action,
        grant: grantFor(action),
        consumer: "example-app",
        phase: "commit",
        planId: preview.preview.planId,
        grantToken: tokenOf(keys, preview.preview.planId, action),
      })
      if (commit.ok) throw new Error("a paid commit without an exact USD bound should have been refused")
      expect(commit.failure.message).toContain("cost bound is unknown")
      expect(host.boxd.calls().some((call) => call.startsWith("machine new"))).toBe(false)
    } finally {
      await host.close()
    }
  })

  test("succeeds on the commit phase: an ensured work hibernates under a host-signed grant", async () => {
    const dir = mkdtempSync(join(realpathSync("/tmp"), "boxd-act-"))
    const keys = hostKey(dir)
    const host = await startHost({ options: { actionKeys: join(dir, "action-keys.json") } })
    try {
      const read = hostOf(host)
      // A person's yes makes the work, so `sleep` has a machine to hibernate: the commit then succeeds, and `act` must
      // check the commit's answer against the action's declared schema (`{ output: { input, receipt }, trust }`).
      const made = await change(host, await session(host, "build"), "build", "boxd_ensure", "always", { workId: "review-api" })
      expect(made.ok, String(made.error)).toBe(true)
      const action = "boxd.sleep"
      const preview = await act(read, { installed: installed(), action, grant: grantFor(action), consumer: "example-app", phase: "preview", input: { workId: "review-api" } })
      if (!preview.ok || preview.phase !== "preview") throw new Error(`${action} preview failed: ${JSON.stringify(preview)}`)
      const commit = await act(read, {
        installed: installed(),
        action,
        grant: grantFor(action),
        consumer: "example-app",
        phase: "commit",
        planId: preview.preview.planId,
        grantToken: tokenOf(keys, preview.preview.planId, action),
      })
      if (!commit.ok) throw new Error(`${action} commit failed: ${commit.failure.code} ${commit.failure.message}`)
      expect(commit.phase).toBe("commit")
      if (commit.phase === "commit") {
        expect(commit.result.trust).toBe("untrusted")
        expect(commit.result.output).toBeDefined()
      }
      expect(host.boxd.calls().some((call) => call.startsWith("machine hibernate"))).toBe(true)
    } finally {
      await host.close()
    }
  })

  test("runs a commit without a grant under allow-by-default access, and refuses a grant signed for another plan's digest", async () => {
    const dir = mkdtempSync(join(realpathSync("/tmp"), "boxd-act-"))
    const keys = hostKey(dir)
    const host = await startHost({ options: { actionKeys: join(dir, "action-keys.json") } })
    try {
      const read = hostOf(host)
      const action = "boxd.sleep"
      const preview = await act(read, { installed: installed(), action, grant: grantFor(action), consumer: "example-app", phase: "preview", input: { workId: "review-api" } })
      if (!preview.ok || preview.phase !== "preview") throw new Error("the preview did not answer")
      const request = { installed: installed(), action, grant: grantFor(action), consumer: "example-app", phase: "commit" as const, planId: preview.preview.planId }
      // Under access all the commit session's allow rules let the commit run without a grant; the handler's own
      // missing-work refusal proves it reached the write.
      const noGrant = await act(read, request)
      expect(noGrant.ok).toBe(false)
      if (!noGrant.ok) expect(noGrant.failure.code).toBe("INPUT_INVALID")
      // A fresh plan commits under its own grant; the work does not exist, so its own guard refuses it, which is not a
      // grant failure. The store's single use is proved by its own test below, where the verifier's code is visible.
      const own = await act(read, { installed: installed(), action, grant: grantFor(action), consumer: "example-app", phase: "preview", input: { workId: "review-api" } })
      if (!own.ok || own.phase !== "preview") throw new Error("the own preview did not answer")
      const ownRequest = { ...request, planId: own.preview.planId }
      const first = await act(read, { ...ownRequest, grantToken: tokenOf(keys, own.preview.planId, action) })
      if (!first.ok) expect(first.failure.code).toBe("INPUT_INVALID")
      const again = await act(read, { installed: installed(), action, grant: grantFor(action), consumer: "example-app", phase: "preview", input: { workId: "review-api" } })
      if (!again.ok || again.phase !== "preview") throw new Error("the second preview did not answer")
      const second = await act(read, { ...request, planId: again.preview.planId, grantToken: tokenOf(keys, own.preview.planId, action) })
      expect(second.ok).toBe(false)
      // A token signed for another plan's digest is refused, because a grant binds the exact input: the contract maps
      // every grant refusal to GRANT_INVALID and the sentence says the input differs. The store's single use is proved
      // on its own above, where the verifier's code is visible.
      if (!second.ok) {
        expect(second.failure.code).toBe("GRANT_INVALID")
        expect(second.failure.message).toContain("the input is not the input the grant was signed for")
      }
    } finally {
      await host.close()
    }
  })
})
