/**
 * Safe HTTP fetch.
 *
 * Validates the URL — and every redirect target — through `validatePublicUrl`,
 * uses `redirect: "manual"` so each `Location` is inspected before it is
 * followed, and keeps a single `AbortController` alive across the whole
 * redirect chain so one timeout governs the entire exchange.
 *
 * THE TIMEOUT COVERS DNS TOO: the `AbortController` and its timer are created
 * before the first `validatePublicUrl`, and every `validatePublicUrl` call is
 * raced against that signal, so a lookup still pending at the deadline makes
 * `safeFetch` reject at once with the signal's reason, the same error a slow
 * response gives. The resolver also gets the signal: `defaultResolver` stops
 * its lookup, while a resolver that ignores the signal keeps running in the
 * background and its late answer is dropped. No request is sent to a target
 * whose lookup did not finish. The timer is cleared in `finally` either way.
 *
 * Body-read timeouts (after headers arrive) are handled separately by
 * `net/bounded-body`: once `safeFetch` returns, its timer is gone and a stalled
 * body is governed by the caller's read budget.
 *
 * RELATIVE LOCATIONS: a `Location` that does not parse standalone is resolved
 * against the current URL (`new URL(location, currentUrl)`), which is what
 * RFC 9110 requires. A `Location` that parses to a non-http(s) scheme — a
 * crafted `javascript:` header, say — is rejected by the policy, never fetched.
 *
 * CREDENTIALS DO NOT CROSS AN ORIGIN: taking redirect handling away from the
 * platform `fetch` also took away its header rules, so the caller's
 * `Authorization`, `Cookie` and `Proxy-Authorization` are dropped here the
 * moment a hop changes origin — see `CREDENTIAL_HEADERS`.
 *
 * A REQUEST BODY DOES NOT CROSS AN ORIGIN EITHER: a 307 or 308 that would carry
 * `options.body` to another origin is refused, and so is one whose body cannot be
 * sent twice: anything but a string, `Blob`, `ArrayBuffer`, typed array or
 * `DataView`, `FormData` or `URLSearchParams` — a stream or an (async) iterable
 * is read once. A redirect that turns the request into a `GET` drops the body,
 * as the platform `fetch` does.
 *
 * ## The second lookup, and how to close it
 *
 * The guard resolves the hostname, decides the address is public, and then hands
 * the **name** to `fetch` — which resolves it again. Whoever runs the DNS server
 * for that name chooses both answers. Answer with a public address the first time
 * and `127.0.0.1` the second, and the request goes somewhere the guard never
 * looked. This is DNS rebinding, it is a standard attack rather than a theoretical
 * one, and no amount of care inside this module closes it: the platform `fetch`
 * accepts a name, not the address that was checked.
 *
 * The runtime closes most of it. Deno applies `--deny-net` at connection time,
 * against the address the connection is actually going to, so a second answer
 * pointing inside the network is refused by the process rather than by the guard.
 * One spelling of "this machine" is left over, and it is named below. The list is
 * exported so it does not have to be retyped:
 *
 * ```ts
 * import { DENY_NET_ADDRESSES, denyNetFlag } from "@spy4x/net/url-policy"
 *
 * console.log(denyNetFlag())
 * // --deny-net=10.0.0.0/8,100.64.0.0/10,127.0.0.0/8,169.254.0.0/16,…,[::1],[::]
 * ```
 *
 * Print it once and paste the result into the task, the Dockerfile or the unit
 * file that starts the process — permissions are fixed when a process starts, so
 * nothing the process itself calls can apply them:
 *
 * ```bash
 * deno run --allow-net --deny-net=10.0.0.0/8,127.0.0.0/8,169.254.0.0/16,… server.ts
 * ```
 *
 * Verified on Deno 2.9.7, with a server listening on `127.0.0.1` in another
 * process: without the flag the fetch returns the internal service's body, with it
 * the fetch fails with `Requires net access to "127.0.0.1:<port>"`.
 *
 * Four things about this layer are worth knowing before you rely on it:
 *
 * - **`0.0.0.0` still reaches services on this machine.** With exactly the flag
 *   above, `fetch("http://0.0.0.0:<port>/")` returns the body of a server
 *   listening locally, so a name that re-resolves to `0.0.0.0` is not covered.
 *   `0.0.0.0` cannot go in the list, because a denied address cannot be listened
 *   on either and `Deno.serve` binds the wildcard address by default: adding
 *   `0.0.0.0/32` makes the application fail to start with `NotCapable`. A process
 *   that never listens — a worker, a CLI, a job — can append `0.0.0.0/32` to the
 *   flag and close this too. One that serves has to live with it, or serve from a
 *   different process than the one that fetches. Both halves measured on
 *   Deno 2.9.7.
 * - **It covers IPv4 ranges and two IPv6 addresses.** `--deny-net` takes a CIDR
 *   range for IPv4, but not for IPv6: `--deny-net=fc00::/7` stops the process from
 *   starting (`ipv6 addresses must be enclosed in square brackets`), and
 *   `[fc00::]/7` is not a host it accepts either. Only single addresses can be
 *   written, which is why the list carries `[::1]` and `[::]` and nothing else in
 *   that family — unique-local and link-local IPv6 have the guard itself as their
 *   only layer. `[::]` can be denied where `0.0.0.0` cannot, because it does not
 *   stop the **default** bind.
 * - **A denied address cannot be listened on either.** Under the flag as shipped,
 *   `Deno.serve` binds its default address and nothing else: both
 *   `Deno.serve({ hostname: "127.0.0.1" })` and `Deno.serve({ hostname: "::" })`
 *   fail with `NotCapable`. An application that listens on loopback behind a proxy
 *   on the same host, or on `::` for dual stack, has to drop `127.0.0.0/8` or
 *   `[::]` from the list and gives up that much cover in exchange.
 * - **It is a second layer, not the first.** `validatePublicUrl` still has to run:
 *   the deny list says nothing about `javascript:` locations, credentials in a URL,
 *   or a name that resolves internally on the first lookup.
 *
 * The platform default follows redirects _inside_ `fetch`, where a guard cannot
 * see them: validating only the URL you pass in means a public host can bounce you
 * to `http://169.254.169.254/` and the runtime will happily fetch it.
 *
 * `safeFetch` therefore requests `redirect: "manual"` and re-validates every
 * `Location` through `validatePublicUrl` before issuing the next request. Relative
 * and protocol-relative locations are resolved against the current URL first, so a
 * `Location: /admin` cannot smuggle you elsewhere. One `AbortController` and one
 * timer cover the whole chain, the redirect count is capped
 * (`DEFAULT_MAX_REDIRECTS = 3` hops, i.e. **up to 4 requests** — the original plus
 * one per followed `Location`), each redirect body is cancelled before anything
 * that can throw, and a 301/302/303 downgrades a non-`GET`/`HEAD` request to `GET`
 * per RFC 9110.
 *
 * Taking redirects away from the platform `fetch` also takes away its header
 * rules, so they are applied here: `Authorization`, `Cookie` and
 * `Proxy-Authorization` (`CREDENTIAL_HEADERS`) are dropped as soon as a hop lands
 * on a different origin, and stay dropped for the rest of the chain — a bounce
 * back to the first site does not get them back, and neither does a further hop
 * inside the second one. Scheme, host and port all count as a change of origin. A
 * redirect refused by the policy, and a `Location` the URL parser cannot read,
 * both raise `UrlValidationError` with code `invalid_redirect` or `non_public_ip`
 * — never a bare `TypeError` — after the redirect body has been cancelled.
 *
 * A request body goes in `body`, in any shape the platform `fetch` takes, and is
 * refused with `GET` or `HEAD`. A redirect that turns the request into a `GET`
 * drops the body and its `Content-Type`, `Content-Encoding`, `Content-Language`
 * and `Content-Location` headers. A 307 or 308 sends the body again only to the
 * same origin, and only when it can be read twice: a string, `Blob`,
 * `ArrayBuffer`, typed array or `DataView`, `FormData` or `URLSearchParams`. A
 * 307 or 308 to another origin, or with any other body (a `ReadableStream`, an
 * async or sync iterable, which are read once), is refused with code
 * `invalid_redirect`. A custom `Fetcher` must forward `init.body`.
 *
 * ```ts
 * const { response } = await safeFetch("https://push.example.com/send", {
 *   method: SafeFetchMethod.Post,
 *   headers: { "content-type": "application/json" },
 *   body: JSON.stringify({ title: "Hello" }),
 * })
 * ```
 *
 * Two things about that rule are worth knowing before you rely on it:
 *
 * - **`headers` is parsed by the platform `Headers` before anything reads it**, so
 *   a `Headers`, an array of name/value pairs and a plain object all behave the
 *   same way. That is a security decision rather than a convenience: an array of
 *   pairs read as a plain record gives back the _indices_ as header names, so a
 *   credential crossed to the other origin under the name `0` with the secret
 *   still in the value, and a `Headers` object read the same way lost every header
 *   instead. Anything the platform refuses — a malformed pair, an invalid name, a
 *   value with a newline in it — is refused here as `UrlValidationError` with code
 *   `invalid_format`, before any request is made.
 * - **Only the three standard names are dropped**, exactly as the platform does
 *   it. A house header that carries a secret — `X-Api-Key`, `X-Auth-Token` — does
 *   follow a redirect to another origin. Add it to the request only where it is
 *   needed, or do not send it through `safeFetch`.
 *
 * `Fetcher` is the injection seam for the transport; `url` in the result is
 * always the canonical URL that actually answered.
 *
 * @module
 */

import {
  defaultResolver,
  type DnsResolver,
  UrlValidationError,
  validatePublicUrl,
} from "./url-policy.ts"

/** Redirects followed before the chain is refused. */
export const DEFAULT_MAX_REDIRECTS: number = 3

/** Total budget for the whole redirect chain. */
export const DEFAULT_TIMEOUT_MS: number = 10_000

/**
 * Request headers that must not follow a redirect to another origin.
 *
 * Lower-case, because a caller's header record is keyed however they spelled it
 * and HTTP field names are case-insensitive. The list is the one the platform
 * `fetch` strips on a cross-origin redirect: everything that authenticates the
 * caller to the origin it was addressed to and to nobody else.
 *
 * It is the standard names only, exactly like the platform. A house header that
 * carries a secret — `X-Api-Key`, `X-Auth-Token` — is not on it and does follow
 * a redirect to another origin. A caller who sends one either adds it to the
 * request only when it is needed, or does not use `safeFetch` for that request.
 */
export const CREDENTIAL_HEADERS: readonly string[] = [
  "authorization",
  "cookie",
  "proxy-authorization",
]

/**
 * Request headers that describe the body and go with it when a redirect turns
 * the request into a `GET`: the platform `fetch` drops the same four. Lower-case,
 * like `CREDENTIAL_HEADERS`.
 */
const REQUEST_BODY_HEADERS: readonly string[] = [
  "content-encoding",
  "content-language",
  "content-location",
  "content-type",
]

/** Request methods a redirect is allowed to carry unchanged. */
export enum SafeFetchMethod {
  Get = "GET",
  Head = "HEAD",
  Post = "POST",
  Put = "PUT",
}

/**
 * The seam that keeps this module off the network in tests.
 *
 * Mirrors the platform `fetch` signature for the two options `safeFetch` sets:
 * `redirect` is always `"manual"` — it is in the type so no implementation can
 * silently opt back into automatic redirects, which would bypass the
 * re-validation this module exists for.
 */
export interface Fetcher {
  /**
   * Issues one request. `init.redirect` is always `"manual"`. An implementation must forward
   * `init.body`: one written before `body` existed sends a `POST` without its body, silently.
   */
  fetch(
    input: string,
    init: {
      signal?: AbortSignal
      redirect: "manual"
      method?: string
      headers?: Record<string, string>
      /** The request body, when `safeFetch` was given one. */
      body?: BodyInit
    },
  ): Promise<Response>
}

/** {@link Fetcher} backed by the platform `fetch`. */
export const defaultFetcher: Fetcher = {
  fetch: (input, init) => {
    // A body that is read once (a stream, an async iterable) needs `duplex: "half"` under Node
    // and Bun; Deno ignores it. The platform
    // `RequestInit` type does not name it everywhere, hence the widened type.
    const request: RequestInit & { duplex?: "half" } = {
      redirect: init.redirect,
      signal: init.signal,
      method: init.method,
      headers: init.headers,
      body: init.body,
    }
    if (init.body !== undefined && !isReplayableBody(init.body)) request.duplex = "half"
    return fetch(input, request)
  },
}

/** Per-call overrides for {@link safeFetch}. */
export interface SafeFetchOptions {
  /** Resolver for DNS lookups; defaults to `defaultResolver`. */
  resolver?: DnsResolver
  /**
   * Maximum number of redirects to follow before the chain is refused.
   * Defaults to `DEFAULT_MAX_REDIRECTS` (3).
   *
   * Counts hops, not requests: `maxRedirects: 3` issues up to **4** requests —
   * the original plus one per followed `Location`.
   */
  maxRedirects?: number

  /**
   * Total timeout covering every DNS lookup and the in-flight fetcher, shared by every hop.
   * When it fires, `safeFetch` rejects with the abort reason of its signal (an `AbortError`
   * `DOMException` from the platform `fetch`).
   * Defaults to 10s. Must be a positive number of milliseconds.
   */
  timeoutMs?: number
  /** Fetcher implementation; defaults to the global `fetch`. */
  fetcher?: Fetcher
  /**
   * Request headers, in any shape the platform `fetch` accepts: a `Headers`, an
   * array of name/value pairs, or a plain object.
   *
   * Whatever arrives is normalised through the platform `Headers` before
   * anything in this module reads it, so the names compared against
   * `CREDENTIAL_HEADERS` are real header names rather than whatever keys the
   * value happened to have. Anything the platform refuses — a malformed pair, an
   * invalid name, a value with a newline in it — is refused here too, with
   * `UrlValidationError` and code `invalid_format`.
   */
  headers?: HeadersInit
  /** Request method. Defaults to `GET`. */
  method?: SafeFetchMethod | string
  /**
   * Request body, in any shape the platform `fetch` accepts. Not allowed with
   * `GET` or `HEAD`.
   *
   * A redirect that turns the request into a `GET` (a 303, or a 301 or 302 on
   * anything but `HEAD`) drops it, together with the headers that describe it:
   * `Content-Type`, `Content-Encoding`, `Content-Language` and
   * `Content-Location`. A 307 or 308 sends it again, but only to the same
   * origin and only when it can be read twice — a string, `Blob`, `ArrayBuffer`,
   * typed array or `DataView`, `FormData` or `URLSearchParams`. Any other body
   * (a `ReadableStream`, an async or sync iterable) is read once, so that
   * redirect is refused.
   */
  body?: BodyInit
}

/** Successful outcome of {@link safeFetch}. */
export interface SafeFetchResult {
  /** Final canonical URL after any redirects. */
  url: string
  /** The response whose `url` was `url` — never a redirect response. */
  response: Response
}

/**
 * Fetch a URL following redirects manually, validating each `Location` through
 * the public-URL policy.
 *
 * A redirect is consumed and its body cancelled before the next hop, so a
 * refused chain does not leak a socket or an unread stream.
 *
 * Method handling follows RFC 9110: a 301/302/303 downgrades any non-`GET`/`HEAD`
 * request to `GET`; a 307/308 preserves the method.
 *
 * `options.body` is sent with the first request. A redirect that rewrites the
 * method to `GET` drops it; a 307 or 308 resends it to the same origin only, and
 * only when it can be read twice (a string, `Blob`, `ArrayBuffer`, typed array or
 * `DataView`, `FormData` or `URLSearchParams`), and is refused otherwise.
 *
 * `options.headers` are normalised through the platform `Headers`, sent on the
 * first request and carried along the chain, except that the headers in
 * `CREDENTIAL_HEADERS` are dropped as soon as a hop lands on a different origin
 * — and stay dropped for the rest of the chain, so neither a bounce back to the
 * first origin nor a further hop inside the second one gets them back.
 *
 * @throws `UrlValidationError` when the initial URL or any redirect target
 * fails the policy, when a redirect carries no `Location`, when the chain
 * exceeds `maxRedirects`, when a 307 or 308 would resend `options.body` to
 * another origin or resend a body that is read once, or when an option — `timeoutMs`,
 * `maxRedirects`, `headers`, a `body` with `GET` or `HEAD` — is not something
 * this module can use.
 */
export async function safeFetch(
  startUrl: string,
  options: SafeFetchOptions = {},
): Promise<SafeFetchResult> {
  const fetcher = options.fetcher ?? defaultFetcher
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new UrlValidationError(
      "invalid_format",
      "timeoutMs must be a positive number of milliseconds",
    )
  }
  // `NaN` is what `Number(process.env.MAX_REDIRECTS)` gives for a typo, and it
  // compares false against everything: the loop would end on its first turn and
  // report "too many redirects" for a chain of none. `Infinity` would let the
  // chain run until the timeout instead of until the cap.
  if (!Number.isInteger(maxRedirects) || maxRedirects < 0) {
    throw new UrlValidationError(
      "invalid_format",
      "maxRedirects must be a non-negative whole number",
    )
  }
  const resolver = options.resolver ?? defaultResolver
  let method = options.method ?? SafeFetchMethod.Get
  let headers = normalizeHeaders(options.headers)
  // `null` is "no body", as it is to the platform `fetch`.
  let body = options.body ?? undefined
  if (body !== undefined && isBodyless(method)) {
    throw new UrlValidationError("invalid_format", "body is not allowed with GET or HEAD")
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  // A resolver that honours the signal frees its lookup at the deadline; `untilAborted` below
  // bounds the ones that ignore it.
  const lookups: DnsResolver = {
    resolve: (host) => resolver.resolve(host, { signal: controller.signal }),
  }

  try {
    let currentUrl = await untilAborted(
      validatePublicUrl(startUrl, { resolver: lookups }),
      controller.signal,
    )

    for (let hop = 0; hop <= maxRedirects; hop++) {
      const response = await fetcher.fetch(currentUrl, {
        signal: controller.signal,
        redirect: "manual",
        method,
        headers,
        body,
      })

      if (!isRedirectStatus(response.status)) {
        return { url: currentUrl, response }
      }

      if (hop === maxRedirects) {
        // Consume the redirect body so the socket can be reused, then throw.
        await tryCancelResponseBody(response)
        throw new UrlValidationError(
          "too_many_redirects",
          `Exceeded ${maxRedirects} redirects`,
        )
      }

      const location = response.headers.get("location")

      // Nothing below reads the redirect body, and everything below can throw.
      // Cancelling here — after reading `Location`, before validating the target —
      // is what makes "a refused chain does not leak a socket" true on every path
      // out of this loop, rather than on the two that were remembered.
      await tryCancelResponseBody(response)

      if (!location) {
        throw new UrlValidationError(
          "invalid_redirect",
          "Redirect response missing Location header",
        )
      }

      // Resolve relative Locations against the current URL, then validate the
      // result through the full public-URL policy (scheme, host, credentials,
      // IP family, DNS). This is the only place a redirect target is allowed to
      // become a request target.
      //
      // The `Location` is upstream's text, so a value the URL parser refuses is
      // a bad redirect, not a bug here: it leaves as this module's own error
      // with a code a caller can branch on, never as a raw `TypeError`. The
      // value itself is left out of the message — it is attacker-chosen text and
      // this message reaches logs.
      let next: URL
      try {
        next = new URL(location, currentUrl)
      } catch {
        throw new UrlValidationError(
          "invalid_redirect",
          "Redirect Location is not a valid URL",
        )
      }
      const target = await untilAborted(
        validatePublicUrl(next.href, { resolver: lookups }),
        controller.signal,
      )
      const nextMethod = methodAfterRedirect(response.status, method)
      if (body !== undefined) {
        if (isBodyless(nextMethod)) {
          body = undefined
          headers = withoutHeaders(headers, REQUEST_BODY_HEADERS)
        } else if (new URL(currentUrl).origin !== new URL(target).origin) {
          throw new UrlValidationError(
            "invalid_redirect",
            "Redirect would send the request body to another origin",
          )
        } else if (!isReplayableBody(body)) {
          throw new UrlValidationError(
            "invalid_redirect",
            "Redirect would send a body again that can be read only once",
          )
        }
      }
      headers = headersForHop(headers, currentUrl, target)
      currentUrl = target
      method = nextMethod
    }

    // Unreachable: the loop returns or throws.
    throw new UrlValidationError("too_many_redirects", "Exceeded redirect limit")
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Settles like `work`, or rejects with `signal.reason` once `signal` aborts first: the same
 * error the platform `fetch` rejects with on that signal, so a lookup still pending at the
 * deadline leaves exactly as a slow response does. `work` keeps running, and its late result or
 * rejection is consumed here, never reported as unhandled. The abort listener is removed as
 * soon as either side settles.
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

/**
 * The method the next hop is issued with, per RFC 9110 §15.4.
 *
 * A 303 rewrites everything to `GET`, a 301 or 302 rewrites everything that is
 * not already `GET`, and 307/308 exist precisely so nothing is rewritten.
 * `HEAD` is never rewritten by any of them: turning it into a `GET` downloads a
 * body the caller asked not to receive, which is the opposite of what a caller
 * who wrote `HEAD` wanted. The comparison is case-insensitive because `method`
 * is a free string as well as a `SafeFetchMethod`.
 */
function methodAfterRedirect(status: number, method: string): string {
  const upper = method.toUpperCase()
  if (upper === SafeFetchMethod.Head) return method
  if (status === 303) return SafeFetchMethod.Get
  if (status === 301 || status === 302) {
    return upper === SafeFetchMethod.Get ? method : SafeFetchMethod.Get
  }
  return method
}

/**
 * Turn whatever the caller passed into a record of real header names.
 *
 * The platform `Headers` is the parser for every shape `fetch` takes, so it is
 * the parser here: a `Headers`, an array of pairs and a plain object all come
 * out as lower-cased names with their values, and nothing else gets past.
 *
 * This is a security boundary, not a convenience. Reading an array of pairs
 * with `Object.entries` gives the *indices* as names — `0`, `1` — and the pair
 * as the value, so a credential crosses an origin under a name no list of
 * credential headers will ever match, with the secret still in the value. A
 * `Headers` object read the same way gives nothing at all, and the caller's
 * headers silently vanish. One parser removes both.
 *
 * @throws `UrlValidationError` with code `invalid_format` for anything the
 * platform refuses, which includes an invalid header name and a value carrying
 * a newline.
 */
function normalizeHeaders(init: HeadersInit | undefined): Record<string, string> | undefined {
  if (init === undefined) return undefined
  let parsed: Headers
  try {
    parsed = new Headers(init)
  } catch {
    throw new UrlValidationError(
      "invalid_format",
      "headers must be a Headers, an array of name/value pairs, or a plain object",
    )
  }
  return Object.fromEntries(parsed)
}

/**
 * The headers the next hop may carry.
 *
 * Same origin — same scheme, host and port — keeps the record untouched. Any
 * other target gets a copy without the `CREDENTIAL_HEADERS`, matched
 * case-insensitively because a caller's record is keyed however they spelled it.
 *
 * Origin, not registrable domain: `https://pay.example.com` and
 * `https://blog.example.com` are one site and two origins, and a guard whose
 * whole job is to distrust the destination has no reason to hand a token to the
 * second because the first asked it to.
 */
function headersForHop(
  headers: Record<string, string> | undefined,
  fromUrl: string,
  toUrl: string,
): Record<string, string> | undefined {
  if (new URL(fromUrl).origin === new URL(toUrl).origin) return headers
  return withoutHeaders(headers, CREDENTIAL_HEADERS)
}

/** A copy of `headers` without the `names` (lower-case), matched case-insensitively. */
function withoutHeaders(
  headers: Record<string, string> | undefined,
  names: readonly string[],
): Record<string, string> | undefined {
  if (!headers) return headers
  const kept: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (names.includes(name.toLowerCase())) continue
    kept[name] = value
  }
  return kept
}

/** `GET` and `HEAD` carry no body, whatever the letter case. */
function isBodyless(method: string): boolean {
  const upper = method.toUpperCase()
  return upper === SafeFetchMethod.Get || upper === SafeFetchMethod.Head
}

/** Await cancellation of a discarded response body, ignoring cancellation errors. */
export async function tryCancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // Body may already be consumed; ignore.
  }
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 ||
    status === 307 || status === 308
}

/**
 * Whether `body` can be sent a second time: the kinds the platform `fetch` re-reads from the
 * start on every request. Everything else — a `ReadableStream`, an async or sync iterable — is
 * consumed by the first request and would go out empty the second time.
 */
function isReplayableBody(body: BodyInit): boolean {
  return typeof body === "string" || body instanceof Blob || body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body) || body instanceof FormData || body instanceof URLSearchParams
}
