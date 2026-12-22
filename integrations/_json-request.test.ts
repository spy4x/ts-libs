import { assert, assertEquals, assertStringIncludes } from "@std/assert"
import {
  cleanText,
  createJsonTransport,
  type JsonRequest,
  PUBLIC_READ,
  REDACTED,
  sendJson,
} from "./_json-request.ts"

const SECRET = "s3cr3t/TOKEN+value="

const READ: JsonRequest = {
  ...PUBLIC_READ,
  service: "test",
  url: "https://api.example.com/x",
  headers: new Headers(),
  maxBytes: 16,
}

/** A transport whose fetch answers `respond()` and counts calls. */
const transportFor = (respond: () => Response) => {
  let calls = 0
  const transport = createJsonTransport({
    fetch: (() => (calls++, Promise.resolve(respond()))) as typeof fetch,
    sleep: () => Promise.resolve(),
  })
  if (typeof transport === "string") throw new Error(transport)
  return { transport, calls: () => calls }
}

Deno.test("fails an answer over the byte cap without retrying it", async () => {
  const { transport, calls } = transportFor(() => new Response(JSON.stringify("x".repeat(64))))
  const result = await sendJson(transport, READ)
  assertEquals(result.ok, false)
  assertStringIncludes(result.ok ? "" : result.message, "test answer unreadable (")
  assertEquals(calls(), 1)
})

Deno.test("reads an answer under the byte cap", async () => {
  const { transport } = transportFor(() => new Response(`{"a":1}`))
  const result = await sendJson(transport, READ)
  assertEquals(result.ok ? result.body : result.message, { a: 1 })
})

Deno.test("a public read keeps provider text out of the message and adds the hint", async () => {
  const { transport } = transportFor(() =>
    new Response(`{"error":"echo ${SECRET}"}`, { status: 403 })
  )
  const result = await sendJson(transport, { ...READ, hints: { 403: "no access" } })
  assertEquals(result.ok ? "" : result.message, "test answered HTTP 403: no access")
})

Deno.test("replaces a secret with the request's own marker", async () => {
  const { transport } = transportFor(() =>
    new Response(`{"error":"bad ${SECRET}"}`, { status: 401 })
  )
  const result = await sendJson(transport, {
    ...READ,
    secrets: [SECRET],
    redactAs: "<REDACTED:API_KEY>",
    detail: undefined,
  })
  assertEquals(result.ok ? "" : result.message, "test answered HTTP 401: bad <REDACTED:API_KEY>")
})

Deno.test("turns each run of control characters in provider text into one space", () => {
  assertEquals(cleanText("bad\u0000\u001b[31m\ntoken\u007fend\r\n", []), "bad [31m token end")
})

Deno.test("redacts a secret both as it is and URL-encoded", () => {
  const text = `echo ${SECRET} and ?token=${encodeURIComponent(SECRET)}`
  const clean = cleanText(text, [SECRET])
  assertEquals(clean, `echo ${REDACTED} and ?token=${REDACTED}`)
  assert(!clean.includes(encodeURIComponent(SECRET)))
})

Deno.test("redacts a secret form-encoded and with lower-case escapes", () => {
  const secret = "a b~c/d"
  // How a form body, and a server that writes its escapes in lower case, echo it.
  const text = "form a+b%7Ec%2Fd lower a%20b~c%2fd url a%20b~c%2Fd"
  assertEquals(cleanText(text, [secret]), `form ${REDACTED} lower ${REDACTED} url ${REDACTED}`)
})

Deno.test("redacts a secret whose escapes mix upper and lower case", () => {
  const secret = "a b~c/d:e"
  const text = "mixed a%20b~c%2fd%3Ae form a+b%7ec%2Fd%3ae"
  assertEquals(cleanText(text, [secret]), `mixed ${REDACTED} form ${REDACTED}`)
})

Deno.test("keeps the case of a secret's letters when it redacts", () => {
  assertEquals(cleanText("Ab%2Fc ab%2fc", ["ab/c"]), `Ab%2Fc ${REDACTED}`)
})

Deno.test("refuses a clock that is not a function when the transport is built", () => {
  const options = { clock: 42 } as unknown as Parameters<typeof createJsonTransport>[0]
  assertEquals(createJsonTransport(options), "invalid options: clock must be a function")
})

Deno.test("waits a Retry-After above 30 s as 30 s", async () => {
  const waits: number[] = []
  const transport = createJsonTransport({
    fetch: (() =>
      Promise.resolve(
        new Response("{}", { status: 429, headers: { "Retry-After": "120" } }),
      )) as typeof fetch,
    sleep: (ms) => (waits.push(ms), Promise.resolve()),
  })
  if (typeof transport === "string") throw new Error(transport)
  await sendJson(transport, {
    service: "test",
    method: "GET",
    url: "https://api.example.com/x",
    headers: new Headers(),
    maxBytes: 1024,
    idempotent: true,
    secrets: [],
  })
  assertEquals(waits, [30_000, 30_000])
})
