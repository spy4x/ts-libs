/**
 * The read every operations client (`victorialogs.ts`, `victoriametrics.ts`, `glitchtip.ts`,
 * `gatus.ts`, `woodpecker.ts`) shares: a self-hosted base address, optional credentials, and one
 * `GET` through `sendJson`, so redirects are refused, answers are capped, a `429`, a `5xx` and a
 * lost answer are retried, and no credential reaches an error.
 *
 * Not an entry point: each client re-exports the types its own functions use.
 *
 * @module
 */

import {
  createJsonTransport,
  type JsonClientOptions,
  sendJson,
  TOKEN_SHAPE,
} from "./_json-request.ts"

/**
 * Credentials for a service behind a proxy or with its own auth: a Bearer token, or a user name
 * and password sent as HTTP Basic auth. Never logged and never in an error.
 */
export type OpsAuth = { token: string } | { username: string; password: string }

/** Where a self-hosted service is, and how to reach it. */
export interface OpsConnection extends JsonClientOptions {
  /**
   * The service's address, `http` or `https`, with its base path if any, such as
   * `https://logs.example.com` or `http://vmselect:8481/select/0/prometheus`. No query, fragment
   * or credentials. Plain `http` sends credentials in the clear: use it inside a private network.
   */
  baseUrl: string
}

/** Outcome of every operations read. Nothing throws. */
export type OpsReadResult<T> =
  | { success: true; output: T; error: "" }
  | { success: false; output: null; error: string }

/** The failure half of {@link OpsReadResult}. */
export const opsFailure = (error: string) => ({ success: false as const, output: null, error })

/** The success half of {@link OpsReadResult}. */
export const opsSuccess = <T>(output: T) => ({ success: true as const, output, error: "" as const })

/** One read. */
export interface OpsGet {
  /** Service name for messages, such as `victorialogs`. */
  service: string
  options: OpsConnection
  /** Credentials, if the service needs them. */
  auth: OpsAuth | undefined
  /** Path under the base address, starting with `/`, already encoded. */
  path: string
  query?: Record<string, string | string[]>
  maxBytes: number
  /** `"text"` returns the answer as a string, for JSON lines. */
  as?: "json" | "text"
}

/** The base address without a trailing slash, or `undefined` when it is not a usable one. */
const baseOf = (input: unknown): string | undefined => {
  if (typeof input !== "string") return undefined
  try {
    const url = new URL(input.trim())
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
    if (url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") {
      return undefined
    }
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`
  } catch {
    return undefined
  }
}

/** Printable ASCII, spaces included: what `btoa` and a header take. */
const PRINTABLE = /^[\x20-\x7E]+$/

/** The `Authorization` value and the secrets to redact, or why the credentials are unusable. */
const authorize = (
  auth: OpsAuth | undefined,
): { header?: string; secrets: string[] } | string => {
  if (auth === undefined) return { secrets: [] }
  if (typeof auth !== "object" || auth === null) return "invalid options: auth must be an object"
  if ("token" in auth) {
    const { token } = auth
    if (typeof token !== "string" || !TOKEN_SHAPE.test(token)) {
      return "invalid options: token must be printable ASCII without spaces"
    }
    return { header: `Bearer ${token}`, secrets: [token] }
  }
  const { username, password } = auth as { username?: unknown; password?: unknown }
  if (typeof username !== "string" || !PRINTABLE.test(username) || username.includes(":")) {
    return "invalid options: username must be printable ASCII without a colon"
  }
  if (typeof password !== "string" || !PRINTABLE.test(password)) {
    return "invalid options: password must be printable ASCII"
  }
  const encoded = btoa(`${username}:${password}`)
  return { header: `Basic ${encoded}`, secrets: [password, encoded] }
}

/** Reads `error`, `message` and `detail` strings from an error body, joined with ": ". */
const detailOf = (body: unknown): string | undefined => {
  const { error, message, detail } = (body ?? {}) as Record<string, unknown>
  const parts = [error, message, detail].filter((part): part is string => typeof part === "string")
  return parts.length === 0 ? undefined : parts.join(": ")
}

/** Sends one `GET`; answers the body, or a failure message free of every credential. */
export const opsGet = async (
  request: OpsGet,
): Promise<{ ok: true; body: unknown } | { ok: false; error: string }> => {
  const { service, options } = request
  if (typeof options !== "object" || options === null) {
    return { ok: false, error: "invalid options: expected an options object" }
  }
  const base = baseOf(options.baseUrl)
  if (base === undefined) {
    return {
      ok: false,
      error: "invalid options: baseUrl must be an http or https URL without query or credentials",
    }
  }
  const auth = authorize(request.auth)
  if (typeof auth === "string") return { ok: false, error: auth }
  const transport = createJsonTransport(options)
  if (typeof transport === "string") return { ok: false, error: transport }

  const params = new URLSearchParams()
  for (const [name, value] of Object.entries(request.query ?? {})) {
    for (const each of Array.isArray(value) ? value : [value]) params.append(name, each)
  }
  const search = params.size === 0 ? "" : `?${params}`
  const headers = new Headers({
    Accept: request.as === "text" ? "application/x-ndjson, application/json" : "application/json",
  })
  if (auth.header !== undefined) headers.set("Authorization", auth.header)
  const outcome = await sendJson(transport, {
    service,
    method: "GET",
    url: `${base}${request.path}${search}`,
    headers,
    maxBytes: request.maxBytes,
    idempotent: true,
    readBody: request.as === "text" ? "text" : true,
    secrets: auth.secrets,
    detail: detailOf,
  })
  return outcome.ok ? { ok: true, body: outcome.body } : { ok: false, error: outcome.message }
}

/** `ms` since the epoch as an ISO 8601 string, or `undefined` when it is not a valid time. */
export const isoTime = (ms: number): string | undefined =>
  Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : undefined

/** An RFC 3339 time as ISO 8601 UTC, or `undefined` when it does not parse. */
export const isoFromText = (text: string): string | undefined => isoTime(Date.parse(text))
