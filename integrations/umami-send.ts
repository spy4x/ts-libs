/**
 * Sending a custom event to Umami: {@link sendUmamiEvent}. Private to the package: import
 * `./umami.ts`, which re-exports all of it.
 * @module
 */

import { readRedirectFailure } from "./_redirect.ts"
import { releaseResponseBody } from "./retry.ts"
import {
  checkConnection,
  describeThrown,
  isName,
  readFailure,
  type UmamiConnection,
  type UmamiReadResult,
  UUID_PATTERN,
} from "./_umami-shared.ts"

/** The longest event name Umami stores: 50 characters. It cuts a longer one silently. */
export const UMAMI_EVENT_NAME_MAX = 50

/** Options for {@link sendUmamiEvent}. */
export interface UmamiEventOptions extends UmamiConnection {
  /** The website's id in Umami, a UUID. */
  websiteId: string
  /** The event's name, 1 to {@link UMAMI_EVENT_NAME_MAX} characters, such as `signed-up`. */
  name: string
  /** The event's properties, one flat level, such as `{ plan: "pro", seats: 3 }`. */
  data?: Record<string, string | number | boolean>
  /** The page the event happened on, as a path such as `/notes` or a full URL. */
  url: string
  /** The site's host name, such as `app.example.com`. */
  hostname: string
  /** The visitor's language, such as `en-US`. */
  language?: string
  /** The visitor's screen, such as `1920x1080`. */
  screen?: string
  /** The page's title. */
  title?: string
  /** The address the visitor came from. */
  referrer?: string
}

/**
 * Outcome of {@link sendUmamiEvent}: `output` is `null` either way; a failure carries the HTTP
 * `status` Umami answered, or `null` when it did not answer or the options were wrong.
 */
export type UmamiSendResult = UmamiReadResult<null>

/**
 * Sends one custom event to `POST <baseUrl>/api/send`, Umami's public collect endpoint, with no
 * token and `keepalive`, so the request survives the page closing. Uses web standards only, so it
 * runs in a browser. Never throws.
 *
 * The website id (a UUID), the base URL (`http`/`https`) and the name (1 to 50 characters) are
 * checked before any request. A 2xx answer is a success; Umami's body is not read. Redirects
 * (`3xx` and `opaqueredirect`) are not followed and fail closed without naming `Location`. Umami
 * also answers 200 to a request it takes for a bot and drops the event, and 400 to a payload its
 * schema refuses, such as a name starting with `=`, `+`, `-` or `@`, or a number in `data` of 1e15
 * or more.
 *
 * Shape checked against Umami's source, `src/app/api/send/route.ts` and `request-schema.ts`, and
 * the name limit against `FIELD_LENGTH.eventName` in `src/lib/constants.ts` (v3.5.1).
 */
export const sendUmamiEvent = async (options: UmamiEventOptions): Promise<UmamiSendResult> => {
  if (typeof options !== "object" || options === null) {
    return readFailure("invalid options: expected an options object")
  }
  const connection = checkConnection(options)
  if (typeof connection === "string") return readFailure(connection)
  const { base, doFetch, requestTimeoutMs } = connection
  const { websiteId, name, data, url, hostname, language, screen, title, referrer } = options
  if (typeof websiteId !== "string" || !UUID_PATTERN.test(websiteId)) {
    return readFailure("invalid options: websiteId must be a UUID")
  }
  if (!isName(name) || name.length > UMAMI_EVENT_NAME_MAX) {
    return readFailure(`invalid options: name must be 1 to ${UMAMI_EVENT_NAME_MAX} characters`)
  }
  const payload = {
    website: websiteId,
    name,
    data,
    url,
    hostname,
    language,
    screen,
    title,
    referrer,
  }
  try {
    const response = await doFetch(`${base}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "event", payload }),
      keepalive: true,
      // Like Umami's own tracker: a same-origin Umami must not receive the app's cookies.
      credentials: "omit",
      redirect: "manual",
      signal: AbortSignal.timeout(requestTimeoutMs),
    })
    const redirected = await readRedirectFailure(response)
    if (redirected !== undefined) return readFailure(`send failed (${redirected})`, response.status)
    await releaseResponseBody(response).catch(() => {})
    return response.ok
      ? { success: true, output: null, error: "" }
      : readFailure(`send failed (HTTP ${response.status})`, response.status)
  } catch (cause) {
    return readFailure(`request failed (${describeThrown(cause, requestTimeoutMs)})`)
  }
}
