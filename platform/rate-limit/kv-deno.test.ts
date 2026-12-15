/// <reference lib="deno.unstable" />
// Runs the limiter on a real Deno KV database, so a parallel burst meets Deno KV's own scheduling,
// not the fake's in `kv.test.ts`. The root `test` task passes `--unstable-kv` for this.
import { assertEquals } from "@std/assert"
import { afterAll, describe, it } from "@std/testing/bdd"
import { Hono } from "hono"

import { createRateLimitMiddleware } from "./hono.ts"
import { createKvStore, denoKvBackend } from "./kv.ts"
import { createStoreLimiter } from "./memory.ts"

/** One in-memory database for the file; each test takes its own namespace in it. */
const kv = await Deno.openKv(":memory:")
let namespaces = 0

/** A limiter over the database, `limit: 3` in a minute, in a namespace no other test uses. */
function kvLimiter() {
  const backend = denoKvBackend(kv, `rate-limit-${++namespaces}`)
  return createStoreLimiter(createKvStore({ backend }), { windowMs: 60_000, limit: 3 })
}

describe("StoreRateLimiter over Deno KV", () => {
  afterAll(() => kv.close())

  it("allows exactly the limit out of a parallel burst for one key", async () => {
    const limiter = kvLimiter()
    const decisions = await Promise.all(
      Array.from({ length: 50 }, () => limiter.check("login:alice")),
    )
    assertEquals(decisions.filter((decision) => decision.allowed).length, 3)
  })

  it("answers 429 to all but the limit of a parallel burst through the middleware", async () => {
    const app = new Hono()
    app.use(
      "*",
      createRateLimitMiddleware(kvLimiter(), {
        remoteAddr: () => undefined,
        keyResolver: () => "login:alice",
      }),
    )
    app.post("/sign-in", (c) => c.text("wrong password", 401))

    const responses = await Promise.all(
      Array.from({ length: 50 }, () => app.request("/sign-in", { method: "POST" })),
    )
    const statuses = responses.map((response) => response.status)
    assertEquals(statuses.filter((status) => status === 401).length, 3)
    assertEquals(statuses.filter((status) => status === 429).length, 47)
  })
})
