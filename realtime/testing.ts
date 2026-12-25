/**
 * Deterministic test doubles: clock, socket, storage, random source, fan-out.
 *
 * Shipped rather than hidden in `*.test.ts` because a host application needs the same doubles to
 * test its own wiring, and because "testable without a network, a browser or a sleep" is a promise
 * this package makes. Everything here is dependency-free: no fake-timer library, no
 * mocking framework.
 *
 * ```bash
 * deno task test realtime/      # unit tier, this package (docs/testing.md has the tiers)
 * deno task test:integration   # integration tier, the whole workspace
 * deno task test:integration realtime/   # integration tier, this package
 * ```
 *
 * Almost all of the unit tier has no sleeps, no network, no extra permissions: `FakeClock`
 * fires timers only when a test advances it, `FakeSocket` is driven by the test
 * as the peer, and `MemoryKeyValueStore` stands in for storage. The one exception is
 * `clock.test.ts`, which exercises `createSystemClock` — the adapter over the real platform
 * timers — and so waits on a handful of short real `setTimeout`s to prove a callback fires or a
 * handle actually cancels it; every other suite in this tier stays on `FakeClock` and sleeps
 * nothing.
 *
 * The integration tier (`web-socket-adapter.integration.test.ts`) runs the real
 * adapter against a real WebSocket server the test itself starts on `127.0.0.1`
 * with an ephemeral port (`Deno.serve({ port: 0 })`, `Deno.upgradeWebSocket`). It
 * needs `--allow-net` and no container — nothing it does reaches past loopback —
 * and every server and socket it opens is closed before the test ends, so
 * Deno's resource and op sanitizers stay on.
 *
 * The doubles are exported from `@spy4x/realtime/testing` so a host can test its
 * own wiring without inventing a second set.
 *
 * Dependencies: arktype (the repository's only validator) for the wire schemas,
 * `@spy4x/platform` (`universal/time`) for the plain instant source
 * `clock.ts`'s `TimerClock` extends, `@spy4x/net` (`bounded-body`) for the capped body read in
 * `operations.ts`, and `@std/*` in tests. No WebSocket library, no
 * framework, no Preact, no signals. `web-socket-adapter.ts` is the one file that
 * names the platform `WebSocket` type, and only as a type — it constructs one
 * only in `createWebSocketFactory`, which a browser client calls, and in the
 * integration test, which is Deno-only.
 *
 * @module
 */

import type { TimerClock, TimerHandle } from "./clock.ts"
import type { ServerMessage } from "./codec.ts"
import type { ReadCache } from "./read-cache.ts"
import type { UserFanout } from "./notify.ts"
import type { OutboxChannel } from "./outbox.ts"
import {
  type ManagedSocket,
  type SocketCloseInfo,
  SocketState,
  type Unsubscribe,
} from "./socket-port.ts"

export { MemoryKeyValueStore } from "./storage.ts"
export type { KeyValueStore } from "./storage.ts"

interface FakeTimer {
  readonly id: number
  dueAt: number
  readonly intervalMs: number | null
  readonly callback: () => void
}

/**
 * Clock that only moves when a test moves it.
 *
 * `advance` fires every timer due inside the window in chronological order, lets the microtask
 * queue drain after each firing, and repeats until nothing else is due — so a callback that
 * schedules a follow-up timer (a reconnect, a retry) is exercised in one call. No test in this
 * package sleeps, and `pendingTimers` is how a test asserts a transport leaked nothing.
 */
export class FakeClock implements TimerClock {
  #now = 0
  readonly #timers = new Map<number, FakeTimer>()
  #nextId = 1

  now(): number {
    return this.#now
  }

  setInterval(callback: () => void, ms: number): TimerHandle {
    return this.#schedule(callback, ms, ms)
  }

  setTimeout(callback: () => void, ms: number): TimerHandle {
    return this.#schedule(callback, ms, null)
  }

  clearInterval(handle: TimerHandle): void {
    this.#timers.delete(handle.id)
  }

  clearTimeout(handle: TimerHandle): void {
    this.#timers.delete(handle.id)
  }

  /** Timers still scheduled. A stopped transport must leave this at zero. */
  get pendingTimers(): number {
    return this.#timers.size
  }

  /** Move the clock forward, firing everything due on the way. */
  async advance(ms: number): Promise<void> {
    const target = this.#now + Math.max(0, ms)
    for (let guard = 0; guard < 10_000; guard++) {
      const next = this.#nextDue(target)
      if (!next) {
        this.#now = target
        return
      }
      this.#now = next.dueAt
      if (next.intervalMs === null) this.#timers.delete(next.id)
      else next.dueAt = this.#now + next.intervalMs
      next.callback()
      await drainMicrotasks()
    }
    throw new Error("advance: a timer rescheduled itself without bound")
  }

  #schedule(
    callback: () => void,
    ms: number,
    intervalMs: number | null,
  ): TimerHandle {
    const id = this.#nextId++
    this.#timers.set(id, {
      id,
      dueAt: this.#now + Math.max(0, ms),
      intervalMs,
      callback,
    })
    return { id }
  }

  #nextDue(target: number): FakeTimer | null {
    let found: FakeTimer | null = null
    for (const timer of this.#timers.values()) {
      if (timer.dueAt > target) continue
      if (
        !found || timer.dueAt < found.dueAt ||
        (timer.dueAt === found.dueAt && timer.id < found.id)
      ) {
        found = timer
      }
    }
    return found
  }
}

/** Options for {@link FakeSocket}. */
export interface FakeSocketOptions {
  /**
   * Enforce the close codes a browser `WebSocket.close()` accepts: `1000` or `3000..4999`.
   *
   * Defaults to `false` so server-side tests (which legitimately close with `1001`) keep working.
   */
  clientCloseCodes?: boolean
}

/** Options for {@link FakeSocketFactory}. */
export interface FakeSocketFactoryOptions extends FakeSocketOptions {
  /**
   * Whether a created socket opens immediately.
   *
   * `true` (default) models a healthy server; `false` leaves every socket connecting until a test
   * calls {@link FakeSocket.openFromPeer}, which is how the connect-attempt timeout is exercised.
   */
  autoOpen?: boolean
}

/** In-memory socket: what a test drives, with no network and no WebSocket global. */
export class FakeSocket implements ManagedSocket {
  /** The URL the socket was opened with. */
  readonly url: string
  /** Frames handed to `send`, in order. */
  readonly sent: string[] = []
  /** Every `close` call, in order, including reaps the registry performed. */
  readonly closeCalls: { code: number; reason: string }[] = []
  readonly #openHandlers = new Set<() => void>()
  readonly #messageHandlers = new Set<(data: string) => void>()
  readonly #closeHandlers = new Set<(info: SocketCloseInfo) => void>()
  readonly #clientCloseCodes: boolean
  #state: SocketState = SocketState.Connecting
  #sendError: Error | null = null
  #bufferedAmount = 0

  /** Creates a socket for `url`, still connecting. */
  constructor(url: string, options: FakeSocketOptions = {}) {
    this.url = url
    this.#clientCloseCodes = options.clientCloseCodes ?? false
  }

  /** Where the socket is in its life. */
  get state(): SocketState {
    return this.#state
  }

  /** Bytes a test has told this socket to report as queued. Zero unless `setBufferedAmount` was called. */
  get bufferedAmount(): number {
    return this.#bufferedAmount
  }

  /** Simulate a peer that is not draining: a registry checking `bufferedAmount` should back off sending. */
  setBufferedAmount(bytes: number): void {
    this.#bufferedAmount = bytes
  }

  /** Frames received, parsed. Throws on a frame that is not JSON, which is itself a test failure. */
  frames(): unknown[] {
    return this.sent.map((frame) => JSON.parse(frame))
  }

  /** Records `data` in `sent`, or throws the error a test set. */
  send(data: string): void {
    if (this.#sendError) {
      const error = this.#sendError
      this.#sendError = null
      throw error
    }
    if (this.#state !== SocketState.Open) {
      throw new Error(`send while ${SocketState[this.#state]}`)
    }
    this.sent.push(data)
  }

  /**
   * Close the socket, the way a real one does: `state` moves to `Closing` immediately and the
   * `close` event — and the move to `Closed` — happens on a later microtask.
   *
   * A real `WebSocket.close()` does not close synchronously; a caller that reads `state` right
   * after calling it sees `Closing`, and code that assumes otherwise has to be wrong in a way a test
   * can catch. `closeCalls` still records the call
   * immediately, so a test asserting *that* a close was requested does not need to await anything.
   *
   * The close event reports a clean close of an open socket as `abnormal: false` with the given
   * code. Closing before the connection opened never completes a handshake, so it reports
   * `abnormal: true` with code 1006, as a real socket does (browsers say 1006, Deno says 0).
   */
  close(code = 1000, reason = ""): void {
    if (
      this.#clientCloseCodes &&
      !(Number.isInteger(code) && (code === 1000 || (code >= 3000 && code <= 4999)))
    ) {
      throw new DOMException(
        `The close code must be either 1000 or in the range of 3000 to 4999: received ${code}`,
        "InvalidAccessError",
      )
    }
    this.closeCalls.push({ code, reason })
    if (this.#state === SocketState.Closing || this.#state === SocketState.Closed) return
    // A close before the connection opened never completes a handshake, so a real socket reports it
    // as abnormal (code 1006 in browsers, 0 in Deno); a close of an open socket is clean.
    const beforeOpen = this.#state === SocketState.Connecting
    this.#state = SocketState.Closing
    queueMicrotask(() =>
      this.#shutdown(
        beforeOpen ? { code: 1006, reason: "", abnormal: true } : { code, reason, abnormal: false },
      )
    )
  }

  /** Calls `handler` when the socket opens. */
  onOpen(handler: () => void): Unsubscribe {
    this.#openHandlers.add(handler)
    return () => this.#openHandlers.delete(handler)
  }

  /** Calls `handler` with each frame a test delivers. */
  onMessage(handler: (data: string) => void): Unsubscribe {
    this.#messageHandlers.add(handler)
    return () => this.#messageHandlers.delete(handler)
  }

  /** Calls `handler` when the socket closes. */
  onClose(handler: (info: SocketCloseInfo) => void): Unsubscribe {
    this.#closeHandlers.add(handler)
    return () => this.#closeHandlers.delete(handler)
  }

  /** The peer accepted the connection. Fires the open handlers. */
  openFromPeer(): void {
    if (
      this.#state === SocketState.Open || this.#state === SocketState.Closing ||
      this.#state === SocketState.Closed
    ) return
    this.#state = SocketState.Open
    for (const handler of [...this.#openHandlers]) handler()
  }

  /**
   * The peer dropped the connection. Fires the close handlers.
   *
   * Like a real `WebSocket`, the close counts as abnormal only when no close handshake finished,
   * which is code `1006`; a peer that closes with any other code, `1000` or not, is a clean close.
   */
  dropFromPeer(code = 1006, reason = "connection lost"): void {
    this.#shutdown({ code, reason, abnormal: code === 1006 })
  }

  /** Deliver one frame from the peer. Ignored once the socket is closed. */
  receive(data: string): void {
    if (this.#state !== SocketState.Open) return
    for (const handler of [...this.#messageHandlers]) handler(data)
  }

  /** Make the next `send` throw, to exercise send-failure handling. */
  failNextSend(error: Error = new Error("send failed")): void {
    this.#sendError = error
  }

  #shutdown(info: SocketCloseInfo): void {
    if (this.#state === SocketState.Closed) return
    this.#state = SocketState.Closed
    for (const handler of [...this.#closeHandlers]) handler(info)
  }
}

/** Creates {@link FakeSocket}s and keeps them, so a test can act as the server. */
export class FakeSocketFactory {
  /** Every socket opened, in order. */
  readonly sockets: FakeSocket[] = []
  readonly #autoOpen: boolean
  readonly #clientCloseCodes: boolean

  /** Creates a factory; its sockets open on their own unless `autoOpen` is false. */
  constructor(options: FakeSocketFactoryOptions = {}) {
    this.#autoOpen = options.autoOpen ?? true
    this.#clientCloseCodes = options.clientCloseCodes ?? false
  }

  /** Opens a {@link FakeSocket} for `url` and keeps it in `sockets`. */
  open(url: string): FakeSocket {
    const socket = new FakeSocket(url, { clientCloseCodes: this.#clientCloseCodes })
    this.sockets.push(socket)
    if (this.#autoOpen) socket.openFromPeer()
    return socket
  }

  /** The most recent socket. Throws when nothing has been created yet. */
  get latest(): FakeSocket {
    const socket = this.sockets.at(-1)
    if (!socket) throw new Error("no socket has been created yet")
    return socket
  }
}

/**
 * Uniform source in `[0, 1)` that replays fixed values.
 *
 * The last value repeats once the list is exhausted, so a test can advance through several
 * reconnect attempts without counting them.
 */
export function sequenceRandom(values: readonly number[]): () => number {
  if (values.length === 0) {
    throw new Error("sequenceRandom needs at least one value")
  }
  let index = 0
  return () => {
    const value = values[Math.min(index, values.length - 1)]
    index += 1
    return value ?? 0
  }
}

/**
 * Fan-out that records what it was asked to deliver.
 *
 * `userIds()` exists so a test can implement the fail-open regression deliberately — the broadcast
 * a naive notifier would reach for — and prove the fail-closed test catches it.
 */
export class RecordingFanout implements UserFanout {
  /** Every `sendToUsers` call, in order. */
  readonly calls: { userIds: string[]; message: ServerMessage }[] = []
  readonly #socketsPerUser: Map<string, number>

  /** Creates a fan-out that reports `socketsPerUser[userId]` sockets per user, `0` when absent. */
  constructor(socketsPerUser: Record<string, number> = {}) {
    this.#socketsPerUser = new Map(Object.entries(socketsPerUser))
  }

  /** Every user the server could name. Not part of {@link UserFanout}. */
  userIds(): string[] {
    return [...this.#socketsPerUser.keys()].sort()
  }

  /** Records the call and returns the summed socket count of the listed users. */
  sendToUsers(userIds: readonly string[], message: ServerMessage): number {
    this.calls.push({ userIds: [...userIds], message })
    let delivered = 0
    for (const userId of userIds) {
      delivered += this.#socketsPerUser.get(userId) ?? 0
    }
    return delivered
  }
}

/**
 * One end of a fake `BroadcastChannel` (an `OutboxChannel`). A message reaches the other end's
 * listeners, never its own, in a later microtask, as a real channel delivers it later. `posted`
 * counts what this end sent. After `close`, this end hears nothing, and a post to it throws an
 * `InvalidStateError` `DOMException`, as a real channel's does. Make a connected pair with
 * {@link channelPair}.
 */
export class FakeChannel implements OutboxChannel {
  /** How many messages this end posted; a post that threw because the end was closed is not one. */
  posted = 0
  /** The other end. */
  peer?: FakeChannel
  /** Whether `close` was called: nothing reaches this end, and posting to it throws. */
  closed = false
  readonly #listeners: (() => void)[] = []
  /**
   * Counts the message and delivers it to the other end's listeners in a later microtask. Throws
   * an `InvalidStateError` `DOMException` once this end is closed, as a real `BroadcastChannel`
   * does.
   */
  postMessage(_message: unknown): void {
    if (this.closed) throw new DOMException("BroadcastChannel is closed", "InvalidStateError")
    this.posted++
    const peer = this.peer
    if (!peer) return
    queueMicrotask(() => peer.#deliver())
  }
  /** Adds a listener for messages from the other end. */
  addEventListener(_type: "message", listener: () => void): void {
    this.#listeners.push(listener)
  }
  /** Stops delivery to this end and makes a post to it throw, as a test's `finally` does. */
  close(): void {
    this.closed = true
  }
  #deliver(): void {
    if (this.closed) return
    for (const listener of this.#listeners) listener()
  }
}

/** Two connected ends of a fake channel, as two tabs opening one `BroadcastChannel` name. */
export function channelPair(): [FakeChannel, FakeChannel] {
  const a = new FakeChannel()
  const b = new FakeChannel()
  a.peer = b
  b.peer = a
  return [a, b]
}

/** Let queued microtasks run, so an awaited chain settles inside a test's own tick. */
export async function drainMicrotasks(turns = 16): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve()
}

/**
 * A {@link ReadCache} in memory, for tests that have no IndexedDB. It keeps the rule of the real
 * cache that nothing is saved after `clear`. `entries` is the device: a second cache over the same
 * map finds what the first one saved. Values are cloned on the way in and on the way out, as IndexedDB does.
 */
export function createMemoryReadCache(
  now: () => number = () => 0,
  entries: Map<string, { value: unknown; savedAt: number }> = new Map(),
): ReadCache {
  let cleared = false
  return {
    get<T>(key: string) {
      const entry = entries.get(key)
      return Promise.resolve(
        entry && ({ value: structuredClone(entry.value), savedAt: entry.savedAt } as {
          value: T
          savedAt: number
        }),
      )
    },
    set(key, value) {
      const savedAt = now()
      if (!cleared) entries.set(key, { value: structuredClone(value), savedAt })
      return Promise.resolve(savedAt)
    },
    delete(key) {
      entries.delete(key)
      return Promise.resolve()
    },
    clear() {
      cleared = true
      entries.clear()
      return Promise.resolve()
    },
  }
}
