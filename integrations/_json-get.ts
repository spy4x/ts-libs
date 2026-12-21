/**
 * The JSON `GET` that the exchange-rate clients (`exchange-rates.ts`) and the security-price
 * client (`security-prices.ts`) share: one deadline for the headers and the body, a 256 KiB reply
 * cap, refused redirects, and failures whose message never holds a URL, a key or a reply body.
 *
 * Not an entry point: `deno.json` does not export it.
 *
 * @module
 */

import { BodyReadTimeoutError, readBoundedJson } from "@spy4x/net/bounded-body"
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  describeTransportError,
  isRequestTimeout,
  releaseResponseBody,
} from "./retry.ts"

/** The largest reply read, in bytes. */
export const MAX_REPLY_BYTES = 256 * 1024

/** An HTTP header value with no spaces and no control characters: printable ASCII only. */
export const HEADER_VALUE = /^[\x21-\x7E]+$/

/** The shape of a `YYYY-MM-DD` date; {@link isCalendarDate} also checks the day exists. */
export const DATE = /^\d{4}-\d{2}-\d{2}$/

/** Whether `date` is a real calendar date written `YYYY-MM-DD`. */
export const isCalendarDate = (date: unknown): date is string => {
  if (typeof date !== "string" || !DATE.test(date)) return false
  const time = Date.parse(`${date}T00:00:00Z`)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date
}

/** A failed call of a client whose error codes are `Code`. */
export interface Failed<Code extends string> {
  success: false
  output: null
  error: { source: string; code: Code; message: string; status?: number }
}

/** A failed result of `source`, with `status` only when the server answered with one. */
export const failure = <Code extends string>(
  source: string,
  code: Code,
  message: string,
  status?: number,
): Failed<Code> => ({
  success: false,
  output: null,
  error: { source, code, message, ...(status === undefined ? {} : { status }) },
})

/** An error status as `unauthorized` (401, 403), `rate-limited`, `unavailable` or `http-error`. */
export const statusFailure = (
  source: string,
  status: number,
): Failed<"unauthorized" | "rate-limited" | "unavailable" | "http-error"> =>
  failure(
    source,
    status === 401 || status === 403
      ? "unauthorized"
      : status === 429
      ? "rate-limited"
      : status >= 500
      ? "unavailable"
      : "http-error",
    `the server answered HTTP ${status}`,
    status,
  )

/** Where and how a client sends its requests. */
export interface Transport {
  /** The client's id, named in every failure. */
  source: string
  /** The `fetch` to call. */
  fetch: typeof fetch
  /** Per request, the headers and the body together. */
  timeoutMs: number
  /** Sent with every request, after `Accept`. */
  headers?: Record<string, string>
}

/** The failure codes {@link getJson} returns. */
export type TransportCode = "timeout" | "network-error" | "redirected" | "invalid-reply"

/** An answer {@link getJson} read: its status and its JSON body. */
export interface JsonReply {
  /** The HTTP status. */
  status: number
  /** The parsed body; `undefined` when an error status came with a body that is not JSON. */
  body: unknown
}

/**
 * The answer's status and JSON body, or the failure. On an error status, a body that is not JSON
 * reads as `undefined`, so the caller reports the status alone.
 */
export const getJson = async (
  transport: Transport,
  url: string,
): Promise<JsonReply | Failed<TransportCode>> => {
  const { source, timeoutMs } = transport
  const timedOut = () => failure(source, "timeout", `no reply within ${timeoutMs} ms`)
  // One deadline for the whole call: the body read gets what the fetch left of it.
  const deadline = Date.now() + timeoutMs
  const signal = AbortSignal.timeout(timeoutMs)
  let response: Response
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const reply = transport.fetch(url, {
      headers: { Accept: "application/json", ...transport.headers },
      redirect: "manual",
      signal,
    })
    // The fetch loses a race against the deadline, so one that ignores `signal` still ends.
    const expired = new Promise<"expired">((resolve) => {
      timer = setTimeout(() => resolve("expired"), timeoutMs)
    })
    const winner = await Promise.race([reply, expired])
    if (winner === "expired") {
      reply.then(releaseResponseBody).catch(() => {})
      return timedOut()
    }
    response = winner
  } catch (cause) {
    if (isRequestTimeout(cause)) return timedOut()
    return failure(source, "network-error", `request failed (${describeTransportError(cause)})`)
  } finally {
    clearTimeout(timer)
  }
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    await releaseResponseBody(response).catch(() => {})
    return failure(
      source,
      "redirected",
      "the server answered with a redirect, which is not followed",
    )
  }
  try {
    return {
      status: response.status,
      // The deadline ends a stalled body too, so no stall budget restarts per chunk.
      body: await readBoundedJson(response, {
        maxBytes: MAX_REPLY_BYTES,
        timeoutMs: 0,
        deadlineMs: deadline - Date.now(),
      }),
    }
  } catch (cause) {
    if (isRequestTimeout(cause) || cause instanceof BodyReadTimeoutError || signal.aborted) {
      return timedOut()
    }
    if (!response.ok) return { status: response.status, body: undefined }
    return failure(
      source,
      "invalid-reply",
      cause instanceof SyntaxError
        ? "the reply is not JSON"
        : `the reply could not be read (${describeTransportError(cause)})`,
    )
  }
}

/** Whether {@link getJson} failed rather than read an answer. */
export const isFailure = <Code extends string>(
  value: JsonReply | Failed<Code>,
): value is Failed<Code> => "success" in value

/** Checks `fetch` and `timeoutMs`, naming the option and never its value. */
export const transportOf = (
  name: string,
  source: string,
  options: { fetch?: typeof fetch; timeoutMs?: number },
): Transport => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError(`${name}: timeoutMs must be a positive number`)
  }
  if (options.fetch !== undefined && typeof options.fetch !== "function") {
    throw new TypeError(`${name}: fetch must be a function`)
  }
  const doFetch = options.fetch ?? ((input, init) => fetch(input, init))
  return { source, fetch: doFetch, timeoutMs }
}

/** Throws a `TypeError` naming `name` when `options` is not an object. */
export const checkOptions = (name: string, options: unknown): void => {
  if (typeof options !== "object" || options === null) {
    throw new TypeError(`${name}: expected an options object`)
  }
}
