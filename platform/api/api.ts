/**
 * The browser side of the API result convention: {@link apiFetch} wraps `fetch` so a caller
 * branches on `ok` instead of on a thrown exception, and always gets a typed status and a message.
 *
 * Browser-only — nothing here imports Hono or a server type, and this file must stay that way so a
 * server bundle never pulls in `fetch`-shaped browser code it does not need.
 *
 * The default `content-type` header and the caller's headers are merged into one `Headers`
 * instance (accepting every `HeadersInit` form), so a caller who adds `Authorization` keeps
 * `content-type`, and the caller's own `content-type` wins. The caller's `signal` is joined with
 * the timeout signal (`timeoutMs`, which never reaches `fetch`; `0` passes the `signal` through
 * unchanged). Every other `init` field (`credentials`, `method`, `body`, …) reaches `fetch`
 * exactly as the caller set it. The
 * default `application/json` applies only when `body` is a string or absent; any other body shape
 * (`FormData`, `URLSearchParams`, `Blob`, `ArrayBuffer`/typed array, a stream) gets no default, so
 * `fetch` sets its own `content-type` and a multipart boundary.
 */

import type { FieldErrors } from "@spy4x/validation"
import { errorBodyFields } from "../universal/error-body.ts"

/**
 * One failure `apiFetch` can report: an HTTP status, a message meant to be shown as-is, and the
 * server's machine-readable `code` when the error body carried one.
 */
export interface ApiError {
  /** The response's HTTP status. */
  status: number
  /** The error body's message, or `"Request failed"` when it carried none. */
  message: string
  /** The error body's string `code` field (e.g. `caldav_unreachable`), for a caller to branch on. */
  code?: string
  /** `error.reason`: the server's finer name for the refusal, such as `GROUP_NOT_FOUND`. */
  reason?: string
  /** `error.fields`: each failed field's code and rule, keyed by path, for a form to mark. */
  fields?: FieldErrors
  /**
   * `error.details`: any extra data the server sent, such as the current value after a 409. Typed
   * `unknown`, so the caller validates its shape before reading it.
   */
  details?: unknown
  /**
   * The whole parsed JSON body of the failed response, absent when it was not JSON or was `null`.
   * It holds the fields the ones above leave out, such as a request id. Typed `unknown`, so the
   * caller validates its shape before reading it.
   */
  body?: unknown
}

/** How long {@link apiFetch} waits for an answer by default, in milliseconds: 30 seconds. */
export const DEFAULT_TIMEOUT_MS = 30_000

/** The options {@link apiFetch} takes: every `fetch` option, a timeout and the `fetch` to call. */
export interface ApiFetchInit extends RequestInit {
  /**
   * The `fetch` to call in place of `globalThis.fetch`, which is looked up at call time when this
   * is absent. Inject a fake in a test, or a wrapped `fetch`. Never reaches `fetch` itself.
   */
  fetch?: typeof fetch
  /**
   * Milliseconds to wait before the request is aborted with a `TimeoutError` `DOMException`.
   * Defaults to {@link DEFAULT_TIMEOUT_MS}; `0` means no timeout. The timer covers reading the
   * body too, because `fetch` ties the body to the same signal. It joins the caller's own
   * `signal`, so either one aborts the request. Never reaches `fetch` itself.
   */
  timeoutMs?: number
}

/** Outcome of {@link apiFetch}: the parsed body on success, or a typed error on failure. */
export type ApiResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; error: ApiError }

/**
 * `fetch` a JSON API and report the outcome as an {@link ApiResult} instead of throwing.
 *
 * Always sends `credentials: "include"`, overridable through `init`. A `content-type:
 * application/json` header is added by default only when `body` is a string or absent; a
 * `FormData`, `URLSearchParams`, `Blob`, `ArrayBuffer`/typed array, stream, or explicit `null` body
 * is left without a default `content-type` so `fetch` sets the right one itself (a
 * `multipart/form-data` boundary for `FormData`, for instance) — the caller can still override it
 * explicitly through `init.headers`. `null` takes this path rather than the "absent" one: it is
 * neither `undefined` nor a `string`, so a caller who passes `body: null` gets the same behaviour as
 * one who passes `FormData`, not the same behaviour as one who passes no `body` at all.
 * The response body is read as JSON regardless of status; a body that is not valid JSON (including
 * an empty body) is treated as `null` rather than failing the call. A body that cannot be read to
 * the end (the connection dropped mid-download) is not `null`: the call rejects with the read's
 * error, like a network failure. On a non-2xx response, the
 * error message is the first non-empty string of: a bare string body, the body's `error` field, the
 * `message` of an `error` object, the body's `message`, its `detail`, else the fallback
 * `"Request failed"`; `error.code` is the non-empty string `code` of an `error` object, else the
 * body's `code`, and is absent otherwise. `error.reason` and `error.fields` are the `reason` and
 * `fields` of an `error` object, when they have the right shape, and `error.details` is its
 * `details`, of any type, when present; `error.body` is the whole parsed body unless it is `null`
 * (not JSON, or JSON `null`). So a server answering `{ error }`, `{ code, message }`,
 * `{ error: { code, message } }` or `{ detail }` needs no wrapper of its own; non-string nested
 * fields are ignored. `responseError` from `@spy4x/platform/universal/errors` reads a body by the
 * same rule.
 *
 * Only a whole HTTP answer resolves. A network failure (no connection, DNS, CORS, an aborted
 * `signal`) still rejects with whatever `fetch` threw, a body cut off mid-download rejects with the
 * stream's error, and a request whose answer, body included, does not arrive within
 * `init.timeoutMs` (default {@link DEFAULT_TIMEOUT_MS}) rejects with the `TimeoutError`
 * `DOMException`, while the caller's own abort rejects with the caller's reason. A caller that must
 * not throw wraps the call in `try`/`catch`.
 *
 * @example
 * ```ts
 * interface User {
 *   name: string
 * }
 * const result = await apiFetch<User>("/api/me")
 * const greeting = result.ok ? `Hi, ${result.data.name}` : result.error.message
 * ```
 */
export async function apiFetch<T>(
  path: string,
  init: ApiFetchInit = {},
): Promise<ApiResult<T>> {
  const {
    headers: callerHeaders,
    body,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetch: send = globalThis.fetch,
    ...rest
  } = init
  if (timeoutMs > 0) {
    const timeout = AbortSignal.timeout(timeoutMs)
    rest.signal = rest.signal ? AbortSignal.any([rest.signal, timeout]) : timeout
  }
  const headers = new Headers()
  if (body === undefined || typeof body === "string") {
    headers.set("content-type", "application/json")
  }
  if (callerHeaders !== undefined) {
    for (const [name, value] of new Headers(callerHeaders)) {
      headers.set(name, value)
    }
  }

  const response = await send(path, {
    credentials: "include",
    ...rest,
    body,
    headers,
  })

  // A failed read (the download cut off, the timeout) rejects; only a failed parse means `null`.
  const text = await response.text()
  let data: unknown = null
  try {
    data = JSON.parse(text)
  } catch (_error) {
    data = null
  }

  if (!response.ok) {
    const { message, code, reason, fields, details } = errorBodyFields(data)
    const error: ApiError = { status: response.status, message: message ?? "Request failed" }
    if (code !== undefined) error.code = code
    if (reason !== undefined) error.reason = reason
    if (fields !== undefined) error.fields = fields
    if (details !== undefined) error.details = details
    if (data !== null) error.body = data
    return { ok: false, status: response.status, error }
  }
  return { ok: true, status: response.status, data: data as T }
}
