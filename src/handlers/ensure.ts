/** `ensure`: make a work exist, set up and ready, and converge an existing work to the input. */
import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import { selectionOf } from "../call.js"
import type { ToolRuns } from "../services.js"
import { COMMIT_OUTPUT, committed } from "./actions.js"
import { commitHandler } from "./plan.js"
import { callOf, guarded, method, nudge, settle } from "./run.js"
import { ENSURE_INPUT } from "./schemas.js"

const SPEC = { id: "boxd_ensure", list: true, selects: ["orphans", "registry"] } as const

const DESCRIPTION =
  "Make a work exist, set up and ready, in one call, and converge an existing work to the input. Creates oc-<id> from the repository's warm image when one exists for its size in an allowed region (the answer says warm: true), and from the golden image for its region and size with a clone otherwise (warm: false), building that image first when it is missing. Sets up repo (a clone, or the checkout the warm image already carries), sets the git identity, and waits for the guest's OpenCode. labels records what the work is (product, role, feature and task) for the fleet; an ensure that passes them replaces them, and one that omits them keeps the recorded ones. A work on its own machine also carries them as work.product, work.role, work.feature and work.task; a slot on a shared machine records them here only. An item that carries only workId and labels relabels an open work: it records the labels and sets them on a machine of its own without waking it, checking the budget, resizing, setting up, minting secrets, renewing the lease or waiting, and answers the work's current phase with relabelled: true; works started or adopted without labels are labelled this way. With machine: \"<name>\" it takes a slot on the shared machine oc-shared-<name> instead, which the first work creates and later works join. A ready answer for a work this version made also carries readySeconds, the seconds from the work's first ensure to its first ready; an older record answers none. New machines go only to the regions the plugin option \"regions\" allows, and never to a region boxd says the organisation has not enabled: a create refused there is placed again among the other allowed regions in the same call; an existing work keeps its own region. Adopts an oc-<id> that carries the plugin's labels, or any with adopt: true. select: \"orphans\" adopts every actionable orphan that boxd_status lists, or only the ones workIds names or the first limit of them: it reads the guest's describe and work.* labels, writes a record and sets this ledger's labels, changing nothing on the machine's tree, OpenCode or sessions; a dryRun answers the same skips the call would make, with no next step only on an orphan it can adopt. select: \"registry\" restores an empty ledger from its registry machine: it chooses the organisation's registry (or the one named by ledger), wakes it, copies every record, export, patch and untracked set down, checks each digest, takes the copy's ledger id, and then adopts the works made after the last copy; a ledger with records is refused and dryRun lists what it would restore and adopt. Each machine bills until it is dropped."

export function ensureHandler(runs: ToolRuns): MethodHandler {
  return commitHandler(
    method(DESCRIPTION, ENSURE_INPUT, COMMIT_OUTPUT, (input, call) =>
      guarded(async () => {
        selectionOf(SPEC, input)
        const value = await settle(() => runs.boxd_ensure(input, callOf(call)))
        await nudge(call)
        return committed(value, input)
      })),
    "ensure",
  )
}
