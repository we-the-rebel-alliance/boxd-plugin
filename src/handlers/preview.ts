/**
 * The sentences a preview answers (contract §8).
 *
 * Each `CHANGES` entry puts the most important facts first and short, in the words a person reads: what happens, to
 * which machine, the price, any allowlist change, secret and variable names (never values), and every copied file name
 * (with `.env` and secret-like files first). It never carries the guest's text, which is data.
 */
import { basename } from "node:path"
import type { SpendCostPreview } from "../cost/spend.js"
import { formatUsdMicros } from "../cost/rates.js"
import type { WorkRecord } from "../ledger/types.js"
import type { Options } from "../options.js"
import type { Region } from "../ports.js"

/** Extra context a preview handler may pass from the ledger, options and resolved selectors. */
export interface PreviewContext {
  readonly resolvedWorks?: readonly { readonly workId: string; readonly machine: string }[]
  readonly records?: ReadonlyMap<string, WorkRecord>
  readonly cost?: SpendCostPreview
  readonly options?: Options
  readonly registryPlan?: { readonly machine: string; readonly region?: Region }
}

const SENSITIVE_NAME =
  /(?:^\.env(?:\.|$)|secret|token|credential|cred(?:s)?|passwd|password|private|auth\.json$|\.netrc$|^id_(?:rsa|ed25519|ecdsa|dsa)|\.(?:pem|key|p12|pfx|jks|keystore|kdbx)$)/i

/** True when a file path's basename looks like `.env` or a credential/secret file. */
export function isSensitiveFile(path: string): boolean {
  const name = basename(path.replace(/\\/g, "/"))
  return SENSITIVE_NAME.test(name)
}

/** Single-line, bounded command text: short commands verbatim; long commands show beginning, length and end. */
export function formatCommand(value: unknown): string {
  if (!Array.isArray(value) || !value.every((part) => typeof part === "string")) return "the command"
  const full = value.join(" ").replace(/\r/g, "\\r").replace(/\n/g, "\\n").replace(/\t/g, "\\t")
  if (full.length <= 90) return `\`${full}\``
  return `\`${full.slice(0, 36)}… [${full.length} chars] …${full.slice(-36)}\``
}

/** The kit shows at most 10 lines and 2,400 characters of a question's changes; a line may hold 500 characters. */
const LINE_MAX = 480
const LINES_MAX = 10
const QUESTION_MAX = 2_300

/** The lines as they are when the whole question shows them; otherwise the short form, whose lists count what they omit. */
function fit(lines: readonly string[], short: () => readonly string[]): readonly string[] {
  const whole = lines.length <= LINES_MAX && lines.every((line) => line.length <= LINE_MAX) && JSON.stringify(lines).length <= QUESTION_MAX
  return whole ? lines : short()
}

/** `items` in lines of at most LINE_MAX, within `room` characters; what does not fit is counted in the last line. */
function listed(lead: string, items: readonly string[], what: string, room: number): string[] {
  if (items.length === 0) return []
  const shown: string[] = []
  let used = lead.length
  for (const item of items) {
    const piece = item.length > 280 ? `${item.slice(0, 260)}… [${item.length} chars]` : item
    if (used + piece.length + 2 > room - 60) break
    shown.push(piece)
    used += piece.length + 2
  }
  const omitted = items.length - shown.length
  if (omitted > 0) shown.push(`and ${omitted} more ${what}, all named in the plan's output`)
  return splitNames(lead, shown, LINE_MAX)
}

/** The change each action's preview describes, by its commit method. */
export const CHANGES: Readonly<Record<string, (input: Readonly<Record<string, unknown>>, context?: PreviewContext) => readonly string[]>> = {
  ensure: (input, context) => describeEnsure(input, context),
  submit: (input, context) => describeSubmit(input, context),
  harvest: (input, context) => [
    `HARVEST ${named(input, context)} (${count(input.files, "path")})${priceSuffix(context?.cost)}.`,
    "Exports sessions, git patch and untracked files back here; replaces the last good copy only once verified.",
  ],
  sleep: (input, context) => [
    `HIBERNATE ${named(input, context)} (keeps disk, memory and session).`,
    "Bills only for disk; the next submit wakes it.",
  ],
  resume: (input, context) => {
    const label = named(input, context)
    const opKinds = new Set(context?.cost?.operations.map((op) => op.kind) ?? [])
    const verb = opKinds.has("machine.create") ? "REBUILD/RESUME" : opKinds.has("machine.wake") ? "WAKE/RESUME" : "RESUME"
    return [
      `${verb} ${label}${priceSuffix(context?.cost)}.`,
      "Wakes a hibernated machine, or rebuilds a gone one from its recorded image and saved transcript.",
    ]
  },
  reassign: (input) => [
    `RENAME oc-${text(input.from) ?? "?"} -> oc-${text(input.to) ?? "?"}.`,
    "Wakes or reboots the machine and bills hourly; refused unless no session, no uploaded files and a clean tree.",
  ],
  golden: (input, context) => describeGolden(input, context),
  exec: (input, context) => {
    const wake = input.wake === true ? " (wake if asleep)" : ""
    return [
      `EXEC ${named(input, context)}${wake}: ${formatCommand(input.command)}`,
      `Refuses a hibernated machine unless wake is true; ask-changes confirms every change${priceSuffix(context?.cost)}.`,
    ]
  },
  drop: (input, context) => describeDrop(input, context),
}

/** A drop of more machines than a question can name: how many, that it is final, then as many names as fit. */
function shortDrop(dryRun: boolean, names: readonly string[]): readonly string[] {
  const head = dryRun ? `DRY RUN (nothing destroyed): ${names.length} machines.` : `DESTROY ${names.length} machines. Irreversible once drop's harvest and git guard pass.`
  return [head, ...listed("", names, "machines", 2_000)]
}

function describeDrop(input: Readonly<Record<string, unknown>>, context?: PreviewContext): readonly string[] {
  const dryRun = input.dryRun === true
  if (context?.resolvedWorks !== undefined) {
    const names = context.resolvedWorks.map((entry) => entry.machine)
    if (names.length === 0) {
      const sel = typeof input.select === "string" ? `select "${input.select}"` : "the selector"
      return [`${dryRun ? "DRY RUN" : "DESTROY"} nothing: ${sel} matched 0 works.`, "No machine will be destroyed."]
    }
    const prefix = dryRun ? "DRY RUN (nothing destroyed): " : "DESTROY "
    const lines = splitNames(prefix, names, 140)
    if (!dryRun) lines.push("Irreversible once drop's harvest and git guard pass.")
    return fit(lines, () => shortDrop(dryRun, names))
  }
  if (typeof input.select === "string") {
    return [
      `${dryRun ? "DRY RUN" : "DESTROY"} every work select "${input.select}" matches.`,
      "Irreversible: every matched machine is removed once its safety guard passes.",
    ]
  }
  const names = machineNames(input, context)
  if (names.length > 0) {
    const lines = splitNames(dryRun ? "DRY RUN (nothing destroyed): " : "DESTROY ", names, 140)
    if (!dryRun) lines.push("Irreversible: removes the machine and closes the work after drop's safety guard passes.")
    return fit(lines, () => shortDrop(dryRun, names))
  }
  return ["DESTROY the work machine and close the work.", "Irreversible once drop's harvest and git guard pass."]
}

function describeGolden(input: Readonly<Record<string, unknown>>, context?: PreviewContext): readonly string[] {
  if (input.prune === true) {
    const where = input.region === undefined ? "in all regions" : `in ${text(input.region)}`
    return [
      `DELETE unused golden images for good ${where}.`,
      "Permanent: removed snapshots cannot be restored. No builder machine is created.",
    ]
  }
  const parts = [
    input.repo === undefined ? "" : `for ${text(input.repo)}`,
    input.region === undefined ? "" : `in ${text(input.region)}`,
    input.size === undefined ? "" : `at ${text(input.size)}`,
  ].filter(Boolean)
  return [
    `BUILD golden image${parts.length > 0 ? ` ${parts.join(" ")}` : ""}${priceSuffix(context?.cost)}.`,
    "Runs on a short-lived builder machine (2 h delete timer); removes it after saving.",
  ]
}

function describeSubmit(input: Readonly<Record<string, unknown>>, context?: PreviewContext): readonly string[] {
  const target = named(input, context)
  const mode = text(input.mode) ?? "steer"
  const files = collectFiles(input)
  const prompt = one(input.text)
  const wake = context?.cost?.operations.some((op) => op.kind === "machine.wake" && !op.optional) === true ? " (WAKE)" : ""
  if (files.length === 0) {
    return [
      `PROMPT ${target}${wake} (${mode}${priceInline(context?.cost)}): ${prompt}`,
      "The guest's model runs it and reaches this machine only through configured notices.",
    ]
  }
  const sensitive = files.filter((file) => file.sensitive)
  const regular = files.filter((file) => !file.sensitive)
  const ordered = [...sensitive, ...regular].map((file) => file.label)
  const prefix = sensitive.length > 0 ? "COPY SENSITIVE: " : "COPY "
  const firstParts = splitNames(prefix, ordered, 110)
  const head = `${firstParts[0]} -> ${target}${wake}; ${prompt}`
  const lines = [head, ...firstParts.slice(1)]
  const last = `Mode ${mode}${priceSuffix(context?.cost)}; guest model runs it.`
  lines.push(last)
  return fit(lines, () => [
    `COPY ${files.length} files${sensitive.length > 0 ? `, ${sensitive.length} SENSITIVE,` : ""} -> ${target}${wake}; ${prompt}`,
    last,
    ...listed("SENSITIVE: ", sensitive.map((file) => file.label), "sensitive files", 1_000),
    ...listed("", regular.map((file) => file.label), "files", 700),
  ])
}

function describeEnsure(input: Readonly<Record<string, unknown>>, context?: PreviewContext): readonly string[] {
  if (input.select === "registry") {
    const ledger = typeof input.ledger === "string" ? ` ${input.ledger}` : ""
    return [
      `RESTORE ledger from registry${ledger}${priceSuffix(context?.cost)}.`,
      "Wakes the registry if asleep (bills hourly) and adopts works made after the last copy.",
    ]
  }
  if (input.select === "orphans") {
    return [
      `ADOPT orphan machines (no setup/clone)${priceSuffix(context?.cost)}.`,
      "Wakes hibernated orphans (bills hourly).",
    ]
  }
  const items = Array.isArray(input.works)
    ? input.works.filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null && !Array.isArray(entry))
    : [input]
  const details: string[] = []
  const summaries: string[] = []
  const added: string[] = []
  for (const item of items) {
    const workId = typeof item.workId === "string" ? item.workId : undefined
    const record = workId !== undefined ? context?.records?.get(workId) : undefined
    const machine = record?.machine ?? (typeof item.machine === "string" ? `oc-shared-${item.machine}` : workId ? `oc-${workId}` : "oc-<id>")
    const relabelOnly = record?.state === "open" && item.labels !== undefined && Object.keys(item).every((key) => key === "workId" || key === "labels")
    if (relabelOnly) {
      const pairs = Object.entries((item.labels ?? {}) as Record<string, unknown>).map(([k, v]) => `${k}=${String(v)}`).join(", ")
      summaries.push(`RELABEL ${machine} (no charge): ${pairs || "clear"}`)
      continue
    }
    const isNew = record?.state !== "open" || record.machineId === null
    const size = (typeof item.size === "string" ? item.size : undefined) ?? record?.size ?? context?.options?.size ?? "default"
    const region = (typeof item.region === "string" && item.region !== "auto" ? item.region : undefined) ?? record?.region ?? context?.options?.region ?? "auto"
    const wake = !isNew && context?.cost?.operations.some((op) => op.workId === workId && op.kind === "machine.wake" && !op.optional)
    const verb = isNew ? "NEW" : wake ? "WAKE" : "UPDATE"
    summaries.push(`${verb} ${machine} (${isNew ? "" : "existing, "}${size}, ${region}${priceInline(context?.cost, workId)})`)

    const egressNote = formatEgress(item, record)
    if (egressNote !== undefined) details.push(egressNote)
    if (egressNote?.startsWith("egress WIDENED") === true) added.push(...addedHosts(item, record).map((host) => `${host} (${machine})`))
    const secretNames = secretNamesFor(context?.options, record)
    if (secretNames.length > 0) details.push(`secrets: ${secretNames.join(", ")}`)
    const varNames = varNamesFor(item)
    if (varNames.length > 0) details.push(`env: ${varNames.join(", ")}`)
  }
  const lines: string[] = []
  const head = summaries.join(", ") || "ENSURE work"
  const inline = details.length > 0 ? `${head}; ${details.join("; ")}` : head
  if (inline.length <= 155) {
    lines.push(inline)
  } else {
    lines.push(head)
    if (details.length > 0) lines.push(details.join("; "))
  }
  if (context?.registryPlan !== undefined) {
    const where = context.registryPlan.region ? ` (${context.registryPlan.region})` : ""
    lines.push(`Also creates registry machine ${context.registryPlan.machine}${where}; bills hourly and copies transcripts and patches.`)
  } else if (lines.length === 1) {
    lines.push(
      context?.cost?.billable === true
        ? "Bills by the hour until hibernated or dropped."
        : "No new machine charge expected.",
    )
  }
  const registryLine = context?.registryPlan === undefined ? [] : [lines.at(-1)!]
  // The names of copied secrets are not in the plan's input, so they come before the other details.
  const unique = [...new Set(details)]
  const ordered = [...unique.filter((detail) => detail.startsWith("secrets: ")), ...unique.filter((detail) => !detail.startsWith("secrets: "))]
  return fit(lines, () => [
    summaries.length === 1 ? head : `ENSURE ${summaries.length} works${priceSuffix(context?.cost)}.`,
    ...registryLine,
    ...listed("egress WIDENED by: ", added, "added hosts", 700),
    ...(summaries.length === 1 ? [] : listed("", summaries, "works", 850)),
    ...listed("", ordered, "details", 450),
  ])
}

function effectiveEgress(egress: readonly string[] | undefined, memory: unknown): readonly string[] | undefined {
  const origin =
    typeof memory === "object" && memory !== null && typeof (memory as { readonly origin?: unknown }).origin === "string"
      ? (memory as { readonly origin: string }).origin
      : undefined
  if (egress === undefined && origin === undefined) return undefined
  const hosts = new Set(egress ?? [])
  if (origin !== undefined) {
    try {
      hosts.add(new URL(origin).hostname)
    } catch {
      hosts.add(origin)
    }
  }
  return [...hosts].sort()
}

/** The hosts an ensure would add to the allowlist its work has on record. */
function addedHosts(item: Readonly<Record<string, unknown>>, record: WorkRecord | undefined): readonly string[] {
  const raw = Array.isArray(item.egress) ? item.egress.filter((host): host is string => typeof host === "string") : record?.egress
  const before = effectiveEgress(record?.egress, record?.memory) ?? []
  return (effectiveEgress(raw, item.memory ?? record?.memory) ?? []).filter((host) => !before.includes(host))
}

function formatEgress(item: Readonly<Record<string, unknown>>, record: WorkRecord | undefined): string | undefined {
  const hasEgress = item.egress !== undefined
  const hasMemory = item.memory !== undefined
  if (!hasEgress && !hasMemory) return undefined
  const nextRaw = Array.isArray(item.egress) ? item.egress.filter((h): h is string => typeof h === "string") : record?.egress
  const next = effectiveEgress(nextRaw, hasMemory ? item.memory : record?.memory) ?? []
  const prev = record ? effectiveEgress(record.egress, record.memory) : undefined
  const shown = next.length === 0 ? "none" : next.join(",")
  if (prev === undefined) return `egress: ${shown}`
  const prevShown = prev.length === 0 ? "none" : prev.join(",")
  const widened = next.some((host) => !prev.includes(host))
  if (widened) return `egress WIDENED: ${shown} (was ${prevShown})`
  if (next.length === prev.length) return `egress unchanged: ${shown}`
  return `egress narrowed: ${shown} (was ${prevShown})`
}

function secretNamesFor(options: Options | undefined, record: WorkRecord | undefined): string[] {
  if (!options || options.workSecrets.length === 0) return []
  if (record?.session?.rootId !== undefined) return []
  const recorded = new Set(record?.secrets ?? [])
  return options.workSecrets.map((entry) => entry.name).filter((name) => !recorded.has(name))
}

function varNamesFor(item: Readonly<Record<string, unknown>>): string[] {
  const names = new Set<string>()
  if (Array.isArray(item.env)) {
    for (const name of item.env) if (typeof name === "string") names.add(name)
  }
  const memory = item.memory
  if (typeof memory === "object" && memory !== null && typeof (memory as { readonly tokenVar?: unknown }).tokenVar === "string") {
    names.add((memory as { readonly tokenVar: string }).tokenVar)
  }
  return [...names].sort()
}

function collectFiles(input: Readonly<Record<string, unknown>>): Array<{ readonly label: string; readonly sensitive: boolean }> {
  const entries: Array<{ readonly from: string; readonly to: string }> = []
  const push = (list: unknown) => {
    if (!Array.isArray(list)) return
    for (const item of list) {
      if (typeof item === "object" && item !== null && typeof (item as { readonly from?: unknown }).from === "string" && typeof (item as { readonly to?: unknown }).to === "string") {
        entries.push({ from: (item as { from: string }).from, to: (item as { to: string }).to })
      }
    }
  }
  if (Array.isArray(input.works)) {
    for (const work of input.works) {
      if (typeof work === "object" && work !== null) push((work as { readonly files?: unknown }).files)
    }
  } else {
    push(input.files)
  }
  return entries.map(({ from, to }) => {
    const fromBase = basename(from.replace(/\\/g, "/"))
    const toBase = basename(to.replace(/\\/g, "/"))
    const label = fromBase === toBase ? to : `${fromBase}->${to}`
    return { label, sensitive: isSensitiveFile(from) || isSensitiveFile(to) }
  })
}

function splitNames(prefix: string, names: readonly string[], maxLen: number): string[] {
  const lines: string[] = []
  let current = prefix
  let first = true
  for (const name of names) {
    const piece = first ? name : `, ${name}`
    if (!first && current.length + piece.length > maxLen) {
      lines.push(current)
      current = name
    } else {
      current += piece
    }
    first = false
  }
  if (current !== "") lines.push(current)
  return lines
}

function priceText(cost: SpendCostPreview | undefined, workId?: string): string | undefined {
  if (!cost) return undefined
  if (!cost.billable) return "no charge"
  const currency = cost.currency ?? undefined
  const ops = workId === undefined ? cost.operations : cost.operations.filter((op) => op.workId === workId)
  const targetOps = ops.length > 0 ? ops : cost.operations
  const sized = targetOps.filter((op) => op.hourlyMaximum !== null)
  const fx = cost.conversion
  const fxText = (microsList: readonly (number | null | undefined)[]) => {
    if (fx === undefined) return ""
    const valid = microsList.filter((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
    if (valid.length === 0) return ""
    const usdPerHour = valid.reduce((sum, value) => sum + value, 0)
    return ` at ${fx.usdPerEur} USD/EUR = USD ${formatUsdMicros(usdPerHour)}/h`
  }
  if (sized.length > 0 && currency) {
    const maxPerHour = Math.round(sized.reduce((sum, op) => sum + (op.hourlyMaximum ?? 0), 0) * 100) / 100
    const usdSuffix =
      fx !== undefined && targetOps.length === cost.operations.length && typeof cost.maximum?.usdMicros?.perHour === "number"
        ? ` at ${fx.usdPerEur} USD/EUR = USD ${formatUsdMicros(cost.maximum.usdMicros.perHour)}/h`
        : fxText(sized.map((op) => op.usdMicros?.hourlyMaximum))
    return `max ${currency} ${maxPerHour.toFixed(2)}/h${usdSuffix}`
  }
  if (cost.maximum?.perHour !== null && cost.maximum?.perHour !== undefined && currency) {
    const usdSuffix =
      fx !== undefined && typeof cost.maximum?.usdMicros?.perHour === "number"
        ? ` at ${fx.usdPerEur} USD/EUR = USD ${formatUsdMicros(cost.maximum.usdMicros.perHour)}/h`
        : ""
    return `max ${currency} ${cost.maximum.perHour.toFixed(2)}/h${usdSuffix}`
  }
  return "price unknown"
}

const priceInline = (cost: SpendCostPreview | undefined, workId?: string): string => {
  const value = priceText(cost, workId)
  return value === undefined ? "" : `, ${value}`
}

const priceSuffix = (cost: SpendCostPreview | undefined, workId?: string): string => {
  const value = priceText(cost, workId)
  return value === undefined ? "" : ` (${value})`
}

function machineNames(input: Readonly<Record<string, unknown>>, context?: PreviewContext): string[] {
  const byId = (id: string) => context?.records?.get(id)?.machine ?? `oc-${id}`
  if (typeof input.workId === "string") return [byId(input.workId)]
  if (Array.isArray(input.works)) {
    return input.works.flatMap((entry) => {
      if (typeof entry === "string") return [byId(entry)]
      if (typeof entry === "object" && entry !== null && !Array.isArray(entry) && typeof (entry as { readonly workId?: unknown }).workId === "string") {
        return [byId((entry as { workId: string }).workId)]
      }
      return []
    })
  }
  return []
}

/** The work an input names, as a person reads it: "oc-review-api", "the 3 works", "every work select reads". */
function named(input: Readonly<Record<string, unknown>>, context?: PreviewContext): string {
  const names = machineNames(input, context)
  if (names.length === 1) return names[0]!
  if (names.length > 1) return `${names.length} works (${names.slice(0, 3).join(", ")}${names.length > 3 ? ", …" : ""})`
  if (typeof input.select === "string") return `every work select "${input.select}" matches`
  return "the work"
}

/** `the 3 files`, or `0 files`, as a person reads it. */
function count(value: unknown, what: string): string {
  const length = Array.isArray(value) ? value.length : 0
  return `${length} ${what}${length === 1 ? "" : "s"}`
}

/** A prompt or a selection, cut to one line and quoted, never the guest's text. */
function one(value: unknown): string {
  if (typeof value !== "string") return "the prompt"
  const line = value.split("\n")[0]?.trim() ?? ""
  return line === "" ? "the prompt" : `"${line.length > 60 ? `${line.slice(0, 60)}...` : line}"`
}

/** An input value as one line, or undefined. */
function text(value: unknown): string | undefined {
  return typeof value === "string" ? value.split("\n")[0] : undefined
}
