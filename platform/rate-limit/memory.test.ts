import { assertEquals } from "@std/assert"
import { describe, it } from "@std/testing/bdd"

import {
  createMemoryRateLimiter,
  createStoreLimiter,
  failOpenLimiter,
  MemoryRateLimiter,
  rateLimitKey,
  RateLimitKind,
  type RateLimitStore,
} from "./memory.ts"

/** Fixed start instant. Every test advances this manually; none reads `Date.now()`. */
const T0 = 1_700_000_000_000

/** Manual clock: the limiter under test must never wait for real time to pass. */
function fakeClock(start = T0): { clock: () => number; advance: (ms: number) => void } {
  let now = start
  return {
    clock: () => now,
    advance: (ms: number) => {
      now += ms
    },
  }
}

/** In-memory store, so the store-backed limiter is covered without a backend. */
function fakeStore(): RateLimitStore & { entries: Map<string, number[]>; writes: number } {
  const entries = new Map<string, number[]>()
  const store = {
    entries,
    writes: 0,
    read: (key: string) => Promise.resolve(entries.get(key)),
    write: (key: string, events: number[]) => {
      store.writes += 1
      entries.set(key, [...events])
      return Promise.resolve()
    },
    delete: (key: string) => {
      entries.delete(key)
      return Promise.resolve()
    },
  }
  return store
}

describe("MemoryRateLimiter", () => {
  it("rejects the 4th request in a 3-per-window limit", () => {
    const limiter = new MemoryRateLimiter({ windowMs: 1000, limit: 3, clock: () => T0 })

    assertEquals(limiter.check("a").allowed, true)
    assertEquals(limiter.check("a").allowed, true)
    assertEquals(limiter.check("a").allowed, true)

    const denied = limiter.check("a")
    assertEquals(denied.allowed, false)
    assertEquals(denied.remaining, 0)
    assertEquals(denied.retryAfterMs, 1000)
  })

  it("counts each key separately", () => {
    const limiter = new MemoryRateLimiter({ windowMs: 1000, limit: 1, clock: () => T0 })

    assertEquals(limiter.check("a").allowed, true)
    assertEquals(limiter.check("a").allowed, false)
    assertEquals(limiter.check("b").allowed, true)
    assertEquals(limiter.check("b").allowed, false)
  })

  it("reports the decreasing remaining count and the configured limit", () => {
    const limiter = new MemoryRateLimiter({ windowMs: 1000, limit: 3, clock: () => T0 })

    assertEquals(limiter.check("a").remaining, 2)
    assertEquals(limiter.check("a").remaining, 1)
    assertEquals(limiter.check("a").remaining, 0)
    assertEquals(limiter.check("a").limit, 3)
  })

  it("allows at exactly the window edge when the oldest event expires", () => {
    const { clock, advance } = fakeClock()
    const limiter = new MemoryRateLimiter({ windowMs: 1000, limit: 1, clock })

    assertEquals(limiter.check("a").allowed, true)
    advance(1000)
    assertEquals(limiter.check("a").allowed, true)
  })

  it("denies one millisecond before the window edge", () => {
    const { clock, advance } = fakeClock()
    const limiter = new MemoryRateLimiter({ windowMs: 1000, limit: 1, clock })

    limiter.check("a")
    advance(999)
    const denied = limiter.check("a")
    assertEquals(denied.allowed, false)
    assertEquals(denied.retryAfterMs, 1)
  })

  it("allows one millisecond after the window edge", () => {
    const { clock, advance } = fakeClock()
    const limiter = new MemoryRateLimiter({ windowMs: 1000, limit: 1, clock })

    limiter.check("a")
    advance(1001)
    assertEquals(limiter.check("a").allowed, true)
  })

  it("slides: a burst at second 0 does not regain room 1 ms into a 10 s window", () => {
    const { clock, advance } = fakeClock()
    const limiter = new MemoryRateLimiter({ windowMs: 10_000, limit: 2, clock })

    limiter.check("a")
    limiter.check("a")
    advance(1)
    assertEquals(limiter.check("a").allowed, false)
    // A fixed window that started at second 0 would have handed out a third request here.
    advance(9_998)
    assertEquals(limiter.check("a").allowed, false)
    advance(1)
    assertEquals(limiter.check("a").allowed, true)
  })

  it("frees a slot one window after the first event, not one window after the last", () => {
    const { clock, advance } = fakeClock()
    const limiter = new MemoryRateLimiter({ windowMs: 1000, limit: 2, clock })

    limiter.check("a")
    advance(400)
    const second = limiter.check("a")
    assertEquals(second.resetAfterMs, 600)

    // At the first event's edge it expires, so a third request is allowed even though the second
    // event is only 600 ms old — a fixed window anchored on the last request would deny here.
    advance(600)
    const third = limiter.check("a")
    assertEquals(third.allowed, true)
    assertEquals(third.resetAfterMs, 400)
  })

  it("does not add an event for a rejected request", () => {
    const { clock, advance } = fakeClock()
    const limiter = new MemoryRateLimiter({ windowMs: 1000, limit: 1, clock })

    limiter.check("a")
    advance(500)
    for (let i = 0; i < 50; i++) assertEquals(limiter.check("a").allowed, false)
    // A rejected request that stored its timestamp would extend the window on every attempt.
    advance(500)
    assertEquals(limiter.check("a").allowed, true)
  })

  it("keeps the map bounded when keys rotate and time advances", () => {
    const { clock, advance } = fakeClock()
    const limiter = new MemoryRateLimiter({ windowMs: 1000, limit: 1, idleMs: 1000, clock })

    for (let i = 0; i < 500; i++) {
      limiter.check(`key-${i}`)
      // No sweep is due yet, so every distinct key is a new bucket: the map grows by exactly one
      // per key and cannot lag behind.
      assertEquals(limiter.size, i + 1)
    }
    assertEquals(limiter.size, 500)

    // Nothing from this batch is inside its window any more, so a sweep must drop all of it.
    advance(10_000)
    limiter.check("fresh")
    assertEquals(limiter.size, 1)
  })

  it("never lets a new key evict a bucket that is still counting", () => {
    const { clock, advance } = fakeClock()
    const limiter = new MemoryRateLimiter({ windowMs: 1000, limit: 1, idleMs: 1000, clock })

    limiter.check("attacker")
    assertEquals(limiter.check("attacker").allowed, false)

    // 500 brand-new keys arriving while the attacker's bucket is active: insertion must not be
    // able to free a slot, or key rotation becomes a way to reset your own counter.
    for (let i = 0; i < 500; i++) limiter.check(`rotated-${i}`)
    assertEquals(limiter.size, 501)
    assertEquals(limiter.check("attacker").allowed, false)

    advance(1)
    assertEquals(limiter.check("attacker").allowed, false)
  })

  it("keeps blocking a rejected key across the idle grace, inside its window", () => {
    const { clock, advance } = fakeClock()
    // `idleMs` is deliberately shorter than `windowMs` so the idle grace comes due while the
    // bucket's event is still inside its window. A grace longer than the window cannot show the
    // bug, because the window expires first.
    const limiter = new MemoryRateLimiter({ windowMs: 1000, limit: 1, idleMs: 100, clock })

    assertEquals(limiter.check("attacker").allowed, true)
    assertEquals(limiter.check("attacker").allowed, false)

    // Past the idle grace, still inside the window, last check was a rejection. An `seenAt`-only
    // sweep would delete the bucket here and hand the attacker a fresh window.
    advance(700)
    assertEquals(limiter.sweep(), 0)
    assertEquals(limiter.check("attacker").allowed, false)

    advance(1000)
    assertEquals(limiter.check("attacker").allowed, true)
  })

  it("drops only idle buckets and never a bucket inside its window", () => {
    const { clock, advance } = fakeClock()
    const limiter = new MemoryRateLimiter({ windowMs: 1000, limit: 5, idleMs: 500, clock })

    limiter.check("old")
    advance(2000)
    limiter.check("live")

    // "old" has been idle for longer than `idleMs` and holds nothing inside a window; "live" was
    // just used, so the sweep must leave it alone even though it is the older of the two keys.
    // The sweep that ran on the "live" check already dropped "old", so this explicit one finds
    // nothing — what matters is that "live" survived it.
    assertEquals(limiter.sweep(), 0)
    assertEquals(limiter.size, 1)
    assertEquals(limiter.check("live").allowed, true)

    // Once "live" itself falls outside its window, the next sweep takes it.
    advance(2000)
    limiter.check("fresh")
    assertEquals(limiter.size, 1)
  })

  it("holds a bucket with a live event for a full window plus the idle grace", () => {
    // Pins the sweep's own return value and the exact retention: a no-op `sweep()` (an early
    // `return 0`, for instance) would never reach the second assertion. Advances stay below
    // `windowMs` so no automatic sweep can fire first and make the return value unobservable.
    const { clock, advance } = fakeClock()
    const limiter = new MemoryRateLimiter({ windowMs: 10_000, limit: 1, idleMs: 500, clock })

    limiter.check("a")
    advance(200)
    assertEquals(limiter.sweep(), 0)
    assertEquals(limiter.size, 1)

    // Past `idleMs` on the last check, but the recorded event is not yet `windowMs + idleMs` old.
    assertEquals(limiter.sweep(), 0)
    assertEquals(limiter.size, 1)

    advance(10_500 - 200)
    assertEquals(limiter.sweep(), 1)
    assertEquals(limiter.size, 0)
  })

  it("sweeps on its own once the window has elapsed", () => {
    const { clock, advance } = fakeClock()
    let removed = -1
    const limiter = new MemoryRateLimiter({
      windowMs: 1000,
      limit: 1,
      idleMs: 0,
      clock,
      onSweep: (count) => {
        removed = count
      },
    })

    limiter.check("old")
    advance(2000)
    limiter.check("new")
    assertEquals(removed, 1)
  })

  it("schedules its automatic sweep from the injected clock, never the wall clock", () => {
    // Guards the `mig:28` bug this port fixes. `lastSweepAt` is seeded in the constructor: if that
    // seed were `Date.now()` instead of `clock()`, the limiter would run on two clocks at once and
    // `now - lastSweepAt` could go negative, so no automatic sweep would ever fire.
    //
    // Fixture-dependent on purpose: the mechanism is the negative difference, so this only reddens
    // while the fixture clock sits *behind* the wall clock — it does, and it stays there because it
    // is a literal far in the past. A future fixture dated ahead of now would silently stop
    // detecting the mutation, so keep any replacement clock behind `Date.now()`.
    const { clock, advance } = fakeClock(1_000_000_000_000)
    const limiter = new MemoryRateLimiter({ windowMs: 1000, limit: 1, idleMs: 0, clock })

    limiter.check("a")
    assertEquals(limiter.size, 1)

    advance(1000)
    limiter.check("b") // window elapsed on the injected clock: the sweep must run first
    assertEquals(limiter.size, 1)
    assertEquals(limiter.check("a").allowed, true)
  })

  it("everts in one slice per prune instead of shifting events out one at a time", () => {
    // A regression tripwire, not a complexity bound. It exists because reverting the `mig:47-49`
    // fix to the `while (…) events.shift()` loop is behaviour-preserving and so invisible to every
    // other assertion. Counting array operations rather than timing them keeps it deterministic —
    // the measured gap is 7.58 us/check against 0.36 — but it does assert *implementation shape*:
    // an equivalent single-call `events.splice(0, live)` refactor (also O(n), same semantics) will
    // FAIL this test. If you are here because it went red after an optimization, check the
    // semantics before assuming a regression; a genuine improvement may need this test rewritten.
    const { clock, advance } = fakeClock()
    const limiter = new MemoryRateLimiter({ windowMs: 100, limit: 4, idleMs: 10_000, clock })
    for (let i = 0; i < 4; i++) {
      advance(10)
      limiter.check("a")
    }

    const originalShift = Array.prototype.shift
    const originalSlice = Array.prototype.slice
    let shifts = 0
    let slices = 0
    Array.prototype.shift = function (this: unknown[]) {
      shifts += 1
      return Reflect.apply(originalShift, this, [])
    }
    Array.prototype.slice = function (this: unknown[], start?: number, end?: number) {
      slices += 1
      return Reflect.apply(originalSlice, this, [start, end])
    }
    try {
      // Past the window, so the four recorded events are stale. The first check triggers the
      // automatic sweep and survives it (long idle grace); the second finds them still in the
      // bucket and prunes them, which is the code path under test.
      advance(80)
      limiter.check("a")
      limiter.check("a")
    } finally {
      Array.prototype.shift = originalShift
      Array.prototype.slice = originalSlice
    }

    assertEquals(slices >= 1, true)
    assertEquals(shifts, 0)
  })

  it("resets one key without touching another", () => {
    const limiter = new MemoryRateLimiter({ windowMs: 1000, limit: 1, clock: () => T0 })

    limiter.check("a")
    limiter.check("b")
    limiter.reset("a")
    assertEquals(limiter.check("a").allowed, true)
    assertEquals(limiter.check("b").allowed, false)
  })

  it("clears every bucket", () => {
    const limiter = new MemoryRateLimiter({ windowMs: 1000, limit: 1, clock: () => T0 })

    limiter.check("a")
    limiter.check("b")
    limiter.clear()
    assertEquals(limiter.size, 0)
    assertEquals(limiter.check("a").allowed, true)
  })

  it("never holds more buckets than maxBuckets, however many keys arrive", () => {
    const { clock, advance } = fakeClock()
    const limiter = new MemoryRateLimiter({ windowMs: 1000, limit: 5, maxBuckets: 100, clock })
    for (let i = 0; i < 5000; i++) {
      limiter.check(`ip:198.18.${i >> 8}.${i & 255}`)
      if (i % 10 === 0) advance(1)
      assertEquals(limiter.size <= 100, true, `size ${limiter.size} after key ${i}`)
    }
    assertEquals(limiter.size, 100)
  })

  it("makes room for a new key by dropping buckets with nothing inside the window", () => {
    const { clock, advance } = fakeClock()
    const limiter = new MemoryRateLimiter({ windowMs: 1000, limit: 1, maxBuckets: 2, clock })
    limiter.check("old")
    advance(500)
    limiter.check("recent")
    advance(500) // "old" is now exactly one window old: no longer inside it
    assertEquals(limiter.check("new").allowed, true)
    assertEquals(limiter.size, 2)
    // "recent" was kept: it is still limited.
    assertEquals(limiter.check("recent").allowed, false)
  })

  it("refuses a new key when every held bucket is active, until the first falls idle", () => {
    const { clock, advance } = fakeClock()
    const limiter = new MemoryRateLimiter({ windowMs: 1000, limit: 3, maxBuckets: 2, clock })
    limiter.check("a")
    advance(200)
    limiter.check("b")
    advance(100)

    const refused = limiter.check("c")
    assertEquals(refused, {
      allowed: false,
      remaining: 0,
      retryAfterMs: 700,
      resetAfterMs: 700,
      limit: 3,
    })
    assertEquals(limiter.size, 2)
    // A key already held is still served while the limiter is full.
    assertEquals(limiter.check("a").allowed, true)

    advance(699)
    assertEquals(limiter.check("c").allowed, false)
    // "a" was checked again at +300, so the first bucket to fall idle is "b", at +1200.
    advance(1)
    assertEquals(limiter.check("c").allowed, false)
    advance(200)
    assertEquals(limiter.check("c").allowed, true)
    assertEquals(limiter.size, 2)
  })

  it("never evicts a limited bucket to make room, so a flood of new keys cannot reset it", () => {
    const { clock, advance } = fakeClock()
    const limiter = new MemoryRateLimiter({ windowMs: 60_000, limit: 2, maxBuckets: 10, clock })
    limiter.check("user:alice")
    advance(30_000)
    limiter.check("user:alice")
    for (let i = 0; i < 1000; i++) {
      limiter.check(`user:flood-${i}`)
      advance(1)
    }
    // Still her own bucket: blocked until her first request, 60 s ago at T0, leaves the window.
    // Had the flood evicted her, she would be a refused new key waiting on the flood's buckets.
    assertEquals(limiter.check("user:alice"), {
      allowed: false,
      remaining: 0,
      retryAfterMs: 29_000,
      resetAfterMs: 29_000,
      limit: 2,
    })
  })

  it("admits a new key one window after the limiter was emptied and filled again", () => {
    const { clock, advance } = fakeClock()
    const limiter = new MemoryRateLimiter({ windowMs: 1000, limit: 5, maxBuckets: 2, clock })
    limiter.check("a")
    limiter.check("b")
    advance(2000)
    // Both buckets are idle: the first new key's pass empties the limiter, and it fills again.
    assertEquals(limiter.check("c").allowed, true)
    assertEquals(limiter.check("d").allowed, true)
    assertEquals(limiter.size, 2)
    advance(1000)
    assertEquals(limiter.check("e").allowed, true)
    // "c" and "d" were exactly one window old, so the pass dropped both.
    assertEquals(limiter.size, 1)
  })

  it("reports the full wait for a refused new key after clear()", () => {
    const { clock, advance } = fakeClock()
    const limiter = new MemoryRateLimiter({ windowMs: 1000, limit: 5, maxBuckets: 1, clock })
    limiter.check("a")
    advance(100)
    assertEquals(limiter.check("b").allowed, false)
    advance(100)
    limiter.clear()
    advance(300)
    assertEquals(limiter.check("c").allowed, true)
    advance(100)
    // "c" falls idle at 1500; a wait remembered from before clear() would say 400.
    assertEquals(limiter.check("d").retryAfterMs, 900)
  })

  it("reports the finite wait until a held bucket falls idle when it refuses after a refill", () => {
    const { clock, advance } = fakeClock()
    const limiter = new MemoryRateLimiter({ windowMs: 1000, limit: 5, maxBuckets: 2, clock })
    limiter.check("a")
    limiter.check("b")
    advance(2000)
    limiter.check("c")
    limiter.check("d")
    advance(300)
    assertEquals(limiter.check("e"), {
      allowed: false,
      remaining: 0,
      retryAfterMs: 700,
      resetAfterMs: 700,
      limit: 5,
    })
  })

  it("walks the buckets once per idle-time bound, not once per refused new key", () => {
    const { clock, advance } = fakeClock()
    const limiter = new MemoryRateLimiter({ windowMs: 60_000, limit: 5, maxBuckets: 10, clock })
    for (let i = 0; i < 10; i++) limiter.check(`held-${i}`)
    // Count every walk of the private bucket map: `for...of` calls its iterator.
    const buckets = (limiter as unknown as { buckets: Map<string, unknown> }).buckets
    let walks = 0
    const entries = buckets[Symbol.iterator].bind(buckets)
    buckets[Symbol.iterator] = () => {
      walks += 1
      return entries()
    }
    for (let i = 0; i < 100; i++) {
      assertEquals(limiter.check(`new-${i}`).allowed, false)
      advance(10)
    }
    assertEquals(walks, 1)
  })

  it("sweeps after SWEEP_EVERY_CHECKS checks while fewer buckets than that are held", () => {
    const { clock, advance } = fakeClock()
    let sweeps = 0
    const limiter = new MemoryRateLimiter({
      windowMs: 60_000,
      limit: 1,
      idleMs: 0,
      clock,
      onSweep: () => {
        sweeps += 1
      },
    })
    for (let i = 0; i < 10; i++) limiter.check(`key-${i}`)
    advance(100)
    for (let i = 0; i < 501; i++) limiter.check(`key-${i % 10}`)
    assertEquals(sweeps, 0)
    limiter.check("key-1")
    assertEquals(sweeps, 1)
  })

  it("keeps sweep entries per check constant past SWEEP_EVERY_CHECKS buckets", () => {
    const { clock, advance } = fakeClock()
    const keyCount = 4_000
    const checkCount = 4_000
    const limiter = new MemoryRateLimiter({ windowMs: 60_000, limit: 1, clock })
    for (let i = 0; i < keyCount; i++) limiter.check(`held-${i}`)
    // Reset the sweep counter so only the measurement loop's automatic sweeps are counted.
    limiter.sweep()
    const buckets = (limiter as unknown as { buckets: Map<string, unknown> }).buckets
    let visited = 0
    const entries = buckets[Symbol.iterator].bind(buckets)
    buckets[Symbol.iterator] = () => {
      const iter = entries()
      const next = iter.next.bind(iter)
      iter.next = () => {
        const result = next()
        if (!result.done) visited += 1
        return result
      }
      return iter
    }
    for (let i = 0; i < checkCount; i++) {
      limiter.check(`held-${i % keyCount}`)
      if (i % 100 === 0) advance(1)
    }
    const perCheck = visited / checkCount
    assertEquals(visited, keyCount)
    assertEquals(perCheck <= 2, true, `expected <= 2 entries/check, got ${perCheck}`)
  })

  it("refuses a maxBuckets that is not a whole number of at least one", () => {
    for (const maxBuckets of [0, -1, 1.5, Number.NaN, Number.NEGATIVE_INFINITY]) {
      let message = ""
      try {
        new MemoryRateLimiter({ windowMs: 1000, limit: 1, maxBuckets })
      } catch (error) {
        message = (error as Error).message
      }
      assertEquals(message, "maxBuckets must be an integer >= 1", `maxBuckets=${maxBuckets}`)
    }
  })

  it("refuses a window that would deny everything", () => {
    let message = ""
    try {
      new MemoryRateLimiter({ windowMs: 0, limit: 1 })
    } catch (error) {
      message = (error as Error).message
    }
    assertEquals(message, "windowMs must be > 0")
  })

  it("refuses an idle grace that would void the live-event guarantee", () => {
    // `idleMs` is the precondition of the sweep's guarantee: negative lets a bucket holding a live
    // event be dropped, and `NaN` makes every comparison false so the sweep never runs at all.
    for (const idleMs of [-1, -(Number.MAX_SAFE_INTEGER), Number.NaN, Number.POSITIVE_INFINITY]) {
      let message = ""
      try {
        new MemoryRateLimiter({ windowMs: 1000, limit: 1, idleMs })
      } catch (error) {
        message = (error as Error).message
      }
      assertEquals(message, "idleMs must be a finite number >= 0", `idleMs=${idleMs}`)
    }
  })

  it("accepts an idle grace of zero and a fractional one", () => {
    const { clock } = fakeClock()
    assertEquals(new MemoryRateLimiter({ windowMs: 1000, limit: 1, idleMs: 0, clock }).size, 0)
    assertEquals(new MemoryRateLimiter({ windowMs: 1000, limit: 1, idleMs: 0.5, clock }).size, 0)
  })

  it("refuses a limit that would allow everything", () => {
    let message = ""
    try {
      new MemoryRateLimiter({ windowMs: 1000, limit: 0 })
    } catch (error) {
      message = (error as Error).message
    }
    assertEquals(message, "limit must be >= 1")
  })
})

describe("a fractional limit", () => {
  it("MemoryRateLimiter rounds 2.9 down: allows 2 requests and reports limit 2", () => {
    const limiter = new MemoryRateLimiter({ windowMs: 1000, limit: 2.9, clock: () => T0 })
    const first = limiter.check("a")
    assertEquals(first.limit, 2)
    assertEquals(first.allowed, true)
    assertEquals(limiter.check("a").allowed, true)
    assertEquals(limiter.check("a").allowed, false)
  })

  it("MemoryRateLimiter rounds 1.5 down: allows 1 request", () => {
    const limiter = new MemoryRateLimiter({ windowMs: 1000, limit: 1.5, clock: () => T0 })
    assertEquals(limiter.check("a").allowed, true)
    assertEquals(limiter.check("a").allowed, false)
  })

  it("StoreRateLimiter rounds 2.9 down: allows 2 requests and reports limit 2", async () => {
    const limiter = createStoreLimiter(fakeStore(), { windowMs: 1000, limit: 2.9, clock: () => T0 })
    const first = await limiter.check("a")
    assertEquals(first.limit, 2)
    assertEquals(first.allowed, true)
    assertEquals((await limiter.check("a")).allowed, true)
    assertEquals((await limiter.check("a")).allowed, false)
  })

  it("StoreRateLimiter rounds 1.5 down: allows 1 request", async () => {
    const limiter = createStoreLimiter(fakeStore(), { windowMs: 1000, limit: 1.5, clock: () => T0 })
    assertEquals((await limiter.check("a")).allowed, true)
    assertEquals((await limiter.check("a")).allowed, false)
  })
})

describe("createMemoryRateLimiter", () => {
  it("builds a limiter that limits", () => {
    const limiter = createMemoryRateLimiter({ windowMs: 60_000, limit: 10, clock: () => T0 })

    for (let i = 0; i < 10; i++) assertEquals(limiter.check("ip:203.0.113.9").allowed, true)
    assertEquals(limiter.check("ip:203.0.113.9").allowed, false)
  })
})

describe("StoreRateLimiter", () => {
  it("rejects the 4th request through a store", async () => {
    const store = fakeStore()
    const limiter = createStoreLimiter(store, { windowMs: 1000, limit: 3, clock: () => T0 })

    assertEquals((await limiter.check("a")).allowed, true)
    assertEquals((await limiter.check("a")).allowed, true)
    assertEquals((await limiter.check("a")).allowed, true)
    const denied = await limiter.check("a")
    assertEquals(denied.allowed, false)
    assertEquals(denied.retryAfterMs, 1000)
    assertEquals(denied.remaining, 0)
    assertEquals(denied.limit, 3)
  })

  it("allows at exactly the window edge from recorded events", async () => {
    const store = fakeStore()
    const { clock, advance } = fakeClock()
    const limiter = createStoreLimiter(store, { windowMs: 1000, limit: 1, clock })

    await limiter.check("a")
    advance(999)
    assertEquals((await limiter.check("a")).allowed, false)
    advance(1)
    assertEquals((await limiter.check("a")).allowed, true)
  })

  it("keeps a rejected request out of the recorded window", async () => {
    const store = fakeStore()
    const limiter = createStoreLimiter(store, { windowMs: 1000, limit: 1, clock: () => T0 })

    await limiter.check("a")
    await limiter.check("a")
    await limiter.check("a")
    assertEquals(store.entries.get("a"), [T0])
  })

  it("resets one key", async () => {
    const store = fakeStore()
    const limiter = createStoreLimiter(store, { windowMs: 1000, limit: 1, clock: () => T0 })

    await limiter.check("a")
    await limiter.reset("a")
    assertEquals((await limiter.check("a")).allowed, true)
  })

  it("writes to the store only on an accepted request, never on a rejection", async () => {
    // Reproduces the audit's measurement: 100 requests at `limit: 2` counted 100 writes, one per
    // rejected request, because the reject branch re-wrote the same unchanged events. A rejected
    // request adds no event, so nothing about the stored entry needs to change.
    const store = fakeStore()
    const limiter = createStoreLimiter(store, { windowMs: 60_000, limit: 2, clock: () => T0 })

    for (let i = 0; i < 100; i++) await limiter.check("attacker")

    assertEquals(store.writes, 2)
  })
})

describe("StoreRateLimiter calls for one key in parallel", () => {
  it("allows exactly the limit out of a parallel burst", async () => {
    const limiter = createStoreLimiter(fakeStore(), { windowMs: 1000, limit: 3, clock: () => T0 })
    const decisions = await Promise.all(Array.from({ length: 20 }, () => limiter.check("a")))
    assertEquals(decisions.map((decision) => decision.allowed), [
      ...Array(3).fill(true),
      ...Array(17).fill(false),
    ])
  })

  it("lets a refund started with a burst give its slot to a later check", async () => {
    const store = fakeStore()
    const { clock, advance } = fakeClock()
    const limiter = createStoreLimiter(store, { windowMs: 1000, limit: 2, clock })
    const first = await limiter.check("a")
    advance(1)
    const [, refunded, third] = await Promise.all([
      limiter.check("a"),
      limiter.refund("a", first.allowed ? first.at : undefined),
      limiter.check("a"),
    ])
    assertEquals(refunded, undefined)
    assertEquals(third.allowed, true)
    assertEquals(store.entries.get("a"), [T0 + 1, T0 + 1])
  })

  it("does not let a check that started before a reset write its window back", async () => {
    const store = fakeStore()
    const limiter = createStoreLimiter(store, { windowMs: 1000, limit: 1, clock: () => T0 })
    await Promise.all([limiter.check("a"), limiter.reset("a")])
    assertEquals(store.entries.has("a"), false)
  })

  it("runs the next call for a key after one whose store call failed", async () => {
    const store = fakeStore()
    let failures = 1
    const read = store.read
    store.read = (key, now) =>
      failures-- > 0 ? Promise.reject(new Error("store down")) : read(key, now)
    const limiter = createStoreLimiter(store, { windowMs: 1000, limit: 1, clock: () => T0 })
    const [failed, next] = await Promise.allSettled([limiter.check("a"), limiter.check("a")])
    assertEquals(failed.status, "rejected")
    assertEquals(next.status === "fulfilled" && next.value.allowed, true)
  })

  it("does not hold one key's check behind another key's", async () => {
    const store = fakeStore()
    let open: () => void = () => {}
    const gate = new Promise<void>((resolve) => open = resolve)
    const read = store.read
    store.read = (key, now) => key === "slow" ? gate.then(() => read(key, now)) : read(key, now)
    const limiter = createStoreLimiter(store, { windowMs: 1000, limit: 1, clock: () => T0 })
    const slow = limiter.check("slow")
    assertEquals((await limiter.check("fast")).allowed, true)
    open()
    assertEquals((await slow).allowed, true)
  })
})

describe("rateLimitKey", () => {
  it("prefixes the identity with its kind", () => {
    assertEquals(rateLimitKey(RateLimitKind.User, "42"), "user:42")
    assertEquals(rateLimitKey(RateLimitKind.Ip, "203.0.113.9"), "ip:203.0.113.9")
  })

  it("scopes keys so two limiters sharing a backend do not collide", () => {
    assertEquals(rateLimitKey(RateLimitKind.User, "42", "chart:"), "chart:user:42")
  })
})

describe("refund", () => {
  it("frees the slot of the latest allowed request in memory", () => {
    const limiter = createMemoryRateLimiter({ windowMs: 1000, limit: 2, clock: () => T0 })
    limiter.check("a")
    limiter.check("a")
    assertEquals(limiter.check("a").allowed, false)
    limiter.refund("a")
    assertEquals(limiter.check("a").allowed, true)
    assertEquals(limiter.check("a").allowed, false)
  })

  it("does nothing in memory for a key with no events", () => {
    const limiter = createMemoryRateLimiter({ windowMs: 1000, limit: 1, clock: () => T0 })
    limiter.refund("never-seen")
    assertEquals(limiter.check("never-seen").allowed, true)
    assertEquals(limiter.check("never-seen").allowed, false)
  })

  it("frees the slot of the latest allowed request through a store", async () => {
    const store = fakeStore()
    const limiter = createStoreLimiter(store, { windowMs: 1000, limit: 2, clock: () => T0 })
    await limiter.check("a")
    await limiter.check("a")
    assertEquals((await limiter.check("a")).allowed, false)
    await limiter.refund("a")
    assertEquals((await limiter.check("a")).allowed, true)
    assertEquals((await limiter.check("a")).allowed, false)
  })

  it("removes the key from the store when the last event is refunded", async () => {
    const store = fakeStore()
    const limiter = createStoreLimiter(store, { windowMs: 1000, limit: 2, clock: () => T0 })
    await limiter.check("a")
    await limiter.refund("a")
    assertEquals(store.entries.has("a"), false)
  })
})

describe("refund with a timestamp", () => {
  it("drops the event recorded at that timestamp, not the newest, in memory", () => {
    const { clock, advance } = fakeClock()
    const limiter = createMemoryRateLimiter({ windowMs: 1000, limit: 2, clock })
    const first = limiter.check("a")
    advance(400)
    limiter.check("a")
    limiter.refund("a", first.at)
    // The older event went, so both slots now sit at T0+400 and stay taken until T0+1400.
    assertEquals(limiter.check("a").allowed, true)
    assertEquals(limiter.check("a").allowed, false)
    advance(600)
    assertEquals(limiter.check("a").allowed, false)
    advance(400)
    assertEquals(limiter.check("a").allowed, true)
  })

  it("drops the event recorded at that timestamp, not the newest, through a store", async () => {
    const { clock, advance } = fakeClock()
    const limiter = createStoreLimiter(fakeStore(), { windowMs: 1000, limit: 2, clock })
    const first = await limiter.check("a")
    advance(400)
    await limiter.check("a")
    await limiter.refund("a", first.at)
    assertEquals((await limiter.check("a")).allowed, true)
    assertEquals((await limiter.check("a")).allowed, false)
    advance(600)
    assertEquals((await limiter.check("a")).allowed, false)
    advance(400)
    assertEquals((await limiter.check("a")).allowed, true)
  })

  it("does nothing when the event already left the window", () => {
    const { clock, advance } = fakeClock()
    const limiter = createMemoryRateLimiter({ windowMs: 1000, limit: 1, clock })
    const first = limiter.check("a")
    advance(1000)
    limiter.check("a")
    limiter.refund("a", first.at)
    assertEquals(limiter.check("a").allowed, false)
  })

  it("does nothing through a store when the event already left the window", async () => {
    const { clock, advance } = fakeClock()
    const limiter = createStoreLimiter(fakeStore(), { windowMs: 1000, limit: 1, clock })
    const first = await limiter.check("a")
    advance(1000)
    await limiter.check("a")
    await limiter.refund("a", first.at)
    assertEquals((await limiter.check("a")).allowed, false)
  })
})

describe("StoreRateLimiter over a store with an atomic consume", () => {
  /** Store whose `consume` answers from a script and whose read/write fail the test if called. */
  function consumeOnlyStore(
    answers: Array<{ allowed: boolean; events: number[] }>,
  ): { store: RateLimitStore; calls: Array<[string, number, number, number]> } {
    const calls: Array<[string, number, number, number]> = []
    const store: RateLimitStore = {
      read: () => Promise.reject(new Error("read must not be called when consume exists")),
      write: () => Promise.reject(new Error("write must not be called when consume exists")),
      delete: () => Promise.resolve(),
      consume: (key, now, windowMs, limit) => {
        calls.push([key, now, windowMs, limit])
        return Promise.resolve(answers.shift() as { allowed: boolean; events: number[] })
      },
    }
    return { store, calls }
  }

  it("decides from consume alone and hands it the clock, window and limit", async () => {
    const { store, calls } = consumeOnlyStore([
      { allowed: true, events: [T0 - 400, T0] },
      { allowed: false, events: [T0 - 300, T0 + 10, T0 + 20] },
    ])
    const limiter = createStoreLimiter(store, { windowMs: 1000, limit: 3, clock: () => T0 })

    const first = await limiter.check("k")
    assertEquals(first, {
      allowed: true,
      at: T0,
      remaining: 1,
      retryAfterMs: 0,
      resetAfterMs: 600,
      limit: 3,
    })

    const second = await limiter.check("k", T0 + 50)
    assertEquals(second, {
      allowed: false,
      remaining: 0,
      retryAfterMs: 650,
      resetAfterMs: 650,
      limit: 3,
    })
    assertEquals(calls, [["k", T0, 1000, 3], ["k", T0 + 50, 1000, 3]])
  })

  it("refunds through release, with the decision's timestamp, and never reads or writes", async () => {
    const released: Array<[string, number | undefined]> = []
    const store: RateLimitStore = {
      read: () => Promise.reject(new Error("read must not be called when release exists")),
      write: () => Promise.reject(new Error("write must not be called when release exists")),
      delete: () => Promise.reject(new Error("delete must not be called when release exists")),
      release: (key, at) => {
        released.push([key, at])
        return Promise.resolve()
      },
    }
    const limiter = createStoreLimiter(store, { windowMs: 1000, limit: 2, clock: () => T0 })
    await limiter.refund("k", T0 - 5)
    await limiter.refund("k")
    assertEquals(released, [["k", T0 - 5], ["k", undefined]])
  })

  it("times retryAfterMs from the newest limit events when the window holds more", async () => {
    // The limit was lowered from 4 to 2 between deploys: four events are still recorded.
    const { store } = consumeOnlyStore([
      { allowed: false, events: [T0 - 900, T0 - 800, T0 - 300, T0 - 100] },
    ])
    const limiter = createStoreLimiter(store, { windowMs: 1000, limit: 2, clock: () => T0 })
    const decision = await limiter.check("k")
    // Oldest of the newest two is T0 - 300, so room returns in 700 ms (not 100 from T0 - 900).
    assertEquals(decision.allowed ? -1 : decision.retryAfterMs, 700)
  })
})

describe("failOpenLimiter", () => {
  /** A fake store that throws on every call while `down` is true. */
  function flakyStore() {
    const store = fakeStore()
    const state = { down: false }
    const guard = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => (...args: A) =>
      state.down ? Promise.reject(new Error("store is down")) : call(...args)
    return {
      state,
      entries: store.entries,
      store: {
        read: guard(store.read),
        write: guard(store.write),
        delete: guard(store.delete),
      } satisfies RateLimitStore,
    }
  }

  it("allows the request and reports the error when the store fails", async () => {
    const { state, store } = flakyStore()
    const errors: [string, string][] = []
    const limiter = failOpenLimiter(
      createStoreLimiter(store, { windowMs: 1_000, limit: 3, clock: fakeClock().clock }),
      { limit: 3, onError: (error, key) => void errors.push([(error as Error).message, key]) },
    )
    state.down = true

    const decision = await limiter.check("k")

    assertEquals(decision, {
      allowed: true,
      remaining: 3,
      retryAfterMs: 0,
      resetAfterMs: 0,
      limit: 3,
    })
    assertEquals(errors, [["store is down", "k"]])
  })

  it("keeps the wrapped limiter's own decisions while the store works", async () => {
    const { store } = flakyStore()
    const limiter = failOpenLimiter(
      createStoreLimiter(store, { windowMs: 1_000, limit: 3, clock: fakeClock().clock }),
      { limit: 3, onError: () => {} },
    )

    const allowed = []
    for (let i = 0; i < 4; i++) allowed.push((await limiter.check("k")).allowed)

    assertEquals(allowed, [true, true, true, false])
  })

  it("does not refund another request's event after a fail-open decision", async () => {
    const { state, entries, store } = flakyStore()
    const limiter = failOpenLimiter(
      createStoreLimiter(store, { windowMs: 1_000, limit: 3, clock: fakeClock().clock }),
      { limit: 3, onError: () => {} },
    )
    await limiter.check("k")
    state.down = true
    const failedOpen = await limiter.check("k")
    state.down = false

    await limiter.refund?.("k", failedOpen.at)

    assertEquals(entries.get("k"), [T0])
  })

  it("still allows the request when onError throws", async () => {
    const { state, store } = flakyStore()
    const limiter = failOpenLimiter(
      createStoreLimiter(store, { windowMs: 1_000, limit: 3, clock: fakeClock().clock }),
      {
        limit: 3,
        onError: () => {
          throw new Error("reporter is down")
        },
      },
    )
    state.down = true

    const decision = await limiter.check("k")

    assertEquals(decision.allowed, true)
  })

  it("still allows the request when onError rejects", async () => {
    const { state, store } = flakyStore()
    const limiter = failOpenLimiter(
      createStoreLimiter(store, { windowMs: 1_000, limit: 3, clock: fakeClock().clock }),
      { limit: 3, onError: () => Promise.reject(new Error("reporter is down")) },
    )
    state.down = true

    const decision = await limiter.check("k")
    // An unhandled rejection would fail this test once the event loop turns.
    await new Promise((resolve) => setTimeout(resolve, 0))

    assertEquals(decision.allowed, true)
  })

  it("passes a store error from reset through", async () => {
    const { state, store } = flakyStore()
    const limiter = failOpenLimiter(
      createStoreLimiter(store, { windowMs: 1_000, limit: 3, clock: fakeClock().clock }),
      { limit: 3, onError: () => {} },
    )
    state.down = true

    const error = await Promise.resolve(limiter.reset("k")).then(() => null, (error) => error)

    assertEquals((error as Error | null)?.message, "store is down")
  })

  it("has no refund when the wrapped limiter has none", () => {
    const limiter = failOpenLimiter(
      {
        check: () => ({ allowed: true, remaining: 1, retryAfterMs: 0, resetAfterMs: 0, limit: 1 }),
        reset: () => {},
      },
      { limit: 1, onError: () => {} },
    )

    assertEquals(limiter.refund, undefined)
  })

  it("reports and swallows a refund that fails", async () => {
    const { state, store } = flakyStore()
    const errors: string[] = []
    const limiter = failOpenLimiter(
      createStoreLimiter(store, { windowMs: 1_000, limit: 3, clock: fakeClock().clock }),
      { limit: 3, onError: (_, key) => void errors.push(key) },
    )
    const decision = await limiter.check("k")
    state.down = true

    await limiter.refund?.("k", decision.at)

    assertEquals(errors, ["k"])
  })
})
