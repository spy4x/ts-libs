import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import type { Command } from "@spy4x/platform/cqrs"
import { MemoryIdempotencyStore } from "./memory.ts"
import {
  type BeginOutcome,
  createIdempotencyMiddleware,
  fingerprint,
  type IdempotencyClaim,
  IdempotencyError,
  isIdempotencyKey,
} from "./idempotency.ts"

interface RenamePayload {
  actor: { userId: number | string }
  name: string
  requestId?: string
  idempotencyKey?: string
}

class RenameCommand implements Command<RenamePayload, { name: string; at: Date }> {
  constructor(public data: RenamePayload) {}
}

interface SupportPayload {
  actor: { userId: number }
  idempotencyKey: string
  /** Either the command's own input or, when shaped like one, the transport's `RequestInfo`. */
  request: string | { requestId?: string; ip?: string; userAgent?: string }
}

class SupportCommand implements Command<SupportPayload, unknown> {
  constructor(public data: SupportPayload) {}
}

/** A memory store that records the calls the middleware makes, so a test can see them. */
class SpyStore extends MemoryIdempotencyStore {
  begun: string[] = []
  released: string[] = []

  override begin(claim: IdempotencyClaim): Promise<BeginOutcome> {
    this.begun.push(`${claim.userId}:${claim.key}`)
    return super.begin(claim)
  }

  override release(userId: number, key: string, token: string): Promise<void> {
    this.released.push(`${userId}:${key}`)
    return super.release(userId, key, token)
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

/**
 * A command whose `next` signals `started` when it runs, which is when the middleware holds the
 * claim. Awaiting `started` orders a later send after the claim without a timer: each send hashes
 * its input on a worker thread, so under load a send started later can reach the store first.
 */
function slowCommand<T>(result: Promise<T>) {
  const started = deferred<void>()
  return {
    started: started.promise,
    next: () => {
      started.resolve()
      return result
    },
  }
}

/**
 * A store whose clock never moves, so the first run's claim never runs out of lease. With the real
 * clock, a test stalled past the 30-second lease by a loaded machine would let the repeat take the
 * claim over and run the command.
 */
function frozenClockStore(): SpyStore {
  return new SpyStore({ now: () => 0 })
}

/** The error a call is refused with; fails the test when the call succeeds. */
async function refusal(call: Promise<unknown>): Promise<IdempotencyError> {
  try {
    await call
  } catch (error) {
    if (error instanceof IdempotencyError) return error
    throw error
  }
  throw new Error("the call was expected to be refused")
}

function command(overrides: Partial<RenamePayload> = {}): RenameCommand {
  return new RenameCommand({
    actor: { userId: 7 },
    name: "Team",
    idempotencyKey: "k1",
    ...overrides,
  })
}

describe("idempotency middleware", () => {
  it("runs a command once per key and returns the first result on a repeat", async () => {
    const store = new SpyStore()
    const run = createIdempotencyMiddleware({ store })
    let runs = 0
    const next = () =>
      Promise.resolve({ name: "Team", at: new Date(`2026-10-0${++runs}T00:00:00Z`) })

    const first = await run(command(), next)
    const second = await run(command({ requestId: "another-request" }), next)

    expect(runs).toBe(1)
    expect(second).toEqual(JSON.parse(JSON.stringify(first)))
  })

  it("passes a command without a key straight through", async () => {
    const store = new SpyStore()
    const run = createIdempotencyMiddleware({ store })
    let runs = 0
    const next = () => Promise.resolve(++runs)

    await run(command({ idempotencyKey: undefined }), next)
    await run(command({ idempotencyKey: undefined }), next)

    expect(runs).toBe(2)
    expect(store.begun.length).toBe(0)
  })

  it("keeps two users' identical keys apart", async () => {
    const run = createIdempotencyMiddleware({ store: new SpyStore() })
    let runs = 0
    const next = () => Promise.resolve(++runs)

    await run(command({ actor: { userId: 1 } }), next)
    await run(command({ actor: { userId: 2 } }), next)

    expect(runs).toBe(2)
  })

  it("runs a command once per key for a user whose id is a UUID", async () => {
    const store = new SpyStore()
    const run = createIdempotencyMiddleware({ store })
    let runs = 0
    const next = () => Promise.resolve(++runs)
    const actor = { userId: "01929b2c-6f00-7000-8000-000000000001" }

    await run(command({ actor }), next)
    await run(command({ actor }), next)
    await run(command({ actor: { userId: "01929b2c-6f00-7000-8000-000000000002" } }), next)

    expect(runs).toBe(2)
    expect(store.begun[0]).toBe(`${actor.userId}:k1`)
  })

  it("refuses a key reused for different input", async () => {
    const run = createIdempotencyMiddleware({ store: new SpyStore() })
    await run(command(), () => Promise.resolve("first"))

    const error = await refusal(run(command({ name: "Other" }), () => Promise.resolve("second")))

    expect(error).toBeInstanceOf(IdempotencyError)
    expect(error.code).toBe("KEY_REUSED")
  })

  it("refuses a key reused for a command whose own input differs only in a field named request", async () => {
    const run = createIdempotencyMiddleware({ store: new SpyStore() })
    const send = (request: string) =>
      new SupportCommand({ actor: { userId: 7 }, idempotencyKey: "k1", request })
    await run(send("refund order 1"), () => Promise.resolve("refunded"))

    const error = await refusal(run(send("delete my account"), () => Promise.resolve("deleted")))

    expect(error.code).toBe("KEY_REUSED")
  })

  it("replays a retry whose request info differs from the first send's", async () => {
    const run = createIdempotencyMiddleware({ store: new SpyStore() })
    const send = (requestId: string, ip: string) =>
      new SupportCommand({
        actor: { userId: 7 },
        idempotencyKey: "k1",
        request: { requestId, ip, userAgent: "app" },
      })
    let runs = 0
    const next = () => Promise.resolve(++runs)

    await run(send("first", "192.0.2.1"), next)
    expect(await run(send("retry", "192.0.2.2"), next)).toBe(1)

    expect(runs).toBe(1)
  })

  it("makes a repeat that arrives mid-run wait for the first result instead of running twice", async () => {
    const store = frozenClockStore()
    const finishFirst = deferred<string>()
    let polls = 0
    const run = createIdempotencyMiddleware({
      store,
      sleep: () => {
        polls++
        if (polls === 2) finishFirst.resolve("first result")
        return Promise.resolve()
      },
    })
    let runs = 0
    const slow = slowCommand(finishFirst.promise)

    const first = run(command(), () => {
      runs++
      return slow.next()
    })
    await slow.started
    const repeat = run(command(), () => {
      runs++
      return Promise.resolve("second result")
    })

    expect(await repeat).toBe("first result")
    expect(await first).toBe("first result")
    expect(runs).toBe(1)
  })

  it("fails a repeat with IN_PROGRESS when the first run outlives the wait", async () => {
    const store = frozenClockStore()
    const never = deferred<string>()
    const slept: number[] = []
    const run = createIdempotencyMiddleware({
      store,
      waitMs: 300,
      pollMs: 100,
      sleep: (ms) => {
        slept.push(ms)
        return Promise.resolve()
      },
    })
    const slow = slowCommand(never.promise)
    const first = run(command(), slow.next)
    await slow.started

    const error = await refusal(run(command(), () => Promise.resolve("second")))

    expect(error).toBeInstanceOf(IdempotencyError)
    expect(error.code).toBe("IN_PROGRESS")
    expect(slept).toEqual([100, 100, 100])
    never.resolve("done")
    await first
  })

  it("releases the key when the command throws so a retry runs it again", async () => {
    const store = new SpyStore()
    const run = createIdempotencyMiddleware({ store })

    await expect(run(command(), () => Promise.reject(new Error("db down")))).rejects.toThrow(
      "db down",
    )
    const retried = await run(command(), () => Promise.resolve("recovered"))

    expect(retried).toBe("recovered")
    expect(store.released).toEqual(["7:k1"])
  })

  it("refuses a malformed key before it reaches the store", async () => {
    const store = new SpyStore()
    const run = createIdempotencyMiddleware({ store })

    const error = await refusal(
      run(command({ idempotencyKey: "has space" }), () => Promise.resolve(1)),
    )

    expect(error).toBeInstanceOf(IdempotencyError)
    expect(error.code).toBe("INVALID_KEY")
    expect(store.begun.length).toBe(0)
  })

  it("returns the result and reports the failure when storing the result fails", async () => {
    const store = new SpyStore()
    store.complete = () => Promise.reject(new Error("store down"))
    const reported: unknown[] = []
    const run = createIdempotencyMiddleware({ store, onStoreFailure: (e) => reported.push(e) })

    const result = await run(command(), () => Promise.resolve("done"))

    expect(result).toBe("done")
    expect((reported[0] as Error).message).toBe("store down")
  })

  it("returns the result and reports the failure when the result cannot be copied", async () => {
    const reported: unknown[] = []
    const run = createIdempotencyMiddleware({
      store: new SpyStore(),
      onStoreFailure: (e) => reported.push(e),
    })

    const result = await run(command(), () => Promise.resolve(10n))

    expect(result).toBe(10n)
    expect(reported.length).toBe(1)
  })

  it("lets the command's own error through when releasing the claim fails", async () => {
    const store = new SpyStore()
    store.release = () => Promise.reject(new Error("release failed"))
    const run = createIdempotencyMiddleware({ store })

    await expect(run(command(), () => Promise.reject(new Error("real cause")))).rejects.toThrow(
      "real cause",
    )
  })

  it("lets a run that lost its claim neither free it nor store over the new owner", async () => {
    let now = 0
    const store = new MemoryIdempotencyStore({ leaseSeconds: 30, now: () => now })
    const run = createIdempotencyMiddleware({ store, waitMs: 0 })
    const firstResult = deferred<string>()
    const secondResult = deferred<string>()
    const slow = slowCommand(firstResult.promise)
    const second = slowCommand(secondResult.promise)
    let runs = 0

    const first = run(command(), () => {
      runs++
      return slow.next()
    })
    await slow.started
    now = 31_000
    const taken = run(command(), () => {
      runs++
      return second.next()
    })
    await second.started
    firstResult.reject(new Error("first run failed"))
    await expect(first).rejects.toThrow("first run failed")

    const third = await refusal(run(command(), () => Promise.resolve("third")))
    secondResult.resolve("second result")
    await taken

    expect(third.code).toBe("IN_PROGRESS")
    expect(runs).toBe(2)
    expect(await run(command(), () => Promise.resolve("never"))).toBe("second result")
  })

  it("refuses a command whose name does not fit the store", async () => {
    const run = createIdempotencyMiddleware({ store: new SpyStore() })
    const Long = {
      [`C${"x".repeat(100)}`]: class {
        constructor(public data: unknown) {}
      },
    }
    const message = new (Object.values(Long)[0])(command().data) as Command<unknown, unknown>

    const error = await refusal(run(message, () => Promise.resolve(1)))

    expect(error.code).toBe("INVALID_COMMAND")
  })

  it("refuses a key from a caller who is not signed in", async () => {
    const store = new SpyStore()
    const run = createIdempotencyMiddleware({ store })
    const anonymous = new RenameCommand({ name: "Team", idempotencyKey: "k1" } as RenamePayload)

    const error = await refusal(run(anonymous, () => Promise.resolve(1)))

    expect(error.code).toBe("INVALID_KEY")
    expect(store.begun.length).toBe(0)
  })

  it("refuses a key from an actor whose user id is an empty string", async () => {
    const store = new SpyStore()
    const run = createIdempotencyMiddleware({ store })

    const error = await refusal(run(command({ actor: { userId: "" } }), () => Promise.resolve(1)))

    expect(error.code).toBe("INVALID_KEY")
    expect(store.begun.length).toBe(0)
  })
})

describe("fingerprint", () => {
  it("ignores who asked and how, and the order of the input's keys", async () => {
    const one = await fingerprint("RenameCommand", {
      actor: { userId: 1 },
      requestId: "a",
      idempotencyKey: "k",
      name: "Team",
      tags: { b: 1, a: 2 },
    })
    const two = await fingerprint("RenameCommand", {
      tags: { a: 2, b: 1 },
      name: "Team",
      requestId: "b",
      idempotencyKey: "other",
      actor: { userId: 2 },
    })
    expect(one).toBe(two)
  })

  it("ignores a request shaped like RequestInfo and a null requestId but counts a request or requestId of any other shape", async () => {
    const info = await fingerprint("C", { request: { requestId: "a", ip: "192.0.2.1" } })
    expect(await fingerprint("C", { request: { requestId: "b", userAgent: "x" } })).toBe(info)
    expect(await fingerprint("C", {})).toBe(info)
    expect(await fingerprint("C", { requestId: null })).toBe(info)

    expect(await fingerprint("C", { request: "refund" })).not.toBe(info)
    expect(await fingerprint("C", { request: { requestId: "a", note: "refund" } })).not.toBe(info)
    expect(await fingerprint("C", { request: { requestId: 5 } })).not.toBe(info)
    expect(await fingerprint("C", { requestId: 41 })).not.toBe(
      await fingerprint("C", { requestId: 42 }),
    )
  })

  it("counts a value with toJSON as what it returns", async () => {
    const date = await fingerprint("C", { at: new Date(0) })
    expect(await fingerprint("C", { at: `1970-01-01T00:00:00.000Z` })).toBe(date)
    expect(await fingerprint("C", { at: new Date(1) })).not.toBe(date)
  })

  it("refuses to fingerprint a Map or a Set, which would hash as {}", async () => {
    await expect(fingerprint("C", { tags: new Map([["a", 1]]) })).rejects.toThrow(TypeError)
    await expect(fingerprint("C", { tags: new Set([1]) })).rejects.toThrow(TypeError)
    // Even under a name the fingerprint may leave out: a Map has no fields, so it is no RequestInfo.
    await expect(fingerprint("C", { request: new Map() })).rejects.toThrow(TypeError)
  })

  it("treats a property that is undefined like a missing one", async () => {
    expect(await fingerprint("C", { a: 1, b: undefined })).toBe(await fingerprint("C", { a: 1 }))
  })

  it("differs when the input or the command differs", async () => {
    const base = await fingerprint("RenameCommand", { name: "Team" })
    expect(await fingerprint("RenameCommand", { name: "Other" })).not.toBe(base)
    expect(await fingerprint("DeleteCommand", { name: "Team" })).not.toBe(base)
  })
})

describe("isIdempotencyKey", () => {
  it("accepts 1 to 128 printable characters and nothing else", () => {
    expect(isIdempotencyKey("a".repeat(128))).toBe(true)
    expect(isIdempotencyKey("a".repeat(129))).toBe(false)
    expect(isIdempotencyKey("")).toBe(false)
    expect(isIdempotencyKey("a b")).toBe(false)
    expect(isIdempotencyKey(42)).toBe(false)
  })
})
