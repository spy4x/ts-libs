import { assert, assertEquals, assertStringIncludes } from "@std/assert"
import { readWoodpeckerPipelines } from "./woodpecker.ts"
import { json, noSleep, recorded, stub } from "./fixtures/ops-stub.ts"

const BASE = "https://ci.example.com"
const TOKEN = "eyJhbGciOiJIUzI1NiJ9.e30.wp-token-signature"

Deno.test("lists a repository's pipelines with their times, null before they happen", async () => {
  const { calls, fetcher } = stub(() => recorded("woodpecker/pipelines.json"))
  const read = await readWoodpeckerPipelines({
    baseUrl: BASE,
    token: TOKEN,
    repoId: 7,
    fetch: fetcher,
  })
  assertEquals(read, {
    success: true,
    output: [
      {
        number: 58,
        status: "running",
        event: "pull_request",
        branch: "feat/x",
        commit: "5f0c9a1b2c3d4e5f60718293a4b5c6d7e8f90123",
        createdAt: "2024-01-01T00:01:00.000Z",
        startedAt: "2024-01-01T00:01:05.000Z",
        finishedAt: null,
      },
      {
        number: 57,
        status: "failure",
        event: "push",
        branch: "main",
        commit: "aa11bb22cc33dd44ee55ff6677889900aabbccdd",
        createdAt: "2023-12-31T22:00:00.000Z",
        startedAt: "2023-12-31T22:00:05.000Z",
        finishedAt: "2023-12-31T22:05:00.000Z",
      },
      {
        number: 56,
        status: "pending",
        event: "cron",
        branch: "main",
        commit: "aa11bb22cc33dd44ee55ff6677889900aabbccdd",
        createdAt: "2023-12-31T19:13:20.000Z",
        startedAt: null,
        finishedAt: null,
      },
    ],
    error: "",
  })
  assertEquals(calls[0].url.href, `${BASE}/api/repos/7/pipelines`)
  assertEquals(calls[0].headers.get("authorization"), `Bearer ${TOKEN}`)
})

Deno.test("requests 50 public pipelines without authorization and parses the page", async () => {
  const { calls, fetcher } = stub(() => recorded("woodpecker/pipelines.json"))
  const read = await readWoodpeckerPipelines({
    baseUrl: BASE,
    token: null,
    perPage: 50,
    repoId: 7,
    fetch: fetcher,
  })
  assert(read.success)
  assertEquals(read.output.map((run) => run.number), [58, 57, 56])
  assertEquals(read.output[0].createdAt, "2024-01-01T00:01:00.000Z")
  assertEquals(calls.length, 1)
  assertEquals(calls[0].url.href, `${BASE}/api/repos/7/pipelines?perPage=50`)
  assertEquals(calls[0].headers.get("authorization"), null)
})

Deno.test("a token read retries a 503 with the same bearer and default URL", async () => {
  const { calls, fetcher } = stub((n) => json([], n === 1 ? 503 : 200))
  const read = await readWoodpeckerPipelines({
    baseUrl: BASE,
    token: TOKEN,
    repoId: 7,
    fetch: fetcher,
    sleep: noSleep,
  })
  assert(read.success)
  assertEquals(calls.length, 2)
  for (const call of calls) {
    assertEquals(call.url.href, `${BASE}/api/repos/7/pipelines`)
    assertEquals(call.headers.get("authorization"), `Bearer ${TOKEN}`)
  }
})

for (
  const [field, values] of Object.entries({
    token: [undefined, "", "bad token", 1],
    perPage: [0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1, "50", null],
    retry: [true, 0, "false", null],
  })
) {
  Deno.test(`rejects invalid ${field} before fetching`, async () => {
    const { calls, fetcher } = stub(() => json([]))
    for (const value of values) {
      const read = await readWoodpeckerPipelines({
        baseUrl: BASE,
        repoId: 7,
        fetch: fetcher,
        token: TOKEN,
        [field]: value,
      })
      assert(!read.success)
      assertStringIncludes(read.error, field)
    }
    assertEquals(calls.length, 0)
  })
}

Deno.test("a missing token does not opt into public access", async () => {
  const { calls, fetcher } = stub(() => json([]))
  // @ts-expect-error JavaScript callers can omit the token.
  const read = await readWoodpeckerPipelines({ baseUrl: BASE, repoId: 7, fetch: fetcher })
  assert(!read.success)
  assertEquals(calls.length, 0)
})

for (const status of [429, 503, "network error"]) {
  Deno.test(`retry false limits only this read to one attempt on ${status}`, async () => {
    const { calls, fetcher } = stub(() => {
      if (typeof status === "string") throw new TypeError(status)
      return json({}, status)
    })
    const options = { baseUrl: BASE, repoId: 7, token: TOKEN, fetch: fetcher, sleep: noSleep }
    assert(!(await readWoodpeckerPipelines({ ...options, retry: false })).success)
    assertEquals(calls.length, 1)
    assert(!(await readWoodpeckerPipelines(options)).success)
    assertEquals(calls.length, 4)
  })
}

Deno.test("fails on a pipeline without a status", async () => {
  const { fetcher } = stub(() =>
    json([{ number: 1, event: "push", branch: "main", commit: "a", created: 1 }])
  )
  const read = await readWoodpeckerPipelines({
    baseUrl: BASE,
    token: TOKEN,
    repoId: 7,
    fetch: fetcher,
  })
  assertEquals(read, {
    success: false,
    output: null,
    error: "woodpecker answer is not a pipeline list",
  })
})

Deno.test("refuses a repoId that is not a positive integer without a request", async () => {
  const { calls, fetcher } = stub(() => json([]))
  for (const repoId of [0, -1, 1.5, NaN]) {
    const read = await readWoodpeckerPipelines({
      baseUrl: BASE,
      token: TOKEN,
      repoId,
      fetch: fetcher,
    })
    assert(!read.success)
    assertStringIncludes(read.error, "repoId")
  }
  assertEquals(calls.length, 0)
})

Deno.test("never puts the Woodpecker token in an error", async () => {
  const { fetcher } = stub(() => json({ message: `token ${TOKEN} expired` }, 401))
  const read = await readWoodpeckerPipelines({
    baseUrl: BASE,
    token: TOKEN,
    repoId: 7,
    fetch: fetcher,
  })
  assertEquals(read, {
    success: false,
    output: null,
    error: "woodpecker answered HTTP 401: token <REDACTED:TOKEN> expired",
  })
})
