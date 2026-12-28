import { assertEquals } from "@std/assert"
import { sendUmamiEvent, type UmamiEventOptions } from "./umami.ts"

const WEBSITE = "019a3b1c-7d2e-7f00-8a00-0123456789ab"

/** A fetch stub that records each request's address and init, and answers from `respond`. */
const stub = (respond: (init: RequestInit) => Response | Promise<Response>) => {
  const calls: { url: string; init: RequestInit }[] = []
  const fetcher = ((input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init })
    return Promise.resolve(respond(init))
  }) as typeof fetch
  return { calls, fetcher }
}

const event = (fetcher: typeof fetch, extra: Partial<UmamiEventOptions> = {}) =>
  sendUmamiEvent({
    baseUrl: `https://stats.example.com`,
    websiteId: WEBSITE,
    name: `signed-up`,
    url: `/welcome`,
    hostname: `app.example.com`,
    fetch: fetcher,
    ...extra,
  })

Deno.test(`posts the event as JSON with keepalive to /api/send`, async () => {
  const { calls, fetcher } = stub(() => new Response(`{"cache":"x"}`))
  const result = await event(fetcher, {
    data: { plan: `pro`, seats: 3, trial: false },
    language: `en-US`,
    screen: `1920x1080`,
    title: `Welcome`,
    referrer: `https://search.example/`,
  })
  assertEquals(result, { success: true, output: null, error: `` })
  assertEquals(calls.length, 1)
  const [{ url, init }] = calls
  assertEquals(url, `https://stats.example.com/api/send`)
  assertEquals(init.method, `POST`)
  assertEquals(new Headers(init.headers).get(`content-type`), `application/json`)
  assertEquals(init.keepalive, true)
  assertEquals(init.credentials, `omit`)
  assertEquals(JSON.parse(String(init.body)), {
    type: `event`,
    payload: {
      website: WEBSITE,
      name: `signed-up`,
      data: { plan: `pro`, seats: 3, trial: false },
      url: `/welcome`,
      hostname: `app.example.com`,
      language: `en-US`,
      screen: `1920x1080`,
      title: `Welcome`,
      referrer: `https://search.example/`,
    },
  })
})

Deno.test(`keeps a base path and leaves out absent optional fields`, async () => {
  const { calls, fetcher } = stub(() => new Response(null, { status: 200 }))
  const result = await event(fetcher, { baseUrl: `https://example.com/umami/` })
  assertEquals(result.success, true)
  assertEquals(calls[0].url, `https://example.com/umami/api/send`)
  assertEquals(JSON.parse(String(calls[0].init.body)), {
    type: `event`,
    payload: { website: WEBSITE, name: `signed-up`, url: `/welcome`, hostname: `app.example.com` },
  })
})

Deno.test(`refuses a website id that is no UUID without a request`, async () => {
  const { calls, fetcher } = stub(() => new Response(null))
  assertEquals(await event(fetcher, { websiteId: `site-1` }), {
    success: false,
    output: null,
    error: `invalid options: websiteId must be a UUID`,
    status: null,
  })
  assertEquals(calls.length, 0)
})

Deno.test(`refuses a base URL that is not http or https without a request`, async () => {
  const { calls, fetcher } = stub(() => new Response(null))
  const result = await event(fetcher, { baseUrl: `ftp://stats.example.com` })
  assertEquals(result.error, `invalid options: baseUrl must be an http or https URL`)
  assertEquals(calls.length, 0)
})

Deno.test(`refuses an empty event name without a request`, async () => {
  const { calls, fetcher } = stub(() => new Response(null))
  const result = await event(fetcher, { name: `` })
  assertEquals(result.error, `invalid options: name must be 1 to 50 characters`)
  assertEquals(calls.length, 0)
})

Deno.test(`refuses an event name longer than 50 characters without a request`, async () => {
  const { calls, fetcher } = stub(() => new Response(null))
  assertEquals((await event(fetcher, { name: `a`.repeat(50) })).success, true)
  const result = await event(fetcher, { name: `a`.repeat(51) })
  assertEquals(result.error, `invalid options: name must be 1 to 50 characters`)
  assertEquals(calls.length, 1)
})

Deno.test(`fails with the status on a non-2xx answer`, async () => {
  const { fetcher } = stub(() => new Response(`{"error":"bad"}`, { status: 400 }))
  assertEquals(await event(fetcher), {
    success: false,
    output: null,
    error: `send failed (HTTP 400)`,
    status: 400,
  })
})

Deno.test(`fails without throwing when fetch throws`, async () => {
  const { fetcher } = stub(() => Promise.reject(new TypeError(`connection refused`)))
  const result = await event(fetcher)
  assertEquals(result.success, false)
  assertEquals(result.output, null)
  assertEquals((result as { status: unknown }).status, null)
})

Deno.test(`gives up after requestTimeoutMs when Umami does not answer`, async () => {
  const { fetcher } = stub((init) =>
    new Promise((_, reject) =>
      init.signal?.addEventListener(`abort`, () => reject(init.signal?.reason))
    )
  )
  const result = await event(fetcher, { requestTimeoutMs: 20 })
  assertEquals(result.error, `request failed (request timed out after 20 ms)`)
})

Deno.test(`asks fetch not to follow redirects`, async () => {
  const { calls, fetcher } = stub(() => new Response(null, { status: 200 }))
  await event(fetcher)
  assertEquals(calls[0].init.redirect, `manual`)
})

Deno.test(`fails closed on HTTP redirects without leaking Location`, async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true
      },
    })
    const { fetcher } = stub(() =>
      new Response(body, {
        status,
        headers: { Location: `https://elsewhere.example.invalid/secret-path` },
      })
    )
    const result = await event(fetcher)
    assertEquals(result, {
      success: false,
      output: null,
      error: `send failed (answered with a redirect (${status}))`,
      status,
    })
    assertEquals(cancelled, true)
  }
})

Deno.test(`fails closed on an opaqueredirect response`, async () => {
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true
    },
  })
  const opaque = new Response(body, { status: 200 })
  Object.defineProperty(opaque, `type`, { value: `opaqueredirect` })
  const { fetcher } = stub(() => opaque)
  const result = await event(fetcher)
  assertEquals(result, {
    success: false,
    output: null,
    error: `send failed (answered with a redirect (200))`,
    status: 200,
  })
  assertEquals(cancelled, true)
})
