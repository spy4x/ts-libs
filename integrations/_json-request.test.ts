import { assert, assertEquals } from "@std/assert"
import { cleanText, createJsonTransport, REDACTED, sendJson } from "./_json-request.ts"

const SECRET = "s3cr3t/TOKEN+value="

Deno.test("turns each run of control characters in provider text into one space", () => {
  assertEquals(cleanText("bad\u0000\u001b[31m\ntoken\u007fend\r\n", []), "bad [31m token end")
})

Deno.test("redacts a secret both as it is and URL-encoded", () => {
  const text = `echo ${SECRET} and ?token=${encodeURIComponent(SECRET)}`
  const clean = cleanText(text, [SECRET])
  assertEquals(clean, `echo ${REDACTED} and ?token=${REDACTED}`)
  assert(!clean.includes(encodeURIComponent(SECRET)))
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
