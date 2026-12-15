import { assertEquals, assertStrictEquals, assertThrows } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import { Hono } from "hono"

import {
  createRateLimitMiddleware,
  decisionHeaders,
  denoServeRemoteAddr,
  type KeyResolver,
  type RejectionStatus,
  serveRemoteAddr,
  userThenIp,
} from "./hono.ts"
import { createMemoryRateLimiter, type RateLimitDecision } from "./memory.ts"

/** Fixed start instant. Nothing here reads `Date.now()` or waits. */
const T0 = 1_700_000_000_000

/** Manual clock, so the window moves only when a test moves it. */
function fakeClock(start = T0): { clock: () => number; advance: (ms: number) => void } {
  let now = start
  return {
    clock: () => now,
    advance: (ms: number) => {
      now += ms
    },
  }
}

/**
 * The source's middleware test, un-skipped.
 *
 * The source's rate-limiter test was `describe.skip`ped. It is un-skipped here against an injected
 * clock instead of `setTimeout` + a live Redis, which is why the three cases now assert exact
 * behaviour instead of hoping one second has elapsed.
 */
describe("rate limiting", () => {
  const windowMs = 2 * 1000
  const limit = 2

  /** App under test: the middleware, a route, and an injected clock. */
  function buildApp() {
    const { clock, advance } = fakeClock()
    const limiter = createMemoryRateLimiter({ windowMs, limit, clock })
    const app = new Hono().basePath("/api")
    app.use(createRateLimitMiddleware(limiter, {
      remoteAddr: () => "203.0.113.9",
      keyResolver: userThenIp(() => undefined),
    }))
    app.get("/test", (c) => c.text("Allowed"))
    return { app, advance }
  }

  /** One request with a fixed client IP. */
  function makeRequest(app: Hono): Promise<Response> {
    return Promise.resolve(
      app.request(
        new Request("http://localhost/api/test", { headers: { "x-real-ip": "203.0.113.9" } }),
      ),
    )
  }

  it("allows requests lower than limit", async () => {
    const { app } = buildApp()
    for (let i = 0; i < limit; i++) {
      const res = await makeRequest(app)
      assertEquals(res.status, 200)
      assertEquals(await res.text(), "Allowed")
    }
  })

  it("does not allow requests above the limit", async () => {
    const { app } = buildApp()
    for (let i = 0; i < limit; i++) {
      assertEquals((await makeRequest(app)).status, 200)
    }
    const res = await makeRequest(app)
    assertEquals(res.status, 429)
    assertEquals(await res.json(), { error: "Too many requests, please try again later." })
  })

  it("resets limit after window is ended", async () => {
    const { app, advance } = buildApp()
    for (let i = 0; i < limit; i++) {
      assertEquals((await makeRequest(app)).status, 200)
    }
    advance(windowMs)
    const res = await makeRequest(app)
    assertEquals(res.status, 200)
    assertEquals(await res.text(), "Allowed")
  })
})

describe("createRateLimitMiddleware", () => {
  /** App with a 2-per-1000 ms limiter on the given key resolver. */
  function buildApp(
    keyResolver: KeyResolver = (req: Request) => req.headers.get("x-real-ip") ?? "unknown",
  ) {
    const clock = () => T0
    const limiter = createMemoryRateLimiter({ windowMs: 1000, limit: 2, clock })
    const app = new Hono()
    app.use(createRateLimitMiddleware(limiter, { remoteAddr: () => undefined, keyResolver }))
    app.get("/auth/sign-in", (c) => c.json({ success: true }))
    return app
  }

  /** Request from `ip`. */
  function request(ip = "203.0.113.9"): Request {
    return new Request("http://localhost/auth/sign-in", { headers: { "x-real-ip": ip } })
  }

  it("emits the draft-6 RateLimit headers on an allowed response", async () => {
    const res = await buildApp().request(request())
    assertEquals(res.status, 200)
    assertEquals(res.headers.get("RateLimit-Limit"), "2")
    assertEquals(res.headers.get("RateLimit-Remaining"), "1")
    assertEquals(res.headers.get("RateLimit-Reset"), "1")
    assertEquals(res.headers.get("Retry-After"), null)
  })

  it("emits RateLimit headers plus Retry-After on a rejection", async () => {
    const app = buildApp()
    await app.request(request())
    await app.request(request())
    const res = await app.request(request())

    assertEquals(res.status, 429)
    assertEquals(res.headers.get("RateLimit-Limit"), "2")
    assertEquals(res.headers.get("RateLimit-Remaining"), "0")
    assertEquals(res.headers.get("RateLimit-Reset"), "1")
    assertEquals(res.headers.get("Retry-After"), "1")
    assertEquals(await res.json(), { error: "Too many requests, please try again later." })
  })

  it("counts each resolved key separately", async () => {
    const app = buildApp()
    await app.request(request("203.0.113.9"))
    await app.request(request("203.0.113.9"))
    assertEquals((await app.request(request("203.0.113.9"))).status, 429)
    assertEquals((await app.request(request("198.51.100.7"))).status, 200)
  })

  it("never emits a fractional or negative header value", async () => {
    const clock = () => T0 + 1
    const limiter = createMemoryRateLimiter({ windowMs: 1500, limit: 1, clock })
    const app = new Hono()
    app.use(
      createRateLimitMiddleware(limiter, { remoteAddr: () => undefined, keyResolver: () => "k" }),
    )
    app.get("/", (c) => c.text("ok"))

    await app.request(new Request("http://localhost/"))
    const res = await app.request(new Request("http://localhost/"))
    assertEquals(res.status, 429)
    for (
      const name of ["RateLimit-Limit", "RateLimit-Remaining", "RateLimit-Reset", "Retry-After"]
    ) {
      const value = res.headers.get(name) ?? ""
      assertEquals(/^\d+$/.test(value), true, `${name} was ${JSON.stringify(value)}`)
    }
    // A 1500 ms window would render as "1.5" if the conversion ever stopped rounding.
    assertEquals(res.headers.get("RateLimit-Reset"), "2")
    assertEquals(res.headers.get("Retry-After"), "2")
  })

  it("hands the connection's peer address to the key resolver", async () => {
    // A `Request` carries no peer address, so without the second argument the "key on the peer
    // address instead" mitigation cannot be wired at all.
    const seen: (string | undefined)[] = []
    const limiter = createMemoryRateLimiter({ windowMs: 1000, limit: 1, clock: () => T0 })
    const app = new Hono<{ Variables: never; Bindings: { remoteAddr?: string } }>()
    app.use(
      createRateLimitMiddleware(limiter, {
        remoteAddr: () => "192.0.2.1",
        keyResolver: userThenIp((req, context) => {
          seen.push((context as { remoteAddr?: string }).remoteAddr)
          return req.headers.get("x-user-id") ?? undefined
        }),
      }),
    )
    app.get("/", (c) => c.text("ok"))

    const res = await app.request(
      new Request("http://localhost/", { headers: { "x-user-id": "42" } }),
    )

    assertEquals(res.status, 200)
    assertEquals(seen, ["192.0.2.1"])
  })

  it("keys two unrelated clients apart when the peer address is wired", async () => {
    const limiter = createMemoryRateLimiter({ windowMs: 60_000, limit: 1, clock: () => T0 })
    // Stands in for the runtime's connection info — `Deno.serve`'s `remoteAddr`, exposed through
    // Hono's env or a `c.get` an earlier middleware set.
    let peer = "192.0.2.1"
    const app = new Hono()
    app.use(
      createRateLimitMiddleware(limiter, {
        remoteAddr: () => peer,
        keyResolver: userThenIp(() => undefined),
      }),
    )
    app.get("/", (c) => c.text("ok"))

    const send = () => app.request(new Request("http://localhost/"))

    // Same peer, second request: one bucket, so this is the denied one.
    assertEquals((await send()).status, 200)
    assertEquals((await send()).status, 429)

    // A different peer sending no forwarding header at all is a different bucket. Keying on the
    // placeholder instead would make it inherit the first client's rejection.
    peer = "192.0.2.2"
    assertEquals((await send()).status, 200)
  })

  it("cannot be defeated by rotating X-Forwarded-For with no proxy in front", async () => {
    // The attack the reviewer constructed against the previous revision: 200 requests, a fresh
    // header value each, all allowed because every value minted its own bucket.
    const limiter = createMemoryRateLimiter({ windowMs: 60_000, limit: 3, clock: () => T0 })
    const app = new Hono<{ Variables: never; Bindings: { remoteAddr?: string } }>()
    app.use(
      createRateLimitMiddleware(limiter, {
        remoteAddr: () => "192.0.2.1",
        keyResolver: userThenIp(() => undefined),
      }),
    )
    app.get("/", (c) => c.text("ok"))

    const statuses: number[] = []
    for (let i = 0; i < 200; i++) {
      const headers = {
        "x-forwarded-for": `203.0.113.${i % 250}`,
        "cf-connecting-ip": `198.51.100.${i % 250}`,
      }
      statuses.push((await app.request(new Request("http://localhost/", { headers }))).status)
    }
    assertEquals(statuses.filter((status: number) => status === 200), [200, 200, 200])
    assertEquals(statuses.filter((status: number) => status === 429).length, 197)
  })

  it("honours the forwarding header only when the caller opts in", async () => {
    const limiter = createMemoryRateLimiter({ windowMs: 60_000, limit: 1, clock: () => T0 })
    const app = new Hono()
    app.use(
      createRateLimitMiddleware(limiter, {
        remoteAddr: () => undefined,
        keyResolver: userThenIp(() => undefined, { trustedProxy: true }),
      }),
    )
    app.get("/", (c) => c.text("ok"))

    const from = (ip: string) =>
      app.request(new Request("http://localhost/", { headers: { "x-forwarded-for": ip } }))
    assertEquals((await from("203.0.113.9")).status, 200)
    assertEquals((await from("203.0.113.9")).status, 429)
    assertEquals((await from("198.51.100.7")).status, 200)
  })

  it("passes a single trusted header name through to clientIp, ignoring the others", async () => {
    const limiter = createMemoryRateLimiter({ windowMs: 60_000, limit: 1, clock: () => T0 })
    const app = new Hono()
    app.use(
      createRateLimitMiddleware(limiter, {
        remoteAddr: () => "127.0.0.1",
        keyResolver: userThenIp(() => undefined, { trustedProxy: "x-real-ip" }),
      }),
    )
    app.get("/", (c) => c.text("ok"))

    // Same forged CF-Connecting-IP, two different X-Real-IP values: two buckets, because
    // "x-real-ip" is the only header read.
    const send = (realIp: string) =>
      app.request(
        new Request("http://localhost/", {
          headers: { "cf-connecting-ip": "203.0.113.9", "x-real-ip": realIp },
        }),
      )
    assertEquals((await send("198.51.100.1")).status, 200)
    assertEquals((await send("198.51.100.1")).status, 429)
    assertEquals((await send("198.51.100.2")).status, 200)
  })

  it("keys IPv6 clients on their /64 and IPv4 clients on their address", async () => {
    const limiter = createMemoryRateLimiter({ windowMs: 60_000, limit: 1, clock: () => T0 })
    const app = new Hono()
    let peer = ""
    app.use(
      createRateLimitMiddleware(limiter, {
        remoteAddr: () => peer,
        keyResolver: userThenIp(() => undefined),
      }),
    )
    app.get("/", (c) => c.text("ok"))

    const from = async (address: string) => {
      peer = address
      return (await app.request(new Request("http://localhost/"))).status
    }
    assertEquals(await from("2001:db8:1:2::1"), 200)
    assertEquals(await from("2001:db8:1:2::2"), 429)
    assertEquals(await from("2001:db8:1:3::1"), 200)
    assertEquals(await from("192.0.2.1"), 200)
    assertEquals(await from("192.0.2.2"), 200)
  })

  it("keys each IPv6 address separately with ipv6PerAddress", async () => {
    const seen: string[] = []
    const resolver = userThenIp(() => undefined, { ipv6PerAddress: true })
    for (const address of ["2001:db8:1:2::1", "2001:db8:1:2::2", "192.0.2.1"]) {
      seen.push(
        await resolver(new Request("http://localhost/"), {
          req: new Request("http://localhost/"),
          remoteAddr: address,
        } as never),
      )
    }
    assertEquals(seen, ["ip:2001:db8:1:2::1", "ip:2001:db8:1:2::2", "ip:192.0.2.1"])
  })

  it("passes trustedProxies through to clientIp", async () => {
    const resolver = userThenIp(() => undefined, {
      trustedProxy: "cf-connecting-ip",
      trustedProxies: ["104.16.0.0/13"],
    })
    const key = (remoteAddr: string) => {
      const req = new Request("http://localhost/", {
        headers: { "cf-connecting-ip": "198.51.100.7" },
      })
      return resolver(req, { req, remoteAddr } as never)
    }
    assertEquals(await key("104.16.0.1"), "ip:198.51.100.7")
    assertEquals(await key("192.0.2.1"), "ip:192.0.2.1")
  })

  it("keys on the authenticated user when the resolver finds one", async () => {
    const seen: string[] = []
    const app = new Hono()
    const limiter = createMemoryRateLimiter({ windowMs: 1000, limit: 1, clock: () => T0 })
    app.use(
      createRateLimitMiddleware(limiter, {
        remoteAddr: () => undefined,
        keyResolver: (req) => {
          const key = `auth:${req.headers.get("x-real-ip")}`
          seen.push(key)
          return key
        },
      }),
    )
    app.get("/", (c) => c.text("ok"))

    await app.request(request("203.0.113.9"))
    await app.request(request("198.51.100.7"))
    assertEquals(seen, ["auth:203.0.113.9", "auth:198.51.100.7"])
  })

  it("prepends the configured key prefix", async () => {
    const keys: string[] = []
    const store = createMemoryRateLimiter({ windowMs: 1000, limit: 1, clock: () => T0 })
    const app = new Hono()
    app.use(
      createRateLimitMiddleware(
        {
          check: (key: string) => {
            keys.push(key)
            return store.check(key)
          },
          reset: (key: string) => store.reset(key),
        },
        { remoteAddr: () => undefined, keyResolver: () => "ip:203.0.113.9", keyPrefix: "chart:" },
      ),
    )
    app.get("/", (c) => c.text("ok"))

    await app.request(new Request("http://localhost/"))
    assertEquals(keys, ["chart:ip:203.0.113.9"])
  })

  it("honours a custom status and message", async () => {
    const limiter = createMemoryRateLimiter({ windowMs: 1000, limit: 1, clock: () => T0 })
    const app = new Hono()
    app.use(
      createRateLimitMiddleware(limiter, {
        remoteAddr: () => undefined,
        keyResolver: () => "k",
        status: 503,
        errorMessage: "slow down",
      }),
    )
    app.get("/", (c) => c.text("ok"))

    await app.request(new Request("http://localhost/"))
    const res = await app.request(new Request("http://localhost/"))
    assertEquals(res.status, 503)
    assertEquals(await res.json(), { error: "slow down" })
  })

  it("honours custom header names", async () => {
    const limiter = createMemoryRateLimiter({ windowMs: 1000, limit: 1, clock: () => T0 })
    const app = new Hono()
    app.use(
      createRateLimitMiddleware(limiter, {
        remoteAddr: () => undefined,
        keyResolver: () => "k",
        headers: { limit: "X-RateLimit-Limit" },
      }),
    )
    app.get("/", (c) => c.text("ok"))

    const res = await app.request(new Request("http://localhost/"))
    assertEquals(res.headers.get("X-RateLimit-Limit"), "1")
    assertEquals(res.headers.get("RateLimit-Limit"), null)
    assertEquals(res.headers.get("RateLimit-Remaining"), "0")
  })

  it("refuses options that would silently disable the limiter", () => {
    const limiter = createMemoryRateLimiter({ windowMs: 1000, limit: 1, clock: () => T0 })
    let message = ""
    try {
      // A JavaScript caller, or one reading a config file, can reach past the types: a 200 here
      // would deny with a success status, which is no limiter at all.
      createRateLimitMiddleware(limiter, {
        remoteAddr: () => undefined,
        keyResolver: () => "k",
        status: 200 as unknown as RejectionStatus,
      })
    } catch (error) {
      message = (error as Error).message
    }
    assertEquals(message.startsWith("invalid rate limit middleware options:"), true, message)
  })

  it("refuses a missing key resolver", () => {
    const limiter = createMemoryRateLimiter({ windowMs: 1000, limit: 1, clock: () => T0 })
    let message = ""
    try {
      createRateLimitMiddleware(limiter, {} as never)
    } catch (error) {
      message = (error as Error).message
    }
    assertEquals(message.includes("keyResolver"), true, message)
  })

  it("refuses a missing remoteAddr resolver, so a caller must decide how the client IP is read", () => {
    // Before this check, `userThenIp` with no `remoteAddr` wired and no trusted proxy header
    // silently bucketed every anonymous request on the same placeholder address — the audit's own
    // repro: `userThenIp` defaulted to `ip:0.0.0.0` for every client. Now the factory refuses to
    // build at all until the caller states, even as `() => undefined`, what it read.
    const limiter = createMemoryRateLimiter({ windowMs: 1000, limit: 1, clock: () => T0 })
    let message = ""
    try {
      createRateLimitMiddleware(limiter, { keyResolver: () => "k" } as never)
    } catch (error) {
      message = (error as Error).message
    }
    assertEquals(message.includes("remoteAddr"), true, message)
  })

  it("still collides two clients on the placeholder when remoteAddr explicitly answers undefined", async () => {
    // `() => undefined` builds successfully — this is the documented, deliberate way to state "no
    // peer address is available here" — and every anonymous client still shares one bucket, because
    // that is what "no peer address" means. The fix requires the decision to be written down; it
    // does not change what a caller who writes exactly this down gets.
    const limiter = createMemoryRateLimiter({ windowMs: 60_000, limit: 1, clock: () => T0 })
    const app = new Hono()
    app.use(
      createRateLimitMiddleware(limiter, {
        remoteAddr: () => undefined,
        keyResolver: userThenIp(() => undefined),
      }),
    )
    app.get("/", (c) => c.text("ok"))

    const from = (ip: string) =>
      app.request(new Request("http://localhost/", { headers: { "x-forwarded-for": ip } }))
    assertEquals((await from("203.0.113.9")).status, 200)
    assertEquals((await from("198.51.100.7")).status, 429)
  })
})

describe("decisionHeaders", () => {
  /** Decision with every field stated explicitly. */
  function decision(overrides: Partial<RateLimitDecision> = {}): RateLimitDecision {
    return {
      allowed: true,
      remaining: 1,
      retryAfterMs: 0,
      resetAfterMs: 1000,
      limit: 2,
      ...overrides,
    }
  }

  it("reports the configured limit, not the remaining count", () => {
    const headers = decisionHeaders(decision({ remaining: 0 }))
    assertEquals(headers["RateLimit-Limit"], "2")
    assertEquals(headers["RateLimit-Remaining"], "0")
  })

  it("rounds the reset up to whole seconds", () => {
    assertEquals(decisionHeaders(decision({ resetAfterMs: 1001 }))["RateLimit-Reset"], "2")
    assertEquals(decisionHeaders(decision({ resetAfterMs: 1 }))["RateLimit-Reset"], "1")
  })

  it("omits Retry-After when the request was allowed", () => {
    assertEquals("Retry-After" in decisionHeaders(decision()), false)
  })

  it("clamps a negative remaining count to zero", () => {
    assertEquals(decisionHeaders(decision({ remaining: -3 }))["RateLimit-Remaining"], "0")
  })

  it("never emits a zero-second Retry-After", () => {
    const headers = decisionHeaders(
      decision({ allowed: false, remaining: 0, retryAfterMs: 0, resetAfterMs: 0, limit: 1 }),
    )
    assertEquals(headers["Retry-After"], "1")
  })
})

describe("skipSuccessful", () => {
  const limit = 3

  /** POST /check answers 200 for the code `ok` and 401 for anything else. */
  function buildApp(skipSuccessful: boolean | ((r: Response) => boolean) = true) {
    const limiter = createMemoryRateLimiter({ windowMs: 60_000, limit, clock: () => T0 })
    /** Handlers wait here, so a test can keep requests in flight while more arrive. */
    let gate: Promise<void> = Promise.resolve()
    const app = new Hono()
    app.use(
      createRateLimitMiddleware(limiter, {
        remoteAddr: () => undefined,
        keyResolver: () => "user:1",
        skipSuccessful,
      }),
    )
    app.get("/check", async (c) => {
      await gate
      return c.text(
        c.req.query("code") === "ok" ? "yes" : "no",
        c.req.query("code") === "ok" ? 200 : 401,
      )
    })
    const send = (code: string) => app.request(new Request(`http://localhost/check?code=${code}`))
    /** Handlers started after this call wait until the returned function is called. */
    const hold = (): () => void => {
      const held = Promise.withResolvers<void>()
      gate = held.promise
      return () => held.resolve()
    }
    return { send, hold }
  }

  it("never spends the budget on successful requests", async () => {
    const { send } = buildApp()
    for (let i = 0; i < limit * 2; i++) assertEquals((await send("ok")).status, 200)
  })

  it("rejects once failed requests reach the limit, even for a correct one", async () => {
    const { send } = buildApp()
    for (let i = 0; i < limit; i++) assertEquals((await send("bad")).status, 401)
    assertEquals((await send("ok")).status, 429)
    assertEquals((await send("bad")).status, 429)
  })

  it("keeps the failures counted between successes", async () => {
    const { send } = buildApp()
    await send("bad")
    await send("bad")
    assertEquals((await send("ok")).status, 200)
    assertEquals((await send("bad")).status, 401)
    assertEquals((await send("ok")).status, 429)
  })

  it("stops a burst of wrong guesses at the limit while earlier ones are still in flight", async () => {
    const { send, hold } = buildApp()
    const release = hold()
    const pending: (Response | Promise<Response>)[] = []
    for (let i = 0; i < 10; i++) {
      pending.push(send("bad"))
      // A macrotask between arrivals: earlier handlers are running, none has finished.
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    release()
    const statuses = (await Promise.all(pending)).map((r) => r.status)
    assertEquals(statuses.filter((s) => s === 401).length, limit)
    assertEquals(statuses.filter((s) => s === 429).length, 10 - limit)
  })

  it("reports the budget left after the give-back", async () => {
    const { send } = buildApp()
    await send("bad")
    const res = await send("ok")
    assertEquals(res.headers.get("RateLimit-Remaining"), String(limit - 1))
  })

  it("lets a predicate decide what counts as success", async () => {
    const { send } = buildApp((response) => response.status === 401)
    for (let i = 0; i < limit * 2; i++) assertEquals((await send("bad")).status, 401)
    for (let i = 0; i < limit; i++) assertEquals((await send("ok")).status, 200)
    assertEquals((await send("ok")).status, 429)
  })

  it("counts every request when the option is off", async () => {
    const { send } = buildApp(false)
    for (let i = 0; i < limit; i++) assertEquals((await send("ok")).status, 200)
    assertEquals((await send("ok")).status, 429)
  })

  it("refuses to build over a limiter that cannot refund", () => {
    assertThrows(
      () =>
        createRateLimitMiddleware(
          { check: () => decisionFor(), reset: () => {} },
          { remoteAddr: () => undefined, keyResolver: () => "k", skipSuccessful: true },
        ),
      Error,
      "refund",
    )
  })

  it("gives back the successful request's own slot, not a later failure's", async () => {
    const { clock, advance } = fakeClock()
    const limiter = createMemoryRateLimiter({ windowMs: 1000, limit: 2, clock })
    let release = () => {}
    const app = new Hono()
    app.use(
      createRateLimitMiddleware(limiter, {
        remoteAddr: () => undefined,
        keyResolver: () => "user:1",
        skipSuccessful: true,
      }),
    )
    app.get("/check", async (c) => {
      if (c.req.query("code") === "held") {
        await new Promise<void>((resolve) => release = resolve)
        return c.text("yes")
      }
      return c.text("no", 401)
    })
    const send = (code: string) => app.request(new Request(`http://localhost/check?code=${code}`))

    const held = send("held")
    await new Promise((resolve) => setTimeout(resolve, 0))
    advance(400)
    assertEquals((await send("bad")).status, 401)
    release()
    assertEquals((await held).status, 200)
    assertEquals((await send("bad")).status, 401)
    // Both failures sit at T0+400, so the window is full until T0+1400.
    advance(600)
    assertEquals((await send("bad")).status, 429)
  })

  /** A limiter whose `refund` always throws, as one over a store that just went down. */
  function failingRefundApp(
    onRefundError?: (error: unknown, key: string) => unknown,
    response?: () => Response,
  ) {
    const limiter = createMemoryRateLimiter({ windowMs: 60_000, limit: 3, clock: () => T0 })
    const app = new Hono()
    app.use(
      createRateLimitMiddleware(
        {
          check: (key) => limiter.check(key),
          reset: (key) => limiter.reset(key),
          refund: () => Promise.reject(new Error("store is down")),
        },
        {
          remoteAddr: () => undefined,
          keyResolver: () => "user:1",
          skipSuccessful: true,
          onRefundError: onRefundError as (error: unknown, key: string) => void,
        },
      ),
    )
    app.get("/check", (c) => {
      if (response !== undefined) return response()
      c.header("Set-Cookie", "session=new; HttpOnly")
      return c.text("yes")
    })
    return () => app.request(new Request("http://localhost/check"))
  }

  it("sends every RateLimit header on Response.redirect() when the refund fails", async () => {
    const send = failingRefundApp(undefined, () => Response.redirect("http://localhost/there", 302))

    const res = await send()

    assertEquals(res.status, 302)
    assertEquals(res.headers.get("location"), "http://localhost/there")
    assertEquals(res.headers.get("RateLimit-Limit"), "3")
    assertEquals(res.headers.get("RateLimit-Remaining"), "2")
    assertEquals(res.headers.get("RateLimit-Reset"), "60")
  })

  it("keeps a successful response and its Set-Cookie when the refund fails", async () => {
    const errors: string[] = []
    const send = failingRefundApp((error, key) => {
      errors.push(`${key}: ${(error as Error).message}`)
    })

    const response = await send()

    assertEquals(response.status, 200)
    assertEquals(response.headers.get("set-cookie"), "session=new; HttpOnly")
    assertEquals(await response.text(), "yes")
    assertEquals(errors, ["user:1: store is down"])
    assertEquals(response.headers.get("ratelimit-remaining"), "2")
  })

  it("keeps the response when onRefundError itself throws or rejects", async () => {
    const throwing = await failingRefundApp(() => {
      throw new Error("reporter is down")
    })()
    const rejecting = await failingRefundApp(() => Promise.reject(new Error("reporter is down")))()
    // An unhandled rejection would fail this test once the event loop turns.
    await new Promise((resolve) => setTimeout(resolve, 0))

    assertEquals([throwing.status, rejecting.status], [200, 200])
  })

  it("keeps a redirect a redirect when the budget is given back", async () => {
    const limiter = createMemoryRateLimiter({ windowMs: 60_000, limit: 3, clock: () => T0 })
    const app = new Hono()
    app.use(
      createRateLimitMiddleware(limiter, {
        remoteAddr: () => undefined,
        keyResolver: () => "user:1",
        skipSuccessful: () => true,
      }),
    )
    app.get("/go", () => Response.redirect("http://localhost/there", 302))
    const res = await app.request(new Request("http://localhost/go"))
    assertEquals(res.status, 302)
    assertEquals(res.headers.get("location"), "http://localhost/there")
    assertEquals(res.headers.get("RateLimit-Remaining"), "3")
  })

  it("rejects a skipSuccessful that is neither a boolean nor a function", () => {
    assertThrows(
      () =>
        createRateLimitMiddleware(
          createMemoryRateLimiter({ windowMs: 1000, limit: 1 }),
          { remoteAddr: () => undefined, keyResolver: () => "k", skipSuccessful: "yes" as never },
        ),
      Error,
      "boolean or function",
    )
  })

  function decisionFor(): RateLimitDecision {
    return { allowed: true, remaining: 1, retryAfterMs: 0, resetAfterMs: 0, limit: 1 }
  }

  /**
   * A response with a 1xx status, as `Deno.upgradeWebSocket` returns for `101`. The constructor
   * accepts only 200..599, so the status is put on the instance afterwards; rebuilding it with
   * `new Response(body, response)` throws `RangeError`, as it does for a real one. Its headers are
   * immutable (`Response.error()`), so the middleware could add a header only by rebuilding it.
   */
  function informational(status: number): Response {
    const response = Response.error()
    Object.defineProperty(response, "status", { value: status })
    return response
  }

  /** GET /up answers with `response`, behind the middleware with `skipSuccessful`. */
  function informationalApp(
    response: () => Response,
    skipSuccessful: boolean | ((r: Response) => boolean),
  ) {
    const limiter = createMemoryRateLimiter({ windowMs: 60_000, limit: 2, clock: () => T0 })
    const app = new Hono()
    app.use(
      createRateLimitMiddleware(limiter, {
        remoteAddr: () => undefined,
        keyResolver: () => "user:1",
        skipSuccessful,
      }),
    )
    app.get("/up", () => response())
    return () => app.request(new Request("http://localhost/up"))
  }

  for (const status of [101, 103]) {
    it(`passes a ${status} response through as the same instance`, async () => {
      const response = informational(status)
      const send = informationalApp(() => response, true)
      assertStrictEquals(await send(), response)
    })

    it(`passes a ${status} response through when the predicate calls it successful`, async () => {
      const response = informational(status)
      const send = informationalApp(() => response, () => true)
      assertStrictEquals(await send(), response)
    })
  }

  it("spends the budget on a 101 upgrade, which is not a success by default", async () => {
    const send = informationalApp(() => informational(101), true)
    assertEquals((await send()).status, 101)
    assertEquals((await send()).status, 101)
    assertEquals((await send()).status, 429)
  })

  it("sends every RateLimit header on a redirect whose budget is given back", async () => {
    const send = informationalApp(() => Response.redirect("http://localhost/there", 302), true)
    const res = await send()
    assertEquals(res.status, 302)
    assertEquals(res.headers.get("RateLimit-Limit"), "2")
    assertEquals(res.headers.get("RateLimit-Remaining"), "2")
    assertEquals(res.headers.get("RateLimit-Reset"), "60")
  })
})

describe("headers on a response the handler built itself", () => {
  /** GET /r answers with `response()`, behind a limit of 2 with `skipSuccessful` off. */
  function app(response: () => Response) {
    const limiter = createMemoryRateLimiter({ windowMs: 60_000, limit: 2, clock: () => T0 })
    const hono = new Hono()
    hono.use(
      createRateLimitMiddleware(limiter, {
        remoteAddr: () => undefined,
        keyResolver: () => "user:1",
      }),
    )
    hono.get("/r", () => response())
    return () => hono.request(new Request("http://localhost/r"))
  }

  it("sends every RateLimit header on new Response()", async () => {
    const res = await app(() => new Response("x", { status: 201 }))()
    assertEquals(res.status, 201)
    assertEquals(await res.text(), "x")
    assertEquals(res.headers.get("RateLimit-Limit"), "2")
    assertEquals(res.headers.get("RateLimit-Remaining"), "1")
    assertEquals(res.headers.get("RateLimit-Reset"), "60")
  })

  it("sends every RateLimit header on Response.redirect()", async () => {
    const res = await app(() => Response.redirect("http://localhost/there", 303))()
    assertEquals(res.status, 303)
    assertEquals(res.headers.get("location"), "http://localhost/there")
    assertEquals(res.headers.get("RateLimit-Limit"), "2")
    assertEquals(res.headers.get("RateLimit-Remaining"), "1")
    assertEquals(res.headers.get("RateLimit-Reset"), "60")
  })

  it("sends fresh RateLimit headers each time a handler returns one shared Response", async () => {
    const shared = new Response(null, { status: 204 })
    const send = app(() => shared)

    const first = await send()
    const second = await send()

    assertEquals(first.headers.get("RateLimit-Remaining"), "1")
    assertEquals(second.headers.get("RateLimit-Remaining"), "0")
    assertEquals(shared.headers.has("RateLimit-Remaining"), false)
  })

  it("keeps a RateLimit header the handler set itself", async () => {
    const res = await app(() => new Response("x", { headers: { "RateLimit-Limit": "99" } }))()
    assertEquals(res.headers.get("RateLimit-Limit"), "99")
    assertEquals(res.headers.get("RateLimit-Reset"), "60")
  })
})

describe("denoServeRemoteAddr", () => {
  it("keys a request on the peer address deno serve hands to Hono", async () => {
    const seen: (string | undefined)[] = []
    const app = new Hono()
    app.use(createRateLimitMiddleware(createMemoryRateLimiter({ windowMs: 60_000, limit: 5 }), {
      remoteAddr: denoServeRemoteAddr,
      keyResolver: (_req, context) => {
        const peer = (context as { remoteAddr?: string }).remoteAddr
        seen.push(peer)
        return peer ?? "none"
      },
    }))
    app.get("/", (c) => c.text("ok"))
    const env = { remoteAddr: { transport: "tcp", hostname: "192.0.2.7", port: 40000 } }

    assertEquals((await app.request("/", {}, env)).status, 200)
    assertEquals(seen, ["192.0.2.7"])
  })

  it("gives undefined when there is no address, or no hostname in it", () => {
    const req = new Request("http://test.example/")
    assertEquals(denoServeRemoteAddr({ req }), undefined)
    assertEquals(denoServeRemoteAddr({ req, env: {} as never }), undefined)
    const unix = { remoteAddr: { transport: "unix", path: "/run/app.sock" } }
    assertEquals(denoServeRemoteAddr({ req, env: unix as never }), undefined)
    const wrongType = { remoteAddr: { hostname: 7 } }
    assertEquals(denoServeRemoteAddr({ req, env: wrongType as never }), undefined)
  })
})

describe("serveRemoteAddr", () => {
  it("keys a request on the connection's address, not on a forwarding header", async () => {
    const seen: (string | undefined)[] = []
    const app = new Hono()
    app.use(createRateLimitMiddleware(createMemoryRateLimiter({ windowMs: 60_000, limit: 5 }), {
      remoteAddr: serveRemoteAddr,
      keyResolver: (_req, context) => {
        const peer = (context as { remoteAddr?: string }).remoteAddr
        seen.push(peer)
        return peer ?? "none"
      },
    }))
    app.get("/", (c) => c.text("ok"))
    const env = { remoteAddr: { hostname: "192.0.2.7", port: 40000 } }
    const headers = { "x-forwarded-for": "203.0.113.9" }

    assertEquals((await app.request("/", { headers }, env)).status, 200)
    assertEquals(seen, ["192.0.2.7"])
  })
})
