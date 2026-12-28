import { assert, assertEquals, assertStrictEquals } from "@std/assert"
import { mailpitSettings } from "./services.ts"
import { withMail } from "./mailpit.ts"

const recipient = "own@example.test"
const own = { ID: "ours", To: [{ Address: recipient }] }

const other = { ID: "other", To: [{ Address: "other@example.test" }] }
const delivered = { ...own, ID: "different" }
const deleted = [{ IDs: ["ours"] }]
const failure = new Error("assertion failed")
const expired = new DOMException("deadline expired", "TimeoutError")

type Reply = "headers" | "body" | "error body" | "invalid" | "error" | "ok"

/** Drive the deadline at a specific fetch or body read without waiting for real time. */
function reply(kind: Reply, timer: AbortController): Response {
  switch (kind) {
    case "headers":
      timer.abort(expired)
      throw timer.signal.reason
    case "body":
    case "error body":
      return new Response(
        new ReadableStream({
          pull(controller) {
            timer.signal.addEventListener("abort", () => controller.error(timer.signal.reason))
            timer.abort(expired)
          },
        }),
        { status: kind === "body" ? 200 : 503 },
      )
    case "error":
      return new Response("failed", { status: 503 })
    case "invalid":
      return new Response("{")
    case "ok":
      return Response.json(delivered)
  }
}

/** Record requests even if an earlier failure masks a cleanup error. */
async function run(options: {
  search?: Reply
  messages?: unknown[]
  read?: Reply
  assertion?: Error
  cleanup?: Reply
}) {
  const timers: AbortController[] = []
  const requests: string[] = []
  const deletes: unknown[] = []
  const signals: (AbortSignal | null | undefined)[] = []
  const original = globalThis.fetch
  const timeout = AbortSignal.timeout
  AbortSignal.timeout = (ms) => {
    assertEquals(ms, 5000)
    const timer = new AbortController()
    timers.push(timer)
    return timer.signal
  }
  let checked = false
  globalThis.fetch = (input, init) => {
    const url = new URL(String(input))
    requests.push(url.pathname)
    signals.push(init?.signal)
    const timer = timers[0]
    if (init?.method === "DELETE") {
      deletes.push(JSON.parse(String(init.body)))
      return Promise.resolve(reply(options.cleanup ?? "ok", timers[1]))
    }
    if (url.pathname === "/api/v1/search") {
      assertEquals(url.searchParams.get("query"), `to:${recipient}`)
      if (options.search) return Promise.resolve(reply(options.search, timer))
      if (requests.length === 2) timer.abort(expired)
      assert(requests.length <= 2, "polling continued after the deadline")
      return Promise.resolve(Response.json({ messages: options.messages ?? [own] }))
    }
    return Promise.resolve(reply(options.read ?? "ok", timer))
  }
  try {
    const error = await withMail(mailpitSettings(), recipient, (mail) => {
      checked = true
      assertEquals(mail, delivered)
      if (options.assertion) throw options.assertion
    }).catch((cause) => cause)
    assertEquals(timers.length, deletes.length + 1)
    for (const [index, path] of requests.entries()) {
      const timer = timers[path === "/api/v1/messages" ? 1 : 0]
      assertStrictEquals(signals[index], timer.signal, `wrong deadline for ${path}`)
    }
    return { error, requests, deletes, checked }
  } finally {
    globalThis.fetch = original
    AbortSignal.timeout = timeout
  }
}

for (const kind of ["headers", "body", "invalid", "error"] as const) {
  Deno.test(`Mailpit search failure (${kind}) leaves the mailbox alone`, async () => {
    const result = await run({ search: kind })
    assertEquals(result.requests, ["/api/v1/search"])
    assertEquals(result.deletes, [])
    assertFailure(result.error, kind)
  })

  Deno.test(`Mailpit read failure (${kind}) deletes the search ID`, async () => {
    const result = await run({ read: kind })
    assertEquals(result.checked, false)
    assertEquals(result.deletes, deleted)
    assertFailure(result.error, kind)
  })
}

function assertFailure(error: Error, kind: Reply) {
  if (kind === "invalid") assert(error instanceof SyntaxError)
  else if (kind === "error" || kind === "error body") assert(error.message.includes("HTTP 503"))
  else assertStrictEquals(error, expired)
}

Deno.test("Mailpit stops polling without deleting unrelated or invalid matches", async () => {
  const result = await run({
    messages: [other, ...["", "  ", null, 1].map((ID) => ({ ...own, ID }))],
  })
  assertEquals(result.requests, ["/api/v1/search", "/api/v1/search"])
  assertEquals(result.deletes, [])
  assertStrictEquals(result.error, expired)
})

Deno.test("Mailpit reads and deletes only the first exact match among duplicates", async () => {
  const result = await run({ messages: [other, own, { ...own, ID: "duplicate" }] })
  assertEquals(result.error, undefined)
  assert(result.checked)
  assertEquals(result.requests, ["/api/v1/search", "/api/v1/message/ours", "/api/v1/messages"])
  assertEquals(result.deletes, deleted)
})

for (const cleanup of ["headers", "error body", "error"] as const) {
  Deno.test(`Mailpit reports a cleanup failure (${cleanup}) after success`, async () => {
    const result = await run({ cleanup })
    assert(result.checked)
    assertEquals(result.deletes, deleted)
    assertFailure(result.error, cleanup)
  })
}

Deno.test("Mailpit preserves a read failure when deletion fails", async () => {
  const result = await run({ read: "body", cleanup: "error" })
  assertEquals(result.deletes, deleted)
  assertStrictEquals(result.error, expired)
})

for (const cleanup of ["ok", "error"] as const) {
  Deno.test(`Mailpit deletes and preserves a failed assertion (cleanup ${cleanup})`, async () => {
    const result = await run({ assertion: failure, cleanup })
    assertEquals(result.deletes, deleted)
    assertStrictEquals(result.error, failure)
  })
}
