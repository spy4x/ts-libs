import { assertEquals, assertStringIncludes } from "@std/assert"
import { createReadTransport, getJson, type ReadRequest } from "./_read.ts"

const REQUEST: ReadRequest = {
  service: "test",
  url: "https://api.example.com/x",
  headers: new Headers(),
  maxBytes: 16,
}

/** A transport whose fetch answers `respond()` and counts calls, and whose sleeps are recorded. */
const transportFor = (respond: () => Response) => {
  const waits: number[] = []
  let calls = 0
  const transport = createReadTransport({
    fetch: (() => (calls++, Promise.resolve(respond()))) as typeof fetch,
    sleep: (ms) => (waits.push(ms), Promise.resolve()),
  })
  if (typeof transport === "string") throw new Error(transport)
  return { transport, waits, calls: () => calls }
}

Deno.test("fails an answer over the byte cap without retrying it", async () => {
  const { transport, calls } = transportFor(() => new Response(JSON.stringify("x".repeat(64))))
  const result = await getJson(transport, REQUEST)
  assertEquals(result.ok, false)
  assertStringIncludes(result.ok ? "" : result.message, "test answer unreadable (")
  assertEquals(calls(), 1)
})

Deno.test("reads an answer under the byte cap", async () => {
  const { transport } = transportFor(() => new Response(`{"a":1}`))
  assertEquals(await getJson(transport, REQUEST), { ok: true, body: { a: 1 } })
})

Deno.test("waits a Retry-After above 30 s as 30 s", async () => {
  const { transport, waits } = transportFor(() =>
    new Response(null, { status: 429, headers: { "Retry-After": "120" } })
  )
  await getJson(transport, REQUEST)
  assertEquals(waits, [30_000, 30_000])
})
