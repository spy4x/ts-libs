/**
 * Gatus: read every endpoint's status and its recent checks. Read only.
 *
 * - **`readGatusStatuses({ baseUrl })`** reads `GET /api/v1/endpoints/statuses` and answers each
 *   endpoint with its key, name and group, and its recent results, each with whether it succeeded,
 *   when it ran and how long it took. Gatus keeps the newest results last and answers 20 per
 *   endpoint unless configured otherwise.
 *
 * `auth` is for a Gatus with `security.basic` set (a user name and password) or behind a proxy
 * that wants a Bearer token; a public status page needs none. Every answer is checked
 * with arktype; an endpoint without a key or a result without its time fails the call. Nothing
 * throws.
 *
 * Shapes from Gatus' source (`config/endpoint/status.go`, `result.go`): `duration` is a Go
 * duration, in nanoseconds.
 *
 * @module
 */

import { type } from "arktype"
import { cleanText, failure } from "./_json-request.ts"
import {
  isoFromText,
  type OpsAuth,
  type OpsConnection,
  opsGet,
  type OpsReadResult,
  opsSuccess,
} from "./_ops-read.ts"

export type { OpsAuth, OpsConnection, OpsReadResult } from "./_ops-read.ts"

const MAX_BYTES = 8 * 1024 * 1024

/** Options for {@link readGatusStatuses}. */
export interface ReadGatusStatusesOptions extends OpsConnection {
  /** Credentials, for a Gatus with `security.basic` or behind a proxy; none by default. */
  auth?: OpsAuth
}

/** One endpoint Gatus watches. */
export interface GatusEndpoint {
  /** `<group>_<name>`, unique. */
  key: string
  /** `""` when Gatus sent none. */
  name: string
  /** `""` for an endpoint in no group. */
  group: string
  /** Oldest first. */
  results: GatusResult[]
}

/** One check of an endpoint. */
export interface GatusResult {
  /** Whether every condition of the check held. */
  success: boolean
  /** When the check ran, ISO 8601 UTC. */
  timestamp: string
  /** How long the check took, in milliseconds. */
  durationMs: number
}

const Result = type({ success: "boolean", timestamp: "string", duration: "number >= 0" })
const Statuses = type({
  key: "string",
  "name?": "string",
  "group?": "string",
  results: Result.array().or("null"),
}).array()

/**
 * Reads every endpoint's recent checks. Never throws.
 *
 * @example
 * ```ts
 * const read = await readGatusStatuses({ baseUrl: "https://status.example.com" })
 * if (read.success) {
 *   const down = read.output.filter((endpoint) => endpoint.results.at(-1)?.success === false)
 *   console.log(down.map((endpoint) => endpoint.name))
 * }
 * ```
 */
export const readGatusStatuses = async (
  options: ReadGatusStatusesOptions,
): Promise<OpsReadResult<GatusEndpoint[]>> => {
  if (typeof options !== "object" || options === null) {
    return failure("invalid options: expected an options object")
  }
  const read = await opsGet({
    service: "gatus",
    options,
    auth: options.auth,
    path: "/api/v1/endpoints/statuses",
    maxBytes: MAX_BYTES,
  })
  if (!read.ok) return failure(read.error)
  const answer = Statuses(read.body)
  if (answer instanceof type.errors) return failure("gatus answer is not a list of statuses")
  const endpoints: GatusEndpoint[] = []
  for (const endpoint of answer) {
    const results: GatusResult[] = []
    for (const result of endpoint.results ?? []) {
      const timestamp = isoFromText(result.timestamp)
      if (timestamp === undefined) {
        return failure(`gatus result of ${cleanText(endpoint.key, [])} has no valid timestamp`)
      }
      results.push({ success: result.success, timestamp, durationMs: result.duration / 1e6 })
    }
    endpoints.push({
      key: endpoint.key,
      name: endpoint.name ?? "",
      group: endpoint.group ?? "",
      results,
    })
  }
  return opsSuccess(endpoints)
}
