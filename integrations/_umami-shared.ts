/**
 * What the Umami jobs of `./umami.ts` share: the connection and read result types, option checks,
 * bounded JSON reads, cleaned failure messages and the token-carrying GET. Private to the package:
 * import `./umami.ts`.
 * @module
 */

import { readBoundedJson } from "@spy4x/net/bounded-body"
import { readRedirectFailure } from "./_redirect.ts"
import { DEFAULT_REQUEST_TIMEOUT_MS, describeTransportError, isRequestTimeout } from "./retry.ts"

/** An Umami answer is a few hundred bytes; anything past this is not one. */
const MAX_RESPONSE_BYTES = 64 * 1024
const MAX_MESSAGE_CHARS = 200
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A report answer is a few hundred rows at most; anything past this is not one. */
const MAX_REPORT_BYTES = 512 * 1024

/** Where an Umami instance is, and how to reach it. */
export interface UmamiConnection {
  /** The instance's address, such as `https://stats.example.com`, with its base path if any. */
  baseUrl: string
  /** Defaults to `globalThis.fetch`. */
  fetch?: typeof fetch
  /** Limit for each request, `DEFAULT_REQUEST_TIMEOUT_MS` (10 s) by default. */
  requestTimeoutMs?: number
}

/**
 * Outcome of a read. A failure carries the HTTP `status` Umami answered, or `null` when it did not
 * answer or the options were wrong, so a caller can tell a refused token (`401`) from an outage.
 */
export type UmamiReadResult<T> =
  | { success: true; output: T; error: "" }
  | { success: false; output: null; error: string; status: number | null }

/** The base address without a trailing slash, or `undefined` when it is no `http`/`https` URL. */
export const apiBase = (baseUrl: unknown): string | undefined => {
  if (typeof baseUrl !== "string") return undefined
  try {
    const url = new URL(baseUrl.trim())
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
    if (url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") {
      return undefined
    }
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`
  } catch {
    return undefined
  }
}

/**
 * Reads a JSON answer under a byte cap. A body that is too large, stalls or is not JSON reads as
 * `undefined`, so the caller reports the status alone.
 */
export const readJson = async (response: Response): Promise<unknown> => {
  try {
    return await readBoundedJson(response, { maxBytes: MAX_RESPONSE_BYTES, timeoutMs: 5_000 })
  } catch {
    return undefined
  }
}

/** `text` with no control characters and no token, capped. Redacts before cutting. */
export const cleanMessage = (text: string, token: string): string => {
  let out = text.replace(/\p{Cc}+/gu, " ")
  for (const secret of new Set([token, token.trim()])) {
    if (secret !== "") out = out.split(secret).join("<REDACTED:TOKEN>")
  }
  out = out.trim()
  return out.length > MAX_MESSAGE_CHARS ? `${out.slice(0, MAX_MESSAGE_CHARS)}...` : out
}

/** `HTTP <status>` and Umami's `error.message` (or a plain string `error`), cleaned. */
export const describeApiFailure = (body: unknown, status: number, token: string): string => {
  const error = (body as { error?: unknown } | undefined)?.error
  const message = typeof error === "string"
    ? error
    : (error as { message?: unknown } | undefined)?.message
  const detail = typeof message === "string" ? cleanMessage(message, token) : ""
  return `HTTP ${status}${detail === "" ? "" : `: ${detail}`}`
}

export const describeThrown = (cause: unknown, requestTimeoutMs: number): string =>
  isRequestTimeout(cause)
    ? `request timed out after ${requestTimeoutMs} ms`
    : describeTransportError(cause)

export const checkConnection = (
  options: UmamiConnection,
): { base: string; doFetch: typeof fetch; requestTimeoutMs: number } | string => {
  const base = apiBase(options.baseUrl)
  if (base === undefined) return "invalid options: baseUrl must be an http or https URL"
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0) {
    return "invalid options: requestTimeoutMs must be a positive number"
  }
  return { base, doFetch: options.fetch ?? globalThis.fetch, requestTimeoutMs }
}

export const readFailure = (error: string, status: number | null = null) => ({
  success: false as const,
  output: null,
  error,
  status,
})

/**
 * A count as Umami prints it: a finite number, or a decimal number in a string (`"12"`, `"4.5"`,
 * `"-3"`), since Postgres sends sums as strings. `undefined` otherwise.
 */
export const toCount = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value)) return Number(value)
  return undefined
}

/**
 * GETs `<base>/api/<path>` with the token and `query`, and parses the JSON answer with `parse`.
 * Never throws; a failure names the status and Umami's cleaned message, never the token.
 */
export const getJson = async <T>(
  options: UmamiConnection & { token: string },
  path: string,
  query: Record<string, string | number | undefined>,
  parse: (body: unknown) => T | undefined,
): Promise<UmamiReadResult<T>> => {
  if (typeof options !== "object" || options === null) {
    return readFailure("invalid options: expected an options object")
  }
  const connection = checkConnection(options)
  if (typeof connection === "string") return readFailure(connection)
  const { base, doFetch, requestTimeoutMs } = connection
  const { token } = options
  if (typeof token !== "string" || token.trim() === "") {
    return readFailure("invalid options: token is empty")
  }
  const params = new URLSearchParams()
  for (const [name, value] of Object.entries(query)) {
    if (value !== undefined) params.set(name, String(value))
  }
  const search = params.size === 0 ? "" : `?${params}`
  try {
    const response = await doFetch(`${base}/api/${path}${search}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      // Following a redirect would carry the bearer token to wherever `Location` points.
      redirect: "manual",
      signal: AbortSignal.timeout(requestTimeoutMs),
    })
    const redirected = await readRedirectFailure(response)
    if (redirected !== undefined) return readFailure(`read failed (${redirected})`, response.status)
    let body: unknown
    try {
      body = await readBoundedJson(response, { maxBytes: MAX_REPORT_BYTES, timeoutMs: 5_000 })
    } catch {
      body = undefined
    }
    if (!response.ok) {
      return readFailure(
        `read failed (${describeApiFailure(body, response.status, token)})`,
        response.status,
      )
    }
    const output = parse(body)
    return output === undefined
      ? readFailure(`read failed (HTTP ${response.status}: the answer is not the expected shape)`)
      : { success: true, output, error: "" }
  } catch (cause) {
    return readFailure(`request failed (${describeThrown(cause, requestTimeoutMs)})`)
  }
}

/** A non-empty string, for a name the request needs. */
export const isName = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== ""
