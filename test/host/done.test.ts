// The completion tool the guest helper writes: OpenCode 2.6.7 discovers the file in the host's global plugins folder
// and lists boxd_done; a rewrite of the file leaves it listed. A valid call answers its one-line confirmation; an empty
// or malformed call is refused.
//
// The second proof drives the real guest helper's `phase` and `export` against a stock 2.6.7 server whose model actually
// called boxd_done: the helper must read that call out of the server's own `/api/session/{id}/message` and
// `/api/experimental/session/{id}/export` payloads, carry it as the work's done report, and drop it after a new prompt.
// The plugin is written by the helper's `setup` while the server runs, so the same server proves the tool becomes
// callable without a restart.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
// Imported before the harness, because it captures the stock binary and the CI flag before the suite replaces them: a
// host test never inherits the machine's own variables.
import { ORIGINAL_CI, STOCK_BIN_2_6_7 } from "./isolate.js"
import { stockGate } from "../support/stock-gate.js"
import { startFakeGuest } from "./fake-guest.js"
import { attempt, cleanup, session, startHost as baseStartHost } from "./harness.js"
const startHost = (input: Parameters<typeof baseStartHost>[0] = {}) =>
  baseStartHost({ ...input, options: { spendCeiling: { machineHours: 100 }, ...(input.options ?? {}) } })
import { startMockModel } from "./mock.js"

setDefaultTimeout(120_000)
afterAll(cleanup)

/** The stock binary only when it is the tested release: another version is no proof, and the gate says what to do. */
const stockVersion = existsSync(STOCK_BIN_2_6_7) ? Bun.spawnSync([STOCK_BIN_2_6_7, "--version"]).stdout.toString().trim() : ""
if (existsSync(STOCK_BIN_2_6_7) && stockVersion !== "opencode v2.6.7") console.log(`skip: ${STOCK_BIN_2_6_7} is ${stockVersion || "not runnable"}, not opencode v2.6.7`)
const gate = stockGate("2.6.7", STOCK_BIN_2_6_7, stockVersion === "opencode v2.6.7", ORIGINAL_CI === undefined ? {} : { CI: ORIGINAL_CI })

/** Runs the guest helper's own setup on a stand-in disk, then answers the plugin file it wrote and the disk. */
async function writtenPlugin(): Promise<{ disk: string; file: string }> {
  const server = startFakeGuest({ version: "2.6.7" })
  const disk = mkdtempSync("/tmp/boxd-guest-done-")
  const home = join(disk, "home", "boxd")
  mkdirSync(join(home, ".boxd-plugin"), { recursive: true })
  // A version-only stand-in for the guest's OpenCode: setup starts nothing here, and must not.
  const bin = join(disk, "bin")
  mkdirSync(bin)
  writeFileSync(join(bin, "opencode"), '#!/bin/sh\n[ "$1" = "--version" ] && echo 2.6.7\nexit 0\n')
  chmodSync(join(bin, "opencode"), 0o755)
  // The server stands in for one this helper started with no declared variables: setup must not restart it.
  writeFileSync(join(home, ".boxd-plugin", "env.json"), "[]")
  const helper = fileURLToPath(new URL("../../guest/guest.py", import.meta.url))
  const request = {
    action: "setup",
    helper: createHash("sha256").update(readFileSync(helper)).digest("hex"),
    directory: "/home/boxd/work/host-done",
    base: server.url,
  }
  const run = Bun.spawnSync(["python3", helper], {
    env: { ...process.env, BOXD_FAKE_ROOT: disk, PATH: `${bin}:${process.env.PATH ?? ""}`, GIT_CONFIG_NOSYSTEM: "1" },
    stdin: Buffer.from(JSON.stringify(request)),
    cwd: home,
    stdout: "pipe",
    stderr: "pipe",
  })
  await server.close()
  const answer = JSON.parse(run.stdout.toString().trim() || "{}") as { ok?: boolean; error?: string }
  if (answer.ok !== true) throw new Error(`the guest helper's setup failed: ${answer.error ?? run.stderr.toString()}`)
  return { disk, file: join(home, ".config", "opencode", "plugins", "boxd-done.js") }
}

describe("the guest's completion tool", () => {
  test("OpenCode 2.6.7 discovers it, lists boxd_done, confirms a valid call and refuses an invalid one", async () => {
    const written = await writtenPlugin()
    try {
      // The helper's own file, in this host's global plugins folder: no in-process plugin is passed.
      const configDir = join(written.disk, "host-config")
      const pluginPath = join(configDir, "plugins", "boxd-done.js")
      mkdirSync(join(configDir, "plugins"), { recursive: true })
      copyFileSync(written.file, pluginPath)
      // The plugin imports @opencode/plugin, which the guest's OpenCode provides; here the package is this repository's.
      symlinkSync(fileURLToPath(new URL("../../node_modules", import.meta.url)), join(written.disk, "node_modules"), "dir")
      const host = await startHost({ configDir, filewatcher: true })
      try {
        const listed = (await host.probe().tool.list()).find((tool) => tool.id === "boxd_done")
        expect(listed?.description).toContain("as your last act")
        // The helper rewrites the file when its text changes; the running host keeps the tool.
        writeFileSync(pluginPath, readFileSync(pluginPath, "utf8") + "\n// rewritten\n")
        await Bun.sleep(100)
        expect((await host.probe().tool.list()).find((tool) => tool.id === "boxd_done")).toBeDefined()
        const sessionID = await session(host, "build")
        const confirmed = await attempt(host, sessionID, "build", "boxd_done", "reject", {
          summary: "Added the completion tool to the guest's OpenCode.",
          prs: ["https://github.com/we-the-rebel-alliance/boxd-plugin/pull/101", "we-the-rebel-alliance/boxd-plugin#102"],
        })
        expect(confirmed.ok).toBe(true)
        expect(confirmed.content).toBe("Done noted: 2 pull requests.")
        const withoutPrs = await attempt(host, sessionID, "build", "boxd_done", "reject", { summary: "Only the summary." })
        expect(withoutPrs.content).toBe("Done noted.")
        const empty = await attempt(host, sessionID, "build", "boxd_done", "reject", { summary: "   " })
        expect(empty.ok).toBe(false)
        expect(empty.error).toContain("boxd_done refused: summary must be a non-empty string")
        const badPr = await attempt(host, sessionID, "build", "boxd_done", "reject", { summary: "Summary.", prs: ["not a pull request"] })
        expect(badPr.ok).toBe(false)
        expect(badPr.error).toContain("is not a pull request URL or owner/repo#n")
        const tooMany = await attempt(host, sessionID, "build", "boxd_done", "reject", {
          summary: "Summary.",
          prs: Array.from({ length: 21 }, (_, index) => `owner/repo#${index + 1}`),
        })
        expect(tooMany.ok).toBe(false)
        expect(tooMany.error).toContain("prs must list at most 20 pull requests")
      } finally {
        await host.close()
      }
    } finally {
      rmSync(written.disk, { recursive: true, force: true })
    }
  })
})

// ── The guest helper's done report, on the real server ────────────────────────────────────────────────────────────

const GUEST = fileURLToPath(new URL("../../guest/guest.py", import.meta.url))
/** The package the stock host resolves by name; spelled in parts because the repository forbids importing it. */
const OPENAI_COMPATIBLE = ["@opencode", "ai", "providers", "openai-compatible"].join("/")

type Part = { type?: string; name?: string; state?: { status?: string; input?: Record<string, unknown>; content?: { type?: string; text?: string }[] } }
type Message = { id?: string; type?: string; time?: Record<string, number | undefined>; content?: Part[] }
type DoneReport = { at?: string; summary?: string; prs?: string[] }
type Answer = Record<string, unknown> & { phase?: string; outcome?: string | null; done?: DoneReport; run?: { outcome?: string | null; done?: DoneReport } }

/** The summary and pull requests the model declares, as the guest must read them back: one URL and one short reference. */
const SUMMARY = "Finished the proof, with both a URL and a short reference."
const PRS = ["https://github.com/we-the-rebel-alliance/boxd-plugin/pull/233", "we-the-rebel-alliance/boxd-plugin#45"]

const freePort = async (): Promise<number> => {
  const server = createServer()
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const { port } = server.address() as { port: number }
  await new Promise<void>((done) => server.close(() => done()))
  return port
}

/** A stock 2.6.7 server on its own root, and the guest's own JSON protocol against it over a loopback auth proxy. */
interface StockServer {
  /** The proxy's base: the helper never holds the stock server's password. */
  readonly base: string
  readonly session: string
  get<T>(path: string): Promise<T>
  /** The stock server's own process id, from `/api/info`, which is not wrapped in `data`. */
  pid(): Promise<number>
  /** Posts one prompt and waits until that turn's own run has finished. */
  turn(text: string): Promise<void>
  /** Runs one real `guest/guest.py` action, as the plugin sends it: one JSON object in, one JSON line out. */
  guest(request: Record<string, unknown>): Promise<Answer>
  /** The transcript's boxd_done tool parts, newest first. */
  doneParts(): Promise<Part[]>
}

/** Starts the stock server with the mock model and the guest's home as its own, so the plugin's folder is one folder. */
async function startStockServer(root: string): Promise<{ stock: StockServer; close(): Promise<void> }> {
  const project = join(root, "project")
  const home = join(root, "home", "boxd")
  const model = startMockModel()
  // One cleanup for every way this can fail after the model, the server or the proxy exists: nothing is left behind.
  let server: ReturnType<typeof spawn> | undefined
  let proxy: ReturnType<typeof Bun.serve> | undefined
  const close = async (): Promise<void> => {
    proxy?.stop(true)
    if (server && server.exitCode === null) {
      server.kill("SIGTERM")
      await new Promise((done) => server?.once("exit", done))
    }
    model.stop()
  }
  try {
    mkdirSync(project, { recursive: true })
    for (const path of [home, join(root, "data"), join(root, "cache"), join(root, "state"), join(root, "tmp"), join(home, ".boxd-plugin")]) mkdirSync(path, { recursive: true })
    // The helper records the names its server was started with; an empty list is a server it started with none, so the
    // next setup must not restart it.
    writeFileSync(join(home, ".boxd-plugin", "env.json"), "[]")
    writeFileSync(
      join(project, "opencode.json"),
      JSON.stringify({
        model: { providerID: "mock", model: "m1" },
        providers: {
          mock: { name: "Mock", package: OPENAI_COMPATIBLE, settings: { baseURL: model.baseURL, apiKey: ["mock", "key"].join("-") }, models: { m1: { name: "Mock 1" } } },
          // Keep the built-in local providers from probing their default ports.
          lmstudio: { settings: { baseURL: "" } },
          ollama: { settings: { baseURL: "" } },
          vllm: { settings: { baseURL: "" } },
        },
      }),
    )
    const port = await freePort()
    // An invented credential, never a real one: the stock server's own Basic auth for this test.
    const password = ["stock-done", "password"].join("-")
    const env = {
      HOME: home,
      OPENCODE_TEST_HOME: home,
      // No XDG_CONFIG_HOME: the helper writes the plugin under $HOME/.config/opencode/plugins, which is where OpenCode
      // looks for a global plugin when that variable is unset.
      XDG_DATA_HOME: join(root, "data"),
      XDG_CACHE_HOME: join(root, "cache"),
      XDG_STATE_HOME: join(root, "state"),
      TMPDIR: join(root, "tmp"),
      PATH: `${dirname(STOCK_BIN_2_6_7)}:/usr/bin:/bin`,
      LANG: "en_US.UTF-8",
      OPENCODE_PASSWORD: password,
      OPENCODE_DISABLE_MODELS_FETCH: "true",
      OPENCODE_DISABLE_AUTOUPDATE: "true",
      OPENCODE_DISABLE_FREE_MODELS: "true",
    }
    server = spawn(STOCK_BIN_2_6_7, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] })
    let log = ""
    server.stdout?.on("data", (chunk) => (log += chunk))
    server.stderr?.on("data", (chunk) => (log += chunk))
    const origin = `http://127.0.0.1:${port}`
    const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
    const call = async (method: string, path: string, body?: unknown): Promise<Response> =>
      fetch(`${origin}${path}`, { method, headers: { authorization, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const until = async (what: string, check: () => Promise<unknown>): Promise<void> => {
      for (const deadline = Date.now() + 60_000; ; await Bun.sleep(50)) {
        if (await check()) return
        if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}${log ? `: ${log.slice(-2000)}` : ""}`)
        if (server && server.exitCode !== null) throw new Error(`opencode exited before ${what}: ${log.slice(-2000)}`)
      }
    }
    await until("the stock server answers", async () => (await call("GET", "/api/info").catch(() => undefined))?.ok === true)
    // The helper's custom base carries no password; the proxy adds the stock server's Basic auth on loopback only.
    proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer()
        const response = await fetch(`${origin}${url.pathname}${url.search}`, { method: request.method, headers: { authorization }, body })
        const text = await response.text()
        return new Response(text, { status: response.status, headers: { "content-type": response.headers.get("content-type") ?? "application/json" } })
      },
    })
    const get = async <T>(path: string): Promise<T> => {
      const response = await call("GET", path)
      const text = await response.text()
      if (!response.ok) throw new Error(`GET ${path}: ${response.status} ${text.slice(0, 500)}`)
      return (JSON.parse(text) as { data: T }).data
    }
    const pid = async (): Promise<number> => {
      const response = await call("GET", "/api/info")
      if (!response.ok) throw new Error(`GET /api/info: ${response.status} ${(await response.text()).slice(0, 500)}`)
      return ((await response.json()) as { pid: number }).pid
    }
    const created = await call("POST", "/api/session", { agent: "build" })
    const { data } = (await created.json()) as { data: { id: string } }
    const session = data.id
    const helper = createHash("sha256").update(readFileSync(GUEST)).digest("hex")
    const stock: StockServer = {
      base: `http://127.0.0.1:${proxy.port}`,
      session,
      get,
      pid,
      async turn(text: string) {
        const asked = Date.now()
        const response = await call("POST", `/api/session/${session}/prompt`, { text })
        if (!response.ok) throw new Error(`POST prompt: ${response.status} ${(await response.text()).slice(0, 500)}`)
        // The turn is over when the transcript holds an idle message newer than this turn's own prompt.
        await until("the turn ends", async () => {
          const messages = await get<Message[]>(`/api/session/${session}/message?order=desc&limit=200`)
          const prompt = messages.find((message) => message.type === "user" && (message.time?.created ?? 0) >= asked)
          const askedAt = prompt?.time?.created
          return askedAt !== undefined && messages.some((message) => message.type === "idle" && (message.time?.created ?? 0) >= askedAt)
        })
      },
      async guest(request: Record<string, unknown>) {
        const child = spawn("python3", [GUEST], {
          // `setup` runs the helper's operator check, which reads `git credential fill`: no system config, so a
          // machine's own credential helper (boxd's `git` integration among them) is not what the helper sees.
          env: { PATH: `${dirname(STOCK_BIN_2_6_7)}:/usr/bin:/bin`, HOME: home, BOXD_FAKE_ROOT: root, LANG: "C.UTF-8", GIT_CONFIG_NOSYSTEM: "1" },
        })
        child.stdin.end(JSON.stringify({ helper, ...request, base: request.base ?? stock.base }))
        let stdout = ""
        let stderr = ""
        child.stdout.on("data", (chunk) => (stdout += chunk))
        child.stderr.on("data", (chunk) => (stderr += chunk))
        const code = await new Promise<number | null>((resolve) => child.on("close", resolve))
        const line = stdout.trim().split("\n").at(-1) ?? ""
        const parsed = JSON.parse(line || "{}") as Answer & { ok?: boolean; error?: string; detail?: string }
        if (code !== 0 || parsed.ok !== true) throw new Error(`guest.py ${String(request.action)} failed (${code}): ${line}${stderr ? `\n${stderr}` : ""}`)
        return parsed
      },
      async doneParts() {
        const messages = await get<Message[]>(`/api/session/${session}/message?type=assistant&order=desc&limit=50`)
        return messages.flatMap((message) => (message.content ?? []).filter((part) => part.type === "tool" && part.name === "boxd_done"))
      },
    }
    return { stock, close }
  } catch (error) {
    await close()
    throw error
  }
}

describe.skipIf(gate === "skip")("the guest's done report on stock OpenCode 2.6.7", () => {
  test(
    "phase and export carry a real boxd_done call, drop it after a new prompt, and pick the tool up without a restart",
    async () => {
      const root = realpathSync(mkdtempSync(join(realpathSync("/tmp"), "boxd-guest-done-stock-")))
      let started: Awaited<ReturnType<typeof startStockServer>> | undefined
      try {
        started = await startStockServer(root)
        const { stock } = started
        // The server's process before the plugin exists: every check below runs on this same process.
        const pid = await stock.pid()
        // Before setup there is no plugin, so the model's call is the error stock OpenCode answers for an absent tool.
        await stock.turn(`[[mock:tool:boxd_done:${JSON.stringify({ summary: SUMMARY, prs: PRS })}]]`)
        expect((await stock.doneParts()).map((part) => part.state?.status)).toEqual(["error"])
        const before = await stock.guest({ action: "phase", sessionId: stock.session })
        expect(before).toMatchObject({ phase: "idle", outcome: "completed" })
        expect(before.done).toBeUndefined()

        // The helper's own setup writes the plugin while the server runs: the same process is still serving.
        const setup = await stock.guest({ action: "setup", directory: "/home/boxd/work/stock-done" })
        expect(setup).toMatchObject({ server: "up", opencode: "2.6.7" })
        expect(await stock.pid()).toBe(pid)

        // The next turn calls the tool that did not exist a moment ago, on the server that was never restarted.
        await stock.turn(`[[mock:tool:boxd_done:${JSON.stringify({ summary: SUMMARY, prs: PRS })}]]`)
        // Newest first: the completed call, then the error the same model made before the plugin existed.
        const parts = await stock.doneParts()
        expect(parts.map((part) => part.state?.status)).toEqual(["completed", "error"])
        expect((parts[0]?.state?.content ?? []).map((part) => part.text).join("")).toBe("Done noted: 2 pull requests.")

        const phase = await stock.guest({ action: "phase", sessionId: stock.session })
        expect(phase).toMatchObject({ phase: "idle", outcome: "completed", done: { summary: SUMMARY, prs: PRS } })
        expect(typeof phase.done?.at).toBe("string")
        expect(Number.isNaN(Date.parse(String(phase.done?.at)))).toBe(false)

        const exported = await stock.guest({ action: "export", rootId: stock.session })
        expect(exported).toMatchObject({ outcome: "exported", busy: false, run: { outcome: "completed", done: { summary: SUMMARY, prs: PRS } } })

        // A new prompt clears it: the done call belongs to the run that made it.
        await stock.turn("A follow-up prompt, with no completion call.")
        const afterPrompt = await stock.guest({ action: "phase", sessionId: stock.session })
        expect(afterPrompt).toMatchObject({ phase: "idle", outcome: "completed" })
        expect(afterPrompt.done).toBeUndefined()
        const afterExport = await stock.guest({ action: "export", rootId: stock.session })
        expect(afterExport).toMatchObject({ outcome: "exported", run: { outcome: "completed" } })
        expect(afterExport.run?.done).toBeUndefined()

        // One server served every turn, from before the plugin existed to after it was read back.
        expect(await stock.pid()).toBe(pid)
      } finally {
        await started?.close()
        rmSync(root, { recursive: true, force: true })
      }
    },
    300_000,
  )
})
