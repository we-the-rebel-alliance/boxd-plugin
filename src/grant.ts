/**
 * The action-grant verifier `register` holds (contract §8, §13; `docs/reference/grant.md`).
 *
 * An app with no agent confirms a write from its own page: the host signs one action and the exact `{ planId }` for
 * one consumer, account, scope and manifest, and the commit runs only when this module verifies that grant and spends
 * its `jti` once. The verifier itself does no I/O and reads no clock; this module supplies the two things it needs
 * from here:
 *
 * 1. **The host's public keys.** The plugin holds public keys only, and the source of them is the deployment's: the
 *    `actionKeys` option names a JSON file of `{ keys: { <kid>: <PEM> }, revoked?: [<kid>] }`, which the operator
 *    writes from the host's published half. With no file there is no trusted key, and every grant is refused with
 *    `GRANT_KEY_UNKNOWN`, which is the honest answer for a plugin no host has given a key to.
 * 2. **The single-use store.** A spent `jti` must survive a restart, so it is a file per grant under the ledger root,
 *    created with `link(2)` and no replace, which is atomic insert-if-absent across processes: the first caller's link
 *    succeeds, and every later one sees the file and answers `GRANT_REPLAYED`. The receipt is kept until the grant's
 *    `exp`, after which it can never verify again.
 *
 * The `act` module of the contract hands a plugin the grant in the commit's RPC envelope; `register` verifies it before
 * the handler runs, so a commit never trusts the caller.
 */
import { readdir, link, mkdir, readFile, unlink, writeFile } from "node:fs/promises"
import { randomBytes } from "node:crypto"
import { join } from "node:path"
import type { GrantClaims, GrantStore } from "@we-the-rebel-alliance/plugin-contract/grant"
import type { GrantWiring } from "@we-the-rebel-alliance/plugin-contract/register"

/** A grant's `jti`: 1 to 128 characters of letters, digits, `.`, `_`, `:` and `-`, so it is one safe file name. */
const JTI = /^[A-Za-z0-9._:-]{1,128}$/

/** What the `actionKeys` option names: the host's public keys, by `kid`, and the ids it has revoked. */
export interface ActionKeys {
  readonly keys: Readonly<Record<string, string>>
  readonly revoked?: readonly string[]
}

/** One receipt, as `consume` writes it. It is kept past `exp` only if a clock was wrong, so `prune` may remove it. */
interface Receipt {
  readonly jti: string
  readonly act: string
  readonly digest: string
  readonly at: string
  readonly exp: number
}

/** The store's answers: `true` when this call recorded the jti, `false` when it was already spent. */
export function createGrantStore(root: string): GrantStore & { prune(now: number): Promise<number> } {
  const directory = join(root, "grants")
  const fileOf = (jti: string) => join(directory, `${jti}.json`)
  // A receipt is kept a day past its grant's `exp`, so a clock that ran behind cannot resurrect a spent grant. The
  // directory is pruned once per store, and again at most hourly, always before a consume and never after: a prune must
  // never delete the receipt a call is about to read as already spent, which a grant whose `exp` is a day past would
  // otherwise allow.
  let prunedAt = 0
  const pruneBefore = async (now: number) => {
    if (now - prunedAt < 3_600) return
    prunedAt = now
    await pruneReceipts(now)
  }
  const pruneReceipts = async (now: number): Promise<number> => {
    let removed = 0
    let names: string[]
    try {
      names = await readdir(directory)
    } catch {
      return 0
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue
      const path = join(directory, name)
      try {
        const receipt = JSON.parse(await readFile(path, "utf8")) as Receipt
        // A day of margin: `exp` is the grant's, and a receipt is kept well past it so no clock can revive it. A
        // receipt with no usable exp is left alone.
        if (typeof receipt.exp === "number" && receipt.exp + 86_400 < now) {
          await unlink(path)
          removed += 1
        }
      } catch {
        // A receipt this module cannot read is left alone: it may be another process's write in flight.
      }
    }
    return removed
  }
  return {
    async consume(claims: GrantClaims): Promise<boolean> {
      if (!JTI.test(claims.jti)) return false
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const path = fileOf(claims.jti)
      await pruneBefore(Math.floor(Date.now() / 1000)).catch(() => undefined)
      // A temp file beside the receipt, then a hard link: link(2) fails with EEXIST when the name is taken, so exactly
      // one caller creates the receipt even when two verifiers consume the same grant at the same moment.
      const temp = `${path}.${process.pid}.${Date.now()}.${randomBytes(6).toString("hex")}.tmp`
      const receipt: Receipt = { jti: claims.jti, act: claims.act, digest: claims.digest, at: new Date().toISOString(), exp: claims.exp }
      try {
        await writeTemp(temp, `${JSON.stringify(receipt)}\n`)
        await link(temp, path)
        return true
      } catch (error) {
        // EEXIST is the one answer that means another call spent it; anything else is a store that cannot record, which
        // the verifier turns into GRANT_STORE_UNAVAILABLE and the action is refused.
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
        throw error
      } finally {
        await unlink(temp).catch(() => undefined)
      }
    },
    /** Remove every receipt whose grant can no longer verify, and answer how many went. */
    prune: pruneReceipts,
  }
}

/** Write one temp file that `link` then makes visible under its own name. */
async function writeTemp(path: string, text: string): Promise<void> {
  await writeFile(path, text, { mode: 0o600 })
}

/** Read the host's public keys from the file `actionKeys` names, or answer what is wrong with it. */
export async function readActionKeys(path: string): Promise<{ readonly ok: true; readonly keys: ActionKeys } | { readonly ok: false; readonly problem: string }> {
  let text: string
  try {
    text = await readFile(path, "utf8")
  } catch (error) {
    return { ok: false, problem: `the actionKeys file cannot be read: ${(error as NodeJS.ErrnoException).code ?? String(error)}` }
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { ok: false, problem: "the actionKeys file is not JSON" }
  }
  const record = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {}
  const keys = record.keys
  if (typeof keys !== "object" || keys === null || Array.isArray(keys)) return { ok: false, problem: "the actionKeys file declares no keys" }
  const out: Record<string, string> = {}
  for (const [kid, pem] of Object.entries(keys as Record<string, unknown>)) {
    if (typeof pem !== "string" || !pem.includes("BEGIN PUBLIC KEY")) return { ok: false, problem: `the key ${kid} is not a PEM public key` }
    out[kid] = pem
  }
  const revoked = Array.isArray(record.revoked) ? (record.revoked as unknown[]).filter((item): item is string => typeof item === "string") : undefined
  return { ok: true, keys: { keys: out, ...(revoked === undefined ? {} : { revoked }) } }
}

/** The register's wiring for a plugin whose only accounts are none, over the host's keys and the durable store. */
export function grantWiring(keys: ActionKeys, store: GrantStore, audience: string, now: () => number): GrantWiring {
  return { keys: { keys: keys.keys, ...(keys.revoked === undefined ? {} : { revoked: keys.revoked }) }, audience, store, now }
}
