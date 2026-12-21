/**
 * An arktype rejection rendered without the submitted value, for an error that leaves the process.
 * @module
 */

import type { ArkError, ArkErrors } from "arktype"
import type { FieldError, FieldErrors } from "./fields.ts"
import { appendToList, groupedIssues, valuesOf } from "./flat-issues.ts"
import { FORM_FIELD } from "./model.ts"
import type { ValidationIssue, ValidationIssues } from "./validate.ts"

/**
 * Longest path segment, in characters, a redacted message keeps; a longer one is cut and ends
 * in `…`.
 */
export const REDACTED_SEGMENT_MAX = 32

/** Most issues a redacted rejection lists; the summary counts the rest in one last line. */
export const REDACTED_ISSUES_MAX = 20

/** A rejection as {@link redactIssues} renders it. */
export interface RedactedIssues {
  /** One issue per line, path first, like arktype's `summary`, ending in `and N more` when cut. */
  summary: string
  /**
   * The listed issues keyed by path, the shape `toValidationError` gives; no path →
   * `FORM_FIELD`.
   */
  errors: ValidationIssues
  /**
   * The listed issues in the shape `fieldErrors` gives, one per path (the first arktype reports),
   * under the same keys as {@link RedactedIssues.errors}.
   */
  fields: FieldErrors
}

/**
 * arktype's messages for a rejection, minus anything the sender typed.
 *
 * arktype repeats a rejected string in its message (`must be "a" or "b" (was "hunter2")`), so a
 * reply grows with the attack and a log of replies stores what a user typed. Here the expected
 * text stays and the actual is reduced to what is safe to repeat: a type (`(was a number)`),
 * `missing`, a length bound's length (`(was 7)`), or a rejected string's length
 * (`(was 7 characters)`). Any other actual is left out. A path segment, which can be a key the
 * sender chose, is cut to {@link REDACTED_SEGMENT_MAX} characters, and at most
 * {@link REDACTED_ISSUES_MAX} issues are listed. The same cut keys and the same limit hold for
 * `errors` and for `fields`, the per-field codes `fieldErrors` would give, so a client can match
 * the two. A rejection built with `ctx.reject({ message })` keeps that message, since its author
 * wrote it.
 *
 * Linear in the number of issues and the length of their paths; the output is bounded by the two
 * limits above.
 *
 * @example
 * ```ts
 * import { type ArkErrors, type } from "arktype"
 *
 * redactIssues(type({ pw: "'a' | 'b'" })({ pw: "hunter2" }) as ArkErrors).summary
 * // `pw must be "a" or "b" (was 7 characters)`
 * ```
 */
export function redactIssues(rejection: ArkErrors): RedactedIssues {
  const lines: string[] = []
  const errors = new Map<string, ValidationIssue[]>()
  const fields = new Map<string, FieldError>()
  let count = 0
  for (const [, list] of groupedIssues(rejection)) {
    for (const issue of list) {
      count++
      if (count > REDACTED_ISSUES_MAX) continue
      const path = pathOf(issue.path)
      const problem = problemOf(issue)
      lines.push(messageOf(path, problem, issue))
      const key = path === "" ? FORM_FIELD : path
      appendToList(errors, key, { code: issue.code, path, message: problem })
      if (!fields.has(key)) {
        const values = valuesOf(issue)
        fields.set(
          key,
          Object.keys(values).length > 0 ? { code: issue.code, values } : { code: issue.code },
        )
      }
    }
  }
  if (count > REDACTED_ISSUES_MAX) lines.push(`and ${count - REDACTED_ISSUES_MAX} more`)
  return {
    summary: lines.join("\n"),
    errors: Object.fromEntries(errors),
    fields: Object.fromEntries(fields),
  }
}

/** The branches of a union issue, each failed for its own reason. */
function branchesOf(issue: ArkError): readonly ArkError[] {
  return issue.code === "union" ? (issue as { errors?: readonly ArkError[] }).errors ?? [] : []
}

/** A union whose branches failed at different paths names each path in its problem. */
function isSpreadUnion(issue: ArkError): boolean {
  const path = pathOf(issue.path)
  return branchesOf(issue).some((branch) => branch.code === "union" || pathOf(branch.path) !== path)
}

/** The line an issue shows: its path, then its problem, unless the problem names its own paths. */
function messageOf(path: string, problem: string, issue: ArkError): string {
  return path === "" || isSpreadUnion(issue) ? problem : `${path} ${problem}`
}

/** What the value must be and, when safe, what it was. */
function problemOf(issue: ArkError): string {
  const branches = branchesOf(issue)
  if (isSpreadUnion(issue)) {
    return branches.map((branch) => messageOf(pathOf(branch.path), problemOf(branch), branch))
      .join(" or ")
  }
  const expected = branches.length > 0
    ? listOf([...new Set(branches.map(expectedOf))])
    : expectedOf(issue)
  if (expected === undefined) return issue.message
  const actual = actualOf(issue)
  return actual === undefined ? `must be ${expected}` : `must be ${expected} (was ${actual})`
}

/** arktype's `expected` text, or `undefined` for a rejection built from a message alone. */
function expectedOf(issue: ArkError): string | undefined {
  try {
    return issue.expected
  } catch {
    return undefined
  }
}

/** `a`, `a or b`, `a, b or c`: arktype's way of listing alternatives. */
function listOf(items: readonly (string | undefined)[]): string | undefined {
  if (items.some((item) => item === undefined)) return undefined
  return items.length < 2 ? items[0] : `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`
}

/** The part of arktype's `actual` that is safe to repeat, or `undefined` to leave it out. */
function actualOf(issue: ArkError): string | undefined {
  const { data } = issue
  const actual = issue.actual
  if (!actual) return undefined
  // A type name (`a number`, `string`, `an object`) or `missing`: no part of the value.
  if (/^(an? )?[A-Za-z]+$/.test(actual)) return actual
  if (
    (typeof data === "string" || Array.isArray(data)) && actual === String(data.length)
  ) return actual
  // arktype quotes a string. The data is the string itself, or its parent for a discriminant.
  if (actual.startsWith(`"`)) {
    return typeof data === "string" ? `${data.length} characters` : "a string"
  }
  if (!Number.isNaN(Number(actual)) || /^-?\d+n$/.test(actual)) return "a number"
  return undefined
}

/** arktype's path text (`a.b[1]`, `["a b"]`) with every key segment cut to the limit. */
function pathOf(path: readonly PropertyKey[]): string {
  let text = ""
  for (const segment of path) {
    if (typeof segment === "number") text += `[${segment}]`
    else if (typeof segment === "symbol") text += "[symbol]"
    else if (/^[A-Za-z_$][\w$]*$/.test(segment)) text += `${text === "" ? "" : "."}${cut(segment)}`
    else text += `[${JSON.stringify(cut(segment))}]`
  }
  return text
}

/** `segment` cut to {@link REDACTED_SEGMENT_MAX} characters, never through a surrogate pair. */
function cut(segment: string): string {
  if (segment.length <= REDACTED_SEGMENT_MAX) return segment
  const end = /[\uD800-\uDBFF]/.test(segment[REDACTED_SEGMENT_MAX - 1])
    ? REDACTED_SEGMENT_MAX - 1
    : REDACTED_SEGMENT_MAX
  return `${segment.slice(0, end)}…`
}
