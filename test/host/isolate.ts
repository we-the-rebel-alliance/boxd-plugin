// Imported first, before anything loads OpenCode. OpenCode derives its global paths from the environment, and under
// Bun os.homedir() ignores a changed HOME, so the whole environment is replaced: HOME, OPENCODE_TEST_HOME, XDG_* and
// TMPDIR point into a fresh temp root, nothing else is inherited (no parent OpenCode, provider key or proxy), and the
// working directory moves there too, because the host also opens a location at it. The root is created inside the
// supplied disposable TMPDIR (or the sibling system temp directory when a runner supplies none), never beside it, and is
// itself a git repository: OpenCode looks for `.opencode` folders and project config upwards from a location, and stops
// at the repository's root, so it never finds the agents or skills of whoever runs the test.
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"

/** A folder whose node_modules holds another @opencode/sdk in the supported range, such as 2.4.5, to host the suite instead. */
export const HOST_SDK_DIR = process.env.HOST_SDK_DIR ? resolve(process.env.HOST_SDK_DIR) : undefined
/**
 * The stock OpenCode 2.6.7 binary a host test may drive, captured before the environment is replaced below: the one
 * `OPENCODE_BIN_2_6_7` names, or the machine's own. A path is not a credential and OpenCode does not read it, so it is
 * the one value the suite keeps. A test gates on it with `stockGate`.
 */
export const STOCK_BIN_2_6_7 = process.env.OPENCODE_BIN_2_6_7 ?? "/usr/local/bin/opencode"
/** Whether this run is CI, captured before the environment is replaced below: a test reads it, not the whole environment. */
export const ORIGINAL_CI = process.env.CI
/** The caller's disposable temp root or home, captured before the environment is replaced below. */
function suppliedBase(candidates: readonly (string | undefined)[]): string {
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === "" || !isAbsolute(candidate)) continue
    try {
      if (existsSync(candidate) && statSync(candidate).isDirectory()) return realpathSync(candidate)
    } catch {
      // Try the next caller-supplied disposable location.
    }
  }
  return realpathSync(tmpdir())
}
const base = suppliedBase([process.env.BOXD_HOST_BASE, process.env.TMPDIR])
export const ROOT = realpathSync(mkdtempSync(join(base, "boxd-host-")))
const init = spawnSync("git", ["init", "--quiet", ROOT], { encoding: "utf8" })
if (init.status !== 0) throw new Error(`git init ${ROOT} failed: ${init.stderr}`)
const home = join(ROOT, "home")
const temp = join(ROOT, "tmp")
const KEEP = ["PATH", "LANG", "TZ", "TERM"]
for (const key of Object.keys(process.env)) if (!KEEP.includes(key) && !key.startsWith("BUN_")) delete process.env[key]
Object.assign(process.env, {
  HOME: home,
  OPENCODE_TEST_HOME: home,
  XDG_CONFIG_HOME: join(home, ".config"),
  XDG_DATA_HOME: join(home, ".local", "share"),
  XDG_CACHE_HOME: join(home, ".cache"),
  XDG_STATE_HOME: join(home, ".local", "state"),
  TMPDIR: temp,
  BOXD_HOST_BASE: base,
})
for (const dir of [home, temp]) mkdirSync(dir, { recursive: true })
process.chdir(home)
