/**
 * Client transport: acks, heartbeat, backoff and the sync handshake — hint-only, no mutations.
 *
 * Built without signals, without Preact and without a module-level mutable singleton, so it is
 * testable with a fake socket
 * and a fake clock. A signals binding is a thin wrapper over this class and belongs in the
 * component library, not here.
 *
 * The ADR 002 invariant shows up in three places:
 *
 * - {@link ClientTransport.send} and {@link ClientTransport.request} carry liveness and the sync
 *   handshake only. Application calls go through {@link ClientTransport.command} and
 *   {@link ClientTransport.query}: correlated by request id, timed out, and rejected when the
 *   socket drops. The transport does not know what a command or query means.
 * - A hint carries no payload — only a sequence — so arrival alone can never mean the client has
 *   the data. Every hint that is not a duplicate, contiguous or not, is pulled from the cursor the
 *   client already holds before anything moves; a gap and a merely-contiguous hint cost exactly
 *   the same one REST pull, and the durable cursor advances only once that pull has succeeded.
 * - A failed handshake is reported as degraded, not fatal: the socket is an optimisation and the
 *   REST pull path stays correct without it.
 *
 * Behaviour, and why:
 *
 * - The sync handshake sends the persisted cursor, so a connect does not re-download every model.
 * - `syncedAt` is not a signal that dies with the tab: cursors and the last successful sync
 *   live in an injected {@link KeyValueStore}, read lazily, never at import time.
 * - Reconnect is exponential with jitter and a cap.
 * - Every timer is injected, so nothing here sleeps and every deadline below is asserted.
 * - A failed reconnect gate stops the loop; a gate that throws is retried
 *   on the next backoff step rather than treated as consent.
 * - A hint's sequence is not trusted as "received" on arrival: the
 *   position moves forward only once the pull it triggers has actually succeeded.
 * - A reconnect always pulls every group the client holds a cursor for: otherwise a quiet
 *   group's gap would surface only when a later hint revealed it, which could be never.
 * - The reconnect backoff counter resets only once the connection has proven itself, rather than at
 *   the moment the socket merely opens: a server that accepts and immediately
 *   drops every attempt causes no reconnect storm. "Proven" needs two things, not one — a
 *   message must have arrived, *and* the socket must have stayed open for at least `minHealthyMs`
 *   (default: the base backoff delay) — because a single inbound frame is not proof by itself: a
 *   peer that sends one byte and drops satisfies "a message arrived" for free, on every attempt.
 *
 * ## Client wiring
 *
 * ```ts
 * import {
 *   ClientTransport,
 *   createWebSocketFactory,
 *   PersistentCursorStore,
 *   TransportStatus,
 * } from "@spy4x/realtime"
 *
 * const cursors = new PersistentCursorStore({
 *   storage: localStorage,
 *   clock: createSystemClock(),
 * })
 * const transport = new ClientTransport({
 *   url: `wss://${location.host}/api/ws`,
 *   socketFactory: createWebSocketFactory(),
 *   clock: createSystemClock(),
 *   cursors,
 *   pull: (gap) => api.get(`/api/groups/${gap.groupId}/changes?since=${gap.since}`),
 *   gate: async () => ({ allowed: (await fetch("/api/auth/me")).ok }),
 * })
 *
 * transport.onChange((hint) => store.applyHint(hint))
 * transport.onError((error) => logger.warn(error))
 * transport.connect()
 * ```
 *
 * Every hint that is not a duplicate — a genuine gap and a merely-contiguous one
 * alike — is pulled before anything moves, and `onChange` fires only once that
 * pull has actually succeeded: a hint carries no payload, so its arrival alone
 * is no proof the client holds the data. `pull` is
 * therefore the one path a failure can be seen on, and it is also the one a host
 * keeps running on an interval when `onSyncDegraded` fires.
 *
 * Properties a caller should know, each pinned by a test:
 *
 * - **The durable position moves only once a fetch has succeeded.** A hint that
 *   triggers a failing `pull` leaves the stored cursor untouched, so the next
 *   delivery of the same hint (or the next reconnect) tries again.
 * - **A reconnect always pulls every group the client already holds a cursor
 *   for**, once, unconditionally — not only when a later hint happens to reveal
 *   a gap, which in a quiet group might never happen. The first open pulls
 *   them too, as soon as the handshake has been acknowledged or has failed
 *   (a lost acknowledgement does not mean the server did not adopt the socket, and
 *   such a socket still receives hints): the server sends hints only to a socket it
 *   has adopted, so a change made between the app's start-up read and that moment
 *   would otherwise reach the page by no hint. A cold client (no cursor yet) has
 *   nothing to pull here. It subscribes to `onHandshakeAcknowledged`, which fires
 *   after the first acknowledgement (`{ reconnect: false }`) and after each
 *   reconnect's (`{ reconnect: true }`), never for a failed handshake or a stopped
 *   transport, and runs its own full read there. The transport does not
 *   de-duplicate, so an app that also pulls on its own first open pulls twice,
 *   which is harmless.
 * - **The reconnect backoff resets only once the connection has proven itself —
 *   a message _and_ a minimum amount of time open, not either alone.** A single
 *   inbound frame is not proof of health: a server that sends one byte and drops
 *   satisfies "a message arrived" for free, on every attempt, and would let
 *   a reconnect storm through. The counter resets only once a message has arrived _and_ the socket has
 *   stayed open for at least `minHealthyMs` (default: `backoff.baseMs`) — a
 *   server that accepts a connection and drops it, with or without sending
 *   anything first, produces a growing delay between attempts instead of a
 *   reconnect every few hundred milliseconds forever.
 * - **A hint is decided as soon as it arrives, even while the handshake is
 *   unacknowledged.** The handshake is not serialised behind the cursor chain, so a
 *   hint is not held for up to `handshakeAttempts × handshakeAckTimeout`. Its cursor
 *   snapshot is simply taken later, which can only make it fresher.
 * - **`clear()` and `keys()` read durable state first.** A fresh instance that calls
 *   `clear()` before anything else still removes every cursor and the sync time
 *   that the stored group index lists. It does not scan for a cursor key that
 *   predates or bypasses that index — `KeyValueStore` has no way to enumerate its
 *   own keys — so a genuinely orphaned `realtime:cursor:*` entry can survive
 *   `clear()`. This is a real, pre-existing limitation, not a hypothetical one:
 *   reproduced by seeding `realtime:cursor:g2` without listing `g2` in
 *   `realtime:groups`.
 * - **`advanceTo(groupId, 0)` records a cursor of `0` for a group the client has not
 *   seen**, so a pull that reports an empty group stays distinguishable from a cold
 *   start. For a group that already has a cursor, `advanceTo` is monotonic and a
 *   lower — or negative — value is refused.
 *
 * ### When the app returns
 *
 * A phone that backgrounds the app freezes its timers and may kill its socket, so the transport can be
 * waiting out a long backoff, or hold a socket that is already dead. `transport.resume()` fixes both:
 * while reconnecting it drops the wait and reconnects at once (the reconnect pulls every group from its
 * cursor, and the attempt count is kept so the open still counts as a reconnect); a connect attempt
 * still under way is abandoned and repeated; while open it pings, so a dead socket is found after one
 * pong deadline. Calling it several times in one tick is safe. A transport that was never started or has stopped stays so. `watchPageResume` from
 * `@spy4x/realtime/page-lifecycle` calls a function when the page becomes visible, the browser goes
 * online, or a page is restored from the back-forward cache:
 *
 * ```ts
 * import { watchPageResume } from "@spy4x/realtime/page-lifecycle"
 *
 * const stop = watchPageResume(() => transport.resume())
 * ```
 *
 * ### Commands and queries
 *
 * ```ts
 * import { uuidV7 } from "@spy4x/platform/universal/uuid"
 *
 * try {
 *   const group = await transport.command("group.rename", { groupId, title }, {
 *     idempotencyKey: uuidV7(), // resend with the same key after a drop
 *   })
 *   const list = await transport.query("group.list", undefined, { timeoutMs: 5_000 })
 * } catch (error) {
 *   if (error instanceof RealtimeRequestError) {
 *     switch (error.code) { // closed set: bad_request, unauthorized, forbidden, not_found,
 *       case "conflict": // conflict, rate_limited, internal, timeout
 *         break
 *     }
 *   } else if (error instanceof RequestTimeoutError || error instanceof ConnectionLostError) {
 *     // No answer, or the socket dropped or was never open: the command may have run.
 *   }
 * }
 * ```
 *
 * `transport.pendingCalls` counts calls still waiting. `requestTimeoutMs` (default
 * 15 s) sets the default timeout; `send` and `request` remain liveness and
 * handshake only.
 *
 * @module
 */

import { type BackoffConfig, DEFAULT_BACKOFF, retryDelay } from "./backoff.ts"
import type { TimerClock, TimerHandle } from "./clock.ts"
import {
  type ClientMessage,
  createJsonCodec,
  type MessageCodec,
  type ServerMessage,
  toWireCursors,
} from "./codec.ts"
import { callListener } from "./listener-guard.ts"
import { RealtimeRequestError } from "./errors.ts"
import type { ApplyOutcome, GapReport, SequenceChange, SyncRequest } from "./cursor.ts"
import { ApplyStatus } from "./cursor.ts"
import {
  type ManagedSocket,
  type SocketCloseInfo,
  type SocketFactory,
  SocketState,
  type Unsubscribe,
} from "./socket-port.ts"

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

/** A `change.hint` that was contiguous with the cursor and therefore applied. */
export interface AppliedHint {
  groupId: string
  /** Present when the server named the aggregate; the cursor rule never depends on it. */
  aggregate?: string
  sequence: number
}

/** Delivered to `onHandshakeAcknowledged` listeners. */
export interface HandshakeAcknowledgedEvent {
  /** `false` for the transport's first acknowledgement, `true` for every one after a reconnect. */
  reconnect: boolean
}

/** Snapshot of transport state, delivered to `onStatus` listeners. */
export interface TransportStatusSnapshot {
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
  allowed: boolean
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
  socketFactory: SocketFactory
  clock: TimerClock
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
   */
  pull: (gap: GapReport, options: { signal: AbortSignal }) => void | Promise<void>
  /**
   * Time a `pull` may take before it counts as failed (default 30 s). Pulls run one at a time, so
   * without this a pull that never settles would hold every later hint and reconnect pull.
   */
  pullTimeoutMs?: number
  /** Checked before every reconnect attempt. A refusal stops reconnecting. */
  gate?: () => GateResult | Promise<GateResult>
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

/**
 * No answer to a command or query arrived in time.
 *
 * Distinct from a server answer with code `timeout` ({@link RealtimeRequestError}), which says the
 * server gave up. Either way the outcome is unknown: a command may have run. Retry with the same
 * idempotency key.
 */
export class RequestTimeoutError extends Error {
  readonly requestId: string
  readonly timeoutMs: number

  constructor(requestId: string, timeoutMs: number) {
    super(`no answer to request ${requestId} within ${timeoutMs} ms`)
    this.name = "RequestTimeoutError"
    this.requestId = requestId
    this.timeoutMs = timeoutMs
  }
}

/** Timed out waiting for an acknowledgement. */
export class AckTimeoutError extends Error {
  readonly frameId: string
  readonly attempts: number
  readonly timeoutMs: number

  constructor(frameId: string, attempts: number, timeoutMs: number) {
    super(
      `no acknowledgement for frame "${frameId}" after ${attempts} attempt(s)`,
    )
    this.name = "AckTimeoutError"
    this.frameId = frameId
    this.attempts = attempts
    this.timeoutMs = timeoutMs
  }
}

/** The socket closed while a request was outstanding, or a send was attempted while closed. */
export class ConnectionLostError extends Error {
  constructor(detail: string) {
    super(`connection is not usable: ${detail}`)
    this.name = "ConnectionLostError"
  }
}

/** The peer stopped answering pings. */
export class PongTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`no pong within ${timeoutMs}ms; closing the socket`)
    this.name = "PongTimeoutError"
  }
}

/** A socket did not open inside the connect-attempt timeout. */
export class ConnectTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`socket did not open within ${timeoutMs}ms`)
    this.name = "ConnectTimeoutError"
  }
}

/** A `pull` did not settle inside `pullTimeoutMs`. Its signal was aborted and its cursor kept. */
export class PullTimeoutError extends Error {
  readonly groupId: string
  readonly timeoutMs: number

  constructor(groupId: string, timeoutMs: number) {
    super(`pull for group "${groupId}" did not settle within ${timeoutMs}ms`)
    this.name = "PullTimeoutError"
    this.groupId = groupId
    this.timeoutMs = timeoutMs
  }
}

/** The reconnect gate refused. Reconnecting stops until `connect()` is called again. */
export class AuthGateError extends Error {
  constructor(reason: string) {
    super(`reconnect refused by the auth gate: ${reason}`)
    this.name = "AuthGateError"
  }
}

function isRequestFrame(message: ClientMessage): boolean {
  return message.kind === "client.command" || message.kind === "client.query"
}

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(error: Error): void
}

interface PendingCall {
  readonly deferred: Deferred<unknown>
  readonly timer: TimerHandle
}

interface PendingRequest {
  readonly id: string
  readonly frame: ClientMessage & { id: string }
  readonly deferred: Deferred<ServerMessage>
  readonly timeoutMs: number
  readonly maxAttempts: number
  attempts: number
  timer: TimerHandle | null
}

const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000
const DEFAULT_PONG_TIMEOUT_MS = 7_500
const DEFAULT_CONNECT_TIMEOUT_MS = 7_500
const DEFAULT_ACK_TIMEOUT_MS = 5_000
/** Longer than the server's default, so the server's typed `timeout` normally arrives first. */
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
const DEFAULT_HANDSHAKE_ATTEMPTS = 2
const DEFAULT_PULL_TIMEOUT_MS = 30_000

/**
 * A reconnecting client transport over an injected socket factory.
 *
 * One instance per client. `connect()` starts the state machine; `stop()` ends it and leaves no
 * pending timer. Listeners are registered per concern (`onFrame`, `onChange`, `onStatus`,
 * `onError`, `onSyncDegraded`) and each registration returns its own unsubscribe, so no listener
 * set can outlive the component that added it. A listener that throws is logged with
 * `console.error` and costs only itself: the later listeners still run, and so does the transport.
 */
export class ClientTransport {
  readonly #options: ClientTransportOptions
  readonly #clock: TimerClock
  readonly #codec: MessageCodec
  readonly #heartbeatIntervalMs: number
  readonly #pongTimeoutMs: number
  readonly #connectTimeoutMs: number
  readonly #ackTimeoutMs: number
  readonly #handshakeAckTimeoutMs: number
  readonly #handshakeAttempts: number
  readonly #backoff: BackoffConfig
  readonly #minHealthyMs: number
  readonly #random: () => number
  readonly #pullTimeoutMs: number
  readonly #pending = new Map<string, PendingRequest>()
  readonly #calls = new Map<string, PendingCall>()
  readonly #requestTimeoutMs: number
  readonly #frameHandlers = new Set<(message: ServerMessage) => void>()
  readonly #changeHandlers = new Set<
    (hint: AppliedHint, outcome: ApplyOutcome) => void
  >()
  readonly #statusHandlers = new Set<
    (snapshot: TransportStatusSnapshot) => void
  >()
  readonly #errorHandlers = new Set<(error: Error) => void>()
  readonly #degradedHandlers = new Set<(error: Error) => void>()
  readonly #acknowledgedHandlers = new Set<(event: HandshakeAcknowledgedEvent) => void>()

  #socket: ManagedSocket | null = null
  #unsubscribes: Unsubscribe[] = []
  #status: TransportStatus = TransportStatus.Idle
  #lastError: Error | null = null
  #attempt = 0
  #stopped = false
  /** How many times `stop()` ran. `connect()` resets `#stopped`, so a handshake compares this. */
  #stops = 0
  /**
   * Which reconnect attempt is current. Every new attempt, `connect()` and `stop()` bump it, so an
   * attempt whose gate answers after a newer intent leaves the transport alone.
   */
  #reconnects = 0
  #frameCounter = 0
  /** Whether the current socket has produced any inbound message yet. */
  #messageReceived = false
  /** When the current socket opened, by the injected clock. */
  #openedAt: number | null = null
  #heartbeatTimer: TimerHandle | null = null
  #pongTimer: TimerHandle | null = null
  #connectTimer: TimerHandle | null = null
  #reconnectTimer: TimerHandle | null = null
  /** Fires once `minHealthyMs` after open, to catch a message that arrived before that deadline. */
  #healthyTimer: TimerHandle | null = null
  #hintChain: Promise<void> = Promise.resolve()
  /** Ends the pull in flight as failed, silently; set while one runs. Called by `stop()`. */
  #abandonPull: (() => void) | null = null

  constructor(options: ClientTransportOptions) {
    this.#options = options
    this.#clock = options.clock
    this.#codec = options.codec ?? createJsonCodec()
    this.#heartbeatIntervalMs = options.heartbeatIntervalMs ??
      DEFAULT_HEARTBEAT_INTERVAL_MS
    this.#pongTimeoutMs = options.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS
    this.#connectTimeoutMs = options.connectTimeoutMs ??
      DEFAULT_CONNECT_TIMEOUT_MS
    this.#ackTimeoutMs = options.ackTimeoutMs ?? DEFAULT_ACK_TIMEOUT_MS
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.#handshakeAckTimeoutMs = options.handshakeAckTimeoutMs ??
      this.#ackTimeoutMs
    this.#handshakeAttempts = Math.max(
      1,
      options.handshakeAttempts ?? DEFAULT_HANDSHAKE_ATTEMPTS,
    )
    this.#backoff = { ...DEFAULT_BACKOFF, ...options.backoff }
    this.#minHealthyMs = options.minHealthyMs ?? this.#backoff.baseMs
    this.#random = options.random ?? Math.random
    this.#pullTimeoutMs = options.pullTimeoutMs ?? DEFAULT_PULL_TIMEOUT_MS
  }

  /** Current lifecycle state. */
  get status(): TransportStatus {
    return this.#status
  }

  /** Current state plus counters, for a status listener or a debug read. */
  get statusSnapshot(): TransportStatusSnapshot {
    return {
      status: this.#status,
      attempt: this.#attempt,
      pendingRequests: this.#pending.size,
      lastError: this.#lastError?.message ?? null,
    }
  }

  /** Requests still waiting for an acknowledgement. Zero means nothing was dropped. */
  get pendingRequests(): number {
    return this.#pending.size
  }

  /** Commands and queries still waiting for their answer. Zero means nothing is outstanding. */
  get pendingCalls(): number {
    return this.#calls.size
  }

  /** Start connecting. A no-op while connecting or open. */
  connect(): void {
    if (
      this.#status === TransportStatus.Connecting ||
      this.#status === TransportStatus.Open
    ) {
      return
    }
    this.#stopped = false
    this.#attempt = 0
    this.#reconnects += 1
    this.#clearReconnectTimer()
    this.#openSocket()
  }

  /**
   * The app has returned (a hidden tab became visible, the network came back, a page was restored
   * from the back-forward cache): get back to a working socket without waiting out a timer.
   *
   * While waiting to reconnect, it drops the wait and attempts at once, and the reconnect pulls
   * every group from its cursor, as any reconnect does (the attempt count is kept, because it is
   * what tells a reconnect from a first connect). A connect attempt still under way is abandoned
   * and repeated at once. While open, it pings, so a
   * socket the system silently killed in the background is found after one pong deadline rather
   * than after the next heartbeat. A transport that was never started or has stopped stays so.
   */
  resume(): void {
    if (this.#status === TransportStatus.Reconnecting) {
      this.#clearReconnectTimer()
      this.#reconnect()
    } else if (this.#status === TransportStatus.Connecting) {
      // An attempt started while the app was away may never finish: the system can leave a socket
      // half-open until the connect timeout. Abandon it and try again at once.
      const socket = this.#socket
      this.#clearConnectTimer()
      if (socket) {
        this.#forgetSocket()
        try {
          socket.close(1000, "resume")
        } catch {
          // Already gone.
        }
      }
      this.#setStatus(TransportStatus.Reconnecting)
      this.#reconnect()
    } else if (this.#status === TransportStatus.Open) {
      this.#ping()
    }
  }

  /** Stop for good: clear every timer, close the socket, fail outstanding requests. */
  stop(): void {
    this.#stopped = true
    this.#stops += 1
    this.#reconnects += 1
    this.#clearTimers()
    this.#abandonPull?.()
    const socket = this.#socket
    this.#rejectAllPending(new ConnectionLostError("transport stopped"))
    if (socket) {
      socket.close(1000, "client stop")
      if (this.#socket === socket) this.#forgetSocket()
    }
    this.#setStatus(TransportStatus.Stopped)
  }

  /** Send one frame if the socket is open. Returns whether it was handed to the socket. */
  send(message: ClientMessage): boolean {
    // A request frame is never fire-and-forget: it needs correlation and a timeout, so it goes
    // through `command` or `query`.
    if (isRequestFrame(message)) return false
    return this.#send(message)
  }

  /**
   * Send a frame and resolve with the `server.ack` that answers it.
   *
   * On timeout the frame is re-sent while attempts remain; when they are exhausted the returned
   * promise rejects with {@link AckTimeoutError}. An unacknowledged frame is therefore never
   * dropped quietly — it is either retried or surfaced.
   */
  request(
    message: ClientMessage,
    options: RequestOptions = {},
  ): Promise<ServerMessage> {
    if (isRequestFrame(message)) {
      return Promise.reject(
        new RealtimeRequestError("bad_request", "use command() or query() to send a request frame"),
      )
    }
    const socket = this.#socket
    if (!socket || socket.state !== SocketState.Open) {
      return Promise.reject(
        new ConnectionLostError("no open socket to send on"),
      )
    }

    const frame = { ...message, id: message.id ?? this.#nextFrameId() } as
      & ClientMessage
      & {
        id: string
      }
    const deferred = createDeferred<ServerMessage>()
    // The caller's await still receives the rejection; this handler only stops an ignored
    // rejection from becoming an unhandled one and taking the process down.
    void deferred.promise.catch(() => {})

    const pending: PendingRequest = {
      id: frame.id,
      frame,
      deferred,
      timeoutMs: options.timeoutMs ?? this.#ackTimeoutMs,
      maxAttempts: Math.max(1, options.maxAttempts ?? 1),
      attempts: 0,
      timer: null,
    }
    this.#pending.set(pending.id, pending)
    this.#attemptSend(pending)
    return deferred.promise
  }

  /**
   * Ask the server to change something and resolve with its result payload.
   *
   * Rejects with {@link RealtimeRequestError} when the server answers with an error (switch on
   * `code`), with {@link RequestTimeoutError} when nothing arrives within the timeout, and with
   * {@link ConnectionLostError} when there is no open socket or it drops first. After a drop the
   * command may or may not have run: pass an `idempotencyKey` to make resending it safe.
   */
  command(name: string, payload?: unknown, options: CommandOptions = {}): Promise<unknown> {
    return this.#call({
      kind: "client.command",
      id: this.#nextFrameId(),
      name,
      ...(payload !== undefined ? { payload } : {}),
      ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
    }, options)
  }

  /** Ask the server for data and resolve with its result payload. Failures as {@link command}. */
  query(name: string, payload?: unknown, options: CallOptions = {}): Promise<unknown> {
    return this.#call({
      kind: "client.query",
      id: this.#nextFrameId(),
      name,
      ...(payload !== undefined ? { payload } : {}),
    }, options)
  }

  /** Every decoded server frame except liveness. Returns an unsubscribe. */
  onFrame(handler: (message: ServerMessage) => void): Unsubscribe {
    this.#frameHandlers.add(handler)
    return () => this.#frameHandlers.delete(handler)
  }

  /** Hints that were contiguous with the cursor and applied. Returns an unsubscribe. */
  onChange(
    handler: (hint: AppliedHint, outcome: ApplyOutcome) => void,
  ): Unsubscribe {
    this.#changeHandlers.add(handler)
    return () => this.#changeHandlers.delete(handler)
  }

  /** Status changes, including the attempt counter and the last error message. */
  onStatus(handler: (snapshot: TransportStatusSnapshot) => void): Unsubscribe {
    this.#statusHandlers.add(handler)
    return () => this.#statusHandlers.delete(handler)
  }

  /** Every error the transport surfaces. Returns an unsubscribe. */
  onError(handler: (error: Error) => void): Unsubscribe {
    this.#errorHandlers.add(handler)
    return () => this.#errorHandlers.delete(handler)
  }

  /**
   * The server acknowledged the sync handshake: from this moment it is known to send this socket
   * hints. Fires after the first acknowledgement (`reconnect: false`) and after each later
   * reconnect's (`reconnect: true`); never when the handshake fails or the transport was stopped.
   *
   * An app that needs a full read at exactly this moment (for example a page with no cursor yet,
   * which the transport's own pull of held cursors cannot cover) calls its pull here. Returns an
   * unsubscribe.
   */
  onHandshakeAcknowledged(handler: (event: HandshakeAcknowledgedEvent) => void): Unsubscribe {
    this.#acknowledgedHandlers.add(handler)
    return () => this.#acknowledgedHandlers.delete(handler)
  }

  /**
   * The sync handshake failed.
   *
   * A host that keeps a polling pull loop running against REST needs this signal to know the hint
   * lane is down. It is not an error the transport recovers from by itself: the socket stays
   * connected, because a socket that cannot handshake can still deliver hints and liveness.
   */
  onSyncDegraded(handler: (error: Error) => void): Unsubscribe {
    this.#degradedHandlers.add(handler)
    return () => this.#degradedHandlers.delete(handler)
  }

  /** Open one socket and wire its handlers. */
  #openSocket(): void {
    if (this.#socket && this.#socket.state !== SocketState.Closed) return
    this.#setStatus(TransportStatus.Connecting)

    let socket: ManagedSocket
    try {
      socket = this.#options.socketFactory(this.#options.url)
    } catch (error) {
      this.#report(toError(error))
      this.#scheduleReconnect()
      return
    }

    this.#attachSocket(socket)
    if (socket.state === SocketState.Open) {
      this.#handleOpen(socket)
      return
    }
    this.#connectTimer = this.#clock.setTimeout(
      () => this.#handleConnectTimeout(socket),
      this.#connectTimeoutMs,
    )
  }

  /** Register handlers for one socket, replacing any previous socket's registrations. */
  #attachSocket(socket: ManagedSocket): void {
    this.#forgetSocket()
    this.#socket = socket
    this.#messageReceived = false
    this.#openedAt = null
    this.#unsubscribes = [
      socket.onOpen(() => this.#handleOpen(socket)),
      socket.onMessage((data) => this.#handleMessage(socket, data)),
      socket.onClose((info) => this.#handleClose(socket, info)),
    ]
  }

  /** Drop handlers and state for the current socket. */
  #forgetSocket(): void {
    for (const unsubscribe of this.#unsubscribes) unsubscribe()
    this.#unsubscribes = []
    this.#socket = null
  }

  /**
   * The socket opened: start the heartbeat, handshake, arm the health deadline, and — on a
   * reconnect — pull every group the client already holds a cursor for.
   *
   * The attempt counter is deliberately *not* reset here: a socket that
   * merely opened has not been proven healthy yet. Resetting on open is what let a server that
   * accepts and immediately drops every attempt keep every reconnect delay at the base value
   * forever. `#openedAt` and `#healthyTimer` are what {@link #tryResetBackoff} checks against —
   * see that method for why one inbound message is not enough either.
   *
   * A reconnect — as opposed to the transport's first ever connect — also pulls every group the
   * client holds a cursor for: a gap opened while the socket was down would
   * otherwise surface only if a later hint happened to reveal it, which in a quiet group may never
   * happen. `attempt > 0` at this point is exactly "a reconnect": `connect()` starts it at zero and
   * only `#scheduleReconnect` ever increments it, always before the attempt that follows.
   *
   * The first open pulls too, but only once the server has acknowledged the handshake (see
   * {@link #handshake}): hints reach this socket only after the server has adopted it, so a change
   * made between the app's start-up read and that moment would otherwise reach the page by no hint.
   *
   * The handshake is *not* put on {@link #enqueue}'s chain. That chain serialises cursor decisions so
   * hints are applied in arrival order; a handshake touches no cursor, and chaining it would delay
   * every inbound hint until the server acknowledged the handshake — up to
   * `handshakeAttempts × handshakeAckTimeout`, ten seconds by default. A hint that arrives while the
   * handshake is unanswered is decided immediately.
   *
   * The cursor snapshot is therefore taken at whatever moment the handshake runs, so it may be
   * fresher or staler than the cursors were when the socket opened. A stale floor is safe: the server
   * replays changes the client has already applied, and those land in {@link ApplyStatus.Duplicate},
   * never in a gap. This is a resume hint, not an authorization decision — auth happens at the
   * upgrade, and the reconnect gate runs before a socket is opened at all.
   */
  #handleOpen(socket: ManagedSocket): void {
    if (this.#socket !== socket) return
    this.#clearConnectTimer()
    const isReconnect = this.#attempt > 0
    this.#openedAt = this.#clock.now()
    this.#healthyTimer = this.#clock.setTimeout(
      () => this.#tryResetBackoff(),
      this.#minHealthyMs,
    )
    this.#setStatus(TransportStatus.Open)
    this.#startHeartbeat()
    void this.#handshake(isReconnect, socket).catch((error: unknown) =>
      this.#report(toError(error))
    )
    if (isReconnect) this.#enqueue(() => this.#pullHeldCursors())
  }

  /** The socket never opened in time. Abandon the attempt and let the close path reconnect. */
  #handleConnectTimeout(socket: ManagedSocket): void {
    this.#connectTimer = null
    if (this.#socket !== socket || socket.state === SocketState.Open) return
    this.#report(new ConnectTimeoutError(this.#connectTimeoutMs))
    try {
      socket.close(1001, "connect timeout")
    } catch {
      // A transport that cannot even close is treated as already gone.
    }
    if (this.#socket === socket) {
      this.#forgetSocket()
      this.#scheduleReconnect()
    }
  }

  /**
   * One inbound frame.
   *
   * Everything decoded here is one of: liveness, an acknowledgement, or a change hint. The first
   * two are handled locally; a hint goes through the cursor and the serialised apply chain, so
   * hints are decided in arrival order even when the cursor store is asynchronous.
   *
   * A frame arriving is one half of what proves the connection healthy and resets the backoff
   * counter; {@link #tryResetBackoff} is the other half. Any frame counts
   * toward this, decodable or not: bytes arriving at all is one signal of health, though on its own
   * — see that method — it is not enough.
   */
  #handleMessage(socket: ManagedSocket, data: string): void {
    if (this.#socket !== socket) return
    this.#messageReceived = true
    this.#tryResetBackoff()
    const result = this.#codec.decode(data)
    if (!result.ok) {
      this.#report(new Error(`dropped a malformed frame: ${result.reason}`))
      return
    }

    switch (result.message.kind) {
      case "server.ping":
        this.#send({
          kind: "client.pong",
          ...(result.message.id ? { id: result.message.id } : {}),
        })
        return
      case "server.pong":
        this.#clearPongTimer()
        return
      case "server.ack":
        this.#settleAck(result.message.ackId, result.message)
        this.#emitFrame(result.message)
        return
      case "server.result":
        this.#settleCall(result.message.requestId, (call) =>
          call.deferred.resolve(
            result.message.kind === "server.result" ? result.message.payload : undefined,
          ))
        this.#emitFrame(result.message)
        return
      case "server.error": {
        const { requestId, code, message, details, reason, fields } = result.message
        this.#settleCall(
          requestId,
          (call) =>
            call.deferred.reject(
              new RealtimeRequestError(code, message, details, { reason, fields }),
            ),
        )
        this.#emitFrame(result.message)
        return
      }
      case "change.hint": {
        const hint: AppliedHint = {
          groupId: result.message.groupId,
          ...(result.message.aggregate !== undefined
            ? { aggregate: result.message.aggregate }
            : {}),
          sequence: result.message.sequence,
        }
        this.#emitFrame(result.message)
        this.#enqueue(() => this.#applyHint(hint))
        return
      }
      default:
        this.#report(
          new Error(
            `dropped a frame sent in the wrong direction: ${result.message.kind}`,
          ),
        )
    }
  }

  /**
   * Decide one hint against the durable cursor, then fetch before the position moves.
   *
   * A hint carries no payload — only a sequence — so its arrival is never proof the client holds
   * the data. Duplicate or older than the cursor → nothing new arrived,
   * ignored, no pull. Anything else — a genuine gap or a hint that is merely the next sequence — is
   * pulled first, with the range the client still needs; only once that pull has actually succeeded
   * is `cursors.apply` called, which is the one place the durable position moves. A failed pull
   * leaves the cursor exactly where it was, and a hint that turns out to still be a gap after the
   * pull (the app's own pull handler did not catch it up) is left for the next one, exactly as
   * before.
   */
  async #applyHint(hint: AppliedHint): Promise<void> {
    const cursor = await this.#options.cursors.cursorFor(hint.groupId)
    if (hint.sequence <= cursor) return

    const ok = await this.#runPull({
      groupId: hint.groupId,
      since: cursor,
      received: hint.sequence,
    })
    if (!ok) return

    const outcome = await this.#options.cursors.apply(hint)
    this.#options.cursors.markSynced?.()
    if (outcome.status === ApplyStatus.Applied) {
      for (const handler of this.#changeHandlers) {
        callListener(`an onChange`, handler, hint, outcome)
      }
    }
  }

  /**
   * Pull every group the client already holds a cursor for: after a reconnect and after the first
   * handshake. A cold client — no cursors yet — has nothing to pull; its first fetch is the app's
   * own bootstrap, which this package does not own (see the module doc, "Explicitly not
   * implemented"). The app pulls at the right moment through
   * {@link ClientTransport.onHandshakeAcknowledged}.
   */
  async #pullHeldCursors(): Promise<void> {
    const request = await this.#options.cursors.syncRequest()
    for (const cursor of request.cursors) {
      const ok = await this.#runPull({
        groupId: cursor.groupId,
        since: cursor.sequence,
        received: cursor.sequence,
      })
      if (ok) this.#options.cursors.markSynced?.()
    }
  }

  /**
   * Run the app's REST pull, surfacing a failure instead of swallowing it. Returns whether it
   * succeeded; the caller decides what — if anything — may be persisted as a result.
   *
   * Pulls run one at a time on the cursor chain, so each gets a deadline on the injected clock: a
   * pull that has not settled by then is aborted, reported as {@link PullTimeoutError} and counts
   * as failed, so its cursor stays and the next hint or reconnect pulls the same range again.
   * Whatever it does after that is ignored. `stop()` abandons the pull in flight without a report,
   * and a stopped transport starts none, so it leaves no timer behind.
   */
  #runPull(gap: GapReport): Promise<boolean> {
    if (this.#stopped) return Promise.resolve(false)
    const controller = new AbortController()
    return new Promise<boolean>((resolve) => {
      let done = false
      const finish = (ok: boolean, error?: Error) => {
        if (done) return
        done = true
        this.#clock.clearTimeout(timer)
        this.#abandonPull = null
        if (error) this.#report(error)
        resolve(ok)
      }
      const timer = this.#clock.setTimeout(() => {
        const error = new PullTimeoutError(gap.groupId, this.#pullTimeoutMs)
        controller.abort(error)
        finish(false, error)
      }, this.#pullTimeoutMs)
      this.#abandonPull = () => {
        controller.abort()
        finish(false)
      }
      new Promise<void>((pulled) => pulled(this.#options.pull(gap, { signal: controller.signal })))
        .then(() => finish(true), (error: unknown) => finish(false, toError(error)))
    })
  }

  /**
   * Announce the client's real cursors on connect.
   *
   * A handshake that fails is reported as degraded, never retried forever and never allowed to
   * throw into the void: a socket that cannot handshake can still receive hints, and the REST pull
   * path is correct on its own.
   *
   * On the first open (`isReconnect` false) the handshake's outcome also starts one pull of every
   * held cursor, whether it was acknowledged or not. The server only sends hints to a socket it has
   * adopted, so a change made after the app's start-up read and before the adoption would never
   * reach the page. A lost acknowledgement does not mean the socket was not adopted:
   * such a socket still receives hints, so the pull runs then too. A first socket that closed before
   * the outcome is skipped, because the reconnect pulls straight away in {@link #handleOpen}. The transport does not de-duplicate: an app that also pulls on
   * its own first open simply pulls twice.
   */
  async #handshake(isReconnect: boolean, socket: ManagedSocket): Promise<void> {
    const request = await this.#options.cursors.syncRequest()
    const frame: ClientMessage = {
      kind: "client.sync",
      cursors: toWireCursors(request.cursors),
      fromStart: request.fromStart,
    }
    let failure: Error | null = null
    const stops = this.#stops
    try {
      await this.request(frame, {
        timeoutMs: this.#handshakeAckTimeoutMs,
        maxAttempts: this.#handshakeAttempts,
      })
    } catch (error) {
      // A deliberate stop rejects the unanswered handshake. That is not a degraded sync, and
      // nothing is left to pull or announce. A `connect()` in the same tick has already cleared
      // `#stopped`, so the count of stops decides.
      if (this.#stops !== stops) return
      failure = toError(error)
      this.#report(failure)
    }
    // Queued before any listener runs, so a listener that throws cannot cancel the pull. A socket
    // that is gone by now is skipped: the open that replaces it is a reconnect and pulls itself.
    const stillOpen = this.#socket === socket && socket.state === SocketState.Open
    if (!isReconnect && !this.#stopped && stillOpen) this.#enqueue(() => this.#pullHeldCursors())
    if (failure) {
      for (const handler of this.#degradedHandlers) {
        callListener(`an onSyncDegraded`, handler, failure)
      }
    } else if (!this.#stopped) {
      for (const handler of this.#acknowledgedHandlers) {
        callListener(`an onHandshakeAcknowledged`, handler, { reconnect: isReconnect })
      }
    }
  }

  /**
   * Reset the reconnect backoff to zero, but only once both are true: at least one message has
   * arrived, and the socket has been open for at least `minHealthyMs`.
   *
   * Called from two places, because either condition can be satisfied first: {@link #handleMessage}
   * calls it on every inbound frame, for the case where the socket has already been open long
   * enough by the time a message shows up; {@link #handleOpen} arms `#healthyTimer` to call it once
   * more at the `minHealthyMs` deadline, for the case where a message already arrived earlier than
   * that. Either caller is a no-op until both conditions hold, which is what stops a peer that sends
   * one frame and drops immediately from resetting the counter on every attempt — the earlier bug
   * this method replaces reset on the message alone, so that peer reset it for free, every time.
   */
  #tryResetBackoff(): void {
    if (this.#attempt === 0) return
    if (!this.#messageReceived) return
    if (this.#openedAt === null) return
    if (this.#clock.now() - this.#openedAt < this.#minHealthyMs) return
    this.#attempt = 0
  }

  /** The socket closed. Reconnect unless the transport was stopped or a gate refused. */
  #handleClose(socket: ManagedSocket, info: SocketCloseInfo): void {
    if (this.#socket !== socket) return
    this.#clearTimers()
    this.#forgetSocket()
    this.#rejectAllPending(
      new ConnectionLostError(`closed with code ${info.code}`),
    )
    if (this.#stopped) {
      this.#setStatus(TransportStatus.Stopped)
      return
    }
    this.#scheduleReconnect()
  }

  /** Back off, then try again through the gate. */
  #scheduleReconnect(): void {
    if (this.#stopped) {
      this.#setStatus(TransportStatus.Stopped)
      return
    }
    this.#clearReconnectTimer()
    const delay = retryDelay({
      ...this.#backoff,
      attempt: this.#attempt,
      random: this.#random,
    })
    this.#attempt += 1
    this.#setStatus(TransportStatus.Reconnecting)
    this.#reconnectTimer = this.#clock.setTimeout(() => {
      this.#reconnectTimer = null
      this.#reconnect()
    }, delay)
  }

  /**
   * Starts a reconnect attempt that replaces any attempt still waiting on the gate.
   *
   * It is not put on {@link #enqueue}'s chain: an attempt touches no cursor, and a pull that never
   * settles would hold it there for ever. The pull after the open stays on the chain. The attempt
   * starts a microtask later, so several calls in one tick (two `resume()`s) make one attempt.
   */
  #reconnect(): void {
    const id = ++this.#reconnects
    Promise.resolve()
      .then(() => this.#attemptReconnect(id))
      .catch((error: unknown) => this.#report(toError(error)))
  }

  /**
   * One reconnect attempt.
   *
   * The gate is asked first. A refusal stops the transport, as `stop()` does — a signed-out client
   * retrying forever is how a server ends up with a reconnect storm. A gate that *throws* has not
   * answered, so the attempt is deferred to the next backoff step rather than being treated as
   * permission. An attempt that `stop()`, `connect()` or a newer attempt replaced while the gate
   * was answering does nothing.
   */
  async #attemptReconnect(id: number): Promise<void> {
    const current = () => !this.#stopped && this.#reconnects === id
    if (!current()) return
    const gate = this.#options.gate
    if (gate) {
      let result: GateResult
      try {
        result = await gate()
      } catch (error) {
        if (!current()) return
        this.#report(toError(error))
        this.#scheduleReconnect()
        return
      }
      if (!current()) return
      if (!result.allowed) {
        this.stop()
        this.#report(new AuthGateError(result.reason ?? "not authenticated"))
        return
      }
    }
    this.#openSocket()
  }

  #startHeartbeat(): void {
    this.#clearHeartbeatTimer()
    this.#heartbeatTimer = this.#clock.setInterval(
      () => this.#ping(),
      this.#heartbeatIntervalMs,
    )
  }

  /**
   * Ping the peer, and arm a deadline for the pong.
   *
   * The guard matters beyond the deadline it is named for. Without it, every unanswered ping would
   * overwrite `#pongTimer` with a new handle and leave the previous one running, uncleared, in the
   * clock: `#clearPongTimer` only ever clears whichever handle the field currently holds, so every
   * earlier timer becomes unreachable and un-cancellable. Each one still fires at its own original
   * deadline — `#handlePongTimeout` reads `this.#socket` fresh, not a closure over the socket that
   * was open when it was armed — so a stale timer from a connection that already failed and
   * reconnected can fire later and close whatever socket happens to be current then, healthy or not.
   * Reverting this guard is behaviourally invisible in a short test (the first, earliest timer always
   * still fires on time), which is why it needs this comment rather than only a test.
   */
  #ping(): void {
    if (this.#status !== TransportStatus.Open) return
    this.#send({ kind: "client.ping" })
    if (this.#pongTimer) return
    this.#pongTimer = this.#clock.setTimeout(
      () => this.#handlePongTimeout(),
      this.#pongTimeoutMs,
    )
  }

  /** The peer stopped answering. Surface it, then close so the reconnect path takes over. */
  #handlePongTimeout(): void {
    this.#pongTimer = null
    this.#report(new PongTimeoutError(this.#pongTimeoutMs))
    const socket = this.#socket
    if (!socket) return
    try {
      socket.close(1001, "pong timeout")
    } catch {
      // Already gone; the reconnect path below still runs.
    }
    if (this.#socket === socket) {
      this.#forgetSocket()
      this.#clearTimers()
      // The socket's handlers are gone with it, so its close event will not reach `#handleClose`:
      // the waiting requests and calls are failed here, or they would hang until their timeout.
      this.#rejectAllPending(new ConnectionLostError(`no pong within ${this.#pongTimeoutMs}ms`))
      this.#scheduleReconnect()
    }
  }

  #attemptSend(pending: PendingRequest): void {
    if (!this.#send(pending.frame)) {
      this.#settleError(pending, new ConnectionLostError("socket is not open"))
      return
    }
    pending.attempts += 1
    pending.timer = this.#clock.setTimeout(
      () => this.#handleAckTimeout(pending),
      pending.timeoutMs,
    )
  }

  /** No ack in time: retry while attempts remain, otherwise fail loudly. */
  #handleAckTimeout(pending: PendingRequest): void {
    if (!this.#pending.has(pending.id)) return
    pending.timer = null
    if (pending.attempts < pending.maxAttempts) {
      this.#attemptSend(pending)
      return
    }
    this.#settleError(
      pending,
      new AckTimeoutError(pending.id, pending.attempts, pending.timeoutMs),
    )
  }

  #settleAck(ackId: string, message: ServerMessage): void {
    const pending = this.#pending.get(ackId)
    if (!pending) return
    if (pending.timer) this.#clock.clearTimeout(pending.timer)
    this.#pending.delete(pending.id)
    pending.deferred.resolve(message)
  }

  #settleError(pending: PendingRequest, error: Error): void {
    if (!this.#pending.delete(pending.id)) return
    if (pending.timer) this.#clock.clearTimeout(pending.timer)
    // A deliberate stop is not an error: the caller still gets the rejection.
    if (!this.#stopped) this.#report(error)
    pending.deferred.reject(error)
  }

  #rejectAllPending(error: Error): void {
    for (const pending of [...this.#pending.values()]) {
      this.#settleError(pending, error)
    }
    // Not reported through `onError`: each caller already holds the rejection.
    for (const id of [...this.#calls.keys()]) {
      this.#settleCall(id, (call) => call.deferred.reject(error))
    }
  }

  /** Register one command or query, send it, and start its timeout. */
  #call(frame: ClientMessage & { id: string }, options: CallOptions): Promise<unknown> {
    const socket = this.#socket
    if (!socket || socket.state !== SocketState.Open) {
      return Promise.reject(new ConnectionLostError("no open socket to send on"))
    }
    let encoded: string
    try {
      encoded = this.#codec.encode(frame)
    } catch (error) {
      return Promise.reject(new RealtimeRequestError("bad_request", toError(error).message))
    }
    const deferred = createDeferred<unknown>()
    // The caller's await still receives the rejection; this only stops an ignored one from being
    // unhandled.
    void deferred.promise.catch(() => {})
    const timeoutMs = options.timeoutMs ?? this.#requestTimeoutMs
    const timer = this.#clock.setTimeout(
      () =>
        this.#settleCall(frame.id, (call) =>
          call.deferred.reject(
            new RequestTimeoutError(frame.id, timeoutMs),
          )),
      timeoutMs,
    )
    this.#calls.set(frame.id, { deferred, timer })
    try {
      socket.send(encoded)
    } catch (error) {
      this.#settleCall(frame.id, (call) =>
        call.deferred.reject(
          new ConnectionLostError(`send failed: ${toError(error).message}`),
        ))
    }
    return deferred.promise
  }

  /** Settle a pending call once. An unknown id — a late answer after a timeout — is ignored. */
  #settleCall(id: string, settle: (call: PendingCall) => void): void {
    const call = this.#calls.get(id)
    if (!call) return
    this.#calls.delete(id)
    this.#clock.clearTimeout(call.timer)
    settle(call)
  }

  /** Encode and hand one frame to the socket. Requires an open socket. */
  #send(message: ClientMessage): boolean {
    const socket = this.#socket
    if (!socket || socket.state !== SocketState.Open) return false
    let frame: string
    try {
      frame = this.#codec.encode(message)
    } catch (error) {
      this.#report(toError(error))
      return false
    }
    try {
      socket.send(frame)
      return true
    } catch (error) {
      this.#report(toError(error))
      return false
    }
  }

  /** Serialise cursor work so hints are decided in arrival order. */
  #enqueue(task: () => Promise<void>): void {
    this.#hintChain = this.#hintChain.then(task).catch((error: unknown) => {
      this.#report(toError(error))
    })
  }

  #emitFrame(message: ServerMessage): void {
    for (const handler of this.#frameHandlers) callListener(`an onFrame`, handler, message)
  }

  #report(error: Error): void {
    this.#lastError = error
    for (const handler of this.#errorHandlers) callListener(`an onError`, handler, error)
    if (this.#options.onError) callListener(`the onError option`, this.#options.onError, error)
    this.#emitStatus()
  }

  #setStatus(status: TransportStatus): void {
    this.#status = status
    this.#emitStatus()
  }

  #emitStatus(): void {
    const snapshot = this.statusSnapshot
    for (const handler of this.#statusHandlers) callListener(`an onStatus`, handler, snapshot)
  }

  #nextFrameId(): string {
    this.#frameCounter += 1
    return `frame-${this.#frameCounter}`
  }

  #clearHeartbeatTimer(): void {
    if (!this.#heartbeatTimer) return
    this.#clock.clearInterval(this.#heartbeatTimer)
    this.#heartbeatTimer = null
  }

  #clearPongTimer(): void {
    if (!this.#pongTimer) return
    this.#clock.clearTimeout(this.#pongTimer)
    this.#pongTimer = null
  }

  #clearConnectTimer(): void {
    if (!this.#connectTimer) return
    this.#clock.clearTimeout(this.#connectTimer)
    this.#connectTimer = null
  }

  #clearReconnectTimer(): void {
    if (!this.#reconnectTimer) return
    this.#clock.clearTimeout(this.#reconnectTimer)
    this.#reconnectTimer = null
  }

  #clearHealthyTimer(): void {
    if (!this.#healthyTimer) return
    this.#clock.clearTimeout(this.#healthyTimer)
    this.#healthyTimer = null
  }

  #clearTimers(): void {
    this.#clearHeartbeatTimer()
    this.#clearPongTimer()
    this.#clearConnectTimer()
    this.#clearReconnectTimer()
    this.#clearHealthyTimer()
  }
}

/** A promise whose settlement is controlled from outside. */
function createDeferred<T>(): Deferred<T> {
  let resolveFn: ((value: T) => void) | null = null
  let rejectFn: ((error: Error) => void) | null = null
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve
    rejectFn = reject
  })
  return {
    promise,
    resolve: (value) => resolveFn?.(value),
    reject: (error) => rejectFn?.(error),
  }
}

/** Normalize an unknown thrown value. */
function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}
