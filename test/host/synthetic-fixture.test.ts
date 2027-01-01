// The byte-checked packed Boxd entry on OpenCode 2.6.7's embedded host. The packed tarball is produced here under the
// supplied disposable TMPDIR (or the system temp directory when none is supplied), never beside it, then a fresh child
// test process with its own HOME, TMPDIR and ledger inside that root runs the whole genuine-RPC, all-nine-actions,
// two-profile, permission, replay, persisted-state and durable-cursor scenario. Using a child process keeps Bun's
// startup HOME and the packed plugin's ledger independent of every earlier suite's removed temp directories, and
// ensures this file never writes a provider ledger outside its own scratch lifetime. No real Boxd CLI, machine,
// session, provider or credential is involved.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, isAbsolute, join } from "node:path"

const REPO = realpathSync(join(import.meta.dir, "..", ".."))
const PACKED_SHA256 = "1f6f0044af76f689a440c38921c15a9aed18d77cb2de4f7de93f87e43d82337d"
const DRIVER = join(REPO, "test", "support", "packed-boxd-host.test.ts")

/** Use the supplied disposable TMPDIR as the only scratch base, falling back to the system temp only when absent. */
function scratchBase(): string {
  for (const candidate of [process.env["BOXD_HOST_BASE"], process.env["TMPDIR"]]) {
    if (candidate === undefined || candidate === "" || !isAbsolute(candidate)) continue
    try {
      if (existsSync(candidate) && statSync(candidate).isDirectory()) return realpathSync(candidate)
    } catch {
      // Try the next supplied disposable location; earlier host suites may have removed one temp root.
    }
  }
  return realpathSync(tmpdir())
}

function packEntry(): { readonly root: string; readonly entry: string } {
  const root = mkdtempSync(join(scratchBase(), "boxd-packed-"))
  const tmp = join(root, "pack-tmp")
  const home = join(root, "pack-home")
  const cache = join(root, "pack-cache")
  for (const directory of [tmp, home, cache, join(root, "driver-home"), join(root, "driver-tmp")]) {
    mkdirSync(directory, { recursive: true })
  }
  const given = process.env["PACK_TARBALL"]
  let tarball: string
  if (given !== undefined && given !== "") {
    tarball = join(root, basename(given))
    copyFileSync(given, tarball)
  } else {
    const env = {
      ...process.env,
      HOME: home,
      TMPDIR: tmp,
      npm_config_cache: cache,
      npm_config_offline: "true",
      npm_config_audit: "false",
      npm_config_fund: "false"
    }
    const result = spawnSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", root], { cwd: REPO, env, encoding: "utf8" })
    if (result.status !== 0) throw new Error(`npm pack failed: ${result.stderr}`)
    const packed = JSON.parse(result.stdout) as Array<{ readonly filename?: string }>
    const filename = packed[0]?.filename
    if (typeof filename !== "string") throw new Error(`npm pack answered no filename: ${result.stdout}`)
    tarball = join(root, basename(filename))
  }
  if (!existsSync(tarball) || statSync(tarball).size === 0) throw new Error(`the packed tarball is missing at ${tarball}`)
  const extracted = join(root, "unpacked")
  mkdirSync(extracted)
  const untar = spawnSync("tar", ["-xzf", tarball, "-C", extracted], { encoding: "utf8" })
  if (untar.status !== 0) throw new Error(`tar could not extract the packed entry: ${untar.stderr}`)
  // The packed plugin has no runtime dependencies of its own; its one peer host package resolves from the repository's
  // immutable installed 2.6.7 dependency tree, exactly as the pack install test's peer does.
  symlinkSync(join(REPO, "node_modules"), join(extracted, "package", "node_modules"), "dir")
  return { root, entry: join(extracted, "package", "dist", "index.js") }
}

const packed = packEntry()
const packedPackage = JSON.parse(readFileSync(join(packed.root, "unpacked", "package", "package.json"), "utf8")) as {
  readonly name?: string
  readonly version?: string
  readonly exports?: Readonly<Record<string, string>>
  readonly files?: readonly string[]
}
const manifestPackage = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { readonly name?: string; readonly version?: string }
if (packedPackage.name !== manifestPackage.name || packedPackage.version !== manifestPackage.version) {
  throw new Error("the packed package is not this repository's package")
}
if (packedPackage.exports?.["./server"] !== "./dist/index.js" || !packedPackage.files?.includes("dist")) {
  throw new Error("the packed package does not export ./dist/index.js as its server entry")
}
const packedDigest = createHash("sha256").update(readFileSync(packed.entry)).digest("hex")
if (packedDigest !== PACKED_SHA256) throw new Error(`the packed entry is not the byte-checked ${PACKED_SHA256}; got ${packedDigest}`)

setDefaultTimeout(240_000)
afterAll(() => {
  rmSync(packed.root, { recursive: true, force: true })
})

describe("the byte-checked packed Boxd entry over the simulated host", () => {
  test("runs all nine genuine-RPC actions, replay and durable cursor proofs in an independent child scratch", () => {
    const childEnv = {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: join(packed.root, "driver-home"),
      TMPDIR: join(packed.root, "driver-tmp"),
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      NO_COLOR: "1",
      LANG: "C.UTF-8",
      BOXD_PACKED_ENTRY: packed.entry
    }
    const child = spawnSync(process.execPath, ["test", DRIVER], { cwd: REPO, env: childEnv, encoding: "utf8", timeout: 220_000 })
    const output = `${child.stdout ?? ""}\n${child.stderr ?? ""}`
    if (child.status !== 0) throw new Error(`the packed host child failed with status ${String(child.status)}:\n${output.slice(-6000)}`)
    expect(output).toContain("(pass) the byte-checked packed Boxd entry over the simulated host")
    expect(output).toContain("0 fail")
    expect(output).toContain("1 pass")
  }, 240_000)
})
