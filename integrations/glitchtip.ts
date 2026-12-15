/**
 * GlitchTip: list one project's unresolved errors, most frequent first. Read only.
 *
 * - **`readGlitchTipIssues({ baseUrl, token, organization, project })`** reads the
 *   Sentry-compatible `GET /api/0/projects/<organization>/<project>/issues/` with
 *   `query=is:unresolved` and `sort=-count`, and answers the first page of issues, each with its
 *   title, culprit, event count and when it was first and last seen. The list is sorted by count
 *   again on this side, so it is most frequent first whatever the server did.
 *
 * `token` is a GlitchTip API token with `event:read`, sent as a Bearer token. Every answer is
 * checked with arktype; an issue without a title, a count or its times fails the call. Nothing
 * throws, and the token never reaches an error.
 *
 * Shapes from GlitchTip's source (`apps/issue_events/api/issues.py`, `schema.py` and
 * `services.py`): `count` is a string there, and `sort` takes `count`, `-count`, `first_seen`,
 * `last_seen` and `priority`, each with an optional `-`.
 *
 * @module
 */

import { type } from "arktype"
import { cleanText, failure } from "./_json-request.ts"
import {
  isoFromText,
  type OpsConnection,
  opsGet,
  type OpsReadResult,
  opsSuccess,
} from "./_ops-read.ts"

export type { OpsConnection, OpsReadResult } from "./_ops-read.ts"

const MAX_BYTES = 8 * 1024 * 1024
/** An organization or project slug: letters, digits, `-`, `_` and `.`. */
const SLUG = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/

/** Options for {@link readGlitchTipIssues}. */
export interface ReadGlitchTipIssuesOptions extends OpsConnection {
  /** An API token with `event:read`. Never logged. */
  token: string
  /** The organization's slug. */
  organization: string
  /** The project's slug. */
  project: string
}

/** One unresolved issue: every event that grouped as the same error. */
export interface GlitchTipIssue {
  /** GlitchTip's id for the issue, as a string. */
  id: string
  /** The error's type and message, such as `TypeError: x is undefined`. */
  title: string
  /** Where the error was raised, such as a function or a route; `""` when unknown. */
  culprit: string
  /** Events in the issue. */
  count: number
  /** ISO 8601 UTC. */
  firstSeen: string
  /** ISO 8601 UTC. */
  lastSeen: string
}

const Issue = type({
  id: "string | number",
  title: "string",
  "culprit?": "string | null",
  count: type("string.integer.parse").or("number.integer"),
  firstSeen: "string",
  lastSeen: "string",
})
const Issues = Issue.array()

/**
 * Lists a project's unresolved issues, most frequent first. Never throws.
 *
 * @example
 * ```ts
 * const read = await readGlitchTipIssues({
 *   baseUrl: "https://errors.example.com",
 *   token: "<GlitchTip API token>",
 *   organization: "acme",
 *   project: "api",
 * })
 * if (read.success) for (const issue of read.output) console.log(issue.count, issue.title)
 * ```
 */
export const readGlitchTipIssues = async (
  options: ReadGlitchTipIssuesOptions,
): Promise<OpsReadResult<GlitchTipIssue[]>> => {
  if (typeof options !== "object" || options === null) {
    return failure("invalid options: expected an options object")
  }
  const { organization, project } = options
  if (typeof organization !== "string" || !SLUG.test(organization)) {
    return failure("invalid options: organization must be a slug")
  }
  if (typeof project !== "string" || !SLUG.test(project)) {
    return failure("invalid options: project must be a slug")
  }
  const read = await opsGet({
    service: "glitchtip",
    options,
    auth: { token: options.token },
    path: `/api/0/projects/${organization}/${project}/issues/`,
    query: { query: "is:unresolved", sort: "-count" },
    maxBytes: MAX_BYTES,
  })
  if (!read.ok) return failure(read.error)
  const answer = Issues(read.body)
  if (answer instanceof type.errors) return failure("glitchtip answer is not an issue list")
  const issues: GlitchTipIssue[] = []
  for (const issue of answer) {
    const firstSeen = isoFromText(issue.firstSeen)
    const lastSeen = isoFromText(issue.lastSeen)
    if (firstSeen === undefined || lastSeen === undefined) {
      return failure(
        `glitchtip issue ${cleanText(String(issue.id), [])} has no valid firstSeen or lastSeen`,
      )
    }
    issues.push({
      id: String(issue.id),
      title: issue.title,
      culprit: issue.culprit ?? "",
      count: issue.count,
      firstSeen,
      lastSeen,
    })
  }
  issues.sort((a, b) => b.count - a.count)
  return opsSuccess(issues)
}
