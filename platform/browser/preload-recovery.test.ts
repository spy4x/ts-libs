import { expect } from "@std/expect"
import { installPreloadRecovery } from "./preload-recovery.ts"

/** A tab records marker writes and reloads in order, even across listener installs. */
class Tab extends EventTarget {
  actions: string[] = []
  navigator = { onLine: true }
  location = { reload: () => this.actions.push("reload") }
  data = new Map<string, string>()
  failure?: "getter" | "read" | "write"

  get sessionStorage() {
    if (this.failure === "getter") throw new Error("blocked")
    return {
      getItem: (key: string) => {
        if (this.failure === "read") throw new Error("unreadable")
        return this.data.get(key) ?? null
      },
      setItem: (key: string, value: string) => {
        if (this.failure === "write") throw new Error("full")
        this.data.set(key, value)
        this.actions.push(`${key}=${value}`)
      },
    }
  }

  fail() {
    const event = new Event("vite:preloadError", { cancelable: true })
    let accessed = false
    Object.defineProperty(event, "payload", { get: () => accessed = true })
    this.dispatchEvent(event)
    expect(accessed).toBe(false)
    expect(event.defaultPrevented).toBe(false)
  }
}

const recovery = ["spy4x:preload-recovery=1", "reload"]

Deno.test("a safe online tab marks the retry before reloading and leaves the error observable", () => {
  const tab = new Tab()
  installPreloadRecovery(() => true, tab)
  tab.fail()
  expect(tab.actions).toEqual(recovery)
})

Deno.test("a duplicate failure cannot reload twice", () => {
  const tab = new Tab()
  installPreloadRecovery(() => true, tab)
  tab.fail()
  tab.fail()
  expect(tab.actions).toEqual(recovery)
})

Deno.test("a new page in the same tab respects the previous retry", () => {
  const first = new Tab()
  installPreloadRecovery(() => true, first)
  first.fail()
  const next = new Tab()
  next.data = first.data
  installPreloadRecovery(() => true, next)
  next.fail()
  expect(next.actions).toEqual([])
})

for (const reason of ["unsafe", "offline"]) {
  Deno.test(`an ${reason} page keeps the retry for a later failure`, () => {
    const tab = new Tab()
    let safe = reason !== "unsafe"
    tab.navigator.onLine = reason !== "offline"
    installPreloadRecovery(() => safe, tab)
    tab.fail()
    expect(tab.actions).toEqual([])
    safe = tab.navigator.onLine = true
    tab.fail()
    expect(tab.actions).toEqual(recovery)
  })
}

for (const failure of ["getter", "read", "write"] as const) {
  Deno.test(`a storage ${failure} error prevents reload`, () => {
    const tab = new Tab()
    tab.failure = failure
    installPreloadRecovery(() => true, tab)
    tab.fail()
    expect(tab.actions).toEqual([])
  })
}

Deno.test("disposing stops recovery", () => {
  const tab = new Tab()
  const dispose = installPreloadRecovery(() => true, tab)
  dispose()
  tab.fail()
  expect(tab.actions).toEqual([])
})

Deno.test("ordinary errors do not trigger recovery", () => {
  const tab = new Tab()
  installPreloadRecovery(() => true, tab)
  tab.dispatchEvent(new Event("error"))
  expect(tab.actions).toEqual([])
})
