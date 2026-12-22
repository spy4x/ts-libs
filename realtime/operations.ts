/**
 * One table of named operations, served by two adapters: the socket and plain HTTP.
 *
 * An app lists what it can do once, as `{ "note.create": { kind: "command", handle } }`. The socket
 * adapter ({@link createOperationDispatcher}, given to `ConnectionRegistry.onRequest`) and the HTTP
 * adapter ({@link createCallHandler}, `POST <base>/<name>`) read the same object, so a command is
 * reachable with or without a socket and the two cannot drift.
 *
 * Both adapters apply the same gate, in the same order, before `handle` runs:
 *
 * 1. the caller is authenticated by the host's own function (the adapters read no cookie);
 * 2. the call is bound to the user the page believes it is ({@link isBoundToUser});
 * 3. the name is an operation of the table, of the kind asked for;
 * 4. a command carries an idempotency key.
 *
 * Errors use the socket's closed code set (`errors.ts`). Anything a handler throws that is not a
 * {@link RealtimeRequestError} is answered `internal` with a generic message, so an exception's text
 * never reaches a client.
 *
 * Server-side and web-standard: `Request` in, `Response` out, no framework, no `Deno.*`.
 *
 * An app lists what it can do once, in one table, and two adapters serve it: the socket and plain
 * HTTP. A command is then reachable with or without a socket, and the two ways in cannot drift.
 *
 * ```ts
 * import {
 *   createCallHandler,
 *   createOperationDispatcher,
 *   type Operations,
 *   RealtimeRequestError,
 * } from "@spy4x/realtime"
 *
 * // The app's own actor, buses, messages, parsers and errors.
 * interface Actor {
 *   userId: string
 * }
 * declare const commandBus: { dispatch(message: object, options?: object): Promise<unknown> }
 * declare const queryBus: { dispatch(message: object): Promise<unknown> }
 * declare class CreateNote {
 *   constructor(actor: Actor, note: { title: string }, idempotencyKey: string | undefined)
 * }
 * declare class ListNotes {
 *   constructor(actor: Actor, filter: { tag?: string })
 * }
 * declare class NoteNotFound extends Error {}
 * declare function parseNote(payload: unknown): { title: string }
 * declare function parseFilter(payload: unknown): { tag?: string }
 *
 * const operations: Operations<Actor> = {
 *   "note.create": {
 *     kind: "command",
 *     // Validate the payload and authorize the actor here: neither adapter knows what a name means.
 *     handle: ({ actor, payload, idempotencyKey, signal }) =>
 *       commandBus.dispatch(new CreateNote(actor, parseNote(payload), idempotencyKey), { signal }),
 *   },
 *   "note.list": {
 *     kind: "query",
 *     handle: ({ actor, payload }) => queryBus.dispatch(new ListNotes(actor, parseFilter(payload))),
 *   },
 * }
 *
 * // Turns the app's own errors into typed ones. Anything it returns `null` for is `internal`.
 * const mapError = (error: unknown) =>
 *   error instanceof NoteNotFound ? new RealtimeRequestError("not_found", error.message) : null
 * ```
 *
 * Mounted in Hono, beside the socket:
 *
 * ```ts
 * import type { ConnectionRegistry, OperationErrorMapper, Operations } from "@spy4x/realtime"
 * import { Hono } from "hono"
 *
 * interface Actor {
 *   userId: string
 * }
 * interface Session {
 *   userId: string
 * }
 * declare const operations: Operations<Actor>, mapError: OperationErrorMapper
 * declare const registry: ConnectionRegistry, logger: Pick<Console, "error">
 * declare function readSession(request: Request): Promise<Session | null>
 * declare function readSessionOfSocket(socketId: string): Promise<Session | null>
 * declare function actorFromSession(session: Session | null): Actor | null
 *
 * const app = new Hono()
 * const call = createCallHandler(operations, {
 *   basePath: "/api/call",
 *   // The handler reads no cookie and checks no `Origin`: the app's session gate does.
 *   authenticate: async (request) => actorFromSession(await readSession(request)),
 *   userIdOf: (actor) => actor.userId,
 *   mapError,
 *   onError: (error, { name, requestId }) => logger.error("call failed", { name, requestId, error }),
 * })
 * // After the middleware every REST route has: the session gate and the `Origin` check.
 * app.post("/api/call/:name", (c) => call(c.req.raw))
 *
 * registry.onRequest(
 *   createOperationDispatcher(operations, {
 *     // Read the session again for every request, so a revoked one stops at once.
 *     authenticate: async ({ socketId }) => actorFromSession(await readSessionOfSocket(socketId)),
 *     userIdOf: (actor) => actor.userId,
 *     mapError,
 *   }),
 * )
 * ```
 *
 * Both adapters pass a call through the same gate, in this order, and `handle` runs only after all
 * four steps:
 *
 * 1. `authenticate` returned an actor. `null` is answered `unauthorized`.
 * 2. The call is bound to that actor's user (below). Otherwise `unauthorized`.
 * 3. The name is an operation of the table. Over the socket it must also be of the frame's kind.
 *    Otherwise `not_found`. Names every object inherits (`constructor`, `__proto__`) are not
 *    operations.
 * 4. A command carries an idempotency key of 1 to 256 characters. Otherwise `bad_request`.
 *
 * Authentication comes first, so a caller who is nobody learns nothing about which names exist.
 *
 * ## A call is bound to one user
 *
 * A cookie can change under a running page: another tab signs out and someone else signs in. So the
 * page sends the id of the user it was started for in the `X-Realtime-User` header, and
 * `createCallHandler` refuses a call whose session belongs to anyone else. Over the socket the
 * registry already knows which user a socket was attached for, and `createOperationDispatcher`
 * compares the actor with that.
 *
 * The check is exported for an app's list routes and its socket handshake:
 *
 * ```ts
 * import { isBoundToUser, REALTIME_USER_HEADER } from "@spy4x/realtime"
 *
 * function boundOrRefused(request: Request, session: { userId: string }): Response | null {
 *   if (!isBoundToUser(request.headers.get(REALTIME_USER_HEADER), session.userId)) {
 *     return new Response(null, { status: 401 })
 *   }
 *   return null
 * }
 * ```
 *
 * It fails closed: no id, an empty one, one over 128 characters, or `"07"` for user `7` is refused.
 *
 * ## The HTTP wire
 *
 * `POST <basePath>/<name>` with `Content-Type: application/json`. The body is the payload. An empty
 * body is a call with no payload: the operation gets `undefined`, the same as over the socket. A body
 * of only whitespace is not empty and not JSON, so it is refused. `Idempotency-Key` is required on a command and ignored on a query.
 * `X-Realtime-User` is required on every call.
 *
 * Success is `200` with `{ "result": <value> }`, always with the `result` key. An operation that
 * returns nothing, or something JSON has no value for, answers `"result": null`. Failure is `{ "error": { "code", "message", "details"?, "reason"?, "fields"? } }`, where `code` is the
 * socket's code and the status follows from it (`CALL_ERROR_STATUS`). `reason` is the host's finer name
 * for the refusal (`GROUP_NOT_FOUND`, `quota_exceeded`) and `fields` maps each failed field's path to
 * `{ code, values? }`; the socket's `server.error` frame carries the same two keys, and a screen
 * translates `reason ?? code`:
 *
 * | Code           | Status | When                                                                |
 * | -------------- | ------ | ------------------------------------------------------------------- |
 * | `bad_request`  | 400    | no idempotency key on a command, a body that is not valid JSON      |
 * | `bad_request`  | 405    | a method other than `POST` (with `Allow: POST`)                     |
 * | `bad_request`  | 408    | a body that stops arriving (`bodyTimeoutMs`, 10 seconds by default) |
 * | `bad_request`  | 413    | a body over the cap (`maxBodyBytes`, 64 KiB by default)             |
 * | `bad_request`  | 415    | a `Content-Type` that is not `application/json`                     |
 * | `unauthorized` | 401    | nobody is signed in, or the session belongs to another user         |
 * | `forbidden`    | 403    | thrown by an operation                                              |
 * | `not_found`    | 404    | an unknown name, or a path that is not one name under the base path |
 * | `conflict`     | 409    | thrown by an operation                                              |
 * | `rate_limited` | 429    | thrown by an operation                                              |
 * | `internal`     | 500    | anything unexpected; the message is always `internal error`         |
 * | `timeout`      | 504    | thrown by an operation, or a call that outlasts `handlerTimeoutMs`  |
 *
 * The body is read only after the call passed the gate, so a refused caller costs no parsing. The
 * handler never throws: every failure is a JSON answer, sent with `Cache-Control: no-store`.
 *
 * An error that is not a `RealtimeRequestError`, and that `mapError` does not know, is answered
 * `internal` with a generic message and handed to `onError` (HTTP) or the registry's
 * `onRequestError` (socket). The same holds for a `RealtimeRequestError` whose code is `internal` or
 * is not one of the socket's codes, and for an error `authenticate` throws: the message and details
 * stay on the server.
 *
 * A call lasts as long as the operation, until the caller goes away (`signal`), or, when
 * `handlerTimeoutMs` is set, until that timeout aborts `signal` and answers `timeout`. The handler
 * does no rate limiting; put the app's limiter in front.
 *
 * ## Checking a payload
 *
 * `parsePayload(schema, payload)` checks a socket payload with an arktype schema, the one the REST
 * route checks the same body with, and returns the parsed value. A mismatch throws
 * `RealtimeRequestError("bad_request", summary)` with arktype's English summary, minus the
 * submitted value, as the message and each failed field in `fields` (`redactIssues` from
 * `@spy4x/validation`: keys cut, at most 20 fields). `expectNoPayload(payload)` throws the same
 * for a request that takes none and was sent one.
 *
 * @module
 */

import {
  BodyReadTimeoutError,
  PayloadTooLargeError,
  readBoundedText,
} from "@spy4x/net/bounded-body"

import type { Type } from "arktype"
import { isArkErrors, redactIssues } from "@spy4x/validation"
import { uuidV7 } from "@spy4x/platform/universal/uuid"

import {
  errorExtras,
  isRealtimeErrorCode,
  type RealtimeErrorCode,
  RealtimeRequestError,
  type RealtimeRequestErrorOptions,
} from "./errors.ts"
import type { RequestContext, RequestDispatcher } from "./registry.ts"
import { createSystemClock, type TimerClock, type TimerHandle } from "./clock.ts"
import { callListener } from "./listener-guard.ts"

/** The header that carries the id of the user the page was started for. */
export const REALTIME_USER_HEADER = "X-Realtime-User"

/** The header that carries a command's idempotency key. */
export const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key"

/** The default cap on a call's body, the same as the socket's default frame cap. */
export const DEFAULT_MAX_CALL_BYTES: number = 64 * 1024

// The same bound the socket's codec puts on a frame's `idempotencyKey`.
const MAX_IDEMPOTENCY_KEY_LENGTH = 256
const MAX_USER_ID_LENGTH = 128

const GENERIC_MESSAGE = "internal error"

/** What an operation is given for one call, whichever adapter received it. */
export interface OperationCall<TActor> {
  /** Who is calling, as the host's `authenticate` built it for this call. */
  actor: TActor
  /** The socket frame's id, or an id the HTTP adapter generated. For logs and correlation. */
  requestId: string
  /** Unvalidated: the operation parses it with its own schema. */
  payload: unknown
  /** Present on every command: both adapters refuse a command without one. */
  idempotencyKey?: string
  /** Aborted when the caller goes away; stop work that can be stopped. */
  signal: AbortSignal
}

/** One named operation. It validates its own payload and authorizes the actor itself. */
export interface Operation<TActor> {
  /** A command changes state and needs an idempotency key; a query only reads. */
  kind: "command" | "query"
  /** Runs one call and returns the answer, which goes to the client as JSON. */
  handle(call: OperationCall<TActor>): unknown | Promise<unknown>
}

/** The operations an app serves, by name (`note.create`). Both adapters take this object. */
export type Operations<TActor> = Readonly<Record<string, Operation<TActor>>>

/**
 * Turns an error a handler threw into the typed error the client sees, or `null` for one the client
 * must not be told about.
 */
export type OperationErrorMapper = (error: unknown) => RealtimeRequestError | null

/**
 * Whether a call is bound to the authenticated user.
 *
 * A cookie can change under a running page: another tab signs out and someone else signs in. So a
 * page sends the id of the user it was started for ({@link REALTIME_USER_HEADER}), and the server
 * refuses a call whose session belongs to anyone else. Use it on list routes and in the socket
 * handshake too:
 *
 * ```ts
 * function refuseOtherUser(request: Request, session: { userId: string }): Response | null {
 *   if (!isBoundToUser(request.headers.get(REALTIME_USER_HEADER), session.userId)) {
 *     return new Response(null, { status: 401 })
 *   }
 *   return null
 * }
 * ```
 *
 * It fails closed: a missing, empty or over-long claim is refused, and so is an authenticated id
 * that is empty or not a safe integer. The comparison is exact, so `"07"` is not user `7`.
 *
 * @param claimed The id the caller sent, as text. `null` or `undefined` when it sent none.
 * @param userId The id of the user the session really belongs to.
 */
export function isBoundToUser(
  claimed: string | null | undefined,
  userId: string | number,
): boolean {
  if (typeof claimed !== "string" || claimed.length > MAX_USER_ID_LENGTH) return false
  if (typeof userId === "number") return Number.isSafeInteger(userId) && String(userId) === claimed
  return typeof userId === "string" && userId.length > 0 && userId === claimed
}

/** The HTTP status {@link createCallHandler} answers with for each error code. */
export const CALL_ERROR_STATUS: Readonly<Record<RealtimeErrorCode, number>> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
  internal: 500,
  timeout: 504,
}

/** What the gate needs to know about a call before the operation may run. */
interface GateInput<TActor> {
  operations: Operations<TActor>
  /** `null` when the host could not authenticate the caller. */
  actor: TActor | null
  userIdOf(actor: TActor): string | number
  claimedUserId: string | null | undefined
  name: string
  /** The kind the caller asked for. HTTP does not send one, so the table's kind decides. */
  kind?: "command" | "query"
  idempotencyKey: string | null | undefined
}

interface GateOutput<TActor> {
  operation: Operation<TActor>
  actor: TActor
  idempotencyKey?: string
}

/**
 * The one gate both adapters pass a call through. It throws the refusal, so neither adapter can
 * reach an operation by forgetting a step.
 *
 * Authentication and the user binding come first, so a caller who is nobody, or somebody else,
 * learns nothing about which names exist.
 */
function admit<TActor>(input: GateInput<TActor>): GateOutput<TActor> {
  const { actor } = input
  if (actor === null || actor === undefined) {
    throw new RealtimeRequestError("unauthorized", "not signed in")
  }
  const claimed = input.claimedUserId
  if (claimed === null || claimed === undefined || claimed === "") {
    throw new RealtimeRequestError("unauthorized", "the call does not say which user it is for")
  }
  if (!isBoundToUser(claimed, input.userIdOf(actor))) {
    throw new RealtimeRequestError("unauthorized", "the session belongs to another user")
  }
  // An own-property read: `constructor` and `__proto__` are not operations.
  const operation = Object.hasOwn(input.operations, input.name)
    ? input.operations[input.name]
    : undefined
  const kindMatches = input.kind === undefined || operation?.kind === input.kind
  if (
    operation === undefined || !kindMatches || typeof operation.handle !== "function" ||
    (operation.kind !== "command" && operation.kind !== "query")
  ) {
    throw new RealtimeRequestError("not_found", `unknown ${input.kind ?? "operation"}`)
  }
  if (operation.kind !== "command") return { operation, actor }
  const key = input.idempotencyKey
  if (typeof key !== "string" || key.length < 1) {
    throw new RealtimeRequestError("bad_request", "a command needs an idempotency key")
  }
  if (key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new RealtimeRequestError("bad_request", "the idempotency key is too long")
  }
  return { operation, actor, idempotencyKey: key }
}

/**
 * The typed error a client may read for a thrown value, or `null` when it must see only the generic
 * `internal` answer. An error that names itself `internal` is treated as unexpected too: its message
 * and details stay on the server.
 */
function toClientError(
  error: unknown,
  mapError: OperationErrorMapper | undefined,
): RealtimeRequestError | null {
  let mapped: RealtimeRequestError | null = null
  if (error instanceof RealtimeRequestError) mapped = error
  else if (mapError) {
    try {
      mapped = mapError(error)
    } catch {
      mapped = null
    }
  }
  if (!(mapped instanceof RealtimeRequestError)) return null
  // A code outside the closed set (a cast, a mapper written in JavaScript) is a server bug.
  if (!isRealtimeErrorCode(mapped.code) || mapped.code === "internal") return null
  return mapped
}

/** Options of {@link createOperationDispatcher}. */
export interface OperationDispatcherOptions<TActor> {
  /**
   * The actor for this request, from the session as it is now, or `null` when the session may no
   * longer act. Called for every request, so a revoked session stops at once.
   */
  authenticate(context: RequestContext): TActor | null | Promise<TActor | null>
  /** The id of the user an actor is. Compared with the user the socket was attached for. */
  userIdOf(actor: TActor): string | number
  /** Turns the app's own errors into typed ones. Anything it returns `null` for is `internal`. */
  mapError?: OperationErrorMapper
}

/**
 * The socket adapter: a dispatcher for `ConnectionRegistry.onRequest` that serves an
 * {@link Operations} table.
 *
 * The user binding here is the socket's own: the registry remembers which user a socket was attached
 * for (`context.userId`), and a request whose session now belongs to anyone else is refused
 * `unauthorized`, exactly as the HTTP adapter refuses a wrong {@link REALTIME_USER_HEADER}.
 *
 * An unexpected error is rethrown, so the registry answers `internal` with its generic message and
 * reports the error to `onRequestError`.
 */
export function createOperationDispatcher<TActor>(
  operations: Operations<TActor>,
  options: OperationDispatcherOptions<TActor>,
): RequestDispatcher {
  return async (context) => {
    // One `try` over authentication, the gate and the operation: whatever throws, only a typed
    // error of a known code other than `internal` reaches the client as it is.
    try {
      const admitted = admit({
        operations,
        actor: await options.authenticate(context),
        userIdOf: options.userIdOf,
        claimedUserId: context.userId,
        name: context.name,
        kind: context.kind,
        idempotencyKey: context.idempotencyKey,
      })
      return await admitted.operation.handle({
        actor: admitted.actor,
        requestId: context.requestId,
        payload: context.payload,
        ...(admitted.idempotencyKey !== undefined
          ? { idempotencyKey: admitted.idempotencyKey }
          : {}),
        signal: context.signal,
      })
    } catch (error) {
      // Anything the client must not read is rethrown as it is: the registry answers it `internal`
      // and hands it to `onRequestError`.
      throw toClientError(error, options.mapError) ?? error
    }
  }
}

/** What {@link CallHandlerOptions.onError} is told about the call that failed. */
export interface CallErrorContext {
  /** The operation name from the path, or `null` when the call failed before a name was read. */
  name: string | null
  /** The id the HTTP adapter generated for the call, for logs. */
  requestId: string
}

/** Options of {@link createCallHandler}. */
export interface CallHandlerOptions<TActor> {
  /** The path the handler is mounted at, such as `/api/call`. A call is `POST <basePath>/<name>`. */
  basePath: string
  /**
   * The actor for this request, or `null` when nobody is signed in. The handler reads no cookie and
   * checks no `Origin` itself: the app's session gate and origin check live here or in front. It
   * must not read the request's body: the handler reads it afterwards, once the call is admitted.
   */
  authenticate(request: Request): TActor | null | Promise<TActor | null>
  /** The id of the user an actor is. Compared with the {@link REALTIME_USER_HEADER} header. */
  userIdOf(actor: TActor): string | number
  /** Turns the app's own errors into typed ones. Anything it returns `null` for is `internal`. */
  mapError?: OperationErrorMapper
  /**
   * Called with every failure the handler hides from the client. Log it here. That includes an
   * operation that fails after `handlerTimeoutMs` has answered the call `timeout`, unless it fails
   * with a typed error. When this hook throws or rejects, that is logged with `console.error` and
   * the call is still answered.
   */
  onError?(error: unknown, context: CallErrorContext): void
  /** The body cap in bytes. Defaults to {@link DEFAULT_MAX_CALL_BYTES}. */
  maxBodyBytes?: number
  /** The longest wait for the next piece of a body, in ms. Defaults to 10 seconds. */
  bodyTimeoutMs?: number
  /**
   * The longest an operation may take to answer, in ms. When it has not answered by then, its
   * `signal` is aborted and the call is answered `timeout` (504); a later result is dropped, and a
   * later failure goes to `onError` as above. Unset, an operation may take as long as the caller
   * stays.
   */
  handlerTimeoutMs?: number
  /** Schedules `handlerTimeoutMs`. Defaults to the platform timers; a test passes a `FakeClock`. */
  clock?: TimerClock
}

/** A web-standard request handler: mount it in Hono with `(c) => handler(c.req.raw)`. */
export type CallHandler = (request: Request) => Promise<Response>

const RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
}

function respond(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { ...RESPONSE_HEADERS, ...headers } })
}

const INTERNAL_BODY = JSON.stringify({ error: { code: "internal", message: GENERIC_MESSAGE } })

function refuse(
  code: RealtimeErrorCode,
  message: string,
  details?: unknown,
  status: number = CALL_ERROR_STATUS[code],
  headers?: Record<string, string>,
  extras: RealtimeRequestErrorOptions = {},
): Response {
  let body: string
  try {
    body = JSON.stringify({
      error: {
        code,
        message,
        ...(details !== undefined ? { details } : {}),
        ...errorExtras(extras),
      },
    })
  } catch {
    // Details that cannot be encoded (a `BigInt`, a cycle) must not become an unanswered call.
    return respond(CALL_ERROR_STATUS.internal, INTERNAL_BODY)
  }
  return respond(status, body, headers)
}

/** Whether a `Content-Type` value is `application/json`, with or without parameters. */
function isJsonContentType(value: string | null): boolean {
  if (value === null) return false
  return value.split(";")[0].trim().toLowerCase() === "application/json"
}

/**
 * The operation name in a request's path: what follows `<basePath>/`, decoded. `null` when the path
 * is not under the base path or is badly encoded. A path with a further segment is a name with a
 * `/` in it, which is unknown unless the table has it.
 */
function readOperationName(url: string, basePath: string): string | null {
  const prefix = `${basePath}/`
  try {
    const { pathname } = new URL(url)
    return pathname.startsWith(prefix) ? decodeURIComponent(pathname.slice(prefix.length)) : null
  } catch {
    return null
  }
}

/**
 * Runs `work` with `outer` as its signal, or, when `timeoutMs` is set, with a signal that also
 * aborts once `timeoutMs` has passed. Then it throws a `timeout` error without waiting for `work`,
 * and a later failure of `work` goes to `onLate`, since nobody is left to answer. The timer is
 * cleared on every path.
 */
async function withDeadline<T>(
  work: (signal: AbortSignal) => T | Promise<T>,
  outer: AbortSignal,
  timeoutMs: number | undefined,
  clock: TimerClock,
  onLate: (error: unknown) => void,
): Promise<T> {
  if (timeoutMs === undefined) return await work(outer)
  const deadline = new AbortController()
  let timer: TimerHandle | undefined
  const expired = new Promise<never>((_resolve, reject) => {
    timer = clock.setTimeout(() => {
      const error = new RealtimeRequestError("timeout", "the operation took too long")
      deadline.abort(error)
      reject(error)
    }, timeoutMs)
  })
  const running = (async () => await work(AbortSignal.any([outer, deadline.signal])))()
  running.catch((error) => {
    if (deadline.signal.aborted) onLate(error)
  })
  try {
    return await Promise.race([running, expired])
  } finally {
    if (timer !== undefined) clock.clearTimeout(timer)
  }
}

/**
 * The HTTP adapter: answers `POST <basePath>/<name>` from an {@link Operations} table.
 *
 * The wire contract, shared with the client's HTTP calls module:
 *
 * - the body is the payload as JSON (`Content-Type: application/json`); an empty body is a call
 *   with no payload, and the operation gets `undefined`, as over the socket. A body of only
 *   whitespace is not empty and not JSON, so it is refused;
 * - `Idempotency-Key` is required on a command and ignored on a query;
 * - {@link REALTIME_USER_HEADER} is required on every call;
 * - success is `200` with `{ "result": <value> }`, always with the key: `null` when the operation
 *   returned nothing or something JSON has no value for;
 * - failure is `{ "error": { "code", "message", "details"?, "reason"?, "fields"? } }` with the
 *   socket's code and the status in {@link CALL_ERROR_STATUS}. Three refusals use a more exact status with the code
 *   `bad_request`: `405` for a method that is not `POST`, `413` for a body over the cap and `415`
 *   for a body that is not declared as JSON; a body that stalls is `408`. An operation that
 *   outlasts `handlerTimeoutMs` is `timeout` (`504`).
 *
 * Nothing reaches `handle` before authentication and the user-binding check pass, and the body is
 * not read before the call is admitted, so a caller who is refused costs no parsing.
 *
 * The handler never throws and never rejects: every failure is a JSON answer.
 *
 * @throws `RangeError` at creation when `maxBodyBytes` or `handlerTimeoutMs` is not a positive
 * finite number or `basePath` does not start with `/`.
 */
export function createCallHandler<TActor>(
  operations: Operations<TActor>,
  options: CallHandlerOptions<TActor>,
): CallHandler {
  const maxBytes = options.maxBodyBytes ?? DEFAULT_MAX_CALL_BYTES
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new RangeError("maxBodyBytes must be a positive finite number")
  }
  if (!options.basePath.startsWith("/")) throw new RangeError("basePath must start with /")
  const basePath = options.basePath.replace(/\/+$/, "")
  const bodyOptions = {
    maxBytes,
    ...(options.bodyTimeoutMs !== undefined ? { timeoutMs: options.bodyTimeoutMs } : {}),
  }
  const { handlerTimeoutMs } = options
  if (
    handlerTimeoutMs !== undefined && (!Number.isFinite(handlerTimeoutMs) || handlerTimeoutMs <= 0)
  ) {
    throw new RangeError("handlerTimeoutMs must be a positive finite number")
  }
  const clock = options.clock ?? createSystemClock()

  // A failing error hook must not leave the call unanswered.
  const tell = (error: unknown, context: CallErrorContext) => {
    if (options.onError) callListener(`the call handler onError`, options.onError, error, context)
  }

  const report = (error: unknown, context: CallErrorContext): Response => {
    tell(error, context)
    return respond(CALL_ERROR_STATUS.internal, INTERNAL_BODY)
  }

  const answerThrown = (error: unknown, context: CallErrorContext): Response => {
    const typed = toClientError(error, options.mapError)
    return typed
      ? refuse(typed.code, typed.message, typed.details, undefined, undefined, typed)
      : report(error, context)
  }

  return async (request) => {
    const requestId = uuidV7()
    let name: string | null = null
    try {
      if (request.method !== "POST") {
        return refuse("bad_request", "a call is a POST", undefined, 405, { Allow: "POST" })
      }
      name = readOperationName(request.url, basePath)
      if (name === null) return refuse("not_found", "unknown operation")
      if (!isJsonContentType(request.headers.get("Content-Type"))) {
        return refuse("bad_request", "the body must be application/json", undefined, 415)
      }

      const admitted = admit({
        operations,
        actor: await options.authenticate(request),
        userIdOf: options.userIdOf,
        claimedUserId: request.headers.get(REALTIME_USER_HEADER),
        name,
        idempotencyKey: request.headers.get(IDEMPOTENCY_KEY_HEADER),
      })

      let payload: unknown
      try {
        const text = await readBoundedText(request, bodyOptions)
        payload = text === "" ? undefined : JSON.parse(text)
      } catch (error) {
        if (error instanceof PayloadTooLargeError) {
          return refuse("bad_request", "the body is too large", undefined, 413)
        }
        if (error instanceof BodyReadTimeoutError) {
          return refuse("bad_request", "the body took too long to arrive", undefined, 408)
        }
        // A `SyntaxError`, a nesting too deep to parse, or a body the caller stopped sending.
        return refuse("bad_request", "the body is not valid JSON")
      }

      const result = await withDeadline(
        (signal) =>
          admitted.operation.handle({
            actor: admitted.actor,
            requestId,
            payload,
            ...(admitted.idempotencyKey !== undefined
              ? { idempotencyKey: admitted.idempotencyKey }
              : {}),
            signal,
          }),
        request.signal,
        handlerTimeoutMs,
        clock,
        (late) => {
          if (!toClientError(late, options.mapError)) tell(late, { name, requestId })
        },
      )
      // A result that cannot be encoded throws here and is answered `internal` below. One that JSON
      // has no value for (`undefined`, a function, a symbol) is `null`: the key is always there.
      return respond(200, `{"result":${JSON.stringify(result) ?? "null"}}`)
    } catch (error) {
      return answerThrown(error, { name, requestId })
    }
  }
}

/**
 * Checks a request payload with an arktype schema and returns the parsed value. A payload that
 * does not match throws `RealtimeRequestError("bad_request", …)` with arktype's English summary
 * minus the submitted value (`redactIssues`: a length or a type, never a quoted string), which a
 * client may show, `fields` with each failed field's code and rule (the shape `fieldErrors` from
 * `@spy4x/validation` gives), so a screen can say it in its own language, and `details` of
 * `{ errors }`: the issues keyed by field path, the shape `toValidationError` gives, kept for older
 * clients. `fields` and `errors` share their keys, each path segment cut to 32 characters, and list
 * at most 20 issues, so the reply never grows with the payload. Use the same schema as the REST
 * route that checks the same body, so the two ways in cannot drift. A rejection
 * is recognised by its shape (`isArkErrors`), so a schema built by another loaded copy of arktype
 * is still refused.
 */
export function parsePayload<T extends Type>(schema: T, payload: unknown): T["infer"] {
  const result = schema(payload)
  if (isArkErrors(result)) {
    const { summary, errors, fields } = redactIssues(result)
    throw new RealtimeRequestError("bad_request", summary, { errors }, { fields })
  }
  return result as T["infer"]
}

/** Refuses a payload on a request that takes none, so a client cannot smuggle fields past it. */
export function expectNoPayload(payload: unknown): void {
  if (payload !== undefined && payload !== null) {
    throw new RealtimeRequestError("bad_request", "This request takes no payload")
  }
}
