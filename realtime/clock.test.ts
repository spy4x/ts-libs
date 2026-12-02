import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"

import { createSystemClock } from "./clock.ts"
import type { Clock, TimerClock } from "./mod.ts"

interface FakeTimer {
  callback: () => void
  at: number
  every?: number
}

/**
 * Replaces the timer globals with a scheduler that moves only when `advance` is called, runs `body`
 * and puts the real globals back. The clock reads the globals at call time, so it is driven by
 * this scheduler and no test waits on real time (#717: a real interval failed under load).
 */
async function withFakeTimers(
  body: (advance: (ms: number) => void) => void | Promise<void>,
): Promise<void> {
  const real = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  }
  const timers = new Map<number, FakeTimer>()
  let now = 0
  let nextId = 1
  const schedule = (every: boolean) => (callback: () => void, ms = 0) => {
    const id = nextId++
    timers.set(id, { callback, at: now + ms, every: every ? ms : undefined })
    return id
  }
  const clear = (id?: number) => void timers.delete(Number(id))
  const advance = (ms: number) => {
    const end = now + ms
    for (;;) {
      const due = [...timers].filter(([, t]) => t.at <= end).sort(([, a], [, b]) => a.at - b.at)[0]
      if (!due) break
      const [id, timer] = due
      now = timer.at
      if (timer.every === undefined) timers.delete(id)
      else timer.at += Math.max(timer.every, 1)
      timer.callback()
    }
    now = end
  }
  Object.assign(globalThis, {
    setTimeout: schedule(false),
    clearTimeout: clear,
    setInterval: schedule(true),
    clearInterval: clear,
  })
  try {
    await body(advance)
  } finally {
    Object.assign(globalThis, real)
  }
}

describe("createSystemClock", () => {
  it("reads Date.now() for now(), the same as @spy4x/platform's systemClock", () => {
    const clock = createSystemClock()
    const before = Date.now()
    const reading = clock.now()
    const after = Date.now()
    expect(reading).toBeGreaterThanOrEqual(before)
    expect(reading).toBeLessThanOrEqual(after)
  })

  it("does not run a timeout that is cleared before it is due", () =>
    withFakeTimers((advance) => {
      const clock = createSystemClock()
      let calls = 0
      const handle = clock.setTimeout(() => calls++, 5)
      clock.clearTimeout(handle)
      advance(30)
      expect(calls).toBe(0)
    }))

  it("fires a timeout that is not cleared once, when it is due", () =>
    withFakeTimers((advance) => {
      const clock = createSystemClock()
      let calls = 0
      clock.setTimeout(() => calls++, 5)
      advance(4)
      expect(calls).toBe(0)
      advance(26)
      expect(calls).toBe(1)
    }))

  it("runs an interval on every period until cleared", () =>
    withFakeTimers((advance) => {
      const clock = createSystemClock()
      let calls = 0
      const handle = clock.setInterval(() => calls++, 5)
      advance(25)
      expect(calls).toBe(5)
      clock.clearInterval(handle)
      advance(20)
      expect(calls).toBe(5)
    }))
})

describe("Clock", () => {
  it("is still exported as the same type as TimerClock", () => {
    type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true
      : false
    const same: Equal<Clock, TimerClock> = true
    expect(same).toBe(true)
  })
})
