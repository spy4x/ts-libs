import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"
import { type ArkErrors, type } from "arktype"

import type { ApiResult } from "./api.ts"
import { updatedAtIdPageKey } from "../keyset-cursor.ts"
import { createOfflineFetch, INVALID_REPLY_CODE } from "./offline-fetch.ts"

type Send = <T>(path: string, init?: RequestInit) => Promise<ApiResult<T>>

/** A `send` that answers from a queue: a value is an answer, an `Error` is "no answer". */
function script(...steps: Array<ApiResult<unknown> | Error>): Send {
  return (() => {
    const step = steps.shift()
    if (step === undefined) throw new Error("script ran out")
    return step instanceof Error ? Promise.reject(step) : Promise.resolve(step)
  }) as Send
}

const ok = (data: unknown): ApiResult<unknown> => ({ ok: true, status: 200, data })
const refused = (status: number, code?: string): ApiResult<unknown> => ({
  ok: false,
  status,
  error: { status, message: "no", ...(code ? { code } : {}) },
})
const down = () => new TypeError("Failed to fetch")

/**
 * A rejection shaped like arktype's but built by no arktype copy, so `instanceof type.errors`
 * fails on it: what a schema from a second, differently loaded arktype returns.
 */
function foreignArkErrors(message: string): ArkErrors {
  const issue = { code: "predicate", path: [], problem: message, message }
  const errors = Object.assign([issue], {
    summary: message,
    flatByPath: { "": [issue] },
    throw: () => {
      throw new Error(message)
    },
  })
  if (errors instanceof type.errors) throw new Error("the fake must not be a real ArkErrors")
  return errors as unknown as ArkErrors
}

describe("createOfflineFetch", () => {
  it("reports offline and sets the flag when the request gets no answer", async () => {
    const api = createOfflineFetch({ send: script(down()) })

    const result = await api.fetch("/api/x")

    expect(result).toEqual({
      ok: false,
      status: 0,
      error: { status: 0, message: "The server did not answer" },
      offline: true,
    })
    expect(api.requestFailed).toBe(true)
  })

  it("clears the flag when a later request is answered", async () => {
    const api = createOfflineFetch({ send: script(down(), ok({ a: 1 })) })

    await api.fetch("/api/x")
    const result = await api.fetch("/api/x")

    expect(result).toEqual({ ok: true, status: 200, data: { a: 1 } })
    expect(api.requestFailed).toBe(false)
  })

  it("treats an error status as an answer: not offline, flag cleared", async () => {
    const api = createOfflineFetch({ send: script(down(), refused(503, "caldav_unreachable")) })

    await api.fetch("/api/x")
    const result = await api.fetch("/api/x")

    expect(result).toEqual({
      ok: false,
      status: 503,
      error: { status: 503, message: "no", code: "caldav_unreachable" },
      offline: false,
    })
    expect(api.requestFailed).toBe(false)
  })

  it("returns the parsed body when it matches the schema", async () => {
    const api = createOfflineFetch({ send: script(ok({ id: 3 })) })

    const result = await api.fetch("/api/x", {}, type({ id: "number" }))

    expect(result).toEqual({ ok: true, status: 200, data: { id: 3 } })
  })

  it("answers a schema mismatch as an error result, not as offline, and clears the flag", async () => {
    const api = createOfflineFetch({ send: script(down(), ok({ id: "three" })) })

    await api.fetch("/api/x")
    const result = await api.fetch("/api/x", {}, type({ id: "number" }))

    expect(result).toEqual({
      ok: false,
      status: 200,
      error: {
        status: 200,
        message: "The server sent an unusable reply",
        code: INVALID_REPLY_CODE,
      },
      offline: false,
    })
    expect(api.requestFailed).toBe(false)
  })

  it("answers a rejection from another arktype copy as an error result, not as data", async () => {
    const api = createOfflineFetch({ send: script(ok({ id: "three" })) })

    const result = await api.fetch("/api/x", {}, () => foreignArkErrors("id must be a number"))

    expect(result).toEqual({
      ok: false,
      status: 200,
      error: {
        status: 200,
        message: "The server sent an unusable reply",
        code: INVALID_REPLY_CODE,
      },
      offline: false,
    })
  })

  it("calls subscribers on change only, and not after unsubscribing", async () => {
    const api = createOfflineFetch({ send: script(ok(1), down(), down(), ok(2), down()) })
    const seen: boolean[] = []
    const stop = api.subscribe((failed) => seen.push(failed))

    await api.fetch("/a") // answered: still false
    await api.fetch("/a") // fails: true
    await api.fetch("/a") // fails again: no change
    await api.fetch("/a") // answered: false
    stop()
    await api.fetch("/a") // fails after unsubscribing

    expect(seen).toEqual([true, false])
    expect(api.requestFailed).toBe(true)
  })

  it("lets another transport set the flag through report", () => {
    const api = createOfflineFetch()
    const seen: boolean[] = []
    api.subscribe((failed) => seen.push(failed))

    api.report(true)
    api.report(true)
    api.report(false)

    expect(seen).toEqual([true, false])
  })

  it("rejects with the abort reason and leaves the flag alone when the caller aborts", async () => {
    const controller = new AbortController()
    controller.abort(new Error("stop"))
    const api = createOfflineFetch({ send: script(new DOMException("aborted", "AbortError")) })

    await expect(api.fetch("/api/x", { signal: controller.signal })).rejects.toThrow("stop")
    expect(api.requestFailed).toBe(false)
  })

  it("reports offline and sets the flag when the request times out", async () => {
    const api = createOfflineFetch({
      send: script(new DOMException("Signal timed out.", "TimeoutError")),
    })
    const seen: boolean[] = []
    api.subscribe((failed) => seen.push(failed))

    const result = await api.fetch("/api/x")

    expect(result).toEqual({
      ok: false,
      status: 0,
      error: { status: 0, message: "The server did not answer" },
      offline: true,
    })
    expect(api.requestFailed).toBe(true)
    expect(seen).toEqual([true])
  })

  it("settles offline after the timeout when the server never answers", async () => {
    const original = globalThis.fetch
    globalThis.fetch =
      ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          const signal = init?.signal
          // No signal means no timeout: never settle, so Deno fails the test as left pending.
          // A rejection here would read as "no answer" and pass the test by accident.
          if (!signal) return
          signal.addEventListener("abort", () => reject(signal.reason), { once: true })
        })) as typeof fetch
    try {
      const api = createOfflineFetch()
      const result = await api.fetch("/x", { timeoutMs: 20 })
      expect(result.ok === false && result.offline).toBe(true)
      expect(api.requestFailed).toBe(true)
    } finally {
      globalThis.fetch = original
    }
  })

  it("sends through apiFetch by default, so a rejecting fetch is offline", async () => {
    const original = globalThis.fetch
    globalThis.fetch = (() => Promise.reject(new TypeError("Failed to fetch"))) as typeof fetch
    try {
      const api = createOfflineFetch()
      const result = await api.fetch("/api/x")
      expect(result.ok === false && result.offline).toBe(true)
    } finally {
      globalThis.fetch = original
    }
  })

  it("reports offline and sets the flag when the reply is cut off mid-download", async () => {
    const original = globalThis.fetch
    globalThis.fetch = (() => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`[{"id":1},`))
          controller.error(new TypeError("connection dropped"))
        },
      })
      return Promise.resolve(new Response(body, { status: 200 }))
    }) as typeof fetch
    try {
      const api = createOfflineFetch()
      const result = await api.fetch("/api/x")
      expect(result).toEqual({
        ok: false,
        status: 0,
        error: { status: 0, message: "The server did not answer" },
        offline: true,
      })
      expect(api.requestFailed).toBe(true)
    } finally {
      globalThis.fetch = original
    }
  })

  it("returns the converted value, typed as the schema's output, not the raw body", async () => {
    const id = "6f1c1b5e-8d0e-4c53-9a43-0a3f3c8f9d11"
    const api = createOfflineFetch({
      send: script(
        ok({ updatedAt: "2026-01-02T03:04:05.678Z", id }),
        ok({ id: "42" }),
      ),
    })

    const page = await api.fetch("/a", {}, updatedAtIdPageKey)
    const numeric = await api.fetch("/b", {}, type({ id: "string.numeric.parse" }))

    if (!page.ok || !numeric.ok) throw new Error("expected both to succeed")
    // These two assignments fail type-checking when `data` is typed as the schema's input.
    const when: Date = page.data.updatedAt
    const count: number = numeric.data.id
    expect(when).toEqual(new Date("2026-01-02T03:04:05.678Z"))
    expect(count).toBe(42)
  })

  it("hands the path and the request options to the sender", async () => {
    const seen: Array<{ path: string; init: RequestInit | undefined }> = []
    const send = ((path: string, init?: RequestInit) => {
      seen.push({ path, init })
      return Promise.resolve(ok(null))
    }) as Send
    const signal = new AbortController().signal
    const api = createOfflineFetch({ send })

    await api.fetch("/api/x", { method: "POST", body: `{"a":1}`, signal, timeoutMs: 20 })

    expect(seen).toEqual([{
      path: "/api/x",
      init: { method: "POST", body: `{"a":1}`, signal, timeoutMs: 20 },
    }])
  })
})
