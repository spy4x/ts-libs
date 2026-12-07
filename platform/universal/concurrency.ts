/**
 * {@link AsyncMutex}, a fair async mutex for serialising async critical sections, and
 * {@link InFlightLimit}, a gate that refuses work past a per-key and a total cap.
 *
 * @module
 */

interface Waiter {
  resolve: (release: () => void) => void
  reject: (reason: unknown) => void
}

/**
 * A fair mutual-exclusion lock for async critical sections.
 *
 * Waiters are served strictly in arrival order: a caller that arrives while the lock is held
 * cannot overtake one already queued, even across an `await`. `acquire()` resolves to an
 * idempotent release function, so the critical section is bounded by a `try/finally`.
 *
 * @example
 * ```ts
 * declare function write(): Promise<void>
 * const mutex = new AsyncMutex()
 * const release = await mutex.acquire()
 * try {
 *   await write()
 * } finally {
 *   release()
 * }
 * ```
 */
export class AsyncMutex {
  #locked = false
  readonly #waiters: Waiter[] = []
  /** Monotonic count of acquires that actually took the lock — the fairness assertion hook. */
  #acquisitions = 0

  /** Number of callers currently queued behind the holder. */
  get queued(): number {
    return this.#waiters.length
  }

  /** Whether the lock is held (including during a hand-off). */
  get locked(): boolean {
    return this.#locked
  }

  /** How many acquires have taken the lock. Serviced order is observable through this. */
  get acquisitions(): number {
    return this.#acquisitions
  }

  /** Wait for the lock, then return the idempotent release function. */
  acquire(): Promise<() => void> {
    if (!this.#locked) {
      this.#locked = true
      this.#acquisitions++
      return Promise.resolve(this.#releaser())
    }
    // A bare `new Promise` widens its resolver parameter, so the promise is built explicitly.
    return new Promise<() => void>((resolve, reject) => {
      this.#waiters.push({ resolve, reject })
    })
  }

  /**
   * Run `fn` under the lock and release it afterwards, even when `fn` throws.
   *
   * Preferred over {@link acquire}: the `finally` that releases is written once, here.
   */
  async runExclusive<T>(fn: () => Promise<T> | T): Promise<T> {
    const release = await this.acquire()
    try {
      return await fn()
    } finally {
      release()
    }
  }

  /**
   * Hand the lock to the next waiter in FIFO order, or free it.
   *
   * Every waiter receives its own releaser and the lock is held again before the hand-off
   * returns, so an acquire racing the hand-off joins the back of the queue rather than jumping it.
   */
  #releaser(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      const next = this.#waiters.shift()
      if (!next) {
        this.#locked = false
        return
      }
      this.#acquisitions++
      next.resolve(this.#releaser())
    }
  }
}

/** Caps of an {@link InFlightLimit}, both positive integers. */
export interface InFlightLimitOptions {
  /** Most holders one key may have at once. */
  perKey: number
  /** Most holders the instance may have at once, across all keys. */
  total: number
}

/**
 * A gate that refuses work past a per-key and a total cap, instead of queueing it.
 *
 * `tryEnter(key)` returns an idempotent release function, or `null` when the key already has
 * `perKey` holders or the instance holds `total`. It never waits, so a refused caller can answer
 * at once (an HTTP 429, say). A key's counter is dropped when its last holder releases.
 *
 * @example
 * ```ts
 * declare function preview(id: string): Promise<Response>
 * const limit = new InFlightLimit({ perKey: 1, total: 4 })
 * async function handle(id: string): Promise<Response> {
 *   const release = limit.tryEnter(id)
 *   if (!release) return new Response(null, { status: 429 })
 *   try {
 *     return await preview(id)
 *   } finally {
 *     release()
 *   }
 * }
 * ```
 */
export class InFlightLimit {
  readonly #perKey: number
  readonly #total: number
  readonly #counts = new Map<string, number>()
  #size = 0

  /** Throws a `RangeError` when `perKey` or `total` is not a positive integer. */
  constructor({ perKey, total }: InFlightLimitOptions) {
    for (const [name, value] of [["perKey", perKey], ["total", total]] as const) {
      if (!Number.isInteger(value) || value < 1) {
        throw new RangeError(`InFlightLimit ${name} must be a positive integer, got ${value}`)
      }
    }
    this.#perKey = perKey
    this.#total = total
  }

  /** Number of holders across all keys. */
  get size(): number {
    return this.#size
  }

  /** Number of keys with at least one holder. */
  get keys(): number {
    return this.#counts.size
  }

  /** Number of holders of `key`. */
  holders(key: string): number {
    return this.#counts.get(key) ?? 0
  }

  /** Take a slot for `key` and return its idempotent release function, or `null` when full. */
  tryEnter(key: string): (() => void) | null {
    const held = this.holders(key)
    if (held >= this.#perKey || this.#size >= this.#total) return null
    this.#counts.set(key, held + 1)
    this.#size++
    let released = false
    return () => {
      if (released) return
      released = true
      this.#size--
      const left = this.holders(key) - 1
      if (left === 0) this.#counts.delete(key)
      else this.#counts.set(key, left)
    }
  }
}
