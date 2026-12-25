import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"

import {
  backoffDelay,
  debounce,
  type RetryPolicy,
  runWithRetry,
  sleep,
  type Sleeper,
} from "./async.ts"
import { DEFAULT_DEBOUNCE_DELAY } from "./constants.ts"
import type { NowFn } from "./time.ts"

describe("sleep", () => {
  it("resolves after at least the requested delay", async () => {
    const start = performance.now()
    await sleep(5)
    expect(performance.now() - start).toBeGreaterThanOrEqual(4)
  })

  it("resolves immediately for a zero delay", async () => {
    await expect(sleep(0)).resolves.toBeUndefined()
  })
})

describe("debounce", () => {
  /** Collects calls and lets a test run pending timers deterministically. */
  function recorder() {
    const calls: unknown[][] = []
    const debounced = debounce((...args: unknown[]) => void calls.push(args), 5)
    return { calls, debounced }
  }

  it("reports a pending invocation before the delay elapses", () => {
    const { debounced, calls } = recorder()
    debounced(1)
    expect(debounced.pending()).toBe(true)
    expect(calls.length).toBe(0)
    debounced.cancel()
  })

  it("invokes once with the last arguments after the delay", async () => {
    const { debounced, calls } = recorder()
    debounced("first")
    debounced("second")
    debounced("third")
    await sleep(20)
    expect(calls).toEqual([["third"]])
    expect(debounced.pending()).toBe(false)
  })

  it("runs the queued invocation at once on flush, and not again on a second flush or when the timer would fire", async () => {
    const { debounced, calls } = recorder()
    debounced("first")
    debounced("last")
    debounced.flush()
    expect(calls).toEqual([["last"]])
    expect(debounced.pending()).toBe(false)
    debounced.flush()
    await sleep(20)
    expect(calls).toEqual([["last"]])
  })

  it("does nothing on flush when no invocation is queued", () => {
    const { debounced, calls } = recorder()
    debounced.flush()
    expect(calls).toEqual([])
  })

  it("drops a queued invocation when cancelled", async () => {
    const { debounced, calls } = recorder()
    debounced("only")
    debounced.cancel()
    await sleep(20)
    expect(calls).toEqual([])
    expect(debounced.pending()).toBe(false)
  })

  it("allows a new invocation after one has fired", async () => {
    const { debounced, calls } = recorder()
    debounced("a")
    await sleep(20)
    debounced("b")
    await sleep(20)
    expect(calls).toEqual([["a"], ["b"]])
  })

  it("exposes the documented default delay", () => {
    expect(DEFAULT_DEBOUNCE_DELAY).toBe(300)
  })
})

describe("backoffDelay", () => {
  it("returns the capped raw delay unchanged when jitterRatio is 0 or less", () => {
    expect(
      backoffDelay({ rawMs: 1000, maxMs: 10_000, jitterRatio: 0, mode: "symmetric" }),
    ).toBe(1000)
    expect(
      backoffDelay({ rawMs: 20_000, maxMs: 10_000, jitterRatio: -1, mode: "downward" }),
    ).toBe(10_000)
  })

  it("clamps a raw delay below zero up to zero before jittering", () => {
    expect(
      backoffDelay({ rawMs: -50, maxMs: 10_000, jitterRatio: 0, mode: "symmetric" }),
    ).toBe(0)
  })

  it("never returns more than maxMs when jitterRatio is 0", () => {
    // A non-integer maxMs below rawMs must come back exactly, unrounded: rounding it (as an
    // earlier version of this function did on the jitterRatio<=0 path) can push the result past
    // maxMs, e.g. 100.6 -> 101.
    expect(backoffDelay({ rawMs: 200, maxMs: 100.6, jitterRatio: 0, mode: "downward" })).toBe(
      100.6,
    )
    expect(backoffDelay({ rawMs: 200, maxMs: 100.6, jitterRatio: 0, mode: "symmetric" })).toBe(
      100.6,
    )
  })

  describe("symmetric mode", () => {
    it("jitters both above and below the capped delay", () => {
      const low = backoffDelay({
        rawMs: 1000,
        maxMs: 10_000,
        jitterRatio: 0.2,
        mode: "symmetric",
        random: () => 0,
      })
      const high = backoffDelay({
        rawMs: 1000,
        maxMs: 10_000,
        jitterRatio: 0.2,
        mode: "symmetric",
        random: () => 1,
      })
      expect(low).toBe(800)
      expect(high).toBe(1200)
    })

    it("re-clamps a jittered delay to maxMs", () => {
      expect(
        backoffDelay({
          rawMs: 9500,
          maxMs: 10_000,
          jitterRatio: 0.2,
          mode: "symmetric",
          random: () => 1,
        }),
      ).toBe(10_000)
    })

    it("floors a jittered delay at minFloorMs", () => {
      expect(
        backoffDelay({
          rawMs: 1000,
          maxMs: 10_000,
          jitterRatio: 1,
          mode: "symmetric",
          minFloorMs: 1,
          random: () => 0,
        }),
      ).toBe(1)
    })

    it("defaults minFloorMs to 0", () => {
      expect(
        backoffDelay({
          rawMs: 1000,
          maxMs: 10_000,
          jitterRatio: 1,
          mode: "symmetric",
          random: () => 0,
        }),
      ).toBe(0)
    })
  })

  describe("downward mode", () => {
    it("only ever removes wait, never adds it", () => {
      const lowest = backoffDelay({
        rawMs: 400,
        maxMs: 10_000,
        jitterRatio: 0.5,
        mode: "downward",
        random: () => 0,
      })
      const highest = backoffDelay({
        rawMs: 400,
        maxMs: 10_000,
        jitterRatio: 0.5,
        mode: "downward",
        random: () => 0.999,
      })
      expect(lowest).toBe(200)
      expect(highest).toBe(400)
    })

    it("clamps jitterRatio to 0.999, leaving a floor of about 0.1% of the capped delay", () => {
      // Without the clamp, jitterRatio: 1 makes floor = capped * (1 - 1) = 0, and this test
      // would still pass with 0 as the expectation — proving the clamp needs a case where the
      // clamped and unclamped floors differ. 0.999 leaves floor = capped * 0.001 = 10, not 0.
      expect(
        backoffDelay({
          rawMs: 10_000,
          maxMs: 10_000,
          jitterRatio: 1,
          mode: "downward",
          random: () => 0,
        }),
      ).toBe(10)
    })

    it("re-clamps to maxMs when the random source breaks its [0, 1) contract", () => {
      expect(
        backoffDelay({
          rawMs: 400,
          maxMs: 400,
          jitterRatio: 0.5,
          mode: "downward",
          random: () => 1.5,
        }),
      ).toBe(400)
    })
  })

  it("draws from Math.random by default", () => {
    const original = Math.random
    try {
      Math.random = () => 0
      expect(backoffDelay({ rawMs: 400, maxMs: 10_000, jitterRatio: 0.5, mode: "downward" }))
        .toBe(200)
    } finally {
      Math.random = original
    }
  })
})

describe("runWithRetry", () => {
  interface RecordingTimer {
    clock: NowFn
    sleep: Sleeper
    delays: number[]
  }

  const recordingTimer = (): RecordingTimer => {
    const delays: number[] = []
    let now = 0
    return {
      delays,
      clock: () => now,
      sleep: (ms: number): Promise<void> => {
        delays.push(ms)
        now += ms
        return Promise.resolve()
      },
    }
  }

  const policy: RetryPolicy = {
    maxAttempts: 3,
    baseDelayMs: 1000,
    maxDelayMs: 10_000,
    totalBudgetMs: 60_000,
    jitterRatio: 0,
  }

  it("returns after the first non-failing attempt", async () => {
    const timer = recordingTimer()
    let calls = 0
    const run = await runWithRetry<number>({
      policy,
      sleep: timer.sleep,
      clock: timer.clock,
      attempt: () => {
        calls++
        return Promise.resolve({ failed: false, value: 7 })
      },
    })
    expect(calls).toBe(1)
    expect(run).toEqual({ attempts: 1, waitedMs: 0, result: 7 })
  })

  it("retries a transient failure and reports the total attempts", async () => {
    const timer = recordingTimer()
    const run = await runWithRetry<number>({
      policy,
      sleep: timer.sleep,
      clock: timer.clock,
      attempt: (attempt) => Promise.resolve({ failed: attempt < 2, value: attempt }),
    })
    expect(timer.delays).toEqual([1000])
    expect(run).toEqual({ attempts: 2, waitedMs: 1000, result: 2 })
  })

  it("keeps the first failure without counting a delay when sleep throws", async () => {
    const run = await runWithRetry({
      policy,
      sleep: () => {
        throw new Error("delay")
      },
      clock: () => 0,
      attempt: (attempt) => Promise.resolve({ failed: true, value: attempt }),
    })
    expect(run).toEqual({ attempts: 1, waitedMs: 0, result: 1 })
  })

  it("keeps the latest failure and completed waits when the second sleep rejects", async () => {
    const timer = recordingTimer()
    const requested: number[] = []
    const run = await runWithRetry({
      policy: { ...policy, onDelay: (ms) => requested.push(ms) },
      sleep: (ms) => ms === 1000 ? timer.sleep(ms) : Promise.reject(new Error("delay")),
      clock: timer.clock,
      attempt: (attempt) => Promise.resolve({ failed: true, value: attempt }),
    })
    expect(requested).toEqual([1000, 2000])
    expect(run).toEqual({ attempts: 2, waitedMs: 1000, result: 2 })
  })

  it("gives up after maxAttempts on a persistent failure", async () => {
    const timer = recordingTimer()
    let calls = 0
    const run = await runWithRetry<string>({
      policy,
      sleep: timer.sleep,
      clock: timer.clock,
      attempt: () => {
        calls++
        return Promise.resolve({ failed: true, value: "down" })
      },
    })
    expect(calls).toBe(3)
    expect(timer.delays).toEqual([1000, 2000])
    expect(run).toEqual({ attempts: 3, waitedMs: 3000, result: "down" })
  })

  it("stops before a delay that would exceed totalBudgetMs", async () => {
    const timer = recordingTimer()
    const tight = { ...policy, maxAttempts: 10, totalBudgetMs: 2500 }
    const run = await runWithRetry<number>({
      policy: tight,
      sleep: timer.sleep,
      clock: timer.clock,
      attempt: (attempt) => Promise.resolve({ failed: true, value: attempt }),
    })
    expect(timer.delays).toEqual([1000])
    expect(run.attempts).toBe(2)
  })

  it("waits when elapsed + delayMs equals totalBudgetMs and stops when it exceeds it", async () => {
    const exactTimer = recordingTimer()
    const exactRun = await runWithRetry<number>({
      policy: { ...policy, maxAttempts: 5, totalBudgetMs: 3000 },
      sleep: exactTimer.sleep,
      clock: exactTimer.clock,
      attempt: (attempt) => Promise.resolve({ failed: true, value: attempt }),
    })
    // 1000 + 2000 === 3000 fits; next delay (4000) exceeds totalBudgetMs.
    expect(exactTimer.delays).toEqual([1000, 2000])
    expect(exactRun).toEqual({ attempts: 3, waitedMs: 3000, result: 3 })

    const overTimer = recordingTimer()
    const overRun = await runWithRetry<number>({
      policy: { ...policy, maxAttempts: 5, totalBudgetMs: 2999 },
      sleep: overTimer.sleep,
      clock: overTimer.clock,
      attempt: (attempt) => Promise.resolve({ failed: true, value: attempt }),
    })
    expect(overTimer.delays).toEqual([1000])
    expect(overRun).toEqual({ attempts: 2, waitedMs: 1000, result: 2 })
  })

  it("makes exactly one attempt when maxAttempts is 1, 0, or negative", async () => {
    for (const maxAttempts of [1, 0, -1]) {
      const timer = recordingTimer()
      let calls = 0
      const run = await runWithRetry<number>({
        policy: { ...policy, maxAttempts },
        sleep: timer.sleep,
        clock: timer.clock,
        attempt: () => {
          calls++
          return Promise.resolve({ failed: true, value: calls })
        },
      })
      expect(calls).toBe(1)
      expect(run).toEqual({ attempts: 1, waitedMs: 0, result: 1 })
      expect(timer.delays).toEqual([])
    }
  })

  it("passes the shrinking remaining budget to each attempt", async () => {
    const timer = recordingTimer()
    const seen: number[] = []
    await runWithRetry<number>({
      policy,
      sleep: timer.sleep,
      clock: timer.clock,
      attempt: (attempt, remainingBudgetMs) => {
        seen.push(remainingBudgetMs)
        return Promise.resolve({ failed: true, value: attempt })
      },
    })
    expect(seen).toEqual([60_000, 59_000, 57_000])
  })

  it("floors the remaining budget at zero when a sleep runs slightly long", async () => {
    let now = 0
    const tight = { ...policy, maxAttempts: 2, totalBudgetMs: 1000 }
    const seen: number[] = []
    await runWithRetry<number>({
      policy: tight,
      sleep: (ms) => {
        now += ms + 50
        return Promise.resolve()
      },
      clock: () => now,
      backoff: () => 1000,
      attempt: (attempt, remainingBudgetMs) => {
        seen.push(remainingBudgetMs)
        return Promise.resolve({ failed: true, value: attempt })
      },
    })
    expect(seen).toEqual([1000, 0])
  })

  it("uses injected backoff when provided", async () => {
    const timer = recordingTimer()
    const run = await runWithRetry<number>({
      policy,
      sleep: timer.sleep,
      clock: timer.clock,
      backoff: (attempt, retryAfterMs) => retryAfterMs ?? attempt * 100,
      attempt: (attempt) =>
        Promise.resolve({ failed: true, retryAfterMs: attempt === 2 ? 450 : undefined, value: 0 }),
    })
    expect(timer.delays).toEqual([100, 450])
    expect(run.waitedMs).toBe(550)
  })

  it("default backoff doubles from baseDelayMs and clamps to maxDelayMs", async () => {
    const timer = recordingTimer()
    await runWithRetry<number>({
      policy: { ...policy, maxAttempts: 5, baseDelayMs: 1000, maxDelayMs: 3000 },
      sleep: timer.sleep,
      clock: timer.clock,
      attempt: (attempt) => Promise.resolve({ failed: true, value: attempt }),
    })
    expect(timer.delays).toEqual([1000, 2000, 3000, 3000])
  })

  it("default backoff honours retryAfterMs clamped to [0, maxDelayMs] without jitter", async () => {
    const timer = recordingTimer()
    const original = Math.random
    try {
      Math.random = () => 0
      await runWithRetry<number>({
        policy: {
          ...policy,
          maxAttempts: 4,
          baseDelayMs: 1000,
          maxDelayMs: 5000,
          jitterRatio: 0.5,
        },
        sleep: timer.sleep,
        clock: timer.clock,
        attempt: (attempt) => {
          const hints = [2000, 99_000, -500]
          return Promise.resolve({ failed: true, retryAfterMs: hints[attempt - 1], value: attempt })
        },
      })
    } finally {
      Math.random = original
    }
    expect(timer.delays).toEqual([2000, 5000, 0])
  })

  it("default backoff applies symmetric jitter around the exponential delay", async () => {
    const original = Math.random
    try {
      Math.random = () => 0
      const lowTimer = recordingTimer()
      await runWithRetry<number>({
        policy: { ...policy, maxAttempts: 3, baseDelayMs: 1000, jitterRatio: 0.5 },
        sleep: lowTimer.sleep,
        clock: lowTimer.clock,
        attempt: (attempt) => Promise.resolve({ failed: true, value: attempt }),
      })
      expect(lowTimer.delays).toEqual([500, 1000])

      Math.random = () => 1
      const highTimer = recordingTimer()
      await runWithRetry<number>({
        policy: { ...policy, maxAttempts: 3, baseDelayMs: 1000, jitterRatio: 0.5 },
        sleep: highTimer.sleep,
        clock: highTimer.clock,
        attempt: (attempt) => Promise.resolve({ failed: true, value: attempt }),
      })
      expect(highTimer.delays).toEqual([1500, 3000])
    } finally {
      Math.random = original
    }
  })

  it("default backoff floors jittered delay at 1 ms when baseDelayMs is positive", async () => {
    const timer = recordingTimer()
    const original = Math.random
    try {
      Math.random = () => 0
      await runWithRetry<number>({
        policy: { ...policy, maxAttempts: 2, baseDelayMs: 100, jitterRatio: 1 },
        sleep: timer.sleep,
        clock: timer.clock,
        attempt: (attempt) => Promise.resolve({ failed: true, value: attempt }),
      })
    } finally {
      Math.random = original
    }
    expect(timer.delays).toEqual([1])
  })

  it("default backoff returns 0 when baseDelayMs is 0 even with jitter", async () => {
    const timer = recordingTimer()
    await runWithRetry<number>({
      policy: { ...policy, maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 5000, jitterRatio: 0.5 },
      sleep: timer.sleep,
      clock: timer.clock,
      attempt: (attempt) => Promise.resolve({ failed: true, value: attempt }),
    })
    expect(timer.delays).toEqual([0, 0])
  })

  it("uses default sleep and clock when omitted", async () => {
    const ok = await runWithRetry<number>({
      policy: { ...policy, baseDelayMs: 0 },
      attempt: () => Promise.resolve({ failed: false, value: 42 }),
    })
    expect(ok).toEqual({ attempts: 1, waitedMs: 0, result: 42 })

    const start = performance.now()
    const retried = await runWithRetry<number>({
      policy: {
        maxAttempts: 2,
        baseDelayMs: 5,
        maxDelayMs: 100,
        totalBudgetMs: 1000,
        jitterRatio: 0,
      },
      attempt: (attempt) => Promise.resolve({ failed: attempt < 2, value: attempt }),
    })
    expect(performance.now() - start).toBeGreaterThanOrEqual(4)
    expect(retried).toEqual({ attempts: 2, waitedMs: 5, result: 2 })

    const budgetRun = await runWithRetry<number>({
      policy: {
        maxAttempts: 5,
        baseDelayMs: 15,
        maxDelayMs: 15,
        totalBudgetMs: 25,
        jitterRatio: 0,
      },
      attempt: (attempt) => Promise.resolve({ failed: true, value: attempt }),
    })
    expect(budgetRun.attempts).toBeLessThanOrEqual(2)
  })

  it("propagates errors thrown or rejected by attempt", async () => {
    await expect(
      runWithRetry<number>({
        policy,
        sleep: () => Promise.resolve(),
        clock: () => 0,
        attempt: () => Promise.reject(new Error("boom")),
      }),
    ).rejects.toThrow("boom")
  })
})
