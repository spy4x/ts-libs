/**
 * The slice of Mailpit's HTTP API an integration test needs: find the mail that was
 * just sent, read its body, delete it again.
 *
 * Plain `fetch` against a documented JSON API — no client library, for the same
 * reason the rest of the repository owns its small adapters.
 *
 * Mailpit accepts a message over SMTP and indexes it a moment later, so a test that
 * asks once right after `send()` resolves finds nothing. {@link withMail} polls
 * for a bounded time and then fails on timeout; it never
 * returns "no mail" as a pass.
 */

import { sleep } from "@spy4x/platform/universal/async"
import type { MailpitSettings } from "./services.ts"

/** One row of a Mailpit listing. Only the fields a test reads are described. */
export interface MailpitSummary {
  /** Mailpit's own id, the handle for reading and deleting the message. */
  ID: string
  Subject: string
  From: MailpitAddress | null
  To: MailpitAddress[]
}

/** A mailbox as Mailpit reports it. */
export interface MailpitAddress {
  Name: string
  Address: string
}

/** A whole message, as `GET /api/v1/message/{id}` returns it. */
export interface MailpitMessage extends MailpitSummary {
  /** Plain-text part, empty when the message carries none. */
  Text: string
  /** HTML part, empty when the message carries none. */
  HTML: string
}

const TIMEOUT_MS = 5000
const POLL_INTERVAL_MS = 100

async function checkResponse(response: Response, what: string): Promise<void> {
  if (!response.ok) {
    const detail = await response.text().catch(() => "")
    throw new Error(`Mailpit ${what} failed with HTTP ${response.status}: ${detail.slice(0, 200)}`)
  }
}

/**
 * Poll for an exact recipient match and check the delivered message. The lookup
 * deadline covers every search and the full message read, including their bodies.
 * Once the search identifies our message, cleanup gets its own deadline even if
 * reading or checking the message fails.
 */
export async function withMail(
  settings: MailpitSettings,
  recipient: string,
  check: (message: MailpitMessage) => void | Promise<void>,
): Promise<void> {
  const signal = AbortSignal.timeout(TIMEOUT_MS)
  const url = new URL("/api/v1/search", settings.baseUrl)
  url.searchParams.set("query", `to:${recipient}`)
  while (true) {
    signal.throwIfAborted()
    const response = await fetch(url, { signal })
    await checkResponse(response, "search")
    const { messages }: { messages: MailpitSummary[] } = await response.json()
    // An empty ID list tells Mailpit to delete the entire mailbox.
    const id = messages.find((mail) =>
      typeof mail.ID === "string" && mail.ID.trim() !== "" &&
      mail.To.some((to) => to.Address === recipient)
    )?.ID
    if (!id) {
      signal.throwIfAborted()
      await sleep(POLL_INTERVAL_MS)
      continue
    }

    let passed = false
    try {
      const message = new URL(`/api/v1/message/${encodeURIComponent(id)}`, settings.baseUrl)
      const read = await fetch(message, { signal })
      await checkResponse(read, `message ${id}`)
      await check(await read.json())
      passed = true
    } finally {
      await deleteMail(settings, id).catch((error) => {
        if (passed) throw error
      })
    }
    return
  }
}

async function deleteMail(settings: MailpitSettings, id: string): Promise<void> {
  const response = await fetch(new URL("/api/v1/messages", settings.baseUrl), {
    method: "DELETE",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ IDs: [id] }),
  })
  await checkResponse(response, "delete")
  await response.body?.cancel().catch(() => {})
}
