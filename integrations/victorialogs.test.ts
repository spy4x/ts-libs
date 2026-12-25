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
  assertEquals(
    calls[0].url.searchParams.get("query"),
    "_time:[2024-01-01T00:00:00.000Z, 2024-01-02T12:00:00.000Z) (*)",
  )
})

Deno.test("scopes hits query to exact non-midnight range and keeps semantics", async () => {
  const start = Date.UTC(2024, 0, 1, 9, 30)
  const end = Date.UTC(2024, 0, 2, 9, 30)
  const window = "_time:[2024-01-01T09:30:00.000Z, 2024-01-02T09:30:00.000Z)"
  const cases: Array<[string, string]> = [
    ["error OR warn", `${window} (error OR warn)`],
    ["error OR warn | filter level:warn", `${window} (error OR warn) | filter level:warn`],
    [`"a|b" OR warn`, `${window} ("a|b" OR warn)`],
    [`'a|b' OR warn`, `${window} ('a|b' OR warn)`],
    ["`a|b` OR warn", `${window} (\`a|b\` OR warn)`],
    [`"a\\"b|c" OR warn`, `${window} ("a\\"b|c" OR warn)`],
    ["level:in(error | fields level)", `${window} (level:in(error | fields level))`],
    ["error # comment | not a pipe", `${window} (error # comment | not a pipe\n)`],
    ["error # trailing comment\n", `${window} (error # trailing comment\n)`],
    ["| stats count()", `${window} | stats count()`],
    ["options(concurrency=2) error", `options(concurrency=2) ${window} (error)`],
    [
      "options(concurrency=2) error OR warn | filter level:warn",
      `options(concurrency=2) ${window} (error OR warn) | filter level:warn`,
    ],
    ["# header\n| stats count()", `${window} | stats count()`],
    [`"a\\\\" | filter level:warn`, `${window} ("a\\\\") | filter level:warn`],
    [`"#a" | filter level:warn`, `${window} ("#a") | filter level:warn`],
    ["error # comment\nwarn", `${window} (error # comment\nwarn)`],
    [
      "_time:[2026-12-25T00:00:00Z, 2026-12-25T01:00:00Z) level:error",
      `${window} (_time:[2026-12-25T00:00:00Z, 2026-12-25T01:00:00Z) level:error)`,
    ],
    ["_time:[a, b) level:error", `${window} (_time:[a, b) level:error)`],
    ["duration:range(1, 10]", `${window} (duration:range(1, 10])`],
    ["_time:[a, b] level:error", `${window} (_time:[a, b] level:error)`],
    [
      "_time:[a, b) level:error | filter level:error",
      `${window} (_time:[a, b) level:error) | filter level:error`,
    ],
    [
      "duration:range(1, 10] | stats count()",
      `${window} (duration:range(1, 10]) | stats count()`,
    ],
    [
      "(_time:[a, b) OR duration:range(1, 10]) | filter level:error",
      `${window} ((_time:[a, b) OR duration:range(1, 10])) | filter level:error`,
    ],
    [
      "options(concurrency=2) _time:[a, b) level:error",
      `options(concurrency=2) ${window} (_time:[a, b) level:error)`,
    ],
    ["options(a=[1, 2)) error", `options(a=[1, 2)) ${window} (error)`],
    ["[a | b) level:error", `${window} ([a | b) level:error)`],
    [`"[a" level:error`, `${window} ("[a" level:error)`],
    [`']' level:error`, `${window} (']' level:error)`],
    ["error # [unclosed", `${window} (error # [unclosed\n)`],
  ]
  for (const [query, expected] of cases) {
    const { calls, fetcher } = stub(() => recorded("victorialogs/hits-by-level.json"))
    const read = await countVictoriaLogsHits({
      baseUrl: BASE,
      query,
      field: "level",
      start,
      end,
      fetch: fetcher,
    })
    assert(read.success, query)
    assertEquals(calls[0].url.searchParams.get("query"), expected, query)
    assertEquals(calls[0].url.searchParams.get("start"), "2024-01-01T09:30:00.000Z", query)
    assertEquals(calls[0].url.searchParams.get("end"), "2024-01-02T09:30:00.000Z", query)
    assertEquals(calls[0].url.searchParams.get("step"), "86400s", query)
    assertEquals(calls[0].url.searchParams.get("field"), "level", query)
  }
})

Deno.test("refuses queries with unbalanced parentheses or brackets, sending nothing", async () => {
  const { calls, fetcher } = stub(() => recorded("victorialogs/hits-by-level.json"))
  const bad = [
    "error) OR (warn",
    "error)",
    "(error",
    "options(concurrency=2 error",
    "_time:[a, b",
    "a, b]",
    "options(a=[1, 2 error",
  ]
  for (const query of bad) {
    const read = await countVictoriaLogsHits({
      baseUrl: BASE,
      query,
      field: "level",
      start: START,
      end: END,
      fetch: fetcher,
    })
    assert(!read.success, query)
    assertStringIncludes(read.error, "invalid options", query)
    assertStringIncludes(read.error, "parentheses or brackets", query)
  }
  assertEquals(calls.length, 0)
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
