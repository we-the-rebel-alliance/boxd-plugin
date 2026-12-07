// The action-grant verifier's own pieces: the host key file a deployment writes, and the durable store that spends a
// `jti` once (contract §8, §13; `docs/reference/grant.md`).
import { describe, expect, test } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createGrantStore, grantWiring, readActionKeys } from "../../src/grant.js"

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
})
