/** Independent effect and state-transition checks for the programmatic fixture tests. */
import type { SyntheticEffectInput, SyntheticExpectedEffect } from "@we-the-rebel-alliance/plugin-contract/conformance"

type Json = unknown

export function canonicalJson(value: Json): string {
  if (value === null) return "null"
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`
  if (typeof value === "object") {
    const object = value as Record<string, Json>
    return `{${Object.keys(object)
      .sort()
      .filter((key) => object[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
      .join(",")}}`
  }
  return JSON.stringify(value)
}

export const sameJson = (left: Json, right: Json): boolean => canonicalJson(left) === canonicalJson(right)

export function atPath(root: Json, path: readonly string[]): { readonly present: boolean; readonly value: Json } {
  let current: Json = root
  for (const key of path) {
    if (typeof current !== "object" || current === null || Array.isArray(current) || !Object.hasOwn(current, key)) {
      return { present: false, value: undefined }
    }
    current = (current as Record<string, Json>)[key]
  }
  return { present: true, value: current }
}

export function withoutPath(value: Json, path: readonly string[]): Json {
  if (path.length === 0) return null
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value
  const record = value as Record<string, Json>
  const [head, ...rest] = path
  if (head === undefined || !Object.hasOwn(record, head)) return value
  const copy: Record<string, Json> = { ...record }
  if (rest.length === 0) delete copy[head]
  else copy[head] = withoutPath(record[head], rest)
  return copy
}

function locate(container: Json, identity: Readonly<Record<string, Json>>): { readonly matches: Json[]; readonly remainder: Json } {
  const matchesIdentity = (item: Json) =>
    typeof item === "object" && item !== null && !Array.isArray(item) && Object.entries(identity).every(([key, value]) => sameJson((item as Record<string, Json>)[key], value))
  if (Array.isArray(container)) {
    const matches: Json[] = []
    const remainder: Json[] = []
    for (const item of container) {
      if (matchesIdentity(item)) matches.push(item)
      else remainder.push(item)
    }
    return { matches, remainder }
  }
  if (typeof container === "object" && container !== null) {
    const record = container as Record<string, Json>
    const matches = Object.values(record).filter(matchesIdentity)
    const remainder = Object.fromEntries(Object.entries(record).filter(([, item]) => !matchesIdentity(item)))
    return { matches, remainder }
  }
  return { matches: [], remainder: container }
}

export function stateProblems(before: Json, after: Json, expected: SyntheticExpectedEffect | undefined): string[] {
  if (expected === undefined) return ["no expected effect was declared"]
  const problems: string[] = []
  if (sameJson(before, after)) problems.push("state was unchanged")
  const transition = expected.state
  if (!sameJson(withoutPath(before, transition.path), withoutPath(after, transition.path))) {
    problems.push(`state changed outside ${JSON.stringify(transition.path)}`)
  }
  const beforeAt = atPath(before, transition.path)
  const afterAt = atPath(after, transition.path)
  if (transition.identity === undefined) {
    const expectedBefore = Object.hasOwn(transition, "before")
    const expectedAfter = Object.hasOwn(transition, "after")
    if (beforeAt.present !== expectedBefore || (expectedBefore && !sameJson(beforeAt.value, transition.before))) {
      problems.push(`before state at ${JSON.stringify(transition.path)} differs`)
    }
    if (afterAt.present !== expectedAfter || (expectedAfter && !sameJson(afterAt.value, transition.after))) {
      problems.push(`after state at ${JSON.stringify(transition.path)} differs`)
    }
    return problems
  }
  if (!beforeAt.present || !afterAt.present) {
    problems.push(`target-bearing path ${JSON.stringify(transition.path)} is missing`)
    return problems
  }
  const beforeLocation = locate(beforeAt.value, transition.identity)
  const afterLocation = locate(afterAt.value, transition.identity)
  if (beforeLocation.remainder === null || afterLocation.remainder === null) {
    problems.push("target-bearing collection is not a list or map")
    return problems
  }
  if (!sameJson(beforeLocation.remainder, afterLocation.remainder)) problems.push("unrelated entries changed")
  const hasBefore = Object.hasOwn(transition, "before")
  const hasAfter = Object.hasOwn(transition, "after")
  if (hasBefore) {
    if (beforeLocation.matches.length !== 1 || !sameJson(beforeLocation.matches[0], transition.before)) problems.push("before entity differs")
  } else if (beforeLocation.matches.length !== 0) problems.push("before entity was present")
  if (hasAfter) {
    if (afterLocation.matches.length !== 1 || !sameJson(afterLocation.matches[0], transition.after)) problems.push("after entity differs")
  } else if (afterLocation.matches.length !== 0) problems.push("after entity was present")
  return problems
}

export function effectProblems(
  effects: readonly SyntheticEffectInput[],
  before: Json,
  after: Json,
  expected: SyntheticExpectedEffect | undefined
): string[] {
  if (expected === undefined) return ["no expected effect was declared"]
  if (effects.length !== 1) return [`recorded ${effects.length} provider effects, not exactly one`]
  const actual = effects[0]!
  const problems: string[] = []
  if (actual.operation !== expected.operation) problems.push(`operation ${actual.operation} != ${expected.operation}`)
  if (actual.account !== expected.account) problems.push(`account ${String(actual.account)} != ${expected.account}`)
  if (actual.target !== expected.target) problems.push(`target ${actual.target} != ${expected.target}`)
  problems.push(...stateProblems(before, after, expected))
  return problems
}
