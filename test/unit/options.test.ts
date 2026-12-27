import { describe, expect, test } from "bun:test"
import { DEFAULT_OPTIONS, parseOptions, type Options } from "../../src/options.js"
import { isSupportedHost, isTestedHost, checkHost, parseVersion } from "../../src/host-version.js"
import { SUPPORTED_HOST, TESTED_HOSTS } from "../../src/constants.js"

const DEFAULTS: Options = {
  access: "all",
  allowedRoots: [],
  allowUntestedHost: false,
  regions: ["fra", "nyc"],
  region: "auto",
  keepFree: { fra: 0, nyc: 0 },
  keep: [],
  size: "2x8",
  slotsPerMachine: 4,
  workSecrets: [],
  goldenPrefix: "oc-golden",
  goldenBase: "stock",
  warm: [],
  buildGolden: "auto",
  notices: "wake",
  autoHibernateMinutes: 120,
  automation: "auto",
  autoSleepMinutes: 10,
  orphanHours: 12,
  leaseDays: 0,
}

describe("plugin options", () => {
  test("every option is optional, with the design's defaults", () => {
    expect(parseOptions(undefined)).toEqual(DEFAULTS)
    expect(parseOptions({})).toEqual(DEFAULTS)
    expect(DEFAULT_OPTIONS).toEqual(DEFAULTS)
  })

  test("takes every documented value", () => {
    for (const access of ["all", "ask-changes", "read-only"]) expect(parseOptions({ access })).toMatchObject({ access })
    for (const regions of [["fra"], ["nyc"], ["nyc", "fra"]]) expect(parseOptions({ regions })).toMatchObject({ regions: ["fra", "nyc"].filter((region) => regions.includes(region)) })
    for (const region of ["auto", "fra", "nyc"]) expect(parseOptions({ region })).toMatchObject({ region })
    expect(parseOptions({ regions: ["fra"], region: "fra" })).toMatchObject({ regions: ["fra"], region: "fra" })
    expect(parseOptions({ regions: ["nyc"], region: "auto" })).toMatchObject({ regions: ["nyc"], region: "auto" })
    for (const size of ["1x4", "2x8", "4x16", "8x32"]) expect(parseOptions({ size })).toMatchObject({ size })
    for (const slotsPerMachine of [1, 2, 12]) expect(parseOptions({ slotsPerMachine })).toMatchObject({ slotsPerMachine })
    for (const notices of ["wake", "queue", "off"]) expect(parseOptions({ notices })).toMatchObject({ notices })
    for (const buildGolden of ["auto", "never"]) expect(parseOptions({ buildGolden })).toMatchObject({ buildGolden })
    expect(parseOptions({ keepFree: { fra: 4 } })).toMatchObject({ keepFree: { fra: 4, nyc: 0 } })
    expect(parseOptions({ keep: ["role=lead", "runner", "owner=boxd", "role=lead"] })).toMatchObject({ keep: ["role=lead", "runner", "owner=boxd"] })
    expect(parseOptions({ keep: [] })).toMatchObject({ keep: [] })
    expect(parseOptions({ keep: ["team=lead", "runner", "team=lead"] })).toMatchObject({ keep: ["team=lead", "runner"] })
    expect(parseOptions({ git: { name: "Review Bot", email: "bot@example.invalid" } })).toMatchObject({ git: { name: "Review Bot", email: "bot@example.invalid" } })
    expect(
      parseOptions({
        workSecrets: [
          { name: "MODELS_API_KEY", mint: ["bun", "/srv/lane-key.ts", "mint"], revoke: ["bun", "/srv/lane-key.ts", "revoke"] },
          { name: "OTHER_KEY", mint: ["/srv/other.sh"] },
        ],
      }),
    ).toMatchObject({
      workSecrets: [
        { name: "MODELS_API_KEY", mint: ["bun", "/srv/lane-key.ts", "mint"], revoke: ["bun", "/srv/lane-key.ts", "revoke"] },
        { name: "OTHER_KEY", mint: ["/srv/other.sh"] },
      ],
    })
    expect(parseOptions({ actionKeys: "/srv/action-keys.json" })).toMatchObject({ actionKeys: "/srv/action-keys.json" })
    expect(parseOptions({ goldenPrefix: "team-golden", goldenBase: "opencode-golden", goldenSetup: "/srv/setup.sh" })).toMatchObject({
      goldenPrefix: "team-golden",
      goldenBase: "opencode-golden",
      goldenSetup: "/srv/setup.sh",
    })
    expect(
      parseOptions({
        warm: [
          { repo: "https://github.com/we-the-rebel-alliance/boxd-plugin.git", ref: "main", setup: "/srv/warm.sh" },
          { repo: "https://github.com/we-the-rebel-alliance/engineering-plugin" },
        ],
      }),
    ).toMatchObject({
      warm: [
        { repo: "https://github.com/we-the-rebel-alliance/boxd-plugin", ref: "main", setup: "/srv/warm.sh" },
        { repo: "https://github.com/we-the-rebel-alliance/engineering-plugin" },
      ],
    })
    expect(parseOptions({ allowedRoots: ["/srv/work"], allowUntestedHost: true })).toMatchObject({ allowedRoots: ["/srv/work"], allowUntestedHost: true })
    for (const automation of ["auto", "on", "off"]) expect(parseOptions({ automation })).toMatchObject({ automation })
    expect(parseOptions({ autoHibernateMinutes: 30, autoSleepMinutes: 0, orphanHours: 1, leaseDays: 3 })).toMatchObject({ autoHibernateMinutes: 30, autoSleepMinutes: 0, orphanHours: 1, leaseDays: 3 })
    for (const budget of [
      { daily: 50, action: "refuse" },
      { machineHours: 12, action: "warn" },
      { daily: 50, machineHours: 12, action: "refuse" },
      { machines: 0, action: "warn" },
      { orgMachines: 2, action: "refuse" },
      { daily: 1, machineHours: 2, machines: 2, orgMachines: 3, action: "warn" },
    ]) expect(parseOptions({ budget })).toMatchObject({ budget })
    for (const spendCeiling of [{ daily: 5 }, { machineHours: 2 }, { daily: 5, machineHours: 2 }]) {
      expect(parseOptions({ spendCeiling })).toMatchObject({ spendCeiling })
    }
    for (const usdPerEur of [0.1, 1.08, 10]) {
      expect(parseOptions({ usdPerEur })).toMatchObject({ usdPerEur })
    }
    expect(parseOptions({  })).toMatchObject({  })
  })

  test("refuses every value outside its rule, each as OPTIONS_INVALID with a next step", () => {
    const bad = [
      { regionn: "fra" },
      { region: "ams" },
      { regions: [] },
      { regions: ["ams"] },
      { regions: ["fra", "fra"] },
      { regions: "fra" },
      { regions: ["fra", 2] },
      { regions: ["fra"], region: "nyc" },
      { size: "16x64" },
      { size: 4 },
      { slotsPerMachine: 0 },
      { slotsPerMachine: 1.5 },
      { slotsPerMachine: "2" },
      { keepFree: { ams: 1 } },
      { keepFree: { fra: -1 } },
      { keepFree: { fra: 1.5 } },
      { keepFree: 3 },
      { keep: "role=lead" },
      { keep: ["Role=Lead"] },
      { keep: [""] },
      { keep: ["role lead"] },
      { keep: ["role=lead=extra"] },
      { keep: [1] },
      { keep: "team=lead" },
      { keep: ["team=lead", 2] },
      { keep: ["team=lead,bad"] },
      { git: { name: "x" } },
      { git: { name: "", email: "a@b.c" } },
      { git: { name: "x", email: "not an email" } },
      { workSecrets: "MODELS_API_KEY" },
      { workSecrets: [{ name: "lower_key", mint: ["/srv/mint"] }] },
      { workSecrets: [{ name: "OPENCODE_PASSWORD", mint: ["/srv/mint"] }] },
      { workSecrets: [{ name: "MODELS_API_KEY", mint: [] }] },
      { workSecrets: [{ name: "MODELS_API_KEY", mint: ["/srv/mint", 2] }] },
      { workSecrets: [{ name: "MODELS_API_KEY", mint: ["/srv/mint"], revoke: [] }] },
      { workSecrets: [{ name: "MODELS_API_KEY" }] },
      { workSecrets: [{ name: "MODELS_API_KEY", mint: ["/srv/mint"], extra: true }] },
      { workSecrets: [{ name: "MODELS_API_KEY", mint: ["/srv/mint"] }, { name: "MODELS_API_KEY", mint: ["/srv/other"] }] },
      { goldenPrefix: "Not A Prefix" },
      { goldenPrefix: "x".repeat(40) },
      { goldenBase: "Not A Snapshot" },
      { goldenSetup: "relative/setup.sh" },
      { actionKeys: "relative/action-keys.json" },
      { warm: "https://github.com/o/r" },
      { warm: [{ repo: "not a url" }] },
      { warm: [{ repo: "https://github.com/o/r", setup: "relative/setup.sh" }] },
      { warm: [{ repo: "https://github.com/o/r", ref: "bad ref" }] },
      { warm: [{ repo: "https://github.com/o/r", extra: true }] },
      { warm: [{ repo: "https://github.com/o/r" }, { repo: "https://github.com/o/r.git" }] },
      { buildGolden: "always" },
      { notices: "loud" },
      { autoHibernateMinutes: 29 },
      { autoHibernateMinutes: 1441 },
      { automation: "yes" },
      { autoSleepMinutes: -1 },
      { orphanHours: 0 },
      { leaseDays: 1.5 },
      { budget: { action: "warn" } },
      { budget: { daily: 50 } },
      { budget: { action: "warn" } },
      { budget: { machines: 2 } },
      { budget: { daily: 0, action: "warn" } },
      { budget: { daily: 50, action: "block" } },
      { budget: { dailyUsd: 50, action: "warn" } },
      { budget: { machineHours: 12 } },
      { budget: { machineHours: 0, action: "warn" } },
      { budget: { machineHours: -1, action: "warn" } },
      { budget: { machineHours: "12", action: "warn" } },
      { budget: { machineHours: 12, action: "block" } },
      { budget: { action: "warn", machines: -1 } },
      { budget: { action: "warn", machines: 1.5 } },
      { budget: { action: "warn", orgMachines: "2" } },
      { budget: { action: "warn", orgMachines: -1 } },
      { budget: { action: "warn", machines: 1, extra: 2 } },
      { spendCeiling: "x" },
      { spendCeiling: {} },
      { spendCeiling: { daily: 0 } },
      { spendCeiling: { machineHours: -1 } },
      { spendCeiling: { daily: "5" } },
      { spendCeiling: { other: 1 } },
      { usdPerEur: 0 },
      { usdPerEur: -1 },
      { usdPerEur: 0.05 },
      { usdPerEur: 10.01 },
      { usdPerEur: Number.NaN },
      { usdPerEur: Number.POSITIVE_INFINITY },
      { usdPerEur: "1.08" },
      { usdPerEur: null },
      { usdPerEur: {} },
      { idleCheck: 1 },
      { allowUntestedHost: "yes" },
      { access: "write" },
      { allowedRoots: ["relative/path"] },
      [],
      "x",
    ]
    for (const raw of bad) expect(() => parseOptions(raw)).toThrow(/^OPTIONS_INVALID: .*Next step: /)
  })

  test("the regions allowlist defaults to every region, and names the accepted values when it refuses", () => {
    expect(parseOptions({})).toMatchObject({ regions: ["fra", "nyc"] })
    expect(parseOptions({ regions: ["fra"] })).toMatchObject({ regions: ["fra"] })
    expect(parseOptions({ regions: ["fra", "nyc"] })).toMatchObject({ regions: ["fra", "nyc"] })
    // "fra", "nyc", the accepted values, and the options example are all in the refusal.
    expect(() => parseOptions({ regions: ["ams"] })).toThrow(/^OPTIONS_INVALID: .*lists "ams", which is not a region; list "fra", "nyc"\..*"plugins": \[\{ "package": "github:we-the-rebel-alliance\/boxd-plugin#v<version>"/)
    expect(() => parseOptions({ regions: [] })).toThrow(/^OPTIONS_INVALID: .*at least one region, from "fra", "nyc"/)
    expect(() => parseOptions({ regions: ["fra"], region: "nyc" })).toThrow(/^OPTIONS_INVALID: .*option "region" is "nyc", which the option "regions" does not list \("fra"\)/)
    // The default region is inside the allowlist whenever both are set, and "auto" never contradicts it.
    expect(() => parseOptions({ regions: ["fra"], region: "auto" })).not.toThrow()
    expect(() => parseOptions({ regions: ["fra", "nyc"], region: "nyc" })).not.toThrow()
  })

})

describe("the host", () => {
  test("supports exactly the beta host 2.6.7", () => {
    expect(SUPPORTED_HOST).toBe("2.6.7")
    expect(isSupportedHost("2.6.7")).toBe(true)
    expect(isSupportedHost("2.6.4")).toBe(false)
    expect(isSupportedHost("2.6.5")).toBe(false)
    expect(isSupportedHost("2.6.6")).toBe(false)
    expect(isSupportedHost("2.6.9")).toBe(false)
    expect(isSupportedHost("2.7.0")).toBe(false)
    expect(isSupportedHost("2.4.5")).toBe(false)
    expect(isSupportedHost("2.6.7-dev.1")).toBe(false)
  })

  test("the tested list is empty pending stock binary evidence", () => {
    expect(TESTED_HOSTS).toEqual([])
    expect(isTestedHost("2.6.7")).toBe(false)
    expect(isTestedHost("2.6.4")).toBe(false)
  })

  test("starts on any host and reports whether it is tested", () => {
    expect(checkHost("2.6.7", false)).toEqual({ version: "2.6.7", range: SUPPORTED_HOST, tested: false })
    expect(checkHost("2.7.0", false)).toEqual({ version: "2.7.0", range: SUPPORTED_HOST, tested: false })
    expect(checkHost("2.6.4", false)).toEqual({ version: "2.6.4", range: SUPPORTED_HOST, tested: false })
    expect(checkHost("2.7.0", true)).toEqual({ version: "2.7.0", range: SUPPORTED_HOST, tested: false })
    expect(checkHost("", true)).toEqual({ version: null, range: SUPPORTED_HOST, tested: false })
  })
})

describe("versions", () => {
  test("parses the CLI's own version line", () => {
    expect(parseVersion("opencode v2.5.1")).toEqual([2, 5, 1])
    expect(parseVersion("2.5.1-dev.1")).toBeUndefined()
  })
})
