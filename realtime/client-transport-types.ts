/** Status, option and snapshot types of the client transport. @module */

import type { BackoffConfig } from "./backoff.ts"
import type { TimerClock } from "./clock.ts"
import type { MessageCodec } from "./codec.ts"
import type { ApplyOutcome, GapReport, SequenceChange, SyncRequest } from "./cursor.ts"
import type { SocketFactory } from "./socket-port.ts"

/** Where the transport is in its lifecycle. */
export enum TransportStatus {
  /** Not connected and not trying. */
  Idle = 1,
  /** A socket exists and has not opened yet. */
  Connecting = 2,
  /** Connected. */
  Open = 3,
  /** Waiting out a backoff delay before the next attempt. */
  Reconnecting = 4,
  /** Terminal: `stop()` was called, or the reconnect gate refused. */
  Stopped = 5,
}

/** A `change.hint` that moved the cursor: the next sequence, or one a pull reported past it. */
export interface AppliedHint {
  /** The group whose cursor moved. */
  groupId: string
  /** Present when the server named the aggregate; the cursor rule never depends on it. */
  aggregate?: string
  /** The sequence the hint carried; the outcome's `cursor` is where the group now stands. */
  sequence: number
}

/** Delivered to `onHandshakeAcknowledged` listeners. */
export interface HandshakeAcknowledgedEvent {
  /** `false` for the transport's first acknowledgement, `true` for every one after a reconnect. */
  reconnect: boolean
}

/** Snapshot of transport state, delivered to `onStatus` listeners. */
export interface TransportStatusSnapshot {
  /** The state the transport is in now. */
  status: TransportStatus
  /**
   * Reconnect attempts since the connection last proved itself healthy: a message has arrived *and*
   * the socket has stayed open for at least `minHealthyMs`, not merely opened or received one frame.
   * A peer that accepts and drops every attempt — with or without sending anything first — keeps
   * this climbing instead of resetting to zero.
   */
  attempt: number
  /** Ack-tracked requests still waiting for a response. */
  pendingRequests: number
  /** Message of the last error reported, or `null`. */
  lastError: string | null
}

/** Options for one ack-tracked {@link ClientTransport.request}. */
export interface RequestOptions {
  /** Milliseconds to wait for the matching `server.ack`. Defaults to the transport's ack timeout. */
  timeoutMs?: number
  /** Total send attempts including the first. Defaults to `1`: no retry. */
  maxAttempts?: number
}

/** Options for one {@link ClientTransport.query}. */
export interface CallOptions {
  /** Milliseconds to wait for the answer. Defaults to the transport's `requestTimeoutMs`. */
  timeoutMs?: number
}

/** Options for one {@link ClientTransport.command}. */
export interface CommandOptions extends CallOptions {
  /**
   * Lets the server recognise a retry of this command. The transport only sends it; a command
   * whose socket dropped has an unknown outcome, and resending it with the same key is safe when
   * the server stores keys.
   */
  idempotencyKey?: string
}

/** Outcome of the reconnect gate — typically `GET /api/auth/me`. */
export interface GateResult {
  /** `true` lets the transport reconnect; `false` stops it with {@link AuthGateError}. */
  allowed: boolean
  /** Why the gate refused; {@link AuthGateError} carries it. */
  reason?: string
}

/** Durable cursors: what to advertise on connect, and where a hint lands. */
export interface CursorPort {
  /** The handshake payload: the real cursors, or an explicit cold start. */
  syncRequest(): SyncRequest | Promise<SyncRequest>
  /**
   * Current cursor for one group, read-only. Used to decide whether a hint is new — and, if so,
   * what range to fetch — before anything is persisted. `PersistentCursorStore.cursorFor` and
   * `CursorTracker.cursorFor` already satisfy this; it is a read the transport did not previously
   * have a way to ask for without also committing.
   */
  cursorFor(groupId: string): number | Promise<number>
  /** Apply a pushed sequence. `PersistentCursorStore` satisfies this port. */
  apply(change: SequenceChange): ApplyOutcome | Promise<ApplyOutcome>
  /**
   * Move a group's cursor to the sequence a pull reported; returns whether it moved. Optional:
   * without it the transport ignores the number `pull` returns. `PersistentCursorStore` and
   * `CursorTracker` implement it.
   */
  advanceTo?(groupId: string, sequence: number): boolean | Promise<boolean>
  /**
   * Record that a pull reached the server, so the sync time survives a reload.
   *
   * Optional so a stateless cursor source stays valid; `PersistentCursorStore` implements it over
   * its injected storage and clock.
   */
  markSynced?(at?: number): number | void
}

/** Options for {@link ClientTransport}. */
export interface ClientTransportOptions {
  /** Socket URL. The transport never builds one from `location`. */
  url: string
  /** Opens each socket; the transport calls it once per connect attempt. */
  socketFactory: SocketFactory
  /** Time and timers: `createSystemClock()` in an app, `FakeClock` in tests. */
  clock: TimerClock
  /** Where the transport reads and moves the client's cursors. */
  cursors: CursorPort
  /**
   * The REST pull that confirms a change and is the only thing that may move the cursor.
   *
   * Called for every hint that is not a duplicate — a genuine gap and a merely-contiguous hint
   * both go through it, with the range the client still needs — and once after every reconnect,
   * for each group the client already holds a cursor for. Hints tell the transport *when* to
   * pull; this is what confirms the client actually has the data.
   *
   * A pull that has not settled after `pullTimeoutMs` is reported as {@link PullTimeoutError} and
   * treated as failed, and `signal` aborts: forward it to `fetch` so the request stops too.
   *
   * Return the sequence the server says the pull reached (for example the response's `through`):
   * a hint the cursor is not contiguous with then moves it there. Returning nothing keeps the
   * cursor where it was until a hint arrives that is the next sequence.
   */
  pull: (
    gap: GapReport,
    options: { signal: AbortSignal },
  ) => number | void | Promise<number | void>
  /**
   * Time a `pull` may take before it counts as failed (default 30 s). Pulls run one at a time, so
   * without this a pull that never settles would hold every later hint and reconnect pull.
   */
  pullTimeoutMs?: number
  /** Checked before every reconnect attempt. A refusal stops reconnecting. */
  gate?: () => GateResult | Promise<GateResult>
  /**
   * Time the reconnect `gate` may take before the attempt counts as failed (default 15 s). Without
   * this a gate that never settles stalls reconnects indefinitely.
   */
  gateTimeoutMs?: number
  /** Encodes and decodes frames; JSON (`createJsonCodec()`) by default. */
  codec?: MessageCodec
  /** Interval between client pings. */
  heartbeatIntervalMs?: number
  /** Time a ping may go unanswered before the socket is presumed dead. */
  pongTimeoutMs?: number
  /** Time a socket may stay unopened before the attempt is abandoned. */
  connectTimeoutMs?: number
  /** Default ack timeout. */
  ackTimeoutMs?: number
  /** Default time a command or query may wait for its answer. */
  requestTimeoutMs?: number
  /** Ack timeout for the sync handshake. */
  handshakeAckTimeoutMs?: number
  /** Send attempts for the sync handshake, including the first. */
  handshakeAttempts?: number
  /** Backoff schedule for reconnects. */
  backoff?: Partial<BackoffConfig>
  /**
   * Minimum time a socket must stay open before an inbound message is allowed to reset the
   * reconnect backoff to zero. Defaults to `backoff.baseMs`.
   *
   * A single inbound frame is not proof of health by itself: a server that sends one byte — an
   * error frame, a stale ack, a ping squeezed out before the host reaps the socket — and then
   * drops satisfies "a message arrived" for free, every attempt. Requiring the connection to also have stayed open for a
   * minimum duration defeats that without any new protocol dependency: an attacker or a broken peer
   * would have to keep the socket open for `minHealthyMs` to get anything out of it, at which point
   * the reconnect rate this produces is bounded by that duration, not a storm.
   */
  minHealthyMs?: number
  /** Uniform source in `[0, 1)` for jitter. Injected so tests are deterministic. */
  random?: () => number
  /** Called for every error the transport surfaces. Errors are never swallowed. */
  onError?: (error: Error) => void
}
