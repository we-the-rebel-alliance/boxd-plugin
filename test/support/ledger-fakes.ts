// The ledger tests' helper, and the prover's: a direct spawn, one child with its timeout and no pool. The runner does
// this in the plugin.
import { spawn as spawnChild } from "node:child_process"
import type { SpawnRequest, SpawnResult } from "../../src/ports.js"

export { tempRoot, removeRoot } from "./temp.js"

/** A direct spawn for the prover: one child, its timeout, no pool. The runner does this in the plugin. */
export function directSpawn(request: SpawnRequest): Promise<SpawnResult> {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const child = spawnChild(request.bin, [...request.args], { stdio: ["pipe", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    const timer = setTimeout(() => child.kill("SIGKILL"), request.timeoutMs)
    child.stdout.on("data", (chunk) => (stdout += chunk))
    child.stderr.on("data", (chunk) => (stderr += chunk))
    child.on("error", reject)
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? 1, stdout, stderr, ms: Date.now() - started })
    })
    child.stdin.end(request.stdin ?? "")
  })
}
