/**
 * The message shape a transport sends, plus the pieces of rendering that are
 * library concerns rather than app concerns.
 *
 * What is **not** here is the point of the boundary: booking copy, confirmation
 * wording, guest/owner template pairs and any other domain text stay in the
 * application. A library that owns the transport also owns the timezone framing
 * and the ICS attachment plumbing, because those are the parts that go wrong in
 * every hand-rolled reimplementation — the templates built on top of them do not.
 *
 * ## Per-recipient timezone framing
 *
 * `frameWallClockLong(date, time, sourceTz, recipientTz?)` turns a wall clock
 * written in `sourceTz` into a line the recipient can read:
 * `"Friday, 28 August 2026 at 04:00 (America/New_York)"`. `frameInstantLong` does the
 * same for an absolute instant, and the `*Short` variants drop the zone name for a
 * subject line. An unknown recipient zone falls back to the source zone; an unknown
 * _source_ zone throws `RangeError` rather than reaching `Intl`.
 *
 * The zone math is `@spy4x/time/tz` — `zonedDateTime`, `formatInstantLong`,
 * `formatInstantShort`, `validTimeZoneOr`, `isValidTimeZone`. Nothing here
 * reimplements it, and nothing reads the host `TZ`, so the same input produces the
 * same output on every machine.
 *
 * ## ICS attachments
 *
 * `icalAttachment(event, { ics, filename? })` builds a `text/calendar` attachment
 * from `@spy4x/time/ics` (`generateIcs`) — there is no second ICS writer here. The
 * MIME type's `method` parameter is read back out of the generated document, so a
 * `Content-Type` announcing `REQUEST` for a body that says `CANCEL` is not
 * expressible. Non-ASCII filenames are emitted per RFC 2231 (`filename*0*=utf-8''…`)
 * by the transport.
 *
 * @module
 */

import {
  formatInstantLong,
  formatInstantShort,
  isValidTimeZone,
  validTimeZoneOr,
  zonedDateTime,
} from "@spy4x/time/tz"
import { generateIcs, type IcsEvent, type IcsOptions } from "@spy4x/time/ics"
import { parseIp } from "@spy4x/net/ip"
import { assertNoControlCharacters, isAddress } from "./address.ts"

/** The request ids Hono's `hono/request-id` middleware accepts; no space or line break. */
const REQUEST_ID = /^[\w=-]{1,255}$/

/** One attachment: text content plus the metadata the MIME part needs. */
export interface EmailAttachment {
  /** Filename as the recipient sees it. Non-ASCII is encoded per RFC 2231 by the transport. */
  filename: string
  /** Content as UTF-8 text. Binary attachments are out of scope — see `mod.ts`. */
  content: string
  /** MIME content type, e.g. `text/calendar; charset=utf-8; method=REQUEST`. */
  contentType: string
}

/** Everything one send needs. The port takes this and nothing else. */
export interface EmailMessage {
  /** One or more recipients; a string may carry a display name (`"Jane <jane@example.com>"`). */
  to: string | readonly string[]
  /**
   * Where replies should go, when that is not the `from` mailbox — a sending-only
   * `noreply@` address above all. Validated exactly like `to`: the same parser, so a
   * display name is accepted, a control character is refused, and one bad entry fails
   * the whole message, with an error that starts `replyTo:`. Omitted, the message
   * carries no `Reply-To` header.
   *
   * A value a visitor typed (a contact form's "your email") should be checked with
   * `parseAddress` first and left out when that throws: otherwise one bad entry costs
   * the whole mail, not just the reply route.
   */
  replyTo?: string | readonly string[]
  /** Subject line. A CR or LF here is rejected, not folded. */
  subject: string
  /**
   * Plain-text body. At least one of `text` and `html` is required, and an empty
   * or whitespace-only value counts as absent: a message with neither is a caller
   * bug, and an empty `text/plain` alternative beside a real HTML one is a
   * rendering bug for every text-only client.
   */
  text?: string
  /**
   * HTML body. **Must already be escaped** — build it with `escapeHtml` and
   * `htmlWrap` from `@spy4x/email/html`. It is never synthesised from `text`,
   * which would mail plain text as HTML.
   */
  html?: string
  /** Attachments, in the order they should appear. Omitted entirely when empty. */
  attachments?: readonly EmailAttachment[]
  /**
   * Mailing-list unsubscribe, so Gmail and Apple Mail show their own Unsubscribe
   * button. Produces `List-Unsubscribe: <url>` (plus `, <mailto:…>` when `mailto` is
   * given) and, with `oneClick: true`, `List-Unsubscribe-Post: List-Unsubscribe=One-Click`
   * (RFC 8058). `url` must be an absolute `https:` URL and `mailto` a bare address;
   * either holding a control character, `<` or `>` is refused with an error starting
   * `listUnsubscribe:`, as is `oneClick` without a `url`. Omitted, no such header is sent.
   * A typed field, not a header map: a free-form map is a header-injection surface.
   */
  listUnsubscribe?: ListUnsubscribe
  /**
   * Who caused this send, so one mail-server log entry leads to one request. See
   * {@link EmailTrace}. Omitted, the SMTP sender still generates a request id.
   */
  trace?: EmailTrace
}

/**
 * The request behind one send. The SMTP sender puts `requestId` into an `X-Request-Id`
 * header and logs one line per send with it, `ip` and the recipients. The shape is a
 * subset of `RequestInfo` from `@spy4x/platform/request-info`, so
 * `trace: requestInfoFromContext(c)` works as is.
 */
export interface EmailTrace {
  /**
   * The request's id: 1–255 letters, digits, `_`, `-` or `=`, the characters Hono's
   * `hono/request-id` middleware accepts, so a UUID passes and a line break cannot.
   * Anything else fails the message with an error starting `trace.requestId`. Omitted,
   * the SMTP sender generates a version 7 UUID.
   */
  requestId?: string
  /** The visitor's IP address, as `clientIp` resolves it. Anything else fails the message. */
  ip?: string
}

/** The `List-Unsubscribe` targets of one message. See {@link EmailMessage.listUnsubscribe}. */
export interface ListUnsubscribe {
  /** Absolute `https:` URL that unsubscribes the recipient. Required, also for `oneClick`. */
  url: string
  /** A bare address that unsubscribes by mail, e.g. `unsubscribe@example.com`. */
  mailto?: string
  /** Also send `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058). */
  oneClick?: boolean
}

/** The fields of an ICS attachment the caller must supply. */
export interface IcalAttachmentOptions {
  /** Calendar properties for `time/ics`: `prodid`, and a fixed `dtstamp` for reproducible output. */
  ics: IcsOptions
  /** Filename shown to the recipient. Defaults to `meeting.ics`. */
  filename?: string
}

/**
 * Validate a message before any transport sees it.
 *
 * The rejections are the ones that otherwise surface as a delivery surprise: a
 * header-injecting subject, a header-injecting attachment filename or content type,
 * an attachment with no MIME type, and a message with no body at all. `<` and `>` are allowed
 * in a subject — mail clients encode it, and rejecting them would reject ordinary
 * text like `Meeting <draft>`.
 *
 * Mailbox syntax — `to` and `replyTo` alike — is checked by the sender with
 * `parseAddresses`, not here.
 *
 * @throws {TypeError} on a control character in `subject`, a filename or a
 * content type, on no recipients, on an empty `replyTo` list, on no usable body,
 * on an attachment missing its type, or on a `trace` that {@link EmailTrace} refuses.
 */
export function assertSendableMessage(message: EmailMessage): void {
  const recipients = typeof message.to === "string" ? [message.to] : message.to
  if (recipients.length === 0 || recipients.every((value) => value.trim() === "")) {
    throw new TypeError("At least one recipient is required")
  }
  // An empty list is refused rather than read as "no Reply-To": omitting the field
  // says that, and an empty list is more often a lookup that found nothing.
  if (Array.isArray(message.replyTo) && message.replyTo.length === 0) {
    throw new TypeError("replyTo is an empty list; omit it instead")
  }

  if (message.listUnsubscribe !== undefined) assertListUnsubscribe(message.listUnsubscribe)
  const { requestId, ip } = message.trace ?? {}
  if (requestId !== undefined && !REQUEST_ID.test(requestId)) {
    throw new TypeError(`trace.requestId must be 1–255 letters, digits, "_", "-" or "="`)
  }
  if (ip !== undefined && parseIp(ip) === null) {
    throw new TypeError("trace.ip is not an IP address")
  }

  assertNoControlCharacters(message.subject, "Subject")
  if (!hasBody(message.text) && !hasBody(message.html)) {
    throw new TypeError("A message needs a text body, an html body, or both")
  }

  for (const attachment of message.attachments ?? []) {
    assertNoControlCharacters(attachment.filename, "Attachment filename")
    assertNoControlCharacters(attachment.contentType, "Attachment contentType")
    if (attachment.filename.trim() === "") {
      throw new TypeError("Attachment filename must not be empty")
    }
    if (attachment.contentType.trim() === "") {
      throw new TypeError(`Attachment ${attachment.filename} has no contentType`)
    }
  }
}

/**
 * The `List-Unsubscribe` and `List-Unsubscribe-Post` header values for a
 * {@link ListUnsubscribe}, ready for the transport's `headers` option.
 *
 * @throws {TypeError} on the values {@link assertSendableMessage} refuses for
 * `listUnsubscribe`: a missing or non-https `url`, or a `mailto` that is not a
 * bare address. Checked here too, so a caller building headers itself cannot put
 * a line break or a `<`/`>` into the header.
 */
export function listUnsubscribeHeaders(value: ListUnsubscribe): Record<string, string> {
  assertListUnsubscribe(value)
  // `href`, not the raw text, so a non-ASCII host or path goes out as plain ASCII.
  const targets = [`<${new URL(value.url).href}>`]
  if (value.mailto !== undefined) targets.push(`<mailto:${value.mailto}>`)
  const headers: Record<string, string> = { "List-Unsubscribe": targets.join(", ") }
  if (value.oneClick === true) headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click"
  return headers
}

/** Characters that end a `<…>` target early or inject a header. */
// deno-lint-ignore no-control-regex -- the point is to refuse C0/C1 control characters
const LIST_TARGET_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029<>\s]/

function assertListUnsubscribe(value: ListUnsubscribe): void {
  const fail = (reason: string): never => {
    throw new TypeError(`listUnsubscribe: ${reason}`)
  }
  if (typeof value.url !== "string" || value.url === "") {
    return fail(value.oneClick === true ? "oneClick needs a url" : "url is required")
  }
  if (LIST_TARGET_FORBIDDEN.test(value.url)) {
    fail("url must not hold a control character, whitespace, `<` or `>`")
  }
  let parsed: URL
  try {
    parsed = new URL(value.url)
  } catch {
    return fail(`url must be an absolute https: URL, got ${JSON.stringify(value.url)}`)
  }
  if (parsed.protocol !== "https:") {
    fail(`url must use https:, got ${JSON.stringify(parsed.protocol)}`)
  }
  if (value.mailto !== undefined) {
    // `?` and `%` would start a mailto header field or an escape; refused instead of encoded.
    if (
      /[?%]/.test(value.mailto) || LIST_TARGET_FORBIDDEN.test(value.mailto) ||
      !isAddress(value.mailto)
    ) {
      fail(
        "mailto must be a bare address without control characters, whitespace, `<`, `>`, `?` or `%`",
      )
    }
  }
}

/**
 * True when a body field carries something worth sending.
 *
 * A whitespace-only body is absent, so it never becomes an empty `text/plain`
 * part, which a text-only client shows as a blank mail.
 *
 * @deprecated An internal step of `assertSendableMessage` and the SMTP sender, exported by
 * mistake; it goes in 2.0. Check `value?.trim()` instead.
 */
export function hasBody(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== ""
}

/**
 * Render an instant as the recipient's own clock reads it, with the zone spelled
 * out: `"Friday, 28 August 2026 at 04:00 (America/New_York)"`.
 *
 * Per-recipient framing — the guest sees the booking in the
 * guest's zone, the host in the host's — with the zone name appended so a reader
 * comparing two mails can tell which clock each line means.
 *
 * @throws {RangeError} when `fallbackTz` is not an IANA zone, naming the
 * misconfiguration rather than letting a formatter throw a bare `RangeError`.
 */
export function frameInstantLong(
  instant: Date,
  recipientTz: string | undefined,
  fallbackTz: string,
): string {
  const zone = resolveZone(recipientTz, fallbackTz)
  return `${formatInstantLong(instant, zone)} (${zone})`
}

/** {@link frameInstantLong} without the zone name, for a subject line: `"Fri 28 Aug 04:00"`. */
export function frameInstantShort(
  instant: Date,
  recipientTz: string | undefined,
  fallbackTz: string,
): string {
  return formatInstantShort(instant, resolveZone(recipientTz, fallbackTz))
}

/**
 * Frame a `YYYY-MM-DD` + `HH:MM` wall clock written in `sourceTz` for a recipient
 * in `recipientTz`, falling back to the zone the wall clock was written in.
 *
 * The conversion from wall clock to instant is `time/tz`'s job and is consumed
 * here rather than reimplemented — a second `zonedDateTime` is exactly the
 * off-by-one-hour DST bug `time/tz` already documents and fixes.
 *
 * @throws {RangeError} when `sourceTz` is not an IANA zone.
 */
export function frameWallClockLong(
  date: string,
  time: string,
  sourceTz: string,
  recipientTz?: string,
): string {
  return frameInstantLong(instantAt(date, time, sourceTz), recipientTz, sourceTz)
}

/** {@link frameWallClockLong} without the zone name, for a subject line. */
export function frameWallClockShort(
  date: string,
  time: string,
  sourceTz: string,
  recipientTz?: string,
): string {
  return frameInstantShort(instantAt(date, time, sourceTz), recipientTz, sourceTz)
}

/**
 * Build the ICS attachment for an event.
 *
 * The calendar body comes from `@spy4x/time/ics` — a second ICS writer is
 * exactly the duplication this port exists to avoid — and the MIME type's
 * `method` parameter is read back out of the generated document instead of being
 * derived a second time from the event status. That makes it impossible for the
 * `Content-Type` to announce `REQUEST` for a body that says `CANCEL`.
 */
export function icalAttachment(event: IcsEvent, options: IcalAttachmentOptions): EmailAttachment {
  const content = generateIcs(event, options.ics)
  const method = /^METHOD:(.+)$/m.exec(content)?.[1].trim()

  return {
    filename: options.filename ?? "meeting.ics",
    content,
    contentType: method === undefined
      ? "text/calendar; charset=utf-8"
      : `text/calendar; charset=utf-8; method=${method}`,
  }
}

/** Validate `sourceTz`, then hand the conversion to `time/tz`. */
function instantAt(date: string, time: string, sourceTz: string): Date {
  if (!isValidTimeZone(sourceTz)) {
    throw new RangeError(`sourceTz is not an IANA zone: ${JSON.stringify(sourceTz)}`)
  }
  return zonedDateTime(date, time, sourceTz)
}

/**
 * The recipient's zone when it is usable, the fallback otherwise.
 *
 * Both halves are validated: an unknown `recipientTz` falls back to the zone the
 * message was authored in, while an unknown fallback is a caller error that must
 * not reach `Intl` as a `RangeError` from inside a formatter.
 */
function resolveZone(recipientTz: string | undefined, fallbackTz: string): string {
  if (!isValidTimeZone(fallbackTz)) {
    throw new RangeError(`Timezone is not an IANA zone: ${JSON.stringify(fallbackTz)}`)
  }
  return validTimeZoneOr(recipientTz, fallbackTz)
}
