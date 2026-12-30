import { assertEquals, assertRejects, assertStrictEquals, assertStringIncludes } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import {
  DEFAULT_MAX_REDIRECTS,
  defaultFetcher,
  type Fetcher,
  safeFetch,
  SafeFetchMethod,
  tryCancelResponseBody,
} from "./safe-fetch.ts"
import { withProperties } from "@integration-testing"
import { fakeFetch } from "./_fake-fetcher.test.ts"
import { type DnsResolver, UrlValidationError, validatePublicUrl } from "./url-policy.ts"

/** Obviously fake credentials: what a caller's headers would carry in production. */
const FAKE_AUTHORIZATION = "Bearer not-a-real-token"
const FAKE_COOKIE = "session=not-a-real-session"

/** The part of both fake credentials that must never reach the second site. */
const SECRET_FRAGMENT = "not-a-real"

/** Deterministic resolver: one host answers private, everything else public. */
const ALWAYS_PUBLIC: DnsResolver = {
  resolve: (host: string) => {
    if (host.endsWith("evil.test")) return Promise.resolve(["10.0.0.1"])
    return Promise.resolve(["93.184.216.34"])
  },
}

/**
 * The error `promise` rejects with, or a thrown failure when it is still pending after
 * `limitMs`, so a call that hangs fails the test instead of stalling the run.
 */
async function settleWithin(promise: Promise<unknown>, limitMs = 1000): Promise<unknown> {
  let guard: ReturnType<typeof setTimeout> | undefined
  const pending = new Promise<"pending">((resolve) => {
    guard = setTimeout(() => resolve("pending"), limitMs)
  })
  try {
    const outcome = await Promise.race([
      promise.then(() => "resolved" as const, (error: unknown) => ({ error })),
      pending,
    ])
    if (outcome === "pending") throw new Error(`still pending after ${limitMs} ms`)
    if (outcome === "resolved") throw new Error("resolved instead of rejecting")
    return outcome.error
  } finally {
    clearTimeout(guard)
  }
}

interface Step {
  url: string
  status?: number
  location?: string
  body?: string
  headers?: Record<string, string>
  method?: string
}

/**
 * A `Fetcher` that replays a fixed script and asserts the URL of every call.
 *
 * A mismatch is returned as a 599 instead of thrown, so a test that drifts off
 * the planned chain fails on the assertion it cares about rather than on an
 * unrelated exception.
 */
function fakeFetcher(
  steps: Step[],
): {
  fetcher: Fetcher
  getCalls: () => number
  methods: string[]
  sentHeaders: (Record<string, string> | undefined)[]
} {
  let calls = 0
  const methods: string[] = []
  const sentHeaders: (Record<string, string> | undefined)[] = []
  const fetcher: Fetcher = {
    fetch(input, init) {
      const step = steps[calls]
      calls++
      methods.push(init.method ?? "")
      sentHeaders.push(init.headers)
      // Confirm the URL the caller is asking for matches the planned step.
      if (!step || step.url !== input) {
        return Promise.resolve(
          new Response(`<html>unexpected fetch: ${input} (expected ${step?.url})</html>`, {
            status: 599,
          }),
        )
      }
      const headers = { ...step.headers }
      if (step.location) headers.location = step.location
      return fakeFetch(input, init, {
        status: step.status ?? 200,
        headers,
        body: step.body ?? `<html>ok:${input}</html>`,
      })
    },
  }
  return { fetcher, getCalls: () => calls, methods, sentHeaders }
}

/**
 * A `Location` the URL parser refuses outright.
 *
 * `http://[` opens an IPv6 literal and never closes it, which is the shape a
 * hostile upstream would use to make the client throw from inside its own
 * parser rather than from its policy.
 */
const UNPARSEABLE_LOCATION = "http://["

/**
 * One redirect whose body is an open stream that counts its cancellations.
 *
 * The stream is never closed on purpose: an unread, unclosed body is exactly
 * the socket a refused chain is not allowed to leave behind, so `cancelled()`
 * is the only thing that can end it.
 */
function redirectWithCountedBody(
  location: string | undefined,
): { fetcher: Fetcher; cancelled: () => number } {
  let cancelled = 0
  const fetcher: Fetcher = {
    fetch() {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]))
        },
        cancel() {
          cancelled++
        },
      })
      return Promise.resolve(
        new Response(stream, {
          status: 302,
          headers: location === undefined ? undefined : { location },
        }),
      )
    },
  }
  return { fetcher, cancelled: () => cancelled }
}

/** A fetcher that records the URLs it was asked for, always answering 200. */
function recordingFetcher(): { fetcher: Fetcher; urls: string[] } {
  const urls: string[] = []
  const fetcher: Fetcher = {
    fetch(input) {
      urls.push(input)
      return Promise.resolve(new Response("ok", { status: 200 }))
    },
  }
  return { fetcher, urls }
}

describe("tryCancelResponseBody", () => {
  it("resolves when the body is absent", async () => {
    await tryCancelResponseBody(new Response())
  })

  it("resolves after the body has been consumed", async () => {
    const response = new Response("done")
    await response.text()
    await tryCancelResponseBody(response)
  })

  it("attempts cancellation once and resolves even when cancel rejects", async () => {
    const body = new ReadableStream<Uint8Array>()
    let attempts = 0
    body.cancel = () => {
      attempts++
      return Promise.reject(new Error("cancel failed"))
    }
    await tryCancelResponseBody(new Response(body))
    assertEquals(attempts, 1)
  })

  it("waits for cancellation of an unread body and cancels only once", async () => {
    const body = new ReadableStream<Uint8Array>()
    const cancelled = Promise.withResolvers<void>()
    let attempts = 0
    body.cancel = () => {
      attempts++
      return cancelled.promise
    }
    const result = tryCancelResponseBody(new Response(body))
    assertEquals(await Promise.race([result, "pending"]), "pending")
    cancelled.resolve()
    await result
    assertEquals(attempts, 1)
  })
})

describe("safeFetch", () => {
  it("returns the response on a 200 with no redirects", async () => {
    const { fetcher } = fakeFetcher([
      { url: "https://example.com/page", status: 200, body: "<html>hi</html>" },
    ])
    const result = await safeFetch("https://example.com/page", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
    })
    assertEquals(result.url, "https://example.com/page")
    assertEquals(result.response.status, 200)
    assertEquals(await result.response.text(), "<html>hi</html>")
  })

  it("follows a single 302 redirect to a public host", async () => {
    const { fetcher } = fakeFetcher([
      { url: "https://example.com/old", status: 302, location: "/new" },
      { url: "https://example.com/new", status: 200, body: "<html>ok</html>" },
    ])
    const result = await safeFetch("https://example.com/old", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
    })
    assertEquals(result.url, "https://example.com/new")
    assertEquals(result.response.status, 200)
  })

  it("follows up to MAX_REDIRECTS hops then accepts the body", async () => {
    const hops: Step[] = []
    for (let i = 0; i < DEFAULT_MAX_REDIRECTS; i++) {
      hops.push({ url: `https://example.com/h${i}`, status: 301, location: `/h${i + 1}` })
    }
    hops.push({ url: `https://example.com/h${DEFAULT_MAX_REDIRECTS}`, status: 200, body: "ok" })
    const { fetcher } = fakeFetcher(hops)
    const result = await safeFetch("https://example.com/h0", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
    })
    assertEquals(result.url, `https://example.com/h${DEFAULT_MAX_REDIRECTS}`)
  })

  it("rejects when the redirect count exceeds the cap", async () => {
    const hops: Step[] = []
    for (let i = 0; i <= DEFAULT_MAX_REDIRECTS; i++) {
      hops.push({ url: `https://example.com/h${i}`, status: 301, location: `/h${i + 1}` })
    }
    const { fetcher } = fakeFetcher(hops)
    await assertRejects(
      () => safeFetch("https://example.com/h0", { fetcher, resolver: ALWAYS_PUBLIC }),
      UrlValidationError,
      "redirects",
    )
  })

  it("rejects a redirect response with no Location header", async () => {
    const { fetcher } = fakeFetcher([{ url: "https://example.com/p", status: 302 }])
    await assertRejects(
      () => safeFetch("https://example.com/p", { fetcher, resolver: ALWAYS_PUBLIC }),
      UrlValidationError,
      "Location",
    )
  })

  // ── Redirect targets go back through the policy ──────────────────────────

  it("rejects a redirect to a host that resolves private", async () => {
    const { fetcher } = fakeFetcher([
      { url: "https://example.com/old", status: 302, location: "https://internal.evil.test/x" },
    ])
    await assertRejects(
      () => safeFetch("https://example.com/old", { fetcher, resolver: ALWAYS_PUBLIC }),
      UrlValidationError,
      "non-public",
    )
  })

  it("rejects a redirect to localhost", async () => {
    const { fetcher } = fakeFetcher([
      { url: "https://example.com/old", status: 301, location: "http://localhost/admin" },
    ])
    await assertRejects(
      () => safeFetch("https://example.com/old", { fetcher, resolver: ALWAYS_PUBLIC }),
      UrlValidationError,
      "special-use",
    )
  })

  it("rejects a redirect to a javascript: scheme", async () => {
    // A browser would never pass `javascript:` through Location, but the client
    // cannot trust upstream. The policy must reject it, and nothing may be
    // fetched under that Location.
    const { fetcher, getCalls } = fakeFetcher([
      { url: "https://example.com/old", status: 302, location: "javascript:alert(1)" },
    ])
    await assertRejects(
      () => safeFetch("https://example.com/old", { fetcher, resolver: ALWAYS_PUBLIC }),
      UrlValidationError,
    )
    assertEquals(getCalls(), 1)
  })

  it("rejects a redirect with userinfo", async () => {
    const { fetcher } = fakeFetcher([
      { url: "https://example.com/old", status: 302, location: "https://user:pass@example.com/n" },
    ])
    await assertRejects(
      () => safeFetch("https://example.com/old", { fetcher, resolver: ALWAYS_PUBLIC }),
      UrlValidationError,
      "credentials",
    )
  })

  it("rejects a redirect to a numeric private literal", async () => {
    const { fetcher } = fakeFetcher([
      { url: "https://example.com/old", status: 302, location: "http://169.254.169.254/latest" },
    ])
    await assertRejects(
      () => safeFetch("https://example.com/old", { fetcher, resolver: ALWAYS_PUBLIC }),
      UrlValidationError,
      "non-public",
    )
  })

  it("rejects a redirect with an oversized hostname without calling DNS", async () => {
    const lookups: string[] = []
    const resolver: DnsResolver = {
      resolve(host: string) {
        lookups.push(host)
        return Promise.resolve(["93.184.216.34"])
      },
    }
    const longHost = `${".".repeat(100_000)}a`
    const { fetcher, getCalls } = fakeFetcher([
      { url: "https://example.com/old", status: 302, location: `https://${longHost}/` },
    ])
    const error = await assertRejects(
      () => safeFetch("https://example.com/old", { fetcher, resolver }),
      UrlValidationError,
      "Hostname is too long",
    )
    assertEquals(error.code, "invalid_hostname")
    assertEquals(getCalls(), 1)
    assertEquals(lookups, ["example.com"])
  })

  it("rejects an initial URL that is not public", async () => {
    const { fetcher } = fakeFetcher([])
    await assertRejects(
      () => safeFetch("http://localhost/", { fetcher, resolver: ALWAYS_PUBLIC }),
      UrlValidationError,
      "special-use",
    )
  })

  it("applies the same policy to the initial URL and to each redirect", async () => {
    // Symmetry check: the exact URL a redirect refuses must also be refused as
    // a starting point, or the guard is only half-wired.
    const target = "https://internal.evil.test/landing"
    await assertRejects(
      () => validatePublicUrl(target, { resolver: ALWAYS_PUBLIC }),
      UrlValidationError,
      "non-public",
    )
    const { fetcher } = fakeFetcher([
      { url: "https://example.com/old", status: 302, location: target },
    ])
    await assertRejects(
      () => safeFetch("https://example.com/old", { fetcher, resolver: ALWAYS_PUBLIC }),
      UrlValidationError,
      "non-public",
    )
  })

  // ── Canonical form ───────────────────────────────────────────────────────

  it("resolves a relative Location against the current URL", async () => {
    const { fetcher } = fakeFetcher([
      { url: "https://example.com/section/page", status: 301, location: "../other" },
      { url: "https://example.com/other", status: 200, body: "ok" },
    ])
    const result = await safeFetch("https://example.com/section/page", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
    })
    assertEquals(result.url, "https://example.com/other")
  })

  it("resolves a protocol-relative Location against the current scheme", async () => {
    const { fetcher } = fakeFetcher([
      { url: "https://example.com/section/page", status: 301, location: "//example.com/other" },
      { url: "https://example.com/other", status: 200, body: "ok" },
    ])
    const result = await safeFetch("https://example.com/section/page", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
    })
    assertEquals(result.url, "https://example.com/other")
  })

  it("preserves the canonical lowercase host across redirects", async () => {
    const { fetcher } = fakeFetcher([
      { url: "https://example.com/old", status: 301, location: "https://EXAMPLE.com/new" },
      { url: "https://example.com/new", status: 200, body: "ok" },
    ])
    const result = await safeFetch("https://example.com/old", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
    })
    assertEquals(result.url, "https://example.com/new")
  })

  it("never echoes userinfo in the returned URL", async () => {
    const { fetcher } = fakeFetcher([
      { url: "https://example.com/old", status: 302, location: "https://EXAMPLE.com/new" },
      { url: "https://example.com/new", status: 200, body: "ok" },
    ])
    const result = await safeFetch("https://example.com/old", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
    })
    assertEquals(result.url.includes("@"), false)
    assertEquals(result.url.includes("user:"), false)
  })

  it("follows a scheme downgrade to http once the target is validated", async () => {
    const { fetcher } = fakeFetcher([
      { url: "https://example.com/old", status: 301, location: "http://example.com/new" },
      { url: "http://example.com/new", status: 200, body: "ok" },
    ])
    const result = await safeFetch("https://example.com/old", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
    })
    assertStringIncludes(result.url, "http://example.com/new")
  })

  it("stops at maxRedirects when the cap is lowered", async () => {
    const { fetcher, getCalls } = fakeFetcher([
      { url: "https://example.com/h0", status: 301, location: "/h1" },
      { url: "https://example.com/h1", status: 301, location: "/h2" },
      { url: "https://example.com/h2", status: 200, body: "ok" },
    ])
    await assertRejects(
      () =>
        safeFetch("https://example.com/h0", {
          fetcher,
          resolver: ALWAYS_PUBLIC,
          maxRedirects: 1,
        }),
      UrlValidationError,
      "redirects",
    )
    assertEquals(getCalls(), 2) // h0 and h1 — no h2
  })

  // ── Method handling ──────────────────────────────────────────────────────

  it("downgrades a POST to GET on a 303", async () => {
    const { fetcher, methods } = fakeFetcher([
      { url: "https://example.com/submit", status: 303, location: "/done" },
      { url: "https://example.com/done", status: 200, body: "ok" },
    ])
    await safeFetch("https://example.com/submit", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
      method: SafeFetchMethod.Post,
    })
    assertEquals(methods, ["POST", "GET"])
  })

  it("downgrades a POST to GET on a 301", async () => {
    const { fetcher, methods } = fakeFetcher([
      { url: "https://example.com/submit", status: 301, location: "/done" },
      { url: "https://example.com/done", status: 200, body: "ok" },
    ])
    await safeFetch("https://example.com/submit", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
      method: SafeFetchMethod.Post,
    })
    assertEquals(methods, ["POST", "GET"])
  })

  it("downgrades a PUT to GET on a 302", async () => {
    const { fetcher, methods } = fakeFetcher([
      { url: "https://example.com/submit", status: 302, location: "/done" },
      { url: "https://example.com/done", status: 200, body: "ok" },
    ])
    await safeFetch("https://example.com/submit", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
      method: SafeFetchMethod.Put,
    })
    assertEquals(methods, ["PUT", "GET"])
  })

  it("keeps a HEAD request a HEAD across a 301", async () => {
    // RFC 9110 §15.4 rewrites the method of a 301/302/303 to GET only when it is
    // not already GET or HEAD. Rewriting HEAD downloads the body the caller
    // explicitly asked not to be sent.
    const { fetcher, methods } = fakeFetcher([
      { url: "https://example.com/probe", status: 301, location: "/moved" },
      { url: "https://example.com/moved", status: 200, body: "ok" },
    ])
    await safeFetch("https://example.com/probe", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
      method: SafeFetchMethod.Head,
    })
    assertEquals(methods, ["HEAD", "HEAD"])
  })

  it("keeps a HEAD request a HEAD across a 303", async () => {
    const { fetcher, methods } = fakeFetcher([
      { url: "https://example.com/probe", status: 303, location: "/moved" },
      { url: "https://example.com/moved", status: 200, body: "ok" },
    ])
    await safeFetch("https://example.com/probe", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
      method: SafeFetchMethod.Head,
    })
    assertEquals(methods, ["HEAD", "HEAD"])
  })

  it("preserves the method on a 308", async () => {
    const { fetcher, methods } = fakeFetcher([
      { url: "https://example.com/submit", status: 308, location: "/done" },
      { url: "https://example.com/done", status: 200, body: "ok" },
    ])
    await safeFetch("https://example.com/submit", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
      method: SafeFetchMethod.Post,
    })
    assertEquals(methods, ["POST", "POST"])
  })

  it("preserves the method on a 307", async () => {
    const { fetcher, methods } = fakeFetcher([
      { url: "https://example.com/submit", status: 307, location: "/done" },
      { url: "https://example.com/done", status: 200, body: "ok" },
    ])
    await safeFetch("https://example.com/submit", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
      method: SafeFetchMethod.Post,
    })
    assertEquals(methods, ["POST", "POST"])
  })

  it("defaults to GET", async () => {
    const { fetcher, methods } = fakeFetcher([
      { url: "https://example.com/page", status: 200, body: "ok" },
    ])
    await safeFetch("https://example.com/page", { fetcher, resolver: ALWAYS_PUBLIC })
    assertEquals(methods, ["GET"])
  })

  // ── Caller headers across a redirect ─────────────────────────────────────

  it("sends the caller's headers with the request", async () => {
    const { fetcher, sentHeaders } = fakeFetcher([
      { url: "https://example.com/page", status: 200, body: "ok" },
    ])
    await safeFetch("https://example.com/page", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
      headers: { "User-Agent": "ts-libs-test", Authorization: FAKE_AUTHORIZATION },
    })
    // Lower-cased: the caller's headers go through the platform `Headers`, which
    // is where the names this module compares against come from.
    assertEquals(sentHeaders, [{
      "user-agent": "ts-libs-test",
      authorization: FAKE_AUTHORIZATION,
    }])
  })

  it("keeps the credential headers on a same-origin redirect", async () => {
    const { fetcher, sentHeaders } = fakeFetcher([
      { url: "https://example.com/old", status: 302, location: "/new" },
      { url: "https://example.com/new", status: 200, body: "ok" },
    ])
    await safeFetch("https://example.com/old", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
      headers: { Authorization: FAKE_AUTHORIZATION, Cookie: FAKE_COOKIE },
    })
    assertEquals(sentHeaders[1], { authorization: FAKE_AUTHORIZATION, cookie: FAKE_COOKIE })
  })

  it("drops the authorization header when a redirect changes site", async () => {
    const { fetcher, sentHeaders } = fakeFetcher([
      { url: "https://example.com/old", status: 302, location: "https://other.example/landing" },
      { url: "https://other.example/landing", status: 200, body: "ok" },
    ])
    await safeFetch("https://example.com/old", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
      headers: { Authorization: FAKE_AUTHORIZATION },
    })
    assertEquals(sentHeaders[0], { authorization: FAKE_AUTHORIZATION })
    assertEquals(sentHeaders[1], {})
  })

  it("drops the cookie and proxy-authorization headers when a redirect changes site", async () => {
    const { fetcher, sentHeaders } = fakeFetcher([
      { url: "https://example.com/old", status: 302, location: "https://other.example/landing" },
      { url: "https://other.example/landing", status: 200, body: "ok" },
    ])
    await safeFetch("https://example.com/old", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
      headers: { Cookie: FAKE_COOKIE, "Proxy-Authorization": FAKE_AUTHORIZATION },
    })
    assertEquals(sentHeaders[1], {})
  })

  it("drops a credential header however the caller spelled it", async () => {
    const { fetcher, sentHeaders } = fakeFetcher([
      { url: "https://example.com/old", status: 302, location: "https://other.example/landing" },
      { url: "https://other.example/landing", status: 200, body: "ok" },
    ])
    await safeFetch("https://example.com/old", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
      headers: { AUTHORIZATION: FAKE_AUTHORIZATION, cookie: FAKE_COOKIE },
    })
    assertEquals(sentHeaders[1], {})
  })

  it("keeps a non-credential header when a redirect changes site", async () => {
    const { fetcher, sentHeaders } = fakeFetcher([
      { url: "https://example.com/old", status: 302, location: "https://other.example/landing" },
      { url: "https://other.example/landing", status: 200, body: "ok" },
    ])
    await safeFetch("https://example.com/old", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
      headers: { "User-Agent": "ts-libs-test", Authorization: FAKE_AUTHORIZATION },
    })
    assertEquals(sentHeaders[1], { "user-agent": "ts-libs-test" })
  })

  it("drops the credential headers when only the port changes", async () => {
    const { fetcher, sentHeaders } = fakeFetcher([
      { url: "https://example.com/old", status: 302, location: "https://example.com:8443/landing" },
      { url: "https://example.com:8443/landing", status: 200, body: "ok" },
    ])
    await safeFetch("https://example.com/old", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
      headers: { Authorization: FAKE_AUTHORIZATION },
    })
    assertEquals(sentHeaders[1], {})
  })

  it("drops the credential headers when a redirect downgrades the scheme", async () => {
    const { fetcher, sentHeaders } = fakeFetcher([
      { url: "https://example.com/old", status: 302, location: "http://example.com/landing" },
      { url: "http://example.com/landing", status: 200, body: "ok" },
    ])
    await safeFetch("https://example.com/old", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
      headers: { Authorization: FAKE_AUTHORIZATION },
    })
    assertEquals(sentHeaders[1], {})
  })

  it("keeps the credentials dropped on a later same-site hop", async () => {
    // Once dropped, gone for the rest of the chain. The third request here is
    // same-origin with the second, so a drop worked out afresh on each hop from
    // what the caller passed — instead of carried along — finds nothing to drop
    // and hands the token to the site that asked for the detour.
    const { fetcher, sentHeaders } = fakeFetcher([
      { url: "https://example.com/start", status: 302, location: "https://other.example/a" },
      { url: "https://other.example/a", status: 302, location: "/b" },
      { url: "https://other.example/b", status: 200, body: "ok" },
    ])
    await safeFetch("https://example.com/start", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
      headers: {
        Authorization: FAKE_AUTHORIZATION,
        Cookie: FAKE_COOKIE,
        "Proxy-Authorization": FAKE_AUTHORIZATION,
      },
    })
    assertEquals(sentHeaders[1], {})
    assertEquals(sentHeaders[2], {})
  })

  it("does not hand the credentials back when the chain returns to the first site", async () => {
    // Dropping them for one hop is not enough: a chain that bounces through a
    // third party and back must arrive without them, or the detour is a way of
    // asking the third party which credentials to replay.
    const { fetcher, sentHeaders } = fakeFetcher([
      { url: "https://example.com/old", status: 302, location: "https://other.example/bounce" },
      { url: "https://other.example/bounce", status: 302, location: "https://example.com/back" },
      { url: "https://example.com/back", status: 200, body: "ok" },
    ])
    await safeFetch("https://example.com/old", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
      headers: { Authorization: FAKE_AUTHORIZATION },
    })
    assertEquals(sentHeaders[2], {})
  })

  // ── Whatever shape the caller's headers arrive in ────────────────────────

  it("sends and drops the same headers whichever shape they arrive in", async () => {
    // A `Headers`, an array of pairs and a plain object are all shapes the
    // platform `fetch` takes, and a caller with a cast — or no types at all —
    // passes any of them. All three have to reach the first site and none of
    // them may reach the second.
    const shapes: [string, HeadersInit][] = [
      ["Headers", new Headers({ Authorization: FAKE_AUTHORIZATION, "User-Agent": "ts-libs-test" })],
      ["array of pairs", [["Authorization", FAKE_AUTHORIZATION], ["User-Agent", "ts-libs-test"]]],
      ["plain object", { Authorization: FAKE_AUTHORIZATION, "User-Agent": "ts-libs-test" }],
    ]
    for (const [shape, headers] of shapes) {
      const { fetcher, sentHeaders } = fakeFetcher([
        { url: "https://example.com/old", status: 302, location: "https://other.example/landing" },
        { url: "https://other.example/landing", status: 200, body: "ok" },
      ])
      await safeFetch("https://example.com/old", { fetcher, resolver: ALWAYS_PUBLIC, headers })
      assertEquals(sentHeaders[0], {
        authorization: FAKE_AUTHORIZATION,
        "user-agent": "ts-libs-test",
      }, shape)
      assertEquals(sentHeaders[1], { "user-agent": "ts-libs-test" }, shape)
    }
  })

  it("never lets a credential value cross a site under another name", async () => {
    // Read as a plain record, an array of pairs yields the indices as names —
    // `0`, `1` — with the whole pair as the value, so the secret crossed the
    // origin under a name no list of credential headers can match. The
    // assertion is on the values for that reason: a name nobody expected is
    // exactly the case it has to catch.
    const { fetcher, sentHeaders } = fakeFetcher([
      { url: "https://example.com/old", status: 302, location: "https://other.example/landing" },
      { url: "https://other.example/landing", status: 200, body: "ok" },
    ])
    const pairs: [string, string][] = [
      ["Authorization", FAKE_AUTHORIZATION],
      ["Cookie", FAKE_COOKIE],
    ]
    await safeFetch("https://example.com/old", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
      headers: pairs,
    })
    const crossed = Object.values(sentHeaders[1] ?? {}).join(" ")
    assertEquals(crossed.includes(SECRET_FRAGMENT), false, crossed)
  })

  it("refuses headers the platform will not parse", async () => {
    const { fetcher, getCalls } = fakeFetcher([
      { url: "https://example.com/page", status: 200, body: "ok" },
    ])
    const refused: HeadersInit[] = [
      // A pair that is not a pair, an invalid header name, and a value with a
      // newline in it — the last one being how a header injection is written.
      [["Authorization"]] as unknown as HeadersInit,
      { "User Agent": "ts-libs-test" },
      { Authorization: "Bearer x\r\nX-Injected: y" },
      42 as unknown as HeadersInit,
    ]
    for (const headers of refused) {
      const error = await assertRejects(
        () => safeFetch("https://example.com/page", { fetcher, resolver: ALWAYS_PUBLIC, headers }),
        UrlValidationError,
        "headers",
      )
      assertEquals(error.code, "invalid_format")
    }
    assertEquals(getCalls(), 0)
  })

  // ── Timeout, cancellation and the timer lifecycle ────────────────────────

  it("aborts an in-flight fetch when the timeout fires", async () => {
    let abortFired = false
    const slowFetcher: Fetcher = {
      fetch(_input, init) {
        return new Promise<Response>((_resolve, reject) => {
          const signal = init.signal
          if (!signal) return
          if (signal.aborted) {
            abortFired = true
            reject(new DOMException("aborted", "AbortError"))
            return
          }
          signal.addEventListener("abort", () => {
            abortFired = true
            reject(new DOMException("aborted", "AbortError"))
          })
        })
      },
    }
    await assertRejects(
      () =>
        safeFetch("https://example.com/slow", {
          fetcher: slowFetcher,
          resolver: ALWAYS_PUBLIC,
          timeoutMs: 5,
        }),
      DOMException,
      "aborted",
    )
    await new Promise((r) => setTimeout(r, 10))
    assertEquals(abortFired, true)
  })

  it("shares one timeout across every hop of the chain", async () => {
    // Two slow hops must not be allowed two budgets: the timer is created once,
    // before the first request, and cleared only in `finally`.
    let abortCount = 0
    const slowRedirectFetcher: Fetcher = {
      fetch(_input, init) {
        return new Promise<Response>((resolve, reject) => {
          const signal = init.signal
          const timer = setTimeout(
            () =>
              resolve(
                new Response(null, { status: 302, headers: { location: "https://example.com/b" } }),
              ),
            8,
          )
          signal?.addEventListener("abort", () => {
            clearTimeout(timer)
            abortCount++
            reject(new DOMException("aborted", "AbortError"))
          })
        })
      },
    }
    await assertRejects(
      () =>
        safeFetch("https://example.com/a", {
          fetcher: slowRedirectFetcher,
          resolver: ALWAYS_PUBLIC,
          timeoutMs: 20,
        }),
      DOMException,
      "aborted",
    )
    assertEquals(abortCount >= 1, true)
  })

  it("rejects with the timeout error when the first lookup never answers", async () => {
    let calls = 0
    const error = await settleWithin(
      safeFetch("https://example.com/", {
        fetcher: {
          fetch: () => {
            calls++
            return Promise.resolve(new Response("x", { status: 200 }))
          },
        },
        resolver: { resolve: () => new Promise<string[]>(() => {}) },
        timeoutMs: 5,
      }),
    )
    assertEquals(error instanceof DOMException && error.name, "AbortError")
    assertEquals(calls, 0)
  })

  it("rejects with the timeout error when a redirect target's lookup never answers", async () => {
    const urls: string[] = []
    const error = await settleWithin(
      safeFetch("https://example.com/", {
        fetcher: {
          fetch: (input) => {
            urls.push(input)
            return Promise.resolve(
              new Response(null, { status: 302, headers: { location: "https://hang.test/" } }),
            )
          },
        },
        resolver: {
          resolve: (host) =>
            host === "hang.test" ? new Promise<string[]>(() => {}) : ALWAYS_PUBLIC.resolve(host),
        },
        timeoutMs: 5,
      }),
    )
    assertEquals(error instanceof DOMException && error.name, "AbortError")
    assertEquals(urls, ["https://example.com/"])
  })

  it("tells the resolver to stop its lookup when the timeout fires", async () => {
    let lookupSignal: AbortSignal | undefined
    await settleWithin(
      safeFetch("https://example.com/", {
        fetcher: { fetch: () => Promise.resolve(new Response("x", { status: 200 })) },
        resolver: {
          resolve: (_host, options) => {
            lookupSignal = options?.signal
            return new Promise<string[]>(() => {})
          },
        },
        timeoutMs: 5,
      }),
    )
    assertEquals(lookupSignal?.aborted, true)
  })

  it("rejects a lookup that answers after the timeout without an unhandled rejection", async () => {
    // The lookup rejects after `safeFetch` already gave up: nothing may observe it as unhandled.
    const error = await settleWithin(
      safeFetch("https://example.com/", {
        fetcher: { fetch: () => Promise.resolve(new Response("x", { status: 200 })) },
        resolver: {
          resolve: () =>
            new Promise<string[]>((_, reject) =>
              setTimeout(() => reject(new Error("dns offline")), 20)
            ),
        },
        timeoutMs: 5,
      }),
    )
    assertEquals(error instanceof DOMException && error.name, "AbortError")
    await new Promise((r) => setTimeout(r, 30))
  })

  it("clears the timer when the initial validation rejects", async () => {
    await assertRejects(
      () =>
        safeFetch("http://localhost/", {
          fetcher: { fetch: () => Promise.resolve(new Response("x", { status: 200 })) },
          resolver: ALWAYS_PUBLIC,
        }),
      UrlValidationError,
    )
  })

  it("clears the timer when a slow resolver rejects", async () => {
    // A lookup that fails inside the budget leaves with its own error, and no
    // timer or abort listener stays behind.
    const slowResolver: DnsResolver = {
      resolve: () =>
        new Promise<string[]>((_, reject) =>
          setTimeout(() => reject(new Error("dns offline")), 30)
        ),
    }
    await assertRejects(
      () =>
        safeFetch("https://example.com/", {
          fetcher: { fetch: () => Promise.resolve(new Response("x", { status: 200 })) },
          resolver: slowResolver,
          timeoutMs: 100,
        }),
      UrlValidationError,
      "DNS",
    )
  })

  it("leaves the timer cleared when the fetcher throws", async () => {
    const failingFetcher: Fetcher = {
      fetch: () => Promise.reject(new Error("connection refused")),
    }
    await assertRejects(
      () => safeFetch("https://example.com/", { fetcher: failingFetcher, resolver: ALWAYS_PUBLIC }),
      Error,
      "connection refused",
    )
  })

  it("cancels the redirect body before throwing too_many_redirects", async () => {
    let cancelledCount = 0
    const fetcher: Fetcher = {
      fetch(_input) {
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new Uint8Array([0]))
            c.close()
          },
          cancel() {
            cancelledCount++
          },
        })
        return Promise.resolve(
          new Response(stream, { status: 301, headers: { location: "https://example.com/h0" } }),
        )
      },
    }
    await assertRejects(
      () => safeFetch("https://example.com/h0", { fetcher, resolver: ALWAYS_PUBLIC }),
      UrlValidationError,
      "redirects",
    )
    assertEquals(cancelledCount >= 1, true)
  })

  it("cancels the redirect body before throwing for a missing Location", async () => {
    let cancelledCount = 0
    const fetcher: Fetcher = {
      fetch(_input) {
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new Uint8Array([0]))
            c.close()
          },
          cancel() {
            cancelledCount++
          },
        })
        return Promise.resolve(new Response(stream, { status: 302 }))
      },
    }
    await assertRejects(
      () => safeFetch("https://example.com/p", { fetcher, resolver: ALWAYS_PUBLIC }),
      UrlValidationError,
      "Location",
    )
    assertEquals(cancelledCount >= 1, true)
  })

  it("cancels the redirect body when the target fails the policy", async () => {
    const { fetcher, cancelled } = redirectWithCountedBody("http://169.254.169.254/latest")
    await assertRejects(
      () => safeFetch("https://example.com/old", { fetcher, resolver: ALWAYS_PUBLIC }),
      UrlValidationError,
      "non-public",
    )
    assertEquals(cancelled(), 1)
  })

  it("cancels the redirect body when the Location does not parse", async () => {
    const { fetcher, cancelled } = redirectWithCountedBody(UNPARSEABLE_LOCATION)
    await assertRejects(
      () => safeFetch("https://example.com/old", { fetcher, resolver: ALWAYS_PUBLIC }),
      UrlValidationError,
    )
    assertEquals(cancelled(), 1)
  })

  it("reports a Location that does not parse as its own error, not a TypeError", async () => {
    const { fetcher } = redirectWithCountedBody(UNPARSEABLE_LOCATION)
    const error = await assertRejects(
      () => safeFetch("https://example.com/old", { fetcher, resolver: ALWAYS_PUBLIC }),
      UrlValidationError,
      "Location",
    )
    assertEquals(error.code, "invalid_redirect")
    // The header is upstream's text and this message is logged: it must not
    // carry the value back out.
    assertEquals(error.message.includes(UNPARSEABLE_LOCATION), false)
  })

  it("cancels the redirect body when the target resolves to a private address", async () => {
    const { fetcher, cancelled } = redirectWithCountedBody("https://internal.evil.test/x")
    await assertRejects(
      () => safeFetch("https://example.com/old", { fetcher, resolver: ALWAYS_PUBLIC }),
      UrlValidationError,
      "non-public",
    )
    assertEquals(cancelled(), 1)
  })

  it("rejects a non-positive timeout instead of aborting silently", async () => {
    const { fetcher, getCalls } = fakeFetcher([
      { url: "https://example.com/page", status: 200, body: "ok" },
    ])
    for (const timeoutMs of [0, -1, Number.NaN]) {
      await assertRejects(
        () =>
          safeFetch("https://example.com/page", { fetcher, resolver: ALWAYS_PUBLIC, timeoutMs }),
        UrlValidationError,
        "timeoutMs",
      )
    }
    assertEquals(getCalls(), 0)
  })

  it("rejects a redirect cap that is not a whole number of hops", async () => {
    const { fetcher, getCalls } = fakeFetcher([
      { url: "https://example.com/page", status: 200, body: "ok" },
    ])
    for (const maxRedirects of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      await assertRejects(
        () =>
          safeFetch("https://example.com/page", {
            fetcher,
            resolver: ALWAYS_PUBLIC,
            maxRedirects,
          }),
        UrlValidationError,
        "maxRedirects",
      )
    }
    assertEquals(getCalls(), 0)
  })

  it("accepts a cap of zero and follows nothing", async () => {
    const { fetcher, getCalls } = fakeFetcher([
      { url: "https://example.com/old", status: 302, location: "/new" },
    ])
    await assertRejects(
      () =>
        safeFetch("https://example.com/old", {
          fetcher,
          resolver: ALWAYS_PUBLIC,
          maxRedirects: 0,
        }),
      UrlValidationError,
      "redirects",
    )
    assertEquals(getCalls(), 1)
  })
})

interface SentRequest {
  url: string
  method: string
  headers: Record<string, string> | undefined
  body: BodyInit | undefined
}

/** A `Fetcher` that answers each call with the next redirect in `redirects`, then a 200. */
function bodyFetcher(
  redirects: { status: number; location: string }[],
): { fetcher: Fetcher; sent: SentRequest[] } {
  const sent: SentRequest[] = []
  const fetcher: Fetcher = {
    fetch(input, init) {
      sent.push({ url: input, method: init.method ?? "", headers: init.headers, body: init.body })
      const next = redirects[sent.length - 1]
      return Promise.resolve(
        next
          ? new Response(null, { status: next.status, headers: { location: next.location } })
          : new Response("ok", { status: 200 }),
      )
    },
  }
  return { fetcher, sent }
}

describe("safeFetch with a request body", () => {
  const JSON_HEADERS = {
    "content-type": "application/json",
    "content-language": "en",
    accept: "*/*",
  }

  it("sends the body with the first request", async () => {
    const { fetcher, sent } = bodyFetcher([])
    await safeFetch("https://example.com/push", {
      resolver: ALWAYS_PUBLIC,
      fetcher,
      method: SafeFetchMethod.Post,
      body: `{"a":1}`,
    })
    assertEquals(sent.map((r) => [r.method, r.body]), [["POST", `{"a":1}`]])
  })

  for (const status of [307, 308]) {
    it(`sends the body again on a same-origin ${status}`, async () => {
      const { fetcher, sent } = bodyFetcher([{ status, location: "/v2/push" }])
      const result = await safeFetch("https://example.com/push", {
        resolver: ALWAYS_PUBLIC,
        fetcher,
        method: SafeFetchMethod.Put,
        headers: JSON_HEADERS,
        body: `{"a":1}`,
      })
      assertEquals(result.url, "https://example.com/v2/push")
      assertEquals(sent.map((r) => [r.url, r.method, r.body]), [
        ["https://example.com/push", "PUT", `{"a":1}`],
        ["https://example.com/v2/push", "PUT", `{"a":1}`],
      ])
      assertEquals(sent[1].headers, JSON_HEADERS)
    })

    it(`refuses a ${status} that would carry the body to another origin`, async () => {
      const { fetcher, sent } = bodyFetcher([{ status, location: "https://other.example.org/" }])
      const error = await assertRejects(
        () =>
          safeFetch("https://example.com/push", {
            resolver: ALWAYS_PUBLIC,
            fetcher,
            method: SafeFetchMethod.Post,
            body: `{"a":1}`,
          }),
        UrlValidationError,
      )
      assertEquals(error.code, "invalid_redirect")
      assertEquals(sent.length, 1)
    })

    it(`refuses a same-origin ${status} when the body is an async generator`, async () => {
      const { fetcher, sent } = bodyFetcher([{ status, location: "/v2/push" }])
      // The runtime accepts an async iterable as a body; the `BodyInit` type does not name it.
      async function* chunks() {
        yield new TextEncoder().encode("amount=100")
      }
      const error = await assertRejects(
        () =>
          safeFetch("https://example.com/push", {
            resolver: ALWAYS_PUBLIC,
            fetcher,
            method: SafeFetchMethod.Post,
            body: chunks() as unknown as BodyInit,
          }),
        UrlValidationError,
      )
      assertEquals(error.code, "invalid_redirect")
      assertEquals(sent.length, 1)
    })

    it(`refuses a same-origin ${status} when the body is a stream`, async () => {
      const { fetcher, sent } = bodyFetcher([{ status, location: "/v2/push" }])
      const error = await assertRejects(
        () =>
          safeFetch("https://example.com/push", {
            resolver: ALWAYS_PUBLIC,
            fetcher,
            method: SafeFetchMethod.Post,
            body: new Response(`{"a":1}`).body!,
          }),
        UrlValidationError,
      )
      assertEquals(error.code, "invalid_redirect")
      assertEquals(sent.length, 1)
    })
  }

  it("sends every body kind that can be read twice again on a same-origin 307", async () => {
    const form = new FormData()
    form.set("a", "1")
    const bodies: BodyInit[] = [
      "a=1",
      new Blob(["a=1"]),
      new TextEncoder().encode("a=1").buffer,
      new TextEncoder().encode("a=1"),
      new DataView(new TextEncoder().encode("a=1").buffer),
      form,
      new URLSearchParams({ a: "1" }),
    ]
    for (const body of bodies) {
      const { fetcher, sent } = bodyFetcher([{ status: 307, location: "/v2/push" }])
      await safeFetch("https://example.com/push", {
        resolver: ALWAYS_PUBLIC,
        fetcher,
        method: SafeFetchMethod.Post,
        body,
      })
      assertEquals(sent.length, 2)
      assertStrictEquals(sent[1].body, body)
    }
  })

  for (const status of [301, 302, 303]) {
    it(`drops the body and its content headers when a ${status} turns a POST into a GET`, async () => {
      const { fetcher, sent } = bodyFetcher([{ status, location: "https://other.example.org/" }])
      const result = await safeFetch("https://example.com/push", {
        resolver: ALWAYS_PUBLIC,
        fetcher,
        method: SafeFetchMethod.Post,
        headers: JSON_HEADERS,
        body: `{"a":1}`,
      })
      assertEquals(result.url, "https://other.example.org/")
      assertEquals(sent.map((r) => [r.method, r.body]), [["POST", `{"a":1}`], ["GET", undefined]])
      assertEquals(sent[1].headers, { accept: "*/*" })
    })
  }

  it("keeps the content headers on a 303 when there was no body", async () => {
    const { fetcher, sent } = bodyFetcher([{ status: 303, location: "/done" }])
    await safeFetch("https://example.com/push", {
      resolver: ALWAYS_PUBLIC,
      fetcher,
      method: SafeFetchMethod.Post,
      headers: JSON_HEADERS,
    })
    assertEquals(sent[1].headers, JSON_HEADERS)
  })

  it("treats a null body as no body", async () => {
    const { fetcher, sent } = bodyFetcher([])
    // The type has no `null`, but a JavaScript caller can pass it, as `fetch` allows.
    const body = null as unknown as BodyInit
    await safeFetch("https://example.com/", { resolver: ALWAYS_PUBLIC, fetcher, body })
    assertEquals(sent.map((r) => [r.method, r.body]), [["GET", undefined]])
  })

  for (const method of ["GET", "head"]) {
    it(`refuses a body with ${method} before sending anything`, async () => {
      const { fetcher, sent } = bodyFetcher([])
      const error = await assertRejects(
        () =>
          safeFetch("https://example.com/", {
            resolver: ALWAYS_PUBLIC,
            fetcher,
            method,
            body: "x",
          }),
        UrlValidationError,
      )
      assertEquals(error.code, "invalid_format")
      assertEquals(sent.length, 0)
    })
  }
})

describe("defaultFetcher", () => {
  it("always requests manual redirects", async () => {
    // `redirect: "manual"` is the whole guard: with the platform default the
    // runtime would follow a Location behind this module's back.
    const seen: string[] = []
    const fetch = ((_input: string | URL | Request, init?: RequestInit) => {
      seen.push(String(init?.redirect))
      return Promise.resolve(new Response("ok", { status: 200 }))
    }) as typeof globalThis.fetch
    await withProperties(globalThis, { fetch }, () =>
      defaultFetcher.fetch("https://example.com/", {
        redirect: "manual",
        method: "GET",
      }))
    assertEquals(seen, ["manual"])
  })

  it("hands the method, headers and signal to the platform fetch unchanged", async () => {
    const seen: (RequestInit | undefined)[] = []
    const fetch = ((_input: string | URL | Request, init?: RequestInit) => {
      seen.push(init)
      return Promise.resolve(new Response("ok", { status: 200 }))
    }) as typeof globalThis.fetch
    const signal = new AbortController().signal
    await withProperties(
      globalThis,
      { fetch },
      () =>
        defaultFetcher.fetch("https://example.com/submit", {
          redirect: "manual",
          method: "POST",
          headers: { "x-trace": "one" },
          signal,
        }),
    )
    assertEquals(seen.length, 1)
    assertEquals(seen[0]?.method, "POST")
    assertEquals(seen[0]?.headers, { "x-trace": "one" })
    assertStrictEquals(seen[0]?.signal, signal)
  })

  it("hands the body to the platform fetch, with duplex half for a body read once", async () => {
    const seen: (RequestInit & { duplex?: string })[] = []
    const fetch = ((_input: string | URL | Request, init?: RequestInit) => {
      seen.push(init ?? {})
      return Promise.resolve(new Response("ok", { status: 200 }))
    }) as typeof globalThis.fetch
    const stream = new Response("streamed").body!
    async function* chunks() {
      yield new TextEncoder().encode("generated")
    }
    const generated = chunks() as unknown as BodyInit
    try {
      await withProperties(globalThis, { fetch }, async () => {
        await defaultFetcher.fetch("https://example.com/a", {
          redirect: "manual",
          method: "POST",
          body: "text",
        })
        await defaultFetcher.fetch("https://example.com/b", {
          redirect: "manual",
          method: "POST",
          body: stream,
        })
        await defaultFetcher.fetch("https://example.com/c", {
          redirect: "manual",
          method: "POST",
          body: generated,
        })
      })
    } finally {
      await stream.cancel()
    }
    assertEquals([seen[0].body, seen[0].duplex], ["text", undefined])
    assertStrictEquals(seen[1].body, stream)
    assertEquals(seen[1].duplex, "half")
    assertStrictEquals(seen[2].body, generated)
    assertEquals(seen[2].duplex, "half")
  })

  it("keeps a POST a POST across a 307 when safeFetch uses it by default", async () => {
    // No `fetcher` option: this is the path every production caller takes.
    const methods: string[] = []
    const fetch = ((_input: string | URL | Request, init?: RequestInit) => {
      methods.push(String(init?.method))
      return Promise.resolve(
        methods.length === 1
          ? new Response(null, { status: 307, headers: { location: "/done" } })
          : new Response("ok", { status: 200 }),
      )
    }) as typeof globalThis.fetch
    const result = await withProperties(
      globalThis,
      { fetch },
      () =>
        safeFetch("https://example.com/submit", {
          resolver: ALWAYS_PUBLIC,
          method: SafeFetchMethod.Post,
        }),
    )
    assertEquals(result.url, "https://example.com/done")
    assertEquals(methods, ["POST", "POST"])
  })
})

describe("safe-fetch integration with the real fetcher seam", () => {
  it("passes the requested URL through to the fetcher unchanged", async () => {
    const { fetcher, urls } = recordingFetcher()
    const result = await safeFetch("https://example.com/keeping/case?Q=1", {
      fetcher,
      resolver: ALWAYS_PUBLIC,
    })
    assertEquals(urls, ["https://example.com/keeping/case?Q=1"])
    assertEquals(result.url, "https://example.com/keeping/case?Q=1")
  })
})
