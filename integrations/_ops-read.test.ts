import { assert, assertEquals, assertStringIncludes } from "@std/assert"
import { opsGet } from "./_ops-read.ts"
import { json, noSleep, stub } from "./fixtures/ops-stub.ts"

const PASSWORD = "s3cret-pass word"

Deno.test("sends a user name and password as HTTP Basic auth", async () => {
  const { calls, fetcher } = stub(() => json({}))
  const read = await opsGet({
    service: "test",
    options: { baseUrl: "https://logs.example.com", fetch: fetcher },
    auth: { username: "reader", password: PASSWORD },
    path: "/x",
    maxBytes: 1024,
  })
  assertEquals(read, { ok: true, body: {} })
  assertEquals(calls[0].headers.get("authorization"), `Basic ${btoa(`reader:${PASSWORD}`)}`)
  assertEquals(calls[0].redirect, "manual")
})

Deno.test("keeps the base path and drops a trailing slash", async () => {
  const { calls, fetcher } = stub(() => json({}))
  await opsGet({
    service: "test",
    options: { baseUrl: "http://vm:8481/select/0/prometheus/", fetch: fetcher },
    auth: undefined,
    path: "/api/v1/query",
    query: { query: "up", field: ["a", "b"] },
    maxBytes: 1024,
  })
  assertEquals(
    calls[0].url.href,
    "http://vm:8481/select/0/prometheus/api/v1/query?query=up&field=a&field=b",
  )
  assertEquals(calls[0].headers.get("authorization"), null)
})

Deno.test("refuses a base address with credentials, a query or another scheme", async () => {
  const { calls, fetcher } = stub(() => json({}))
  for (
    const baseUrl of ["https://u:p@x.example", "https://x.example/?a=1", "ftp://x.example", ""]
  ) {
    const read = await opsGet({
      service: "test",
      options: { baseUrl, fetch: fetcher },
      auth: undefined,
      path: "/x",
      maxBytes: 1024,
    })
    assert(!read.ok)
    assertStringIncludes(read.error, "baseUrl")
  }
  assertEquals(calls.length, 0)
})

Deno.test("never puts the password or its Basic encoding in an error", async () => {
  const encoded = btoa(`reader:${PASSWORD}`)
  const { fetcher } = stub(() => json({ error: `bad ${PASSWORD} in Basic ${encoded}` }, 401))
  const read = await opsGet({
    service: "test",
    options: { baseUrl: "https://logs.example.com", fetch: fetcher },
    auth: { username: "reader", password: PASSWORD },
    path: "/x",
    maxBytes: 1024,
  })
  assert(!read.ok)
  assertEquals(read.error, "test answered HTTP 401: bad <REDACTED:TOKEN> in Basic <REDACTED:TOKEN>")
})

Deno.test("refuses a redirect instead of following it with the credentials", async () => {
  const { calls, fetcher } = stub(() =>
    new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } })
  )
  const read = await opsGet({
    service: "test",
    options: { baseUrl: "https://logs.example.com", fetch: fetcher, sleep: noSleep },
    auth: { token: "tok" },
    path: "/x",
    maxBytes: 1024,
  })
  assertEquals(read, { ok: false, error: "test answered with a redirect (302)" })
  assertEquals(calls.length, 1)
})

Deno.test("retries a 5xx, since every read is safe to repeat", async () => {
  const { calls, fetcher } = stub((n) => n === 1 ? json({}, 503) : json({ fine: true }))
  const read = await opsGet({
    service: "test",
    options: { baseUrl: "https://logs.example.com", fetch: fetcher, sleep: noSleep },
    auth: undefined,
    path: "/x",
    maxBytes: 1024,
  })
  assertEquals(read, { ok: true, body: { fine: true } })
  assertEquals(calls.length, 2)
})

Deno.test("reads a text answer as a string when asked", async () => {
  const { fetcher } = stub(() => new Response('{"a":1}\n{"a":2}\n'))
  const read = await opsGet({
    service: "test",
    options: { baseUrl: "https://logs.example.com", fetch: fetcher },
    auth: undefined,
    path: "/x",
    maxBytes: 1024,
    as: "text",
  })
  assertEquals(read, { ok: true, body: '{"a":1}\n{"a":2}\n' })
})
