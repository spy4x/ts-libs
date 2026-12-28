import { parseBareAddress } from "@spy4x/email/address"
import { fillUnsubscribe, type Letter } from "@spy4x/email/letter"
import type { EmailSender } from "@spy4x/email/sender"
import type { SubscriptionCrypto } from "./crypto.ts"
import { redactAddress } from "./redact.ts"
import type { SendLock, SendLog, SendLogEntry } from "./send-log.ts"
import type { Subscriber } from "./store.ts"

/** Where a send writes. Every line is free of addresses: a row is named by its number only. */
export interface SendIssueLog {
  /** Logs progress. */
  info(...args: unknown[]): void
  /** Logs a failure. */
  error(...args: unknown[]): void
}

/** Everything {@link sendIssue} needs for one issue. */
export interface SendIssueInput {
  /** The issue's id in the {@link SendLog}, such as a post slug. It is part of every sent mark, so
   * a changed id makes the log forget who was mailed. */
  issue: string
  /** The mail's subject line. */
  subject: string
  /** The rendered letter with `UNSUBSCRIBE_PLACEHOLDER` where each recipient's link goes. Render
   * it once: `sendIssue` fills in the link per recipient. */
  letter: Letter
  /** Everyone on the list now, such as `SubscriberStore.list()`. */
  subscribers: readonly Subscriber[]
  /** Makes the sent marks and each recipient's unsubscribe token. */
  crypto: Pick<SubscriptionCrypto, "sentMarks" | "unsubscribeToken">
  /** Builds the app's absolute unsubscribe URL around a token. */
  unsubscribeLink(token: string): string
  /** Sends each mail. */
  sender: EmailSender
  /** Defaults to `console`. */
  log?: SendIssueLog
  /** Clock in Unix milliseconds, for the log's timestamps and the deadline. Defaults to
   * `Date.now`. */
  now?: () => number
  /** Unix milliseconds on the `now` clock. Once reached, the run sends no further mail and answers
   * `partial`, such as before a job's lease runs out. Without it the run goes through the
   * audience. */
  deadline?: number
}

/**
 * What a {@link sendIssue} run did.
 *
 * Requeue when the status is `partial` or when it is `sent` with `failed > 0`. Both leave the
 * issue open. Permanent refusals recorded as `refused` do not require a retry. A log without
 * `recordFailure` counts them as `failed`.
 *
 * - `sent`: the run went through the audience. `skipped` counts duplicates, earlier deliveries
 *   and permanent refusals, rows outside the audience and invalid addresses. `failed` counts
 *   retryable failures. `refused` counts new permanent refusals when nonzero.
 * - `partial`: the `deadline` came before the run reached everyone, so the issue stays open.
 *   `remaining` counts the audience members not yet reached that this run did not try. Only a
 *   call with a `deadline` answers it.
 * - `already-sent`: an earlier run closed the issue, or the log has a legacy entry for it. Nothing
 *   was sent.
 * - `in-progress`: another run holds the send lock. Nothing was sent.
 * - `no-subscribers`: the list is empty. Nothing was recorded, because an empty list usually means
 *   the store could not be read, and recording the issue would block the real send later.
 */
export type SendIssueResult =
  | { status: "sent"; sent: number; failed: number; refused?: number; skipped: number }
  | {
    status: "partial"
    sent: number
    failed: number
    refused?: number
    skipped: number
    remaining: number
  }
  | { status: "already-sent"; entry: SendLogEntry }
  | { status: "in-progress" }
  | { status: "no-subscribers" }

/**
 * Mails one issue to the list, one mail each, with the recipient's own unsubscribe link in the body
 * and in the one-click `List-Unsubscribe` header. The header goes only with an `https:` link, the
 * only kind `@spy4x/email` accepts there; a mail with an `http:` link, such as on a dev stack at
 * `http://localhost`, goes without it, and the link in the body still works.
 *
 * The first run records the audience, the marks of everyone on the list then. A rerun after a
 * partial failure mails only the audience members the log does not list as reached, and a
 * subscriber who joined later never gets an old issue. A repeated run after a clean one mails
 * nobody. The log keeps relay acceptances and refusals separate. A crash costs at most the
 * one mail in flight. After a secret rotation the log is read under the current and every previous
 * secret (`SubscriptionCrypto.sentMarks`) and written under the current one.
 *
 * With a `deadline`, the run checks the clock before each mail it would send and, once the deadline
 * is reached, stops and answers `partial`. Requeue on `partial` or on `sent` with `failed > 0`
 * (see {@link SendIssueResult}).
 *
 * The whole run holds the log's send lock, renews it before each due mail and before closing the
 * issue (when the adapter supports `renew`), and a second call that finds it held answers
 * `in-progress` instead of waiting. A link that cannot be built or parsed and a send that throws each cost
 * that one mail and count as failed; the run goes on. A row that is not a bare address is logged
 * and counted as skipped: no rerun can mail it, so it must not keep the issue open. After relay
 * acceptance the run tries up to three times to save the mark. If all three writes fail, it
 * throws the last error and a rerun can repeat that mail. Other log errors stop the run at once.
 *
 * The log names each row by its number and redacts the address from every relay error.
 *
 * It can also reject while sending or after every mail went out: renewing or releasing the lock
 * rejects when the adapter finds the lock was lost meanwhile. The marks are recorded by then, so
 * retrying on that rejection mails nobody twice as long as the log is intact; a caller that retries
 * by sending the issue some other way does send it twice. When the run throws and the release
 * rejects too, it throws an `AggregateError` whose `errors` are the run's error and then the
 * release's, and whose `cause` is the run's error; neither original error is changed.
 */
export async function sendIssue(input: SendIssueInput, log: SendLog): Promise<SendIssueResult> {
  const lock = await log.lock(input.issue)
  if (lock === undefined) return { status: "in-progress" }
  let result: SendIssueResult
  try {
    result = await sendLocked(input, log, lock)
  } catch (sendError) {
    await lock.release().catch((releaseError) => {
      throw new AggregateError(
        [sendError, releaseError],
        "the send failed, and releasing its lock failed too",
        { cause: sendError },
      )
    })
    throw sendError
  }
  await lock.release()
  return result
}

async function sendLocked(
  input: SendIssueInput,
  log: SendLog,
  lock: SendLock,
): Promise<SendIssueResult> {
  const { issue, crypto, subscribers } = input
  const out = input.log ?? console
  const now = input.now ?? Date.now

  const previous = await log.find(issue)
  if (previous && (previous.recipients === undefined || previous.completedAt)) {
    return { status: "already-sent", entry: previous }
  }
  if (subscribers.length === 0) return { status: "no-subscribers" }

  const rows = await Promise.all(subscribers.map(async (row, index) => {
    const to = parseBareAddress(row.email)
    return { row, index, to, marks: to === null ? [] : await crypto.sentMarks(to, issue) }
  }))
  const entry = await log.start({
    issue,
    subject: input.subject,
    audience: rows.flatMap(({ marks }) => marks.slice(0, 1)),
    at: new Date(now()),
  })
  const audience = new Set(entry.audience)
  const seen = new Set(entry.recipients)
  for (const mark of entry.refused ?? []) seen.add(mark)
  const deferred = new Map(entry.deferred?.map((mark, i) => [mark, i]))
  const due = new Set<string>()
  const first: typeof rows = []
  const retries: (typeof rows)[] = []
  for (const item of rows) {
    const { marks } = item
    if (marks.some((m) => audience.has(m)) && !marks.some((m) => seen.has(m))) {
      due.add(marks[0])
    }
    // After rotation several marks can name this address. Only its latest attempt counts.
    let last = -1
    for (const mark of marks) last = Math.max(last, deferred.get(mark) ?? -1)
    if (last < 0) first.push(item)
    else (retries[last] ??= []).push(item)
  }

  let sent = 0
  let failed = 0
  let skipped = 0
  let refused = 0
  const counts = () => ({ sent, failed, skipped, ...(refused && { refused }) })
  for (const { row, index, to, marks } of first.concat(retries.flat())) {
    const label = `row ${index + 1}`
    if (to === null) {
      skipped++
      out.error(`  ✗ ${label}: not a bare address, skipped`)
      continue
    }
    const mark = marks[0]
    if (!due.has(mark)) {
      skipped++
      continue
    }
    if (input.deadline !== undefined && now() >= input.deadline) {
      const remaining = due.size
      out.info(`  deadline reached, ${remaining} left for the next run`)
      return { status: "partial", ...counts(), remaining }
    }
    due.delete(mark)
    await lock.renew?.()
    let result
    try {
      const link = input.unsubscribeLink(await crypto.unsubscribeToken(to, row.key))
      const { html, text } = fillUnsubscribe(input.letter, link)
      result = await input.sender.send({
        to,
        subject: input.subject,
        html,
        text,
        // `@spy4x/email` refuses a header link that is not https, as on a dev stack.
        ...(new URL(link).protocol === "https:"
          ? { listUnsubscribe: { url: link, oneClick: true } }
          : {}),
      })
    } catch (err) {
      failed++
      const message = err instanceof Error ? err.message : String(err)
      out.error(`  ✗ ${label}: ${redactAddress(message, to)}`)
      continue
    }
    if (result.ok) {
      // Recording the same mark twice is safe even if the first write lost its acknowledgement.
      for (let attempt = 1;; attempt++) {
        try {
          await log.record(issue, mark)
          break
        } catch (error) {
          if (attempt === 3) throw error
        }
      }
      sent++
      out.info(`  ✓ ${label}`)
    } else {
      out.error(`  ✗ ${label}: ${redactAddress(result.error, to)}`)
      const { kind } = result
      if (log.recordFailure && (kind === "permanent" || kind === "temporary")) {
        await log.recordFailure(issue, mark, kind)
        if (kind === "permanent") {
          refused++
          continue
        }
      }
      failed++
    }
  }

  await lock.renew?.()
  await log.finish({ issue, failed, at: new Date(now()) })
  return { status: "sent", ...counts() }
}
