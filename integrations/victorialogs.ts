/**
 * VictoriaLogs: read the log lines a LogsQL query matches, and count them grouped by a field. Read
 * only.
 *
 * - **`queryVictoriaLogs({ baseUrl, query, start, end, limit?, auth? })`** reads
 *   `/select/logsql/query`, which answers JSON lines, one log entry each. `limit` defaults to
 *   {@link VICTORIALOGS_DEFAULT_LIMIT}; VictoriaLogs then answers the newest entries.
 * - **`countVictoriaLogsHits({ baseUrl, query, start, end, field, auth? })`** reads
 *   `/select/logsql/hits` with one bucket as wide as the range and `_time:[start, end)` added to
 *   the query so counts stay inside `[start, end)` even when VictoriaLogs rounds bucket boundaries
 *   outward. It answers each value of `field` with how many entries had it, most first. An entry
 *   without the field counts under `""`.
 *
 * `start` and `end` are milliseconds since the epoch; `end` is exclusive. `auth` is a Bearer token
 * or a user name and password, for a VictoriaLogs behind a proxy. Every answer is checked with
 * arktype; an entry without `_time` fails the call. Nothing throws, and no credential reaches an
 * error.
 *
 * Shapes from the VictoriaLogs docs, "Querying" (`docs.victoriametrics.com/victorialogs/querying`).
 *
 * @module
 */

import { type } from "arktype"
import { failure } from "./_json-request.ts"
import {
  isoTime,
  type OpsAuth,
  type OpsConnection,
  opsGet,
  type OpsReadResult,
  opsSuccess,
} from "./_ops-read.ts"

export type { OpsAuth, OpsConnection, OpsReadResult } from "./_ops-read.ts"

/** Entries {@link queryVictoriaLogs} asks for when the caller gives no `limit`. */
export const VICTORIALOGS_DEFAULT_LIMIT = 1_000
/** The most entries one {@link queryVictoriaLogs} call may ask for. */
export const VICTORIALOGS_MAX_LIMIT = 10_000

const MAX_BYTES = 16 * 1024 * 1024

/** What both VictoriaLogs reads take: a query, a time range and optional credentials. */
export interface VictoriaLogsRange extends OpsConnection {
  /** A LogsQL query, such as `error AND service:api`. */
  query: string
  /** The range's start, in milliseconds since the epoch. */
  start: number
  /**
   * The range's end, in milliseconds since the epoch. Exclusive, as VictoriaLogs reads it: an entry
   * at exactly `end` is not matched, so a range whose `end` equals its `start` is refused as empty.
   */
  end: number
  /** Credentials, for a VictoriaLogs behind a proxy; none by default. */
  auth?: OpsAuth
}

/** Options for {@link queryVictoriaLogs}. */
export interface QueryVictoriaLogsOptions extends VictoriaLogsRange {
  /** At most this many entries, 1 to {@link VICTORIALOGS_MAX_LIMIT}. */
  limit?: number
}

/** Options for {@link countVictoriaLogsHits}. */
export interface CountVictoriaLogsHitsOptions extends VictoriaLogsRange {
  /** The field to group the counts by, such as `level` or `_stream`. */
  field: string
}

/** One log entry. */
export interface VictoriaLogsEntry {
  /** `_time`, as VictoriaLogs prints it (RFC 3339). */
  time: string
  /** `_msg`; `""` when the entry has none. */
  message: string
  /** Every other field, `_stream` included. */
  fields: Record<string, string>
}

/** How many entries had one value of the grouping field. */
export interface VictoriaLogsHits {
  /** The field's value; `""` for entries without the field. */
  value: string
  /** Entries with that value over the whole range. */
  hits: number
}

const Entry = type({ _time: "string", "_msg?": "string", "[string]": "string" })
const Hits = type({
  hits: type({
    "fields?": type({ "[string]": "string" }).or("null"),
    values: "(number.integer >= 0)[]",
  }).array(),
})

/** Checks the query and the range; returns the query parameters, or why they are wrong. */
const rangeQuery = (options: VictoriaLogsRange): Record<string, string> | string => {
  if (typeof options !== "object" || options === null) {
    return "invalid options: expected an options object"
  }
  const { query, start, end } = options
  if (typeof query !== "string" || query.trim() === "") return "invalid options: query is empty"
  const from = isoTime(start)
  const to = isoTime(end)
  if (from === undefined || to === undefined || start >= end) {
    return "invalid options: start and end must be times, start first"
  }
  return { query, start: from, end: to }
}

/**
 * Reads the log entries a LogsQL query matches over a time range, at most `limit` of them. Never
 * throws.
 *
 * @example
 * ```ts
 * const now = Date.now()
 * const read = await queryVictoriaLogs({
 *   baseUrl: "https://logs.example.com",
 *   query: "error",
 *   start: now - 86_400_000,
 *   end: now,
 * })
 * if (read.success) for (const entry of read.output) console.log(entry.time, entry.message)
 * ```
 */
export const queryVictoriaLogs = async (
  options: QueryVictoriaLogsOptions,
): Promise<OpsReadResult<VictoriaLogsEntry[]>> => {
  const params = rangeQuery(options)
  if (typeof params === "string") return failure(params)
  const limit = options.limit ?? VICTORIALOGS_DEFAULT_LIMIT
  if (!Number.isInteger(limit) || limit < 1 || limit > VICTORIALOGS_MAX_LIMIT) {
    return failure(
      `invalid options: limit must be an integer from 1 to ${VICTORIALOGS_MAX_LIMIT}`,
    )
  }
  const read = await opsGet({
    service: "victorialogs",
    options,
    auth: options.auth,
    path: "/select/logsql/query",
    query: { ...params, limit: String(limit) },
    maxBytes: MAX_BYTES,
    as: "text",
  })
  if (!read.ok) return failure(read.error)
  const entries: VictoriaLogsEntry[] = []
  for (const line of String(read.body).split("\n")) {
    if (line.trim() === "") continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return failure("victorialogs answer is not JSON lines")
    }
    const entry = Entry(parsed)
    if (entry instanceof type.errors) {
      return failure("victorialogs entry is not an object of strings with _time")
    }
    const { _time, _msg, ...fields } = entry
    entries.push({ time: _time, message: _msg ?? "", fields })
  }
  return opsSuccess(entries)
}

/**
 * Prepends `_time:[from, to)` to a LogsQL query, keeping a leading `options(...)` clause ahead of
 * it, wrapping the filter part in parens, and keeping any top-level pipe stages outside so `OR`
 * precedence and pipes stay valid. Returns `undefined` when parentheses or brackets are
 * unbalanced.
 */
const scopeQueryTime = (query: string, from: string, to: string): string | undefined => {
  const window = `_time:[${from}, ${to})`
  const pos = firstQueryToken(query)
  if (pos === query.length) return window
  const options = splitLeadingOptions(query, pos)
  if (!options) return undefined
  const parts = splitFilterAndPipes(options.rest)
  if (!parts) return undefined
  const filter = parts.body === "" ? "" : ` (${parts.body})`
  const suffix = parts.pipes === "" ? "" : ` ${parts.pipes}`
  return `${options.prefix}${window}${filter}${suffix}`
}

/** Skip whitespace and header comments only when looking for a leading options clause. */
const firstQueryToken = (query: string): number => {
  let pos = 0
  while (pos < query.length) {
    const ch = query[pos]
    if (ch === "#") {
      const nl = query.indexOf("\n", pos)
      if (nl === -1) return query.length
      pos = nl + 1
    } else if (ch.trim() === "") {
      pos++
    } else {
      break
    }
  }
  return pos
}

/** Keep the original query intact unless it starts with a balanced options clause. */
const splitLeadingOptions = (query: string, pos: number) => {
  let prefix = ""
  let rest = query
  if (query.startsWith("options", pos)) {
    let parenStart = pos + "options".length
    while (parenStart < query.length && query[parenStart].trim() === "") parenStart++
    if (query[parenStart] === "(") {
      let depth = 1
      let quote: string | null = null
      let i = parenStart + 1
      for (; i < query.length && depth > 0; i++) {
        const ch = query[i]
        if (quote !== null) {
          if (ch === "\\" && quote !== "`") i++
          else if (ch === quote) quote = null
          continue
        }
        if (ch === '"' || ch === "'" || ch === "`") quote = ch
        else if (ch === "(" || ch === "[") depth++
        else if (ch === ")" || ch === "]") depth--
      }
      if (depth !== 0) return undefined
      prefix = `${query.slice(pos, i)} `
      rest = query.slice(i)
    }
  }
  return { prefix, rest }
}

/** Split at the first top-level pipe and keep a trailing comment clear of the closing paren. */
const splitFilterAndPipes = (rest: string) => {
  let depth = 0
  let quote: string | null = null
  let inComment = false
  let commentAtLastNonWs = false
  let hasFilterToken = false
  let pipeIndex = -1
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i]
    if (inComment) {
      if (ch === "\n") inComment = false
      continue
    }
    if (quote !== null) {
      if (ch === "\\" && quote !== "`") i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch
      commentAtLastNonWs = false
      hasFilterToken = true
    } else if (ch === "#") {
      inComment = true
      commentAtLastNonWs = true
    } else {
      if (ch === "(" || ch === "[") depth++
      else if (ch === ")" || ch === "]") {
        if (depth === 0) return undefined
        depth--
      } else if (ch === "|" && depth === 0) {
        pipeIndex = i
        break
      }
      if (ch.trim() !== "") {
        commentAtLastNonWs = false
        hasFilterToken = true
      }
    }
  }
  if (depth !== 0) return undefined
  const filter = (pipeIndex === -1 ? rest : rest.slice(0, pipeIndex)).trim()
  const pipes = pipeIndex === -1 ? "" : rest.slice(pipeIndex).trimStart()
  if (!hasFilterToken) return { body: "", pipes }
  const body = commentAtLastNonWs ? `${filter}\n` : filter
  return { body, pipes }
}

/**
 * Counts the log entries a LogsQL query matches over a time range, grouped by the values of one
 * field, most first. Never throws.
 *
 * @example
 * ```ts
 * const now = Date.now()
 * const read = await countVictoriaLogsHits({
 *   baseUrl: "https://logs.example.com",
 *   query: "*",
 *   field: "level",
 *   start: now - 86_400_000,
 *   end: now,
 * })
 * if (read.success) console.log(read.output) // [{ value: "info", hits: 5120 }, …]
 * ```
 */
export const countVictoriaLogsHits = async (
  options: CountVictoriaLogsHitsOptions,
): Promise<OpsReadResult<VictoriaLogsHits[]>> => {
  const params = rangeQuery(options)
  if (typeof params === "string") return failure(params)
  const { field } = options
  if (typeof field !== "string" || field.trim() === "") {
    return failure("invalid options: field is empty")
  }
  const scoped = scopeQueryTime(params.query, params.start, params.end)
  if (scoped === undefined) {
    return failure("invalid options: query has unbalanced parentheses or brackets")
  }
  // Keep one bucket as wide as the range and scope the query to `[start, end)` so counts stay
  // exact even when VictoriaLogs rounds bucket boundaries outward to multiples of `step`.
  const step = `${Math.max(Math.ceil((options.end - options.start) / 1000), 1)}s`
  const read = await opsGet({
    service: "victorialogs",
    options,
    auth: options.auth,
    path: "/select/logsql/hits",
    query: {
      ...params,
      query: scoped,
      step,
      field,
    },
    maxBytes: MAX_BYTES,
  })
  if (!read.ok) return failure(read.error)
  const answer = Hits(read.body)
  if (answer instanceof type.errors) return failure("victorialogs answer is not a hits result")
  const counts = new Map<string, number>()
  for (const group of answer.hits) {
    const value = group.fields?.[field] ?? ""
    const sum = group.values.reduce((total, each) => total + each, 0)
    counts.set(value, (counts.get(value) ?? 0) + sum)
  }
  const output = [...counts].map(([value, hits]) => ({ value, hits }))
  output.sort((a, b) => b.hits - a.hits || a.value.localeCompare(b.value))
  return opsSuccess(output)
}
