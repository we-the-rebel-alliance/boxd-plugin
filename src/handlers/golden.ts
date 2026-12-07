/** `golden`: build, list or prune golden images. */
import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { ToolRuns } from "../services.js"
import { COMMIT_OUTPUT, committed } from "./actions.js"
import { commitHandler } from "./plan.js"
import { callOf, guarded, method, nudge, settle } from "./run.js"
import { GOLDEN_INPUT } from "./schemas.js"

const DESCRIPTION =
  "Build, list or prune golden images, named <prefix>-<opencode version>-<size>. With repo, build that repository's warm image, named <prefix>-<repository>-<hash>-<opencode version>-<size>, from its version's image, with the repository's checkout and setup script. With warm: \"all\", rebuild every listed repository's warm image in every region the option \"regions\" allows, at the option \"size\", and answer one image or failure for each repository and region; one failed build does not stop the others. A region boxd says the organisation has not enabled is never built in: a warm rebuild, one repository's warm image and a version image leave it out, and answer it once in skipped with REGION_DISABLED, while a region named in region still answers REGION_DISABLED. At most a few warm builders run in each region at once; a build still running at the call's bound, or one that has not started because its region is at that cap, answers in building, not failures, and the next call joins or starts it. A build runs a fixed recipe on a short-lived builder machine (stock or a base snapshot, the OpenCode upgrade and the goldenSetup script, or a warm checkout and the repository's setup, then a scrub) and never saves a work's machine. With no input, it builds the default size in every region the plugin option \"regions\" allows that lacks one, and never builds in a region outside it; a prune removes images in every region, because deleting is not placement, including a warm image whose repository is no longer in \"warm\" or whose version is not current, unless an open work records it. An existing image answers present unless rebuild is true. A base that holds model credentials is refused."

export function goldenHandler(runs: ToolRuns): MethodHandler {
  return commitHandler(
    method(DESCRIPTION, GOLDEN_INPUT, COMMIT_OUTPUT, (input, call) =>
      guarded(async () => {
        const value = await settle(() => runs.boxd_golden(input, callOf(call)))
        await nudge(call)
        return committed(value, input)
      })),
    "golden",
  )
}
