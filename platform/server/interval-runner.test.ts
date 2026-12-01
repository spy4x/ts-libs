import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { fakeTimers } from "./_fake-fs.ts"
import { startIntervalRunner } from "./interval-runner.ts"

const HOUR = 3_600_000

/** Lets the promise chain of a tick settle. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe("startIntervalRunner", () => {
  it("runs the task once per interval, first after one interval", async () => {
    const timers = fakeTimers()
    let runs = 0
    startIntervalRunner({ task: () => void runs++, intervalMs: HOUR, onError: () => {}, timers })

    expect(runs).toBe(0)
    expect(timers.scheduled).toEqual([HOUR])
    timers.runAll()
    await settle()
    expect(runs).toBe(1)
    timers.runAll()
    await settle()
    expect(runs).toBe(2)
  })

  it("reports a failed tick and runs again on the next one", async () => {
    const timers = fakeTimers()
    const reported: unknown[] = []
    let runs = 0
    startIntervalRunner({
      task: () => {
        runs++
        return runs === 1 ? Promise.reject(new Error("connect ECONNREFUSED")) : Promise.resolve()
      },
      intervalMs: HOUR,
      onError: (error) => reported.push(error),
      timers,
    })

    timers.runAll()
    await settle()
    expect(reported.length).toBe(1)
    expect(String(reported[0])).toContain("ECONNREFUSED")

    timers.runAll()
    await settle()
    expect(runs).toBe(2)
    expect(reported.length).toBe(1)
  })

  it("reports a task that throws synchronously and keeps going", async () => {
    const timers = fakeTimers()
    const reported: unknown[] = []
    startIntervalRunner({
      task: () => {
        throw new Error("boom")
      },
      intervalMs: HOUR,
      onError: (error) => reported.push(error),
      timers,
    })

    timers.runAll()
    await settle()

    expect(reported.length).toBe(1)
    expect(timers.pending).toBe(1)
  })

  it("keeps going when the reporter itself throws", async () => {
    const timers = fakeTimers()
    startIntervalRunner({
      task: () => Promise.reject(new Error("boom")),
      intervalMs: HOUR,
      onError: () => {
        throw new Error("reporter down")
      },
      timers,
    })

    timers.runAll()
    await settle()

    expect(timers.pending).toBe(1)
  })

  it("does not start the next tick while the current one is still running", async () => {
    const timers = fakeTimers()
    let finish = () => {}
    let runs = 0
    startIntervalRunner({
      task: () => {
        runs++
        return new Promise<void>((resolve) => (finish = resolve))
      },
      intervalMs: HOUR,
      onError: () => {},
      timers,
    })

    timers.runAll()
    await settle()
    expect(runs).toBe(1)
    expect(timers.pending).toBe(0) // nothing is scheduled while the task runs

    finish()
    await settle()
    expect(timers.pending).toBe(1)
  })

  it("starts nothing after stop, and clears a pending tick", async () => {
    const timers = fakeTimers()
    let runs = 0
    const stop = startIntervalRunner({
      task: () => void runs++,
      intervalMs: HOUR,
      onError: () => {},
      timers,
    })

    stop()
    stop()
    timers.runAll()
    await settle()

    expect(runs).toBe(0)
    expect(timers.pending).toBe(0)
  })

  it("lets a running tick finish after stop but schedules no successor", async () => {
    const timers = fakeTimers()
    let finish = () => {}
    const stop = startIntervalRunner({
      task: () => new Promise<void>((resolve) => (finish = resolve)),
      intervalMs: HOUR,
      onError: () => {},
      timers,
    })
    timers.runAll()
    await settle()

    stop()
    finish()
    await settle()

    expect(timers.pending).toBe(0)
  })

  it("with runFirstTickNow, runs the first tick at once and the next only after it ends", async () => {
    const timers = fakeTimers()
    let finish = () => {}
    let runs = 0
    startIntervalRunner({
      task: () => {
        runs++
        return new Promise<void>((resolve) => (finish = resolve))
      },
      intervalMs: HOUR,
      onError: () => {},
      timers,
      runFirstTickNow: true,
    })

    expect(runs).toBe(1)
    await settle()
    expect(timers.pending).toBe(0) // the first tick and the next never overlap

    finish()
    await settle()
    expect(timers.scheduled).toEqual([HOUR])
    timers.runAll()
    await settle()
    expect(runs).toBe(2)
  })

  it("with runFirstTickNow, reports a failed first tick and schedules the next", async () => {
    const timers = fakeTimers()
    const reported: unknown[] = []
    startIntervalRunner({
      task: () => Promise.reject(new Error("connect ECONNREFUSED")),
      intervalMs: HOUR,
      onError: (error) => reported.push(error),
      timers,
      runFirstTickNow: true,
    })
    await settle()

    expect(reported.length).toBe(1)
    expect(timers.pending).toBe(1)
  })

  it("with runFirstTickNow, a stop during the first tick schedules nothing", async () => {
    const timers = fakeTimers()
    let finish = () => {}
    const stop = startIntervalRunner({
      task: () => new Promise<void>((resolve) => (finish = resolve)),
      intervalMs: HOUR,
      onError: () => {},
      timers,
      runFirstTickNow: true,
    })

    stop()
    finish()
    await settle()

    expect(timers.pending).toBe(0)
  })

  it("refuses an interval that is not positive or does not fit a timer", () => {
    for (const intervalMs of [0, -1, Number.NaN, Infinity, 2_147_483_648]) {
      expect(() =>
        startIntervalRunner({ task: () => {}, intervalMs, onError: () => {}, timers: fakeTimers() })
      ).toThrow(RangeError)
    }
  })

  it("accepts an interval of exactly 2 147 483 647 ms, the longest a timer takes", () => {
    const timers = fakeTimers()

    startIntervalRunner({ task: () => {}, intervalMs: 2_147_483_647, onError: () => {}, timers })

    expect(timers.scheduled).toEqual([2_147_483_647])
  })

  it("with tickTimeoutMs, reports a task that never settles and runs the next tick", async () => {
    const timers = fakeTimers()
    const reported: unknown[] = []
    let runs = 0
    startIntervalRunner({
      task: () => {
        runs++
        return new Promise(() => {})
      },
      intervalMs: HOUR,
      tickTimeoutMs: 60_000,
      onError: (error) => reported.push(error),
      timers,
    })

    timers.runAll()
    await settle()
    expect(runs).toBe(1)
    expect(timers.scheduled).toEqual([HOUR, 60_000])
    timers.runAll()
    await settle()
    expect((reported[0] as Error).message).toContain("did not settle within 60000 ms")
    timers.runAll()
    await settle()
    expect(runs).toBe(2)
  })

  it("with tickTimeoutMs, clears the timeout of a tick that settles in time", async () => {
    const timers = fakeTimers()
    const reported: unknown[] = []
    startIntervalRunner({
      task: () => {},
      intervalMs: HOUR,
      tickTimeoutMs: 60_000,
      onError: (error) => reported.push(error),
      timers,
    })

    timers.runAll()
    await settle()
    // Only the next tick is pending; the finished tick's timeout is gone.
    expect(timers.pending).toBe(1)
    expect(reported).toEqual([])
  })

  it("with tickTimeoutMs, an abandoned tick settling late keeps the next tick's timeout", async () => {
    const timers = fakeTimers()
    const reported: unknown[] = []
    const finishers: (() => void)[] = []
    startIntervalRunner({
      task: () => new Promise<void>((resolve) => finishers.push(resolve)),
      intervalMs: HOUR,
      tickTimeoutMs: 60_000,
      onError: (error) => reported.push(error),
      timers,
    })

    timers.runAll() // first tick starts
    await settle()
    timers.runAll() // its timeout fires; the next tick is scheduled
    await settle()
    timers.runAll() // second tick starts, with its own timeout
    await settle()
    finishers[0]() // the abandoned first tick settles late
    await settle()
    timers.runAll()
    await settle()

    expect(finishers.length).toBe(2)
    expect(reported.length).toBe(2)
  })

  it("stop clears the timeout of a running tick", async () => {
    const timers = fakeTimers()
    const stop = startIntervalRunner({
      task: () => new Promise(() => {}),
      intervalMs: HOUR,
      tickTimeoutMs: 60_000,
      onError: () => {},
      timers,
    })
    timers.runAll()
    await settle()
    stop()
    expect(timers.pending).toBe(0)
  })

  it("refuses a tickTimeoutMs that is not positive or does not fit a timer", () => {
    for (const tickTimeoutMs of [0, -1, Number.NaN, Infinity, 2_147_483_648]) {
      expect(() =>
        startIntervalRunner({
          task: () => {},
          intervalMs: HOUR,
          tickTimeoutMs,
          onError: () => {},
          timers: fakeTimers(),
        })
      ).toThrow(RangeError)
    }
  })
})
