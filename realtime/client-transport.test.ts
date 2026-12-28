/**
 * Client transport: handshake cursors, fetch-before-apply, acks, heartbeat, backoff, gate.
 *
 * Every case is driven by `FakeClock` and `FakeSocket` — no sleep, no network, no `--allow-net`.
 * The cases that matter most are the ones ADR 002 (Seed's decision record
 * `docs/decisions/002-realtime-transport-and-sync.md` in `spy4x/seed`) is built on: the handshake
 * advertises the cursor the client actually holds (not a hardcoded `0`); a hint — contiguous or
 * not — triggers a pull and the cursor moves only once that pull succeeds; a reconnect pulls every
 * held cursor once, unprompted; and the reconnect backoff resets only once a message has actually
 * arrived, not merely because a socket opened.
 */

import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"

import { type BackoffConfig, nextBackoffDelay } from "./backoff.ts"
import type { ServerMessage } from "./codec.ts"
import type { GapReport } from "./cursor.ts"
import {
  AckTimeoutError,
  AuthGateError,
  ClientTransport,
  type ClientTransportOptions,
  ConnectionLostError,
  ConnectTimeoutError,
  type CursorPort,
  type GateResult,
  GateTimeoutError,
  PongTimeoutError,
  PullTimeoutError,
  RequestTimeoutError,
  TransportStatus,
} from "./client-transport.ts"
import { RealtimeRequestError } from "./errors.ts"
import { ApplyStatus, PersistentCursorStore } from "./cursor.ts"
import {
  drainMicrotasks,
  FakeClock,
  FakeSocketFactory,
  MemoryKeyValueStore,
  sequenceRandom,
} from "./testing.ts"
import { SocketState } from "./socket-port.ts"

const URL = "wss://api.example.test/ws"

interface HarnessOptions {
  /** Whether a created socket opens immediately. `false` exercises the connect timeout. */
  autoOpen?: boolean
  gate?: () => GateResult | Promise<GateResult>
  gateTimeoutMs?: number
  random?: () => number
  backoff?: Partial<BackoffConfig>
  heartbeatIntervalMs?: number
  pongTimeoutMs?: number
  connectTimeoutMs?: number
  ackTimeoutMs?: number
  requestTimeoutMs?: number
  handshakeAckTimeoutMs?: number
  handshakeAttempts?: number
  /** Pre-seeded durable cursors, as a warm client would have. */
  cursors?: Record<string, number>
  cursorsPort?: (store: PersistentCursorStore) => CursorPort
  pull?: (
    gap: GapReport,
    options: { signal: AbortSignal },
  ) => void | number | Promise<void | number>
  pullTimeoutMs?: number
}

interface Harness {
  clock: FakeClock
  factory: FakeSocketFactory
  store: PersistentCursorStore
  storage: MemoryKeyValueStore
  transport: ClientTransport
  gaps: GapReport[]
  errors: Error[]
  degraded: Error[]
  /** Connect, then acknowledge the handshake the way a server would. */
  open: () => Promise<void>
  /** Acknowledge the newest unacknowledged `client.sync` frame. */
  settleHandshake: () => void
}

function createHarness(options: HarnessOptions = {}): Harness {
  const clock = new FakeClock()
  const factory = new FakeSocketFactory({
    autoOpen: options.autoOpen ?? true,
    clientCloseCodes: true,
  })
  const storage = new MemoryKeyValueStore()
  const store = new PersistentCursorStore({ storage, clock })
  for (const [groupId, sequence] of Object.entries(options.cursors ?? {})) {
    store.advanceTo(groupId, sequence)
  }

  const gaps: GapReport[] = []
  const errors: Error[] = []
  const degraded: Error[] = []

  const transportOptions: ClientTransportOptions = {
    url: URL,
    socketFactory: (url: string) => factory.open(url),
    clock,
    cursors: options.cursorsPort ? options.cursorsPort(store) : store,
    pull: (gap, pullOptions) => {
      gaps.push(gap)
      return options.pull?.(gap, pullOptions)
    },
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? 1_000,
    pongTimeoutMs: options.pongTimeoutMs ?? 500,
    connectTimeoutMs: options.connectTimeoutMs ?? 7_500,
    ackTimeoutMs: options.ackTimeoutMs ?? 500,
    ...(options.requestTimeoutMs !== undefined
      ? { requestTimeoutMs: options.requestTimeoutMs }
      : {}),
    handshakeAckTimeoutMs: options.handshakeAckTimeoutMs ?? 60_000,
    backoff: options.backoff ??
      { baseMs: 100, factor: 2, maxMs: 400, jitterRatio: 0.5 },
    random: options.random ?? sequenceRandom([1]),
  }
  if (options.gate) transportOptions.gate = options.gate
  if (options.gateTimeoutMs !== undefined) transportOptions.gateTimeoutMs = options.gateTimeoutMs
  if (options.pullTimeoutMs !== undefined) transportOptions.pullTimeoutMs = options.pullTimeoutMs
  if (options.handshakeAttempts !== undefined) {
    transportOptions.handshakeAttempts = options.handshakeAttempts
  }

  const transport = new ClientTransport(transportOptions)
  transport.onError((error) => errors.push(error))
  transport.onSyncDegraded((error) => degraded.push(error))

  const settleHandshake = () => {
    const socket = factory.latest
    const sync = [...socket.frames()].reverse().find((frame) => isKind(frame, "client.sync"))
    if (!sync) return
    const id = (sync as { id?: string }).id
    if (!id) return
    socket.receive(JSON.stringify({ kind: "server.ack", ackId: id }))
  }

  return {
    clock,
    factory,
    store,
    storage,
    transport,
    gaps,
    errors,
    degraded,
    settleHandshake,
    open: async () => {
      transport.connect()
      await drainMicrotasks()
      settleHandshake()
      // The first open's own pull is covered by "pulls every held cursor once after the first
      // handshake acknowledgement"; the other tests start from a quiet record.
      await drainMicrotasks()
      gaps.length = 0
    },
  }
}

function hintFrame(
  groupId: string,
  sequence: number,
  aggregate = "invoice",
): string {
  return JSON.stringify({ kind: "change.hint", groupId, aggregate, sequence })
}

function isKind(frame: unknown, kind: string): boolean {
  return typeof frame === "object" && frame !== null &&
    (frame as ServerMessage).kind === kind
}

function kinds(socket: { frames(): unknown[] }): string[] {
  return socket.frames().map((frame) => (frame as { kind: string }).kind)
}

async function captureError(action: () => Promise<unknown>): Promise<unknown> {
  try {
    await action()
    return null
  } catch (error) {
    return error
  }
}

describe("ClientTransport connection lifecycle", () => {
  it("opens a socket and reports the open status", async () => {
    const harness = createHarness()

    await harness.open()

    expect(harness.transport.status).toBe(TransportStatus.Open)
    expect(harness.factory.sockets.length).toBe(1)
    expect(harness.factory.latest.url).toBe(URL)
  })

  it("ignores a second connect while the socket is already open", async () => {
    const harness = createHarness()

    await harness.open()
    harness.transport.connect()
    await drainMicrotasks()

    expect(harness.factory.sockets.length).toBe(1)
  })

  it("sends a client frame once the socket is open", async () => {
    const harness = createHarness()
    await harness.open()

    const sent = harness.transport.send({ kind: "client.ping" })

    expect(sent).toBe(true)
    expect(kinds(harness.factory.latest)).toContain("client.ping")
  })

  it("refuses to send before the socket is open", () => {
    const harness = createHarness({ autoOpen: false })

    harness.transport.connect()

    expect(harness.transport.send({ kind: "client.ping" })).toBe(false)
    expect(harness.factory.latest.sent).toEqual([])
  })

  it("reports a malformed frame instead of acting on it", async () => {
    const harness = createHarness()
    await harness.open()

    harness.factory.latest.receive("not a frame")

    expect(harness.errors.map((error) => error.message)).toEqual([
      "dropped a malformed frame: frame is not JSON: Unexpected token 'o', \"not a frame\" is not valid JSON",
    ])
  })

  it("drops a frame that only a client may send", async () => {
    const harness = createHarness()
    await harness.open()

    harness.factory.latest.receive(
      JSON.stringify({ kind: "client.sync", cursors: [], fromStart: true }),
    )

    expect(harness.errors.at(-1)?.message).toBe(
      "dropped a frame sent in the wrong direction: client.sync",
    )
  })

  it("answers a server ping with a pong that echoes the frame id", async () => {
    const harness = createHarness()
    await harness.open()

    harness.factory.latest.receive(
      JSON.stringify({ kind: "server.ping", id: "server-1" }),
    )

    expect(harness.factory.latest.frames()).toContainEqual({
      kind: "client.pong",
      id: "server-1",
    })
  })
})

describe("ClientTransport sync handshake", () => {
  it("sends the stored cursor in the handshake, not zero", async () => {
    const harness = createHarness({ cursors: { "group-1": 42 } })

    harness.transport.connect()
    await drainMicrotasks()

    expect(harness.factory.latest.frames()).toEqual([
      {
        kind: "client.sync",
        cursors: [{ groupId: "group-1", sequence: 42 }],
        fromStart: false,
        id: "frame-1",
      },
    ])
  })

  it("sends an explicit cold start when the client holds no cursor", async () => {
    const harness = createHarness()

    harness.transport.connect()
    await drainMicrotasks()

    expect(harness.factory.latest.frames()).toEqual([
      { kind: "client.sync", cursors: [], fromStart: true, id: "frame-1" },
    ])
  })

  it("keeps the handshake pending until the server acknowledges it", async () => {
    const harness = createHarness({ cursors: { "group-1": 7 } })
    harness.transport.connect()
    await drainMicrotasks()

    expect(harness.transport.pendingRequests).toBe(1)

    harness.settleHandshake()

    expect(harness.transport.pendingRequests).toBe(0)
    expect(harness.degraded).toEqual([])
  })

  it("decides a hint while the handshake is still unacknowledged", async () => {
    const harness = createHarness({
      cursors: { "group-1": 4 },
      handshakeAckTimeoutMs: 10_000,
      handshakeAttempts: 2,
      // Wide enough that only the handshake could delay the hint.
      heartbeatIntervalMs: 60_000,
      pongTimeoutMs: 60_000,
    })
    const cursors: number[] = []
    harness.transport.onChange((_hint, outcome) => cursors.push(outcome.cursor))
    harness.transport.connect()
    await drainMicrotasks()

    harness.factory.latest.receive(hintFrame("group-1", 5))
    await drainMicrotasks()

    // The handshake is unanswered and the clock has not moved, yet the hint is decided: cursors are
    // decided in arrival order, not behind an ack that may take ten seconds.
    expect(harness.transport.pendingRequests).toBe(1)
    expect(harness.clock.now()).toBe(0)
    expect(cursors).toEqual([5])
  })

  it("retries an unacknowledged handshake and then reports the sync lane as degraded", async () => {
    const harness = createHarness({
      handshakeAttempts: 2,
      handshakeAckTimeoutMs: 1_000,
      // Wide enough that the heartbeat cannot close the socket inside this test's window.
      heartbeatIntervalMs: 60_000,
      pongTimeoutMs: 60_000,
    })
    harness.transport.connect()
    await drainMicrotasks()

    await harness.clock.advance(1_000)
    expect(
      kinds(harness.factory.latest).filter((kind) => kind === "client.sync")
        .length,
    ).toBe(2)

    await harness.clock.advance(1_000)

    expect(harness.transport.status).toBe(TransportStatus.Open)
    expect(harness.transport.pendingRequests).toBe(0)
    expect(harness.degraded.length).toBe(1)
    expect(harness.degraded[0]).toBeInstanceOf(AckTimeoutError)
  })
})

describe("ClientTransport gap handling", () => {
  it("pulls a contiguous hint before applying it, and applies it once the pull succeeds", async () => {
    const harness = createHarness({ cursors: { "group-1": 4 } })
    const applied: { sequence: number; cursor: number }[] = []
    harness.transport.onChange((hint, outcome) => {
      applied.push({ sequence: hint.sequence, cursor: outcome.cursor })
    })
    await harness.open()

    harness.factory.latest.receive(hintFrame("group-1", 5))
    await drainMicrotasks()

    // A contiguous hint carries no payload either, so it costs the same one pull a gap would.
    expect(harness.gaps).toEqual([{ groupId: "group-1", since: 4, received: 5 }])
    expect(applied).toEqual([{ sequence: 5, cursor: 5 }])
    expect(harness.store.cursorFor("group-1")).toBe(5)
  })

  it("does not move the position when the fetch a contiguous hint triggers fails", async () => {
    // The position must not move when the app's own
    // fetch fails. Before the fix, `cursors.apply` ran on hint arrival, so the cursor moved
    // regardless of whether anything was ever fetched.
    const harness = createHarness({
      cursors: { "group-1": 4 },
      pull: () => {
        throw new Error("fetch failed")
      },
    })
    const applied: unknown[] = []
    harness.transport.onChange((hint, outcome) => applied.push({ hint, outcome }))
    await harness.open()

    harness.factory.latest.receive(hintFrame("group-1", 5))
    await drainMicrotasks()

    expect(harness.store.cursorFor("group-1")).toBe(4)
    expect(applied).toEqual([])
    expect(harness.errors.at(-1)?.message).toBe("fetch failed")
  })

  it("applies a hint on a later delivery once its fetch succeeds, after an earlier failure", async () => {
    let fail = true
    const harness = createHarness({
      cursors: { "group-1": 4 },
      pull: () => {
        if (fail) throw new Error("fetch failed")
      },
    })
    await harness.open()

    harness.factory.latest.receive(hintFrame("group-1", 5))
    await drainMicrotasks()
    expect(harness.store.cursorFor("group-1")).toBe(4)

    fail = false
    harness.factory.latest.receive(hintFrame("group-1", 5))
    await drainMicrotasks()

    expect(harness.store.cursorFor("group-1")).toBe(5)
  })

  it("requests a pull with the cursor it holds when a frame was missed", async () => {
    const harness = createHarness({ cursors: { "group-1": 4 } })
    let applied = 0
    harness.transport.onChange(() => applied++)
    await harness.open()

    harness.factory.latest.receive(hintFrame("group-1", 9))
    await drainMicrotasks()

    expect(harness.gaps).toEqual([{
      groupId: "group-1",
      since: 4,
      received: 9,
    }])
    expect(applied).toBe(0)
    expect(harness.store.cursorFor("group-1")).toBe(4)
  })

  describe("a pull that reports the sequence it reached", () => {
    const receivedSequence = (gap: GapReport) => gap.received

    async function deliver(harness: Harness, ...sequences: number[]): Promise<void> {
      await harness.open()
      for (const sequence of sequences) {
        harness.factory.latest.receive(hintFrame("group-1", sequence))
        await drainMicrotasks()
      }
    }

    it("advances the cursor to the reached sequence on every missed hint", async () => {
      const harness = createHarness({ cursors: { "group-1": 4 }, pull: receivedSequence })
      const outcomes: unknown[] = []
      harness.transport.onChange((_hint, outcome) => outcomes.push(outcome))

      await deliver(harness, 9, 10, 11, 12)

      expect(harness.store.cursorFor("group-1")).toBe(12)
      expect(harness.gaps.map((gap) => gap.since)).toEqual([4, 9, 10, 11])
      expect(outcomes).toEqual([9, 10, 11, 12].map((cursor) => ({
        status: ApplyStatus.Applied,
        groupId: "group-1",
        cursor,
      })))
    })

    it("leaves the cursor and stays silent when the pull returns nothing", async () => {
      const harness = createHarness({ cursors: { "group-1": 4 } })
      let applied = 0
      harness.transport.onChange(() => applied++)

      await deliver(harness, 9, 10)

      expect(harness.store.cursorFor("group-1")).toBe(4)
      expect(harness.gaps.map((gap) => gap.since)).toEqual([4, 4])
      expect(applied).toBe(0)
    })

    it("ignores the number when the cursor port cannot advance", async () => {
      const harness = createHarness({
        cursors: { "group-1": 4 },
        pull: receivedSequence,
        cursorsPort: (store) => ({
          syncRequest: () => store.syncRequest(),
          cursorFor: (groupId) => store.cursorFor(groupId),
          apply: (change) => store.apply(change),
        }),
      })
      let applied = 0
      harness.transport.onChange(() => applied++)

      await deliver(harness, 9)

      expect(harness.store.cursorFor("group-1")).toBe(4)
      expect(applied).toBe(0)
    })

    it("takes the ordinary path when the port declines to advance", async () => {
      const harness = createHarness({
        cursors: { "group-1": 4 },
        pull: receivedSequence,
        cursorsPort: (store) => ({
          syncRequest: () => store.syncRequest(),
          cursorFor: (groupId) => store.cursorFor(groupId),
          apply: (change) => store.apply(change),
          advanceTo: () => false,
        }),
      })
      let applied = 0
      harness.transport.onChange(() => applied++)

      await deliver(harness, 9)

      expect(harness.store.cursorFor("group-1")).toBe(4)
      expect(applied).toBe(0)
    })

    it("takes the ordinary path when the reached sequence is not past the cursor", async () => {
      const harness = createHarness({ cursors: { "group-1": 4 }, pull: () => 4 })
      const outcomes: unknown[] = []
      harness.transport.onChange((_hint, outcome) => outcomes.push(outcome))

      await deliver(harness, 5, 9)

      // Hint 5 is the next sequence, so the ordinary path applies it; hint 9 is a gap again.
      expect(outcomes).toEqual([{ status: ApplyStatus.Applied, groupId: "group-1", cursor: 5 }])
      expect(harness.store.cursorFor("group-1")).toBe(5)
    })

    for (const reached of [Number.NaN, 12.5, Number.POSITIVE_INFINITY]) {
      it(`reports a TypeError and keeps the cursor when the pull returns ${reached}`, async () => {
        const harness = createHarness({ cursors: { "group-1": 4 }, pull: () => reached })
        let applied = 0
        harness.transport.onChange(() => applied++)

        await deliver(harness, 9)

        expect(harness.errors.length).toBe(1)
        expect(harness.errors[0]).toBeInstanceOf(TypeError)
        expect(harness.errors[0]?.message).toContain(`group-1`)
        expect(harness.store.cursorFor("group-1")).toBe(4)
        expect(applied).toBe(0)
      })
    }

    it("leaves the cursor when the pull fails", async () => {
      const harness = createHarness({
        cursors: { "group-1": 4 },
        pull: () => Promise.reject(new Error("fetch failed")),
      })
      let applied = 0
      harness.transport.onChange(() => applied++)

      await deliver(harness, 9)

      expect(harness.store.cursorFor("group-1")).toBe(4)
      expect(applied).toBe(0)
      expect(harness.errors.at(-1)?.message).toBe("fetch failed")
    })
  })

  it("requests the eventual gap's pull from the caught-up cursor, not from the start", async () => {
    const harness = createHarness({ cursors: { "group-1": 1 } })
    await harness.open()

    harness.factory.latest.receive(hintFrame("group-1", 2))
    await drainMicrotasks()
    harness.factory.latest.receive(hintFrame("group-1", 3))
    await drainMicrotasks()
    harness.factory.latest.receive(hintFrame("group-1", 8))
    await drainMicrotasks()

    // Each contiguous hint pulled its own single-sequence range and advanced the cursor before the
    // gap arrived, so the gap resumes from 3 — the cursor the client had caught up to — not from 1.
    expect(harness.gaps).toEqual([
      { groupId: "group-1", since: 1, received: 2 },
      { groupId: "group-1", since: 2, received: 3 },
      { groupId: "group-1", since: 3, received: 8 },
    ])
    expect(harness.store.cursorFor("group-1")).toBe(3)
  })

  it("ignores a duplicate hint without pulling", async () => {
    const harness = createHarness({ cursors: { "group-1": 5 } })
    let applied = 0
    harness.transport.onChange(() => applied++)
    await harness.open()

    harness.factory.latest.receive(hintFrame("group-1", 5))
    await drainMicrotasks()

    expect(harness.gaps).toEqual([])
    expect(applied).toBe(0)
    expect(harness.store.cursorFor("group-1")).toBe(5)
  })

  it("never regresses the cursor when a stale hint arrives after a newer one", async () => {
    const harness = createHarness({ cursors: { "group-1": 2 } })
    await harness.open()

    harness.factory.latest.receive(hintFrame("group-1", 3))
    await drainMicrotasks()
    harness.factory.latest.receive(hintFrame("group-1", 2))
    await drainMicrotasks()

    expect(harness.store.cursorFor("group-1")).toBe(3)
    // The first hint (contiguous) pulled once; the second, now stale against cursor 3, pulled
    // nothing.
    expect(harness.gaps).toEqual([{ groupId: "group-1", since: 2, received: 3 }])
  })

  it("decides hinted changes in arrival order when the cursor store is asynchronous", async () => {
    const harness = createHarness({
      cursorsPort: (store) => ({
        syncRequest: () => store.syncRequest(),
        cursorFor: (groupId) => store.cursorFor(groupId),
        apply: async (change) => {
          await Promise.resolve()
          return store.apply(change)
        },
      }),
    })
    const cursors: number[] = []
    harness.transport.onChange((_hint, outcome) => cursors.push(outcome.cursor))
    await harness.open()

    const socket = harness.factory.latest
    socket.receive(hintFrame("group-1", 1))
    socket.receive(hintFrame("group-1", 2))
    socket.receive(hintFrame("group-1", 3))
    // Each hint now also awaits a cursor peek and a pull before applying, on top of the store's own
    // delay, so three serialised hints need more microtask turns than the default drains.
    await drainMicrotasks(64)

    expect(cursors).toEqual([1, 2, 3])
    expect(harness.gaps).toEqual([
      { groupId: "group-1", since: 0, received: 1 },
      { groupId: "group-1", since: 1, received: 2 },
      { groupId: "group-1", since: 2, received: 3 },
    ])
  })

  it("reports a failed pull instead of retrying the hint", async () => {
    const harness = createHarness({
      cursors: { "group-1": 4 },
      pull: () => {
        throw new Error("pull endpoint unavailable")
      },
    })
    await harness.open()

    harness.factory.latest.receive(hintFrame("group-1", 9))
    await drainMicrotasks()

    expect(harness.errors.at(-1)?.message).toBe("pull endpoint unavailable")
    expect(harness.store.cursorFor("group-1")).toBe(4)
  })

  it("records the sync time after a successful pull, so it survives a reload", async () => {
    const harness = createHarness({ cursors: { "group-1": 4 } })
    await harness.open()
    await harness.clock.advance(50) // the sync time must come from the hint's pull, not the open's

    harness.factory.latest.receive(hintFrame("group-1", 9))
    await drainMicrotasks()

    const afterReload = new PersistentCursorStore({ storage: harness.storage })

    expect(afterReload.syncedAt()).toBe(harness.clock.now())
  })

  it("does not record a sync time when the pull failed", async () => {
    const harness = createHarness({
      cursors: { "group-1": 4 },
      pull: () => {
        throw new Error("pull endpoint unavailable")
      },
    })
    await harness.open()

    harness.factory.latest.receive(hintFrame("group-1", 9))
    await drainMicrotasks()

    const afterReload = new PersistentCursorStore({ storage: harness.storage })

    expect(afterReload.syncedAt()).toBeNull()
  })
})

describe("ClientTransport acknowledgements", () => {
  for (const outcome of ["ack", "timeout"]) {
    it(`rejects a duplicate pending id and allows reuse after ${outcome}`, async () => {
      const harness = createHarness()
      await harness.open()
      const { transport, clock, factory } = harness
      const sent = factory.latest.frames().length
      const frame = { kind: "client.sync" as const, id: "same", cursors: [], fromStart: true }
      const first = transport.request(frame, { timeoutMs: 300 })
      await clock.advance(100)
      const timers = clock.pendingTimers
      const duplicate = transport.request(frame)
      expect(factory.latest.frames()).toHaveLength(sent + 1)
      await expect(duplicate).rejects.toBeInstanceOf(RealtimeRequestError)
      await expect(duplicate).rejects.toMatchObject({ code: "bad_request" })
      expect(clock.pendingTimers).toBe(timers)

      const ack = { kind: "server.ack", ackId: frame.id }
      if (outcome === "ack") {
        factory.latest.receive(JSON.stringify(ack))
        expect(await first).toEqual(ack)
      } else {
        await clock.advance(199)
        expect(transport.pendingRequests).toBe(1)
        await clock.advance(1)
        await expect(first).rejects.toBeInstanceOf(AckTimeoutError)
      }
      expect(transport.pendingRequests).toBe(0)
      expect(clock.pendingTimers).toBe(timers - 1)

      const reused = transport.request(frame)
      expect(factory.latest.frames()).toHaveLength(sent + 2)
      factory.latest.receive(JSON.stringify(ack))
      expect(await reused).toEqual(ack)
      transport.stop()
      expect(clock.pendingTimers).toBe(0)
    })
  }

  it("resolves a request when the matching ack arrives", async () => {
    const harness = createHarness()
    await harness.open()

    const pending = harness.transport.request({ kind: "client.ping" })
    const id = await lastFrameId(harness)
    harness.factory.latest.receive(
      JSON.stringify({ kind: "server.ack", ackId: id }),
    )

    const acked = await pending

    expect(acked.kind).toBe("server.ack")
    expect(harness.transport.pendingRequests).toBe(0)
  })

  it("retries an unacknowledged frame while attempts remain", async () => {
    const harness = createHarness({ ackTimeoutMs: 500 })
    await harness.open()

    const pending = harness.transport.request({ kind: "client.ping" }, {
      maxAttempts: 2,
    })
    const id = await lastFrameId(harness)

    await harness.clock.advance(500)

    const pings = harness.factory.latest
      .frames()
      .filter((frame) => (frame as { id?: string }).id === id)
    expect(pings.length).toBe(2)

    harness.factory.latest.receive(
      JSON.stringify({ kind: "server.ack", ackId: id }),
    )

    expect((await pending).kind).toBe("server.ack")
  })

  it("surfaces an ack timeout instead of dropping the frame silently", async () => {
    const harness = createHarness({ ackTimeoutMs: 500 })
    await harness.open()

    const error = await captureError(async () => {
      const pending = harness.transport.request({ kind: "client.ping" })
      await harness.clock.advance(500)
      return await pending
    })

    expect(error).toBeInstanceOf(AckTimeoutError)
    expect((error as AckTimeoutError).attempts).toBe(1)
    expect((error as AckTimeoutError).timeoutMs).toBe(500)
    expect(harness.transport.pendingRequests).toBe(0)
    expect(harness.errors.at(-1)).toBeInstanceOf(AckTimeoutError)
  })

  it("fails every outstanding request when the socket closes", async () => {
    const harness = createHarness()
    await harness.open()

    const error = await captureError(async () => {
      const pending = harness.transport.request({ kind: "client.ping" }, {
        timeoutMs: 60_000,
      })
      harness.factory.latest.dropFromPeer()
      return await pending
    })

    expect(error).toBeInstanceOf(ConnectionLostError)
    expect(harness.transport.pendingRequests).toBe(0)
  })
})

describe("ClientTransport heartbeat", () => {
  it("pings on the interval and accepts a pong that arrives in time", async () => {
    const harness = createHarness({
      heartbeatIntervalMs: 1_000,
      pongTimeoutMs: 500,
    })
    await harness.open()

    for (let beat = 0; beat < 3; beat++) {
      await harness.clock.advance(1_000)
      expect(kinds(harness.factory.latest)).toContain("client.ping")
      harness.factory.latest.receive(JSON.stringify({ kind: "server.pong" }))
    }

    expect(harness.errors).toEqual([])
    expect(harness.transport.status).toBe(TransportStatus.Open)
  })

  it("closes the socket and reconnects when no pong arrives", async () => {
    const harness = createHarness({
      heartbeatIntervalMs: 1_000,
      pongTimeoutMs: 500,
    })
    await harness.open()
    const oldSocket = harness.factory.latest

    await harness.clock.advance(1_500)

    expect(harness.errors.at(-1)).toBeInstanceOf(PongTimeoutError)
    expect(oldSocket.closeCalls.at(-1)).toEqual({
      code: 1000,
      reason: "pong timeout",
    })
    expect([SocketState.Closing, SocketState.Closed]).toContain(oldSocket.state)
    expect(harness.transport.status).toBe(TransportStatus.Reconnecting)

    await harness.clock.advance(100)

    expect(harness.factory.sockets.length).toBe(2)
    expect(harness.transport.status).toBe(TransportStatus.Open)
  })

  it("resume reconnects at once instead of waiting out the backoff", async () => {
    const harness = createHarness({
      heartbeatIntervalMs: 600_000,
      backoff: { baseMs: 10_000, factor: 2, maxMs: 40_000, jitterRatio: 0 },
    })
    await harness.open()
    harness.factory.latest.dropFromPeer(1006, "network lost")
    await drainMicrotasks()
    expect(harness.transport.status).toBe(TransportStatus.Reconnecting)

    harness.transport.resume()
    await drainMicrotasks()

    expect(harness.factory.sockets.length).toBe(2)
    expect(harness.transport.status).toBe(TransportStatus.Open)
  })

  it("resume after a drop pulls every group the client holds, as a reconnect does", async () => {
    const harness = createHarness({
      cursors: { g1: 3 },
      heartbeatIntervalMs: 600_000,
      backoff: { baseMs: 10_000, factor: 2, maxMs: 40_000, jitterRatio: 0 },
    })
    await harness.open()
    harness.factory.latest.dropFromPeer(1006, "network lost")
    await drainMicrotasks()
    expect(harness.gaps).toEqual([])

    harness.transport.resume()
    await drainMicrotasks()

    expect(harness.gaps.map((gap) => gap.groupId)).toEqual(["g1"])
  })

  it("resume abandons a connect attempt that is still under way and tries again at once", async () => {
    const harness = createHarness({ autoOpen: false, connectTimeoutMs: 60_000 })
    harness.transport.connect()
    await drainMicrotasks()
    expect(harness.transport.status).toBe(TransportStatus.Connecting)
    const first = harness.factory.latest

    harness.transport.resume()
    await drainMicrotasks()

    expect(first.closeCalls.length).toBe(1)
    expect(harness.factory.sockets.length).toBe(2)
    expect(harness.transport.status).toBe(TransportStatus.Connecting)
  })

  it("two resumes in one tick open one socket", async () => {
    const harness = createHarness({
      heartbeatIntervalMs: 600_000,
      backoff: { baseMs: 10_000, factor: 2, maxMs: 40_000, jitterRatio: 0 },
    })
    await harness.open()
    harness.factory.latest.dropFromPeer(1006, "network lost")
    await drainMicrotasks()

    harness.transport.resume()
    harness.transport.resume()
    await drainMicrotasks()

    expect(harness.factory.sockets.length).toBe(2)
  })

  it("resume pings an open socket so a dead one is found within the pong deadline", async () => {
    const harness = createHarness({ heartbeatIntervalMs: 60_000, pongTimeoutMs: 500 })
    await harness.open()
    const pingsBefore = kinds(harness.factory.latest).filter((k) => k === "client.ping").length

    harness.transport.resume()
    const pingsAfter = kinds(harness.factory.latest).filter((k) => k === "client.ping").length
    expect(pingsAfter).toBe(pingsBefore + 1)

    await harness.clock.advance(500)

    expect(harness.errors.at(-1)).toBeInstanceOf(PongTimeoutError)
    expect(harness.transport.status).toBe(TransportStatus.Reconnecting)
  })

  it("resume leaves a stopped transport stopped", async () => {
    const harness = createHarness()
    await harness.open()
    harness.transport.stop()

    harness.transport.resume()
    await drainMicrotasks()

    expect(harness.transport.status).toBe(TransportStatus.Stopped)
    expect(harness.factory.sockets.length).toBe(1)
  })

  it("keeps the original pong deadline instead of re-arming it on every unanswered ping", async () => {
    // This needs a heartbeat interval shorter than the pong timeout, so more than one ping is
    // sent before the deadline — the existing "closes the socket…" test above has the interval
    // longer than the timeout, so only one ping is ever sent and the re-arm guard is never
    // exercised. If `#ping` re-armed the timer on every call instead of only the first, a peer that
    // never answers would never be detected: the deadline would keep sliding forward forever.
    const harness = createHarness({ heartbeatIntervalMs: 100, pongTimeoutMs: 250 })
    await harness.open()

    await harness.clock.advance(300) // pings at t=100, 200 and 300; none answered
    const pings = kinds(harness.factory.latest).filter((kind) => kind === "client.ping").length
    expect(pings).toBeGreaterThanOrEqual(3)
    expect(harness.errors).toEqual([]) // the first ping's deadline (100 + 250 = 350) is not yet due

    await harness.clock.advance(50) // t=350: exactly the first ping's deadline, not the third's

    expect(harness.errors.at(-1)).toBeInstanceOf(PongTimeoutError)
  })

  it("does not let an orphaned pong timer close a later, unrelated reconnection", async () => {
    // If `#ping` re-armed the timer on every call without clearing the previous one, the second and
    // third unanswered pings (at t=200 and t=300) would each leave their own timer running, due at
    // 450 and 550 — after the connection has already failed once and reconnected (the default
    // backoff's base delay puts the reconnect at 350 + 100 = 450). `#handlePongTimeout` reads
    // whatever socket is current, not the one that was open when the timer was armed, so a survivor
    // would spuriously close the reconnected socket too. This test proves none survives: it reaches
    // past both deadlines without answering anything on the reconnected socket, and before that
    // socket's own first heartbeat could legitimately time out on its own (its first ping is not due
    // until t=550, its own deadline not until t=800).
    const harness = createHarness({ heartbeatIntervalMs: 100, pongTimeoutMs: 250 })
    await harness.open()

    await harness.clock.advance(350) // three unanswered pings, then the one real timeout
    expect(harness.errors.length).toBe(1)
    expect(harness.errors[0]).toBeInstanceOf(PongTimeoutError)

    await harness.clock.advance(250) // t=600: past the reconnect and both would-be orphaned deadlines

    expect(harness.errors.length).toBe(1)
    expect(harness.factory.sockets.length).toBe(2) // the original socket, plus its one legitimate reconnect
  })
})

describe("ClientTransport reconnect", () => {
  it("backs off exponentially and then holds at the cap", async () => {
    const harness = createHarness({
      autoOpen: false,
      connectTimeoutMs: 10,
      backoff: { baseMs: 100, factor: 2, maxMs: 400, jitterRatio: 0.5 },
      random: sequenceRandom([1]),
    })

    harness.transport.connect()
    expect(harness.factory.sockets.length).toBe(1)

    const firstSocket = harness.factory.latest
    await harness.clock.advance(10)
    expect(harness.errors.at(-1)).toBeInstanceOf(ConnectTimeoutError)
    expect(firstSocket.closeCalls.at(-1)?.code).toBe(1000)
    expect([SocketState.Closing, SocketState.Closed]).toContain(firstSocket.state)

    await harness.clock.advance(99)
    expect(harness.factory.sockets.length).toBe(1)
    await harness.clock.advance(1)
    expect(harness.factory.sockets.length).toBe(2)

    await harness.clock.advance(10 + 199)
    expect(harness.factory.sockets.length).toBe(2)
    await harness.clock.advance(1)
    expect(harness.factory.sockets.length).toBe(3)

    await harness.clock.advance(10 + 399)
    expect(harness.factory.sockets.length).toBe(3)
    await harness.clock.advance(1)
    expect(harness.factory.sockets.length).toBe(4)

    // The next delay would be 800ms uncapped; the cap holds it at 400ms.
    await harness.clock.advance(10 + 399)
    expect(harness.factory.sockets.length).toBe(4)
    await harness.clock.advance(1)
    expect(harness.factory.sockets.length).toBe(5)
  })

  it("shortens the wait by the jitter floor and never waits longer than the cap", async () => {
    const quiet = createHarness({ random: sequenceRandom([0]) })
    await quiet.open()
    quiet.factory.latest.dropFromPeer()

    await quiet.clock.advance(49)
    expect(quiet.factory.sockets.length).toBe(1)
    await quiet.clock.advance(1)
    expect(quiet.factory.sockets.length).toBe(2)

    expect(nextBackoffDelay({ attempt: 9, random: () => 1, maxMs: 400 })).toBe(
      400,
    )
  })

  it("does not reconnect after the transport has been stopped", async () => {
    const harness = createHarness({ autoOpen: false, connectTimeoutMs: 10 })
    harness.transport.connect()

    harness.transport.stop()
    await harness.clock.advance(10_000)

    expect(harness.transport.status).toBe(TransportStatus.Stopped)
    expect(harness.factory.sockets.length).toBe(1)
    expect(harness.clock.pendingTimers).toBe(0)
  })

  it("stops reconnecting when the auth gate refuses", async () => {
    let calls = 0
    const harness = createHarness({
      gate: () => {
        calls += 1
        return { allowed: false, reason: "session expired" }
      },
    })
    await harness.open()

    harness.factory.latest.dropFromPeer()
    await harness.clock.advance(100)

    expect(calls).toBe(1)
    expect(harness.errors.at(-1)).toBeInstanceOf(AuthGateError)
    expect(harness.transport.status).toBe(TransportStatus.Stopped)

    await harness.clock.advance(10_000)
    expect(harness.factory.sockets.length).toBe(1)
  })

  it("retries a gate that threw instead of treating the failure as consent", async () => {
    let calls = 0
    const harness = createHarness({
      gate: () => {
        calls += 1
        if (calls === 1) throw new Error("auth endpoint unreachable")
        return { allowed: true }
      },
    })
    await harness.open()

    harness.factory.latest.dropFromPeer()
    await harness.clock.advance(100)

    expect(harness.errors.at(-1)?.message).toBe("auth endpoint unreachable")
    expect(harness.transport.status).toBe(TransportStatus.Reconnecting)
    expect(harness.factory.sockets.length).toBe(1)

    await harness.clock.advance(200)

    expect(calls).toBe(2)
    expect(harness.factory.sockets.length).toBe(2)
    expect(harness.transport.status).toBe(TransportStatus.Open)
  })

  it("asks the gate before every reconnect attempt", async () => {
    let calls = 0
    const harness = createHarness({
      autoOpen: false,
      connectTimeoutMs: 10,
      gate: () => {
        calls += 1
        return { allowed: true }
      },
    })
    harness.transport.connect()

    await harness.clock.advance(10 + 100)
    await harness.clock.advance(10 + 200)

    expect(calls).toBe(2)
  })

  it("keeps the backoff climbing when the peer accepts and drops before any message arrives", async () => {
    // A server that accepts a connection and closes it immediately used to
    // reset the attempt counter the moment the socket opened, so every reconnect delay stayed at
    // the base value — a storm of attempts roughly twice a second forever. No jitter here so every
    // delay is the exact, deterministic `baseMs * factor ** attempt`.
    const harness = createHarness({
      backoff: { baseMs: 100, factor: 2, maxMs: 10_000, jitterRatio: 0 },
      random: sequenceRandom([0]),
    })
    harness.transport.connect()
    await drainMicrotasks()
    expect(harness.factory.sockets.length).toBe(1)

    harness.factory.latest.dropFromPeer() // accepted, then dropped: no message ever arrived
    await harness.clock.advance(100) // attempt 0's delay
    expect(harness.factory.sockets.length).toBe(2)

    harness.factory.latest.dropFromPeer() // dropped again, still with no message
    await harness.clock.advance(100)
    // The buggy behaviour would have reset the attempt to 0 on the open above, so 100ms would be
    // enough again here and a third socket would already exist. The fix keeps attempt at 1, so the
    // delay is 200ms and nothing has happened yet.
    expect(harness.factory.sockets.length).toBe(2)

    await harness.clock.advance(100) // 200ms total since the second drop: now it is due
    expect(harness.factory.sockets.length).toBe(3)
  })

  it("resets the backoff once a message has arrived and the socket stayed open long enough", async () => {
    // "Proven" needs both conditions, not just a message (the reviewer's finding on the previous
    // head of this branch: a peer that sends one frame and drops still reset the counter for free).
    // `minHealthyMs` defaults to `backoff.baseMs`, so 100ms here.
    const harness = createHarness({
      backoff: { baseMs: 100, factor: 2, maxMs: 10_000, jitterRatio: 0 },
      random: sequenceRandom([0]),
    })
    harness.transport.connect()
    harness.factory.latest.dropFromPeer()
    await harness.clock.advance(100) // second socket opens; still no message, so attempt stays at 1

    expect(harness.factory.sockets.length).toBe(2)

    harness.factory.latest.receive(JSON.stringify({ kind: "server.ping" })) // one condition met
    await harness.clock.advance(100) // the other condition — minHealthyMs open — is now met too

    harness.factory.latest.dropFromPeer()
    await harness.clock.advance(100) // back at the base delay, not the doubled one

    expect(harness.factory.sockets.length).toBe(3)
  })

  it("keeps the backoff climbing when the peer sends one frame and drops every attempt", async () => {
    // Resetting on the message alone let a
    // peer that sends a single byte before dropping reset the counter for free, every time, so the
    // delay never grew past the base value. Requiring the socket to also have stayed open for
    // `minHealthyMs` defeats it, because the drop always arrives before that deadline.
    const harness = createHarness({
      backoff: { baseMs: 100, factor: 2, maxMs: 10_000, jitterRatio: 0 },
      random: sequenceRandom([0]),
    })
    const dropWithOneFrame = () => {
      harness.factory.latest.receive(JSON.stringify({ kind: "server.ping" }))
      harness.factory.latest.dropFromPeer()
    }

    harness.transport.connect()
    dropWithOneFrame() // the first connection: one frame, then dropped, with no time elapsed
    await harness.clock.advance(100) // attempt 0's delay
    expect(harness.factory.sockets.length).toBe(2)

    dropWithOneFrame()
    await harness.clock.advance(100)
    // Resetting on the message alone would have put attempt back at 0 here, so 100ms would be
    // enough again and a third socket would already exist. Requiring minHealthyMs too keeps attempt
    // at 1, so the delay has doubled to 200ms and nothing has happened yet.
    expect(harness.factory.sockets.length).toBe(2)

    await harness.clock.advance(100) // 200ms total since the second drop: now it is due
    expect(harness.factory.sockets.length).toBe(3)
  })
})

describe("ClientTransport reconnect fetches what was missed", () => {
  it("pulls every held cursor once after a reconnect", async () => {
    // A quiet group's gap used to surface only when a later hint happened to
    // reveal it, which in a quiet group might be never. A reconnect now pulls unconditionally.
    const harness = createHarness({ cursors: { "group-1": 4, "group-2": 7 } })
    await harness.open()

    harness.factory.latest.dropFromPeer()
    await harness.clock.advance(100)
    await drainMicrotasks()
    harness.settleHandshake() // the reconnect's acknowledgement must not pull a second time
    await drainMicrotasks()

    expect(harness.gaps).toEqual([
      { groupId: "group-1", since: 4, received: 4 },
      { groupId: "group-2", since: 7, received: 7 },
    ])
  })

  it("pulls every held cursor once after the first handshake acknowledgement", async () => {
    const harness = createHarness({ cursors: { "group-1": 4, "group-2": 7 } })
    harness.transport.connect()
    await drainMicrotasks()
    expect(harness.gaps).toEqual([]) // the server has not adopted the socket yet

    harness.settleHandshake()
    await drainMicrotasks()

    expect(harness.gaps).toEqual([
      { groupId: "group-1", since: 4, received: 4 },
      { groupId: "group-2", since: 7, received: 7 },
    ])
  })

  it("pulls held cursors on the first open even when the acknowledgement is lost", async () => {
    // A lost acknowledgement does not mean the server did not adopt the socket.
    const harness = createHarness({
      cursors: { "group-1": 4 },
      handshakeAckTimeoutMs: 100,
      handshakeAttempts: 1,
    })
    harness.transport.connect()
    await drainMicrotasks()
    expect(harness.gaps).toEqual([])
    await harness.clock.advance(150)
    await drainMicrotasks()

    expect(harness.degraded.length).toBe(1)
    expect(harness.gaps).toEqual([{ groupId: "group-1", since: 4, received: 4 }])
  })

  it("does not pull after the first handshake when the transport was stopped meanwhile", async () => {
    const harness = createHarness({ cursors: { "group-1": 4 } })
    harness.transport.connect()
    await drainMicrotasks()

    harness.settleHandshake()
    harness.transport.stop()
    await drainMicrotasks()

    expect(harness.gaps).toEqual([])
  })

  it("triggers exactly one fetch when a single-group client reconnects once", async () => {
    const harness = createHarness({ cursors: { "group-1": 4 } })
    await harness.open()

    harness.factory.latest.dropFromPeer()
    await harness.clock.advance(100)
    await drainMicrotasks()
    harness.settleHandshake()
    await drainMicrotasks()

    expect(harness.factory.sockets.length).toBe(2) // exactly one reconnect
    expect(harness.gaps.length).toBe(1) // exactly one fetch
  })

  it("pulls nothing after a reconnect for a cold client that holds no cursor yet", async () => {
    const harness = createHarness()
    await harness.open()

    harness.factory.latest.dropFromPeer()
    await harness.clock.advance(100)
    await drainMicrotasks()

    expect(harness.gaps).toEqual([])
  })
})

describe("ClientTransport onHandshakeAcknowledged", () => {
  it("pulls held cursors on the first open even when a listener throws", async () => {
    const harness = createHarness({ cursors: { "group-1": 4 } })
    harness.transport.onHandshakeAcknowledged(() => {
      throw new Error("listener failed")
    })
    const logged = await withConsoleErrors(async () => {
      harness.transport.connect()
      await drainMicrotasks()
      harness.settleHandshake()
      await drainMicrotasks()
    })

    // Logged, not sent through `onError`: the listener that threw may be an `onError` one.
    expect(logged.map((args) => (args[1] as Error).message)).toEqual(["listener failed"])
    expect(harness.errors).toEqual([])
    expect(harness.gaps).toEqual([{ groupId: "group-1", since: 4, received: 4 }])
  })

  it("pulls held cursors on the first open even when a degraded listener throws", async () => {
    const harness = createHarness({
      cursors: { "group-1": 4 },
      handshakeAckTimeoutMs: 100,
      handshakeAttempts: 1,
    })
    harness.transport.onSyncDegraded(() => {
      throw new Error("listener failed")
    })
    await withConsoleErrors(async () => {
      harness.transport.connect()
      await drainMicrotasks()
      await harness.clock.advance(150)
      await drainMicrotasks()
    })

    expect(harness.gaps).toEqual([{ groupId: "group-1", since: 4, received: 4 }])
  })

  it("tells a client with no cursor on the first acknowledgement, not before", async () => {
    const harness = createHarness()
    const events: boolean[] = []
    harness.transport.onHandshakeAcknowledged((event) => events.push(event.reconnect))
    harness.transport.connect()
    await drainMicrotasks()
    expect(events).toEqual([])

    harness.settleHandshake()
    await drainMicrotasks()

    expect(events).toEqual([false])
    expect(harness.gaps).toEqual([]) // no cursor, so the transport itself pulls nothing
  })

  it("tells the app again, marked as a reconnect, after a reconnect's acknowledgement", async () => {
    const harness = createHarness()
    const events: boolean[] = []
    harness.transport.onHandshakeAcknowledged((event) => events.push(event.reconnect))
    await harness.open()

    harness.factory.latest.dropFromPeer()
    await harness.clock.advance(100)
    await drainMicrotasks()
    expect(events).toEqual([false]) // not before the second acknowledgement
    harness.settleHandshake()
    await drainMicrotasks()

    expect(events).toEqual([false, true])
  })

  it("stays silent when the handshake fails", async () => {
    const harness = createHarness({ handshakeAckTimeoutMs: 100, handshakeAttempts: 1 })
    const events: boolean[] = []
    harness.transport.onHandshakeAcknowledged((event) => events.push(event.reconnect))
    harness.transport.connect()
    await drainMicrotasks()
    await harness.clock.advance(150)
    await drainMicrotasks()

    expect(harness.degraded.length).toBe(1)
    expect(events).toEqual([])
  })

  it("stays silent when the transport was stopped before the acknowledgement was handled", async () => {
    const harness = createHarness()
    const events: boolean[] = []
    harness.transport.onHandshakeAcknowledged((event) => events.push(event.reconnect))
    harness.transport.connect()
    await drainMicrotasks()

    harness.settleHandshake()
    harness.transport.stop()
    await drainMicrotasks()

    expect(events).toEqual([])
  })

  it("stops telling a listener that unsubscribed", async () => {
    const harness = createHarness()
    const events: boolean[] = []
    const unsubscribe = harness.transport.onHandshakeAcknowledged((event) =>
      events.push(event.reconnect)
    )
    unsubscribe()
    await harness.open()

    expect(events).toEqual([])
  })
})

describe("ClientTransport shutdown", () => {
  it("clears every timer and closes the socket on stop", async () => {
    const harness = createHarness()
    await harness.open()
    await harness.clock.advance(1_000)

    harness.transport.stop()

    expect(harness.transport.status).toBe(TransportStatus.Stopped)
    expect(harness.factory.latest.closeCalls.at(-1)).toEqual({
      code: 1000,
      reason: "client stop",
    })
    expect(harness.clock.pendingTimers).toBe(0)
  })

  it("refuses a request after stop instead of pretending it was sent", async () => {
    const harness = createHarness()
    await harness.open()
    harness.transport.stop()

    const error = await captureError(() => harness.transport.request({ kind: "client.ping" }))

    expect(error).toBeInstanceOf(ConnectionLostError)
  })

  it("reports the attempt counter and the last error in the status snapshot", async () => {
    const harness = createHarness({ autoOpen: false, connectTimeoutMs: 10 })
    const snapshots: number[] = []
    harness.transport.onStatus((snapshot) => snapshots.push(snapshot.attempt))

    harness.transport.connect()
    await harness.clock.advance(10 + 100)

    const snapshot = harness.transport.statusSnapshot
    expect(snapshot.attempt).toBe(1)
    expect(snapshot.lastError).toContain("did not open within 10ms")
    expect(snapshots.length).toBeGreaterThan(0)
  })
})

/** The request frames the client sent, oldest first. */
function requestFrames(harness: Harness): { kind: string; id: string; [key: string]: unknown }[] {
  return (harness.factory.latest.frames() as { kind: string; id: string }[]).filter((frame) =>
    frame.kind === "client.command" || frame.kind === "client.query"
  )
}

/** Capture how a promise settled, so a test can assert on it without awaiting a hang. */
function track<T>(promise: Promise<T>): { value?: T; error?: unknown; settled: boolean } {
  const state: { value?: T; error?: unknown; settled: boolean } = { settled: false }
  promise.then((value) => {
    state.value = value
    state.settled = true
  }, (error) => {
    state.error = error
    state.settled = true
  })
  return state
}

describe("ClientTransport requests", () => {
  it("resolves a command with the payload of the result that names its request id", async () => {
    const harness = createHarness()
    await harness.open()

    const call = track(harness.transport.command("group.rename", { title: "Trip" }))
    const [frame] = requestFrames(harness)
    expect(frame).toMatchObject({ kind: "client.command", name: "group.rename" })
    expect(frame.payload).toEqual({ title: "Trip" })
    harness.factory.latest.receive(
      JSON.stringify({ kind: "server.result", requestId: frame.id, payload: { ok: true } }),
    )
    await drainMicrotasks()

    expect(call.value).toEqual({ ok: true })
    expect(harness.transport.pendingCalls).toBe(0)
  })

  it("sends the idempotency key with a command and none with a query", async () => {
    const harness = createHarness()
    await harness.open()

    void harness.transport.command("group.rename", undefined, { idempotencyKey: "key-9" })
    void harness.transport.query("group.list")

    const [command, query] = requestFrames(harness)
    expect(command.idempotencyKey).toBe("key-9")
    expect("payload" in command).toBe(false)
    expect(query.kind).toBe("client.query")
    expect("idempotencyKey" in query).toBe(false)
  })

  it("matches out-of-order answers to the right callers", async () => {
    const harness = createHarness()
    await harness.open()
    const first = track(harness.transport.query("a"))
    const second = track(harness.transport.query("b"))
    const [one, two] = requestFrames(harness)

    harness.factory.latest.receive(
      JSON.stringify({ kind: "server.result", requestId: two.id, payload: "for-b" }),
    )
    harness.factory.latest.receive(
      JSON.stringify({ kind: "server.result", requestId: one.id, payload: "for-a" }),
    )
    await drainMicrotasks()

    expect([first.value, second.value]).toEqual(["for-a", "for-b"])
  })

  it("rejects with the server's typed code, message and details", async () => {
    const harness = createHarness()
    await harness.open()
    const call = track(harness.transport.command("group.rename"))
    const [frame] = requestFrames(harness)

    harness.factory.latest.receive(JSON.stringify({
      kind: "server.error",
      requestId: frame.id,
      code: "forbidden",
      message: "not a member",
      details: { groupId: 4 },
    }))
    await drainMicrotasks()

    expect(call.error).toBeInstanceOf(RealtimeRequestError)
    expect(call.error).toMatchObject({ code: "forbidden", message: "not a member" })
    expect((call.error as RealtimeRequestError).details).toEqual({ groupId: 4 })
  })

  it("rejects with the server's reason and fields", async () => {
    const harness = createHarness()
    await harness.open()
    const call = track(harness.transport.command("note.create"))
    const [frame] = requestFrames(harness)
    const fields = { title: { code: "required" } }

    harness.factory.latest.receive(JSON.stringify({
      kind: "server.error",
      requestId: frame.id,
      code: "bad_request",
      message: "title must be a string (was missing)",
      reason: "validation",
      fields,
    }))
    await drainMicrotasks()

    expect(call.error).toMatchObject({ code: "bad_request", reason: "validation", fields })
  })

  it("rejects at once with the code when the reason and fields are malformed", async () => {
    const harness = createHarness()
    await harness.open()
    const call = track(harness.transport.command("note.create"))
    const [frame] = requestFrames(harness)

    harness.factory.latest.receive(JSON.stringify({
      kind: "server.error",
      requestId: frame.id,
      code: "bad_request",
      message: "title is missing",
      reason: 7,
      fields: { title: "required" },
    }))
    await drainMicrotasks()

    expect(call.error).toBeInstanceOf(RealtimeRequestError)
    expect(call.error).toMatchObject({ code: "bad_request", message: "title is missing" })
    expect((call.error as RealtimeRequestError).reason).toBeUndefined()
    expect((call.error as RealtimeRequestError).fields).toBeUndefined()
  })

  it("rejects with RequestTimeoutError when no answer arrives, and ignores the late answer", async () => {
    const harness = createHarness()
    await harness.open()
    const call = track(harness.transport.query("slow", undefined, { timeoutMs: 300 }))
    const [frame] = requestFrames(harness)

    await harness.clock.advance(299)
    expect(call.settled).toBe(false)
    await harness.clock.advance(1)

    expect(call.error).toBeInstanceOf(RequestTimeoutError)
    expect(call.error).not.toBeInstanceOf(RealtimeRequestError)
    expect(harness.transport.pendingCalls).toBe(0)
    harness.factory.latest.receive(
      JSON.stringify({ kind: "server.result", requestId: frame.id, payload: 1 }),
    )
    expect(harness.errors).toEqual([])
  })

  it("uses the transport's default timeout when a call sets none", async () => {
    const harness = createHarness({ requestTimeoutMs: 750 })
    await harness.open()
    const call = track(harness.transport.query("slow"))

    await harness.clock.advance(750)

    expect(call.error).toBeInstanceOf(RequestTimeoutError)
  })

  it("waits 15 seconds by default, longer than the server's default, so the server's timeout arrives first", async () => {
    // Wide enough that the heartbeat cannot close the socket, and fail the call, inside 15 seconds.
    const harness = createHarness({ heartbeatIntervalMs: 60_000, pongTimeoutMs: 60_000 })
    await harness.open()
    const call = track(harness.transport.query("slow"))

    await harness.clock.advance(14_999)
    expect(call.settled).toBe(false)
    await harness.clock.advance(1)

    expect(call.error).toBeInstanceOf(RequestTimeoutError)
  })

  it("passes a server answer with code timeout on as a RealtimeRequestError, not a client timeout", async () => {
    const harness = createHarness()
    await harness.open()
    const call = track(harness.transport.query("slow"))
    const [frame] = requestFrames(harness)

    harness.factory.latest.receive(JSON.stringify({
      kind: "server.error",
      requestId: frame.id,
      code: "timeout",
      message: "request timed out",
    }))
    await drainMicrotasks()

    expect(call.error).toBeInstanceOf(RealtimeRequestError)
    expect(call.error).toMatchObject({ code: "timeout" })
  })

  it("refuses to send a request frame through send or request, which have no correlation", async () => {
    const harness = createHarness()
    await harness.open()
    const before = harness.factory.latest.sent.length
    const frame = { kind: "client.command", id: "x", name: "n" } as const

    expect(harness.transport.send(frame)).toBe(false)
    await expect(harness.transport.request(frame)).rejects.toMatchObject({ code: "bad_request" })
    expect(harness.factory.latest.sent.length).toBe(before)
  })

  it("rejects every pending call with ConnectionLostError when the socket drops", async () => {
    const harness = createHarness()
    await harness.open()
    const first = track(harness.transport.command("a"))
    const second = track(harness.transport.query("b"))

    harness.factory.latest.dropFromPeer()
    await drainMicrotasks()

    expect(first.error).toBeInstanceOf(ConnectionLostError)
    expect(second.error).toBeInstanceOf(ConnectionLostError)
    expect(harness.transport.pendingCalls).toBe(0)
  })

  it("does not resolve a call from the previous socket with an answer on the next one", async () => {
    const harness = createHarness()
    await harness.open()
    const call = track(harness.transport.query("a"))
    const [frame] = requestFrames(harness)
    harness.factory.latest.dropFromPeer()
    await harness.clock.advance(1_000)
    await drainMicrotasks()

    harness.factory.latest.receive(
      JSON.stringify({ kind: "server.result", requestId: frame.id, payload: "stale" }),
    )
    await drainMicrotasks()

    expect(call.error).toBeInstanceOf(ConnectionLostError)
    expect(call.value).toBeUndefined()
  })

  it("rejects pending calls when the transport is stopped", async () => {
    const harness = createHarness()
    await harness.open()
    const call = track(harness.transport.query("a"))

    harness.transport.stop()
    await drainMicrotasks()

    expect(call.error).toBeInstanceOf(ConnectionLostError)
  })

  it("rejects at once when there is no open socket", async () => {
    const harness = createHarness()

    await expect(harness.transport.command("a")).rejects.toBeInstanceOf(ConnectionLostError)
    expect(harness.transport.pendingCalls).toBe(0)
  })

  it("rejects bad_request without sending when the payload cannot be encoded", async () => {
    const harness = createHarness()
    await harness.open()
    const before = harness.factory.latest.sent.length

    const call = harness.transport.command("a", { big: 10n })

    await expect(call).rejects.toMatchObject({ code: "bad_request" })
    expect(harness.factory.latest.sent.length).toBe(before)
    expect(harness.transport.pendingCalls).toBe(0)
  })

  it("ignores an answer for a request id it never sent", async () => {
    const harness = createHarness()
    await harness.open()
    const call = track(harness.transport.query("a"))

    harness.factory.latest.receive(
      JSON.stringify({ kind: "server.result", requestId: "nobody", payload: 1 }),
    )
    await drainMicrotasks()

    expect(call.settled).toBe(false)
    expect(harness.transport.pendingCalls).toBe(1)
  })

  it("keeps heartbeat pongs and the sync handshake working alongside requests", async () => {
    const harness = createHarness()
    await harness.open()
    void harness.transport.query("a")

    harness.factory.latest.receive(JSON.stringify({ kind: "server.ping", id: "p1" }))

    expect(harness.factory.latest.frames()).toContainEqual({ kind: "client.pong", id: "p1" })
    expect(harness.degraded).toEqual([])
  })
})

/** Id of the newest frame the client sent. */
async function lastFrameId(harness: Harness): Promise<string> {
  await drainMicrotasks()
  const frames = harness.factory.latest.frames() as { id?: string }[]
  const id = frames.at(-1)?.id
  if (!id) throw new Error("the client has not sent a frame with an id")
  return id
}

/** Run `action` with `console.error` captured, so a listener's logged throw stays out of the run. */
async function withConsoleErrors(action: () => void | Promise<void>): Promise<unknown[][]> {
  const original = console.error
  const logged: unknown[][] = []
  console.error = (...args: unknown[]) => logged.push(args)
  try {
    await action()
  } finally {
    console.error = original
  }
  return logged
}

function listenerBug(): never {
  throw new Error("listener bug")
}

describe("ClientTransport with a listener that throws", () => {
  it("still calls the second frame listener and pulls the hint", async () => {
    const harness = createHarness({ cursors: { "group-1": 4 } })
    const seen: string[] = []
    await harness.open()
    harness.transport.onFrame(listenerBug)
    harness.transport.onFrame((message) => seen.push(message.kind))

    const logged = await withConsoleErrors(async () => {
      harness.factory.latest.receive(hintFrame("group-1", 5))
      await drainMicrotasks()
    })

    expect(seen).toEqual(["change.hint"])
    expect(harness.gaps).toEqual([{ groupId: "group-1", since: 4, received: 5 }])
    expect(logged.length).toBe(1)
    expect(harness.errors).toEqual([])
  })

  it("connects, sends the handshake and pings when a status listener throws on open", async () => {
    const harness = createHarness()
    harness.transport.onStatus((snapshot) => {
      if (snapshot.status === TransportStatus.Open) listenerBug()
    })

    let thrown: unknown = null
    await withConsoleErrors(async () => {
      try {
        harness.transport.connect()
      } catch (error) {
        thrown = error
      }
      await drainMicrotasks()
      harness.settleHandshake()
      await harness.clock.advance(1_000)
    })

    expect(thrown).toBe(null)
    expect(kinds(harness.factory.latest)).toContain("client.sync")
    expect(kinds(harness.factory.latest)).toContain("client.ping")
  })

  it("still calls the second change listener", async () => {
    const harness = createHarness({ cursors: { "group-1": 4 } })
    const applied: number[] = []
    harness.transport.onChange(listenerBug)
    harness.transport.onChange((hint) => applied.push(hint.sequence))
    await harness.open()

    await withConsoleErrors(async () => {
      harness.factory.latest.receive(hintFrame("group-1", 5))
      await drainMicrotasks()
    })

    expect(applied).toEqual([5])
  })

  it("still calls the second error listener and reconnects", async () => {
    const harness = createHarness()
    const seen: Error[] = []
    harness.transport.onError(listenerBug)
    harness.transport.onError((error) => seen.push(error))
    await harness.open()

    const logged = await withConsoleErrors(() => harness.clock.advance(1_500))

    expect(seen.at(-1)).toBeInstanceOf(PongTimeoutError)
    expect(harness.transport.status).toBe(TransportStatus.Reconnecting)
    expect(logged.length).toBeGreaterThan(0)
  })

  it("still calls the second degraded listener", async () => {
    const harness = createHarness({
      handshakeAttempts: 1,
      handshakeAckTimeoutMs: 1_000,
      heartbeatIntervalMs: 60_000,
      pongTimeoutMs: 60_000,
    })
    const seen: Error[] = []
    harness.transport.onSyncDegraded(listenerBug)
    harness.transport.onSyncDegraded((error) => seen.push(error))
    harness.transport.connect()
    await drainMicrotasks()

    await withConsoleErrors(() => harness.clock.advance(1_000))

    expect(seen.length).toBe(1)
    expect(seen[0]).toBeInstanceOf(AckTimeoutError)
  })

  it("still calls the second handshake-acknowledged listener", async () => {
    const harness = createHarness()
    const seen: boolean[] = []
    harness.transport.onHandshakeAcknowledged(listenerBug)
    harness.transport.onHandshakeAcknowledged((event) => seen.push(event.reconnect))

    await withConsoleErrors(() => harness.open())

    expect(seen).toEqual([false])
  })
})

describe("ClientTransport calls on a dead socket", () => {
  it("fails a waiting command with ConnectionLostError the moment the pong deadline passes", async () => {
    const harness = createHarness({ heartbeatIntervalMs: 1_000, pongTimeoutMs: 500 })
    await harness.open()
    const call = track(harness.transport.command("group.rename", { title: "Trip" }))

    await harness.clock.advance(1_499)
    expect(call.settled).toBe(false)
    await harness.clock.advance(1)
    await drainMicrotasks()

    expect(call.error).toBeInstanceOf(ConnectionLostError)
    expect(harness.transport.pendingCalls).toBe(0)
  })
})

describe("ClientTransport stopped during the first handshake", () => {
  it("calls no degraded listener and no error listener", async () => {
    const harness = createHarness()
    harness.transport.connect()
    await drainMicrotasks()
    expect(harness.transport.pendingRequests).toBe(1)

    harness.transport.stop()
    await drainMicrotasks()

    expect(harness.transport.status).toBe(TransportStatus.Stopped)
    expect(harness.degraded).toEqual([])
    expect(harness.errors).toEqual([])
  })

  it("stays silent when connect() follows the stop in the same tick", async () => {
    const harness = createHarness()
    harness.transport.connect()
    await drainMicrotasks()

    harness.transport.stop()
    harness.transport.connect()
    await drainMicrotasks()

    expect(harness.degraded).toEqual([])
    expect(harness.errors).toEqual([])
  })

  it("stays silent and sends no sync frame when stopped while syncRequest resolves", async () => {
    let resolveSync: (value: { cursors: []; fromStart: true }) => void = () => {}
    const harness = createHarness({
      cursorsPort: (store) => ({
        cursorFor: (groupId) => store.cursorFor(groupId),
        apply: (change) => store.apply(change),
        syncRequest: () =>
          new Promise((resolve) => {
            resolveSync = resolve
          }),
      }),
    })
    harness.transport.connect()
    await drainMicrotasks()

    harness.transport.stop()
    resolveSync({ cursors: [], fromStart: true })
    await drainMicrotasks()

    expect(harness.degraded).toEqual([])
    expect(harness.errors).toEqual([])
    expect(kinds(harness.factory.latest)).not.toContain("client.sync")
  })

  it("stays silent when stopped while syncRequest rejects", async () => {
    let rejectSync: (error: Error) => void = () => {}
    const harness = createHarness({
      cursorsPort: (store) => ({
        cursorFor: (groupId) => store.cursorFor(groupId),
        apply: (change) => store.apply(change),
        syncRequest: () =>
          new Promise((_resolve, reject) => {
            rejectSync = reject
          }),
      }),
    })
    harness.transport.connect()
    await drainMicrotasks()

    harness.transport.stop()
    rejectSync(new Error("cursor storage unavailable"))
    await drainMicrotasks()

    expect(harness.degraded).toEqual([])
    expect(harness.errors).toEqual([])
  })

  it("sends no stale sync frame when stop() and connect() run during syncRequest", async () => {
    const resolvers: ((value: { cursors: []; fromStart: true }) => void)[] = []
    const harness = createHarness({
      cursorsPort: (store) => ({
        cursorFor: (groupId) => store.cursorFor(groupId),
        apply: (change) => store.apply(change),
        syncRequest: () =>
          new Promise((resolve) => {
            resolvers.push(resolve)
          }),
      }),
    })
    harness.transport.connect()
    await drainMicrotasks()
    const firstSocket = harness.factory.latest

    harness.transport.stop()
    harness.transport.connect()
    await drainMicrotasks()
    const secondSocket = harness.factory.latest
    resolvers[0]({ cursors: [], fromStart: true })
    await drainMicrotasks()

    expect(harness.degraded).toEqual([])
    expect(harness.errors).toEqual([])
    expect(kinds(firstSocket)).not.toContain("client.sync")
    expect(kinds(secondSocket)).not.toContain("client.sync")
  })
})

/**
 * A transport whose gate answers only when the test says so: each call waits in `answers`. The
 * socket has dropped and the first reconnect attempt is waiting on the gate.
 */
async function gateAnswering(options: HarnessOptions = {}) {
  const answers: ((result: GateResult) => void)[] = []
  /** Makes the matching gate call throw instead of answering. */
  const failures: ((error: Error) => void)[] = []
  const harness = createHarness({
    backoff: { baseMs: 100, factor: 2, maxMs: 400, jitterRatio: 0 },
    gate: () =>
      new Promise<GateResult>((resolve, reject) => {
        answers.push(resolve)
        failures.push(reject)
      }),
    ...options,
  })
  await harness.open()
  harness.factory.latest.dropFromPeer()
  await harness.clock.advance(100)
  expect(answers.length).toBe(1)
  /** Sockets not closed or closing. */
  const live = () =>
    harness.factory.sockets.filter((socket) =>
      socket.state !== SocketState.Closed && socket.state !== SocketState.Closing
    ).length
  return { harness, answers, failures, live }
}

describe("ClientTransport reconnect gate answering late", () => {
  it("opens one socket when the gate allows the current attempt", async () => {
    const { harness, answers, live } = await gateAnswering()

    answers[0]({ allowed: true })
    await drainMicrotasks()

    expect(harness.factory.sockets.length).toBe(2)
    expect(live()).toBe(1)
    expect(harness.transport.status).toBe(TransportStatus.Open)
  })

  it("stops with no socket open when the gate refuses the current attempt", async () => {
    const { harness, answers, live } = await gateAnswering()

    answers[0]({ allowed: false, reason: "signed out" })
    await drainMicrotasks()

    expect(harness.transport.status).toBe(TransportStatus.Stopped)
    expect(harness.errors.at(-1)).toBeInstanceOf(AuthGateError)
    expect(live()).toBe(0)
    await harness.clock.advance(10_000)
    expect(harness.factory.sockets.length).toBe(1)
  })

  it("stays stopped with no new socket when stop() ran before the gate allowed", async () => {
    const { harness, answers } = await gateAnswering()

    harness.transport.stop()
    answers[0]({ allowed: true })
    await drainMicrotasks()

    expect(harness.transport.status).toBe(TransportStatus.Stopped)
    expect(harness.factory.sockets.length).toBe(1)
    await harness.clock.advance(10_000)
    expect(harness.factory.sockets.length).toBe(1)
  })

  it("stays stopped with no new socket when stop() ran before the gate refused", async () => {
    const { harness, answers } = await gateAnswering()

    harness.transport.stop()
    answers[0]({ allowed: false })
    await drainMicrotasks()

    expect(harness.transport.status).toBe(TransportStatus.Stopped)
    expect(harness.factory.sockets.length).toBe(1)
  })

  it("keeps the one socket connect() opened when the gate allows afterwards", async () => {
    const { harness, answers, live } = await gateAnswering()

    harness.transport.connect()
    await drainMicrotasks()
    answers[0]({ allowed: true })
    await drainMicrotasks()

    expect(harness.factory.sockets.length).toBe(2)
    expect(live()).toBe(1)
    expect(harness.transport.status).toBe(TransportStatus.Open)
  })

  it("keeps the socket connect() opened open when the gate refuses afterwards", async () => {
    // connect() is the newer intent: the attempt it replaced must not stop the transport, and
    // must never leave it Stopped with a socket still open.
    const { harness, answers, live } = await gateAnswering()

    harness.transport.connect()
    await drainMicrotasks()
    answers[0]({ allowed: false })
    await drainMicrotasks()

    expect(harness.transport.status).toBe(TransportStatus.Open)
    expect(live()).toBe(1)
    expect(harness.errors.some((error) => error instanceof AuthGateError)).toBe(false)
  })

  it("times out a hung gate, retries, and ignores late settle from it", async () => {
    const { harness, answers, failures, live } = await gateAnswering({ gateTimeoutMs: 500 })

    await harness.clock.advance(499)
    expect(harness.errors).toEqual([])
    expect(harness.transport.status).toBe(TransportStatus.Reconnecting)

    await harness.clock.advance(1)
    expect(harness.errors.at(-1)).toBeInstanceOf(GateTimeoutError)
    expect((harness.errors.at(-1) as GateTimeoutError).timeoutMs).toBe(500)
    expect(harness.factory.sockets.length).toBe(1)
    expect(harness.transport.status).toBe(TransportStatus.Reconnecting)

    // Backoff for attempt 1 is 200ms.
    await harness.clock.advance(200)
    expect(answers.length).toBe(2)

    // Late settle (resolve or reject) from the timed-out first gate is ignored.
    answers[0]({ allowed: false, reason: "stale refusal" })
    failures[0](new Error("stale failure"))
    await drainMicrotasks()
    expect(harness.transport.status).toBe(TransportStatus.Reconnecting)
    expect(harness.errors.length).toBe(1)

    // The retry gate succeeds and opens a socket.
    answers[1]({ allowed: true })
    await drainMicrotasks()
    expect(harness.factory.sockets.length).toBe(2)
    expect(live()).toBe(1)
    expect(harness.transport.status).toBe(TransportStatus.Open)
  })

  it("clears the gate timer when stop() runs while the gate is pending", async () => {
    const { harness } = await gateAnswering({ gateTimeoutMs: 500 })
    expect(harness.clock.pendingTimers).toBe(1)

    harness.transport.stop()
    expect(harness.clock.pendingTimers).toBe(0)

    await harness.clock.advance(1_000)
    expect(harness.errors).toEqual([])
    expect(harness.transport.status).toBe(TransportStatus.Stopped)
    expect(harness.factory.sockets.length).toBe(1)
  })

  it("clears the old gate timer when resume() runs while the gate is pending", async () => {
    const { harness, answers } = await gateAnswering({ gateTimeoutMs: 500 })

    await harness.clock.advance(400)
    harness.transport.resume()
    await drainMicrotasks()
    expect(answers.length).toBe(2)
    expect(harness.clock.pendingTimers).toBe(1)

    // Passing the first gate's deadline (t+500) must not emit GateTimeoutError.
    await harness.clock.advance(100)
    expect(harness.errors).toEqual([])

    answers[1]({ allowed: true })
    await drainMicrotasks()
    expect(harness.factory.sockets.length).toBe(2)
    expect(harness.transport.status).toBe(TransportStatus.Open)
  })

  it("clears the old gate timer when connect() runs while the gate is pending", async () => {
    const { harness } = await gateAnswering({ gateTimeoutMs: 500 })

    harness.transport.connect()
    await drainMicrotasks()
    // Only heartbeat, healthy and handshake-ack timers; the abandoned gate timer is gone.
    expect(harness.clock.pendingTimers).toBe(3)

    await harness.clock.advance(600)
    expect(harness.errors).toEqual([])
    expect(harness.factory.sockets.length).toBe(2)
    expect(harness.transport.status).toBe(TransportStatus.Open)
  })

  it("opens one socket when resume() starts a second attempt and the first gate allows later", async () => {
    const { harness, answers, live } = await gateAnswering()

    harness.transport.resume()
    await drainMicrotasks()
    expect(answers.length).toBe(2)
    answers[1]({ allowed: true })
    await drainMicrotasks()
    expect(harness.factory.sockets.length).toBe(2)

    answers[0]({ allowed: true })
    await drainMicrotasks()

    expect(harness.factory.sockets.length).toBe(2)
    expect(live()).toBe(1)
    expect(harness.transport.status).toBe(TransportStatus.Open)
  })

  it("stays open when the first gate refuses after resume()'s attempt connected", async () => {
    const { harness, answers, live } = await gateAnswering()

    harness.transport.resume()
    await drainMicrotasks()
    answers[1]({ allowed: true })
    await drainMicrotasks()
    answers[0]({ allowed: false })
    await drainMicrotasks()

    expect(harness.transport.status).toBe(TransportStatus.Open)
    expect(live()).toBe(1)
    expect(harness.errors.some((error) => error instanceof AuthGateError)).toBe(false)
  })

  it("stays open and asks no gate again when the replaced attempt's gate throws", async () => {
    const { harness, answers, failures, live } = await gateAnswering()

    harness.transport.resume()
    await drainMicrotasks()
    answers[1]({ allowed: true })
    await drainMicrotasks()
    failures[0](new Error("gate unreachable"))
    await drainMicrotasks()
    await harness.clock.advance(400) // the longest backoff step: a retry would have asked by now

    expect(harness.transport.status).toBe(TransportStatus.Open)
    expect(live()).toBe(1)
    expect(answers.length).toBe(2)
    expect(harness.errors.some((error) => error.message === "gate unreachable")).toBe(false)
  })
})

describe("ClientTransport with a pull that never settles", () => {
  /** A transport whose pulls hang from the next hint on, so the hint chain never moves again. */
  async function hungPull(options: HarnessOptions = {}) {
    let hang = false
    const harness = createHarness({
      cursors: { "group-1": 4 },
      pull: () => hang ? new Promise<void>(() => {}) : undefined,
      ...options,
    })
    await harness.open()
    hang = true
    harness.factory.latest.receive(hintFrame("group-1", 5))
    await drainMicrotasks()
    harness.factory.latest.dropFromPeer(1006, "network lost")
    await drainMicrotasks()
    expect(harness.transport.status).toBe(TransportStatus.Reconnecting)
    return harness
  }

  it("still reconnects a dropped socket within the backoff", async () => {
    const harness = await hungPull({
      backoff: { baseMs: 100, factor: 2, maxMs: 400, jitterRatio: 0 },
    })

    await harness.clock.advance(100)

    expect(harness.factory.sockets.length).toBe(2)
    expect(harness.transport.status).toBe(TransportStatus.Open)
  })

  it("reconnects at once on resume()", async () => {
    const harness = await hungPull({
      backoff: { baseMs: 60_000, factor: 2, maxMs: 60_000, jitterRatio: 0 },
    })

    harness.transport.resume()
    await drainMicrotasks()

    expect(harness.factory.sockets.length).toBe(2)
    expect(harness.transport.status).toBe(TransportStatus.Open)
  })

  it("runs the reconnect's pull and applies its changes once the hung pull's deadline passes", async () => {
    let hang = false
    /** The newest sequence the server holds; a pull catches the cursor up to it. */
    let serverAt = 4
    const harness: Harness = createHarness({
      cursors: { "group-1": 4 },
      pullTimeoutMs: 200,
      backoff: { baseMs: 100, factor: 2, maxMs: 400, jitterRatio: 0 },
      pull: (gap) => {
        if (hang) {
          hang = false
          return new Promise<void>(() => {})
        }
        harness.store.advanceTo(gap.groupId, serverAt)
      },
    })
    await harness.open()
    hang = true
    harness.factory.latest.receive(hintFrame("group-1", 5)) // this pull never settles
    await drainMicrotasks()
    serverAt = 7
    harness.factory.latest.dropFromPeer(1006, "network lost")
    await harness.clock.advance(100)
    harness.settleHandshake()
    await drainMicrotasks()
    expect(harness.factory.sockets.length).toBe(2)

    await harness.clock.advance(100)

    expect(harness.gaps.at(-1)).toEqual({ groupId: "group-1", since: 4, received: 4 })
    expect(harness.store.cursorFor("group-1")).toBe(7)
  })
})

/** A pull the test settles by hand, with the signal the transport passed to it. */
interface ManualPull {
  gap: GapReport
  signal: AbortSignal
  resolve(): void
  reject(error: Error): void
}

/**
 * A warm client (`group-1` at 4) whose pulls wait in `pulls` until the test settles them, with a
 * 200 ms pull deadline. The first open's own pull has already succeeded.
 */
async function manualPulls(options: HarnessOptions = {}) {
  const pulls: ManualPull[] = []
  const harness = createHarness({
    cursors: { "group-1": 4 },
    pullTimeoutMs: 200,
    backoff: { baseMs: 100, factor: 2, maxMs: 400, jitterRatio: 0 },
    pull: (gap, { signal }) =>
      new Promise<void>((resolve, reject) => pulls.push({ gap, signal, resolve, reject })),
    ...options,
  })
  await harness.open()
  pulls.shift()?.resolve()
  await drainMicrotasks()
  harness.gaps.length = 0
  const applied: number[] = []
  harness.transport.onChange((hint) => applied.push(hint.sequence))
  const timeouts = () => harness.errors.filter((error) => error instanceof PullTimeoutError)
  return { harness, pulls, applied, timeouts }
}

describe("ClientTransport pull deadline", () => {
  it("reports a reconnect pull that outlives its deadline once, aborts it and runs the next task", async () => {
    const { harness, pulls, timeouts } = await manualPulls()
    harness.factory.latest.dropFromPeer()
    await harness.clock.advance(100)
    harness.settleHandshake()
    await drainMicrotasks()
    expect(pulls.map((pull) => pull.gap)).toEqual([{ groupId: "group-1", since: 4, received: 4 }])
    harness.factory.latest.receive(hintFrame("group-1", 5))
    await drainMicrotasks()
    expect(pulls.length).toBe(1) // the hint waits behind the reconnect's pull

    await harness.clock.advance(199)
    expect(timeouts()).toEqual([])
    expect(pulls[0].signal.aborted).toBe(false)
    await harness.clock.advance(1)

    expect(timeouts().length).toBe(1)
    expect(timeouts()[0]).toMatchObject({ groupId: "group-1", timeoutMs: 200 })
    expect(timeouts()[0].message).toBe(`pull for group "group-1" did not settle within 200ms`)
    expect(pulls[0].signal.aborted).toBe(true)
    expect(pulls.map((pull) => pull.gap)).toEqual([
      { groupId: "group-1", since: 4, received: 4 },
      { groupId: "group-1", since: 4, received: 5 },
    ])
  })

  it("applies a hint that arrives after a pull that never settles, from the unmoved cursor", async () => {
    const { harness, pulls, applied } = await manualPulls()
    harness.factory.latest.receive(hintFrame("group-1", 5)) // never settled by the test
    await drainMicrotasks()
    await harness.clock.advance(50)
    harness.factory.latest.receive(hintFrame("group-1", 6))
    await drainMicrotasks()
    expect(pulls.length).toBe(1)

    await harness.clock.advance(150)
    expect(pulls.map((pull) => pull.gap)).toEqual([
      { groupId: "group-1", since: 4, received: 5 },
      { groupId: "group-1", since: 4, received: 6 },
    ])
    harness.store.advanceTo("group-1", 5) // the second pull fetched change 5 as well
    pulls[1].resolve()
    await drainMicrotasks()

    expect(applied).toEqual([6])
    expect(harness.store.cursorFor("group-1")).toBe(6)
  })

  it("clears the deadline when a pull resolves in time", async () => {
    const { harness, pulls, applied, timeouts } = await manualPulls()
    harness.factory.latest.receive(hintFrame("group-1", 5))
    await drainMicrotasks()
    await harness.clock.advance(100)
    const timers = harness.clock.pendingTimers

    pulls[0].resolve()
    await drainMicrotasks()

    expect(harness.clock.pendingTimers).toBe(timers - 1)
    expect(applied).toEqual([5])
    await harness.clock.advance(200)
    expect(timeouts()).toEqual([])
    expect(pulls[0].signal.aborted).toBe(false)
  })

  it("reports a pull that rejects in time once, and no timeout after it", async () => {
    const { harness, pulls, timeouts } = await manualPulls()
    harness.factory.latest.receive(hintFrame("group-1", 5))
    await drainMicrotasks()
    await harness.clock.advance(100)

    pulls[0].reject(new Error("fetch failed"))
    await drainMicrotasks()
    await harness.clock.advance(200)

    expect(harness.errors.filter((error) => error.message === "fetch failed").length).toBe(1)
    expect(timeouts()).toEqual([])
    expect(harness.store.cursorFor("group-1")).toBe(4)
  })

  it("ignores a pull that resolves after its deadline", async () => {
    const { harness, pulls, applied } = await manualPulls()
    harness.factory.latest.receive(hintFrame("group-1", 5))
    await drainMicrotasks()
    await harness.clock.advance(200)
    const errors = harness.errors.length

    pulls[0].resolve()
    await drainMicrotasks()

    expect(applied).toEqual([])
    expect(harness.store.cursorFor("group-1")).toBe(4)
    expect(harness.errors.length).toBe(errors)
  })

  it("does not report a pull that rejects after its deadline", async () => {
    const { harness, pulls, timeouts } = await manualPulls()
    harness.factory.latest.receive(hintFrame("group-1", 5))
    await drainMicrotasks()
    await harness.clock.advance(200)
    expect(timeouts().length).toBe(1)
    const errors = harness.errors.length

    pulls[0].reject(new Error("aborted"))
    await drainMicrotasks()

    expect(harness.errors.length).toBe(errors)
  })

  it("honours a custom pullTimeoutMs", async () => {
    const { harness, timeouts } = await manualPulls({ pullTimeoutMs: 350 })
    harness.factory.latest.receive(hintFrame("group-1", 5))
    await drainMicrotasks()

    await harness.clock.advance(349)
    expect(timeouts()).toEqual([])
    await harness.clock.advance(1)

    expect(timeouts().map((error) => error.timeoutMs)).toEqual([350])
  })

  it("gives a pull 30 seconds by default", async () => {
    const { harness, timeouts } = await manualPulls({
      pullTimeoutMs: undefined,
      heartbeatIntervalMs: 120_000,
    })
    harness.factory.latest.receive(hintFrame("group-1", 5))
    await drainMicrotasks()

    await harness.clock.advance(29_999)
    expect(timeouts()).toEqual([])
    await harness.clock.advance(1)

    expect(timeouts().map((error) => error.timeoutMs)).toEqual([30_000])
  })

  it("abandons the pull in flight on stop(), leaving no timer, and pulls again after connect()", async () => {
    const { harness, pulls, timeouts } = await manualPulls({
      cursors: { "group-1": 4, "group-2": 7 },
    })
    pulls.shift()?.resolve() // the first open's pull of group-2
    await drainMicrotasks()
    harness.factory.latest.dropFromPeer()
    await harness.clock.advance(100)
    expect(pulls.map((pull) => pull.gap.groupId)).toEqual(["group-1"])

    harness.transport.stop()
    await drainMicrotasks()

    expect(pulls[0].signal.aborted).toBe(true)
    expect(pulls.length).toBe(1) // group-2 is not pulled by a stopped transport
    expect(harness.clock.pendingTimers).toBe(0)
    expect(timeouts()).toEqual([])

    harness.transport.connect()
    await drainMicrotasks()
    harness.settleHandshake()
    await drainMicrotasks()
    expect(pulls.map((pull) => pull.gap.groupId)).toEqual(["group-1", "group-1"])
  })
})
