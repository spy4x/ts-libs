/**
 * The calls port: how a page asks the server to do something (`command`) or to answer something
 * (`query`), whatever carries the request.
 *
 * Three pieces fill and compose the port:
 *
 * - {@link createSocketCallPort} adapts a {@link ClientTransport}, so a call travels over the
 *   WebSocket while it is open.
 * - {@link createHttpCallPort} fills the port with `fetch`: `POST <baseUrl>/<name>`.
 * - {@link createComposedCallPort} prefers the socket while it is open and falls back to HTTP.
 *
 * Every module throws the same errors: {@link RealtimeRequestError} (the server answered with a
 * code) and {@link ConnectionLostError} (the server could not be reached, so the outcome is
 * unknown). {@link sendCommand} and {@link sendQuery} send a call again over any port when that
 * is worth it, a command with one idempotency key across every try.
 *
 * The wire contract of the HTTP module (the server half is `createCallHandler`):
 *
 * - Request: `POST <baseUrl>/<name>`, `Content-Type: application/json`, the body is the payload as
 *   JSON (no body at all when there is none), header `Idempotency-Key` on commands, header
 *   `X-Realtime-User` with the id of the user the page was started for.
 * - Success: every 2xx carries the JSON body `{ "result": <value> }`.
 * - Failure: a non-2xx with the JSON body
 *   `{ "error": { "code", "message", "details"?, "reason"?, "fields"? } }`, where `code` is one of
 *   {@link REALTIME_ERROR_CODES}, the same code the socket uses, and `reason` and `fields` are the
 *   finer detail of `RealtimeRequestErrorOptions`.
 *
 * A store should not know whether its calls travel over the socket or over HTTP. It takes a
 * `CallPort`: `command(name, payload, { idempotencyKey, signal?, timeoutMs? })` and
 * `query(name, payload, { signal?, timeoutMs? })`. Every module throws the same two errors:
 * `RealtimeRequestError` (the server answered; `code` is one of the closed set, `details`, `reason`
 * and `fields` are what the server sent) and `ConnectionLostError` (the server could not be reached, so a command may or
 * may not have run).
 *
 * | Piece                                                         | Does                                                                                             |
 * | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
 * | `createHttpCallPort({ baseUrl, userId, ... })`                | `POST <baseUrl>/<name>` with `fetch`. Always works.                                              |
 * | `createSocketCallPort(transport)`                             | Adapts a `ClientTransport`; `isAvailable()` is true while the socket is open.                    |
 * | `createComposedCallPort({ socket, http })`                    | Socket while it is open, HTTP otherwise and after a lost socket (see below).                     |
 * | `withUnauthorizedHook(port, hook)`                            | Calls `hook` once when a call is answered `unauthorized`. The HTTP port takes it as an option.   |
 * | `sendCommand`, `sendQuery`, `isRetryable`, `isUnknownOutcome` | Send a call again when the outcome is unknown: one idempotency key per command, waits that grow. |
 * | `isForeignAnswer(status, code)`                               | Whether a proxy, not the API, wrote an answer that is not `ok` (see below).                      |
 *
 * ## HTTP wire contract
 *
 * - Request: `POST <baseUrl>/<name>`, `Content-Type: application/json`, body = the payload as JSON
 *   (no body at all when there is none; the handler passes `undefined` to the operation, as the
 *   socket does), header `Idempotency-Key` on commands, header `X-Realtime-User` with the id of the
 *   user the page was started for. The name is one path segment (URL-encoded). The HTTP handler
 *   refuses a command without `Idempotency-Key` with `bad_request`, so a keyless command only works
 *   over the socket.
 * - Success: every 2xx carries `{ "result": <value> }`; `null` for an operation that returns nothing.
 * - Failure: a non-2xx with `{ "error": { "code", "message", "details"?, "reason"?, "fields"? } }`;
 *   `code` is the same string the socket uses. A `reason` or `fields` of the wrong shape, or a
 *   `reason` that is empty or over 128 characters, is dropped, as the socket drops it, and the code
 *   and message still arrive.
 * - `ConnectionLostError`: `fetch` failed, no answer within the call's or else the port's
 *   `timeoutMs` (default 15 s), a 5xx with no readable error body, a bare 404 or 429 (a proxy
 *   answers them while a container is replaced; a real not-found or rate limit of ours carries the
 *   error body), or a 2xx that is not `{ result }`.
 * - Any other 4xx with no readable error body gets the code of its status: 401 `unauthorized`, 403
 *   `forbidden`, 408 `timeout`, 409 `conflict`, else `bad_request`.
 *
 * ## An app with HTTP only
 *
 * ```ts
 * import { createHttpCallPort, sendCommand, sendQuery } from "@spy4x/realtime/calls"
 *
 * declare const session: { userId: string }
 * declare function signOut(): void
 *
 * const calls = createHttpCallPort({
 *   baseUrl: "/api/call",
 *   userId: session.userId, // the user this page was started for
 *   onUnauthorized: () => signOut(),
 * })
 *
 * const group = await sendCommand<{ id: string }>(calls, "group.create", { name: "Home" })
 * const list = await sendQuery<{ groups: unknown[] }>(calls, "group.list")
 * ```
 *
 * ## An app with both
 *
 * ```ts
 * import {
 *   createComposedCallPort,
 *   createHttpCallPort,
 *   createSocketCallPort,
 *   type SocketCallTransport,
 *   withUnauthorizedHook,
 * } from "@spy4x/realtime/calls"
 *
 * declare const session: { userId: string }, transport: SocketCallTransport
 * declare function signOut(): void
 *
 * const http = createHttpCallPort({ baseUrl: "/api/call", userId: session.userId })
 * const calls = withUnauthorizedHook(
 *   createComposedCallPort({ socket: createSocketCallPort(transport), http }),
 *   () => signOut(), // one hook for both modules
 * )
 * ```
 *
 * A socket call that fails with `ConnectionLostError` is sent again over HTTP with the same
 * idempotency key. A command without a key is not: the socket may have delivered it before it
 * dropped. A server answer (`unauthorized`, `conflict`, a socket `RequestTimeoutError`) is never
 * asked again over the other module; `sendCommand` decides whether to try again.
 *
 * `isForeignAnswer(status, code)` is the rule the HTTP module uses to tell a proxy's answer from the
 * API's: a status of 500 or more, a 404 or a 429 with no error code of the API's in the body (a
 * status below 400 is not covered and answers `false`). A page that reads
 * with plain `fetch` asks it before it treats a 404 as "this is gone", so a deploy does not delete a
 * saved copy.
 *
 * ### Waiting for the first open
 *
 * When a page starts, the socket is still opening, so its first calls would go over HTTP although the
 * socket is about to be there. The option `firstOpenWait` makes them wait for it:
 *
 * ```ts
 * import type { TimerClock } from "@spy4x/realtime"
 *
 * declare const socket: AvailableCallPort, http: CallPort
 * declare const firstOpen: Promise<void> | null, clock: TimerClock
 *
 * createComposedCallPort({
 *   socket,
 *   http,
 *   firstOpenWait: {
 *     // The promise of the first open, or null when it has ended (opened, closed or failed).
 *     pending: () => firstOpen,
 *     maxMs: 3_000, // optional; the default
 *     clock, // optional; a FakeClock in a test
 *   },
 * })
 * ```
 *
 * A call made while `pending()` returns a promise waits for it, then goes over the socket if it
 * opened and over HTTP if not. The bound is shared: it starts at the first call that waits, and all
 * calls made during the wait end together. Only the first open waits. Once the socket has been open,
 * has closed or failed, or the bound has passed, a call never waits again: a reconnecting socket
 * means HTTP at once. A call whose `signal` aborts stops waiting and rejects with the reason.
 * Without the option nothing changes.
 *
 * Three things to know. Once `pending()` has returned `null`, the port never waits again, so create
 * the port after the socket has started connecting, or return a promise from the start. A promise
 * that rejects counts as the end of the first open, but a `pending()` that throws rejects the call
 * that asked. The bound counts from the first call that waits, not from the port's creation.
 *
 * `sendCommand` makes one key per command and sends every try with it. Tries: `attempts` (default 4);
 * the wait before repeat `n` is `delayMs * 2 ** (n - 1)` (default 1 s), capped at `maxDelayMs` and
 * jittered by `backoffDelay`. Tried again: a lost connection, an answer that did not arrive in time,
 * and the server's `timeout`, `rate_limited` (it refused the call before running it) and `conflict`
 * with `details.code` `IN_PROGRESS`. Every other answer is final; `unauthorized` is never retried.
 *
 * ### A slow call
 *
 * Every port gives up on a call after its own timeout: 15 s by default over HTTP and over the
 * socket. A call that is slow by design, such as an AI answer, passes `timeoutMs`, which replaces
 * that timeout for this one call on the HTTP, socket and composed ports. `sendQuery` and
 * `sendCommand` pass it to every try; with `attempts: 1` the call is tried once:
 *
 * ```ts
 * declare const calls: CallPort
 *
 * await sendQuery(calls, "report.summary", { month: 3 }, { attempts: 1, timeoutMs: 150_000 })
 * ```
 *
 * @module
 */

import { type } from "arktype"
import { type FieldErrors, fieldErrorsSchema } from "@spy4x/validation"
import { isRecord } from "@spy4x/platform/universal/is-record"
import { uuidV7 } from "@spy4x/platform/universal/uuid"
import { retryDelay } from "./backoff.ts"
import {
  type CallOptions,
  type CommandOptions,
  ConnectionLostError,
  RequestTimeoutError,
  TransportStatus,
} from "./client-transport.ts"
import { createSystemClock, type TimerClock } from "./clock.ts"
import {
  isRealtimeErrorCode,
  isReceivableReason,
  type RealtimeErrorCode,
  RealtimeRequestError,
  type RealtimeRequestErrorOptions,
} from "./errors.ts"

/** Options for one {@link CallPort.query}. */
export interface CallPortOptions {
  /** Aborts the call. The call then rejects with the signal's reason, and is not retried. */
  signal?: AbortSignal
  /**
   * Milliseconds to wait for this call's answer, in place of the port's timeout (15 s by default)
   * for this call only. For a call that is slow by design, such as an AI answer or a large export;
   * every other call keeps the short timeout that notices a dead connection.
   */
  timeoutMs?: number
}

/** Options for one {@link CallPort.command}. */
export interface CallPortCommandOptions extends CallPortOptions {
  /**
   * Lets the server recognise a repeat of this command: it runs a command once per key and answers
   * a repeat with the first result. Send the same key on every try of one command.
   */
  idempotencyKey?: string
}

/**
 * The two calls a page makes. A store written against this port works over the socket, over HTTP
 * and over the composed port alike.
 */
export interface CallPort {
  /**
   * Asks the server to change something and resolves with its result. Rejects with
   * {@link RealtimeRequestError} (the server's answer) or {@link ConnectionLostError} (no answer:
   * the command may or may not have run).
   *
   * Pass an `idempotencyKey`: the HTTP handler refuses a command without one with `bad_request`,
   * so a keyless command only works over the socket.
   */
  command(name: string, payload?: unknown, options?: CallPortCommandOptions): Promise<unknown>
  /** Asks the server for data and resolves with the answer. Failures as {@link command}. */
  query(name: string, payload?: unknown, options?: CallPortOptions): Promise<unknown>
}

/** A {@link CallPort} that can say whether it can carry a call right now. */
export interface AvailableCallPort extends CallPort {
  /** Whether a call sent now has a connection to travel on. */
  isAvailable(): boolean
}

/**
 * Rejects with the signal's reason when it aborts first; otherwise passes `promise` through.
 * `onAbort` runs on that abort, so the caller can stop the work behind `promise` (a timer, say).
 */
function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort?: () => void,
): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) {
    promise.catch(() => {})
    onAbort?.()
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      onAbort?.()
      reject(signal.reason)
    }
    signal.addEventListener("abort", abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  })
}

/** The part of {@link ClientTransport} the socket port needs. */
export interface SocketCallTransport {
  /** Whether the socket is open, connecting or stopped. */
  readonly status: TransportStatus
  /** Sends a command over the socket and resolves with the server's answer. */
  command(name: string, payload?: unknown, options?: CommandOptions): Promise<unknown>
  /** Sends a query over the socket and resolves with the server's answer. */
  query(name: string, payload?: unknown, options?: CallOptions): Promise<unknown>
}

/**
 * Fills the port with a client transport. {@link AvailableCallPort.isAvailable} is true while the
 * socket is open. A call whose `signal` is already aborted is not sent and rejects with the
 * signal's reason; one aborted after sending rejects at once and drops the answer.
 */
export function createSocketCallPort(transport: SocketCallTransport): AvailableCallPort {
  return {
    isAvailable: () => transport.status === TransportStatus.Open,
    command: (name, payload, options = {}) => {
      if (options.signal?.aborted) return Promise.reject(options.signal.reason)
      return raceAbort(
        transport.command(name, payload, {
          ...(options.idempotencyKey === undefined
            ? {}
            : { idempotencyKey: options.idempotencyKey }),
          ...timeoutOf(options),
        }),
        options.signal,
      )
    },
    query: (name, payload, options = {}) => {
      if (options.signal?.aborted) return Promise.reject(options.signal.reason)
      return raceAbort(transport.query(name, payload, timeoutOf(options)), options.signal)
    },
  }
}

/** The call's own `timeoutMs` as an option to spread, or nothing when the caller set none. */
function timeoutOf({ timeoutMs }: CallPortOptions): CallPortOptions {
  return timeoutMs === undefined ? {} : { timeoutMs }
}

/** Options of {@link createHttpCallPort}. */
export interface HttpCallPortOptions {
  /** Where the calls go: a call named `note.create` is `POST <baseUrl>/note.create`. */
  baseUrl: string
  /** The id of the user the page was started for; sent with every call as `X-Realtime-User`. */
  userId: string
  /** Called once per call that the server answered with `unauthorized`. */
  onUnauthorized?: () => void
  /** Milliseconds to wait for an answer before giving up with `ConnectionLostError`. Default 15 s. */
  timeoutMs?: number
  /** Replaces `globalThis.fetch`, looked up at call time. Tests inject a fake. */
  fetch?: typeof fetch
  /** `fetch`'s `credentials`. Default `same-origin`: the session cookie goes to the same site. */
  credentials?: RequestCredentials
  /** Schedules `timeoutMs`. Defaults to the platform timers; a test passes a `FakeClock`. */
  clock?: TimerClock
}

const DEFAULT_HTTP_TIMEOUT_MS = 15_000

/**
 * Whether an answer that is not `ok` was written by something in front of the API, not by the API:
 * a status of 500 or more, a 404 or a 429, with no error code in the body. A proxy answers 502,
 * 503, 504 or a bare 404 while the API's container is replaced, and an API that answers
 * `{ error: { code, message } }` names a code for its own not-found, rate limit and failures.
 *
 * Treat such an answer as "out of reach", like a failed `fetch`: keep what the page holds and try
 * again later. {@link createHttpCallPort} does that with `ConnectionLostError`; a page that reads
 * with plain `fetch` asks this function, so both follow one rule for a 4xx and a 5xx. A status
 * below 400 is not covered: this answers `false`, and the port, which expects a result, treats a
 * redirect it is handed as a lost connection.
 *
 * `code` is a code you know to be your API's. Pass none for a body whose code is not on your list:
 * a proxy can answer JSON with a code of its own, and any code given here counts as the API's.
 *
 * @example
 * ```ts
 * function readOrKeep(response: Response, body: { error?: { code?: string } }, savedCopy: unknown) {
 *   if (!response.ok && isForeignAnswer(response.status, body.error?.code)) return savedCopy
 *   return body
 * }
 * ```
 */
export function isForeignAnswer(status: number, code?: string | null): boolean {
  if (code) return false
  return status >= 500 || status === 404 || status === 429
}

/**
 * The code a status stands for when the body names none. `undefined`: the status says nothing
 * about the server's answer ({@link isForeignAnswer}).
 */
function codeForStatus(status: number): RealtimeErrorCode | undefined {
  switch (status) {
    case 401:
      return "unauthorized"
    case 403:
      return "forbidden"
    case 408:
      return "timeout"
    case 409:
      return "conflict"
  }
  return status >= 400 && !isForeignAnswer(status) ? "bad_request" : undefined
}

/**
 * Reads the nested `{ error: { code, message, details?, reason?, fields? } }` body. `null` when it
 * is not one. A `reason` that is not a string, is empty or is over 128 characters, or `fields` of
 * another shape, is left out rather than failing the read, so the code and message still reach the
 * caller.
 */
function readErrorBody(body: unknown): RealtimeRequestError | null {
  if (!isRecord(body) || !isRecord(body.error)) return null
  const { code, message, details, reason, fields } = body.error
  if (!isRealtimeErrorCode(code)) return null
  const extras: RealtimeRequestErrorOptions = {}
  if (isReceivableReason(reason)) extras.reason = reason
  if (fields !== undefined && !(fieldErrorsSchema(fields) instanceof type.errors)) {
    extras.fields = fields as FieldErrors
  }
  return new RealtimeRequestError(
    code,
    typeof message === "string" ? message : code,
    details,
    extras,
  )
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return undefined
  }
}

/**
 * Fills the port with `fetch`: `POST <baseUrl>/<name>` with the payload as JSON. See the module
 * documentation for the wire contract.
 *
 * Failures: the server's `{ error: { code, message, details } }` becomes a
 * {@link RealtimeRequestError} with that code. A `fetch` that fails, a timeout, a 5xx without a
 * readable error body and a 2xx without a `{ result }` body (a proxy's page) are
 * {@link ConnectionLostError}: the outcome is unknown. A 4xx without a readable error body gets
 * the code its status stands for (401 `unauthorized`, 403 `forbidden`, 408 `timeout`,
 * 409 `conflict`, any other `bad_request`), except a bare 404 or 429, which a proxy answers while a
 * container is replaced and which are a {@link ConnectionLostError}. A call aborted by
 * its `signal` rejects with the signal's reason.
 */
export function createHttpCallPort(options: HttpCallPortOptions): CallPort {
  const baseUrl = options.baseUrl.replace(/\/+$/, "")
  const portTimeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS
  const clock = options.clock ?? createSystemClock()

  async function send(
    name: string,
    payload: unknown,
    extraHeaders: Record<string, string>,
    { signal, timeoutMs = portTimeoutMs }: CallPortOptions,
  ): Promise<unknown> {
    if (signal?.aborted) throw signal.reason
    // Before the timer and the `fetch` catch: a payload that cannot be encoded is no lost
    // connection, and retrying it would fail the same way.
    let json: string | undefined
    try {
      json = payload === undefined ? undefined : JSON.stringify(payload)
    } catch (error) {
      throw new RealtimeRequestError(
        "bad_request",
        error instanceof Error ? error.message : "the payload cannot be serialised",
      )
    }
    const controller = new AbortController()
    let timedOut = false
    const timer = clock.setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    const onAbort = () => controller.abort()
    signal?.addEventListener("abort", onAbort, { once: true })
    try {
      let response: Response
      try {
        response = await (options.fetch ?? globalThis.fetch)(
          `${baseUrl}/${encodeURIComponent(name)}`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Realtime-User": options.userId,
              ...extraHeaders,
            },
            body: json,
            credentials: options.credentials ?? "same-origin",
            signal: controller.signal,
          },
        )
      } catch (error) {
        if (signal?.aborted) throw signal.reason
        throw new ConnectionLostError(
          timedOut
            ? `no answer to ${name} within ${timeoutMs} ms`
            : `${name} could not be sent (${
              error instanceof Error ? error.message : "fetch failed"
            })`,
        )
      }
      let body: unknown
      try {
        body = await raceAbort(readJson(response), signal)
      } catch (error) {
        if (signal?.aborted) throw signal.reason
        throw error
      }
      if (timedOut) throw new ConnectionLostError(`no answer to ${name} within ${timeoutMs} ms`)
      if (response.ok) {
        if (isRecord(body) && "result" in body) return body.result
        throw new ConnectionLostError(`${name} was answered with something other than a result`)
      }
      const typed = readErrorBody(body)
      if (typed !== null) throw typed
      const code = codeForStatus(response.status)
      if (code === undefined) {
        throw new ConnectionLostError(`${name} failed with status ${response.status}`)
      }
      throw new RealtimeRequestError(code, `${name} failed with status ${response.status}`)
    } finally {
      clock.clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
    }
  }

  const port: CallPort = {
    command: (name, payload, callOptions = {}) =>
      send(
        name,
        payload,
        callOptions.idempotencyKey === undefined
          ? {}
          : { "Idempotency-Key": callOptions.idempotencyKey },
        callOptions,
      ),
    query: (name, payload, callOptions = {}) => send(name, payload, {}, callOptions),
  }
  return options.onUnauthorized === undefined
    ? port
    : withUnauthorizedHook(port, options.onUnauthorized)
}

/**
 * Wraps any port so that a call answered with `unauthorized` calls `onUnauthorized` once, then
 * rejects with the same error. It does not retry: {@link isRetryable} is false for the code. Use
 * it on a socket port, whose own module has no such hook; {@link createHttpCallPort} applies it
 * for you.
 */
export function withUnauthorizedHook<P extends CallPort>(port: P, onUnauthorized: () => void): P {
  const watch = async (call: () => Promise<unknown>): Promise<unknown> => {
    try {
      return await call()
    } catch (error) {
      if (error instanceof RealtimeRequestError && error.code === "unauthorized") onUnauthorized()
      throw error
    }
  }
  return {
    ...port,
    command: (name, payload, options) => watch(() => port.command(name, payload, options)),
    query: (name, payload, options) => watch(() => port.query(name, payload, options)),
  }
}

/** Default for {@link FirstOpenWait.maxMs}. */
const DEFAULT_FIRST_OPEN_WAIT_MS = 3_000

/**
 * Makes the first calls of a page wait for a socket that is still opening, so they travel over it
 * and not over HTTP beside it.
 */
export interface FirstOpenWait {
  /**
   * The promise of the socket's first open, or `null` when there is nothing to wait for. It
   * resolves when that first attempt has ended, whether the socket opened, closed or failed; a
   * rejection counts as the end too. Return `null` once the socket has opened or failed for the
   * first time: a reconnecting socket never makes a call wait.
   *
   * Once `pending()` has returned `null`, the port never waits again. So create the port after the
   * socket has started connecting, or return a promise from the start. A `pending()` that throws
   * rejects the call that asked.
   */
  pending(): Promise<void> | null
  /**
   * The longest the first calls wait together, counted from the first call that waits (not from the port's creation), in
   * milliseconds. Default 3 000. After it has passed, no call waits again.
   */
  maxMs?: number
  /** Schedules the bound. Defaults to the platform timers; a test passes a `FakeClock`. */
  clock?: TimerClock
}

/** Options of {@link createComposedCallPort}. */
export interface ComposedCallPortOptions {
  /** Preferred while {@link AvailableCallPort.isAvailable} says so. */
  socket: AvailableCallPort
  /** Used while the socket is not available, and when a socket call loses its connection. */
  http: CallPort
  /**
   * Lets a call made while the socket's first open is pending wait for it (see
   * {@link FirstOpenWait}), then use the socket if it opened and HTTP if not. Absent: a call made
   * while the socket is not open goes over HTTP at once.
   */
  firstOpenWait?: FirstOpenWait
}

/**
 * Prefers the socket while it is open and uses HTTP otherwise. A socket call that fails with
 * {@link ConnectionLostError} is sent again over HTTP, with the same idempotency key, when that is
 * safe: a query, or a command that carries a key. A command without a key is not sent again,
 * since the socket may have delivered it before it dropped.
 *
 * With `firstOpenWait`, the calls made while the first open is pending wait for it, at most
 * `maxMs` in all. A call whose `signal` aborts stops waiting at once and rejects with the reason.
 *
 * Any other error is the server's answer and is thrown as it is: an `unauthorized` or `conflict`
 * over the socket is not asked again over HTTP.
 */
export function createComposedCallPort(options: ComposedCallPortOptions): CallPort {
  const { socket, http, firstOpenWait } = options
  const clock = firstOpenWait?.clock ?? createSystemClock()
  // One wait, shared by every call made during it; once `gate` has resolved it costs no time.
  // `settled` ends all waiting for good: the socket was seen open, or `pending()` said `null`.
  let settled = false
  let gate: Promise<void> | null = null

  function waitForGate(pending: Promise<void>): Promise<void> {
    if (gate !== null) return gate
    gate = new Promise<void>((resolve) => {
      const timer = clock.setTimeout(resolve, firstOpenWait?.maxMs ?? DEFAULT_FIRST_OPEN_WAIT_MS)
      const end = () => {
        clock.clearTimeout(timer)
        resolve()
      }
      // A first open that rejects has ended too: never leave the rejection unhandled.
      pending.then(end, end)
    })
    return gate
  }

  /** Whether the socket should carry a call made now, waiting for its first open when pending. */
  async function useSocket(signal: AbortSignal | undefined): Promise<boolean> {
    if (socket.isAvailable()) {
      settled = true
      return true
    }
    if (settled) return false
    const pending = firstOpenWait?.pending() ?? null
    if (pending === null) {
      settled = true
      return false
    }
    await raceAbort(waitForGate(pending), signal)
    return socket.isAvailable()
  }

  return {
    async command(name, payload, callOptions = {}) {
      if (!await useSocket(callOptions.signal)) {
        return await http.command(name, payload, callOptions)
      }
      try {
        return await socket.command(name, payload, callOptions)
      } catch (error) {
        if (!(error instanceof ConnectionLostError) || callOptions.idempotencyKey === undefined) {
          throw error
        }
        return await http.command(name, payload, callOptions)
      }
    },
    async query(name, payload, callOptions = {}) {
      if (!await useSocket(callOptions.signal)) {
        return await http.query(name, payload, callOptions)
      }
      try {
        return await socket.query(name, payload, callOptions)
      } catch (error) {
        if (!(error instanceof ConnectionLostError)) throw error
        return await http.query(name, payload, callOptions)
      }
    },
  }
}

/** Options of {@link sendCommand} and {@link sendQuery}. */
export interface RetryOptions {
  /** Total tries, including the first. Default 4. */
  attempts?: number
  /** Wait before the first repeat, in milliseconds; each further wait doubles. Default 1 000. */
  delayMs?: number
  /** Ceiling of one wait, in milliseconds. Default 30 000. */
  maxDelayMs?: number
  /** Fraction of each wait that jitter may remove, in `[0, 1)`. Default 0.5. */
  jitterRatio?: number
  /** Uniform source in `[0, 1)` for the jitter. Injected so tests are deterministic. */
  random?: () => number
  /** Waits `ms`. Defaults to a timer that an abort of `signal` clears; a test passes a fake. */
  sleep?: (ms: number) => Promise<void>
  /** Makes the key a command is sent with; called once per command, never per try. */
  newKey?: () => string
  /** Aborts the call and any wait between tries. The call rejects with the signal's reason. */
  signal?: AbortSignal
  /** Milliseconds each try waits for its answer; see {@link CallPortOptions.timeoutMs}. */
  timeoutMs?: number
}

/** Waits `ms`; an abort of `signal` ends the wait at once and clears its timer. */
function cancellableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const elapsed = new Promise<void>((resolve) => timer = setTimeout(resolve, ms))
  return raceAbort(elapsed, signal, () => clearTimeout(timer))
}

const DEFAULT_ATTEMPTS = 4
const DEFAULT_DELAY_MS = 1_000
const DEFAULT_MAX_DELAY_MS = 30_000
const DEFAULT_JITTER_RATIO = 0.5

/**
 * Whether the outcome of a call is unknown or the server was busy, so trying again can help: the
 * answer did not arrive in time, the connection dropped, the server gave up (`timeout`), it
 * refused the call as `rate_limited` before running it, or it is still running the first try of
 * the same command.
 */
export function isRetryable(error: unknown): boolean {
  if (error instanceof RequestTimeoutError || error instanceof ConnectionLostError) return true
  if (error instanceof RealtimeRequestError) {
    if (error.code === "timeout" || error.code === "rate_limited") return true
    const details = error.details as { code?: unknown } | undefined
    return error.code === "conflict" && details?.code === "IN_PROGRESS"
  }
  return false
}

/**
 * Whether the outcome of a call is unknown: the network is down (`fetch` rejects with a
 * `TypeError`) or the call is {@link isRetryable}. A write is then kept and sent when the server is
 * reachable again. An answer from the server, such as "that group is gone", is final and is not
 * kept; an answer with an error status never rejects `fetch`.
 */
export function isUnknownOutcome(error: unknown): boolean {
  return error instanceof TypeError || isRetryable(error)
}

async function withRetry<T>(run: () => Promise<T>, options: RetryOptions): Promise<T> {
  const attempts = options.attempts ?? DEFAULT_ATTEMPTS
  const { signal, sleep } = options
  const wait = (ms: number) =>
    sleep === undefined ? cancellableSleep(ms, signal) : raceAbort(sleep(ms), signal)
  for (let attempt = 1;; attempt++) {
    try {
      return await run()
    } catch (error) {
      if (attempt >= attempts || !isRetryable(error) || signal?.aborted) throw error
      await wait(retryDelay({
        attempt: attempt - 1,
        baseMs: options.delayMs ?? DEFAULT_DELAY_MS,
        maxMs: options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS,
        jitterRatio: options.jitterRatio ?? DEFAULT_JITTER_RATIO,
        random: options.random,
      }))
    }
  }
}

/**
 * Sends a command with a fresh idempotency key and, when the outcome is unknown, sends it again
 * with the same key. The server runs a command once per key and answers a repeat with the first
 * result, so a repeat cannot do the work twice. Waits between tries grow from `delayMs` through
 * `backoffDelay`.
 */
export function sendCommand<T>(
  port: CallPort,
  name: string,
  payload: unknown,
  options: RetryOptions = {},
): Promise<T> {
  const idempotencyKey = (options.newKey ?? uuidV7)()
  return withRetry(
    async () =>
      await port.command(name, payload, {
        idempotencyKey,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...timeoutOf(options),
      }) as T,
    options,
  )
}

/** Sends a query, trying again when the connection is down or the answer is late. */
export function sendQuery<T>(
  port: CallPort,
  name: string,
  payload?: unknown,
  options: RetryOptions = {},
): Promise<T> {
  return withRetry(
    async () =>
      await port.query(name, payload, {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...timeoutOf(options),
      }) as T,
    options,
  )
}
