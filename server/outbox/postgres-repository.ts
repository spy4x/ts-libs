/**
 * The generic-SQL `OutboxRepository`, over `postgres`.
 *
 * The SQL is generic over any table shaped like the one below and references no
 * application table or foreign key; see the {@link OutboxEvent} doc in `processor.ts`.
 *
 * A caller wiring this up needs a table shaped like:
 *
 * ```sql
 * CREATE TABLE outbox_events (
 *   id                UUID PRIMARY KEY,
 *   event_kind        VARCHAR(64) NOT NULL,
 *   aggregate_type    VARCHAR(64) NOT NULL,
 *   aggregate_id      UUID NOT NULL,
 *   aggregate_version BIGINT NOT NULL,
 *   attempt_count     INT4 NOT NULL DEFAULT 0,
 *   available_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
 *   claimed_at        TIMESTAMPTZ,
 *   processed_at      TIMESTAMPTZ,
 *   last_error_code   VARCHAR(64),
 *   created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
 * );
 * CREATE INDEX ON outbox_events (available_at, created_at) WHERE processed_at IS NULL;
 * ```
 *
 * a name and a schema the caller's `Sql` already resolves to (`search_path` or a
 * qualified name), and a command that writes a row into it in the same transaction as
 * the state change it records — that command is the caller's own, since it is one line
 * embedded in application-specific write paths.
 *
 * `aggregate_id` only needs to be a type this driver returns as a string — `UUID`
 * fits the template's own aggregates, but nothing here assumes it. An app may keep
 * extra columns this repository neither reads nor returns, such as the template's own
 * `group_id` and `actor_user_id`: the app's own `INSERT` still fills them, in the same
 * transaction as the state change it records. Recommended but not required: a unique
 * index on `(aggregate_type, aggregate_id, aggregate_version, event_kind)`, which is
 * what makes a retried `INSERT` (after a crash between the state change and the
 * outbox row) idempotent instead of writing the event twice — the template had this
 * index; it is not enforced here because this repository reads and updates rows but
 * never creates or migrates the table.
 */
import type { Sql, Transaction } from "../db/index.ts"
import type { LostOutboxEvent, OutboxEvent, OutboxNextRun, OutboxRepository } from "./processor.ts"
import { uuidV7 } from "@spy4x/platform/universal/uuid"

/**
 * The event kinds a repository claims: only the listed ones, or every kind except the listed ones.
 */
export type OutboxKindFilter = { only: readonly string[] } | { except: readonly string[] }

/** Options of a {@link PostgresOutboxRepository}. */
export interface PostgresOutboxRepositoryOptions {
  /**
   * Limits `claimBatch` and `findLost` to these event kinds; without it they take every kind.
   *
   * It lets two processors share one table in separate lanes, so slow jobs do not hold up fast
   * ones: one repository with `{ only: ["image.resize"] }`, the other with
   * `{ except: ["image.resize"] }`. Give every kind to exactly one lane: a kind in both lanes is
   * claimed by both, and a kind in neither is never claimed. The other methods act on rows by id,
   * and `removeProcessed` purges processed rows of every kind.
   *
   * An empty `except` filters nothing. An empty `only` throws, since it would claim nothing, and so
   * does a filter with both keys or with neither.
   * The kinds travel as one array parameter, never as SQL text.
   */
  kinds?: OutboxKindFilter
}

/** The outbox repository on a Postgres table. */
export class PostgresOutboxRepository implements OutboxRepository {
  /** The `event_kind` condition of `claimBatch` and `findLost`, empty without a filter. */
  readonly #kindFilter

  /**
   * A repository on `sql`, limited to the event kinds of `options.kinds` when given.
   *
   * @throws {RangeError} When `kinds` sets both keys or neither, or `kinds.only` is empty.
   */
  constructor(
    private readonly sql: Sql | Transaction,
    options: PostgresOutboxRepositoryOptions = {},
  ) {
    // The type allows both keys (narrowing it would break 1.x callers), so the check is at runtime.
    const kinds = options.kinds as
      | { only?: readonly string[] | null; except?: readonly string[] | null }
      | undefined
    if (kinds && (kinds.only == null) === (kinds.except == null)) {
      throw new RangeError("kinds must set exactly one of only and except")
    }
    if (kinds?.only) {
      if (kinds.only.length === 0) {
        throw new RangeError(`kinds.only must list at least one event kind`)
      }
      this.#kindFilter = sql`AND event_kind = ANY(${kinds.only}::text[])`
    } else if (kinds?.except) {
      this.#kindFilter = sql`AND event_kind <> ALL(${kinds.except}::text[])`
    } else {
      this.#kindFilter = sql``
    }
  }

  /**
   * `FOR UPDATE SKIP LOCKED` stops two workers claiming the same row in the same
   * instant, but it only holds for the duration of this statement. Once the claim
   * commits, the row is unlocked and still unprocessed, so a second worker would
   * happily pick it up while the first is publishing.
   *
   * Pushing `available_at` forward by the lease is what actually makes a claimed row
   * invisible. A worker that dies mid-publish therefore releases its rows when the
   * lease expires, rather than stranding them — at the cost of a possible double
   * delivery if the first worker's publish was still in flight when the lease ran
   * out. That trade is inherent to a lease-based claim and is not something this
   * repository can close from the SQL side; a publisher that cannot tolerate a
   * duplicate needs its own idempotency key.
   *
   * `attemptCount` is incremented at claim time rather than on failure, so a row that
   * crashes the worker before it reports an outcome still burns an attempt and cannot
   * be retried forever.
   *
   * Every returned column is aliased to its `OutboxEvent` field name in the query
   * itself, rather than relying on the caller's `Sql` having been created with a
   * snake-to-camel row transform. `@spy4x/server/db`'s `createSql` does not default
   * to one (unlike the template's own client, which set `transform: postgres.camel`
   * globally) — aliasing here means this repository's row shape does not depend on
   * how the caller configured their pool.
   */
  async claimBatch(
    limit: number,
    maxAttempts: number,
    leaseSeconds: number,
  ): Promise<OutboxEvent[]> {
    return await this.sql<OutboxEvent[]>`
      WITH claimed AS (
        SELECT id
        FROM outbox_events
        WHERE processed_at IS NULL
          AND available_at <= now()
          AND attempt_count < ${maxAttempts}
          ${this.#kindFilter}
        ORDER BY available_at, created_at
        FOR UPDATE SKIP LOCKED
        LIMIT ${limit}
      )
      UPDATE outbox_events AS events
      SET claimed_at = now(),
          attempt_count = events.attempt_count + 1,
          available_at = now() + (${leaseSeconds}::double precision * INTERVAL '1 second')
      FROM claimed
      WHERE events.id = claimed.id
      RETURNING
        events.id AS "id",
        events.event_kind AS "eventKind",
        events.aggregate_type AS "aggregateType",
        events.aggregate_id AS "aggregateId",
        events.aggregate_version::text AS "aggregateVersion",
        events.attempt_count AS "attemptCount"
    `
  }

  /**
   * Closes the row. A row already processed or given up keeps its first outcome: a redelivery
   * changes neither its time nor its error code, and writes no second next run. With `repeat`, no
   * next run is written while another unprocessed row of the same kind and aggregate waits, so a
   * chain started again meanwhile stays one chain.
   */
  async markProcessed(id: string, repeat?: OutboxNextRun): Promise<void> {
    if (repeat === undefined) {
      await this.sql`
        UPDATE outbox_events
        SET processed_at = now(),
            last_error_code = NULL
        WHERE id = ${id}
          AND processed_at IS NULL
      `
      return
    }
    // One statement, so the row is finished and its successor written, or neither. A row that
    // was already processed (a redelivery) writes no second successor. The INSERT reads the table
    // as it was before this statement, so the row being closed still looks unprocessed to it:
    // `waiting.id <> done.id` leaves it out of the search. The next row copies only the library's
    // own columns. Its version is the run time in epoch milliseconds, raised to one above the
    // finished row's version when that is not later: an interval kind run early, or a direct
    // caller, can give the very slot the row was due at, and the same version would break the
    // unique index. So versions stay unique and increasing per aggregate and kind. Its id is made
    // here, a UUID version 7 like every other outbox id: Postgres before 18 has no function for
    // one.
    await this.sql`
      WITH done AS (
        UPDATE outbox_events
        SET processed_at = now(),
            last_error_code = NULL
        WHERE id = ${id}
          AND processed_at IS NULL
        RETURNING id, event_kind, aggregate_type, aggregate_id, aggregate_version,
          ${this.#nextAt(repeat)} AS next_at
      )
      INSERT INTO outbox_events (
        id, event_kind, aggregate_type, aggregate_id, aggregate_version, available_at
      )
      SELECT ${uuidV7()}::uuid, event_kind, aggregate_type, aggregate_id,
        GREATEST((extract(epoch FROM next_at) * 1000)::bigint, aggregate_version + 1), next_at
      FROM done
      WHERE NOT EXISTS (
        SELECT 1 FROM outbox_events AS waiting
        WHERE waiting.event_kind = done.event_kind
          AND waiting.aggregate_type = done.aggregate_type
          AND waiting.aggregate_id = done.aggregate_id
          AND waiting.processed_at IS NULL
          AND waiting.id <> done.id
      )
    `
  }

  /**
   * Makes the event due again in `delaySeconds` and stores `errorCode` as its last error. A
   * processed row is left alone, and so, given `attemptCount`, is a row another claim has taken
   * since: the same ownership check as `release`.
   */
  async scheduleRetry(
    id: string,
    delaySeconds: number,
    errorCode: string,
    attemptCount?: number,
  ): Promise<void> {
    const sameClaim = attemptCount === undefined
      ? this.sql``
      : this.sql`AND attempt_count = ${attemptCount}`
    await this.sql`
      UPDATE outbox_events
      SET available_at = now() + (${delaySeconds}::double precision * INTERVAL '1 second'),
          last_error_code = ${errorCode}
      WHERE id = ${id}
        AND processed_at IS NULL
        ${sameClaim}
    `
  }

  /**
   * Giving up closes the row with the mark `markProcessed` sets, `processed_at`, and keeps an error
   * code on it. That one column is what every other statement here already checks, so a given-up
   * row is never claimed, released back or found lost again, and the repeating `markProcessed`
   * (`AND processed_at IS NULL`) and this statement exclude each other on the row: whichever
   * commits first, the other matches nothing, and one next run is written, never two.
   *
   * One statement, so the row is closed and its next run written together or not at all. The
   * next run is shaped as in `markProcessed`. It is left out while another unprocessed row of the
   * same kind and aggregate waits, so a chain that was started again meanwhile stays one chain.
   */
  async giveUp(id: string, errorCode: string, repeat?: OutboxNextRun): Promise<boolean> {
    if (repeat === undefined) {
      const closed = await this.sql`
        UPDATE outbox_events
        SET processed_at = now(),
            last_error_code = ${errorCode}
        WHERE id = ${id}
          AND processed_at IS NULL
        RETURNING 1
      `
      return closed.length > 0
    }
    // The INSERT reads the table as it was before this statement, so the row being closed still
    // looks unprocessed to it: `waiting.id <> gone.id` leaves it out of the search.
    const closed = await this.sql`
      WITH gone AS (
        UPDATE outbox_events
        SET processed_at = now(),
            last_error_code = ${errorCode}
        WHERE id = ${id}
          AND processed_at IS NULL
        RETURNING id, event_kind, aggregate_type, aggregate_id, aggregate_version,
          ${this.#nextAt(repeat)} AS next_at
      ), next AS (
        INSERT INTO outbox_events (
          id, event_kind, aggregate_type, aggregate_id, aggregate_version, available_at
        )
        SELECT ${uuidV7()}::uuid, event_kind, aggregate_type, aggregate_id,
          GREATEST((extract(epoch FROM next_at) * 1000)::bigint, aggregate_version + 1), next_at
        FROM gone
        WHERE NOT EXISTS (
          SELECT 1 FROM outbox_events AS waiting
          WHERE waiting.event_kind = gone.event_kind
            AND waiting.aggregate_type = gone.aggregate_type
            AND waiting.aggregate_id = gone.aggregate_id
            AND waiting.processed_at IS NULL
            AND waiting.id <> gone.id
        )
      )
      SELECT 1 FROM gone
    `
    return closed.length > 0
  }

  /**
   * The next run's time as SQL: seconds from the database's now, or the moment given.
   *
   * @throws RangeError when `at` is not a valid date.
   */
  #nextAt(repeat: OutboxNextRun) {
    if (typeof repeat === `number`) {
      return this.sql`now() + (${repeat}::double precision * INTERVAL '1 second')`
    }
    if (!(repeat.at instanceof Date) || Number.isNaN(repeat.at.getTime())) {
      throw new RangeError(`the next run's at must be a valid Date`)
    }
    return this.sql`${repeat.at}::timestamptz`
  }

  /**
   * The lease of the last claim is `available_at - claimed_at`, as the claim wrote them, so the
   * row counts as lost one more lease length after `available_at`: a worker that is alive gets
   * that long to report before its row is given up under it. A claim never ends before it starts,
   * so the one condition also says that the lease is over. A row whose last attempt failed in a
   * processor that does not call `giveUp` matches too, once its retry delay and that margin have
   * passed, because it is still unprocessed.
   */
  async findLost(maxAttempts: number, limit: number): Promise<LostOutboxEvent[]> {
    return await this.sql<LostOutboxEvent[]>`
      SELECT
        id AS "id",
        event_kind AS "eventKind",
        aggregate_type AS "aggregateType",
        aggregate_id AS "aggregateId",
        aggregate_version::text AS "aggregateVersion",
        attempt_count AS "attemptCount",
        last_error_code AS "lastErrorCode"
      FROM outbox_events
      WHERE processed_at IS NULL
        AND attempt_count >= ${maxAttempts}
        AND available_at + (available_at - COALESCE(claimed_at, available_at)) <= now()
        ${this.#kindFilter}
      ORDER BY available_at, created_at
      LIMIT ${limit}
    `
  }

  /**
   * Extends the active claim's lease by updating both `claimed_at` and `available_at` in one
   * statement, preserving `available_at - claimed_at = leaseSeconds` (used by `findLost` and
   * running-state checks). Guards on `attempt_count` and `processed_at IS NULL` so a worker that
   * lost its claim or whose row was closed cannot overwrite another worker's lease.
   */
  async renewLease(id: string, attemptCount: number, leaseSeconds: number): Promise<boolean> {
    const updated = await this.sql`
      UPDATE outbox_events
      SET claimed_at = now(),
          available_at = now() + (${leaseSeconds}::double precision * INTERVAL '1 second')
      WHERE id = ${id}
        AND attempt_count = ${attemptCount}
        AND processed_at IS NULL
      RETURNING 1
    `
    return updated.length > 0
  }

  /**
   * Undoes the claim on events the processor never tried. `attempt_count` goes back
   * down by one and `available_at` goes back to the claim time, so the event keeps its
   * place in the queue and is claimable at once.
   *
   * The `attempt_count` match is the ownership check: a later claim by another worker
   * raises it, so a release that arrives after the lease expired and the row was
   * reclaimed changes nothing. `processed_at IS NULL` is defence in depth: through
   * this library a processed row never carries the attempt count of a claim that did
   * not try it, but a row marked processed by other code is still left alone. One
   * statement per event keeps the `id` comparison typed
   * by the column itself, whatever type the caller's table uses for it.
   */
  async release(events: OutboxEvent[]): Promise<void> {
    for (const event of events) {
      await this.sql`
        UPDATE outbox_events
        SET attempt_count = attempt_count - 1,
            available_at = COALESCE(claimed_at, now())
        WHERE id = ${event.id}
          AND attempt_count = ${event.attemptCount}
          AND processed_at IS NULL
      `
    }
  }

  /**
   * Deletes the rows processed more than `olderThanDays` days ago and returns how many. Every
   * published event and every finished job leaves a processed row, so without a purge the table
   * only grows; run this from a repeating job. A row that is not processed, such as a job waiting
   * for its time or an event still being retried, is never touched. A row that was given up is
   * processed too (`giveUp` closes it), so it goes after the same age.
   *
   * `0` removes every row processed before now. The age is measured by the database's clock.
   *
   * @throws {RangeError} When `olderThanDays` is not a whole number from 0, before any query.
   */
  async removeProcessed(olderThanDays: number): Promise<number> {
    if (!Number.isSafeInteger(olderThanDays) || olderThanDays < 0) {
      throw new RangeError(
        `olderThanDays must be a whole number from 0, received: ${olderThanDays}`,
      )
    }
    const removed = await this.sql`
      DELETE FROM outbox_events
      WHERE processed_at < now() - make_interval(days => ${olderThanDays}::int)
    `
    return removed.count
  }
}
