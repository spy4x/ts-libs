import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"

import type { OsSignal } from "./process.ts"
import { shutdownSignal, ShutdownSignalError } from "./shutdown-signal.ts"

/** An in-memory stand-in for a runtime's `addSignalListener` and `removeSignalListener`. */
function fakeSignals(options: { refuse?: OsSignal; stuck?: OsSignal } = {}) {
  const listeners = new Map<OsSignal, Set<() => void>>()
  return {
    addSignalListener(signal: OsSignal, handler: () => void) {
      if (signal === options.refuse) throw new TypeError(`${signal} is not supported`)
      const set = listeners.get(signal) ?? new Set()
      set.add(handler)
      listeners.set(signal, set)
    },
    removeSignalListener(signal: OsSignal, handler: () => void) {
      if (signal === options.stuck) throw new Error(`cannot remove ${signal}`)
      listeners.get(signal)?.delete(handler)
    },
    /** Deliver `signal` to every listener registered for it now. */
    fire(signal: OsSignal) {
      for (const handler of [...(listeners.get(signal) ?? [])]) handler()
    },
    /** How many listeners are registered for `signal`. */
    countFor(signal: OsSignal): number {
      return listeners.get(signal)?.size ?? 0
    },
    /** How many listeners are registered across every signal. */
    count(): number {
      let total = 0
      for (const set of listeners.values()) total += set.size
      return total
    },
    listening(): OsSignal[] {
      return [...listeners].filter(([, set]) => set.size > 0).map(([signal]) => signal)
    },
  }
}

describe("shutdownSignal", () => {
  it("listens for SIGINT and SIGTERM by default", () => {
    const fake = fakeSignals()
    shutdownSignal(fake)
    expect(fake.listening()).toEqual(["SIGINT", "SIGTERM"])
  })

  it("aborts once on the first signal", () => {
    const fake = fakeSignals()
    const signal = shutdownSignal(fake)
    let aborts = 0
    signal.addEventListener("abort", () => aborts++)
    expect(signal.aborted).toBe(false)
    fake.fire("SIGTERM")
    expect(signal.aborted).toBe(true)
    expect(aborts).toBe(1)
  })

  it("ignores a second signal after the first", () => {
    const fake = fakeSignals()
    const signal = shutdownSignal(fake)
    let aborts = 0
    signal.addEventListener("abort", () => aborts++)
    fake.fire("SIGINT")
    const reason = signal.reason
    fake.fire("SIGTERM")
    fake.fire("SIGINT")
    expect(aborts).toBe(1)
    expect(signal.reason).toBe(reason)
  })

  it("removes every listener on the first signal", () => {
    const fake = fakeSignals()
    shutdownSignal(fake)
    expect(fake.count()).toBe(2)
    fake.fire("SIGINT")
    expect(fake.count()).toBe(0)
  })

  it("listens only for a custom signal list", () => {
    const fake = fakeSignals()
    const signal = shutdownSignal({ ...fake, signals: ["SIGHUP"] })
    expect(fake.listening()).toEqual(["SIGHUP"])
    fake.fire("SIGINT")
    expect(signal.aborted).toBe(false)
    fake.fire("SIGHUP")
    expect(signal.aborted).toBe(true)
  })

  it("names the signal that fired in the abort reason", () => {
    const fake = fakeSignals()
    const signal = shutdownSignal(fake)
    fake.fire("SIGTERM")
    expect(signal.reason).toBeInstanceOf(ShutdownSignalError)
    expect(signal.reason.signal).toBe("SIGTERM")
    expect(signal.reason.message).toBe("Received SIGTERM")
  })

  it("removes every listener and takes the parent's reason when the parent aborts first", () => {
    const fake = fakeSignals()
    const parent = new AbortController()
    const signal = shutdownSignal({ ...fake, signal: parent.signal })
    parent.abort("done")
    expect(signal.aborted).toBe(true)
    expect(signal.reason).toBe("done")
    expect(fake.count()).toBe(0)
  })

  it("adds no listener when the parent is already aborted", () => {
    const fake = fakeSignals()
    const parent = new AbortController()
    parent.abort("early")
    const signal = shutdownSignal({ ...fake, signal: parent.signal })
    expect(signal.reason).toBe("early")
    expect(fake.count()).toBe(0)
  })

  it("removes the listeners it added when registering a later signal throws", () => {
    const fake = fakeSignals({ refuse: "SIGTERM" })
    expect(() => shutdownSignal(fake)).toThrow(TypeError)
    expect(fake.count()).toBe(0)
  })

  it("registers a signal listed twice only once", () => {
    const fake = fakeSignals()
    shutdownSignal({ ...fake, signals: ["SIGINT", "SIGINT"] })
    expect(fake.countFor("SIGINT")).toBe(1)
  })

  it("stops following the parent once a signal has fired", () => {
    const fake = fakeSignals()
    let parentListeners = 0
    const tracked = {
      aborted: false,
      reason: undefined,
      addEventListener: () => parentListeners++,
      removeEventListener: () => parentListeners--,
    } as unknown as AbortSignal
    shutdownSignal({ ...fake, signal: tracked })
    expect(parentListeners).toBe(1)
    fake.fire("SIGINT")
    expect(parentListeners).toBe(0)
  })

  it("still aborts and removes the other listeners when one removal throws", () => {
    const fake = fakeSignals({ stuck: "SIGINT" })
    const reported: unknown[] = []
    const signal = shutdownSignal({
      ...fake,
      signals: ["SIGINT", "SIGTERM", "SIGHUP"],
      onError: (error) => reported.push(error),
    })
    expect(() => fake.fire("SIGTERM")).not.toThrow()
    expect(reported.map((error) => (error as Error).message)).toEqual(["cannot remove SIGINT"])
    expect(signal.aborted).toBe(true)
    expect(signal.reason.signal).toBe("SIGTERM")
    expect(fake.countFor("SIGTERM")).toBe(0)
    expect(fake.countFor("SIGHUP")).toBe(0)
  })

  it("throws the registration error and reports a rollback removal that also throws", () => {
    const fake = fakeSignals({ stuck: "SIGINT", refuse: "SIGHUP" })
    const reported: unknown[] = []
    const onError = (error: unknown) => reported.push(error)
    expect(() => shutdownSignal({ ...fake, signals: ["SIGINT", "SIGTERM", "SIGHUP"], onError }))
      .toThrow("SIGHUP is not supported")
    expect(fake.countFor("SIGTERM")).toBe(0)
    expect(reported.map((error) => (error as Error).message)).toEqual(["cannot remove SIGINT"])
  })
})

/**
 * Runs `fn` with the named globals replaced, `undefined` removing one, and restores every one
 * before returning, even when `fn` throws.
 */
function withGlobals<T>(globals: Record<string, unknown>, fn: () => T): T {
  const saved = Object.keys(globals).map((name) =>
    [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  )
  for (const [name, value] of Object.entries(globals)) {
    if (value === undefined) delete (globalThis as Record<string, unknown>)[name]
    else Object.defineProperty(globalThis, name, { value, configurable: true })
  }
  try {
    return fn()
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    }
  }
}

describe("shutdownSignal without injected listeners", () => {
  it("listens through Deno.addSignalListener on Deno", () => {
    const fake = fakeSignals()
    const Deno = {
      addSignalListener: fake.addSignalListener,
      removeSignalListener: fake.removeSignalListener,
    }
    withGlobals({ Deno, process: { on: () => {}, off: () => {} } }, () => {
      const signal = shutdownSignal()
      expect(fake.listening()).toEqual(["SIGINT", "SIGTERM"])
      fake.fire("SIGTERM")
      expect(signal.aborted).toBe(true)
      expect(fake.count()).toBe(0)
    })
  })

  it("listens through process.on on a runtime without Deno, as Node and Bun are", () => {
    const fake = fakeSignals()
    const process = { on: fake.addSignalListener, off: fake.removeSignalListener }
    withGlobals({ Deno: undefined, process }, () => {
      const signal = shutdownSignal()
      expect(fake.listening()).toEqual(["SIGINT", "SIGTERM"])
      fake.fire("SIGINT")
      expect(signal.aborted).toBe(true)
      expect(fake.count()).toBe(0)
    })
  })
})
