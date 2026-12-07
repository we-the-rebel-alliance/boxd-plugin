/**
 * The plugin's one setup: `Plugin.define` → `assertHost` → `contract.register`.
 *
 * Everything a caller can reach is one method in the manifest, written once in `src/handlers/` and wired through the
 * contract's doors (agent tool, Code Mode, RPC). The plugin holds no account or credential: the boxd CLI's sign-in is
 * external, and probe/status report the local machine identity. The provider client lives in `src/provider/`.
 */
import { homedir } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin"
import { rulesFor } from "@we-the-rebel-alliance/plugin-contract/access"
import { assertHost, register, type GrantWiring } from "@we-the-rebel-alliance/plugin-contract/register"
import { machineIdentity } from "./accounts.js"
import { startAutomation } from "./automation.js"
import { PLUGIN_ID } from "./constants.js"
import { createCost, internalsOf } from "./cost/index.js"
import { PUBLIC_RATES } from "./cost/rates.js"
import { fleetStatus, statusInput } from "./fleet/status.js"
import { createHandlers } from "./handlers/index.js"
import { createRuns } from "./handlers/runs.js"
import { CHANGED_CAPABILITY } from "./handlers/run.js"
import type { SourceDeps } from "./handlers/events.js"
import type { StatusDeps } from "./handlers/status.js"
import { checkHost } from "./host-version.js"
import { createLedger } from "./ledger/index.js"
import { createGrantStore, grantWiring, readActionKeys } from "./grant.js"
import { manifest, PACKAGE, VERSION } from "./manifest.js"
import { parseOptions } from "./options.js"
import { createProvider, type ProviderOptions } from "./provider/index.js"
import { reasonOf } from "./redact.js"
import { stopAll, type CoreServices, type CostServices, type Dispose, type FleetServices, type HostServices } from "./services.js"
import { readSkills, registerSkills } from "./skills.js"
import { readReport, registerStatusCommand } from "./status.js"
import { telemetryFromEnv } from "./telemetry/otlp.js"
import { createWatch } from "./watch.js"

/** Internal seam: the host tests point the plugin at a fake boxd CLI, their own ledger root and their own skills. */
export interface BoxdSeam extends ProviderOptions {
  readonly ledger?: string
  readonly skillsDir?: string
}

/** Where the ledger lives, unless the seam says otherwise. */
const ledgerRoot = () => join(homedir(), ".local", "share", "boxd-plugin")

/** How many methods are not reads, for the report's access sentence. */
const CHANGES = Object.values(manifest.methods).filter((method) => method.class !== "read").length

export function createBoxdPlugin(seam: BoxdSeam = {}) {
  return Plugin.define({
    id: PLUGIN_ID,
    async setup(ctx) {
      const options = parseOptions(ctx.options)
      assertHost(ctx, manifest)
      const host = checkHost(ctx.app.version, options.allowUntestedHost)
      let skills: ReturnType<typeof readSkills> = []
      let skillProblem: string | undefined
      try {
        skills = readSkills(seam.skillsDir)
      } catch (error) {
        skillProblem = error instanceof Error ? error.message : String(error)
      }
      // Transforms replay on every rebuild, so each one overwrites its own entry rather than appending.
      const problems = new Map<string, string>(skillProblem === undefined ? [] : [["skill", skillProblem]])
      const report = (area: string, problem: string | undefined) => { problem ? problems.set(area, problem) : problems.delete(area) }

      // The services, in order: each stage sees only what the stages before it built (src/services.ts).
      const hostServices: HostServices = {
        options,
        hostVersion: host.version,
        projectDirectory: ctx.location.directory,
        ledgerRoot: seam.ledger ?? ledgerRoot(),
        clock: { now: () => new Date() },
        sessions: ctx.session,
        report,
      }
      const provider = createProvider({ boxdBin: seam.boxdBin, opencodeBin: seam.opencodeBin, helperPath: seam.helperPath })
      // Every phase change prices its interval at the rates current then: the cost service answers once it is built.
      let currentRates = () => PUBLIC_RATES.EUR
      const core: CoreServices = { ...hostServices, ...provider, ledger: createLedger({ ...hostServices, ...provider, rates: () => currentRates() }) }
      // The collector is the environment's, in OpenTelemetry's own names; no endpoint means cost events stay local.
      let telemetry: ReturnType<typeof telemetryFromEnv>
      try {
        telemetry = telemetryFromEnv(process.env)
      } catch (error) {
        telemetry = undefined
        report("telemetry", `The OTLP cost line is off: ${reasonOf(error)}`)
      }
      // The watcher starts before the one registration exists, so its nudge is wired to the bus just after it.
      let nudge: (() => Promise<void>) | undefined
      const watcher = createWatch(core, { changed: () => nudge?.(), rates: () => currentRates(), ...(telemetry === undefined ? {} : { telemetry }) })
      const costService = createCost({ ...core, watch: watcher.watch })
      currentRates = internalsOf(costService).rates
      const fleet: FleetServices = { ...core, watch: watcher.watch, cost: costService }
      const source: SourceDeps = { ledger: core.ledger, identity: machineIdentity, now: () => hostServices.clock.now() }
      const { runs, selectors, actions } = createRuns(fleet)
      const cost: CostServices = { ...fleet, actions }

      let reads = 0
      // The plugin status and the /boxd report want a short attention list, so a call that names neither view nor limit
      // is cut to 10. A works call takes the schema's own default, which the method's answer documents, and so does a
      // machines call: its orphan list is bounded by that default unless the caller sets limit.
      const fleetRead = (input: Record<string, unknown> = {}) => {
        const works = input.view !== undefined || input.limit !== undefined
        const machines = Array.isArray(input.include) && (input.include as readonly unknown[]).includes("machines")
        return fleetStatus(fleet, statusInput({ view: "attention", ...(works || machines ? {} : { limit: 10 }), include: [], order: "activity", ...input }), {
          tag: { callId: `status-${++reads}`, source: "status-command" },
          guestReads: false,
        })
      }
      const worksRead = () =>
        fleetStatus(fleet, { view: "all", limit: 300, include: [], order: "activity" }, { tag: { callId: `list-${++reads}`, source: "status-command" }, guestReads: false })
      const status: StatusDeps = {
        hostVersion: host.version ?? ctx.app.version,
        problems: () => [...problems.values()],
        fleet: (input) => fleetRead(input),
        works: worksRead,
      }

      const stops: Dispose[] = [
        () => provider.dispose(),
        () => core.ledger.dispose(),
        await registerSkills(ctx, skills).then((registration) => registration.dispose),
        watcher.dispose,
      ]
      // An app with no agent confirms a write from its own page with a host-signed grant. The plugin trusts the host's
      // public keys the operator writes from the host's published half, and spends each grant once in durable storage.
      // With no `actionKeys` option no key is trusted, so every grant is refused with GRANT_KEY_UNKNOWN; an agent
      // session's permission ask needs none of this.
      const grantStore = createGrantStore(hostServices.ledgerRoot)
      let grant: GrantWiring | undefined
      // No `actionKeys` is a normal deployment that confirms writes only in an agent session: it is not a problem.
      if (options.actionKeys !== undefined) {
        const read = await readActionKeys(options.actionKeys)
        if (read.ok) grant = grantWiring(read.keys, grantStore, PACKAGE, () => Math.floor(Date.now() / 1000))
        else report("grant", `The action grant verifier is off: ${read.problem}. Next step: write the host's public keys to the actionKeys file.`)
      }
      const registration = await register(ctx, manifest, createHandlers({ runs, selectors, source, status, services: fleet }), grant === undefined ? {} : { grant })
      // A tick or sweep that appends or tails a work event tells every subscriber that the works source changed.
      nudge = async () => {
        await registration.bus.emit("changed", { capability: CHANGED_CAPABILITY, account: "default", reason: "phase" })
      }
      stops.push(registration.dispose)
      stops.push(
        ...(await registerStatusCommand(ctx, () =>
          readReport({
            version: VERSION,
            hostVersion: host.version,
            access: options.access,
            options,
            problems: () => [...problems.values()],
            fleet: () => fleetRead({ by: "product" }),
            rules: rulesFor(manifest, options.access),
            agents: async () => (await ctx.agent.list()).data,
            changes: CHANGES,
          }),
        ).then((value) => [value.dispose])),
      )
      stops.push(startAutomation(cost))
      return () => stopAll([...stops].reverse(), (problem) => report("dispose", problem))
    },
  })
}

export default createBoxdPlugin()
