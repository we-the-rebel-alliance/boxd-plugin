/**
 * The sentences a preview answers (contract §8).
 *
 * Each `CHANGES` entry names the change in the words a person reads, from the input alone: the work, its machine, and
 * the effect. It never carries the guest's text, which is data. The input's own rules live in `src/handlers/checks.ts`,
 * one check shared by the preview and the commit.
 */

/** The change each action's preview describes, by its commit method. */
export const CHANGES: Readonly<Record<string, (input: Readonly<Record<string, unknown>>) => readonly string[]>> = {
  ensure: (input) => [
    `Converge ${named(input)} into a work: create or take its machine oc-<id>, set up its repository and its git identity, and wait for its guest's OpenCode unless wait says otherwise.`,
    "A new machine bills until it is dropped or hibernated, and a golden or warm image is built first when the region and size have none.",
  ],
  submit: (input) => [
    `Copy ${count(input.files, "file")} into the tree, then admit ${one(input.text)} on ${named(input)} guest OpenCode in mode ${text(input.mode) ?? "steer"}.`,
    "The guest's model runs it and reaches this machine only through the notice configured in \"notices\".",
  ],
  harvest: (input) => [
    `Export ${named(input)} sessions, copy ${count(input.files, "path")} back here, and store its git patch and untracked files.`,
    "The last good copy is replaced only once the new one is verified.",
  ],
  sleep: (input) => [`Hibernate ${named(input)} machine: it keeps its disk, memory and session, bills only for disk, and the next submit wakes it.`],
  resume: (input) => [
    `Wake ${named(input)} machine, or rebuild it from its recorded image and import its saved transcript when it is gone.`,
    "A rebuild creates a machine, which bills until it is dropped or hibernated.",
  ],
  reassign: (input) => [
    `Rename and relabel the machine of the work ${text(input.from) ?? "the input names"} to the work ${text(input.to) ?? "the input names"}.`,
    "The rename reboots the machine, and it is refused unless the work has no session, no uploaded files and a clean tree.",
  ],
  golden: (input) => [
    `Build, save, prune or list golden and warm images${input.repo === undefined ? "" : ` for ${text(input.repo)}`}${input.region === undefined ? "" : ` in ${text(input.region)}`}${input.size === undefined ? "" : ` at ${text(input.size)}`}.`,
    "A build runs on a short-lived builder machine, which bills until it is removed, and never saves a work's machine.",
  ],
  exec: (input) => [
    `Run ${command(input.command)} on ${named(input)} machine and return the exit code and its output.`,
    "It asks even at access all, and it refuses a hibernated machine unless wake is true.",
  ],
  drop: (input) => [
    `Destroy ${named(input)} machine and close the work.`,
    "Every commit, path and session mark must already be saved or pushed, or the call refuses; once dropped the machine is gone.",
  ],
}

/** The work an input names, as a person reads it: "the work review-api", "the 3 works", "every work select reads". */
function named(input: Readonly<Record<string, unknown>>): string {
  const workId = input.workId
  if (typeof workId === "string") return `the work ${workId}`
  if (Array.isArray(input.works)) {
    const count = input.works.length
    if (count === 1) {
      const only = input.works[0]
      const id =
        typeof only === "string"
          ? only
          : typeof only === "object" && only !== null && !Array.isArray(only) && typeof (only as { readonly workId?: unknown }).workId === "string"
            ? (only as { readonly workId: string }).workId
            : undefined
      return id === undefined ? "the work" : `the work ${id}`
    }
    return `the ${count} works`
  }
  if (typeof input.select === "string") return `every work select "${input.select}" matches`
  return "the work"
}

/** `the 3 files`, or `no files`, as a person reads it. */
function count(value: unknown, what: string): string {
  const length = Array.isArray(value) ? value.length : 0
  return `${length} ${what}${length === 1 ? "" : "s"}`
}

/** A prompt or a selection, cut to one line and quoted, never the guest's text. */
function one(value: unknown): string {
  if (typeof value !== "string") return "the prompt"
  const line = value.split("\n")[0]?.trim() ?? ""
  return line === "" ? "the prompt" : `the prompt "${line.length > 60 ? `${line.slice(0, 60)}...` : line}"`
}

/** An input value as one line, or undefined. */
function text(value: unknown): string | undefined {
  return typeof value === "string" ? value.split("\n")[0] : undefined
}

/** A command as a person reads it: its argv, quoted. */
function command(value: unknown): string {
  return Array.isArray(value) && value.every((part) => typeof part === "string") ? `\`${value.join(" ")}\`` : "the command"
}
