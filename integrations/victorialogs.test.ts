import { assert, assertEquals, assertStringIncludes } from "@std/assert"
import { countVictoriaLogsHits, queryVictoriaLogs } from "./victorialogs.ts"
import { json, recorded, stub } from "./fixtures/ops-stub.ts"

const BASE = "https://logs.example.com"
const START = Date.UTC(2024, 0, 1)
const END = Date.UTC(2024, 0, 2, 12)
const TOKEN = "vl_tok_0123456789abcdef"

Deno.test("reads the matching log entries from JSON lines", async () => {
  const { calls, fetcher } = stub(() =>
    recorded("victorialogs/query.ndjson", "application/x-ndjson")
  )
  const read = await queryVictoriaLogs({
    baseUrl: BASE,
    query: "error",
    start: START,
    end: END,
    fetch: fetcher,
  })
  assertEquals(read, {
    success: true,
    output: [
      {
        time: "2023-01-01T13:32:13Z",
        message: "error: disconnect from 192.0.2.22: Auth fail [preauth]",
        fields: { _stream: "{}" },
      },
      {
        time: "2023-01-01T13:32:14.123456789Z",
        message: "GET /api/notes 500",
        fields: { _stream: '{service="api"}', level: "error", service: "api" },
      },
      {
        time: "2023-01-01T13:32:15Z",
        message: "",
        fields: { _stream: '{service="worker"}', level: "warn" },
      },
    ],
    error: "",
  })
  assertEquals(calls[0].url.pathname, "/select/logsql/query")
  assertEquals(Object.fromEntries(calls[0].url.searchParams), {
    query: "error",
    start: "2024-01-01T00:00:00.000Z",
    end: "2024-01-02T12:00:00.000Z",
    limit: "1000",
  })
})

Deno.test("fails on an entry without _time or with a value that is no string", async () => {
  for (const line of ['{"_msg":"no time"}', '{"_time":"2024-01-01T00:00:00Z","n":1}', "not json"]) {
    const { fetcher } = stub(() => new Response(`${line}\n`))
    const read = await queryVictoriaLogs({
      baseUrl: BASE,
      query: "*",
      start: START,
      end: END,
      fetch: fetcher,
    })
    assert(!read.success, line)
    assertStringIncludes(read.error, "victorialogs")
  }
})

Deno.test("refuses an empty query, a reversed range or a bad limit, sending nothing", async () => {
  const { calls, fetcher } = stub(() => new Response(""))
  const bad = [
    { query: " ", start: START, end: END },
    { query: "*", start: END, end: START },
    // `end` is exclusive, so a range that ends where it starts is empty.
    { query: "*", start: START, end: START },
    { query: "*", start: NaN, end: END },
    { query: "*", start: START, end: END, limit: 0 },
    { query: "*", start: START, end: END, limit: 10_001 },
  ]
  for (const options of bad) {
    const read = await queryVictoriaLogs({ baseUrl: BASE, fetch: fetcher, ...options })
    assert(!read.success)
    assertStringIncludes(read.error, "invalid options")
  }
  assertEquals(calls.length, 0)
})

Deno.test("counts hits per value of a field, most first, summing every bucket", async () => {
  const { calls, fetcher } = stub(() => recorded("victorialogs/hits-by-level.json"))
  const read = await countVictoriaLogsHits({
    baseUrl: BASE,
    query: "*",
    field: "level",
    start: START,
    end: END,
    fetch: fetcher,
  })
  assertEquals(read, {
    success: true,
    output: [{ value: "info", hits: 5000 }, { value: "error", hits: 15 }, { value: "", hits: 2 }],
    error: "",
  })
  assertEquals(calls[0].url.pathname, "/select/logsql/hits")
  assertEquals(calls[0].url.searchParams.get("field"), "level")
  assertEquals(calls[0].url.searchParams.get("step"), "129600s")
})

Deno.test("fails on a hits answer of another shape", async () => {
  const { fetcher } = stub(() => json({ hits: [{ fields: {}, values: ["12"] }] }))
  const read = await countVictoriaLogsHits({
    baseUrl: BASE,
    query: "*",
    field: "level",
    start: START,
    end: END,
    fetch: fetcher,
  })
  assertEquals(read, {
    success: false,
    output: null,
    error: "victorialogs answer is not a hits result",
  })
})

Deno.test("never puts the VictoriaLogs token in an error", async () => {
  const { calls, fetcher } = stub(() => json({ error: `token ${TOKEN} is not allowed` }, 403))
  const read = await queryVictoriaLogs({
    baseUrl: BASE,
    query: "*",
    start: START,
    end: END,
    auth: { token: TOKEN },
    fetch: fetcher,
  })
  assert(!read.success)
  assertEquals(calls[0].headers.get("authorization"), `Bearer ${TOKEN}`)
  assertEquals(read.error, "victorialogs answered HTTP 403: token <REDACTED:TOKEN> is not allowed")
})
