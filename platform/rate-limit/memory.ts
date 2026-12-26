/**
 * Sliding-window rate limiter with an injected clock and bounded memory.
 *
 * **Window semantics: sliding, not fixed.** A bucket holds one timestamp per accepted request and
 * only the timestamps newer than `now - windowMs` count, so a client that spends its whole budget
 * at second 0 still has to wait a full window from its *oldest* request before the next one lands.
 * A fixed window would let a caller fire `limit` requests at the last millisecond of a window and
 * another `limit` immediately after, i.e. `2 * limit` in a hair over one window — which is exactly
 * the burst the auth endpoints this module exists for must absorb.
 *
 * Memory is bounded on two axes:
 *
 * - per bucket, by `limit`: one timestamp is stored per *accepted* request and nothing is stored
 *   for a rejected one, so a client that hammers the endpoint cannot grow its own bucket;
 * - across buckets, by the sweep: a bucket whose newest event is older than
 *   `windowMs + idleMs` is dropped, so a client rotating its source address cannot grow the map
 *   forever: a map that never evicts is a memory-exhaustion vector.
 *
 * Eviction never targets a bucket that is still holding events inside its window, and it is
 * triggered by time rather than by insertion, so a request from a brand-new key can never free a
 * slot by pushing out an active bucket. A brute-forcer cannot reset its own counter by rotating
 * keys; the counter only decays by waiting.
 *
 * ## Sliding window, not fixed
 *
 * A bucket holds one timestamp per _accepted_ request; only timestamps newer than `now - windowMs`
 * count, so an event expires exactly `windowMs` after it happened. A fixed window would let a caller
 * spend the whole budget in the last millisecond of one window and the whole budget again in the next
 * — `2 * limit` in a hair over one window, which is precisely the burst this module exists to absorb.
 * The boundary is half-open: an event exactly `windowMs` old no longer counts, so a 1000 ms / 1-per
 * limiter allows again at exactly `t0 + 1000`, denies at `t0 + 999`, and allows at `t0 + 1001`.
 *
 * ## Eviction policy: idle sweep, never LRU-on-insert
 *
 * A bucket is dropped only when **both** hold:
 *
 * - nothing has been checked against the key for `idleMs` (`seenAt <= now - idleMs`), and
 * - its newest recorded event is older than `now - windowMs - idleMs`.
 *
 * So a bucket that ever recorded an event is retained for `windowMs + idleMs`, and the idle grace
 * alone only retires a bucket that has no events left (every recorded event already outside its
 * window). The sweep runs when `windowMs` has elapsed since the last one, or every
 * `Math.max(SWEEP_EVERY_CHECKS, buckets.size)` checks, whichever comes first — so a client that
 * sends one request per key cannot outrun it, while a large map pays at most constant amortised
 * sweep cost per check instead of walking every bucket every 512 requests.
 *
 * **Memory envelope.** At the defaults (`windowMs` 60 s, `idleMs` 600 s) a bucket lives 660 s, so
 * steady-state retention is `request_rate × (windowMs + idleMs)` keys — about 660k keys at 1,000 req/s.
 * **Measurement**: `MemoryRateLimiter`, one accepted event per rotated key, fixed injected clock, GC
 * forced then `Deno.memoryUsage().heapUsed` read against an empty-limiter baseline, two runs.
 *
 * | keys    | heap delta | per bucket |
 * | ------- | ---------- | ---------- |
 * | 200,000 | 59.86 MB   | 299.3 B    |
 * | 660,000 | 143.2 MB   | 217.0 B    |
 *
 * So budget **roughly 140 MiB (147 MB) at 1,000 req/s**; per-bucket cost falls as the map grows (299 B
 * at 200k keys, 217 B at 660k) because the `Map`'s own overhead is amortised. One caveat the bound does
 * not capture: the key is caller-supplied and unbounded, so a resolver returning a long header-derived
 * string retains it for 660 s per distinct value.
 *
 * `idleMs` is the knob: lowering it towards `windowMs` trades memory for extra sweep churn.
 *
 * Two consequences worth stating, because both are security properties:
 *
 * - **No insertion-time eviction.** Eviction is time-driven, so a request from a brand-new key can
 *   never free space by pushing out an active bucket. Rotating keys does not reset an attacker's own
 *   counter; only waiting does.
 * - **A busy bucket is never swept.** `seenAt` alone would be wrong: a bucket whose most recent check
 *   was a _rejection_ stores no event and would look idle. Both conditions are therefore required.
 * - **No wall clock, and no per-event shifting.** Every timing decision goes through the injected
 *   `clock`, including the seed for the automatic sweep, and a prune costs one binary search plus one
 *   `slice` rather than a `shift()` per stale event. Tests guard both: seeding
 *   `lastSweepAt` from `Date.now()` fails `schedules its automatic sweep from the injected clock, never
 *   the wall clock`, and restoring the loop fails the array-operation guard.
 *
 * **A hard cap: `maxBuckets`.** The sweep bounds memory by time, which is not enough when a client can
 * send keys faster than they expire. Set `maxBuckets` to bound the count as well:
 *
 * ```ts
 * const limiter = createMemoryRateLimiter({ windowMs: 60_000, limit: 10, maxBuckets: 100_000 })
 * ```
 *
 * When a request arrives for a **new** key and the limiter is full, it first drops every bucket with no
 * accepted request inside the window. Such a bucket counts nothing, so dropping it early resets no one's
 * limit. If the limiter is still full, the new key is **refused**: the decision is `allowed: false`,
 * `remaining: 0`, and `retryAfterMs` is the time until the first held bucket falls idle; no bucket is
 * created for it. A key the limiter already holds is served as usual. A bucket with a request inside its
 * window is never evicted to make room, so the promise above holds with the cap too: a flood of new keys
 * cannot push out the bucket of a client that is being limited, and so cannot reset it. The price is
 * that during such a flood, first-time clients are turned away until a bucket falls idle. The drop pass
 * walks every bucket, so it runs at most once until the earliest held bucket can fall idle; refusals in
 * between cost no walk.
 *
 * Per-bucket memory is bounded by `limit` — nothing is stored for a rejected request — so a client
 * hammering one key grows nothing. Across keys, the sweep is the bound.
 *
 * Rejected requests are not recorded, which is what stops a blocked client from extending its own
 * window by retrying.
 *
 * @module
 */

import { type NowFn, systemNow } from "../universal/time.ts"

/**
 * Monotonic millisecond clock. Inject a fake in tests; never read `Date.now()` behind one.
 *
 * @deprecated The same type as `NowFn` from `@spy4x/platform/universal/time`, which is
 * now the home for this shape. Use that instead in new code. Kept as its own declaration, not a
 * `= NowFn` alias, so its published signature stays as it was; the two are interchangeable.
 */
export type Clock = () => number

/**
 * Default: real time. Only the module boundary reads it.
 *
 * @deprecated Delegates to, and should be replaced by, `systemNow` from
 * `@spy4x/platform/universal/time`.
 */
export const systemClock: Clock = (): number => systemNow()

/** How long a bucket survives after it stops being active. */
export const DEFAULT_IDLE_MS = 10 * 60_000

/** Minimum checks between forced sweeps; larger maps wait until checks reach `buckets.size`. */
export const SWEEP_EVERY_CHECKS = 512

/** Which identity a limiter buckets on. Finite set, so `enum` starting at 1. */
export enum RateLimitKind {
  Ip = 1,
  User = 2,
}

/** Outcome of one `check`. */
export interface RateLimitDecision {
  /** False when the request must be rejected. */
  allowed: boolean
  /** Requests still available in the current window. Never negative. */
  remaining: number
  /**
   * Milliseconds until the next request is allowed, 0 when this one was allowed.
   *
   * A rejected request waits exactly this long, which is why `Retry-After` and a blocked
   * `RateLimit-Reset` both come from it.
   */
  retryAfterMs: number
  /**
   * Milliseconds until this key's counter drops below `limit`: until the **first** recorded event
   * leaves the window and one slot opens.
   *
   * Not "until the bucket is empty" — a bucket holding ten events spread across the window regains
   * room long before the last of them expires. Sent as `RateLimit-Reset` on an allowed response;
   * a rejection uses `retryAfterMs`, which is derived from the same oldest event.
   */
  resetAfterMs: number
  /** Requests allowed per window, so the middleware can report the configured limit. */
  limit: number
  /**
   * Timestamp recorded for this request, set only when `allowed` is true. Pass it to `refund` so
   * the limiter drops exactly this request's event.
   */
  at?: number
}

/** Configuration shared by every limiter implementation. */
export interface RateLimitOptions {
  /** Window length in milliseconds. */
  windowMs: number
  /** Requests allowed per window per key. A fractional limit is rounded down. */
  limit: number
  /** Clock the limiter reads. Defaults to {@link systemClock}. */
  clock?: NowFn
  /** Idle grace after `windowMs` before a bucket is swept. Defaults to {@link DEFAULT_IDLE_MS}. */
  idleMs?: number
}

/** Constructor options for {@link MemoryRateLimiter}. */
export interface MemoryRateLimiterOptions extends RateLimitOptions {
  /** Notified with the number of buckets removed each time a sweep runs. */
  onSweep?: (removed: number) => void
  /**
   * The most buckets the limiter may hold. Left out, the idle sweep is the only bound.
   *
   * When a request arrives for a new key and the limiter is full, it first drops every bucket with
   * no accepted request inside the window — those count nothing, so dropping one resets no one's
   * limit. If it is still full, the new key is **refused**: the request gets `allowed: false`, no
   * bucket is created, and `retryAfterMs` is the time until the first held bucket falls idle. A
   * bucket with a request inside its window is never evicted to make room, so a flood of new keys
   * cannot push out, and so reset, the bucket of a client that is being limited. The cost is that
   * during such a flood, first-time clients are refused until space frees up.
   */
  maxBuckets?: number
}

/** Accepted-request timestamps for one key, oldest first. */
interface EventBucket {
  /** Milliseconds, non-decreasing. */
  events: number[]
  /** Timestamp of the most recent `check`, whatever its outcome. */
  seenAt: number
}

/** Index of the first event inside `(cutoff, now]` — events are sorted, so binary search. */
function firstLiveIndex(events: number[], cutoff: number): number {
  let low = 0
  let high = events.length
  while (low < high) {
    const mid = (low + high) >> 1
    if ((events[mid] as number) <= cutoff) low = mid + 1
    else high = mid
  }
  return low
}

/**
 * How long a shared-store entry must survive so no live event is forgotten.
 *
 * Derived from the **newest** recorded event, never the oldest. A TTL from the oldest would drop the
 * entry while newer events are still inside the window; the next request would then read an absent
 * key and the window would restart early, allowing up to `limit` extra requests — a bypass, not a
 * rounding error. Derived from the newest event the entry outlives the last event's window, so a
 * TTL eviction can only happen once the bucket is genuinely empty. Floored at 1 ms so a backend is
 * never asked to store something it would expire immediately.
 */
function storeTtlMs(events: number[], windowMs: number, now: number): number {
  const newest = events.length === 0 ? now : (events[events.length - 1] as number)
  return Math.max(1, newest + windowMs - now)
}

/**
 * In-process sliding-window limiter.
 *
 * Synchronous by design: a single isolate can serve a decision without awaiting storage, which is
 * what the middleware path wants. For several instances, use `createStoreLimiter` from `kv.ts`
 * with a shared store — the two are interchangeable through {@link RateLimitStore}.
 *
 * The clock is injected so a test can advance the sweep, and a prune is a binary search plus
 * `slice`, not a `shift()` per event, so the per-request work does not grow with the bucket.
 */
export class MemoryRateLimiter {
  private readonly buckets = new Map<string, EventBucket>()
  private readonly windowMs: number
  private readonly limit: number
  private readonly clock: NowFn
  private readonly idleMs: number
  private readonly onSweep: ((removed: number) => void) | undefined
  private readonly maxBuckets: number
  /**
   * Set only while the limiter is full after a clean-up pass: the earliest time one of the buckets
   * it kept can fall idle. `-Infinity` whenever the last pass made room, so the next new key at the
   * cap runs a fresh pass.
   */
  private fullUntil = Number.NEGATIVE_INFINITY
  private lastSweepAt: number
  private checksSinceSweep = 0

  /** Creates a limiter that keeps its buckets in this process. */
  constructor(options: MemoryRateLimiterOptions) {
    if (!(options.windowMs > 0)) throw new Error("windowMs must be > 0")
    if (!(options.limit >= 1)) throw new Error("limit must be >= 1")
    const idleMs = options.idleMs ?? DEFAULT_IDLE_MS
    // `idleMs` is the precondition of the sweep's live-event guarantee: a negative grace would let
    // a bucket holding a live event be dropped, and `NaN` makes every comparison false, so the
    // sweep would never run and the map would grow without bound.
    if (!Number.isFinite(idleMs) || idleMs < 0) {
      throw new Error("idleMs must be a finite number >= 0")
    }
    this.windowMs = options.windowMs
    this.limit = Math.floor(options.limit)
    this.clock = options.clock ?? systemClock
    this.idleMs = idleMs
    this.onSweep = options.onSweep
    const maxBuckets = options.maxBuckets ?? Number.POSITIVE_INFINITY
    if (
      !(maxBuckets === Number.POSITIVE_INFINITY ||
        (Number.isInteger(maxBuckets) && maxBuckets >= 1))
    ) {
      throw new Error("maxBuckets must be an integer >= 1")
    }
    this.maxBuckets = maxBuckets
    this.lastSweepAt = this.clock()
  }

  /** Live buckets. Exposed so a bounded-memory test can assert the bound directly. */
  get size(): number {
    return this.buckets.size
  }

  /** Record a request for `key` and decide whether it is allowed. */
  check(key: string, now: number = this.clock()): RateLimitDecision {
    this.maybeSweep(now)

    const cutoff = now - this.windowMs
    if (!this.buckets.has(key) && this.buckets.size >= this.maxBuckets) {
      const refusal = this.makeRoom(now)
      if (refusal !== undefined) return refusal
    }
    const bucket = this.buckets.get(key) ?? { events: [], seenAt: now }
    bucket.seenAt = now

    const live = firstLiveIndex(bucket.events, cutoff)
    if (live > 0) bucket.events = bucket.events.slice(live)

    if (bucket.events.length >= this.limit) {
      const oldest = bucket.events[0] as number
      const retryAfterMs = Math.max(0, oldest + this.windowMs - now)
      this.buckets.set(key, bucket)
      return {
        allowed: false,
        remaining: 0,
        retryAfterMs,
        resetAfterMs: retryAfterMs,
        limit: this.limit,
      }
    }

    bucket.events.push(now)
    this.buckets.set(key, bucket)
    const remaining = Math.max(0, this.limit - bucket.events.length)
    return {
      allowed: true,
      at: now,
      remaining,
      retryAfterMs: 0,
      resetAfterMs: Math.max(0, (bucket.events[0] as number) + this.windowMs - now),
      limit: this.limit,
    }
  }

  /**
   * Give back the slot an allowed `check` for `key` took. `at` is the `at` of that check's
   * decision: the event recorded at exactly that timestamp is dropped, so an overlapping request
   * cannot lose its own slot to this refund. A no-op when no such event is held (it already left
   * the window). Without `at`, the newest event is dropped. Used by `skipSuccessful`.
   */
  refund(key: string, at?: number): void {
    const bucket = this.buckets.get(key)
    if (bucket === undefined) return
    const index = at === undefined ? bucket.events.length - 1 : bucket.events.lastIndexOf(at)
    if (index >= 0) bucket.events.splice(index, 1)
  }

  /** Drop a bucket, so the next request for `key` starts a fresh window. */
  reset(key: string): void {
    this.buckets.delete(key)
  }

  /** Drop every bucket. */
  clear(): void {
    this.buckets.clear()
    this.fullUntil = Number.NEGATIVE_INFINITY
    this.checksSinceSweep = 0
    this.lastSweepAt = this.clock()
  }

  /** Run the idle sweep now instead of waiting for the interval. Returns buckets removed. */
  sweep(now: number = this.clock()): number {
    this.lastSweepAt = now
    this.checksSinceSweep = 0
    let removed = 0
    for (const [key, bucket] of this.buckets) {
      const newest = bucket.events[bucket.events.length - 1]
      // Idle on two counts: nothing was seen inside the idle grace, *and* no recorded event is
      // still inside a window. The second test is what keeps a busy bucket alive — a bucket's most
      // recent `check` can be a rejection, which stores no event, so `seenAt` alone would let the
      // sweep delete a bucket that is seconds away from handing out a fresh request.
      const idle = bucket.seenAt <= now - this.idleMs &&
        (newest === undefined || newest <= now - this.windowMs - this.idleMs)
      if (idle) {
        this.buckets.delete(key)
        removed += 1
      }
    }
    this.onSweep?.(removed)
    return removed
  }

  /**
   * Called for a new key while the limiter is full. Drops every bucket with no accepted request
   * inside the window and returns `undefined` when that freed a slot, or the refusal for the new
   * key when it did not.
   *
   * The drop pass walks every bucket, so it runs at most once until the first held bucket can fall
   * idle (`fullUntil`): a flood of new keys against a full limiter is refused in constant time
   * instead of paying a full walk per request.
   */
  private makeRoom(now: number): RateLimitDecision | undefined {
    if (now >= this.fullUntil) {
      const cutoff = now - this.windowMs
      let freeAt = Number.POSITIVE_INFINITY
      for (const [key, bucket] of this.buckets) {
        const newest = bucket.events[bucket.events.length - 1]
        if (newest === undefined || newest <= cutoff) this.buckets.delete(key)
        else freeAt = Math.min(freeAt, newest + this.windowMs)
      }
      if (this.buckets.size < this.maxBuckets) {
        // Room was made. Whatever `freeAt` says about the survivors (it is `Infinity` when none
        // survived) stops being a bound once new buckets fill the space, so it is not kept.
        this.fullUntil = Number.NEGATIVE_INFINITY
        return undefined
      }
      // Still full, so at least one bucket survived and `freeAt` is finite.
      this.fullUntil = freeAt
    }
    // The guard is belt and braces: a non-finite wait would reach `Retry-After` as "Infinity".
    const wait = this.fullUntil - now
    const retryAfterMs = Number.isFinite(wait) ? Math.max(0, wait) : this.windowMs
    return {
      allowed: false,
      remaining: 0,
      retryAfterMs,
      resetAfterMs: retryAfterMs,
      limit: this.limit,
    }
  }

  /**
   * Sweep once `windowMs` has elapsed, and force one after
   * `Math.max(SWEEP_EVERY_CHECKS, buckets.size)` checks, so the amortised cost stays constant as
   * the map grows while a client sending one request per key still cannot outrun the sweep.
   */
  private maybeSweep(now: number): void {
    this.checksSinceSweep += 1
    const due = now - this.lastSweepAt >= this.windowMs
    const threshold = Math.max(SWEEP_EVERY_CHECKS, this.buckets.size)
    if (!due && this.checksSinceSweep < threshold) return
    this.sweep(now)
  }
}

/**
 * The `RateLimitStore` port: the only surface a limiter needs from a shared backend.
 *
 * Deliberately tiny and backend-agnostic. Deno KV, Redis and Postgres all fit behind it, and the
 * limiter core imports none of them — adopting `rate-limit-redis` would have made a Redis client a
 * hard dependency of the limiter.
 */
export interface RateLimitStore {
  /**
   * Read the recorded timestamps for `key`, or `undefined` when the key is absent or expired.
   *
   * `now` is optional so a caller walking a store by hand (`await store.read(key)`) does not have
   * to invent a timestamp; a store that owns a clock falls back to it.
   */
  read(key: string, now?: number): Promise<number[] | undefined>
  /** Record `events` for `key`, expiring them at least `ttlMs` from `now`. */
  write(key: string, events: number[], now: number, ttlMs: number): Promise<void>
  /** Drop `key`. */
  delete(key: string): Promise<void>
  /**
   * Optional atomic check-and-record. When present, {@link StoreRateLimiter.check} calls it instead
   * of `read` followed by `write`, so concurrent instances cannot both accept the last free slot.
   *
   * Drops events at or before `now - windowMs`, and if fewer than `limit` remain, records `now`;
   * otherwise records nothing. All of that happens as one step in the backend. Returns whether
   * `now` was recorded and the window afterwards, oldest first.
   */
  consume?(
    key: string,
    now: number,
    windowMs: number,
    limit: number,
  ): Promise<RateLimitConsumeResult>
  /**
   * Optional atomic refund. When present, {@link StoreRateLimiter.refund} calls it instead of
   * `read` followed by `write`, so a refund that overlaps other instances' checks cannot erase
   * their recorded events.
   *
   * Removes one event: the one recorded at exactly `at`, or the newest without `at`. A no-op when
   * no such event is held.
   */
  release?(key: string, at?: number): Promise<void>
}

/** Outcome of {@link RateLimitStore.consume}. */
export interface RateLimitConsumeResult {
  /** True when `now` was recorded, false when the window was already full. */
  allowed: boolean
  /** Events inside the window after the call (including `now` when allowed), oldest first. */
  events: number[]
}

/**
 * Store-backed sliding window over any {@link RateLimitStore}.
 *
 * Same window semantics as {@link MemoryRateLimiter}, so a single instance can start in-process and
 * move to Deno KV or a custom store without changing behaviour.
 *
 * Over a store without {@link RateLimitStore.consume} the check is read, filter, write. One
 * instance still holds the limit exactly: it runs the `check`, `refund` and `reset` calls for one
 * key one after another, so a parallel burst cannot read the window before an earlier check has
 * written it. Calls for different keys still run in parallel. Across instances that read, filter,
 * write loses writes: two requests that read the same window both pass and the later write
 * overwrites the earlier, so under lockstep bursts the effective limit approaches
 * `limit × instances`. A store that implements `consume` (the Redis one in `@spy4x/server/kv`)
 * makes the check one atomic step and holds the limit exactly across instances. Likewise `refund`
 * is atomic across instances only over a store that implements {@link RateLimitStore.release};
 * otherwise a refund that overlaps other instances' checks can erase their recorded events.
 */
export class StoreRateLimiter {
  private readonly store: RateLimitStore
  private readonly windowMs: number
  private readonly limit: number
  private readonly clock: NowFn
  /** Last queued store call per key; an entry lives only while a call for its key is in flight. */
  private readonly queues = new Map<string, Promise<unknown>>()

  /** Creates a limiter that keeps its buckets in `store`. */
  constructor(store: RateLimitStore, options: RateLimitOptions) {
    if (!(options.windowMs > 0)) throw new Error("windowMs must be > 0")
    if (!(options.limit >= 1)) throw new Error("limit must be >= 1")
    this.store = store
    this.windowMs = options.windowMs
    this.limit = Math.floor(options.limit)
    this.clock = options.clock ?? systemClock
  }

  /** Record a request for `key` and decide whether it is allowed. */
  async check(key: string, now: number = this.clock()): Promise<RateLimitDecision> {
    if (this.store.consume !== undefined) {
      // One atomic step in the backend: trim, count, and record only when there is room.
      const outcome = await this.store.consume(key, now, this.windowMs, this.limit)
      // Same cut as the fallback path: only the newest `limit` events decide `retryAfterMs`.
      return this.decision(outcome.allowed, outcome.events.slice(-this.limit), now)
    }
    return await this.inTurn(key, () => this.readFilterWrite(key, now))
  }

  /**
   * Run `step` once every earlier queued call for `key` on this instance has settled, failed ones
   * included, so the read and write of one call never interleave with another's for that key.
   */
  private inTurn<T>(key: string, step: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(key) ?? Promise.resolve()).then(step)
    const settled = run.then(() => {}, () => {})
    this.queues.set(key, settled)
    // Forget the key once nothing is queued behind this call, so idle keys hold no memory.
    void settled.then(() => {
      if (this.queues.get(key) === settled) this.queues.delete(key)
    })
    return run
  }

  /** The check over a store without `consume`: read the window, then record `now` if it fits. */
  private async readFilterWrite(key: string, now: number): Promise<RateLimitDecision> {
    const cutoff = now - this.windowMs
    const recorded = await this.store.read(key, now)
    const events = (recorded ?? []).filter((event) => event > cutoff).slice(-this.limit)

    if (events.length >= this.limit) {
      // No write here: a rejected request adds no event, so the entry the last accepted request
      // wrote is already correct, and re-writing it would cost the shared store one round trip per
      // rejected request — 100 requests at `limit: 2` measured 100 writes before this fix. The
      // in-process `MemoryRateLimiter` above stores nothing for a rejected request either; this
      // keeps the two limiters' write behaviour the same, not just their decisions.
      return this.decision(false, events, now)
    }

    events.push(now)
    await this.store.write(key, events, now, storeTtlMs(events, this.windowMs, now))
    return this.decision(true, events, now)
  }

  /** Build the decision from the window a check ended with (`events` includes `now` if allowed). */
  private decision(allowed: boolean, events: number[], now: number): RateLimitDecision {
    const oldest = events[0] ?? now
    const untilOldestLeaves = Math.max(0, oldest + this.windowMs - now)
    if (!allowed) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterMs: untilOldestLeaves,
        resetAfterMs: untilOldestLeaves,
        limit: this.limit,
      }
    }
    return {
      allowed: true,
      at: now,
      remaining: Math.max(0, this.limit - events.length),
      retryAfterMs: 0,
      resetAfterMs: untilOldestLeaves,
      limit: this.limit,
    }
  }

  /**
   * Give back the slot an allowed `check` for `key` took, as {@link MemoryRateLimiter.refund}:
   * drops the event recorded at `at`, or the newest one without `at`. Atomic when the store
   * implements {@link RateLimitStore.release}; otherwise read-modify-write like the fallback
   * `check`, queued behind this instance's other calls for `key`, and not atomic across instances.
   */
  async refund(key: string, at?: number): Promise<void> {
    if (this.store.release !== undefined) {
      await this.store.release(key, at)
      return
    }
    await this.inTurn(key, () => this.readSpliceWrite(key, at))
  }

  /** The refund over a store without `release`: read the window, drop one event, write it back. */
  private async readSpliceWrite(key: string, at: number | undefined): Promise<void> {
    const now = this.clock()
    const cutoff = now - this.windowMs
    const recorded = await this.store.read(key, now)
    const events = (recorded ?? []).filter((event) => event > cutoff)
    const index = at === undefined ? events.length - 1 : events.lastIndexOf(at)
    if (index < 0) return
    events.splice(index, 1)
    if (events.length === 0) await this.store.delete(key)
    else await this.store.write(key, events, now, storeTtlMs(events, this.windowMs, now))
  }

  /**
   * Drop the recorded window for `key`, after this instance's calls for `key` already in flight,
   * so a check that read the window before the reset cannot write it back afterwards.
   */
  async reset(key: string): Promise<void> {
    await this.inTurn(key, () => this.store.delete(key))
  }
}

/** Limiter shape the middleware accepts, sync or async. */
export interface RateLimiter {
  /** Counts one request for `key` and says whether it is allowed. */
  check(key: string, now?: number): RateLimitDecision | Promise<RateLimitDecision>
  /** Forgets every request counted for `key`. */
  reset(key: string, now?: number): void | Promise<void>
  /**
   * Give back the slot an allowed `check` for `key` took: `at` is that decision's `at`. Optional;
   * the middleware's `skipSuccessful` option needs it and refuses to build without it.
   */
  refund?(key: string, at?: number): void | Promise<void>
}

/** Build an in-process limiter. */
export function createMemoryRateLimiter(
  options: MemoryRateLimiterOptions,
): MemoryRateLimiter {
  return new MemoryRateLimiter(options)
}

/** Build a limiter over a shared store. */
export function createStoreLimiter(
  store: RateLimitStore,
  options: RateLimitOptions,
): StoreRateLimiter {
  return new StoreRateLimiter(store, options)
}

/** Options for {@link failOpenLimiter}. */
export interface FailOpenLimiterOptions {
  /** Reported as `limit` and `remaining` on a decision made because the limiter failed. */
  limit: number
  /**
   * Told about every error the wrapper swallowed, with the key it was checking or refunding. An
   * `onError` that throws or rejects is ignored: a failing reporter must not fail the request.
   */
  onError: (error: unknown, key: string) => void | Promise<void>
}

/**
 * Wrap a limiter so that a failing backend lets requests through instead of failing them.
 *
 * A shared store can go down. Left alone, the limiter throws and the request fails, which is right
 * for a limit that stands between a guesser and a password or a one-time code. For a limit that
 * only shields capacity, a store outage should not take the routes behind it down too: wrap it.
 *
 * - `check` that throws reports the error and answers allowed, with `remaining` equal to `limit`
 *   and no `at`, since nothing was recorded.
 * - `refund` without `at` does nothing, so a refund after a fail-open decision cannot remove
 *   another request's event. Both limiters in this module always set `at` on an allowed decision.
 *   A `refund` that throws is reported and swallowed: the request it follows already succeeded.
 * - `reset` is passed through and still throws; it is an operator's action, not a request's.
 *
 * Never wrap a limit whose job is to stop guessing: an attacker who can slow the store down would
 * get unlimited attempts.
 */
export function failOpenLimiter(
  limiter: RateLimiter,
  options: FailOpenLimiterOptions,
): RateLimiter {
  const { limit, onError } = options
  const report = (error: unknown, key: string): void => {
    try {
      Promise.resolve(onError(error, key)).catch(() => {})
    } catch {
      // A failing reporter must not fail the request it reports on.
    }
  }
  const refund = limiter.refund?.bind(limiter)
  return {
    async check(key: string, now?: number): Promise<RateLimitDecision> {
      try {
        return await limiter.check(key, now)
      } catch (error) {
        report(error, key)
        return { allowed: true, remaining: limit, retryAfterMs: 0, resetAfterMs: 0, limit }
      }
    },
    reset: (key: string, now?: number) => limiter.reset(key, now),
    refund: refund === undefined ? undefined : async (key: string, at?: number) => {
      if (at === undefined) return
      try {
        await refund(key, at)
      } catch (error) {
        report(error, key)
      }
    },
  }
}

/**
 * Build a limiter key from an identity.
 *
 * Prefixed so one backend can host several limiters (`chart:user:42`) without their counters
 * colliding, in the `user:<id>` / `ip:<addr>` shape.
 */
export function rateLimitKey(kind: RateLimitKind, id: string, prefix = ""): string {
  const scope = kind === RateLimitKind.User ? "user" : "ip"
  return `${prefix}${scope}:${id}`
}
