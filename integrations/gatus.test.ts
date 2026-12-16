import { assert, assertEquals } from "@std/assert"
import { readGatusStatuses } from "./gatus.ts"
import { json, recorded, stub } from "./fixtures/ops-stub.ts"

const BASE = "https://status.example.com"

Deno.test("reads every endpoint with its recent checks, durations in milliseconds", async () => {
  const { calls, fetcher } = stub(() => recorded("gatus/statuses.json"))
  const read = await readGatusStatuses({ baseUrl: BASE, fetch: fetcher })
  assertEquals(read, {
    success: true,
    output: [
      {
        key: "core_api",
        name: "api",
        group: "core",
        results: [
          { success: true, timestamp: "2024-01-01T00:00:00.000Z", durationMs: 123.456789 },
          { success: false, timestamp: "2024-01-01T00:01:00.500Z", durationMs: 2 },
        ],
      },
      { key: "_site", name: "site", group: "", results: [] },
    ],
    error: "",
  })
  assertEquals(calls[0].url.href, `${BASE}/api/v1/endpoints/statuses`)
  assertEquals(calls[0].headers.get("authorization"), null)
})

Deno.test("fails on a result without a timestamp", async () => {
  const { fetcher } = stub(() =>
    json([{ key: "k", results: [{ success: true, timestamp: "never", duration: 1 }] }])
  )
  const read = await readGatusStatuses({ baseUrl: BASE, fetch: fetcher })
  assertEquals(read, {
    success: false,
    output: null,
    error: "gatus result of k has no valid timestamp",
  })
})

Deno.test("fails on an answer that is no list of statuses", async () => {
  const { fetcher } = stub(() => json({ statuses: [] }))
  const read = await readGatusStatuses({ baseUrl: BASE, fetch: fetcher })
  assertEquals(read, {
    success: false,
    output: null,
    error: "gatus answer is not a list of statuses",
  })
})

Deno.test("never puts the Gatus password in an error", async () => {
  const password = "gatus-pass-0123456789"
  const { calls, fetcher } = stub(() => json({ error: `wrong password ${password}` }, 401))
  const read = await readGatusStatuses({
    baseUrl: BASE,
    auth: { username: "ops", password },
    fetch: fetcher,
  })
  assert(!read.success)
  assert(calls[0].headers.get("authorization")?.startsWith("Basic "))
  assertEquals(read.error, "gatus answered HTTP 401: wrong password <REDACTED:TOKEN>")
})

Deno.test("cleans the endpoint key it quotes in an error", async () => {
  const key = `k\r\nfake log line${"x".repeat(500)}`
  const { fetcher } = stub(() =>
    json([{ key, results: [{ success: true, timestamp: "never", duration: 1 }] }])
  )
  const read = await readGatusStatuses({ baseUrl: BASE, fetch: fetcher })
  assert(!read.success)
  assert(!/\p{Cc}/u.test(read.error), read.error)
  assert(read.error.length < 300, read.error)
  assert(read.error.startsWith("gatus result of k fake log line"), read.error)
})
