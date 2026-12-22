import { assert, assertEquals, assertStringIncludes } from "@std/assert"
import { readGlitchTipIssues } from "./glitchtip.ts"
import { json, recorded, stub } from "./fixtures/ops-stub.ts"

const BASE = "https://errors.example.com"
const TOKEN = "0123456789abcdef0123456789abcdef"
const PROJECT = { baseUrl: BASE, token: TOKEN, organization: "acme", project: "api" }

Deno.test("lists a project's unresolved issues, most frequent first", async () => {
  const { calls, fetcher } = stub(() => recorded("glitchtip/issues.json"))
  const read = await readGlitchTipIssues({ ...PROJECT, fetch: fetcher })
  assertEquals(read, {
    success: true,
    output: [
      {
        id: "40",
        title: "Error: connect ECONNREFUSED 192.0.2.5:5432",
        culprit: "",
        count: 120,
        firstSeen: "2023-12-30T00:00:00.000Z",
        lastSeen: "2024-01-02T10:00:00.000Z",
      },
      {
        id: "41",
        title: "TypeError: Cannot read properties of undefined (reading 'id')",
        culprit: "/notes/:id",
        count: 7,
        firstSeen: "2024-01-01T08:00:00.000Z",
        lastSeen: "2024-01-02T09:30:00.000Z",
      },
      {
        id: "39",
        title: "Warning: slow query",
        culprit: "",
        count: 7,
        firstSeen: "2023-12-31T00:00:00.000Z",
        lastSeen: "2024-01-01T00:00:00.000Z",
      },
    ],
    error: "",
  })
  assertEquals(calls[0].url.pathname, "/api/0/projects/acme/api/issues/")
  assertEquals(Object.fromEntries(calls[0].url.searchParams), {
    query: "is:unresolved",
    sort: "-count",
  })
  assertEquals(calls[0].headers.get("authorization"), `Bearer ${TOKEN}`)
})

Deno.test("fails on an issue without a count", async () => {
  const { fetcher } = stub(() =>
    json([{
      id: "1",
      title: "x",
      firstSeen: "2024-01-01T00:00:00Z",
      lastSeen: "2024-01-01T00:00:00Z",
    }])
  )
  const read = await readGlitchTipIssues({ ...PROJECT, fetch: fetcher })
  assertEquals(read, {
    success: false,
    output: null,
    error: "glitchtip answer is not an issue list",
  })
})

Deno.test("refuses a path-changing slug and a missing token, without a request", async () => {
  const { calls, fetcher } = stub(() => json([]))
  for (
    const options of [
      { ...PROJECT, organization: "../admin" },
      { ...PROJECT, organization: ".." },
      { ...PROJECT, project: "a/b" },
      { ...PROJECT, token: "" },
    ]
  ) {
    const read = await readGlitchTipIssues({ ...options, fetch: fetcher })
    assert(!read.success)
    assertStringIncludes(read.error, "invalid options")
  }
  assertEquals(calls.length, 0)
})

Deno.test("never puts the GlitchTip token in an error", async () => {
  const { fetcher } = stub(() => json({ detail: `Invalid token ${TOKEN}` }, 401))
  const read = await readGlitchTipIssues({ ...PROJECT, fetch: fetcher })
  assertEquals(read, {
    success: false,
    output: null,
    error: "glitchtip answered HTTP 401: Invalid token <REDACTED:TOKEN>",
  })
})

Deno.test("cleans the issue id it quotes in an error", async () => {
  const id = `1\n\u001b[31mfake log line${"x".repeat(500)}`
  const { fetcher } = stub(() =>
    json([{ id, title: "x", count: 1, firstSeen: "never", lastSeen: "never" }])
  )
  const read = await readGlitchTipIssues({ ...PROJECT, fetch: fetcher })
  assert(!read.success)
  assert(!/\p{Cc}/u.test(read.error), read.error)
  assert(read.error.length < 300, read.error)
  assertStringIncludes(read.error, "glitchtip issue 1 [31mfake log line")
})
