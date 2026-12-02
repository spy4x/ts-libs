/**
 * Typed errors for request and response frames.
 *
 * The code set is closed on purpose: a client switches on it, so a server cannot invent a code the
 * client has never heard of. Anything a host cannot classify is `internal`, whose message is generic
 * so a thrown error's text never travels to a client by accident.
 *
 * @module
 */

import type { FieldErrors } from "@spy4x/validation"

/** Every error code a `server.error` frame may carry. Closed: adding one is a protocol change. */
export const REALTIME_ERROR_CODES = [
  "bad_request",
  "unauthorized",
  "forbidden",
  "not_found",
  "conflict",
  "rate_limited",
  "internal",
  "timeout",
] as const

/** One of {@link REALTIME_ERROR_CODES}. */
export type RealtimeErrorCode = typeof REALTIME_ERROR_CODES[number]

/** Whether an unknown value is one of the closed error codes. */
export function isRealtimeErrorCode(value: unknown): value is RealtimeErrorCode {
  return typeof value === "string" && (REALTIME_ERROR_CODES as readonly string[]).includes(value)
}

/**
 * The finer detail a refusal may carry beside its code, on the socket and over HTTP alike.
 *
 * A screen translates `reason ?? code`, and marks each field in `fields`. Both are optional, so a
 * peer that sends neither keeps working.
 */
export interface RealtimeRequestErrorOptions {
  /**
   * The host's own name for the refusal, finer than the closed code: `GROUP_NOT_FOUND` under
   * `not_found`, `quota_exceeded` under `forbidden`. Open, because it is the host's vocabulary.
   */
  reason?: string
  /** The fields a payload failed on, keyed by path, as `fieldErrors` from `@spy4x/validation` builds them. */
  fields?: FieldErrors
}

/**
 * The longest `reason` a frame or an HTTP error body may carry, in UTF-16 code units. Internal to
 * the package: the codec's schema and both readers use it.
 */
export const REASON_MAX_LENGTH = 128

/**
 * Whether a received `reason` may be kept: a string that is not empty and at most
 * {@link REASON_MAX_LENGTH} long. The socket and the HTTP reader drop any other, and keep the rest
 * of the error. Internal to the package.
 */
export function isReceivableReason(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value.length <= REASON_MAX_LENGTH
}

/**
 * The `reason` and `fields` of `options` that are set, and nothing else, so a frame or body built
 * by spreading it carries no `undefined` keys. An empty `reason` counts as unset, and a longer one
 * is cut to 128 characters without splitting a surrogate pair, so a long host reason never makes
 * the codec refuse the frame and answer `internal` instead.
 */
export function errorExtras(options: RealtimeRequestErrorOptions): RealtimeRequestErrorOptions {
  const reason = options.reason === undefined ? undefined : capReason(options.reason)
  return {
    ...(reason !== undefined ? { reason } : {}),
    ...(options.fields !== undefined ? { fields: options.fields } : {}),
  }
}

/** `reason` cut to {@link REASON_MAX_LENGTH}, never inside a surrogate pair; `undefined` when empty. */
function capReason(reason: string): string | undefined {
  if (reason === "") return undefined
  if (reason.length <= REASON_MAX_LENGTH) return reason
  const last = reason.charCodeAt(REASON_MAX_LENGTH - 1)
  const isHighSurrogate = last >= 0xd800 && last <= 0xdbff
  return reason.slice(0, isHighSurrogate ? REASON_MAX_LENGTH - 1 : REASON_MAX_LENGTH)
}

/**
 * A request that failed with a typed code.
 *
 * Two places raise it. A server-side dispatcher throws it to answer with a specific code (the
 * registry sends `{ code, message, details }` to the client). The client transport rejects a pending
 * call with it when the server answered `server.error`, and with code `timeout` when no answer came
 * in time. A dropped socket is *not* this error: the outcome of a request in flight is then unknown,
 * so it rejects with `ConnectionLostError` and the caller decides whether a retry is safe (a command
 * carrying an idempotency key always is).
 */
export class RealtimeRequestError extends Error {
  /** What kind of failure it is; a client switches on it. */
  readonly code: RealtimeErrorCode
  /** Structured, JSON-safe extra detail, such as validation issues. */
  readonly details: unknown
  /** See {@link RealtimeRequestErrorOptions.reason}. */
  readonly reason?: string
  /** See {@link RealtimeRequestErrorOptions.fields}. */
  readonly fields?: FieldErrors

  /** Makes the error; `message` is text a person may read. */
  constructor(
    code: RealtimeErrorCode,
    message: string,
    details?: unknown,
    options: RealtimeRequestErrorOptions = {},
  ) {
    super(message)
    this.name = "RealtimeRequestError"
    this.code = code
    this.details = details
    if (options.reason !== undefined) this.reason = options.reason
    if (options.fields !== undefined) this.fields = options.fields
  }
}

/**
 * What to tell the person about a failed request: the server's own message when it answered with
 * one, otherwise `fallback`.
 *
 * Only a {@link RealtimeRequestError} carries text that is meant for a person. Anything else that
 * a call can reject with, such as `ConnectionLostError` for a dropped socket or a bug's `TypeError`,
 * has a technical message, so the caller's `fallback` is shown in its place.
 *
 * @example
 * ```ts
 * import type { CallPort } from "@spy4x/realtime/calls"
 *
 * declare const calls: CallPort, input: { title: string }, formError: { value: string }
 *
 * try {
 *   await calls.command(`notes.create`, input)
 * } catch (cause) {
 *   formError.value = describeError(cause, `Could not create the note`)
 * }
 * ```
 *
 * @param error Whatever the failed call rejected with.
 * @param fallback The text for an error that is not a server answer.
 */
export function describeError(error: unknown, fallback: string): string {
  return error instanceof RealtimeRequestError ? error.message : fallback
}
