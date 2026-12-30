import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert"
import {
  checkUmami,
  checkUmamiWebsite,
  createUmamiLink,
  readUmamiEventValues,
  readUmamiMetrics,
  readUmamiPageviews,
  readUmamiStats,
  syncUmamiReports,
  umamiLinkUrl,
  type UmamiReport,
} from "./umami.ts"

const TOKEN = "umami-secret-token-0123456789"
const BASE = "https://stats.example.com"
const ID = "019a3b1c-7d2e-7f00-8a00-0123456789ab"

interface Call {
  url: string
  method: string
  body: unknown
  authorization: string | null
  redirect: RequestRedirect | undefined
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

/** A fetch stub that records every call and answers from `respond`. */
const stub = (respond: (call: Call, index: number) => Response | Promise<Response>) => {
  const calls: Call[] = []
  const fetcher = ((input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      authorization: new Headers(init?.headers).get("authorization"),
      redirect: init?.redirect,
    }
    calls.push(call)
    return Promise.resolve(respond(call, calls.length - 1))
  }) as typeof fetch
  return { calls, fetcher }
}

const LINK = {
  id: ID,
  name: "Linen shirt · Zalo group A",
  url: "https://shop.example/shirts/linen?utm_source=zalo-a",
  slug: "k3Jx9_Pq2a",
}

const stored = { ...LINK, userId: "u1", teamId: null, createdAt: "2026-10-28T10:00:00.000Z" }

Deno.test("creates a link with a bearer token and returns what Umami stored", async () => {
  const { calls, fetcher } = stub(() => json(stored))
  const result = await createUmamiLink({
    baseUrl: `${BASE}/`,
    token: TOKEN,
    ...LINK,
    fetch: fetcher,
  })
  assertEquals(result, { success: true, output: LINK, error: "" })
  assertEquals(calls.length, 1)
  assertEquals(calls[0].method, "POST")
  assertEquals(calls[0].url, `${BASE}/api/links`)
  assertEquals(calls[0].authorization, `Bearer ${TOKEN}`)
  assertEquals(calls[0].body, LINK)
})

Deno.test("keeps a base path, leaves out a missing id and sends the team id", async () => {
  const { calls, fetcher } = stub(() => json(stored))
  const { id: _id, ...withoutId } = LINK
  const result = await createUmamiLink({
    baseUrl: "https://example.com/umami",
    token: TOKEN,
    ...withoutId,
    teamId: "team-1",
    fetch: fetcher,
  })
  assert(result.success)
  assertEquals(calls[0].url, "https://example.com/umami/api/links")
  assertEquals(calls[0].body, { ...withoutId, teamId: "team-1" })
})

Deno.test("counts a refused create as done when the same link already exists under the id", async () => {
  const { calls, fetcher } = stub((call) =>
    call.method === "POST" ? json({ error: { message: "Internal error" } }, 500) : json(stored)
  )
  const result = await createUmamiLink({ baseUrl: BASE, token: TOKEN, ...LINK, fetch: fetcher })
  assertEquals(result, { success: true, output: LINK, error: "" })
  assertEquals(calls.map((call) => `${call.method} ${call.url}`), [
    `POST ${BASE}/api/links`,
    `GET ${BASE}/api/links/${ID}`,
  ])
  assertEquals(calls[1].authorization, `Bearer ${TOKEN}`)
})

Deno.test("fails when the id is taken by a link with another slug", async () => {
  const { fetcher } = stub((call) =>
    call.method === "POST" ? json({}, 500) : json({ ...stored, slug: "other-slug" })
  )
  const result = await createUmamiLink({ baseUrl: BASE, token: TOKEN, ...LINK, fetch: fetcher })
  assertEquals(result.success, false)
  assertEquals(result.output, null)
  assertStringIncludes(result.error, "HTTP 500")
  assertStringIncludes(result.error, "another slug or url")
})

Deno.test("reports the create's failure when nothing exists under the id", async () => {
  const { fetcher } = stub((call) =>
    call.method === "POST"
      ? json({ error: { message: "That slug is already taken." } }, 400)
      : json({ error: { message: "Not found" } }, 404)
  )
  const result = await createUmamiLink({ baseUrl: BASE, token: TOKEN, ...LINK, fetch: fetcher })
  assertEquals(result, {
    success: false,
    output: null,
    error: "create failed (HTTP 400: That slug is already taken.)",
  })
})

Deno.test("fails when the id is taken by a link with the same slug but another url", async () => {
  const { fetcher } = stub((call) =>
    call.method === "POST"
      ? json({}, 500)
      : json({ ...stored, url: "https://shop.example/shirts/silk" })
  )
  const result = await createUmamiLink({ baseUrl: BASE, token: TOKEN, ...LINK, fetch: fetcher })
  assertEquals(result.success, false)
  assertStringIncludes(result.error, "another slug or url")
})

Deno.test("reports the create's failure when the read-back answers a link under another id", async () => {
  const { fetcher } = stub((call) =>
    call.method === "POST"
      ? json({}, 500)
      : json({ ...stored, id: "019a3b1c-7d2e-7f00-8a00-ffffffffffff" })
  )
  const result = await createUmamiLink({ baseUrl: BASE, token: TOKEN, ...LINK, fetch: fetcher })
  assertEquals(result, { success: false, output: null, error: "create failed (HTTP 500)" })
})

Deno.test("reports only the create's failure when an admin's read-back answers null", async () => {
  const { calls, fetcher } = stub((call) =>
    call.method === "POST"
      ? json({ error: { message: "That slug is already taken." } }, 400)
      : json(null)
  )
  const result = await createUmamiLink({ baseUrl: BASE, token: TOKEN, ...LINK, fetch: fetcher })
  assertEquals(result, {
    success: false,
    output: null,
    error: "create failed (HTTP 400: That slug is already taken.)",
  })
  assertEquals(calls.map((call) => call.method), ["POST", "GET"])
})

Deno.test("does not read the link back after a refused token", async () => {
  for (const status of [401, 403]) {
    const { calls, fetcher } = stub(() => json({ error: { message: "Unauthorized" } }, status))
    const result = await createUmamiLink({ baseUrl: BASE, token: TOKEN, ...LINK, fetch: fetcher })
    assertEquals(result.error, `create failed (HTTP ${status}: Unauthorized)`)
    assertEquals(calls.length, 1, `HTTP ${status}`)
  }
})

Deno.test("cuts Umami's message to 200 characters", async () => {
  const { fetcher } = stub(() => json({ error: { message: "x".repeat(250) } }, 400))
  const result = await createUmamiLink({ baseUrl: BASE, token: TOKEN, ...LINK, fetch: fetcher })
  assertEquals(result.error, `create failed (HTTP 400: ${"x".repeat(200)}...)`)
})

Deno.test("does not look for an existing link when no id was given", async () => {
  const { calls, fetcher } = stub(() => json({ error: { message: "Unauthorized" } }, 401))
  const { id: _id, ...withoutId } = LINK
  const result = await createUmamiLink({
    baseUrl: BASE,
    token: TOKEN,
    ...withoutId,
    fetch: fetcher,
  })
  assertEquals(result.error, "create failed (HTTP 401: Unauthorized)")
  assertEquals(calls.length, 1)
})

Deno.test("never puts the token into an error, even when Umami echoes it", async () => {
  const { fetcher } = stub(() =>
    json({ error: { message: `bad token\n${TOKEN} for ${TOKEN.slice(0, 5)}` } }, 403)
  )
  const { id: _id, ...withoutId } = LINK
  const result = await createUmamiLink({
    baseUrl: BASE,
    token: TOKEN,
    ...withoutId,
    fetch: fetcher,
  })
  assertEquals(result.success, false)
  assert(!result.error.includes(TOKEN), result.error)
  assertStringIncludes(result.error, "HTTP 403: bad token <REDACTED:TOKEN>")
})

Deno.test("fails on a 200 answer that is not a link", async () => {
  const { fetcher } = stub(() => json({ ok: true }))
  const result = await createUmamiLink({ baseUrl: BASE, token: TOKEN, ...LINK, fetch: fetcher })
  assertEquals(result.success, false)
  assertStringIncludes(result.error, "not a link")
})

Deno.test("reports a timeout and a transport error without throwing", async () => {
  const timeout = stub(() => Promise.reject(new DOMException("timed out", "TimeoutError")))
  const timedOut = await createUmamiLink({
    baseUrl: BASE,
    token: TOKEN,
    ...LINK,
    fetch: timeout.fetcher,
    requestTimeoutMs: 1234,
  })
  assertEquals(timedOut.error, "request failed (request timed out after 1234 ms)")

  const broken = stub(() => Promise.reject(new TypeError(`connect failed with ${TOKEN}`)))
  const failed = await createUmamiLink({
    baseUrl: BASE,
    token: TOKEN,
    ...LINK,
    fetch: broken.fetcher,
  })
  assertEquals(failed.success, false)
  assert(!failed.error.includes(TOKEN), failed.error)
})

Deno.test("refuses bad options before sending anything", async () => {
  const { calls, fetcher } = stub(() => json(stored))
  const cases: [Record<string, unknown>, string][] = [
    [{ baseUrl: "ftp://stats.example.com" }, "baseUrl"],
    [{ baseUrl: "https://stats.example.com/?x=1" }, "baseUrl"],
    [{ baseUrl: "https://admin@stats.example.com" }, "baseUrl"],
    [{ baseUrl: "https://:secret@stats.example.com" }, "baseUrl"],
    [{ token: " " }, "token"],
    [{ id: "not-a-uuid" }, "id"],
    [{ name: "" }, "name"],
    [{ name: "x".repeat(101) }, "name"],
    [{ url: "javascript:alert(1)" }, "url"],
    [{ url: `https://shop.example/${"x".repeat(500)}` }, "url"],
    [{ slug: "short" }, "slug"],
    [{ slug: "has/slash-in-it" }, "slug"],
    [{ teamId: "" }, "teamId"],
    [{ requestTimeoutMs: 0 }, "requestTimeoutMs"],
  ]
  for (const [change, field] of cases) {
    const result = await createUmamiLink(
      {
        baseUrl: BASE,
        token: TOKEN,
        ...LINK,
        fetch: fetcher,
        ...change,
      } as Parameters<typeof createUmamiLink>[0],
    )
    assertEquals(result.success, false, field)
    assertStringIncludes(result.error, `invalid options: ${field}`)
  }
  assertEquals(calls.length, 0)
})

Deno.test("checkUmami succeeds only on a heartbeat that says ok", async () => {
  const up = stub(() => json({ ok: true }))
  assertEquals(await checkUmami({ baseUrl: BASE, fetch: up.fetcher }), {
    success: true,
    output: "Umami answers",
    error: "",
  })
  assertEquals(up.calls[0].url, `${BASE}/api/heartbeat`)
  assertEquals(up.calls[0].authorization, null)

  const notOk = stub(() => json({ ok: false }))
  assertEquals((await checkUmami({ baseUrl: BASE, fetch: notOk.fetcher })).success, false)

  const down = stub(() => new Response("Bad gateway", { status: 502 }))
  assertEquals(
    (await checkUmami({ baseUrl: BASE, fetch: down.fetcher })).error,
    "heartbeat failed (HTTP 502)",
  )

  const gone = stub(() => Promise.reject(new TypeError("connection refused")))
  assertEquals((await checkUmami({ baseUrl: BASE, fetch: gone.fetcher })).success, false)
})

Deno.test("umamiLinkUrl is the instance's /q/ address of the slug", () => {
  assertEquals(umamiLinkUrl(`${BASE}/`, "k3Jx9_Pq2a"), `${BASE}/q/k3Jx9_Pq2a`)
  assertEquals(
    umamiLinkUrl("https://example.com/umami", "k3Jx9_Pq2a"),
    "https://example.com/umami/q/k3Jx9_Pq2a",
  )
  assertThrows(() => umamiLinkUrl(BASE, "../admin"), TypeError)
  assertThrows(() => umamiLinkUrl("not a url", "k3Jx9_Pq2a"), TypeError)
})

const WEBSITE = "019a3b1c-7d2e-7f00-8a00-00000000beef"
const PERIOD = { startAt: 1_000, endAt: 2_000 }
const READ = { baseUrl: BASE, token: TOKEN, websiteId: WEBSITE, ...PERIOD }
const TOTALS = { pageviews: 50, visitors: 20, visits: 30, bounces: 4, totaltime: 900 }

Deno.test("readUmamiStats reads the period's totals and the previous period's", async () => {
  const { calls, fetcher } = stub(() =>
    json({ ...TOTALS, comparison: { ...TOTALS, visits: "12" } })
  )
  const result = await readUmamiStats({ ...READ, filters: { utmSource: "zalo-a" }, fetch: fetcher })
  assertEquals(result, {
    success: true,
    output: { ...TOTALS, comparison: { ...TOTALS, visits: 12 } },
    error: "",
  })
  assertEquals(calls[0].method, "GET")
  assertEquals(calls[0].authorization, `Bearer ${TOKEN}`)
  assertEquals(
    calls[0].url,
    `${BASE}/api/websites/${WEBSITE}/stats?utmSource=eq.zalo-a&startAt=1000&endAt=2000`,
  )
})

Deno.test("readUmamiStats fails on an answer without the previous period", async () => {
  const { fetcher } = stub(() => json(TOTALS))
  const result = await readUmamiStats({ ...READ, fetch: fetcher })
  assertEquals(result.success, false)
  assertStringIncludes(result.error, "not the expected shape")
})

Deno.test("readUmamiMetrics reads a breakdown by type, with a null value as empty", async () => {
  const { calls, fetcher } = stub(() => json([{ x: "order-zalo", y: 3 }, { x: null, y: 1 }]))
  const result = await readUmamiMetrics({ ...READ, type: "event", limit: 50, fetch: fetcher })
  assertEquals(result, {
    success: true,
    output: [{ x: "order-zalo", y: 3 }, { x: "", y: 1 }],
    error: "",
  })
  assertEquals(
    calls[0].url,
    `${BASE}/api/websites/${WEBSITE}/metrics?startAt=1000&endAt=2000&type=event&limit=50`,
  )
})

Deno.test("readUmamiPageviews reads both series and the previous period's", async () => {
  const series = { pageviews: [{ x: "2026-10-01 00:00:00", y: 5 }], sessions: [] }
  const { calls, fetcher } = stub(() => json({ ...series, compare: series }))
  const result = await readUmamiPageviews({
    ...READ,
    unit: "day",
    timezone: "Asia/Ho_Chi_Minh",
    compare: true,
    fetch: fetcher,
  })
  assertEquals(result, { success: true, output: { ...series, compare: series }, error: "" })
  const url = new URL(calls[0].url)
  assertEquals(url.searchParams.get("unit"), "day")
  assertEquals(url.searchParams.get("timezone"), "Asia/Ho_Chi_Minh")
  assertEquals(url.searchParams.get("compare"), "prev")
})

Deno.test("readUmamiPageviews answers no previous period when none was asked for", async () => {
  const { calls, fetcher } = stub(() => json({ pageviews: [], sessions: [] }))
  const result = await readUmamiPageviews({ ...READ, unit: "day", timezone: "UTC", fetch: fetcher })
  assertEquals(result.output, { pageviews: [], sessions: [], compare: null })
  assertEquals(new URL(calls[0].url).searchParams.has("compare"), false)
})

Deno.test("readUmamiEventValues reads the values of one event's property", async () => {
  const { calls, fetcher } = stub(() => json([{ value: "linen-shirt", total: 4 }]))
  const result = await readUmamiEventValues({
    ...READ,
    eventName: "order-zalo",
    propertyName: "item",
    fetch: fetcher,
  })
  assertEquals(result.output, [{ value: "linen-shirt", total: 4 }])
  const url = new URL(calls[0].url)
  assertEquals(url.pathname, `/api/websites/${WEBSITE}/event-data/values`)
  assertEquals(url.searchParams.get("eventName"), "order-zalo")
  assertEquals(url.searchParams.get("propertyName"), "item")
})

Deno.test("a read failure carries the status and never the token", async () => {
  const { fetcher } = stub(() => json({ error: { message: `bad ${TOKEN}` } }, 401))
  const result = await readUmamiStats({ ...READ, fetch: fetcher })
  assertEquals(result.success, false)
  assert(!result.success && result.status === 401)
  assert(!result.error.includes(TOKEN))
  assertStringIncludes(result.error, "<REDACTED:TOKEN>")
})

Deno.test("a read that cannot reach Umami has no status", async () => {
  const fetcher = (() => Promise.reject(new TypeError("connection refused"))) as typeof fetch
  const result = await readUmamiMetrics({ ...READ, type: "path", fetch: fetcher })
  assert(!result.success && result.status === null)
  assertStringIncludes(result.error, "request failed")
})

Deno.test("a read refuses a website id that is no UUID and a reversed period", async () => {
  const { calls, fetcher } = stub(() => json({}))
  const badId = await readUmamiStats({ ...READ, websiteId: "../me", fetch: fetcher })
  const reversed = await readUmamiStats({ ...READ, startAt: 3_000, fetch: fetcher })
  assertStringIncludes(badId.error, "websiteId must be a UUID")
  assertStringIncludes(reversed.error, "startAt first")
  assertEquals(calls.length, 0)
})

Deno.test("checkUmamiWebsite answers the website's id and name", async () => {
  const { calls, fetcher } = stub(() => json({ id: WEBSITE, name: "Shop", domain: "x" }))
  const result = await checkUmamiWebsite({
    baseUrl: BASE,
    token: TOKEN,
    websiteId: WEBSITE,
    fetch: fetcher,
  })
  assertEquals(result, { success: true, output: { id: WEBSITE, name: "Shop" }, error: "" })
  assertEquals(calls[0].url, `${BASE}/api/websites/${WEBSITE}`)
})

Deno.test("checkUmamiWebsite names a refused token", async () => {
  const { calls, fetcher } = stub(() => json({ error: { message: "Unauthorized" } }, 401))
  const result = await checkUmamiWebsite({
    baseUrl: BASE,
    token: TOKEN,
    websiteId: WEBSITE,
    fetch: fetcher,
  })
  assert(!result.success && result.problem === "token")
  assertEquals(calls.map((call) => new URL(call.url).pathname), [
    `/api/websites/${WEBSITE}`,
    "/api/me",
  ])
})

Deno.test("checkUmamiWebsite names a website the working token cannot see", async () => {
  const { fetcher } = stub((call) =>
    call.url.endsWith("/api/me") ? json({ user: { id: "u1" } }) : json({}, 401)
  )
  const result = await checkUmamiWebsite({
    baseUrl: BASE,
    token: TOKEN,
    websiteId: WEBSITE,
    fetch: fetcher,
  })
  assert(!result.success && result.problem === "website")
})

Deno.test("checkUmamiWebsite names a missing website for an admin's token", async () => {
  const { fetcher } = stub(() => json(null))
  const result = await checkUmamiWebsite({
    baseUrl: BASE,
    token: TOKEN,
    websiteId: WEBSITE,
    fetch: fetcher,
  })
  assert(!result.success && result.problem === "website")
})

Deno.test("checkUmamiWebsite calls an outage unreachable without asking about the token", async () => {
  const { calls, fetcher } = stub((call) =>
    call.url.endsWith("/api/me") ? json({ user: { id: "u1" } }) : json({}, 503)
  )
  const result = await checkUmamiWebsite({
    baseUrl: BASE,
    token: TOKEN,
    websiteId: WEBSITE,
    fetch: fetcher,
  })
  assert(!result.success && result.problem === "unreachable")
  assertEquals(calls.length, 1)
})

Deno.test("a filter is sent as an exact match, even when it looks like an operator", async () => {
  const { calls, fetcher } = stub(() => json([]))
  await readUmamiMetrics({ ...READ, type: "event", filters: { path: "c.shirts" }, fetch: fetcher })
  assertEquals(new URL(calls[0].url).searchParams.get("path"), "eq.c.shirts")
})

Deno.test("a filter with a comma, an empty one or an unknown name is refused unsent", async () => {
  const { calls, fetcher } = stub(() => json([]))
  const comma = await readUmamiMetrics({
    ...READ,
    type: "event",
    filters: { utmSource: "zalo-a,facebook" },
    fetch: fetcher,
  })
  const empty = await readUmamiStats({ ...READ, filters: { utmSource: "" }, fetch: fetcher })
  const unknown = await readUmamiStats({
    ...READ,
    filters: { startAt: "0" } as unknown as Record<"path", string>,
    fetch: fetcher,
  })
  assertStringIncludes(comma.error, "without a comma")
  assertStringIncludes(empty.error, "without a comma")
  assertStringIncludes(unknown.error, "not a filter Umami takes")
  assertEquals(calls.length, 0)
})

Deno.test("a read refuses a bad type, limit, unit, time zone or event name unsent", async () => {
  const { calls, fetcher } = stub(() => json([]))
  const results = await Promise.all([
    readUmamiMetrics({ ...READ, type: "city" as "path", fetch: fetcher }),
    readUmamiMetrics({ ...READ, type: "path", limit: 0, fetch: fetcher }),
    readUmamiMetrics({ ...READ, type: "path", limit: 2.5, fetch: fetcher }),
    readUmamiPageviews({ ...READ, unit: "week" as "day", timezone: "UTC", fetch: fetcher }),
    readUmamiPageviews({ ...READ, unit: "day", timezone: "Mars/Olympus", fetch: fetcher }),
    readUmamiEventValues({ ...READ, eventName: " ", propertyName: "item", fetch: fetcher }),
    readUmamiEventValues({ ...READ, eventName: "order-zalo", propertyName: "", fetch: fetcher }),
  ])
  for (const result of results) assertStringIncludes(result.error, "invalid options")
  assertEquals(calls.length, 0)
})

Deno.test("checkUmamiWebsite calls options that cannot work a settings problem", async () => {
  const { calls, fetcher } = stub(() => json({}))
  const noUrl = await checkUmamiWebsite({
    baseUrl: "ftp://stats.example.com",
    token: TOKEN,
    websiteId: WEBSITE,
    fetch: fetcher,
  })
  const noToken = await checkUmamiWebsite({
    baseUrl: BASE,
    token: " ",
    websiteId: WEBSITE,
    fetch: fetcher,
  })
  assert(!noUrl.success && noUrl.problem === "settings")
  assert(!noToken.success && noToken.problem === "settings")
  assertEquals(calls.length, 0)
})

Deno.test("checkUmamiWebsite reports bad settings before a website id that is no UUID", async () => {
  const { calls, fetcher } = stub(() => json({}))
  const noUrl = await checkUmamiWebsite({
    baseUrl: "ftp://stats.example.com",
    token: TOKEN,
    websiteId: "not-a-uuid",
    fetch: fetcher,
  })
  const noToken = await checkUmamiWebsite({
    baseUrl: BASE,
    token: "",
    websiteId: "not-a-uuid",
    fetch: fetcher,
  })
  assert(!noUrl.success && noUrl.problem === "settings")
  assert(!noToken.success && noToken.problem === "settings")
  assertEquals(calls.length, 0)
})

Deno.test("checkUmamiWebsite calls a 404 unreachable when the heartbeat fails too", async () => {
  const { calls, fetcher } = stub(() => new Response("Not Found", { status: 404 }))
  const result = await checkUmamiWebsite({
    baseUrl: `${BASE}/wrong-path`,
    token: TOKEN,
    websiteId: WEBSITE,
    fetch: fetcher,
  })
  assert(!result.success && result.problem === "unreachable")
  assertEquals(result.error, "heartbeat failed (HTTP 404)")
  assertEquals(calls.map((call) => new URL(call.url).pathname), [
    `/wrong-path/api/websites/${WEBSITE}`,
    "/wrong-path/api/heartbeat",
  ])
  assertEquals(calls[1].authorization, null)
})

Deno.test("checkUmamiWebsite blames the website id for a 404 when the heartbeat answers", async () => {
  const { fetcher } = stub((call) =>
    call.url.endsWith("/api/heartbeat") ? json({ ok: true }) : json({}, 404)
  )
  const result = await checkUmamiWebsite({
    baseUrl: BASE,
    token: TOKEN,
    websiteId: WEBSITE,
    fetch: fetcher,
  })
  assert(!result.success && result.problem === "website")
})

// ---------------------------------------------------------------------------------------------
// syncUmamiReports
// ---------------------------------------------------------------------------------------------

interface SavedRow {
  id: string
  websiteId?: string
  type: string
  name: string
  description: string | null
  parameters: unknown
}

const reportId = (n: number) => `019a3b1c-7d2e-7f00-8a00-${String(n).padStart(12, "0")}`

/**
 * An in-memory Umami reports API: lists `rows` in pages of at most `maxPageSize`, and creates,
 * updates and deletes them, so a second run sees what the first one left.
 */
const fakeReports = (initial: SavedRow[], maxPageSize = 100) => {
  const rows = initial.map((row) => ({ ...row }))
  let created = 900
  const { calls, fetcher } = stub((call) => {
    const url = new URL(call.url)
    if (call.method === "GET" && url.pathname === "/api/reports") {
      const page = Number(url.searchParams.get("page"))
      const size = Math.min(Number(url.searchParams.get("pageSize")), maxPageSize)
      const data = rows.slice((page - 1) * size, page * size)
      return json({ data, count: rows.length, page, pageSize: size })
    }
    if (call.method === "POST" && url.pathname === "/api/reports") {
      const row = { id: reportId(created++), ...(call.body as Omit<SavedRow, "id">) }
      rows.push(row)
      return json(row)
    }
    const id = url.pathname.match(/^\/api\/reports\/([^/]+)$/)?.[1]
    const index = rows.findIndex((row) => row.id === id)
    if (index === -1) return json({ error: { message: "Not found" } }, 404)
    if (call.method === "POST") {
      Object.assign(rows[index], call.body)
      return json(rows[index])
    }
    if (call.method === "DELETE") {
      rows.splice(index, 1)
      return json({ ok: true })
    }
    return json({}, 405)
  })
  return { rows, calls, fetcher }
}

const SIGNUP_GOAL: UmamiReport = {
  type: "goal",
  name: "Goal: signup",
  description: "How many signups succeeded?",
  parameters: { type: "event", value: "signup" },
}

const PRICING_FUNNEL: UmamiReport = {
  type: "funnel",
  name: "Funnel: /pricing → signup",
  description: "Of the visitors who open pricing, how many sign up?",
  parameters: {
    window: 60,
    steps: [{ type: "path", value: "/pricing" }, { type: "event", value: "signup" }],
  },
}

const DOCS_GOAL: UmamiReport = {
  type: "goal",
  name: "Goal: docs",
  parameters: { type: "path", value: "/docs/*" },
}

const HAND_MADE: SavedRow = {
  id: reportId(3),
  websiteId: WEBSITE,
  type: "retention",
  name: "Made by hand",
  description: null,
  parameters: { dateRange: "30day" },
}

/** The saved rows `syncUmamiReports` starts from in most tests. */
const savedState = (): SavedRow[] => [
  {
    id: reportId(1),
    websiteId: WEBSITE,
    type: "goal",
    name: SIGNUP_GOAL.name,
    description: SIGNUP_GOAL.description!,
    // The same parameters in another key order are the same report.
    parameters: { value: "signup", type: "event" },
  },
  {
    id: reportId(2),
    websiteId: WEBSITE,
    type: "funnel",
    name: PRICING_FUNNEL.name,
    description: PRICING_FUNNEL.description!,
    parameters: { window: 30, steps: [{ type: "path", value: "/pricing" }] },
  },
  HAND_MADE,
]

const sync = (fetcher: typeof fetch, extra: Partial<Parameters<typeof syncUmamiReports>[0]> = {}) =>
  syncUmamiReports({
    baseUrl: BASE,
    token: TOKEN,
    websiteId: WEBSITE,
    reports: [SIGNUP_GOAL, PRICING_FUNNEL, DOCS_GOAL],
    fetch: fetcher,
    ...extra,
  })

Deno.test("syncUmamiReports creates a missing report, updates a differing one and leaves the rest", async () => {
  const { rows, calls, fetcher } = fakeReports(savedState())
  const result = await sync(fetcher)
  assertEquals(result, {
    success: true,
    output: [
      { action: "unchanged", name: SIGNUP_GOAL.name, id: reportId(1) },
      { action: "update", name: PRICING_FUNNEL.name, id: reportId(2) },
      { action: "create", name: DOCS_GOAL.name, id: reportId(900) },
    ],
    error: "",
  })
  const writes = calls.filter((call) => call.method !== "GET")
  assertEquals(
    writes.map((call) => `${call.method} ${new URL(call.url).pathname}`),
    [`POST /api/reports/${reportId(2)}`, "POST /api/reports"],
  )
  assertEquals(writes[0].body, { websiteId: WEBSITE, ...PRICING_FUNNEL })
  assertEquals(writes[1].body, { websiteId: WEBSITE, ...DOCS_GOAL, description: "" })
  assert(calls.every((call) => call.authorization === `Bearer ${TOKEN}`))
  assertEquals(rows.find((row) => row.id === HAND_MADE.id), HAND_MADE)
  assertEquals(rows.length, 4)
})

Deno.test("syncUmamiReports plans only unchanged on a second run and sends no write", async () => {
  const { calls, fetcher } = fakeReports(savedState())
  assert((await sync(fetcher)).success)
  const before = calls.length
  const again = await sync(fetcher)
  assert(again.success)
  assertEquals(again.output.map((change) => change.action), ["unchanged", "unchanged", "unchanged"])
  assertEquals(calls.slice(before).map((call) => call.method), ["GET"])
})

Deno.test("syncUmamiReports reads every page of the saved reports", async () => {
  const filler = (n: number): SavedRow => ({
    ...HAND_MADE,
    id: reportId(10 + n),
    name: `Other ${n}`,
  })
  const { calls, fetcher } = fakeReports(
    [filler(1), filler(2), filler(3), filler(4), savedState()[0]],
    2,
  )
  const result = await sync(fetcher, { reports: [SIGNUP_GOAL] })
  assertEquals(result, {
    success: true,
    output: [{ action: "unchanged", name: SIGNUP_GOAL.name, id: reportId(1) }],
    error: "",
  })
  assertEquals(calls.map((call) => new URL(call.url).searchParams.get("page")), ["1", "2", "3"])
  assertEquals(new URL(calls[0].url).searchParams.get("websiteId"), WEBSITE)
})

Deno.test("syncUmamiReports fails on a list that never ends instead of looping", async () => {
  const { calls, fetcher } = stub(() => json({ data: [HAND_MADE], count: 1_000_000 }))
  const result = await sync(fetcher)
  assert(!result.success)
  assertStringIncludes(result.error, "more than 20 pages")
  assertEquals(calls.length, 20)
})

Deno.test("syncUmamiReports in a dry run returns the plan and sends no write", async () => {
  const retired = { ...HAND_MADE, id: reportId(4), name: "Old", description: "Managed by code." }
  const { rows, calls, fetcher } = fakeReports([...savedState(), retired])
  const result = await sync(fetcher, {
    dryRun: true,
    retire: { names: ["Old"], marker: "Managed by code." },
  })
  assert(result.success)
  assertEquals(
    result.output.map((change) => change.action),
    ["unchanged", "update", "create", "delete"],
  )
  assertEquals(result.output[2].id, null)
  assert(calls.every((call) => call.method === "GET"))
  assertEquals(rows, [...savedState(), retired])
})

Deno.test("syncUmamiReports names the report whose write failed, without the token", async () => {
  const { calls, fetcher } = stub((call) =>
    call.method === "GET"
      ? json({ data: savedState(), count: 3 })
      : call.url.endsWith("/api/reports")
      ? json({ error: { message: `token ${TOKEN} may not write` } }, 500)
      : json({ id: reportId(2) })
  )
  const result = await sync(fetcher)
  assert(!result.success)
  assertEquals(result.status, 500)
  assertStringIncludes(result.error, `create "${DOCS_GOAL.name}" failed (HTTP 500`)
  assertStringIncludes(result.error, "<REDACTED:TOKEN>")
  assert(!result.error.includes(TOKEN))
  assertEquals(calls.filter((call) => call.method === "POST").length, 2)
})

Deno.test("syncUmamiReports reports a failed list without the token", async () => {
  const { fetcher } = stub(() => json({ error: `bad token ${TOKEN}` }, 401))
  const result = await sync(fetcher)
  assert(!result.success)
  assertEquals(result.status, 401)
  assertStringIncludes(result.error, "HTTP 401")
  assert(!result.error.includes(TOKEN))
})

Deno.test("syncUmamiReports deletes a retired report only if undeclared and marked", async () => {
  const marker = "Managed by code."
  const declared = { ...SIGNUP_GOAL, description: marker }
  const retiredRow = (n: number, name: string, description: string | null): SavedRow => ({
    ...HAND_MADE,
    id: reportId(n),
    type: "funnel",
    name,
    description,
  })
  const { rows, calls, fetcher } = fakeReports([
    { ...savedState()[0], description: marker },
    retiredRow(20, "Funnel: old", `Old funnel. ${marker}`),
    retiredRow(21, "Funnel: old, by hand", null),
    retiredRow(22, "Funnel: old copy", `A copy. ${marker}`),
    retiredRow(23, "Funnel: old, by hand", "Kept by hand."),
  ])
  const result = await sync(fetcher, {
    reports: [declared, DOCS_GOAL],
    retire: { names: ["Funnel: old", "Funnel: old, by hand", declared.name], marker },
  })
  assertEquals(result, {
    success: true,
    output: [
      { action: "unchanged", name: declared.name, id: reportId(1) },
      { action: "create", name: DOCS_GOAL.name, id: reportId(900) },
      { action: "delete", name: "Funnel: old", id: reportId(20) },
    ],
    error: "",
  })
  assertEquals(
    calls.filter((call) => call.method === "DELETE").map((call) => new URL(call.url).pathname),
    [`/api/reports/${reportId(20)}`],
  )
  assertEquals(rows.map((row) => row.id), [
    reportId(1),
    reportId(21),
    reportId(22),
    reportId(23),
    reportId(900),
  ])
})

Deno.test("syncUmamiReports refuses reports that cannot work before any request", async () => {
  const { calls, fetcher } = stub(() => json({ data: [], count: 0 }))
  const refused = async (extra: Record<string, unknown>, why: string) => {
    const result = await sync(fetcher, extra as Partial<Parameters<typeof syncUmamiReports>[0]>)
    assert(!result.success, why)
    assertStringIncludes(result.error, why)
  }
  await refused({ token: " " }, "token is empty")
  await refused({ websiteId: "site" }, "websiteId must be a UUID")
  await refused({ reports: "goals" }, "reports must be a list")
  await refused({ reports: [SIGNUP_GOAL, SIGNUP_GOAL] }, `"${SIGNUP_GOAL.name}" is declared twice`)
  await refused({ reports: [{ ...SIGNUP_GOAL, type: "retention" }] }, "reports[0].type")
  await refused({ reports: [{ ...SIGNUP_GOAL, name: "" }] }, "reports[0].name")
  await refused(
    { reports: [{ ...SIGNUP_GOAL, parameters: { type: "event", value: "" } }] },
    "reports[0].parameters",
  )
  await refused(
    { reports: [{ ...PRICING_FUNNEL, parameters: { window: 60, steps: [DOCS_GOAL.parameters] } }] },
    "reports[0].parameters",
  )
  await refused(
    { reports: [{ ...PRICING_FUNNEL, parameters: { ...PRICING_FUNNEL.parameters, window: 0 } }] },
    "reports[0].parameters",
  )
  await refused({ retire: { names: ["Old"], marker: " " } }, "retire.marker")
  await refused({ retire: { names: [""], marker: "Managed." } }, "retire.names")
  await refused({ dryRun: "yes" }, "dryRun")
  assertEquals(calls.length, 0)
})

const redirectAnswer = (
  kind: 301 | 302 | 307 | "opaqueredirect",
  payload: unknown,
  onCancel: () => void,
): Response => {
  let sent = false
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) return
      sent = true
      controller.enqueue(new TextEncoder().encode(JSON.stringify(payload)))
      controller.close()
    },
    cancel: onCancel,
  })
  const status = kind === "opaqueredirect" ? 200 : kind
  const response = new Response(body, {
    status,
    headers: { location: "https://evil.example/steal" },
  })
  if (kind === "opaqueredirect") {
    Object.defineProperty(response, "type", { value: "opaqueredirect" })
  }
  return response
}

for (const kind of [301, 302, 307, "opaqueredirect"] as const) {
  Deno.test(`umami reads fail closed on ${kind} without a second request`, async () => {
    for (
      const [label, run, payload] of [
        [
          "readUmamiStats",
          (fetcher: typeof fetch) => readUmamiStats({ ...READ, fetch: fetcher }),
          { ...TOTALS, comparison: TOTALS },
        ],
        [
          "checkUmamiWebsite",
          (fetcher: typeof fetch) =>
            checkUmamiWebsite({ baseUrl: BASE, token: TOKEN, websiteId: WEBSITE, fetch: fetcher }),
          { id: WEBSITE, name: "Shop" },
        ],
      ] as const
    ) {
      let cancelled = 0
      const { calls, fetcher } = stub(() => redirectAnswer(kind, payload, () => void cancelled++))
      const result = await run(fetcher)
      assertEquals(result.success, false, label)
      assertEquals(cancelled, 1, label)
      assertEquals(calls.length, 1, label)
      assertEquals(calls[0].redirect, "manual", label)
      assert(!result.error.includes("evil.example"), result.error)
      assert(!result.error.includes(TOKEN), result.error)
    }
  })

  Deno.test(`createUmamiLink fails closed on ${kind} during create without read-back`, async () => {
    let cancelled = 0
    const { calls, fetcher } = stub(() => redirectAnswer(kind, stored, () => void cancelled++))
    const result = await createUmamiLink({ baseUrl: BASE, token: TOKEN, ...LINK, fetch: fetcher })
    assertEquals(result.success, false)
    assertEquals(cancelled, 1)
    assertEquals(calls.length, 1)
    assertEquals(calls[0].redirect, "manual")
    assert(!result.error.includes("evil.example"), result.error)
    assert(!result.error.includes(TOKEN), result.error)
  })

  Deno.test(`createUmamiLink fails closed on ${kind} during read-back`, async () => {
    let cancelled = 0
    const { calls, fetcher } = stub((call) =>
      call.method === "POST"
        ? json({ error: { message: "Internal error" } }, 500)
        : redirectAnswer(kind, stored, () => void cancelled++)
    )
    const result = await createUmamiLink({ baseUrl: BASE, token: TOKEN, ...LINK, fetch: fetcher })
    assertEquals(result.success, false)
    assertEquals(cancelled, 1)
    assertEquals(calls.length, 2)
    assert(calls.every((call) => call.redirect === "manual"))
    assert(!result.error.includes("evil.example"), result.error)
    assert(!result.error.includes(TOKEN), result.error)
  })

  Deno.test(`checkUmami fails closed on ${kind} without reading the body`, async () => {
    let cancelled = 0
    const { calls, fetcher } = stub(() =>
      redirectAnswer(kind, { ok: true }, () => void cancelled++)
    )
    const result = await checkUmami({ baseUrl: BASE, fetch: fetcher })
    assertEquals(result.success, false)
    assertEquals(cancelled, 1)
    assertEquals(calls.length, 1)
    assertEquals(calls[0].redirect, "manual")
    assert(!result.error.includes("evil.example"), result.error)
  })

  Deno.test(`syncUmamiReports fails closed on ${kind} on list, write and delete`, async () => {
    let listCancelled = 0
    const listStub = stub(() =>
      redirectAnswer(kind, { data: [], count: 0 }, () => void listCancelled++)
    )
    const listResult = await sync(listStub.fetcher)
    assertEquals(listResult.success, false)
    assertEquals(listCancelled, 1)
    assertEquals(listStub.calls.length, 1)
    assertEquals(listStub.calls[0].redirect, "manual")

    let writeCancelled = 0
    const writeStub = stub((call) =>
      call.method === "GET"
        ? json({ data: savedState(), count: 3 })
        : redirectAnswer(kind, { id: reportId(2) }, () => void writeCancelled++)
    )
    const writeResult = await sync(writeStub.fetcher)
    assertEquals(writeResult.success, false)
    assertEquals(writeCancelled, 1)
    assertEquals(writeStub.calls.filter((call) => call.method !== "GET").length, 1)
    assert(writeStub.calls.every((call) => call.redirect === "manual"))
    assert(!writeResult.error.includes("evil.example"), writeResult.error)
    assert(!writeResult.error.includes(TOKEN), writeResult.error)

    let deleteCancelled = 0
    const retired = { ...HAND_MADE, id: reportId(20), name: "Old", description: "Managed." }
    const deleteStub = stub((call) =>
      call.method === "GET"
        ? json({ data: [retired], count: 1 })
        : redirectAnswer(kind, { ok: true }, () => void deleteCancelled++)
    )
    const deleteResult = await sync(deleteStub.fetcher, {
      reports: [],
      retire: { names: ["Old"], marker: "Managed." },
    })
    assertEquals(deleteResult.success, false)
    assertEquals(deleteCancelled, 1)
    assertEquals(deleteStub.calls.filter((call) => call.method === "DELETE").length, 1)
    assert(deleteStub.calls.every((call) => call.redirect === "manual"))
  })
}
