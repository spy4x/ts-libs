import { assertEquals } from "@std/assert"
import type { DnsLookupOptions } from "@spy4x/net/dns"
import type { DnsResolver } from "@spy4x/net/url-policy"
import { checkPublicOrigin } from "./_public-host.ts"

/** A resolver that answers `answer`, or never answers when it is `null`; it keeps each signal. */
const fakeResolver = (answer: (() => Promise<string[]>) | null) => {
  const signals: (AbortSignal | undefined)[] = []
  const resolver: DnsResolver = {
    resolve: (_hostname: string, options?: DnsLookupOptions) => {
      signals.push(options?.signal)
      return answer === null ? new Promise<string[]>(() => {}) : answer()
    },
  }
  return { signals, resolver }
}

Deno.test("passes a host that resolves only to public addresses", async () => {
  const { resolver } = fakeResolver(() => Promise.resolve(["93.184.216.34"]))
  assertEquals(
    await checkPublicOrigin("https://social.example.com", "url", 1_000, resolver),
    undefined,
  )
})

Deno.test("gives up at the deadline and aborts the signal the lookup was given", async () => {
  const { signals, resolver } = fakeResolver(null)
  const error = await checkPublicOrigin("https://social.example.com", "url", 5, resolver)
  assertEquals(error, "invalid options: url did not resolve in time")
  assertEquals(signals.length, 1)
  assertEquals(signals[0]?.aborted, true)
})

Deno.test("tells a host that resolves to a private address from one that does not resolve", async () => {
  const { resolver: private_ } = fakeResolver(() => Promise.resolve(["10.0.0.7"]))
  assertEquals(
    await checkPublicOrigin("https://social.example.com", "url", 1_000, private_),
    "invalid options: url must be a public address",
  )
  const { resolver: failing } = fakeResolver(() => Promise.reject(new Error("SERVFAIL secret.lan")))
  assertEquals(
    await checkPublicOrigin("https://social.example.com", "url", 1_000, failing),
    "invalid options: url does not resolve",
  )
})

Deno.test("tells an http origin to use https, without a lookup", async () => {
  const { signals, resolver } = fakeResolver(() => Promise.resolve(["93.184.216.34"]))
  assertEquals(
    await checkPublicOrigin("http://social.example.com", "url", 1_000, resolver),
    "invalid options: url must use https",
  )
  assertEquals(signals.length, 0)
})

Deno.test("refuses a private address literal without a lookup", async () => {
  const { signals, resolver } = fakeResolver(() => Promise.resolve(["93.184.216.34"]))
  assertEquals(
    await checkPublicOrigin("https://127.0.0.1", "url", 1_000, resolver),
    "invalid options: url must be a public address",
  )
  assertEquals(signals.length, 0)
})
