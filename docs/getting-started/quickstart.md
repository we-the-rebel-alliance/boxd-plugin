# Quick start

A work is one task with one id. Every write is a declared action: call the method's `plan_` form with the input, read
what it says it will change, then call the method itself with `{ planId }`, the id the plan answers. The plan writes
nothing, and the commit runs only what the plan showed.

Run these in an OpenCode session, where the plugin's `tools.boxd.<method>` calls are available:

```js
// 1. Make the work exist, set up and ready on its own machine.
const plan = await tools.boxd.plan_ensure({ workId: "docs-fix", repo: "https://github.com/<owner>/<repo>" })
await tools.boxd.ensure({ planId: plan.planId })

// 2. Give it the task. The commit returns once the prompt is admitted.
const prompt = await tools.boxd.plan_submit({ workId: "docs-fix", text: "Fix the failing test, then call boxd_done with the summary." })
await tools.boxd.submit({ planId: prompt.planId })

// 3. Follow it: phase, saved state, the newest messages and the cost. A read, so no plan.
await tools.boxd.job({ workId: "docs-fix", tail: 5, cost: true })

// 4. Bring its session tree, files and git back here.
const back = await tools.boxd.plan_harvest({ workId: "docs-fix" })
await tools.boxd.harvest({ planId: back.planId })

// 5. Hibernate it when it is idle, or drop it when it is saved and pushed.
const asleep = await tools.boxd.plan_sleep({ workId: "docs-fix" })
await tools.boxd.sleep({ planId: asleep.planId })
```

`ensure` returns when the guest's OpenCode is up. With `repo`, it starts from that repository's warm image when one
exists, and says `warm: true`. The default `size` is `2x8`, and `region` is `auto` within the allowed `regions`.

## Follow the work

A work is done only when `done` is true: the guest declares the whole task, subagents included, finished with
`boxd_done({ summary, prs })`, and `job` then carries `summary` and `prs`. `outcome: completed` without `done` means the
turn ended, not the task.

Wait for a change notice or the `rpc.boxd.changed` bus event, and read the events from the cursor in your state. Each
event names its change in one label: `change:started`, `change:waiting`, `change:finished`, `change:failed` or
`change:idle`. [Automations](../automations.md) has the recipes, and `/boxd` shows the fleet and the one next step.

## A small work on a shared machine

`ensure` with `machine: "<name>"` puts the work in a slot on `oc-shared-<name>`: the first work creates the machine and
later works join it, each with its own folder, session, notices and harvest. A docs fix, a review or another task that
ends in minutes fits a slot; a build or a long run wants its own machine. [Capabilities](../capabilities.md) has the slot
rules and how the cost is counted.

## Cost

A running machine costs money even when its session is idle, and a hibernated one costs almost nothing. Sleep what you
are not using and drop what is finished and saved. `job({ cost: true })` and `/boxd` show the figures. Every call that makes a paid create,
wake, resize, reboot, rename or golden build prompts under `ask-changes` or the person's own rule; an optional `spendCeiling` (or a `budget` with
`action: "refuse"` and `daily`/`machineHours`) refuses it once the cap is reached; previews show numeric bounds and commits show unsettled or charged usage.
Read [Configuration](../configuration.md) before you run many works at once.

## What comes back

`harvest` exports the work's session tree into this machine's OpenCode and copies its named files and its git patch and
untracked files back. A work's machine is a cache: once harvested, the transcript is here. `drop` refuses unless the work
is saved, its git tree is known and every commit is on a remote.
