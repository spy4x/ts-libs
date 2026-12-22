/**
 * Hono middleware factory over any limiter from `memory.ts`.
 *
 * What is emitted is **draft-6**: the three separate fields `RateLimit-Limit`,
 * `RateLimit-Remaining` and `RateLimit-Reset`, plus `Retry-After` on a rejection. Draft-7 replaced
 * them with one combined `RateLimit` field, which is not emitted, so a client written against draft-7 will not find the combined header here.
 *
 * Configuration is validated with arktype at factory time: a limiter built with `limit: 0` or a
 * negative window would silently deny or allow everything, and that failure belongs at startup, not
 * in production traffic. `remoteAddr` is checked the same way and for the same reason: with no
 * accessor wired and no trusted proxy header, every anonymous request buckets on the same
 * placeholder address, and a config that can do that silently is exactly the kind this factory
 * refuses to build. See {@link RateLimitMiddlewareOptions.remoteAddr}.
 *
 * ## Key resolution
 *
 * `keyResolver(req)` is a parameter, never a lookup into framework state: an optional lookup such as
 * `c.get?.("auth")` silently degrades every request to a shared `ip:unknown` bucket when the auth
 * middleware has not run. `userThenIp(userId)` provides
 * the `user:<id>` / `ip:<addr>` shape; anything else is the caller's own resolver.
 *
 * ## Headers
 *
 * Draft-6 headers:
 *
 * | Header                | Value                                                           |
 * | --------------------- | --------------------------------------------------------------- |
 * | `RateLimit-Limit`     | requests allowed per window                                     |
 * | `RateLimit-Remaining` | requests left in the window, never negative                     |
 * | `RateLimit-Reset`     | seconds until the window has room (or until the retry succeeds) |
 * | `Retry-After`         | the same countdown, on a 429 only                               |
 *
 * Every value is a whole number of seconds rendered as a decimal string — no fractions, no negatives,
 * rounded up, because rounding down advertises a retry that the limiter still rejects. Draft-7's
 * combined `RateLimit` field is not emitted.
 *
 * A `RateLimit-*` header already on the handler's response wins: the middleware adds only the ones
 * missing, so a handler can override a value. The one exception is `RateLimit-Remaining` after a
 * refund under `skipSuccessful`, which always shows the slot given back. The headers go on a copy
 * of the response, never on the handler's own instance, so a handler may return one shared
 * module-level `Response` to every request.
 *
 * ## Counting failures only
 *
 * `skipSuccessful: true` on `createRateLimitMiddleware` spends the budget on failed requests only
 * (status 400 or above), for a one-time-code or password step where a correct answer must not lock
 * its owner out. Pass a function `(response) => boolean` to decide what counts as success. The slot
 * is reserved before the handler and given back after a successful response through the limiter's
 * `refund`, so a burst of parallel wrong guesses still stops at `limit`. Both limiters in `memory.ts`
 * implement `refund`; a custom limiter must too. A predicate must not read the response body unless
 * it calls `response.clone()` first, because the same response is sent to the client afterwards.
 *
 * A refund that fails, for example because the shared store went down after the handler ran, never
 * changes the response: the slot stays spent, which errs on the safe side, and a completed sign-in
 * keeps its status and its `Set-Cookie`. Pass `onRefundError: (error, key) => …` to hear about it; an
 * `onRefundError` that throws or rejects is ignored.
 *
 * @module
 */

import { type as arkType } from "arktype"
import type { Context, Env, MiddlewareHandler } from "hono"

import { clientIp, clientIpBucket, type TrustedProxyHeader } from "./client-ip.ts"
import type { RateLimitDecision, RateLimiter } from "./memory.ts"

/** JSON-safe response body for a rejected request. */
export interface RateLimitErrorBody {
  /** The rejection message, `RateLimitMiddlewareOptions.errorMessage` or its default. */
  error: string
}

/**
 * Statuses a rejection may use.
 *
 * Spelled out instead of importing Hono's `ContentfulStatusCode`: `hono`'s root module does not
 * re-export that type (`TS2305`), and this workspace's import map has no entry for the deep
 * `hono/utils/http-status` path it lives in. A literal union is also the honest shape — a limiter
 * rejects with a client or server error and nothing else.
 */
export type RejectionStatus =
  | 400
  | 401
  | 403
  | 404
  | 408
  | 409
  | 410
  | 418
  | 422
  | 425
  | 429
  | 451
  | 500
  | 502
  | 503
  | 504

/** The same set at runtime, so a bad status is refused at startup rather than at first rejection. */
export const REJECTION_STATUSES: ReadonlySet<number> = new Set<number>([
  400,
  401,
  403,
  404,
  408,
  409,
  410,
  418,
  422,
  425,
  429,
  451,
  500,
  502,
  503,
  504,
])

/** Header names, overridable for callers that need a prefixed variant. */
export interface RateLimitHeaderNames {
  /** The header that carries the window's request limit. */
  limit: string
  /** The header that carries the requests left in the window. */
  remaining: string
  /** The header that carries the seconds until the window resets. */
  reset: string
  /** The header that carries the seconds to wait after a rejection. */
  retryAfter: string
}

/** Default draft-6 header names. */
export const RATE_LIMIT_HEADERS: RateLimitHeaderNames = {
  limit: "RateLimit-Limit",
  remaining: "RateLimit-Remaining",
  reset: "RateLimit-Reset",
  retryAfter: "Retry-After",
}

/**
 * Runtime-validated middleware configuration.
 *
 * `"+": "reject"` makes an unknown key a startup error rather than a silent no-op, and the bounds
 * reject the two settings that would otherwise disable the limiter in production: a rejection
 * status outside the 4xx/5xx range and an empty message.
 */
const optionsSchema = arkType({
  "+": "reject",
  "keyResolver?": "Function",
  "remoteAddr?": "Function",
  "errorMessage?": "string>0",
  "status?": "400 <= number.integer <= 599",
  "keyPrefix?": "string",
  "headers?": "object",
  // Checked by hand below: arktype reads `Function` as "object" and words the error that way.
  "skipSuccessful?": "unknown",
  "onRefundError?": "unknown",
})

/**
 * The framework context handed to a key resolver and to a {@link RemoteAddrResolver}.
 *
 * Generic over the caller's Hono `Env` so `context.env` keeps its type. Everything is optional
 * except `req`: this is exactly the surface the middleware can guarantee, and a resolver written
 * against it stays testable with a bare object literal.
 */
export interface RateLimitContext<E extends Env = Record<string, never>> {
  /** The underlying request, headers included. */
  req: Request
  /** Hono's environment for this request — `c.env`, where a peer-address accessor is usually put. */
  env?: E
  /** Read a Hono context variable, e.g. the authenticated user set by an earlier middleware. */
  get?: (key: string) => unknown
}

/**
 * Resolve a client's peer address from a runtime handle, for {@link RateLimitMiddlewareOptions}.
 *
 * The parameter is whatever the caller's runtime exposes — `Deno.serve`'s `server`,
 * `Bun.serve`'s `server`, or a Node adapter. Only `address` is read, so a structural handle is
 * enough and no runtime type has to be imported. Returning `undefined` is fine: the resolver then
 * falls back to `clientIp`'s placeholder.
 */
export type RemoteAddrResolver<E extends Env = Record<string, never>> = (
  context: RateLimitContext<E>,
) => string | undefined

/**
 * The {@link RemoteAddrResolver} for an app run by `serve` from `@spy4x/platform/server/serve`, on
 * Deno, Node or Bun, or by `deno serve` (or handed to `Deno.serve` as `app.fetch`): each passes the
 * connection's info to Hono as `env`, and this reads its `remoteAddr.hostname`, the peer's IP
 * address, taken from the connection and never from a header. Anything else in that place, such as
 * a Unix socket address with no `hostname`, or no `env` at all under `app.request()` in a test,
 * gives `undefined`.
 */
export function serveRemoteAddr<E extends Env = Record<string, never>>(
  context: RateLimitContext<E>,
): string | undefined {
  const env = context.env as { remoteAddr?: { hostname?: unknown } } | undefined
  const hostname = env?.remoteAddr?.hostname
  return typeof hostname === "string" ? hostname : undefined
}

/**
 * The same resolver as {@link serveRemoteAddr}, under the name it had while only Deno filled
 * `remoteAddr` in. Kept for the apps that import it.
 */
export function denoServeRemoteAddr<E extends Env = Record<string, never>>(
  context: RateLimitContext<E>,
): string | undefined {
  return serveRemoteAddr(context)
}

/**
 * Key the current request. Receives the request and, since that carries no peer address, the
 * framework context as a second parameter — `context.remoteAddr` holds whatever
 * {@link RateLimitMiddlewareOptions.remoteAddr} resolved, which is how a deployment with no
 * header-rewriting proxy keys on the connection instead of on a forgeable header.
 */
export type KeyResolver<E extends Env = Record<string, never>> = (
  req: Request,
  context: RateLimitContext<E>,
) => string | Promise<string>

/** Options for {@link createRateLimitMiddleware}. */
export interface RateLimitMiddlewareOptions<E extends Env = Record<string, never>> {
  /**
   * Bucket the request. Given the request plus the context, because a request alone carries no peer
   * address, and reaching into Hono context for app state would couple the limiter to one app.
   */
  keyResolver: KeyResolver<E>
  /**
   * Where to read the connection's peer address, for resolvers that want it. Returned value is
   * exposed to `keyResolver` as `context.remoteAddr`.
   *
   * **Required**, even for a `keyResolver` that never reads `context.remoteAddr`: with no accessor
   * wired and forwarding headers left untrusted (the default), every anonymous request falls back
   * to `clientIp`'s placeholder address, so every client shares one bucket and one caller can lock
   * everyone else out — and nothing said so until it happened in production. Pass `() => undefined`
   * to record, explicitly, that this deployment has no peer address available.
   *
   * ```ts
   * import { Hono } from "hono"
   * import type { RateLimiter } from "@spy4x/platform/rate-limit"
   *
   * declare const limiter: RateLimiter
   * const app = new Hono()
   * app.use(createRateLimitMiddleware(limiter, {
   *   remoteAddr: serveRemoteAddr,
   *   keyResolver: userThenIp(() => undefined, { trustedProxy: false }),
   * }))
   * ```
   */
  remoteAddr: RemoteAddrResolver<E>
  /** Rejection body. Defaults to `"Too many requests, please try again later."` */
  errorMessage?: string
  /** Status for a rejection. Defaults to 429. */
  status?: RejectionStatus
  /** Namespace prepended to every key. */
  keyPrefix?: string
  /** Header names to write. Defaults to {@link RATE_LIMIT_HEADERS}. */
  headers?: Partial<RateLimitHeaderNames>
  /**
   * Spend the budget on failed requests only, for a check such as a one-time-code or password
   * step: a correct answer must never lock its owner out, while wrong ones still run out.
   *
   * `true` counts a response as successful when its status is in 200..399, so a `101` WebSocket
   * upgrade still spends the budget. A function receives the
   * response and returns true for one that must not spend the budget; it may be async. It must not
   * read the body unless it clones the response first (`response.clone()`): the same response is
   * sent to the client afterwards.
   *
   * The slot is **reserved before the handler runs** and given back afterwards when the response
   * is successful. Reserving first, instead of only reading the budget and counting afterwards,
   * keeps the limit honest under concurrency: a burst of parallel wrong guesses that all start
   * before the first one finishes still stops at `limit` on one instance, with either limiter in
   * `memory.ts` over any store. Across several instances it stops at `limit` only over a store
   * with an atomic `consume`, such as the Redis one; the Deno KV store from `kv.ts` has none, so
   * there the burst can pass up to about `limit × instances`. The cost is that a request in flight
   * holds a slot, so a burst of parallel correct requests can see a 429 until earlier ones finish.
   * A handler that throws keeps its slot spent.
   *
   * The limiter must implement `refund`; both limiters in `memory.ts` do, and the factory throws
   * for one that does not. `RateLimit-Remaining` on a successful response reflects the give-back.
   */
  skipSuccessful?: boolean | ((response: Response) => boolean | Promise<boolean>)
  /**
   * Told when giving a slot back after a successful response fails, for example because the shared
   * store went down after the handler ran. The response is sent unchanged either way: a failed
   * refund only leaves the slot spent, which errs on the safe side, and turning a completed sign-in
   * into a 500 would lose what the handler did, such as a new session cookie. An `onRefundError`
   * that throws or rejects is ignored.
   */
  onRefundError?: (error: unknown, key: string) => void | Promise<void>
}

/**
 * Middleware shape as Hono types it, exported so a caller can store one in an object literal.
 *
 * `Env` is the caller's own environment — `Hono`'s `Context` is happy to be passed where this
 * module's structural {@link RateLimitContext} is expected, which is why the middleware is written
 * against the narrow interface above.
 */
export type RateLimitMiddleware<E extends Env = Record<string, never>> = MiddlewareHandler<E>

/** Hono's `Context` for whichever environment the caller uses. */
export type RateLimitHonoContext<E extends Env = Record<string, never>> = Context<E>

/**
 * Build the middleware for a limiter.
 *
 * The key resolver is a parameter, so the coupling to an app's auth is explicit and the fallback is
 * the caller's own code, never a shared `ip:unknown` bucket.
 *
 * @param rateLimiter Limiter to consult. Sync or async, both are awaited.
 * @param options Runtime-validated configuration.
 */
export function createRateLimitMiddleware<E extends Env = Record<string, never>>(
  rateLimiter: RateLimiter,
  options: RateLimitMiddlewareOptions<E>,
): MiddlewareHandler<E> {
  const parsed = optionsSchema(options)
  if (parsed instanceof arkType.errors) {
    throw new Error(`invalid rate limit middleware options: ${parsed.summary}`)
  }
  if (typeof parsed.keyResolver !== "function") {
    throw new Error("invalid rate limit middleware options: keyResolver is required")
  }
  if (typeof parsed.remoteAddr !== "function") {
    throw new Error(
      "invalid rate limit middleware options: remoteAddr is required — pass a resolver, or " +
        "() => undefined to record that no peer address is available in this deployment",
    )
  }
  if (parsed.status !== undefined && !REJECTION_STATUSES.has(parsed.status)) {
    throw new Error(
      `invalid rate limit middleware options: status ${parsed.status} is not sendable`,
    )
  }

  const keyResolver = parsed.keyResolver as KeyResolver<E>
  const remoteAddrResolver = parsed.remoteAddr as RemoteAddrResolver<E>
  const message = parsed.errorMessage ??
    "Too many requests, please try again later."
  // The schema has already bounded this to an integer in 400..599; the cast only names it.
  const status = (parsed.status ?? 429) as RejectionStatus
  const prefix = parsed.keyPrefix ?? ""
  const headers: RateLimitHeaderNames = { ...RATE_LIMIT_HEADERS, ...options.headers }
  const skip = parsed.skipSuccessful
  if (skip !== undefined && typeof skip !== "boolean" && typeof skip !== "function") {
    throw new Error(
      "invalid rate limit middleware options: skipSuccessful must be a boolean or function",
    )
  }
  const isSuccessful: ((response: Response) => boolean | Promise<boolean>) | undefined =
    skip === true
      ? (response) => response.status >= 200 && response.status < 400
      : typeof skip === "function"
      ? skip as (response: Response) => boolean | Promise<boolean>
      : undefined
  const onRefundError = parsed.onRefundError
  if (onRefundError !== undefined && typeof onRefundError !== "function") {
    throw new Error("invalid rate limit middleware options: onRefundError must be a function")
  }
  const reportRefundError = (error: unknown, key: string): void => {
    try {
      Promise.resolve(
        (onRefundError as RateLimitMiddlewareOptions<E>["onRefundError"])?.(error, key),
      ).catch(() => {})
    } catch {
      // A failing reporter must not fail the response it reports on.
    }
  }
  const refund = rateLimiter.refund?.bind(rateLimiter)
  if (isSuccessful !== undefined && refund === undefined) {
    throw new Error(
      "invalid rate limit middleware options: skipSuccessful needs a limiter with refund()",
    )
  }

  return async (c, next) => {
    const request = c.req.raw
    const { env } = c as { env?: E }
    const context: RateLimitContext<E> & { remoteAddr?: string } = {
      req: request,
      env,
      get: (key: string) => c.get?.(key as never),
    }
    // Resolved before the key, so `keyResolver` can bucket on the connection's own address rather
    // than on a header the client set.
    context.remoteAddr = remoteAddrResolver(context)

    const key = `${prefix}${await keyResolver(request, context)}`
    const decision = await rateLimiter.check(key)

    for (const [name, value] of Object.entries(decisionHeaders(decision, headers))) {
      c.header(name, value)
    }

    if (decision.allowed) {
      await next()
      const out = decisionHeaders(decision, headers)
      // Set only where missing: a header the handler set itself wins.
      const replace = new Set<string>()
      if (isSuccessful !== undefined && await isSuccessful(c.res)) {
        try {
          await refund?.(key, decision.at)
          out[headers.remaining] = String(Math.min(decision.limit, decision.remaining + 1))
          replace.add(headers.remaining)
        } catch (error) {
          // The slot stays spent and the response goes out as the handler built it.
          reportRefundError(error, key)
        }
      }
      // A response the handler returned itself (`new Response()`, `Response.redirect()`) drops the
      // headers set above; put them back on a copy. Never on the handler's own instance: it may be
      // a shared one, reused by the next request, or carry immutable headers. A 1xx such as a `101`
      // WebSocket upgrade passes untouched: the constructor refuses its status, and Deno ties the
      // socket to that exact instance.
      const res = c.res
      if (res.status < 200 || res.status > 599) return
      const missing = Object.entries(out).filter(([name]) =>
        replace.has(name) || !res.headers.has(name)
      )
      if (missing.length === 0) return
      c.res = new Response(res.body, res)
      for (const [name, value] of missing) c.res.headers.set(name, value)
      return
    }
    return c.json({ error: message }, status)
  }
}

/**
 * Draft-6 headers for one decision.
 *
 * Every value is a non-negative integer rendered as a decimal string: `RateLimit-Reset` and
 * `Retry-After` are whole seconds, and the draft allows neither fractions nor negatives. The
 * conversion therefore clamps at zero and rounds up — rounding down would advertise a retry that
 * the limiter still rejects. `Retry-After` appears only on a rejection: a successful response has
 * nothing to retry. `RateLimit-Reset` stays the time left in the window on both paths, so a
 * rejected client can watch it count down.
 */
export function decisionHeaders(
  decision: RateLimitDecision,
  headers: RateLimitHeaderNames = RATE_LIMIT_HEADERS,
): Record<string, string> {
  const remaining = Math.max(0, Math.floor(decision.remaining))
  const secondsLeft = decision.allowed ? decision.resetAfterMs : decision.retryAfterMs
  const out: Record<string, string> = {
    [headers.limit]: String(Math.max(1, Math.floor(decision.limit))),
    [headers.remaining]: String(remaining),
    [headers.reset]: String(Math.max(1, Math.ceil(secondsLeft / 1000))),
  }
  if (!decision.allowed) {
    out[headers.retryAfter] = String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000)))
  }
  return out
}

/** Options for {@link userThenIp}. */
export interface UserThenIpOptions {
  /** Which forwarding header to trust, as `clientIp`'s `trustedProxy`. Defaults to `false`. */
  trustedProxy?: boolean | TrustedProxyHeader
  /** Read the header only from a peer inside these CIDR ranges, as `clientIp`'s option. */
  trustedProxies?: readonly string[]
  /** Key each IPv6 address on its own instead of on its /64. Defaults to `false`. */
  ipv6PerAddress?: boolean
}

/**
 * Key a request on the authenticated user when the caller can find one, else on the client IP.
 *
 * Exported because it is the resolver nearly every caller wants: it covers the `user:<id>` /
 * `ip:<addr>` shape and leaves "what is a user" in the app. The peer address, when the caller wired
 * a {@link RateLimitMiddlewareOptions.remoteAddr} accessor, arrives as `context.remoteAddr`.
 *
 * `trustedProxy` defaults to **false** here: with no proxy in front, trusting `X-Forwarded-For` or
 * `CF-Connecting-IP` lets a caller rotate the header and mint a fresh bucket per request, which
 * defeats the limiter entirely. Set it to `true` only behind a proxy that strips and rewrites all
 * three headers, or to a single {@link TrustedProxyHeader} behind one that rewrites only that
 * header — for example `"x-real-ip"` behind Traefik's default settings (an empty
 * `forwardedHeaders.trustedIPs`), which pass `CF-Connecting-IP` through unrewritten. With
 * `trustedIPs` configured (e.g. Cloudflare in front of Traefik), Traefik keeps the trusted
 * upstream's `X-Real-IP` instead, so a forged value can pass through — trust `"cf-connecting-ip"`
 * in that layout instead. See `client-ip.ts`'s module doc for the full trust boundary.
 *
 * `trustedProxies` narrows the trust to connections from those CIDR ranges (see `clientIp`).
 *
 * An IPv6 client is keyed on its /64 network (`ip:2001:db8:1:2::/64`, see `clientIpBucket`), so a
 * client cannot escape the limit by rotating through the 2^64 addresses one allocation gives it.
 * IPv4 keys are per address. `ipv6PerAddress: true` keys every IPv6 address separately, for a
 * deployment where one /64 is really shared by unrelated clients.
 */
export function userThenIp<E extends Env = Record<string, never>>(
  userId: (req: Request, context: RateLimitContext<E>) =>
    | string
    | undefined
    | Promise<
      string | undefined
    >,
  options: UserThenIpOptions = {},
): KeyResolver<E> {
  const trustedProxy = options.trustedProxy ?? false
  const clientIpOptions = { trustedProxies: options.trustedProxies }
  return async (req, context) => {
    const id = await userId(req, context)
    if (id !== undefined && id !== "") return `user:${id}`
    const remoteAddr = (context as { remoteAddr?: string }).remoteAddr
    const ip = clientIp(req, remoteAddr, trustedProxy, clientIpOptions)
    return `ip:${options.ipv6PerAddress === true ? ip : clientIpBucket(ip)}`
  }
}
