// The action-grant verifier's own pieces: the host key file a deployment writes, and the durable store that spends a
// `jti` once (contract §8, §13; `docs/reference/grant.md`).
import { describe, expect, test } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { signGrant, verifyGrant } from "@we-the-rebel-alliance/plugin-contract/grant"
import { createGrantStore, grantWiring, readActionKeys } from "../../src/grant.js"
import { PACKAGE } from "../../src/manifest.js"

const publicPem = () => generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()
const root = () => mkdtempSync(join(realpathSync("/tmp"), "boxd-grant-unit-"))
const write = (dir: string, name: string, text: string) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), text)
  return join(dir, name)
}

describe("readActionKeys", () => {
  test("reads a host key file: its keys by kid, and the ids it has revoked", async () => {
    const dir = root()
    const path = write(dir, "action-keys.json", JSON.stringify({ keys: { host_1: publicPem() }, revoked: ["host_old"] }))
    const read = await readActionKeys(path)
    expect(read.ok).toBe(true)
    if (!read.ok) return
    expect(Object.keys(read.keys.keys)).toEqual(["host_1"])
    expect(read.keys.revoked).toEqual(["host_old"])
  })

  test("refuses a missing file, malformed JSON, no keys, and a value that is not a PEM public key", async () => {
    const dir = root()
    const cases: [string, string | undefined][] = [
      ["a missing file", undefined],
      ["malformed JSON", "{not json"],
      ["no keys", JSON.stringify({})],
      ["a key that is not a PEM public key", JSON.stringify({ keys: { host_1: "not a key" } })],
    ]
    for (const [what, text] of cases) {
      const path = text === undefined ? join(dir, "absent.json") : write(dir, `key-${what.replaceAll(" ", "-")}.json`, text)
      const read = await readActionKeys(path)
      expect({ what, ok: read.ok }).toEqual({ what, ok: false })
      if (!read.ok) expect(read.problem.length).toBeGreaterThan(0)
    }
  })

  test("wires the register: the audience, the keys and the clock", () => {
    const store = createGrantStore(root())
    const wiring = grantWiring({ keys: { host_1: publicPem() }, revoked: [] }, store, "@we-the-rebel-alliance/boxd-plugin", () => 1_765_000_000)
    expect(wiring.audience).toBe("@we-the-rebel-alliance/boxd-plugin")
    expect(Object.keys(wiring.keys.keys)).toEqual(["host_1"])
    expect(wiring.keys.revoked).toEqual([])
    expect(wiring.store).toBe(store)
    expect(wiring.now?.()).toBe(1_765_000_000)
  })

  test("refuses a destructive action grant without a person's confirmation, and spends a confirmed grant once", async () => {
    const dir = root()
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")
    const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString()
    const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString()
    const store = createGrantStore(dir)
    const wiring = grantWiring({ keys: { host_1: publicPem }, revoked: [] }, store, PACKAGE, () => 1_765_000_000)
    const manifest = `sha256:${"0".repeat(64)}`
    const input = { planId: "plan-cfm-1" }
    const token = (cfm: boolean) =>
      signGrant({
        kid: "host_1",
        key: privatePem,
        audience: PACKAGE,
        consumer: "example-app",
        capability: "boxd.drop",
        account: "default",
        act: "boxd.drop",
        manifest,
        input,
        iat: 1_764_999_990,
        exp: 1_765_000_050,
        jti: "jti-cfm-1",
        ...(cfm ? { cfm: true as const } : {}),
      })
    const request = (grant: string) => ({
      grant,
      input,
      act: "boxd.drop",
      actions: { "boxd.drop": "required" as const },
      keys: wiring.keys,
      audience: wiring.audience,
      consumer: "example-app",
      capability: "boxd.drop",
      account: "default",
      manifest,
      now: 1_765_000_000,
      store,
    })
    const unconfirmed = await verifyGrant(request(token(false)))
    expect(unconfirmed).toMatchObject({ ok: false, code: "GRANT_CONFIRMATION_REQUIRED" })
    const confirmed = token(true)
    expect(await verifyGrant(request(confirmed))).toMatchObject({ ok: true, claims: { act: "boxd.drop", cfm: true } })
    expect(await verifyGrant(request(confirmed))).toMatchObject({ ok: false, code: "GRANT_REPLAYED" })
  })
})
