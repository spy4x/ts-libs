/**
 * Web Push sender: one push notification to every stored subscription of one user.
 *
 * The store is a two-method port ({@link PushSubscriptionStore}) and the subscription is
 * `platform/model`'s `PushSubscriptionJson`, not a second shape.
 *
 * Keys, encryption (RFC 8291) and VAPID signing come from `@negrel/webpush` and
 * `@negrel/http-ece` (see `push-crypto.ts`). The library's own `pushMessage` is not used: it
 * calls the global `fetch`, follows redirects and takes no signal. The request is sent here.
 *
 * Behaviour:
 *
 *  - {@link WebPushSender.sendTo} pushes to one given subscription through the same delivery
 *    path, never touches the store, and leaves deleting a `gone` subscription to the caller.
 *  - {@link WebPushSender.send} never throws. It returns one {@link PushDelivery} per
 *    subscription; one bad subscription does not stop the others.
 *  - A push service answering 404 or 410 says the subscription is gone: it is deleted from
 *    the store. Every other failure keeps it, because a 5xx or a timeout says nothing about
 *    the subscription. So does a subscription whose keys are malformed: that is reported.
 *  - The payload is checked against `pushNotificationMessageSchema` before anything is sent.
 *  - An endpoint must be a public HTTPS address, because the browser, not the app, chose it.
 *    The request goes through `@spy4x/net/safe-fetch` with no redirect allowed: a 3xx answer
 *    is a failure, so a push service cannot send the request to a private address.
 *  - One deadline covers the DNS check and the request, and it aborts the request. The
 *    caller's `signal` ({@link PushOptions}) ends it sooner, as "cancelled", not "timed out".
 *  - `error` and `output` never contain an endpoint (its path is a capability), a key, or
 *    a response body: statuses and error class names only.
 *
 * ```ts
 * declare const store: PushSubscriptionStore, user: { id: string }
 *
 * const { publicKey, keys } = await generateVapidKeyPair() // once; store `keys`, serve `publicKey`
 * const sender = await createWebPushSender({
 *   vapidKeys: keys,
 *   subject: "mailto:ops@example.com",
 *   store,
 * })
 * const result = await sender.send(user.id, { title: "Backup done", body: null, url: null })
 * ```
 *
 * `store` is the app's port: `listByUser(userId)` and `deleteByEndpoint(userId, endpoint)`, over
 * `platform/model`'s `PushSubscriptionJson`. `send` never throws and returns one delivery per
 * subscription. A 404 or 410 from the push service deletes that subscription; every other failure
 * keeps it, and so does a subscription with malformed keys, which is reported as such.
 *
 * `sendTo(subscription, message, options?)` pushes to one given subscription (a welcome push to the
 * device that just subscribed, a test push from a settings page) and returns the same result with one
 * delivery. It never reads or writes the store. A 404 or 410 gives status `gone` with
 * `deleted: false`: there is no user to delete it for, so the caller removes the subscription.
 *
 * Keys, encryption (RFC 8291) and VAPID signing come from `@negrel/webpush` and `@negrel/http-ece`;
 * the request is sent here, through `safeFetch` and the injectable `fetch` option, with
 * `redirect: "manual"` and one abort signal that also bounds the DNS check. The library's own
 * `pushMessage` is not used: it follows redirects and takes no signal. A 3xx answer is a failure
 * and is never followed, so a push service cannot send the payload to a private address. Endpoints
 * must be public HTTPS addresses; the DNS check and the connection resolve separately, so a
 * DNS-rebinding race remains.
 *
 * An app with no database keeps its subscriptions with `createFilePushSubscriptionStore({ fs, path })`
 * from `./push-file-store`: one JSON file, written atomically and readable by its owner only, at most
 * 20 subscriptions per user, and a corrupt file is reported, never replaced. Its `state(name)` keeps a
 * small named value in the same file, such as the state of `@spy4x/platform/server/reminder-runner`.
 * A message may carry a `tag`: a notification with the same tag replaces the one on screen.
 *
 * `./push-reminders` joins the sender to `@spy4x/platform/server/reminder-runner`:
 * `createReminderNotify({ sender, userId, url })` is the runner's `notify`. It cuts a long task title
 * to the 120 characters a message may have and tags the push with a hash of the reminder's key, so the
 * message is always one the sender accepts; a `url` too long to be pushed beside the longest title is
 * refused when the function is built. A reminder counts as delivered when at least one device got it,
 * when no device is subscribed, or when every device was gone and removed. It is tried again when no
 * device got it and a failure may pass (no answer, HTTP 408, 429 or 5xx, an unreadable store). When no
 * device got it and every push service refused for good (HTTP 400, 401, 403, 413, as after a change of
 * VAPID keys), the answer is `"drop"`: the runner reports the reminder once through its `onError` and
 * leaves it. `onDeviceFailure` is told how many devices of a reminder that is not tried again failed,
 * and with which HTTP status, never an endpoint or a push service's answer.
 *
 * @module
 */

import {
  ApplicationServer,
  exportApplicationServerKey,
  exportVapidKeys,
  generateVapidKeys,
  importVapidKeys,
} from "@negrel/webpush"
import { type } from "arktype"
import { pushNotificationMessageSchema } from "@spy4x/platform/model"
import type { PushNotificationMessage, PushSubscriptionJson } from "@spy4x/platform/model"
import { defaultResolver, type DnsResolver, UrlValidationError } from "@spy4x/net/url-policy"
import { safeFetch, SafeFetchMethod } from "@spy4x/net/safe-fetch"
import { DEFAULT_TTL_SECONDS, encryptPayload, vapidAuthorization } from "./push-crypto.ts"
import { DEFAULT_REQUEST_TIMEOUT_MS, describeTransportError, releaseResponseBody } from "./retry.ts"

/** How urgently the push service should deliver (RFC 8030). */
export type PushUrgency = "very-low" | "low" | "normal" | "high"

/** Delivery options of one send. */
export interface PushOptions {
  /** How soon the device should be woken for the message; `normal` by default. */
  urgency?: PushUrgency
  /** Seconds the push service keeps the message while the device is offline. */
  ttl?: number
  /** Replaces a pending message with the same topic. */
  topic?: string
  /**
   * Cancels the send, for a server shutting down: each delivery still pending ends at once as
   * `failed` with "request cancelled by the caller" and keeps its subscription. Already aborted,
   * nothing is sent. The per-subscription timeout still applies.
   */
  signal?: AbortSignal
}

/** What the app implements over its own database. */
export interface PushSubscriptionStore {
  /** Every subscription of `userId`, one per device. */
  listByUser(userId: string | number): Promise<readonly PushSubscriptionJson[]>
  /** Removes the subscription of `userId` with this endpoint. Called for a 404 or 410 only. */
  deleteByEndpoint(userId: string | number, endpoint: string): Promise<void>
}

/** A VAPID key pair as two JWKs (ECDSA P-256). The private half is a secret. */
export interface VapidKeys {
  /** The public half, which the page subscribes with. */
  publicKey: JsonWebKey
  /** The private half, which signs each send. A secret. */
  privateKey: JsonWebKey
}

/** Options for {@link createWebPushSender}. */
export interface WebPushSenderOptions {
  /** VAPID keys as produced by {@link generateVapidKeyPair}. */
  vapidKeys: VapidKeys
  /** Contact for the push service, a `mailto:` or `https:` URL (RFC 8292). */
  subject: string
  /** Where the subscriptions of each user are read and removed. */
  store: PushSubscriptionStore
  /** Defaults to `globalThis.fetch`. Called with `redirect: "manual"` and an abort signal. */
  fetch?: typeof fetch
  /** DNS resolver for the endpoint check. Defaults to the system resolver. */
  resolver?: DnsResolver
  /** Limit for DNS and request together, per subscription. 10 s by default. */
  requestTimeoutMs?: number
}

/** Outcome for one subscription. */
export interface PushDelivery {
  /** The subscription's push service URL. */
  endpoint: string
  /** `sent`; `gone` (404 or 410, deleted by `send`, left to the caller by `sendTo`); `failed`. */
  status: "sent" | "gone" | "failed"
  /** The push service's HTTP status, when it answered. */
  httpStatus?: number
  /** Why it failed, without secrets. Empty for `sent` and `gone`. */
  error: string
  /** True when the subscription was removed from the store; false for `sendTo`. */
  deleted: boolean
}

/** Outcome of {@link WebPushSender.send}; `success` is false when any delivery `failed`. */
export interface PushSendResult {
  /** False when any delivery `failed`. */
  success: boolean
  /** A count of the deliveries, such as `2 sent, 1 removed, 0 failed of 3`. */
  output: string
  /** Each distinct failure, joined with `; `, or empty when none failed. */
  error: string
  /** One outcome per subscription. */
  deliveries: readonly PushDelivery[]
}

/** A VAPID key pair ready to store and to hand to a browser. */
export interface VapidKeyPair {
  /** The `applicationServerKey` a browser passes to `pushManager.subscribe`, base64url. */
  publicKey: string
  /** Both halves as JWK; store this and pass it as `vapidKeys`. Contains the private key. */
  keys: VapidKeys
}

/** Generates a VAPID key pair with WebCrypto (ECDSA P-256). */
export const generateVapidKeyPair = async (): Promise<VapidKeyPair> => {
  const pair = await generateVapidKeys({ extractable: true })
  return { publicKey: await exportApplicationServerKey(pair), keys: await exportVapidKeys(pair) }
}

/** The public key of stored VAPID keys, base64url, for the endpoint that serves it to browsers. */
export const vapidPublicKey = async (keys: VapidKeys): Promise<string> =>
  exportApplicationServerKey(await importVapidKeys(keys))

const GONE_STATUSES = new Set([404, 410])
const MAX_PAYLOAD_ERROR_CHARS = 200
const CANCELLED = "request cancelled by the caller"
/**
 * The most bytes a message may take as JSON text in UTF-8; `send` refuses a longer one. It is the
 * 4096-byte push body minus the 86-byte header, 16-byte tag and 1-byte padding delimiter.
 */
export const MAX_PUSH_PAYLOAD_BYTES = 3993
const encoder = new TextEncoder()

/**
 * Sends to every stored subscription of a user, or to one given subscription. Build one with
 * {@link createWebPushSender}.
 */
export interface WebPushSender {
  /**
   * Pushes `message` to each subscription of `userId` and reports each outcome. Never throws.
   *
   * @example
   * ```ts
   * declare const sender: WebPushSender, user: { id: string }
   *
   * const result = await sender.send(user.id, { title: "Backup done", body: null, url: null })
   * if (!result.success) console.warn(result.error)
   * ```
   */
  send(
    userId: string | number,
    message: PushNotificationMessage,
    options?: PushOptions,
  ): Promise<PushSendResult>

  /**
   * Pushes `message` to this one subscription and reports the outcome in the same shape as
   * {@link WebPushSender.send}, with one delivery. Never throws and never touches the store.
   * A 404 or 410 gives status `gone` with `deleted: false`: the sender has no user to delete
   * it for, so the caller removes the subscription.
   *
   * @example
   * ```ts
   * import type { PushSubscriptionJson } from "@spy4x/platform/model"
   *
   * declare const sender: WebPushSender, subscription: PushSubscriptionJson
   * declare const myStore: { delete(endpoint: string): Promise<void> } // the app's own table
   *
   * const result = await sender.sendTo(subscription, { title: "Welcome", body: null, url: null })
   * if (result.deliveries[0]?.status === "gone") await myStore.delete(subscription.endpoint)
   * ```
   */
  sendTo(
    subscription: PushSubscriptionJson,
    message: PushNotificationMessage,
    options?: PushOptions,
  ): Promise<PushSendResult>
}

/**
 * Builds a sender. Throws on unusable VAPID keys or an empty subject: those are configuration
 * errors, found at start-up rather than at the first push.
 */
export const createWebPushSender = async (
  options: WebPushSenderOptions,
): Promise<WebPushSender> => {
  const { store, subject } = options
  const fetcher = options.fetch ?? globalThis.fetch
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  // Reported by each delivery rather than thrown, as before, so a sender built with it still runs.
  const badTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? ""
    : "requestTimeoutMs must be a positive number of milliseconds"
  if (typeof subject !== "string" || subject.trim() === "") {
    throw new Error("createWebPushSender: subject is required")
  }
  const server = await ApplicationServer.new({
    contactInformation: subject,
    vapidKeys: await importVapidKeys(options.vapidKeys),
  })

  const deliver = async (
    subscription: PushSubscriptionJson,
    message: Uint8Array,
    pushOptions: PushOptions,
    /** Removes a gone subscription; absent when the caller deletes it. */
    onGone?: () => Promise<void>,
  ): Promise<PushDelivery> => {
    const { endpoint } = subscription
    const fail = (error: string, httpStatus?: number): PushDelivery => ({
      endpoint,
      status: "failed",
      httpStatus,
      error,
      deleted: false,
    })

    let body: ArrayBuffer
    let authorization: string
    try {
      body = await encryptPayload(server, subscription.keys, message)
      authorization = await vapidAuthorization(server, endpoint)
    } catch {
      return fail("malformed subscription keys or endpoint")
    }

    // Checked here, with no await before the listener below: an abort that already happened
    // fires no event, so the deadline would never reject.
    const caller = pushOptions.signal
    if (caller?.aborted) return fail(CANCELLED)
    // Checked before the timer, which a negative or NaN delay would fire at once; and before
    // `safeFetch`, so the only option it can refuse below is the endpoint.
    if (badTimeout) return fail(badTimeout)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const signal = caller ? AbortSignal.any([controller.signal, caller]) : controller.signal
    // Rejects on the deadline or a cancel, so a DNS lookup that ignores them cannot outlast it.
    const deadline = new Promise<never>((_, reject) => {
      signal.addEventListener(
        "abort",
        () => reject(new DOMException("timed out", "TimeoutError")),
        { once: true },
      )
    })
    deadline.catch(() => undefined)
    const dns = options.resolver ?? defaultResolver
    const resolver: DnsResolver = { resolve: (host) => Promise.race([dns.resolve(host), deadline]) }
    try {
      const headers: Record<string, string> = {
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        "Urgency": pushOptions.urgency ?? "normal",
        "TTL": String(Math.max(0, Math.floor(pushOptions.ttl ?? DEFAULT_TTL_SECONDS))),
        "Authorization": authorization,
      }
      if (pushOptions.topic !== undefined) headers["Topic"] = pushOptions.topic
      try {
        new Headers(headers)
      } catch {
        return fail("urgency or topic is not a valid header value")
      }
      // `safeFetch` checks every other part of a public address; it allows `http:`.
      const notPublic = "endpoint is not a public HTTPS address"
      if (URL.parse(endpoint)?.protocol !== "https:") return fail(notPublic)
      // `safeFetch` refuses the 3xx itself and cancels its body; this keeps its status.
      let lastStatus = 0
      let response: Response
      try {
        ;({ response } = await safeFetch(endpoint, {
          method: SafeFetchMethod.Post,
          headers,
          body,
          maxRedirects: 0,
          timeoutMs,
          resolver,
          fetcher: {
            fetch: async (url, init) => {
              const answer = await fetcher(url, {
                ...init,
                // Push's own record: apps' test doubles read `headers.TTL` from it. `safeFetch`
                // gives the same names in lower case, and with no redirect strips none of them.
                headers,
                signal: init.signal ? AbortSignal.any([init.signal, signal]) : signal,
              })
              lastStatus = answer.status
              return answer
            },
          },
        }))
      } catch (cause) {
        if (signal.aborted || !(cause instanceof UrlValidationError)) throw cause
        if (cause.code !== "too_many_redirects") return fail(notPublic)
        return fail(`HTTP ${lastStatus} (redirect not followed)`, lastStatus)
      }
      await releaseResponseBody(response).catch(() => undefined)
      if (response.ok) return { endpoint, status: "sent", error: "", deleted: false }
      if (GONE_STATUSES.has(response.status)) {
        try {
          await onGone?.()
          return {
            endpoint,
            status: "gone",
            httpStatus: response.status,
            error: "",
            deleted: onGone !== undefined,
          }
        } catch (storeCause) {
          return fail(
            `HTTP ${response.status}, subscription not deleted: ${
              describeTransportError(storeCause)
            }`,
            response.status,
          )
        }
      }
      // A 300 or 304 is not a redirect to `safeFetch`, and it is not followed either.
      const redirected = response.status >= 300 && response.status < 400
      return fail(
        `HTTP ${response.status}${redirected ? " (redirect not followed)" : ""}`,
        response.status,
      )
    } catch (cause) {
      if (controller.signal.aborted) return fail(`request timed out after ${timeoutMs} ms`)
      return fail(signal.aborted ? CANCELLED : describeTransportError(cause))
    } finally {
      clearTimeout(timer)
    }
  }

  const failure = (error: string): PushSendResult => ({
    success: false,
    output: "",
    error,
    deliveries: [],
  })

  /** Validates and encodes the payload: the bytes to encrypt, or the failure to return. */
  const encode = (message: PushNotificationMessage): Uint8Array | PushSendResult => {
    const parsed = pushNotificationMessageSchema(message)
    if (parsed instanceof type.errors) {
      return failure(`invalid push payload: ${parsed.summary.slice(0, MAX_PAYLOAD_ERROR_CHARS)}`)
    }
    const bytes = encoder.encode(JSON.stringify(parsed))
    if (bytes.length > MAX_PUSH_PAYLOAD_BYTES) {
      return failure(
        `push payload is ${bytes.length} bytes; the limit is ${MAX_PUSH_PAYLOAD_BYTES}`,
      )
    }
    return bytes
  }

  const summarize = (deliveries: readonly PushDelivery[]): PushSendResult => {
    const count = (status: PushDelivery["status"]) =>
      deliveries.filter((delivery) => delivery.status === status).length
    const removed = deliveries.filter((delivery) => delivery.deleted).length
    const failed = deliveries.filter((delivery) => delivery.status === "failed")
    return {
      success: failed.length === 0,
      output: `${
        count("sent")
      } sent, ${removed} removed, ${failed.length} failed of ${deliveries.length}`,
      error: [...new Set(failed.map((delivery) => delivery.error))].join("; "),
      deliveries,
    }
  }

  return {
    async send(userId, message, pushOptions = {}) {
      try {
        const bytes = encode(message)
        if (!(bytes instanceof Uint8Array)) return bytes
        const subscriptions = await store.listByUser(userId)
        const deliveries = await Promise.all(
          subscriptions.map((subscription) =>
            deliver(
              subscription,
              bytes,
              pushOptions,
              () => store.deleteByEndpoint(userId, subscription.endpoint),
            )
          ),
        )
        return summarize(deliveries)
      } catch (cause) {
        return failure(describeTransportError(cause))
      }
    },
    async sendTo(subscription, message, pushOptions = {}) {
      try {
        const bytes = encode(message)
        if (!(bytes instanceof Uint8Array)) return bytes
        return summarize([await deliver(subscription, bytes, pushOptions)])
      } catch (cause) {
        return failure(describeTransportError(cause))
      }
    },
  }
}
