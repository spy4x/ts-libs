/**
 * Wire protocol for a hint-only socket.
 *
 * Originally the socket was a hint lane and nothing here could mutate anything. Every call but
 * sign-in now goes over the socket too, so the protocol carries request and response frames. It
 * still does not dispatch, validate a payload or authorize: the envelope is the library's, the
 * meaning of `name` and `payload` is the host's.
 *
 * Two rules follow, and both are visible in the shapes below:
 *
 * 1. A push is a {@link ServerHintMessage} — group, aggregate and the sequence the change was
 *    committed at. It carries no entity payload, so a dropped or duplicated hint costs at most one
 *    redundant pull.
 * 2. The client frames are liveness, a sync handshake carrying the client's real cursors, and —
 *    since request frames were added — request frames (`client.command`, `client.query`) answered by `server.result` or
 *    `server.error`. The library validates the envelope only; what a request means is the host's.
 *
 * Validation is arktype, the repository's only validator: a hand-rolled shape check would be a
 * second validator, and zod is not used anywhere here. Parsing has no global side effects — it does
 * not mutate arktype's config — and throws nothing: {@link MessageCodec.decode} returns a result.
 * The message types are declared explicitly rather than inferred, so the published protocol shape is
 * readable without arktype's type machinery.
 *
 * **Undeclared properties are rejected, not ignored — and that check is this package's, not the
 * validator's.** {@link protocolViolation} checks each parsed frame against an explicit declared-key
 * allow-list using *own-property* membership.
 *
 * The validator cannot do this on its own. arktype's default is `onUndeclaredKey: "ignore"`, which
 * accepts extra properties and *preserves* them on the parsed value, so `{"kind":"change.hint", …,
 * "payload":{…}}` decoded, survived {@link MessageCodec.encode} and reached a host's `onFrame`. Its
 * strict option does not close it either: `@ark/schema@0.56.2` decides declaredness with
 * `k in this.propsByKey` (`out/structure/structure.js`), and `in` walks the prototype chain, so all
 * twelve `Object.prototype` member names — `__proto__`, `constructor`, `toString`, `valueOf`,
 * `hasOwnProperty`, `isPrototypeOf`, `propertyIsEnumerable`, `toLocaleString`, `__defineGetter__`,
 * `__defineSetter__`, `__lookupGetter__`, `__lookupSetter__` — read as *declared*, while
 * `@ark/util@0.56.2/out/flatMorph.js` starts its morph target from `{}` so they survive onto the
 * parsed value, own and enumerable. Measured: 12 of 12 passed both `decode` and `encode` and reached
 * `onFrame`, with or without `"+": "reject"` on the schemas.
 *
 * Hence one mechanism rather than two: the schemas carry no undeclared-key marker (it was tried, and
 * with the allow-list in place removing it leaves the whole suite green, which makes it a line no
 * test can distinguish), and every frame is checked by the allow-list instead.
 *
 * Own-property membership is the right test because it is the only thing that can travel: JSON
 * serialises own enumerable properties only, and `JSON.parse` never produces an inherited one. That
 * test is `Object.keys`, so it covers every own *string* key and does not examine an own *symbol* key:
 * a symbol is dropped by `JSON.stringify` and so never reaches the wire, but the guard does not claim
 * to close that gap. A frame whose prototype is neither `Object.prototype` nor `null` is refused too —
 * a class instance, or `Object.create({ evil: 1 })` — so a decoded frame can never carry data the
 * receiver would read through the prototype chain.

 * `validation/` leaves strictness to the host ("Strictness (`onUndeclaredKey`) is the host
 * application's decision, not a library's side effect" — `validation/validate.ts:7-8`). A wire
 * protocol is the opposite case: the library owns the wire, an unrecognised property is a protocol
 * violation, and a host that never sees it cannot act on it.
 *
 * @module
 */

import { type Type, type } from "arktype"
import { hasUnstorableTextCharacters } from "@spy4x/platform/universal/text"

import type { CursorSnapshot } from "./cursor.ts"
import {
  type FieldErrors,
  fieldErrorsSchema,
  REDACTED_SEGMENT_MAX,
  redactIssues,
} from "@spy4x/validation"
import {
  errorExtras,
  isReceivableReason,
  REALTIME_ERROR_CODES,
  type RealtimeErrorCode,
  type RealtimeRequestErrorOptions,
  REASON_MAX_LENGTH,
} from "./errors.ts"

/** A client liveness frame. */
export interface ClientLivenessMessage {
  /** `client.ping` asks the server for a `server.pong`; `client.pong` answers a `server.ping`. */
  kind: "client.ping" | "client.pong"
  /** Optional, up to 128 characters; a pong repeats the id of the ping it answers. */
  id?: string
}

/** The sync handshake: the cursors the client holds, or an explicit cold start. */
export interface ClientSyncMessage {
  /** Always `client.sync`. */
  kind: "client.sync"
  /** The last sequence the client holds for each group it follows. */
  cursors: CursorSnapshot[]
  /** True when the client holds no durable cursor at all. */
  fromStart: boolean
  /** Optional, up to 128 characters; a `server.ack` that answers this frame names it as `ackId`. */
  id?: string
}

/**
 * A request for the server to do something: change state. The `id` is required and unique per
 * connection; the server answers with a `server.result` or `server.error` naming it as `requestId`.
 *
 * The library does not interpret `name` or `payload`. A host maps `name` to whatever handles it.
 */
export interface ClientCommandMessage {
  /** Always `client.command`. */
  kind: "client.command"
  /** Up to 128 characters, unique per connection; the answer names it as `requestId`. */
  id: string
  /** Which command, up to 128 characters; the host decides what it means. */
  name: string
  /** The command's arguments, passed to the host unread. */
  payload?: unknown
  /**
   * Client-chosen key that makes a retried command safe. The library only carries it; storing keys
   * and replaying the first result is the host's job.
   */
  idempotencyKey?: string
}

/** A request to read. Same shape as a command minus the idempotency key: a read has no effect. */
export interface ClientQueryMessage {
  /** Always `client.query`. */
  kind: "client.query"
  /** Up to 128 characters, unique per connection; the answer names it as `requestId`. */
  id: string
  /** Which query, up to 128 characters; the host decides what it means. */
  name: string
  /** The query's arguments, passed to the host unread. */
  payload?: unknown
}

/** A request frame, either kind. */
export type ClientRequestMessage = ClientCommandMessage | ClientQueryMessage

/**
 * Frames a client sends: liveness, the sync handshake, and requests.
 *
 * The union grew when request frames were added. That is a protocol extension: code that switches
 * exhaustively over `kind` without a `default` needs the new cases.
 */
export type ClientMessage = ClientLivenessMessage | ClientSyncMessage | ClientRequestMessage

/** A server liveness frame. */
export interface ServerLivenessMessage {
  /** `server.ping` asks the client for a `client.pong`; `server.pong` answers a `client.ping`. */
  kind: "server.ping" | "server.pong"
  /** Optional, up to 128 characters; a pong repeats the id of the ping it answers. */
  id?: string
}

/** An acknowledgement, correlated to the `id` of the frame being acknowledged. */
export interface ServerAckMessage {
  /** Always `server.ack`. */
  kind: "server.ack"
  /** The `id` of the frame this acknowledges, up to 128 characters. */
  ackId: string
}

/**
 * A hint that a group moved to `sequence`. Carries no entity payload by design — the payload is what
 * the REST pull returns.
 *
 * `aggregate` is optional so a minimal hint that carries only `groupId` and `sequence` decodes here
 * too. It is an addition, not a requirement: a server that routes by aggregate server-side does not
 * have to name it on the wire.
 */
export interface ChangeHint {
  /** The group whose changes moved, as in a client's cursors. */
  groupId: string
  /** The aggregate that changed, such as `note`, when the server names it. */
  aggregate?: string
  /** Sequence the change was committed at; 1-based. */
  sequence: number
}

/** A server frame announcing a committed change. */
export type ServerHintMessage = ChangeHint & { kind: "change.hint" }

/** A successful answer to a request, correlated by `requestId`. */
export interface ServerResultMessage {
  /** Always `server.result`. */
  kind: "server.result"
  /** The `id` of the request this answers. */
  requestId: string
  /** What the host answers the request with; the library does not read it. */
  payload?: unknown
}

/** A failed answer to a request, correlated by `requestId`. */
export interface ServerErrorMessage {
  /** Always `server.error`. */
  kind: "server.error"
  /** The `id` of the request this answers. */
  requestId: string
  /** Which of `REALTIME_ERROR_CODES` the request failed with. */
  code: RealtimeErrorCode
  /** A human-readable explanation, up to 1024 characters. */
  message: string
  /** Anything else the host sends about the failure, passed to the client unread. */
  details?: unknown
  /** The host's finer name for the refusal; see `RealtimeRequestErrorOptions.reason`. */
  reason?: string
  /** The fields a payload failed on, keyed by path. */
  fields?: FieldErrors
}

/** Frames a server sends. */
export type ServerMessage =
  | ServerLivenessMessage
  | ServerAckMessage
  | ServerHintMessage
  | ServerResultMessage
  | ServerErrorMessage

/** Any frame in either direction. */
export type WireMessage = ClientMessage | ServerMessage

// `SEQUENCE_START` (cursor.ts) is 0 and sequences only ever increase from there, so a negative or
// fractional sequence is never legitimate wire data — it is refused here, at the boundary, rather
// than relied on to fall out safely from the cursor arithmetic downstream. Above
// `Number.MAX_SAFE_INTEGER` a sequence loses precision and fits no `bigint` column, so it is
// refused too.
const sequenceSchema = "0 <= number.integer <= 9007199254740991"

// Identifiers and names are bounded so a frame cannot smuggle an unbounded string into a log line or
// a map key; the whole frame is also capped by the registry's `maxMessageBytes`.
//
// Every frame id (a request's `id`, the optional `id` of a liveness or sync frame, an ack's `ackId`
// and the `requestId` of an answer) is also refused when it holds a character no database text
// column can store (NUL or a lone surrogate): a host stores a request id with the request, an audit
// row for one, and Postgres answers a NUL with an error, which would turn a malformed frame into a
// server error. A group id follows the same rule: a host looks a sync cursor's group up in its
// database, and a client stores a hint's group id and sends it back in its next handshake.
const idSchema: Type<string> = type("1 <= string <= 128").narrow((id, ctx) =>
  !hasUnstorableTextCharacters(id) || ctx.mustBe("free of NUL and lone surrogates")
)
const nameSchema = "1 <= string <= 128"
const idempotencyKeySchema = "1 <= string <= 256"
const errorMessageSchema = "string <= 1024"

const cursorSnapshotSchema = type({
  groupId: idSchema,
  sequence: sequenceSchema,
})

/** Client half of the protocol. */
export const clientMessageSchema: Type<ClientMessage> = type({
  kind: "'client.ping' | 'client.pong'",
  "id?": idSchema,
}).or(
  type({
    kind: "'client.sync'",
    cursors: cursorSnapshotSchema.array(),
    fromStart: "boolean",
    "id?": idSchema,
  }),
).or(
  type({
    kind: "'client.command'",
    id: idSchema,
    name: nameSchema,
    "payload?": "unknown",
    "idempotencyKey?": idempotencyKeySchema,
  }),
).or(
  type({
    kind: "'client.query'",
    id: idSchema,
    name: nameSchema,
    "payload?": "unknown",
  }),
)

/** Server half of the protocol. */
export const serverMessageSchema: Type<ServerMessage> = type({
  kind: "'server.ping' | 'server.pong'",
  "id?": idSchema,
}).or(
  type({
    kind: "'server.ack'",
    ackId: idSchema,
  }),
).or(
  type({
    kind: "'change.hint'",
    groupId: idSchema,
    "aggregate?": "string",
    sequence: sequenceSchema,
  }),
).or(
  type({
    kind: "'server.result'",
    requestId: idSchema,
    "payload?": "unknown",
  }),
).or(
  type({
    kind: "'server.error'",
    requestId: idSchema,
    code: type.enumerated(...REALTIME_ERROR_CODES),
    message: errorMessageSchema,
    "details?": "unknown",
    "reason?": type.string.atMostLength(REASON_MAX_LENGTH),
    "fields?": fieldErrorsSchema,
  }),
)

const wireMessageSchema = serverMessageSchema.or(clientMessageSchema)

/**
 * The keys each frame kind may carry, and nothing else.
 *
 * Data rather than something derived from arktype, because deriving it from the schema would inherit
 * the very prototype-chain defect this table exists to work around.
 */
const DECLARED_FRAME_KEYS: Record<WireMessage["kind"], readonly string[]> = {
  "client.ping": ["kind", "id"],
  "client.pong": ["kind", "id"],
  "client.sync": ["kind", "cursors", "fromStart", "id"],
  "server.ping": ["kind", "id"],
  "server.pong": ["kind", "id"],
  "server.ack": ["kind", "ackId"],
  "change.hint": ["kind", "groupId", "aggregate", "sequence"],
  "client.command": ["kind", "id", "name", "payload", "idempotencyKey"],
  "client.query": ["kind", "id", "name", "payload"],
  "server.result": ["kind", "requestId", "payload"],
  "server.error": ["kind", "requestId", "code", "message", "details", "reason", "fields"],
}

/** Keys a handshake cursor snapshot may carry. */
const DECLARED_CURSOR_KEYS: readonly string[] = ["groupId", "sequence"]

/**
 * First own string key of `value` that `declared` does not list, or `null`.
 *
 * This is the protocol rule itself, exported so it can be pinned on its own: membership is decided by
 * the *own* keys of the value against an explicit list. `Object.keys` walks the own string keys, so an
 * own *symbol* key is not examined here — `JSON.stringify` drops symbol-keyed properties, so no frame
 * carrying one reaches the wire, and the guard is described as covering string keys rather than
 * claimed to cover every own property.
 *
 * It must never be rewritten as a prototype-name blacklist — that shape would accept every future
 * declared key whose name happens to exist on `Object.prototype`, and would reject a declared one. The
 * test "accepts a declared key whose name also exists on Object.prototype" fails against a blacklist,
 * and replaces nothing: no frame in this protocol declares such a key today, so only a predicate-level
 * assertion can hold the property.
 */
export function findUndeclaredKey(value: object, declared: readonly string[]): string | null {
  for (const key of Object.keys(value)) {
    if (!declared.includes(key)) return key
  }
  return null
}

/**
 * Whether a parsed node is a plain object, so nothing can be read through its prototype chain.
 *
 * `Object.prototype` and `null` are both accepted: a null-prototype object built by
 * `Object.create(null)` has no chain to read through, so it is a plain object here. A class instance,
 * an array, and `Object.create({ evil: 1 })` are refused, because each carries a prototype a receiver
 * could read data through.
 */
function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * Why a frame is not protocol, or `null` when it is.
 *
 * Runs after the schemas have checked types, so it only has to answer one question: is every own
 * *string* key of this frame, and of every cursor it carries, one the protocol declares? An own
 * *symbol* key is not examined (`Object.keys`), and cannot travel: `JSON.stringify` drops it.
 */
function protocolViolation(message: WireMessage): string | null {
  /** A key the sender chose, quoted and cut as `redactIssues` cuts a path segment. */
  const shortKey = (key: string) =>
    key.length <= REDACTED_SEGMENT_MAX
      ? JSON.stringify(key)
      : `${JSON.stringify(key.slice(0, REDACTED_SEGMENT_MAX))}…`

  if (!isPlainObject(message)) return `frame of kind "${message.kind}" is not a plain object`

  const undeclared = findUndeclaredKey(message, DECLARED_FRAME_KEYS[message.kind])
  if (undeclared !== null) {
    return `undeclared property ${shortKey(undeclared)} on ${message.kind}`
  }

  if (message.kind === "client.sync") {
    for (const cursor of message.cursors) {
      if (!isPlainObject(cursor)) return `cursors[] of ${message.kind} is not a plain object`
      const cursorKey = findUndeclaredKey(cursor, DECLARED_CURSOR_KEYS)
      if (cursorKey !== null) {
        return `undeclared property ${shortKey(cursorKey)} on ${message.kind} cursors[]`
      }
    }
  }

  return null
}

/** Outcome of decoding one text frame. A decode never throws. */
export type DecodeResult =
  | { ok: true; message: WireMessage }
  | { ok: false; reason: string }

/** Encodes and decodes frames. Injectable so a host can swap the wire format. */
export interface MessageCodec {
  /** Serialize a frame. Throws on a frame that does not match the protocol. */
  encode(message: WireMessage): string
  /** Parse a text frame. Returns a result; never throws. */
  decode(raw: string): DecodeResult
}

/** Build the success answer to request `requestId`. */
export function createResult(requestId: string, payload?: unknown): ServerResultMessage {
  return {
    kind: "server.result",
    requestId,
    ...(payload !== undefined ? { payload } : {}),
  }
}

/** Build the failure answer to request `requestId`. */
export function createError(
  requestId: string,
  code: RealtimeErrorCode,
  message: string,
  details?: unknown,
  extras: RealtimeRequestErrorOptions = {},
): ServerErrorMessage {
  return {
    kind: "server.error",
    requestId,
    code,
    message,
    ...(details !== undefined ? { details } : {}),
    ...errorExtras(extras),
  }
}

/** Build the hint a committed change is announced with. */
export function createHint(hint: ChangeHint): ServerMessage {
  return {
    kind: "change.hint",
    groupId: hint.groupId,
    ...(hint.aggregate !== undefined ? { aggregate: hint.aggregate } : {}),
    sequence: hint.sequence,
  }
}

/** Whether a frame is a change hint, narrowing it for a caller that has already decoded. */
export function isChangeHint(message: WireMessage): message is ServerHintMessage {
  return message.kind === "change.hint"
}

/**
 * JSON codec over the arktype schemas above.
 *
 * `decode` treats an unparsable frame, and a frame that is not one of the known kinds, as a
 * rejection with a reason string — the caller drops it and counts it. A transport that guesses at a
 * malformed frame is a transport that can act on it.
 *
 * One exception: a `server.error` frame whose `reason` or `fields` is malformed (a `reason` that is
 * empty or over 128 characters included) is kept without that detail, so the call still gets its
 * code and message instead of waiting for its timeout.
 */
export function createJsonCodec(): MessageCodec {
  return {
    encode(message) {
      const parsed = wireMessageSchema(message)
      if (parsed instanceof type.errors) {
        throw new Error(
          `Refusing to send a frame that is not protocol: ${redactIssues(parsed).summary}`,
        )
      }
      const violation = protocolViolation(parsed)
      if (violation !== null) {
        throw new Error(`Refusing to send a frame that is not protocol: ${violation}`)
      }
      return JSON.stringify(parsed)
    },
    decode(raw) {
      let json: unknown
      try {
        json = JSON.parse(raw)
      } catch (error) {
        return { ok: false, reason: `frame is not JSON: ${describeError(error)}` }
      }
      const parsed = wireMessageSchema(withoutBadErrorExtras(json))
      if (parsed instanceof type.errors) {
        return { ok: false, reason: redactIssues(parsed).summary }
      }
      const violation = protocolViolation(parsed)
      if (violation !== null) {
        return { ok: false, reason: violation }
      }
      return { ok: true, message: parsed }
    },
  }
}

/**
 * A received `server.error` frame without the `reason` or `fields` that break the protocol (an
 * empty `reason` included), so a malformed detail costs only that detail: dropping the whole frame
 * would leave the call waiting for its timeout. Any other value comes back as it is.
 */
function withoutBadErrorExtras(json: unknown): unknown {
  if (typeof json !== "object" || json === null || Array.isArray(json)) return json
  const frame: Record<string, unknown> = { ...json }
  if (frame.kind !== "server.error") return json
  if ("reason" in frame && !isReceivableReason(frame.reason)) delete frame.reason
  if ("fields" in frame && !fieldErrorsSchema.allows(frame.fields)) delete frame.fields
  return frame
}

/** Snapshot of the cursors a handshake advertises, in wire form. */
export function toWireCursors(cursors: readonly CursorSnapshot[]): CursorSnapshot[] {
  return cursors.map((cursor) => ({ groupId: cursor.groupId, sequence: cursor.sequence }))
}

/** One-line rendering of an unknown thrown value. */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
