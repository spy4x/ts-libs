/**
 * Tells the other tabs that an outbox queue changed. Internal to the package.
 *
 * @module
 */

import type { OutboxChannel } from "./outbox.ts"

/**
 * Posts one message to `channel`. A channel the app already closed (at sign-out, while a send was
 * still in flight) throws an `InvalidStateError` `DOMException`, which is ignored: no tab is
 * listening any more. Any other error is thrown.
 */
export function postChanged(channel: OutboxChannel | undefined): void {
  try {
    channel?.postMessage("changed")
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "InvalidStateError")) throw error
  }
}
