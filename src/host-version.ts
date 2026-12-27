import { SUPPORTED_HOST, TESTED_HOSTS } from "./constants.js"

/** OpenCode's version as status reports it: the `host` fields every plugin of this family shares. */
export interface HostCheck {
  /** OpenCode's version, or null when it reports none. */
  readonly version: string | null
  /** The supported range, `opencode.host` in package.json. */
  readonly range: string
  /** True only for a release every check runs on (TESTED_HOSTS). */
  readonly tested: boolean
}

const RELEASE = /(?:^|v)(\d+)\.(\d+)\.(\d+)$/

/** A release's three numbers, or undefined for a prerelease, a dev build or anything unparsable. */
export function parseVersion(version: string): readonly [number, number, number] | undefined {
  const match = RELEASE.exec(version.trim())
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined
}

/** True only for the exact supported beta host. Prereleases, dev builds and unparsable versions are outside it. */
export function isSupportedHost(version: string) {
  return version === SUPPORTED_HOST
}

/** True only for a release every check runs on. */
export const isTestedHost = (version: string) => TESTED_HOSTS.includes(version)

/**
 * Starts on any host and reports whether this release is tested; status calls only the tested ones "tested". Missing
 * required APIs are refused by assertHost before this check, naming each missing API.
 */
export function checkHost(version: string, _allowUntestedHost = false): HostCheck {
  const trimmed = version.trim()
  return { version: trimmed === "" ? null : trimmed, range: SUPPORTED_HOST, tested: isTestedHost(trimmed) }
}
