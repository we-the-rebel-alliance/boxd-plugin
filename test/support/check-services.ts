// The services a preview's check reads, for the recordings and the unit tests: the same parser the plugin runs, over
// the defaults, and the folders a path is resolved against. A check reads only `services.options` and the laptop roots
// (`parseItem` and `parseReassign` resolve a `directory`), and touches no port, so nothing else has to be real.
import { parseOptions, type Options } from "../../src/options.js"
import type { FleetServices } from "../../src/services.js"

/** The services a check receives: the parsed options, the project folder, and the allowed roots. */
export function checkServices(input: { readonly options?: Record<string, unknown>; readonly projectDirectory?: string } = {}): Pick<FleetServices, "options" | "projectDirectory"> {
  const options: Options = parseOptions(input.options ?? {})
  return { options, projectDirectory: input.projectDirectory ?? process.cwd() }
}
