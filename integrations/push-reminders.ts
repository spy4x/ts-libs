/**
 * The glue between a reminder runner and a Web Push sender: the message a due reminder becomes,
 * and what counts as delivered.
 *
 * {@link createReminderNotify} is the `notify` of `createReminderRunner` in
 * `@spy4x/platform/server/reminder-runner`. For one reminder it answers:
 *
 *  - `"delivered"` when at least one device got the push, when the user has no device
 *    subscribed, or when every device was gone and has been removed.
 *  - `"drop"` when no device got it and every device that failed was refused by its push service
 *    for good (HTTP 400, 401, 403, 413 and the like), as happens to every device after the VAPID
 *    keys change. Trying again would change nothing, so the runner reports the reminder once
 *    through its `onError` and leaves it.
 *  - a rejection, which the runner reads as "try again on the next tick", when no device got it
 *    and at least one failed for a reason that may pass: no answer from the push service (a
 *    timeout, a network error, and also a subscription the sender could not use), HTTP 408, 429
 *    or 5xx, or a store that could not be read. The error carries the sender's text, which holds
 *    no endpoint and no key.
 *
 * A device that fails while another one gets the push does not hold the reminder back, and that
 * device is not tried again. `onDeviceFailure` is told about it, and about the devices behind a
 * `"drop"`: how many, and with which HTTP status.
 *
 * The message is always one the sender accepts: {@link reminderPushMessage} cuts a long title and
 * derives a tag of fixed length, and a URL that cannot be sent beside the longest title is
 * refused when the notify function is built, not an hour of failed ticks later. A URL built per
 * reminder is checked as each message is built: one that cannot be sent drops only that reminder.
 *
 * Web standards only: nothing here touches `Deno.*`.
 *
 * @example
 * ```ts
 * import { createReminderRunner } from "@spy4x/platform/server/reminder-runner"
 * import type { DueReminder } from "@spy4x/time/ical-tasks-reminders"
 * import type { WebPushSender } from "@spy4x/integrations/push"
 * import type { FilePushSubscriptionStore } from "@spy4x/integrations/push-file-store"
 *
 * declare const sender: WebPushSender, store: FilePushSubscriptionStore
 * declare function listTasks(signal: AbortSignal): Promise<string[]> // iCalendar texts
 *
 * const runner = createReminderRunner({
 *   listTasks,
 *   notify: createReminderNotify({
 *     sender,
 *     userId: "owner",
 *     // Or a fixed `url: "/"` for every reminder.
 *     url: (reminder: DueReminder) => `/tasks/${encodeURIComponent(reminder.uid)}`,
 *   }),
 *   state: store.state("reminders"),
 *   zone: "Europe/Berlin",
 *   onError: (error, step) => console.error(`reminders: ${step} failed`, error),
 * })
 * ```
 * @module
 */
import { type } from "arktype"
import { type PushNotificationMessage, pushNotificationMessageSchema } from "@spy4x/platform/model"
import { sha256Hex } from "@spy4x/platform/tokens"
import {
  MAX_PUSH_PAYLOAD_BYTES,
  type PushDelivery,
  type PushOptions,
  type PushSendResult,
  type WebPushSender,
} from "./push.ts"

/** The longest title `pushNotificationMessageSchema` takes, in UTF-16 code units. */
const MAX_TITLE_CHARS = 120
const ELLIPSIS = "…"
/** The length of a tag: a SHA-256 in hex. */
const TAG_CHARS = 64
/**
 * A title that takes the most bytes a title can: JSON writes a control character as six bytes
 * (`\u0000`), and no code unit takes more. A URL that fits beside it fits beside any title.
 */
const LONGEST_TITLE = "\u0000".repeat(MAX_TITLE_CHARS)

/** The parts of a `DueReminder` (`@spy4x/time/ical-tasks-reminders`) a push message is made of. */
export interface ReminderForPush {
  /** The task's title; may be empty. */
  summary: string
  /** What identifies this reminder: the same key always gives the same tag. */
  key: string
}

/** Options of {@link reminderPushMessage}. */
export interface ReminderPushMessageOptions {
  /** Where a click on the notification leads; `null` (the default) leaves it to the worker. */
  url?: string | null
  /** The title of a reminder whose task has none. Default `Reminder`. */
  untitled?: string
}

/** `text` cut to `max` UTF-16 code units, ending in an ellipsis, never inside a character. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text
  let kept = ""
  for (
    const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)
  ) {
    if (kept.length + segment.length > max - ELLIPSIS.length) break
    kept += segment
  }
  return kept.trimEnd() + ELLIPSIS
}

function titleOf(summary: string, options: ReminderPushMessageOptions): string {
  return cut(summary.trim() || (options.untitled ?? "Reminder"), MAX_TITLE_CHARS)
}

/** The message without its tag, checked: the part that depends on the caller's options. */
function checked(
  message: { title: string; url: string | null; tag?: string },
): PushNotificationMessage {
  const parsed = pushNotificationMessageSchema(message)
  if (parsed instanceof type.errors) {
    throw new RangeError("the url or the untitled text cannot be part of a push message")
  }
  return parsed
}

/** Throws unless a message with this URL fits in one push beside any title. */
function checkSize(url: string | null): void {
  const longest = checked({ title: LONGEST_TITLE, url, tag: "0".repeat(TAG_CHARS) })
  // Counted as the sender counts: the JSON text of the checked message, in UTF-8.
  if (new TextEncoder().encode(JSON.stringify(longest)).length > MAX_PUSH_PAYLOAD_BYTES) {
    throw new RangeError("the url takes too many bytes for a push message")
  }
}

/**
 * The push message of one reminder. The title is the task's summary, cut to the 120 characters a
 * message may have, on a character boundary. The tag is the SHA-256 of the reminder's key in hex:
 * 64 characters whatever the task's UID, and the same for the same reminder, so a reminder pushed
 * twice replaces itself on screen.
 *
 * @throws {RangeError} when `options.url` or `options.untitled` cannot be part of a message.
 */
export async function reminderPushMessage(
  reminder: ReminderForPush,
  options: ReminderPushMessageOptions = {},
): Promise<PushNotificationMessage> {
  const tag = await sha256Hex(reminder.key)
  return checked({ title: titleOf(reminder.summary, options), url: options.url ?? null, tag })
}

/**
 * What a sender's result means for a reminder runner: `"delivered"` when a device got the push,
 * when there was no device, or when every device was gone and removed; `"retry"` when no device
 * got it and a failure may pass later; `"drop"` when no device got it and every failure is for
 * good. See the module documentation.
 */
export function reminderDeliveryOutcome(
  result: Pick<PushSendResult, "success" | "deliveries">,
): "delivered" | "retry" | "drop" {
  const { deliveries } = result
  // No delivery and no success: the store could not be read, which may pass. The sender never
  // refuses a message that `createReminderNotify` builds.
  if (deliveries.length === 0) return result.success ? "delivered" : "retry"
  if (deliveries.some((delivery) => delivery.status === "sent")) return "delivered"
  const mayPass = deliveries.some((delivery) =>
    delivery.status === "failed" &&
    (delivery.httpStatus === undefined || delivery.httpStatus === 408 ||
      delivery.httpStatus === 429 || delivery.httpStatus >= 500)
  )
  if (mayPass) return "retry"
  // What is left failed for good, or was gone and removed, which leaves nobody to push to.
  return deliveries.some((delivery) => delivery.status === "failed") ? "drop" : "delivered"
}

/** `1 of 2 devices did not get a reminder: HTTP 403 (1)`; nothing when no delivery failed. */
function failedDevices(deliveries: readonly PushDelivery[]): string | undefined {
  // Only a status and a count: an endpoint or the sender's error text never gets in here.
  const counts = new Map<string, number>()
  for (const { status, httpStatus } of deliveries) {
    if (status !== "failed") continue
    const label = httpStatus === undefined ? "no HTTP status" : `HTTP ${httpStatus}`
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  if (counts.size === 0) return undefined
  const failed = [...counts.values()].reduce((sum, count) => sum + count, 0)
  const statuses = [...counts].map(([label, count]) => `${label} (${count})`).join(", ")
  return `${failed} of ${deliveries.length} devices did not get a reminder: ${statuses}`
}

/** A stand-in origin: a URL that keeps it after resolving against it is a path on any origin. */
const OWN_ORIGIN = "https://origin.invalid"

/**
 * Throws unless `url` is null or a path on the app's own origin. `//host`, `/\host`, a scheme or a
 * relative path would let a reminder's data lead a click to another site.
 */
function checkPath(url: string | null): void {
  if (url === null) return
  if (!url.startsWith("/") || new URL(url, OWN_ORIGIN).origin !== OWN_ORIGIN) {
    throw new RangeError("the url must be a path on the app's own origin")
  }
}

/** Options of {@link createReminderNotify}. */
export interface ReminderNotifyOptions<R extends ReminderForPush = ReminderForPush>
  extends Omit<ReminderPushMessageOptions, "url"> {
  /**
   * Where a click on the notification leads; `null` (the default) leaves it to the worker. A
   * string is the same for every reminder and is checked once, when the notify function is built.
   * A function builds it per reminder, such as `/tasks/<uid>`; what it returns must be a path on
   * the app's own origin (`/…`, not `//host`) or `null`, and is checked for each message. A
   * reminder whose URL fails that check, takes too many bytes, or whose function throws, is
   * dropped and told to `onDeviceFailure`; the other reminders are still sent.
   */
  url?: string | null | ((reminder: R) => string | null)
  /** The sender, from `createWebPushSender`. */
  sender: Pick<WebPushSender, "send">
  /** Whose devices get the reminders. */
  userId: string | number
  /** Delivery options. Either this signal or the runner's tick signal cancels the push. */
  push?: PushOptions
  /**
   * Told when a reminder that is not tried again did not reach every device: another device got
   * it, or every device was refused for good and the reminder is dropped. The error's text gives
   * how many devices and which HTTP status, such as
   * `1 of 2 devices did not get a reminder: HTTP 403 (1)`. It never holds an endpoint, a key or a
   * push service's answer. Also told, with a `RangeError`, when a URL built per reminder cannot
   * be sent, or with what the `url` function threw (a `TypeError` when it returned neither a
   * string nor null), and the reminder is dropped before any device is tried. What the callback throws is
   * ignored.
   */
  onDeviceFailure?: (error: Error) => void
}

/** Calls `handler` with `error`, ignoring what it throws. */
function tell(handler: ((error: Error) => void) | undefined, error: Error): void {
  try {
    handler?.(error)
  } catch {
    // A failing handler must not turn a reminder that was pushed into one to push again.
  }
}

/**
 * Builds the `notify` of a reminder runner: it pushes each reminder to every device of `userId`.
 * It resolves with `"delivered"` or `"drop"`, or rejects when the reminder should be tried again;
 * see the module documentation for which is which.
 *
 * @throws {RangeError} when `untitled`, or a fixed `url`, cannot be part of a message, or a fixed
 * `url` takes too many bytes to be pushed beside the longest title.
 */
export function createReminderNotify<R extends ReminderForPush = ReminderForPush>(
  options: ReminderNotifyOptions<R>,
): (reminder: R, signal?: AbortSignal) => Promise<"delivered" | "drop"> {
  const { sender, userId, push, onDeviceFailure, url, ...message } = options
  const fixed = typeof url === "function" ? null : url ?? null
  // Checked once, here: a URL the sender refuses would otherwise fail on every tick.
  checked({ title: titleOf("", message), url: fixed })
  checkSize(fixed)
  return async (reminder, signal) => {
    let own = fixed
    if (typeof url === "function") {
      try {
        own = url(reminder)
        if (own !== null && typeof own !== "string") {
          throw new TypeError("the url function must return a string or null")
        }
        checkPath(own)
        checkSize(own)
      } catch (error) {
        // Only this reminder can never be sent: drop it rather than fail it on every tick.
        tell(onDeviceFailure, error instanceof Error ? error : new Error(String(error)))
        return "drop"
      }
    }
    const pushed = await reminderPushMessage(reminder, { ...message, url: own })
    const deliveryOptions = signal
      ? { ...push, signal: push?.signal ? AbortSignal.any([push.signal, signal]) : signal }
      : push
    const result = await sender.send(userId, pushed, deliveryOptions)
    const outcome = reminderDeliveryOutcome(result)
    if (outcome === "retry") {
      throw new Error(`no device got the reminder: ${result.error || "the sender failed"}`)
    }
    const failed = failedDevices(result.deliveries)
    if (failed !== undefined) tell(onDeviceFailure, new Error(failed))
    return outcome
  }
}
