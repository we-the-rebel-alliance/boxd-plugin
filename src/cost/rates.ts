/**
 * boxd's rates and the per-hour estimate (design §C.1, §C.4). Package E owns `src/cost/*`.
 *
 * boxd bills active vCPU time and resident memory while a machine runs, resident memory in standby, and written disk in
 * every state but deleted. An idle running work therefore costs about what its resident RAM and disk cost, and a
 * hibernated one only its disk. The estimate here is that arithmetic on the watcher's last guest reading: the 1-minute
 * load (capped at the machine's vCPUs) and the resident GiB, plus a fixed figure for the disk a work has written,
 * because boxd's listing does not report it.
 */
import { RUNNING_PHASES, type Phase } from "../ledger/types.js"
import { SIZE_VCPU, type Rates, type Reading, type Size } from "../ports.js"

/** Where a price claim came from and when it was recorded. A positive USD rate is converted to exact whole microdollars
 * only when the decimal value is exactly representable; a positive EUR rate converts to USD microdollars rounded up only
 * when the operator configures `usdPerEur`.
 */
export interface RateProvenance {
  readonly source: string
  readonly date: string
  readonly basis: string
  readonly gap?: string
}

/** Operator-supplied exchange rate metadata used to convert EUR prices up to whole USD microdollars. */
export interface EurConversion {
  readonly currency: "EUR"
  readonly usdPerEur: number
  readonly rounding: "ceil"
}

/** Provenance of the public rate table recorded in this plugin's source. */
export const PUBLIC_RATE_PROVENANCE: RateProvenance = {
  source: "https://boxd.sh/pricing",
  date: "unknown",
  basis: "published rate table recorded in this plugin's source",
  gap: "the retrieval date of the recorded public rate table is unknown and the live pricing page was not re-fetched; verify it before relying on a long-lived estimate",
}

/** boxd's published rates (boxd.sh/pricing), for a member who cannot read the organisation's own. */
export const PUBLIC_RATES: Readonly<Record<"EUR" | "USD", Rates>> = {
  EUR: { currency: "EUR", vcpuHour: 0.039, ramGiBHour: 0.012, diskGiBHour: 0.00008, source: "public" },
  USD: { currency: "USD", vcpuHour: 0.047, ramGiBHour: 0.014, diskGiBHour: 0.000096, source: "public" },
}

/** The provenance of a rate card: the provider's usage rate card with its read time, or the recorded public table. */
export function provenanceOf(rates: Pick<Rates, "source">, asOf?: string): RateProvenance {
  if (rates.source === "usage") {
    return {
      source: "boxd manage usage",
      date: asOf && /^\d{4}-\d{2}-\d{2}/.test(asOf) ? asOf.slice(0, 10) : "unknown",
      basis: "the organisation's own rate card as returned by boxd manage usage",
      ...(asOf && /^\d{4}-\d{2}-\d{2}/.test(asOf) ? {} : { gap: "the provider read did not state when its rate card was current" }),
    }
  }
  return PUBLIC_RATE_PROVENANCE
}

/** Parse a positive finite decimal number into exact `digits * 10^scale` using its shortest roundtrip string. */
function parsePositiveDecimal(value: number): { readonly digits: bigint; readonly scale: number } | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null
  const text = value.toString().toLowerCase()
  const [mantissa, exponentText] = text.split("e")
  const exponent = exponentText === undefined ? 0 : Number(exponentText)
  if (!Number.isInteger(exponent)) return null
  if (mantissa === undefined || !/^\d+(?:\.\d+)?$/.test(mantissa)) return null
  const [whole, fraction = ""] = mantissa.split(".")
  const digits = `${whole}${fraction}`.replace(/^0+/, "") || "0"
  const numerator = BigInt(digits)
  if (numerator <= 0n) return null
  return { digits: numerator, scale: exponent - fraction.length }
}

/**
 * An exact conversion of a positive decimal USD amount to whole safe integer microdollars, or null when the value is
 * not positive, finite, finite-precision representable at a whole microdollar, or exceeds the safe integer range.
 */
export function toUsdMicros(value: number): number | null {
  const parsed = parsePositiveDecimal(value)
  if (parsed === null) return null
  const power = parsed.scale + 6
  let micros: bigint
  if (power >= 0) {
    micros = parsed.digits * 10n ** BigInt(power)
  } else {
    const divisor = 10n ** BigInt(-power)
    if (parsed.digits % divisor !== 0n) return null
    micros = parsed.digits / divisor
  }
  if (micros <= 0n || micros > BigInt(Number.MAX_SAFE_INTEGER)) return null
  return Number(micros)
}

/**
 * Exact BigInt conversion of a sum of positive decimal EUR products times `usdPerEur` to whole safe integer
 * microdollars, always rounded up. Uses no floating-point arithmetic.
 */
export function sumProductsToUsdMicrosCeil(terms: ReadonlyArray<readonly number[]>, usdPerEur: number): number | null {
  const fx = parsePositiveDecimal(usdPerEur)
  if (fx === null || terms.length === 0) return null
  const scaled: Array<{ readonly digits: bigint; readonly scale: number }> = []
  for (const factors of terms) {
    if (factors.length === 0) continue
    let product = 1n
    let scale = 0
    let zero = false
    for (const factor of factors) {
      if (factor === 0) {
        zero = true
        break
      }
      const parsed = parsePositiveDecimal(factor)
      if (parsed === null) return null
      product *= parsed.digits
      scale += parsed.scale
    }
    if (!zero) scaled.push({ digits: product, scale })
  }
  if (scaled.length === 0) return null
  const minScale = Math.min(...scaled.map((entry) => entry.scale))
  let total = 0n
  for (const entry of scaled) {
    total += entry.digits * 10n ** BigInt(entry.scale - minScale)
  }
  const numerator = total * fx.digits
  const power = minScale + fx.scale + 6
  const micros =
    power >= 0
      ? numerator * 10n ** BigInt(power)
      : (numerator + 10n ** BigInt(-power) - 1n) / 10n ** BigInt(-power)
  if (micros <= 0n || micros > BigInt(Number.MAX_SAFE_INTEGER)) return null
  return Number(micros)
}

/** Exact conversion of a positive EUR amount to whole safe integer USD microdollars, always rounded up. */
export function eurToUsdMicrosCeil(eur: number, usdPerEur: number): number | null {
  return sumProductsToUsdMicrosCeil([[eur]], usdPerEur)
}

/** Format a whole microdollar integer as an exact USD decimal string with no unnecessary trailing zeros beyond cents. */
export function formatUsdMicros(micros: number): string {
  const whole = Math.floor(micros / 1_000_000)
  const frac = String(micros % 1_000_000).padStart(6, "0").replace(/0+$/, "")
  return `${whole}.${frac.length < 2 ? frac.padEnd(2, "0") : frac}`
}

/**
 * Exact whole microdollars for a USD rate card, or for a EUR rate card rounded up using the operator's `usdPerEur`.
 * Without `usdPerEur`, EUR rates carry no USD microdollar values.
 */
export function usdMicrosOf(
  rates: Rates,
  usdPerEur?: number,
): {
  readonly currency: string
  readonly value: { readonly vcpuHour: number; readonly ramGiBHour: number; readonly diskGiBHour: number } | null
  readonly conversion?: EurConversion
  readonly problem?: string
} {
  if (rates.currency === "USD") {
    const vcpuHour = toUsdMicros(rates.vcpuHour)
    const ramGiBHour = toUsdMicros(rates.ramGiBHour)
    const diskGiBHour = toUsdMicros(rates.diskGiBHour)
    if (vcpuHour === null || ramGiBHour === null || diskGiBHour === null) {
      return { currency: rates.currency, value: null, problem: "A positive USD rate did not convert exactly to whole safe integer microdollars." }
    }
    return { currency: rates.currency, value: { vcpuHour, ramGiBHour, diskGiBHour } }
  }
  if (rates.currency === "EUR" && usdPerEur !== undefined) {
    if (parsePositiveDecimal(usdPerEur) === null) {
      return { currency: rates.currency, value: null, problem: 'The option "usdPerEur" must be a positive finite number.' }
    }
    const vcpuHour = eurToUsdMicrosCeil(rates.vcpuHour, usdPerEur)
    const ramGiBHour = eurToUsdMicrosCeil(rates.ramGiBHour, usdPerEur)
    const diskGiBHour = eurToUsdMicrosCeil(rates.diskGiBHour, usdPerEur)
    if (vcpuHour === null || ramGiBHour === null || diskGiBHour === null) {
      return { currency: rates.currency, value: null, problem: "A positive EUR rate did not convert to whole safe integer microdollars." }
    }
    return {
      currency: rates.currency,
      value: { vcpuHour, ramGiBHour, diskGiBHour },
      conversion: { currency: "EUR", usdPerEur, rounding: "ceil" },
    }
  }
  return { currency: rates.currency, value: null }
}

/** The disk a work is taken to have written: a checkout, its dependencies and OpenCode's data. */
export const DISK_GIB_ESTIMATE = 20
/** A running work with no guest reading yet: OpenCode's server at rest. */
export const DEFAULT_READING: Reading = { residentGiB: 1, load1: 0 }

export const isRunning = (phase: Phase) => RUNNING_PHASES.has(phase)

/** Money rounded to 4 decimals, so the per-hour figure of a hibernated work (about 0.0016) is not lost. */
export const money = (value: number) => Math.round(value * 10_000) / 10_000

/** One work's estimated cost per hour in the rates' currency. */
export function perHour(phase: Phase, size: Size, reading: Reading | undefined, rates: Rates): number {
  const disk = DISK_GIB_ESTIMATE * rates.diskGiBHour
  if (phase === "asleep") return disk
  if (!isRunning(phase)) return 0
  const read = reading ?? DEFAULT_READING
  const load = Math.min(Math.max(read.load1, 0), SIZE_VCPU[size])
  return load * rates.vcpuHour + Math.max(read.residentGiB, 0) * rates.ramGiBHour + disk
}

/** What sleeping a running work saves per hour: everything but its disk. */
export const sleepSaving = (size: Size, reading: Reading | undefined, rates: Rates) => perHour("idle", size, reading, rates) - perHour("asleep", size, reading, rates)

const READING_BASIS =
  "the last guest reading (1-minute load, capped at the machine's vCPUs, and resident GiB; 1 GiB before the first reading) + 20 GiB of written disk; disk only for asleep works"

/** How `perHour` is made, naming whose rates: the organisation's, or boxd's public ones in their own currency. */
export const basis = (rates: Pick<Rates, "source" | "currency">) =>
  rates.source === "usage"
    ? `the organisation's rates × ${READING_BASIS}`
    : `boxd's public ${rates.currency} rates (this sign-in cannot read the organisation's rates or its billing currency) × ${READING_BASIS}`
