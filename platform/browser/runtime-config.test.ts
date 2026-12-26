import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { type } from "arktype"
import { withProperties } from "@integration-testing"
import { loadRuntimeConfig } from "./runtime-config.ts"

const schema = type({ "env?": "string", "dsn?": "string" }).onUndeclaredKey("delete")

function serving(body: string, status = 200) {
  const urls: string[] = []
  const inits: (RequestInit | undefined)[] = []
  const fetcher = ((url: string, init?: RequestInit) => {
    urls.push(url)
    inits.push(init)
    return Promise.resolve(new Response(body, { status }))
  }) as unknown as typeof fetch
  return { fetcher, urls, inits }
}

/** Runs `run` with `console.warn` captured, so a fallback's warning is checked, not printed. */
async function warned<T>(run: () => Promise<T>): Promise<{ result: T; warnings: unknown[][] }> {
  const original = console.warn
  const warnings: unknown[][] = []
  console.warn = (...args: unknown[]) => void warnings.push(args)
  try {
    return { result: await run(), warnings }
  } finally {
    console.warn = original
  }
}

describe("loadRuntimeConfig", () => {
  it("returns the file's values, read from /config.json by default", async () => {
    const { fetcher, urls } = serving(`{"env":"stag","dsn":"https://k@t.example/1"}`)

    const config = await loadRuntimeConfig(schema, { fetcher, defaults: {} })

    expect(config).toEqual({ env: "stag", dsn: "https://k@t.example/1" })
    expect(urls).toEqual(["/config.json"])
  })

  it("reads the address the caller names", async () => {
    const { fetcher, urls } = serving(`{}`)

    await loadRuntimeConfig(schema, { url: "/app/settings.json", fetcher, defaults: {} })

    expect(urls).toEqual(["/app/settings.json"])
  })

  it("asks the network, not the browser's HTTP cache", async () => {
    const { fetcher, inits } = serving(`{}`)

    await loadRuntimeConfig(schema, { fetcher, defaults: {} })

    expect(inits[0]?.cache).toBe("no-store")
  })

  it("uses the global fetch when the caller passes none", async () => {
    const { fetcher, urls } = serving(`{"env":"prod"}`)
    await withProperties(globalThis, { fetch: fetcher }, async () => {
      expect(await loadRuntimeConfig(schema, { defaults: {} })).toEqual({ env: "prod" })
      expect(urls).toEqual(["/config.json"])
    })
  })

  it("drops keys a deleting schema does not name", async () => {
    const { fetcher } = serving(`{"env":"prod","secret":"x"}`)

    expect(await loadRuntimeConfig(schema, { fetcher, defaults: {} })).toEqual({ env: "prod" })
  })

  it("returns the defaults and warns once for a status other than 2xx", async () => {
    const { fetcher } = serving(`{"env":"prod"}`, 404)

    const { result, warnings } = await warned(() =>
      loadRuntimeConfig(schema, { fetcher, defaults: { env: "dev" } })
    )

    expect(result).toEqual({ env: "dev" })
    expect(warnings.length).toBe(1)
  })

  it("returns the defaults and warns once for a body that is not JSON", async () => {
    const { fetcher } = serving(`<html>`)

    const { result, warnings } = await warned(() =>
      loadRuntimeConfig(schema, { fetcher, defaults: { env: "dev" } })
    )

    expect(result).toEqual({ env: "dev" })
    expect(warnings.length).toBe(1)
  })

  it("returns the defaults and warns once for a file the schema rejects", async () => {
    const { fetcher } = serving(`{"env":5}`)

    const { result, warnings } = await warned(() =>
      loadRuntimeConfig(schema, { fetcher, defaults: { env: "dev" } })
    )

    expect(result).toEqual({ env: "dev" })
    expect(warnings.length).toBe(1)
  })

  it("returns the defaults and warns once when the network fails", async () => {
    const fetcher = (() => Promise.reject(new TypeError("offline"))) as unknown as typeof fetch

    const { result, warnings } = await warned(() =>
      loadRuntimeConfig(schema, { fetcher, defaults: { env: "dev" } })
    )

    expect(result).toEqual({ env: "dev" })
    expect(warnings.length).toBe(1)
  })

  it("falls back only when a required key is missing", async () => {
    const strict = type({ apiUrl: "string" })

    const ok = await loadRuntimeConfig(strict, {
      fetcher: serving(`{"apiUrl":"https://api.example"}`).fetcher,
      defaults: { apiUrl: "http://localhost" },
    })
    const { result: missing } = await warned(() =>
      loadRuntimeConfig(strict, {
        fetcher: serving(`{}`).fetcher,
        defaults: { apiUrl: "http://localhost" },
      })
    )

    expect(ok.apiUrl).toBe("https://api.example")
    expect(missing.apiUrl).toBe("http://localhost")
  })

  it("keeps keys a plain schema does not name, as arktype does by default", async () => {
    const plain = type({ "env?": "string" })
    const { fetcher } = serving(`{"env":"prod","extra":"x"}`)

    expect(await loadRuntimeConfig(plain, { fetcher, defaults: {} })).toEqual({
      env: "prod",
      extra: "x",
    })
  })

  it("returns the defaults for a body that is an array", async () => {
    const { fetcher } = serving(`[1]`)

    const { result, warnings } = await warned(() =>
      loadRuntimeConfig(schema, { fetcher, defaults: { env: "dev" } })
    )

    expect(result).toEqual({ env: "dev" })
    expect(warnings.length).toBe(1)
  })

  it("aborts a hanging request after timeoutMs and returns defaults", async () => {
    let seenSignal: AbortSignal | null | undefined
    const fetcher = ((_url: string, init?: RequestInit) => {
      seenSignal = init?.signal
      if (init?.signal?.aborted) return Promise.reject(init.signal.reason)
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
      })
    }) as unknown as typeof fetch

    let timer: ReturnType<typeof setTimeout> | undefined
    const outcome = await warned(() =>
      Promise.race([
        loadRuntimeConfig(schema, { fetcher, timeoutMs: 10, defaults: { env: "dev" } }),
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve("timed-out-in-test"), 1_000)
        }),
      ]).finally(() => clearTimeout(timer))
    )

    expect(seenSignal).toBeDefined()
    expect(outcome.result).toEqual({ env: "dev" })
    expect(outcome.warnings.length).toBe(1)
  })

  it("uses the default timeout when timeoutMs is omitted", async () => {
    const { fetcher, inits } = serving(`{"env":"prod"}`)
    const original = AbortSignal.timeout
    const timeouts: number[] = []
    AbortSignal.timeout = (ms: number) => {
      timeouts.push(ms)
      return original.call(AbortSignal, ms)
    }
    try {
      const config = await loadRuntimeConfig(schema, { fetcher, defaults: {} })
      expect(config).toEqual({ env: "prod" })
      expect(inits[0]?.signal).toBeDefined()
      expect(timeouts).toEqual([5_000])
    } finally {
      AbortSignal.timeout = original
    }
  })
})
