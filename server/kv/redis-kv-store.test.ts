/**
 * `RedisKvStore`'s reconnect behaviour, tested against a fake `Deno.connect` instead
 * of a real Redis — the unit tier has no `--allow-net`, so nothing here opens a real
 * socket. `Deno.connect` is reassigned per test (and restored in `finally`) to hand
 * back a minimal RESP-speaking fake connection: enough for `@iuioiua/redis`'s
 * `RedisClient`, which only ever touches `.readable`, `.writable` and, through this
 * module, `.close()`.
 *
 * Everything that needs a real server — the actual `PING`/`GET`/`SET` round trip,
 * `CLIENT KILL` proving a genuinely dead connection recovers — lives in
 * `redis-kv-store.integration.test.ts`. What belongs here is the reconnect
 * *orchestration* that fakes can exercise without a network: one shared attempt for
 * concurrent callers, `close()` racing a reconnect, and a failed reconnect leaving the
 * next call free to try again.
 */
import { assertEquals, assertInstanceOf, assertRejects } from "@std/assert"
import { RedisError } from "@iuioiua/redis"
import { afterEach, describe, it } from "@std/testing/bdd"
import { withProperties } from "@integration-testing"
import {
  RedisKvStore,
  RedisKvStoreAuthError,
  RedisKvStoreClosedError,
  RedisKvStoreConnectionError,
} from "./redis-kv-store.ts"

const originalConnect = Deno.connect
const originalAbortTimeout = AbortSignal.timeout
const originalSetTimeout = globalThis.setTimeout
const originalClearTimeout = globalThis.clearTimeout
/** A `setTimeout` whose timer fires on the next tick, whatever delay it was asked for. */
const nextTickTimeout = (
  (callback: () => void) => originalSetTimeout(callback, 0)
) as typeof setTimeout

afterEach(() => {
  Deno.connect = originalConnect
  AbortSignal.timeout = originalAbortTimeout
})

/** Polls `condition` on macrotask ticks until it holds; fails after 100 ticks. */
async function waitFor(condition: () => boolean): Promise<void> {
  for (let tick = 0; tick < 100; tick++) {
    if (condition()) return
    await new Promise((resolve) => originalSetTimeout(resolve, 0))
  }
  throw new Error("waitFor: condition never held")
}

/** One line of a RESP reply, as `+OK`, `$-1` (null), `$5\r\nhello`, etc. */
type RespLine = string

function encodeReply(line: RespLine): Uint8Array {
  return new TextEncoder().encode(`${line}\r\n`)
}

/** A fake connection's controls: feed replies in, read what was sent, and see when it closes. */
interface FakeConn {
  conn: Deno.TcpConn
  /** Every command this connection received, most recent last, as its RESP text. */
  readonly writes: string[]
  /** Queues one reply line (see {@link RespLine}) for the next command. */
  reply(line: RespLine): void
  /** Ends the readable side as Redis closing the socket would — the next read fails. */
  breakConnection(): void
  /**
   * Makes this connection's next `write()` reject with `error` instead of
   * succeeding — a write that fails while that same command's read is still
   * pending, the way a half-dead socket does.
   */
  failNextWrite(error: Error): void
  closed: boolean
}

/**
 * A `Deno.TcpConn`-shaped fake: a controllable `readable`/`writable` pair and a
 * `close()` that both flips a flag `RedisKvStore` never inspects here and ends the
 * readable side, the way closing a real socket ends its own read side too — needed
 * so a `close()` called while a read is pending (the `PING` deadline in
 * `#openConnection`, in particular) actually unblocks it instead of leaving it
 * hanging forever. Every other `Deno.TcpConn` member (`rid`, `localAddr`, ...) is
 * unused by `RedisClient` or by this module, so the cast is the honest way to say
 * "only these three matter".
 */
function createFakeConn(): FakeConn {
  let readController: ReadableStreamDefaultController<Uint8Array> | undefined
  let readableSettled = false
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      readController = controller
    },
  })
  const writes: string[] = []
  let pendingWriteFailure: Error | undefined
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      writes.push(new TextDecoder().decode(chunk))
      if (pendingWriteFailure) {
        const error = pendingWriteFailure
        pendingWriteFailure = undefined
        return Promise.reject(error)
      }
      return Promise.resolve()
    },
  })
  const state: FakeConn = {
    conn: {
      readable,
      writable,
      close() {
        if (state.closed) return
        state.closed = true
        if (!readableSettled) {
          readableSettled = true
          readController?.error(new Error("fake connection closed locally"))
        }
      },
    } as unknown as Deno.TcpConn,
    writes,
    reply(line) {
      readController?.enqueue(encodeReply(line))
    },
    breakConnection() {
      readableSettled = true
      readController?.error(new Error("fake connection broke"))
    },
    failNextWrite(error) {
      pendingWriteFailure = error
    },
    closed: false,
  }
  return state
}

/** Installs a fake `Deno.connect` that hands out `conns` in order, one call each. */
function stubConnect(conns: FakeConn[]): { calls: number } {
  const state = { calls: 0 }
  Deno.connect = (() => {
    const fake = conns[state.calls]
    state.calls++
    if (!fake) {
      throw new Error(`stubConnect: no fake connection queued for call ${state.calls}`)
    }
    // PONG is queued before the connection is handed back so PING has an answer
    // ready the moment RedisKvStore's own connect logic sends it.
    fake.reply("+PONG")
    return Promise.resolve(fake.conn)
  }) as unknown as typeof Deno.connect
  return state
}

/**
 * Installs a fake `Deno.connect` that hands out `replacement` and counts its calls. The
 * caller queues every reply up front, `+PONG` first, so their order is fixed.
 */
function stubReplacement(replacement: FakeConn): { calls: number } {
  const state = { calls: 0 }
  Deno.connect = (() => {
    state.calls++
    return Promise.resolve(replacement.conn)
  }) as unknown as typeof Deno.connect
  return state
}

/** Connects a store against a fresh fake connection, consuming the queued PONG. */
async function connectFake(): Promise<
  { store: RedisKvStore; conns: FakeConn[]; calls: { calls: number } }
> {
  const conns = [createFakeConn()]
  const calls = stubConnect(conns)
  const store = await RedisKvStore.connect("fake-host", 6379, "unit_kv")
  return { store, conns, calls }
}

describe("RedisKvStore.connect", () => {
  it("refuses an empty keyPrefix without touching the network", async () => {
    await assertRejects(() => RedisKvStore.connect("127.0.0.1", 0, ""), TypeError)
  })
})

/** Installs a fake `Deno.connect` that hands out `conn` once, after queueing `replies` on it. */
function stubConnectWith(conn: FakeConn, replies: RespLine[]): void {
  for (const line of replies) conn.reply(line)
  Deno.connect = (() => Promise.resolve(conn.conn)) as unknown as typeof Deno.connect
}

const SECRET = "hunter2-not-a-real-password"

describe("RedisKvStore.connect authentication", () => {
  it("sends AUTH with the password before PING", async () => {
    const conn = createFakeConn()
    stubConnectWith(conn, ["+OK", "+PONG"])

    await RedisKvStore.connect("fake-host", 6379, "unit_kv", { password: SECRET })

    assertEquals(conn.writes.length, 2)
    assertEquals(conn.writes[0], `*2\r\n$4\r\nAUTH\r\n$${SECRET.length}\r\n${SECRET}\r\n`)
    assertEquals(conn.writes[1], "*1\r\n$4\r\nPING\r\n")
  })

  it("sends the user name too when one is given", async () => {
    const conn = createFakeConn()
    stubConnectWith(conn, ["+OK", "+PONG"])

    await RedisKvStore.connect("fake-host", 6379, "unit_kv", { username: "api", password: SECRET })

    assertEquals(
      conn.writes[0],
      `*3\r\n$4\r\nAUTH\r\n$3\r\napi\r\n$${SECRET.length}\r\n${SECRET}\r\n`,
    )
  })

  it("sends no AUTH when no password is given", async () => {
    const conn = createFakeConn()
    stubConnectWith(conn, ["+PONG"])

    await RedisKvStore.connect("fake-host", 6379, "unit_kv")

    assertEquals(conn.writes, ["*1\r\n$4\r\nPING\r\n"])
  })

  it("rejects a wrong password with a clear error, closes the socket, and never repeats the password", async () => {
    const conn = createFakeConn()
    stubConnectWith(conn, ["-WRONGPASS invalid username-password pair"])

    const error = await assertRejects(
      () => RedisKvStore.connect("fake-host", 6379, "unit_kv", { password: SECRET }),
      RedisKvStoreAuthError,
    )

    assertInstanceOf(error, RedisKvStoreAuthError)
    assertEquals(error.code, "WRONGPASS")
    assertEquals(error.message, "KV server refused the credentials (WRONGPASS)")
    assertEquals(String(error).includes(SECRET), false)
    assertEquals(conn.closed, true)
  })

  it("rejects a missing password with an error that says a password is needed and closes the socket", async () => {
    const conn = createFakeConn()
    stubConnectWith(conn, ["-NOAUTH Authentication required."])

    const error = await assertRejects(
      () => RedisKvStore.connect("fake-host", 6379, "unit_kv"),
      RedisKvStoreAuthError,
    )

    assertInstanceOf(error, RedisKvStoreAuthError)
    assertEquals(error.code, "NOAUTH")
    assertEquals(error.message.includes("requires a password"), true)
    assertEquals(conn.closed, true)
  })

  it("rejects an AUTH reply other than OK with a RedisKvStoreAuthError and closes the socket", async () => {
    const conn = createFakeConn()
    stubConnectWith(conn, ["+NOPE"])

    const error = await assertRejects(
      () => RedisKvStore.connect("fake-host", 6379, "unit_kv", { password: SECRET }),
      RedisKvStoreAuthError,
    )

    assertEquals(error.code, "UNEXPECTED_REPLY")
    assertEquals(conn.closed, true)
    assertEquals(conn.writes.length, 1) // no PING after a refused AUTH
  })

  it("throws a TypeError for a username without a password, before opening a socket", async () => {
    Deno.connect = (() => {
      throw new Error("must not connect")
    }) as unknown as typeof Deno.connect

    await assertRejects(
      () => RedisKvStore.connect("fake-host", 6379, "unit_kv", { username: "api" }),
      TypeError,
    )
  })

  it("times out and rejects instead of hanging when AUTH never answers", async () => {
    const conn = createFakeConn()
    stubConnectWith(conn, []) // accepts the connection, answers nothing
    // The deadline timer fires on the next tick instead of after 5 seconds.
    // A timer that starts only after AUTH would leave this pending forever: fail instead of hang.
    let guardTimer: ReturnType<typeof setTimeout> | undefined
    const guard = new Promise<never>((_, reject) => {
      guardTimer = originalSetTimeout(
        () => reject(new Error("connect hung: AUTH is outside the deadline")),
        2000,
      )
    })

    let failure: unknown
    try {
      failure = await withProperties(
        globalThis,
        { setTimeout: nextTickTimeout },
        () =>
          Promise.race([
            RedisKvStore.connect({
              hostname: "fake-host",
              port: 6379,
              keyPrefix: "unit_kv",
              password: SECRET,
              connectAttempts: 1,
            }).then(
              () => undefined,
              (error: unknown) => error,
            ),
            guard,
          ]),
      )
    } finally {
      clearTimeout(guardTimer)
    }

    assertInstanceOf(failure, Error)
    const cause = failure.cause
    assertInstanceOf(cause, DOMException)
    assertEquals(cause.name, "TimeoutError")
    assertEquals(cause.message, "AUTH got no reply in time")
    assertEquals(conn.closed, true)
  })

  it("sends AUTH again on the connection that replaces a dead one", async () => {
    const first = createFakeConn()
    stubConnectWith(first, ["+OK", "+PONG"])
    const store = await RedisKvStore.connect("fake-host", 6379, "unit_kv", { password: SECRET })
    first.breakConnection()
    const replacement = createFakeConn()
    stubConnectWith(replacement, ["+OK", "+PONG", "$-1"])

    assertEquals(await store.get("k"), null)

    assertEquals(replacement.writes[0].includes(`AUTH\r\n$${SECRET.length}\r\n${SECRET}`), true)
    assertEquals(replacement.writes[1], "*1\r\n$4\r\nPING\r\n")
  })
})

/** A fake connection whose `close()` throws, as `Deno.Conn.close()` does on a socket already gone. */
function createConnThatThrowsOnClose(): FakeConn {
  const conn = createFakeConn()
  ;(conn.conn as { close(): void }).close = () => {
    throw new Deno.errors.BadResource("Bad resource ID")
  }
  return conn
}

describe("RedisKvStore.connect with an options object", () => {
  const target = { hostname: "fake-host", port: 6379, keyPrefix: "unit_kv" }

  it("connects without AUTH and the store round-trips a value", async () => {
    const conn = createFakeConn()
    stubConnectWith(conn, ["+PONG", "+OK", "$2\r\nv1"])

    const store = await RedisKvStore.connect(target)
    await store.set("k", "v1", 60)

    assertEquals(await store.get("k"), "v1")
    assertEquals(conn.writes[0], "*1\r\n$4\r\nPING\r\n")
    assertEquals(conn.writes.some((write) => write.includes("AUTH")), false)
  })

  it("sends AUTH with the password before PING", async () => {
    const conn = createFakeConn()
    stubConnectWith(conn, ["+OK", "+PONG"])

    await RedisKvStore.connect({ ...target, password: SECRET })

    assertEquals(conn.writes.length, 2)
    assertEquals(conn.writes[0], `*2\r\n$4\r\nAUTH\r\n$${SECRET.length}\r\n${SECRET}\r\n`)
    assertEquals(conn.writes[1], "*1\r\n$4\r\nPING\r\n")
  })

  it("sends the user name too when one is given", async () => {
    const conn = createFakeConn()
    stubConnectWith(conn, ["+OK", "+PONG"])

    await RedisKvStore.connect({ ...target, username: "api", password: SECRET })

    assertEquals(
      conn.writes[0],
      `*3\r\n$4\r\nAUTH\r\n$3\r\napi\r\n$${SECRET.length}\r\n${SECRET}\r\n`,
    )
  })

  it("refuses an empty keyPrefix without touching the network", async () => {
    Deno.connect = (() => {
      throw new Error("must not connect")
    }) as unknown as typeof Deno.connect

    await assertRejects(() => RedisKvStore.connect({ ...target, keyPrefix: "" }), TypeError)
  })

  it("throws a TypeError for a username without a password, before opening a socket", async () => {
    Deno.connect = (() => {
      throw new Error("must not connect")
    }) as unknown as typeof Deno.connect

    await assertRejects(() => RedisKvStore.connect({ ...target, username: "api" }), TypeError)
  })

  it("sends the same bytes and key prefix as the positional form", async () => {
    const run = async (connect: () => Promise<RedisKvStore>): Promise<string[]> => {
      const conn = createFakeConn()
      stubConnectWith(conn, ["+OK", "+PONG", "$-1"])
      await (await connect()).get("k")
      return conn.writes
    }

    const positional = await run(() =>
      RedisKvStore.connect("fake-host", 6379, "unit_kv", { username: "api", password: SECRET })
    )
    const options = await run(() =>
      RedisKvStore.connect({ ...target, username: "api", password: SECRET })
    )

    assertEquals(options, positional)
    assertEquals(options[2].includes("unit_kv:k"), true)
  })
})

describe("RedisKvStore.connect on a socket that is already gone", () => {
  it("throws the refused-credentials error, not the BadResource from closing the socket", async () => {
    stubConnectWith(createConnThatThrowsOnClose(), ["-WRONGPASS invalid username-password pair"])

    const error = await assertRejects(
      () => RedisKvStore.connect("fake-host", 6379, "unit_kv", { password: SECRET }),
      RedisKvStoreAuthError,
    )

    assertEquals(error.code, "WRONGPASS")
  })

  it("throws the unexpected-PING-reply error, not the BadResource from closing the socket", async () => {
    stubConnectWith(createConnThatThrowsOnClose(), ["+NOPE"])

    const error = await assertRejects(
      () =>
        RedisKvStore.connect({
          hostname: "fake-host",
          port: 6379,
          keyPrefix: "unit_kv",
          connectAttempts: 1,
        }),
      Error,
    )

    assertEquals((error.cause as Error).message, "Failed to connect to KV: NOPE")
  })
})

describe("RedisKvStore.connect retrying the first connection", () => {
  const target = { hostname: "kv.example.test", port: 6379, keyPrefix: "unit_kv" }

  // #1459: invalid retry settings must fail before opening a socket.
  for (const connectAttempts of [0, -1, NaN, 1.5, Infinity]) {
    it(`rejects connectAttempts=${connectAttempts} before connecting`, async () => {
      const calls = stubConnect([createFakeConn()])
      await assertRejects(
        () => RedisKvStore.connect({ ...target, connectAttempts }),
        TypeError,
        "connectAttempts",
      )
      assertEquals(calls.calls, 0)
    })
  }

  for (const connectRetryDelayMs of [-1, NaN, Infinity]) {
    it(`rejects connectRetryDelayMs=${connectRetryDelayMs} before connecting`, async () => {
      const calls = stubConnect([createFakeConn()])
      await assertRejects(
        () => RedisKvStore.connect({ ...target, connectRetryDelayMs }),
        TypeError,
        "connectRetryDelayMs",
      )
      assertEquals(calls.calls, 0)
    })
  }

  it("reports invalid attempts first when both retry settings are invalid", async () => {
    const calls = stubConnect([createFakeConn()])
    await assertRejects(
      () => RedisKvStore.connect({ ...target, connectAttempts: 0, connectRetryDelayMs: -1 }),
      TypeError,
      "connectAttempts",
    )
    assertEquals(calls.calls, 0)
  })

  it("accepts one attempt and a fractional retry delay", async () => {
    const calls = stubConnect([createFakeConn()])
    const store = await RedisKvStore.connect({
      ...target,
      connectAttempts: 1,
      connectRetryDelayMs: 0.5,
    })
    store.close()
    assertEquals(calls.calls, 1)
  })

  it("retries a refused connect and succeeds on a later attempt", async () => {
    const ok = createFakeConn()
    ok.reply("+PONG")
    let calls = 0
    Deno.connect = (() => {
      calls++
      return calls < 3
        ? Promise.reject(new Deno.errors.ConnectionRefused("refused"))
        : Promise.resolve(ok.conn)
    }) as unknown as typeof Deno.connect

    await RedisKvStore.connect({ ...target, connectRetryDelayMs: 0 })

    assertEquals(calls, 3)
  })

  it("names host, port and attempts when all fail, and keeps the last error", async () => {
    let calls = 0
    const last = new Deno.errors.ConnectionRefused("refused")
    Deno.connect = (() => {
      calls++
      return Promise.reject(last)
    }) as unknown as typeof Deno.connect

    const error = await assertRejects(
      () => RedisKvStore.connect({ ...target, password: SECRET, connectRetryDelayMs: 0 }),
      Error,
      "Redis connect to kv.example.test:6379 failed after 4 attempts",
    )

    assertEquals(calls, 4)
    assertEquals(error.cause, last)
    assertEquals(String(error).includes(SECRET), false)
  })

  it("says it timed out after the bound when the last error is a timeout", async () => {
    Deno.connect = (() =>
      Promise.reject(
        new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      )) as unknown as typeof Deno.connect

    await assertRejects(
      () => RedisKvStore.connect({ ...target, connectAttempts: 2, connectRetryDelayMs: 0 }),
      Error,
      "Redis connect to kv.example.test:6379 failed after 2 attempts: timed out after 5000 ms",
    )
  })

  it("waits connectRetryDelayMs between attempts, not after the last", async () => {
    const delays: number[] = []
    Deno.connect = (() => Promise.reject(new Error("down"))) as unknown as typeof Deno.connect

    await withProperties(
      globalThis,
      {
        setTimeout: ((callback: () => void, ms?: number) => {
          delays.push(ms ?? -1)
          return originalSetTimeout(callback, 0)
        }) as typeof setTimeout,
      },
      () =>
        assertRejects(() =>
          RedisKvStore.connect({ ...target, connectAttempts: 3, connectRetryDelayMs: 7 })
        ),
    )

    assertEquals(delays.filter((ms) => ms === 7), [7, 7])
  })

  it("does not retry a refused password", async () => {
    const conn = createFakeConn()
    conn.reply("-WRONGPASS invalid username-password pair")
    let calls = 0
    Deno.connect = (() => {
      calls++
      return Promise.resolve(conn.conn)
    }) as unknown as typeof Deno.connect

    await assertRejects(
      () => RedisKvStore.connect({ ...target, password: SECRET, connectRetryDelayMs: 0 }),
      RedisKvStoreAuthError,
    )

    assertEquals(calls, 1)
  })
})

describe("RedisKvStore reconnecting after a dead connection", () => {
  it("shares one reconnect attempt between concurrent callers", async () => {
    const { store, conns } = await connectFake()

    // Kills the first call outright — its own read fails in flight, and its one
    // reconnect fails too, because stubConnect has no second fake queued — which is
    // what records the connection error every later call finds.
    conns[0].breakConnection()
    await assertRejects(() => store.get("k"), RedisKvStoreConnectionError)

    // Every reply this replacement will ever hand out is queued up front, in the
    // exact order the two commands below expect: the PING from the reconnect first,
    // then one GET reply per concurrent caller. Queuing them now, rather than having
    // Deno.connect enqueue the PONG lazily when called, is what keeps that order
    // fixed regardless of exactly when the reconnect's Deno.connect call happens.
    const replacement = createFakeConn()
    replacement.reply("+PONG")
    replacement.reply("$-1") // GET "a" -> null
    replacement.reply("$-1") // GET "b" -> null
    let reconnectCalls = 0
    Deno.connect = (() => {
      reconnectCalls++
      return Promise.resolve(replacement.conn)
    }) as unknown as typeof Deno.connect

    const [a, b] = await Promise.all([store.get("a"), store.get("b")])

    assertEquals(a, null)
    assertEquals(b, null)
    // Both concurrent callers found the connection dead, but only one of them opened
    // a socket — the other rode that same in-flight reconnect instead of racing to
    // open a second one.
    assertEquals(reconnectCalls, 1)
    // And the dead socket itself is not just abandoned: the reconnect closed it.
    assertEquals(conns[0].closed, true)

    store.close()
  })

  it("throws when a reconnect fails, and lets the next call try again", async () => {
    const { store, conns } = await connectFake()

    conns[0].breakConnection()
    await assertRejects(() => store.get("k"), RedisKvStoreConnectionError)

    // The reconnect attempt itself fails to open a socket at all.
    Deno.connect =
      (() => Promise.reject(new Error("ECONNREFUSED (fake)"))) as unknown as typeof Deno.connect
    const failure = await assertRejects(() => store.get("k"), RedisKvStoreConnectionError)
    assertEquals((failure.cause as Error).message, "ECONNREFUSED (fake)")

    // The next call gets its own fresh attempt, which this time succeeds. Both
    // replies are queued up front, in order, so the PING inside the reconnect
    // consumes the PONG before the GET below ever reads the second reply.
    const replacement = createFakeConn()
    replacement.reply("+PONG")
    replacement.reply("$-1") // GET "k" -> null
    Deno.connect = (() => Promise.resolve(replacement.conn)) as unknown as typeof Deno.connect
    assertEquals(await store.get("k"), null)

    store.close()
  })

  it("closes the new socket and throws RedisKvStoreClosedError when close() races a reconnect", async () => {
    const { store, conns } = await connectFake()

    conns[0].breakConnection()
    await assertRejects(() => store.get("k"), RedisKvStoreConnectionError)

    // The reconnect's own Deno.connect only resolves once this test lets it, so
    // store.close() below is guaranteed to run while the reconnect is still in
    // flight, not before or after it.
    const replacement = createFakeConn()
    replacement.reply("+PONG") // queued now; the buffered reply waits for PING below
    let resolveConnect: (() => void) | undefined
    Deno.connect = (() =>
      new Promise<Deno.TcpConn>((resolve) => {
        resolveConnect = () => resolve(replacement.conn)
      })) as unknown as typeof Deno.connect

    const pending = store.get("k")
    store.close()
    resolveConnect?.()

    await assertRejects(() => pending, RedisKvStoreClosedError)
    assertEquals(replacement.closed, true)

    // Every call after close() throws the same way, without touching the network.
    await assertRejects(() => store.get("k"), RedisKvStoreClosedError)
  })

  it("does not blame a late failure from the old connection on the new one", async () => {
    const { store, conns } = await connectFake()

    // The old connection's write for the upcoming GET "a" will fail, but its read
    // is left pending — a write failing while that same call's read is still in
    // flight, not a connection that is already fully dead.
    conns[0].failNextWrite(new Error("write boom (fake)"))
    const pendingA = store.get("a")
    // The write is never awaited by RedisClient itself (see trapWriteErrors' own
    // doc comment), so its failure lands on the holder asynchronously; a macrotask
    // tick is enough to let it land before the next call checks for it.
    await new Promise((resolve) => setTimeout(resolve, 0))

    // The second call finds the connection dead (from that write failure) and
    // reconnects onto a fresh one — a real Deno.connect count, isolated from the
    // one connectFake() already made for the initial connect.
    const replacement = createFakeConn()
    replacement.reply("+PONG")
    replacement.reply("$-1") // GET "b" -> null
    replacement.reply("$-1") // GET "a", resent on the fresh connection -> null
    replacement.reply("$-1") // GET "c" -> null, read only if a third connect never happens
    let connectCalls = 0
    Deno.connect = (() => {
      connectCalls++
      return Promise.resolve(replacement.conn)
    }) as unknown as typeof Deno.connect
    assertEquals(await store.get("b"), null)
    assertEquals(connectCalls, 1)

    // Only now, well after the reconnect above already swapped in the new
    // connection and a fresh error holder, does the old connection's still-pending
    // read fail late. The "a" call resends its GET on the connection the other call
    // already opened, without opening one of its own.
    conns[0].breakConnection()
    assertEquals(await pendingA, null)
    assertEquals(connectCalls, 1)

    // The late failure must be recorded on the OLD holder, the one the dead "a"
    // call actually used — not on the store's current one. A third call proceeds
    // straight on the already-reconnected connection instead of opening a socket
    // it does not need.
    assertEquals(await store.get("c"), null)
    assertEquals(connectCalls, 1)

    store.close()
  })

  it("times out and rejects instead of hanging when Deno.connect never settles", async () => {
    const { store, conns } = await connectFake()
    conns[0].breakConnection()
    await assertRejects(() => store.get("k"), RedisKvStoreConnectionError)

    // Stubs AbortSignal.timeout itself instead of waiting out the real 5-second
    // bound: it hands back an already-aborted signal, the same way the real one
    // would once its timer fired, so the reconnect's Deno.connect call below is
    // aborted the instant it is made. FakeTime is not used here: it would pull in
    // @std/testing/time's own dependencies, which this worktree's deno.lock does
    // not have and is not allowed to change.
    AbortSignal.timeout = ((_ms: number) =>
      AbortSignal.abort(
        new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      )) as typeof AbortSignal.timeout

    // A Deno.connect that never resolves on its own — exactly what connecting to
    // an unreachable, rather than a refusing, host looks like — but honours the
    // signal it was given, the same contract the real Deno.connect makes.
    Deno.connect =
      ((options: { signal?: AbortSignal }) =>
        new Promise<Deno.TcpConn>((_resolve, reject) => {
          if (options.signal?.aborted) {
            reject(options.signal.reason)
            return
          }
          options.signal?.addEventListener("abort", () => reject(options.signal!.reason))
        })) as unknown as typeof Deno.connect

    const failure = await assertRejects(() => store.get("k"), RedisKvStoreConnectionError)
    assertEquals((failure.cause as DOMException).name, "TimeoutError")

    store.close()
  })

  it("times out and rejects instead of hanging when PING never answers", async () => {
    const { store, conns } = await connectFake()
    conns[0].breakConnection()
    await assertRejects(() => store.get("k"), RedisKvStoreConnectionError)

    // A connection that accepts the reconnect's Deno.connect just fine but never
    // answers PING at all — a frozen Redis, or a proxy whose backend is down. No
    // reply is ever queued on it.
    const replacement = createFakeConn()
    Deno.connect = (() => Promise.resolve(replacement.conn)) as unknown as typeof Deno.connect

    // Stubs setTimeout itself instead of waiting out the real 5-second bound: the
    // deadline timer #openConnection sets for PING fires on the next tick instead
    // of after CONNECT_TIMEOUT_MS. clearTimeout is untouched, so the normal
    // (PING-answers-in-time) path this stub does not exercise still cancels its
    // deadline exactly as it does outside tests.
    const failure = await withProperties(
      globalThis,
      { setTimeout: nextTickTimeout },
      () => assertRejects(() => store.get("k"), RedisKvStoreConnectionError),
    )
    assertEquals((failure.cause as DOMException).name, "TimeoutError")

    // The next call makes its own fresh attempt rather than reusing the timed-out
    // connection.
    const secondReplacement = createFakeConn()
    secondReplacement.reply("+PONG")
    secondReplacement.reply("$-1") // GET "k" -> null
    Deno.connect = (() => Promise.resolve(secondReplacement.conn)) as unknown as typeof Deno.connect
    assertEquals(await store.get("k"), null)

    store.close()
  })
})

describe("RedisKvStore resending a command once after reconnecting", () => {
  it("returns the value on a fresh connection when the first send hit a dead connection", async () => {
    const { store, conns } = await connectFake()
    const replacement = createFakeConn()
    replacement.reply("+PONG")
    replacement.reply("$5\r\nhello") // GET "k", resent -> "hello"
    const calls = stubReplacement(replacement)

    // Redis went away before this call; nothing noticed until the GET's read failed.
    conns[0].breakConnection()
    assertEquals(await store.get("k"), "hello")

    // One reconnect, and the GET went out once on each connection.
    assertEquals(calls.calls, 1)
    assertEquals(conns[0].writes.filter((write) => write.includes("GET")).length, 1)
    assertEquals(replacement.writes.filter((write) => write.includes("GET")).length, 1)

    store.close()
  })

  it("does not resend a command Redis refused with an error reply", async () => {
    const { store, conns, calls } = await connectFake()
    conns[0].reply("-WRONGTYPE Operation against a key holding the wrong kind of value")

    const failure = await assertRejects(() => store.get("list"))
    assertInstanceOf(failure, RedisError)
    assertEquals(calls.calls, 1)
    assertEquals(conns[0].writes.filter((write) => write.includes("GET")).length, 1)

    store.close()
  })

  it("fails after one reconnect attempt while Redis stays down, with no loop", async () => {
    const { store, conns } = await connectFake()
    conns[0].breakConnection()
    let connectCalls = 0
    Deno.connect = (() => {
      connectCalls++
      return Promise.reject(new Error("ECONNREFUSED (fake)"))
    }) as unknown as typeof Deno.connect

    const first = await assertRejects(() => store.get("k"), RedisKvStoreConnectionError)
    assertEquals((first.cause as Error).message, "ECONNREFUSED (fake)")
    assertEquals(connectCalls, 1)

    // The next call makes exactly one attempt of its own as well.
    await assertRejects(() => store.get("k"), RedisKvStoreConnectionError)
    assertEquals(connectCalls, 2)

    store.close()
  })

  it("does not resend when the call already reconnected before its first send", async () => {
    const { store, conns } = await connectFake()
    conns[0].breakConnection()
    Deno.connect =
      (() => Promise.reject(new Error("ECONNREFUSED (fake)"))) as unknown as typeof Deno.connect
    await assertRejects(() => store.get("k"), RedisKvStoreConnectionError)

    // The fresh connection answers PING, then dies before the GET's reply arrives.
    const replacement = createFakeConn()
    replacement.reply("+PONG")
    let connectCalls = 0
    Deno.connect = (() => {
      connectCalls++
      return Promise.resolve(replacement.conn)
    }) as unknown as typeof Deno.connect
    const pending = store.get("k")
    const settled = assertRejects(() => pending, RedisKvStoreConnectionError)
    await waitFor(() => replacement.writes.some((write) => write.includes("GET")))
    replacement.breakConnection()
    await settled
    assertEquals(connectCalls, 1)

    store.close()
  })
})

describe("RedisKvStore bounding a command on an open connection", () => {
  it("rejects a GET that never gets a reply after the bound, and the next call reconnects", async () => {
    const { store, conns, calls } = await connectFake()

    // The fake never answers the GET. The command deadline fires on the next tick
    // instead of after the real bound, and the delay it asked for is recorded.
    const delays: number[] = []
    const setTimeout = ((callback: () => void, ms?: number) => {
      delays.push(ms ?? 0)
      return originalSetTimeout(callback, 0)
    }) as typeof globalThis.setTimeout

    const failure = await withProperties(
      globalThis,
      { setTimeout },
      () => assertRejects(() => store.get("k"), RedisKvStoreConnectionError),
    )
    assertEquals((failure.cause as DOMException).name, "TimeoutError")
    assertEquals(delays, [5000])
    // The frozen connection is closed, and the timed-out GET was not resent.
    assertEquals(conns[0].closed, true)
    assertEquals(calls.calls, 1)

    const replacement = createFakeConn()
    replacement.reply("+PONG")
    replacement.reply("$5\r\nhello") // GET "k" -> "hello"
    const reconnects = stubReplacement(replacement)
    assertEquals(await store.get("k"), "hello")
    assertEquals(reconnects.calls, 1)

    store.close()
  })
})

describe("RedisKvStore bounding commands, continued", () => {
  it("clears a command's timer once the reply arrives", async () => {
    const { store, conns } = await connectFake()
    const set: number[] = []
    const cleared: number[] = []
    const fakes = {
      setTimeout: ((callback: () => void, ms?: number) => {
        const id = originalSetTimeout(callback, ms)
        set.push(id)
        return id
      }) as typeof setTimeout,
      clearTimeout: ((id?: number) => {
        if (id !== undefined) cleared.push(id)
        originalClearTimeout(id)
      }) as typeof clearTimeout,
    }

    conns[0].reply("$5\r\nhello")
    assertEquals(await withProperties(globalThis, fakes, () => store.get("k")), "hello")

    // The one timer the GET set is cleared, so it can never fire later and close a
    // connection that answered in time.
    assertEquals(set.length, 1)
    assertEquals(cleared, set)
    assertEquals(conns[0].closed, false)

    store.close()
  })

  it("does not resend a command queued behind one that timed out", async () => {
    const { store, conns, calls } = await connectFake()
    // Neither GET is ever answered; the first deadline fires on the next tick.
    const results = await withProperties(
      globalThis,
      { setTimeout: nextTickTimeout },
      () => Promise.allSettled([store.get("a"), store.get("b")]),
    )

    for (const result of results) {
      assertEquals(result.status, "rejected")
      assertInstanceOf((result as PromiseRejectedResult).reason, RedisKvStoreConnectionError)
    }
    // The first call's cause is its timeout; the queued one failed on its own read.
    const [first, second] = results as PromiseRejectedResult[]
    assertEquals((first.reason.cause as DOMException).name, "TimeoutError")
    assertEquals(second.reason.cause instanceof DOMException, false)
    // Neither call opened a new connection: the queued one was not resent.
    assertEquals(calls.calls, 1)
    assertEquals(conns[0].closed, true)
  })

  it("does not resend a command whose store was closed mid-send", async () => {
    const { store, calls } = await connectFake()

    const pending = store.get("k")
    const settled = assertRejects(() => pending, RedisKvStoreConnectionError)
    store.close()
    await settled

    assertEquals(calls.calls, 1)
  })
})

describe("RedisKvStore.take", () => {
  it("sends GETDEL for the prefixed key and returns its value", async () => {
    const { store, conns } = await connectFake()
    conns[0].reply("$4\r\nflow")

    assertEquals(await store.take("state"), "flow")
    assertEquals(conns[0].writes.at(-1)?.includes("GETDEL"), true)
    assertEquals(conns[0].writes.at(-1)?.includes("unit_kv:state"), true)

    store.close()
  })
})

describe("RedisKvStore.setIfAbsent", () => {
  it("sends SET with EX and NX for the prefixed key and returns true on OK", async () => {
    const { store, conns } = await connectFake()
    conns[0].reply("+OK")

    assertEquals(await store.setIfAbsent("k", "v", 60), true)
    const parts = (conns[0].writes.at(-1) as string).split("\r\n").filter((_, i) =>
      i > 0 && i % 2 === 0
    )
    assertEquals(parts, ["SET", "unit_kv:k", "v", "EX", "60", "NX"])

    store.close()
  })

  it("returns false when Redis replies with null because the key already exists", async () => {
    const { store, conns } = await connectFake()
    conns[0].reply("$-1")

    assertEquals(await store.setIfAbsent("k", "v", 60), false)

    store.close()
  })

  it("rejects non-positive and non-integer ttlSec with RangeError without sending", async () => {
    const { store, conns } = await connectFake()
    const writesBefore = conns[0].writes.length

    for (const ttlSec of [0, -1, 1.5, NaN, Infinity, -Infinity]) {
      await assertRejects(
        () => store.setIfAbsent("k", "v", ttlSec),
        RangeError,
        `ttlSec must be a positive integer, got ${ttlSec}`,
      )
    }
    assertEquals(conns[0].writes.length, writesBefore)

    store.close()
  })

  it("throws RedisKvStoreClosedError on a closed store", async () => {
    const { store } = await connectFake()
    store.close()

    await assertRejects(() => store.setIfAbsent("k", "v", 60), RedisKvStoreClosedError)
  })

  it("claims a webhook update id mapping with a UUID v7 value and 24-hour TTL", async () => {
    const { store, conns } = await connectFake()
    const entryId = "01950f1a-8c2d-7b3e-9a4f-123456789abc"
    conns[0].reply("+OK")
    conns[0].reply("$-1")

    assertEquals(await store.setIfAbsent("telegram:update:123456", entryId, 86400), true)
    const parts = (conns[0].writes.at(-1) as string).split("\r\n").filter((_, i) =>
      i > 0 && i % 2 === 0
    )
    assertEquals(parts, ["SET", "unit_kv:telegram:update:123456", entryId, "EX", "86400", "NX"])

    assertEquals(await store.setIfAbsent("telegram:update:123456", entryId, 86400), false)

    store.close()
  })
})

describe("RedisKvStore.eval", () => {
  it("sends EVAL with the key count, prefixed keys and then the arguments", async () => {
    const { store, conns } = await connectFake()
    conns[0].reply(":1")

    assertEquals(await store.eval("return 1", ["a", "b"], ["x", 7]), 1)
    // RESP: `*<count>`, then a `$<length>` line and the value for each argument.
    const parts = (conns[0].writes.at(-1) as string).split("\r\n").filter((_, i) =>
      i > 0 && i % 2 === 0
    )
    assertEquals(parts, ["EVAL", "return 1", "2", "unit_kv:a", "unit_kv:b", "x", "7"])

    store.close()
  })

  it("throws RedisKvStoreClosedError on a closed store", async () => {
    const { store } = await connectFake()
    store.close()
    await assertRejects(() => store.eval("return 1", ["a"]), RedisKvStoreClosedError)
  })
})
