/**
 * Request plumbing of the CalDAV client: settings, sending with redirects, deadlines, status
 * checks and argument checks.
 *
 * @module
 */

import {
  CALDAV_NS,
  DAV_NS,
  type DavResponse,
  DEFAULT_MAX_XML_BYTES,
  parseMultistatus,
  parseXml,
  propfindBody,
  textContent,
  type XmlElement,
  type XmlName,
} from "./xml.ts"
import { isSafeEntityId } from "./_entity-id.ts"
import { isSameOrigin, resolveHref, sameResource } from "./url.ts"
import {
  BodyReadTimeoutError,
  PayloadTooLargeError,
  readBoundedText,
} from "@spy4x/net/bounded-body"
import { encodeBase64 } from "@std/encoding"
import {
  type CalDavClientOptions,
  type CalDavError,
  CalDavErrorCode,
  type CalDavResult,
} from "./_client-types.ts"

export const DEFAULT_TIMEOUT_MS = 30_000
export const DEFAULT_MAX_REDIRECTS = 5
export const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
export const ICS_TYPE = "text/calendar; charset=utf-8"
export const XML_TYPE = "application/xml; charset=utf-8"

const HTML_CONTENT_TYPES = new Set(["text/html", "application/xhtml+xml"])
const HTML_BODY_START = /^<(?:!doctype\s+html\b|html(?:\s|>|\/|$))/i

function mediaType(headers: Headers): string {
  return headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase() ?? ""
}

function isHtmlContentType(headers: Headers): boolean {
  return HTML_CONTENT_TYPES.has(mediaType(headers))
}

function looksLikeHtmlBody(headers: Headers, text: string): boolean {
  const type = mediaType(headers)
  if (type !== "" && type !== "text/plain") return false
  return HTML_BODY_START.test(text.trimStart().slice(0, 64))
}

/** A failure raised inside a call and turned into its result at the call's edge. */
export class CallFailure extends Error {
  constructor(readonly error: CalDavError) {
    super(error.message)
  }
}

/** One entity tag, strong or weak, quoted as RFC 9110 §8.8.3 requires: never `*` or a list. */
export const ENTITY_TAG = /^(W\/)?"[^",]*"$/

/** The etag a server sent, when it is one valid entity tag; anything else reads as missing. */
export function entityTag(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed && ENTITY_TAG.test(trimmed) ? trimmed : null
}

/** True when a URL carries a username or password, which `fetch` would send as a second login. */
export function hasUserInfo(url: URL): boolean {
  return url.username !== "" || url.password !== ""
}

/** Throw a `TypeError` unless `value` is absent or a positive integer. */
export function requirePositiveInteger(value: number | undefined, name: string, allowZero = false) {
  if (value === undefined) return
  if (!Number.isInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new TypeError(`${name} must be ${allowZero ? "a non-negative" : "a positive"} integer`)
  }
}

export function fail(
  code: CalDavErrorCode,
  message: string,
  extra: Partial<CalDavError> = {},
): never {
  throw new CallFailure({ code, message, ...extra })
}

/** One request of a call. */
export interface Exchange {
  method: string
  url: URL
  headers?: Record<string, string>
  body?: string
}

/** A response with its body read and the URL it finally came from. */
export interface Reply {
  status: number
  url: URL
  headers: Headers
  text: string
}

/** What one call shares between its requests: the deadline and the caller's signal. */
export interface Call {
  /** Aborts at the deadline or when the caller's signal does, whichever comes first. */
  signal: AbortSignal
  /** The caller's own signal, when it gave one. */
  caller: AbortSignal | undefined
  deadline: number
}

/** Message of the `TypeError` thrown for an `http:` `serverUrl` without `allowHttp: true`. */
export const HTTP_REFUSED_MESSAGE =
  "serverUrl is an http: address, which would send the password unencrypted; " +
  "use https:, or set allowHttp: true to allow it"

/** A client's checked options, with the defaults filled in. */
export interface Settings {
  server: URL
  authorization: string
  fetch: NonNullable<CalDavClientOptions["fetch"]>
  maxBytes: number
  timeoutMs: number
  maxRedirects: number
}

/** Check a client's options before anything is sent; throws the `TypeError`s of the factory. */
export function settingsOf(options: CalDavClientOptions): Settings {
  let server: URL
  try {
    server = new URL(options.serverUrl)
  } catch {
    throw new TypeError("serverUrl is not a valid URL")
  }
  if (server.protocol !== "http:" && server.protocol !== "https:") {
    throw new TypeError("serverUrl must be an http: or https: URL")
  }
  if (server.protocol === "http:" && options.allowHttp !== true) {
    throw new TypeError(HTTP_REFUSED_MESSAGE)
  }
  if (hasUserInfo(server)) {
    throw new TypeError("serverUrl must not carry credentials; pass them as auth")
  }
  if (options.auth.username.includes(":")) {
    throw new TypeError("a Basic auth username cannot contain ':'")
  }
  requirePositiveInteger(options.maxResponseBytes, "maxResponseBytes")
  requirePositiveInteger(options.timeoutMs, "timeoutMs")
  requirePositiveInteger(options.maxRedirects, "maxRedirects", true)
  return {
    server,
    authorization: `Basic ${encodeBase64(`${options.auth.username}:${options.auth.password}`)}`,
    fetch: options.fetch ?? ((input, init) => fetch(input, init)),
    maxBytes: options.maxResponseBytes ?? DEFAULT_MAX_XML_BYTES,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxRedirects: options.maxRedirects ?? DEFAULT_MAX_REDIRECTS,
  }
}

/** Resolve a caller's URL argument; refuse one that is invalid or on another origin. */
export function own(server: URL, value: string | URL, what: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    fail(CalDavErrorCode.InvalidArgument, `${what} is not a valid URL`)
  }
  if (hasUserInfo(url)) {
    fail(CalDavErrorCode.InvalidArgument, `${what} must not carry credentials`)
  }
  if (!isSameOrigin(url, server)) {
    fail(CalDavErrorCode.OutsideServer, `${what} is not on the server's origin`)
  }
  return url
}

/** Resolve an href the server sent; refuse one that leaves the server's origin. */
export function ownHref(server: URL, href: string, base: URL): URL {
  const url = resolveHref(href, base)
  if (url === null) fail(CalDavErrorCode.Malformed, "the server sent an invalid href")
  if (hasUserInfo(url)) {
    fail(CalDavErrorCode.Malformed, "the server sent an href with credentials")
  }
  if (!isSameOrigin(url, server)) {
    fail(CalDavErrorCode.OutsideServer, "the server sent an href on another origin")
  }
  return url
}

/**
 * Settle with `work`, or reject with the signal's reason as soon as it aborts. Work that ignores
 * the signal is left behind, so only race work that ends by itself, or that nothing can end.
 */
export function untilAborted<T>(signal: AbortSignal | undefined, work: Promise<T>): Promise<T> {
  if (signal === undefined) return work
  if (signal.aborted) return Promise.reject(signal.reason)
  let onAbort: () => void = () => {}
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener("abort", onAbort, { once: true })
  })
  return Promise.race([work, aborted]).finally(() => signal.removeEventListener("abort", onAbort))
}

/** Send one request, following same-origin redirects by hand, and read the body bounded. */
export async function send(settings: Settings, call: Call, exchange: Exchange): Promise<Reply> {
  // Called without a receiver: the browser's own `fetch` throws "Illegal invocation" otherwise.
  const { server, maxBytes, timeoutMs, maxRedirects, fetch: doFetch } = settings
  let { method, url, body } = exchange
  for (let hop = 0;; hop++) {
    if (!isSameOrigin(url, server)) {
      fail(CalDavErrorCode.OutsideServer, "refusing a request outside the server's origin")
    }
    if (hasUserInfo(url)) fail(CalDavErrorCode.InvalidArgument, "refusing a URL with credentials")
    let headers: Headers
    try {
      headers = new Headers(exchange.headers)
    } catch {
      fail(CalDavErrorCode.InvalidArgument, "a header value is not valid")
    }
    // Checked again per hop: a redirect may only ever lead back to this same origin.
    if (isSameOrigin(url, server)) headers.set("Authorization", settings.authorization)
    let response: Response
    try {
      // Raced against the call's signal because an injected `fetch` may ignore its signal, and then
      // nothing else ends the call at its deadline or at the caller's abort.
      response = await untilAborted(
        call.signal,
        doFetch(url.href, {
          method,
          headers,
          body,
          redirect: "manual",
          credentials: "omit",
          signal: call.signal,
        }),
      )
    } catch (cause) {
      if (cause instanceof CallFailure) throw cause
      if (call.signal.aborted) fail(CalDavErrorCode.Timeout, `no answer within ${timeoutMs} ms`)
      fail(CalDavErrorCode.Network, `the request failed: ${messageOf(cause)}`)
    }
    if (response.type === "opaqueredirect") {
      fail(CalDavErrorCode.Server, "the server redirected and the runtime hid the target")
    }
    if (REDIRECT_STATUSES.has(response.status)) {
      await discard(response)
      const location = response.headers.get("Location")
      const target = location === null ? null : resolveHref(location, url)
      if (target === null) {
        fail(CalDavErrorCode.Server, "a redirect without a valid Location", {
          status: response.status,
        })
      }
      if (hasUserInfo(target)) {
        fail(CalDavErrorCode.Server, "the server redirected to a URL with credentials", {
          status: response.status,
        })
      }
      if (!isSameOrigin(target, server)) {
        fail(CalDavErrorCode.CrossOriginRedirect, "the server redirected to another origin", {
          status: response.status,
          target: target.href,
        })
      }
      // A sign-in proxy can answer a write with 303 to its HTML login page; following it as GET
      // would turn a 200 login page into a "saved" write.
      if (response.status === 303 && method !== "GET") {
        fail(CalDavErrorCode.Server, "the server answered a non-GET request with 303", {
          status: response.status,
        })
      }
      if (hop >= maxRedirects) {
        fail(CalDavErrorCode.TooManyRedirects, `more than ${maxRedirects} redirects`)
      }
      if (response.status === 303) {
        method = "GET"
        body = undefined
      }
      url = target
      continue
    }
    // A sign-in proxy can answer a redirected request with a 200 HTML login page; reject it before
    // reading the body so it is never taken for a saved write or returned as iCalendar data.
    // Limited to 200: servers such as Nextcloud answer a confirmed 201 create with `text/html`.
    if (hop > 0 && response.status === 200 && isHtmlContentType(response.headers)) {
      await discard(response)
      fail(CalDavErrorCode.Server, "the server redirected to an HTML page", {
        status: response.status,
      })
    }
    let text: string
    try {
      // The reader's own deadline ends the read, and cancels the body, when the call's time is up.
      // The stall budget is off: the deadline is the only time bound this client promises. The race
      // is for the caller's abort alone, so a body that ignores the fetch's signal still lets the
      // call reject at once; the reader left behind is cancelled at the deadline.
      text = await untilAborted(
        call.caller,
        readBoundedText(response, {
          maxBytes,
          timeoutMs: 0,
          deadlineMs: Math.max(1, call.deadline - Date.now()),
        }),
      )
    } catch (cause) {
      if (cause instanceof PayloadTooLargeError) {
        fail(CalDavErrorCode.TooLarge, `the response is over ${maxBytes} bytes`)
      }
      if (cause instanceof BodyReadTimeoutError || call.signal.aborted) {
        fail(CalDavErrorCode.Timeout, `no complete answer within ${timeoutMs} ms`)
      }
      fail(CalDavErrorCode.Network, `reading the response failed: ${messageOf(cause)}`)
    }
    if (hop > 0 && response.status === 200 && looksLikeHtmlBody(response.headers, text)) {
      fail(CalDavErrorCode.Server, "the server redirected to an HTML page", {
        status: response.status,
      })
    }
    return { status: response.status, url, headers: response.headers, text }
  }
}

/**
 * Run one public call: one deadline for all its requests, failures turned into results. When the
 * caller's `signal` aborts, before or during the call, the call rejects with its reason instead,
 * unless the call had already timed out: then it returns `Timeout`.
 */
export async function run<T>(
  timeoutMs: number,
  work: (call: Call) => Promise<T>,
  signal?: AbortSignal,
): Promise<CalDavResult<T>> {
  signal?.throwIfAborted()
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new DOMException("timed out", "TimeoutError")),
    timeoutMs,
  )
  const joined = signal === undefined
    ? controller.signal
    : AbortSignal.any([controller.signal, signal])
  const deadline = Date.now() + timeoutMs
  try {
    const output = await work({ signal: joined, caller: signal, deadline })
    return { success: true, output, error: null }
  } catch (cause) {
    // The call's own timeout wins over a caller abort that lands a moment after it: the timer or
    // the body reader's deadline ended the call first.
    const timedOut = cause instanceof CallFailure && cause.error.code === CalDavErrorCode.Timeout &&
      (controller.signal.aborted || Date.now() >= deadline)
    if (timedOut) return { success: false, output: null, error: cause.error }
    signal?.throwIfAborted()
    if (cause instanceof CallFailure) return { success: false, output: null, error: cause.error }
    throw cause
  } finally {
    clearTimeout(timer)
    // The body reader's own deadline can end the call a moment before the timer above fires, so
    // abort here too: no fetch outlives its call, and a fetch already read to the end ignores it.
    controller.abort(new DOMException("the call ended", "AbortError"))
  }
}

/** Send a PROPFIND and read its multistatus answer. */
export async function propfind(
  settings: Settings,
  call: Call,
  url: URL,
  depth: "0" | "1",
  props: XmlName[],
) {
  const reply = await send(settings, call, {
    method: "PROPFIND",
    url,
    headers: { Depth: depth, "Content-Type": XML_TYPE },
    body: propfindBody(props),
  })
  return { reply, responses: multistatus(expectStatus(reply, [207]), settings.maxBytes) }
}

/** Send a REPORT of depth 1 and read its multistatus answer. */
export async function report(settings: Settings, call: Call, url: URL, body: string) {
  const reply = await send(settings, call, {
    method: "REPORT",
    url,
    headers: { Depth: "1", "Content-Type": XML_TYPE },
    body,
  })
  return { reply, responses: multistatus(expectStatus(reply, [207]), settings.maxBytes) }
}

/**
 * Validate an etag before it is sent as `If-Match`: present, one quoted entity tag, and sendable as
 * a header. Returns it with a leading `W/` dropped.
 */
export function requireEtag(etag: unknown): string {
  if (typeof etag !== "string" || etag.trim() === "") {
    fail(CalDavErrorCode.InvalidArgument, "an etag is required; read the object first")
  }
  // One quoted entity tag, as read: `*` would match any version and a list any of several, so
  // either would turn a guarded write into a blind one.
  if (!ENTITY_TAG.test(etag)) {
    fail(CalDavErrorCode.InvalidArgument, "the etag must be one quoted entity tag, as read")
  }
  try {
    new Headers({ "If-Match": etag })
  } catch {
    fail(CalDavErrorCode.InvalidArgument, "the etag cannot be sent as a header")
  }
  // A compressing proxy weakens the server's etag, and `If-Match` compares strongly (RFC 9110
  // §13.1.1): with its `W/` it never matches, so every update and delete would answer 412.
  return etag.startsWith("W/") ? etag.slice(2) : etag
}

export function requireIcs(ics: unknown): string {
  if (typeof ics !== "string" || ics.trim() === "") {
    fail(CalDavErrorCode.InvalidArgument, "the iCalendar text is empty")
  }
  return ics
}

/** Refuse a `createObject` name that is not a plain file name. */
export function requireName(name: string): string {
  if (isSafeEntityId(name)) return name
  if (name === "." || name === "..") {
    fail(CalDavErrorCode.InvalidArgument, "name cannot be . or ..")
  }
  fail(CalDavErrorCode.InvalidArgument, "name must be letters, digits, . _ ~ and -")
}

/** Build a request body from a caller's arguments; a refused argument is `InvalidArgument`. */
export function bodyFrom(build: () => string): string {
  try {
    return build()
  } catch (cause) {
    fail(CalDavErrorCode.InvalidArgument, messageOf(cause))
  }
}

export function textOf(element: XmlElement): string {
  return textContent(element).trim()
}

export function lastSegment(url: URL): string {
  const segments = url.pathname.split("/").filter((segment) => segment !== "")
  const last = segments.at(-1) ?? ""
  try {
    return decodeURIComponent(last)
  } catch {
    return last
  }
}

export function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

export function multistatus(reply: Reply, maxBytes: number): DavResponse[] {
  const parsed = parseMultistatus(reply.text, { maxBytes })
  if (!parsed.success) {
    fail(
      CalDavErrorCode.Malformed,
      `the server sent an unreadable multistatus: ${parsed.error.message}`,
    )
  }
  return parsed.output
}

/**
 * Return the reply when its status is expected; otherwise fail with the code its status and any
 * `DAV:error` body mean. `on412` is the code of a failed `If-Match` or `If-None-Match` precondition;
 * a 412 that names `no-uid-conflict` is a {@link CalDavErrorCode.UidConflict} instead, because
 * Stalwart answers a UID clash with the same status as a stale etag.
 */
export function expectStatus(reply: Reply, expected: number[], on412?: CalDavErrorCode): Reply {
  if (expected.includes(reply.status)) return reply
  const status = reply.status
  const condition = davCondition(reply.text)
  const extra: Partial<CalDavError> = condition === undefined
    ? { status }
    : { status, condition: condition.name }
  if (condition?.namespace === CALDAV_NS && condition.name === "no-uid-conflict") {
    fail(CalDavErrorCode.UidConflict, "another object has this UID, or the UID changed", extra)
  }
  if (status === 412 && on412 === CalDavErrorCode.Conflict) {
    fail(on412, "the object changed since it was read", extra)
  }
  if (status === 412 && on412 === CalDavErrorCode.AlreadyExists) {
    fail(on412, "an object already has this address", extra)
  }
  failForStatus(status, `unexpected status ${status}`, extra)
}

/** The first condition element of a `DAV:error` body (RFC 4918 §16), if the body is one. */
export function davCondition(text: string): XmlName | undefined {
  if (!text.trimStart().startsWith("<")) return undefined
  const parsed = parseXml(text)
  if (!parsed.success) return undefined
  const root = parsed.output
  if (root.namespace !== DAV_NS || root.name !== "error") return undefined
  const first = root.children.find((child): child is XmlElement => typeof child !== "string")
  return first === undefined ? undefined : { namespace: first.namespace, name: first.name }
}

/**
 * Fail when a multistatus reports an error for the collection that was asked about: a server may
 * answer 207 with only that entry at 404, which must not read as an empty collection.
 */
export function failIfSelfFailed(response: DavResponse): void {
  if (response.status !== undefined && response.status >= 400) {
    failForStatus(response.status, "the collection itself answered with an error")
  }
}

/** Whether `url` is the resource asked for or the one a redirect led to. */
export function isEither(url: URL, asked: URL, answered: URL): boolean {
  return sameResource(url, asked) || sameResource(url, answered)
}

export function isGone(status: number): boolean {
  return status === 404 || status === 410
}

export function failForStatus(
  status: number,
  message: string,
  extra: Partial<CalDavError> = {},
): never {
  const details = { status, ...extra }
  switch (status) {
    case 401:
      fail(CalDavErrorCode.Unauthorized, "the server refused the credentials", details)
      break
    case 403:
      fail(CalDavErrorCode.Forbidden, "the server forbids this", details)
      break
    case 404:
    case 410:
      fail(CalDavErrorCode.NotFound, "nothing at this address", details)
      break
    case 413:
      fail(CalDavErrorCode.TooLarge, "the server refused the request as too large", details)
  }
  fail(CalDavErrorCode.Server, message, details)
}

export async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // Best effort: the body of a redirect is never read.
  }
}
