import { assert, assertEquals, assertRejects } from "@std/assert"
import { type TurnstileResult, verifyTurnstile } from "./turnstile.ts"

const SECRET = "1x0000000000000000000000000000000AA"
const TOKEN = "XXXX.DUMMY.TOKEN.XXXX"
// Real replies from Cloudflare for the "always passes" and "always fails" test secrets.
const PASSED = `{"challenge_ts":"2026-12-15T00:00:00.000Z","error-codes":[],` +
  `"hostname":"example.com","metadata":{"result_with_testing_key":true},"success":true}`
const REFUSED = `{"error-codes":["invalid-input-response"],"success":false,"messages":[],` +
  `"metadata":{"result_with_testing_key":true}}`

interface Call {
  input: string
  init: RequestInit
}

/** A fake `fetch` that records each call and answers with `reply`. */
function fakeFetch(reply: (init: RequestInit) => Promise<Response> | Response) {
  const calls: Call[] = []
  const fetch = ((input: string, init: RequestInit) => {
    calls.push({ input, init })
    return Promise.resolve().then(() => reply(init))
  }) as typeof globalThis.fetch
  return { calls, fetch }
}

function answering(body: string, status = 200) {
  return fakeFetch(() => new Response(body, { status }))
}

Deno.test("verifyTurnstile passes a token Cloudflare accepts", async () => {
  const { fetch } = answering(PASSED)
  assertEquals(await verifyTurnstile({ secret: SECRET, token: TOKEN, fetch }), {
    success: true,
    errorCodes: [],
  })
})

Deno.test("verifyTurnstile refuses a token Cloudflare refuses, with its error codes", async () => {
  const { fetch } = answering(REFUSED)
  assertEquals(await verifyTurnstile({ secret: SECRET, token: TOKEN, fetch }), {
    success: false,
    errorCodes: ["invalid-input-response"],
  })
})

Deno.test("verifyTurnstile passes a spent token's timeout-or-duplicate code through", async () => {
  const { fetch } = answering(`{"success":false,"error-codes":["timeout-or-duplicate"]}`)
  assertEquals(await verifyTurnstile({ secret: SECRET, token: TOKEN, fetch }), {
    success: false,
    errorCodes: ["timeout-or-duplicate"],
  })
})

Deno.test("verifyTurnstile reports no error codes when a refusal carries none", async () => {
  const { fetch } = answering(`{"success":false}`)
  assertEquals(await verifyTurnstile({ secret: SECRET, token: TOKEN, fetch }), {
    success: false,
    errorCodes: [],
  })
})

Deno.test("verifyTurnstile refuses a missing token without calling Cloudflare", async () => {
  for (const token of [undefined, null, ""]) {
    const { calls, fetch } = answering(PASSED)
    assertEquals(await verifyTurnstile({ secret: SECRET, token, fetch }), {
      success: false,
      errorCodes: ["missing-input-response"],
    })
    assertEquals(calls.length, 0)
  }
})

Deno.test("verifyTurnstile refuses a token over 2048 characters without a request", async () => {
  const { calls, fetch } = answering(PASSED)
  assertEquals(await verifyTurnstile({ secret: SECRET, token: "a".repeat(2049), fetch }), {
    success: false,
    errorCodes: ["invalid-input-response"],
  })
  assertEquals(calls.length, 0)
})

Deno.test("verifyTurnstile sends a token of exactly 2048 characters", async () => {
  const { calls, fetch } = answering(PASSED)
  const result = await verifyTurnstile({ secret: SECRET, token: "a".repeat(2048), fetch })
  assertEquals(result.success, true)
  assertEquals(calls.length, 1)
})

Deno.test("verifyTurnstile POSTs secret and token as a form, not following redirects", async () => {
  const { calls, fetch } = answering(PASSED)
  await verifyTurnstile({ secret: SECRET, token: TOKEN, fetch })
  const [{ input, init }] = calls
  assertEquals(input, "https://challenges.cloudflare.com/turnstile/v0/siteverify")
  assertEquals(init.method, "POST")
  assertEquals(init.redirect, "manual")
  assertEquals(new Headers(init.headers).get("accept"), "application/json")
  assert(init.signal instanceof AbortSignal)
  assert(init.body instanceof URLSearchParams)
  assertEquals([...init.body], [["secret", SECRET], ["response", TOKEN]])
})

Deno.test("verifyTurnstile sends remoteip only when given", async () => {
  const { calls, fetch } = answering(PASSED)
  await verifyTurnstile({ secret: SECRET, token: TOKEN, remoteIp: "192.0.2.1", fetch })
  await verifyTurnstile({ secret: SECRET, token: TOKEN, fetch })
  const [given, absent] = calls.map((call) => call.init.body as URLSearchParams)
  assertEquals(given.get("remoteip"), "192.0.2.1")
  assertEquals(absent.has("remoteip"), false)
})

Deno.test("verifyTurnstile fails closed when Cloudflare cannot be reached", async () => {
  const { fetch } = fakeFetch(() => Promise.reject(new TypeError("connection refused")))
  assertEquals(await verifyTurnstile({ secret: SECRET, token: TOKEN, fetch }), {
    success: false,
    errorCodes: ["network-error"],
  })
})

Deno.test("verifyTurnstile fails closed when Cloudflare does not answer in time", async () => {
  const { fetch } = fakeFetch((init) =>
    new Promise<Response>((_, reject) => {
      const signal = init.signal!
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
  )
  assertEquals(await verifyTurnstile({ secret: SECRET, token: TOKEN, fetch, timeoutMs: 5 }), {
    success: false,
    errorCodes: ["timeout"],
  })
})

Deno.test("verifyTurnstile fails closed on a non-2xx status, even with a pass", async () => {
  for (const status of [500, 302]) {
    const { fetch } = answering(PASSED, status)
    assertEquals(await verifyTurnstile({ secret: SECRET, token: TOKEN, fetch }), {
      success: false,
      errorCodes: ["bad-status"],
    })
  }
})

Deno.test("verifyTurnstile fails closed on a reply that is not JSON", async () => {
  const { fetch } = answering("<html>bad gateway</html>")
  assertEquals(await verifyTurnstile({ secret: SECRET, token: TOKEN, fetch }), {
    success: false,
    errorCodes: ["invalid-reply"],
  })
})

Deno.test("verifyTurnstile fails closed on a reply whose success is not a boolean", async () => {
  const { fetch } = answering(`{"success":"true"}`)
  assertEquals(await verifyTurnstile({ secret: SECRET, token: TOKEN, fetch }), {
    success: false,
    errorCodes: ["invalid-reply"],
  })
})

Deno.test("verifyTurnstile fails closed on a reply over 64 KiB", async () => {
  const padded = PASSED.replace(`"success":true`, `"pad":"${"a".repeat(64 * 1024)}","success":true`)
  const { fetch } = answering(padded)
  assertEquals(await verifyTurnstile({ secret: SECRET, token: TOKEN, fetch }), {
    success: false,
    errorCodes: ["invalid-reply"],
  })
})

Deno.test("verifyTurnstile throws on an empty secret without calling Cloudflare", async () => {
  const { calls, fetch } = answering(PASSED)
  await assertRejects(
    () => verifyTurnstile({ secret: "", token: TOKEN, fetch }),
    Error,
    "secret",
  )
  assertEquals(calls.length, 0)
})

Deno.test("verifyTurnstile never puts the secret in a result", async () => {
  const secret = "RECOGNISABLE-SECRET-4f1c"
  const replies: Array<(init: RequestInit) => Promise<Response> | Response> = [
    () => Promise.reject(new TypeError(`refused ${secret}`)),
    () => new Response(`<p>${secret}</p>`, { status: 500 }),
    () => new Response(`{"success":"${secret}"}`),
    () => new Response(`not json ${secret}`),
    () => new Response(`{"success":false,"x":"${"a".repeat(64 * 1024)}${secret}"}`),
    (init) =>
      new Promise<Response>((_, reject) => {
        init.signal!.addEventListener("abort", () => reject(new Error(secret)), { once: true })
      }),
  ]
  const results: TurnstileResult[] = []
  for (const reply of replies) {
    const { fetch } = fakeFetch(reply)
    results.push(await verifyTurnstile({ secret, token: TOKEN, fetch, timeoutMs: 5 }))
  }
  for (const token of [null, "a".repeat(2049)]) {
    results.push(await verifyTurnstile({ secret, token, fetch: answering(PASSED).fetch }))
  }
  for (const result of results) {
    assertEquals(result.success, false)
    assert(!JSON.stringify(result).includes(secret), JSON.stringify(result))
  }
})

Deno.test("verifyTurnstile's missing-secret error quotes none of its inputs", async () => {
  const error = await assertRejects(() => verifyTurnstile({ secret: "", token: TOKEN }))
  assert(error instanceof Error)
  assert(!`${error.message}${error.stack}`.includes(TOKEN))
})
