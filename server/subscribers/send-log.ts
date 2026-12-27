/**
 * One issue's record in a {@link SendLog}: who was meant to get it and who already did.
 *
 * Recipients are kept as `SubscriptionCrypto.sentMark` values, keyed hashes of the issue and the
 * address, never addresses.
 */
export interface SendLogEntry {
  /** The id the app gave the issue, such as a post slug. */
  issue: string
  /** The mail's subject line. */
  subject: string
  /** When the send was claimed, before the first mail went out. */
  startedAt: Date
  /**
   * Marks of everyone on the list when the first run started: the people the issue is meant for. A
   * later run mails only their missing members, so a subscriber who joined afterwards never gets an
   * old issue.
   */
  audience?: string[]
  /**
   * Marks of everyone the relay accepted. Absent on an entry written before recipients were
   * recorded: such an issue counts as sent and is never mailed again.
   */
  recipients?: string[]
  /** Marks permanently refused for this issue only. */
  refused?: string[]
  /** Marks temporarily refused, to retry after untried recipients. */
  deferred?: string[]
  /** How many mails the relay accepted in total. */
  sent?: number
  /** How many mails failed in the latest run. */
  failed?: number
  /** Set by a run that finished with no failure; the issue is then closed. */
  completedAt?: Date
}

/** The input of {@link SendLog.start}. */
export interface StartSendInput {
  /** The id the app gave the issue. */
  issue: string
  /** The mail's subject line. */
  subject: string
  /** The marks of everyone on the list now, under the current secret. */
  audience: readonly string[]
  /** When the send starts. */
  at: Date
}

/** The input of {@link SendLog.finish}. */
export interface FinishSendInput {
  /** The id the app gave the issue. */
  issue: string
  /** How many mails failed in this run. Zero closes the issue. */
  failed: number
  /** When the run finished. */
  at: Date
}

/** A held send lock. */
export interface SendLock {
  /** Extends the lock's time to live when the adapter uses one. Rejects when the lock was lost or
   * is no longer held. */
  renew?(): Promise<void>
  /** Frees the lock. Safe to call twice. Rejects when the adapter finds the lock was lost while
   * held (the Postgres log's lock outlived its time to live and another run took it), since that
   * run may then have sent too. */
  release(): Promise<void>
}

/**
 * Where a send remembers what it did, so a repeated run mails nobody twice and a rerun after a
 * partial failure mails only the people it missed. Each method is one intent, so an adapter can do
 * it atomically: a Postgres log in one statement, the lock included, as a row, a file
 * log under its lock. `describeSendLogContract` in `send-log-contract.test.ts` pins every rule.
 */
export interface SendLog {
  /**
   * Takes the send lock for `issue`, or answers `undefined` at once when another run holds it; it
   * never waits. A crashed holder frees it. An adapter may lock coarser than the issue (the file
   * log locks its whole file), so hold it only while sending, and never rely on two issues sending
   * in parallel.
   */
  lock(issue: string): Promise<SendLock | undefined>
  /** The entry of `issue`, or `undefined` when it was never started. */
  find(issue: string): Promise<SendLogEntry | undefined>
  /**
   * Opens `issue` and returns its entry. The first call stores `subject`, `at` and `audience`; a
   * later call changes nothing and returns what is stored, except that an entry that has recipients
   * but no audience (written before audiences were recorded) gets `audience`. An entry with no
   * recipients (a legacy one) is returned as it is.
   */
  start(input: StartSendInput): Promise<SendLogEntry>
  /** Adds `mark` to the recipients of `issue`. Adding a mark twice stores it once. Throws when
   * `issue` was never started. */
  record(issue: string, mark: string): Promise<void>
  /** Persists a sole recipient refusal. Without this method all failures stay retryable. */
  recordFailure?(issue: string, mark: string, kind: "permanent" | "temporary"): Promise<void>
  /** Stores how the run ended: `sent` becomes the number of recipients, `failed` the given count,
   * and `completedAt` is set when none failed. Throws when `issue` was never started. */
  finish(input: FinishSendInput): Promise<void>
}

/** In-memory index for the memory log and for replaying file journal lines once per read. */
export class SendMarks {
  readonly recipients: Set<string>
  readonly refused: Set<string>
  readonly deferred: Set<string>

  constructor(entry?: Pick<SendLogEntry, "recipients" | "refused" | "deferred">) {
    this.recipients = new Set(entry?.recipients)
    this.refused = new Set(entry?.refused)
    this.deferred = new Set(entry?.deferred)
  }

  record(mark: string, kind?: "permanent" | "temporary"): void {
    if (this.recipients.has(mark) || this.refused.has(mark)) return
    if (kind === "temporary") {
      this.deferred.add(mark)
    } else {
      this.deferred.delete(mark)
      if (kind === "permanent") this.refused.add(mark)
      else this.recipients.add(mark)
    }
  }

  snapshot() {
    return {
      recipients: [...this.recipients],
      ...(this.refused.size && { refused: [...this.refused] }),
      ...(this.deferred.size && { deferred: [...this.deferred] }),
    }
  }
}
