/**
 * The Postgres side of the migration runner.
 *
 * The mechanics live behind {@link MigrationDriver} in `migrate.ts`, so the folder is an
 * argument, the report is a return value, and the SQLite adapter shares the file
 * discovery, the sort order, the history filter and the `.no_transaction` switch.
 *
 * Three schema decisions, all deliberate:
 *
 *  - `name` is `UNIQUE`. Without it, two runners starting together could both see an
 *    empty history, both apply the same file, and record it twice with no error.
 *    With the constraint the second insert fails and the second runner's
 *    transaction rolls back — a loud failure instead of a doubled migration. It is
 *    additive against an existing table only if that table has no duplicate names,
 *    which is exactly the state this constraint is meant to prevent. It is a backstop
 *    rather than the whole defence: {@link PostgresMigrationDriver.withLock} is
 *    what stops the two runners racing in the first place.
 *  - `name` is `TEXT`, not `VARCHAR(100)`. Postgres stores the two identically and a
 *    hundred characters is an arbitrary ceiling on a file name. An existing table keeps
 *    the column it has; this changes newly created tables only.
 *  - `applied_at` is not stored separately. `created_at` already records when the row was inserted, and that insert is the last
 *    statement of the migration's transaction, so it is the application time.
 *
 * `checksum` is added to an existing history table as well as to a new one, because a
 * deployment that already ran migrations is exactly the one that needs the drift check.
 * Rows written before the column existed hold `NULL`, which the runner reads as unknown.
 */

import { type AppliedMigration, type Migration, type MigrationDriver } from "./migrate.ts"
import type { Sql, Transaction } from "./ports.ts"

/** The default history table name, matching the template's `migrations` table. */
export const DEFAULT_MIGRATIONS_TABLE = "migrations"

/**
 * How long a runner waits for another runner's lock before giving up, in milliseconds.
 *
 * A minute, which is longer than any migration run this library has measured and short
 * enough that a deployment blocked behind a stuck runner says so rather than hanging. A
 * deployment whose slowest honest run is longer raises it with
 * {@link PostgresMigrationDriverOptions.lockWaitMs}; failing loudly is the trade.
 */
export const DEFAULT_MIGRATION_LOCK_WAIT_MS = 60_000

/** How long a runner waits between attempts to take the lock, in milliseconds. */
export const DEFAULT_MIGRATION_LOCK_RETRY_MS = 250

/**
 * Default wait between retries after a statement fails with SQLSTATE `55P03`
 * (`lock_not_available`), in milliseconds.
 */
export const DEFAULT_STATEMENT_LOCK_RETRY_MS = 1_000

/**
 * A delay, so a test of the bound does not have to sleep through it.
 *
 * The same shape as `SqliteDelay` in `sqlite.ts` minus the cancellation, which this one
 * does not need: every wait here is awaited to completion before the next attempt.
 */
export type MigrationDelay = (milliseconds: number) => Promise<void>

/** The default delay: `setTimeout`. */
const defaultDelay: MigrationDelay = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds))

/**
 * Thrown when a runner waited out its bound without taking the migration lock.
 *
 * Another runner is holding the lock on this history table and has been for longer than
 * {@link PostgresMigrationDriverOptions.lockWaitMs}. Nothing has been applied by this
 * runner and nothing is half-done; the run simply did not start.
 *
 * What to do: find the holder. `SELECT * FROM pg_locks WHERE locktype = 'advisory'` names
 * the backend, and `pg_stat_activity` says what it is running. A holder that is genuinely
 * still migrating needs a longer bound on the instances behind it; a holder that is stuck
 * needs to be dealt with, and killing its backend releases the lock with its session.
 */
export class PostgresMigrationLockError extends Error {
  /** The bound that was exceeded, in milliseconds. */
  readonly lockWaitMs: number

  /** An error naming the bound, in milliseconds. */
  constructor(lockWaitMs: number) {
    super(
      `another migration runner has held the lock on this history table for longer than ` +
        `${lockWaitMs}ms, so this run gave up without applying anything; find the holder ` +
        `in pg_locks and pg_stat_activity, or raise lockWaitMs if the run behind it is ` +
        `honestly that slow`,
    )
    this.name = "PostgresMigrationLockError"
    this.lockWaitMs = lockWaitMs
  }
}

/**
 * Thrown when a migration could not acquire a Postgres lock before `statementLockTimeoutMs`
 * expired (SQLSTATE `55P03`) and any configured retries were exhausted.
 *
 * For transactional migrations, Postgres rolled back the attempt and no history row was
 * written. For `.no_transaction` migrations, the driver does not retry because partial
 * non-transactional SQL can leave behind invalid objects; inspect what ran before retrying.
 *
 * What to do: inspect `pg_locks` and `pg_stat_activity` for the session blocking the DDL
 * lock (for example a `pg_dump` or long-running transaction), let it finish or stop it,
 * and run migrations again.
 */
export class PostgresMigrationLockTimeoutError extends Error {
  /** The migration name that timed out waiting for a lock. */
  readonly migration: string
  /** The configured per-attempt `lock_timeout`, in milliseconds. */
  readonly lockTimeoutMs: number
  /** How many attempts were made before giving up. */
  readonly attempts: number

  /** An error naming the migration, timeout bound, attempt count, and underlying cause. */
  constructor(migration: string, lockTimeoutMs: number, attempts: number, cause: unknown) {
    super(
      `migration ${JSON.stringify(migration)} could not acquire a Postgres lock within ` +
        `${lockTimeoutMs}ms after ${attempts} attempt(s); inspect pg_locks and ` +
        `pg_stat_activity to find the blocking session, then run migrations again`,
      { cause },
    )
    this.name = "PostgresMigrationLockTimeoutError"
    this.migration = migration
    this.lockTimeoutMs = lockTimeoutMs
    this.attempts = attempts
  }
}

/** Whether `error` is Postgres SQLSTATE `55P03` (`lock_not_available`). */
function isLockNotAvailable(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    (error as { code?: unknown }).code === "55P03"
}

/**
 * Thrown when a second run is started on a driver object that is already running one.
 *
 * {@link PostgresMigrationDriver.withLock} points the instance at one reserved connection
 * for the length of a run, so a second run on the same object would send its statements on
 * the first run's connection. Both then hold an advisory lock, the winner's statements
 * queue behind the loser's, and the process hangs with nothing in the log. Two concurrent runs are two driver objects, which is also what two
 * application instances are.
 */
export class PostgresMigrationRunInProgressError extends Error {
  constructor() {
    super(
      `this PostgresMigrationDriver is already running a migration; it pins one connection ` +
        `for the length of a run, so a second run on the same object would deadlock — give ` +
        `the second run its own driver`,
    )
    this.name = "PostgresMigrationRunInProgressError"
  }
}

/**
 * Thrown when the client's own column-name transform would send a table or schema name to
 * Postgres spelled differently than this driver — or {@link purgeDatabase} in
 * `postgres-purge.ts` — was given it, before any statement runs.
 *
 * `sql(name)` — the identifier form every `CREATE TABLE`/`ALTER TABLE`/`INSERT`/`DROP TABLE`
 * in this driver and in {@link purgeDatabase} uses — runs the client's `transform.column.to`
 * on `name` first (`postgres@4.2.0/src/index.js:123`), the transform
 * `PostgresOutboxRepository` also guards against on the read side. `postgres.camel`'s half
 * of it, `fromCamel`, turns a mixed-case name like `x_MixedHist` into `x__mixed_hist`, and
 * `"UserProfile"` into `_user_profile`.
 * Every *other* place this driver or the purge helper names a table or schema —
 * `createHistoryTable`'s probe, `to_regclass`, the advisory-lock key, the purge listing —
 * passes the name as a bound *value*, which that transform never touches. A camelCase
 * client given a name the transform rewrites therefore creates or drops one object and
 * looks the rest of the statements up against a differently-spelled one: `CREATE TABLE`
 * makes `x__mixed_hist` while `createHistoryTable`'s own probe still asks about
 * `x_MixedHist`, finds nothing, and reissues `CREATE TABLE` on the next run — the same
 * "relation already exists" failure this package fixed for the ordinary case, reopened by a
 * name the transform does not leave alone.
 *
 * Reconciling the two spellings is not attempted: a name the transform leaves unchanged has
 * one spelling everywhere, which is the property every other statement here relies on, so a
 * name it would rewrite is refused up front instead — lower-case with underscores, or a
 * client with no `transform.column.to`, is what to use instead.
 */
export class PostgresIdentifierTransformError extends Error {
  /** `"table"` or `"schema"` — which name the transform would rewrite. */
  readonly kind: "table" | "schema"
  /** The name as given to this driver or to {@link purgeDatabase}. */
  readonly identifier: string
  /**
   * What the client's `transform.column.to` would send to Postgres instead, or `"(unknown)"`
   * when the client does not show it; see {@link identifierRewrittenBy}.
   */
  readonly rewrittenTo: string

  /** An error naming the identifier and what the client would send instead. */
  constructor(kind: "table" | "schema", identifier: string, rewrittenTo: string) {
    super(
      `this client's transform.column.to would send the ${kind} name ` +
        `${JSON.stringify(identifier)} to Postgres as ${JSON.stringify(rewrittenTo)}, and ` +
        `only some of this driver's statements go through that transform, so the object it ` +
        `creates or drops and the object its other statements look up would not be the ` +
        `same one; use a ${kind} name the transform leaves unchanged — lower-case with ` +
        `underscores, no other case change — or a client with no transform.column.to`,
    )
    this.name = "PostgresIdentifierTransformError"
    this.kind = kind
    this.identifier = identifier
    this.rewrittenTo = rewrittenTo
  }
}

/**
 * `identifier` as `sql(identifier)` would send it to Postgres, or `undefined` when it would
 * send it unchanged: the client has no `transform.column.to`, or the transform leaves this
 * name as it is.
 *
 * Read from what `sql(identifier)` builds, not from `sql.options`. `postgres@4.2.0` sets
 * `options` on the pool object alone (`src/index.js:69-80`), but the handle `sql.begin`
 * passes to its callback and the one `sql.reserve()` returns run the same transform in
 * `sql(name)` (`src/index.js:123`). The `Identifier` that call returns holds the quoted text
 * it will send in `value` (`src/types.js:44-48,216-218`), so comparing it with `identifier`
 * quoted the same way gives one answer on all three handles.
 *
 * When `value` is not a string, the rewrite cannot be read. A name holding an upper-case
 * letter or a `-` is then treated as rewritten, to `"(unknown)"`: `postgres.camel`,
 * `postgres.pascal` and `postgres.kebab` leave every other name unchanged.
 */
export function identifierRewrittenBy(
  sql: Sql | Transaction,
  identifier: string,
): string | undefined {
  const sent: unknown = (sql(identifier) as unknown as { value?: unknown }).value
  if (typeof sent !== "string") return /[A-Z-]/.test(identifier) ? "(unknown)" : undefined
  const given = `"${identifier.replaceAll(`"`, `""`).replaceAll(".", `"."`)}"`
  if (sent === given) return undefined
  return sent.slice(1, -1).replaceAll(`"."`, ".").replaceAll(`""`, `"`)
}

/**
 * Throws {@link PostgresIdentifierTransformError} when `sql`'s own transform would rewrite
 * `identifier` — see that error for why a rewritten name cannot be used as given.
 */
export function assertStableIdentifier(
  sql: Sql | Transaction,
  kind: "table" | "schema",
  identifier: string,
): void {
  const rewrittenTo = identifierRewrittenBy(sql, identifier)
  if (rewrittenTo !== undefined) {
    throw new PostgresIdentifierTransformError(kind, identifier, rewrittenTo)
  }
}

/** Options for {@link PostgresMigrationDriver}. */
export interface PostgresMigrationDriverOptions {
  /**
   * The pool client that `postgres()` or `createSql` returns.
   *
   * A run reserves its own connection from it (see {@link PostgresMigrationDriver.withLock}).
   * A `sql.begin` transaction handle or a `sql.reserve()` connection has no `reserve`, so a
   * driver built on one constructs, but `runMigrations` then fails with
   * `TypeError: this.sql.reserve is not a function` before any statement runs.
   */
  sql: Sql
  /** History table name. Defaults to `migrations`. */
  table?: string
  /**
   * Milliseconds to wait for another runner's lock before {@link PostgresMigrationLockError}.
   *
   * Defaults to {@link DEFAULT_MIGRATION_LOCK_WAIT_MS}. It counts the time this runner
   * spends *waiting between attempts*; the attempts themselves are round trips to the
   * server and are not added to it, which is what lets a test of the bound inject a delay
   * and finish immediately. `0` gives up on the first refusal.
   */
  lockWaitMs?: number
  /**
   * Milliseconds between attempts to take the lock. Defaults to
   * {@link DEFAULT_MIGRATION_LOCK_RETRY_MS}. Values below 1 are raised to 1, so a run
   * cannot spin.
   */
  lockRetryMs?: number
  /** Delay used while waiting. Defaults to `setTimeout`. See {@link MigrationDelay}. */
  delay?: MigrationDelay
  /**
   * Schema holding the history table. Defaults to the connection's `search_path`.
   *
   * Left out, the table is created and read unqualified, which is what a deployment with
   * one schema wants and what this driver has always done. Given, every statement names
   * the schema, which is what a test or a multi-tenant deployment needs in order to keep
   * two histories apart on one server.
   *
   * A SQL-set `search_path` survives retries on the same session (`max: 1` while the
   * connection stays open). For a pool or reconnects, configure the path at connection
   * startup or qualify both the history table and the objects in migration SQL.
   */
  schema?: string
  /**
   * Per-attempt Postgres `lock_timeout`, in milliseconds.
   *
   * Omitted leaves `lock_timeout` untouched, preserving the driver's existing behaviour and
   * SQL. When set, transactional migrations set `lock_timeout` locally inside each attempt's
   * transaction, and `.no_transaction` migrations set it at session level and restore the
   * previous value afterwards.
   */
  statementLockTimeoutMs?: number
  /**
   * Number of retries after SQLSTATE `55P03` (`lock_not_available`) in transactional
   * migrations. Defaults to `0`. Applies only when `statementLockTimeoutMs` is set.
   *
   * `.no_transaction` migrations are never retried because re-running partial
   * non-transactional SQL can leave invalid objects behind.
   */
  statementLockRetries?: number
  /**
   * Milliseconds to wait between retries after SQLSTATE `55P03`. Defaults to
   * {@link DEFAULT_STATEMENT_LOCK_RETRY_MS}. Uses {@link delay}.
   */
  statementLockRetryMs?: number
}

/**
 * Thrown when a result row this driver or {@link purgeDatabase} (in `postgres-purge.ts`) read
 * back through {@link expectRowShape} is not what the query expects.
 *
 * Every read here goes through `.values()`, so a row is ordinarily a plain positional array —
 * see {@link expectRowShape} for why that is what makes the read survive any column-name
 * transform. This error is what happens when something *else* changed the row's shape, chiefly
 * a client's own `transform.row.from` rebuilding it: spreading an array, `{ ...row, extra: 1 }`,
 * produces a plain object with no `length`, not a longer array. Before this check existed, a
 * reshaped row was still read positionally and produced whatever landed at the index asked for
 * — measured as a spurious `PostgresMigrationLockError` out of `takeLock` (index 0 held the
 * transform's own added field, not `locked`) rather than the row-shape problem it actually was.
 * Naming the query and what came back replaces that with a message diagnosable on sight.
 */
export class PostgresUnexpectedRowError extends Error {
  /** An error naming the query, the row it expected and what came back. */
  constructor(context: string, expected: string, got: unknown) {
    super(`${context}: expected ${expected}, got ${describeUnexpectedRow(got)}`)
    this.name = "PostgresUnexpectedRowError"
  }
}

/** `got`, rendered for {@link PostgresUnexpectedRowError}'s message. */
function describeUnexpectedRow(value: unknown): string {
  if (Array.isArray(value)) return `an array of ${value.length}: ${JSON.stringify(value)}`
  return `${typeof value}: ${JSON.stringify(value)}`
}

/**
 * Read a `.values()` row of exactly `expectedLength` columns, or throw
 * {@link PostgresUnexpectedRowError} naming `context`.
 *
 * `.values()` is what makes this survive any column-name transform: `postgres@4.2.0` sets
 * `query.isRaw = 'values'` and then builds each row as an array indexed by position, never as
 * `row[column.name] = value` (`postgres@4.2.0/src/query.js:240`, `src/connection.js:1015-1050`).
 * A name-keyed object would break under `postgres.pascal` (every
 * column's first letter rewritten) and silently drop a column under a transform that maps two
 * different names to the same one — a `.values()` row is never built from names at all, so
 * neither failure mode exists here: this is what "survives any column transform" means, built-in (`postgres.camel`,
 * `postgres.pascal`, `postgres.kebab`) or a custom `transform.column.from`.
 *
 * `transform.row.from` still runs on the array afterwards (`connection.js:513-514`), and a
 * transform written for the common case — an object row — can turn that array into something
 * else. That is refused here rather than read positionally anyway; see
 * {@link PostgresUnexpectedRowError}.
 */
export function expectRowShape(context: string, row: unknown, expectedLength: number): unknown[] {
  if (!Array.isArray(row) || row.length !== expectedLength) {
    throw new PostgresUnexpectedRowError(context, `an array of ${expectedLength} column(s)`, row)
  }
  return row
}

/**
 * Applies migrations to Postgres, one transaction per migration.
 *
 * `applyWithoutTransaction` exists because a `CREATE INDEX CONCURRENTLY` cannot
 * run inside a transaction block; it runs the script first and records it second, as two
 * statements. When the script succeeds but the record fails, the migration has run with no
 * history row, and the next start runs it again. Keep such a file to one statement, and suffix
 * it `.no_transaction.sql` only when the statement genuinely requires it.
 *
 * **One run at a time per instance.** {@link withLock} pins a connection and points this
 * instance's statements at it for the length of the run, so a second run started on the
 * *same instance* while the first is still going would share that connection. That is now
 * refused with {@link PostgresMigrationRunInProgressError} rather than deadlocking.
 * Two concurrent runs are two instances, which is also what two application instances are.
 *
 * **A table or schema name the client's own transform would rewrite is refused at
 * construction**, with {@link PostgresIdentifierTransformError}, before any statement runs,
 * on whichever handle `sql` is — see that error for why this driver cannot reconcile the two
 * spellings on its own.
 */
export class PostgresMigrationDriver implements MigrationDriver {
  /**
   * Not `readonly`: {@link withLock} swaps in the reserved connection for the length of
   * a run, so the lock and the statements it protects share one session.
   */
  private sql: Sql
  /**
   * `true` while {@link withLock} has this instance pointed at a reserved connection.
   *
   * It decides how {@link applyInTransaction} opens its transaction, for a reason that is
   * a defect in the driver rather than a choice here; see that method.
   */
  private pinned = false
  /** `true` between the start and the end of a {@link withLock} run on this object. */
  private running = false
  private readonly table: string
  private readonly schema: string | undefined
  private readonly lockWaitMs: number
  private readonly lockRetryMs: number
  private readonly statementLockTimeoutMs: number | undefined
  private readonly statementLockRetries: number
  private readonly statementLockRetryMs: number
  private readonly delay: MigrationDelay
  /** `"migrations"` or `"public.migrations"`, as the driver's identifier helper takes it. */
  private readonly tableRef: string

  /** A driver on `options.sql`, keeping its history in `options.table`. */
  constructor(options: PostgresMigrationDriverOptions) {
    if (
      options.statementLockTimeoutMs !== undefined &&
      (!Number.isFinite(options.statementLockTimeoutMs) || options.statementLockTimeoutMs <= 0)
    ) {
      throw new RangeError(
        `statementLockTimeoutMs must be a finite number greater than 0, got ` +
          `${String(options.statementLockTimeoutMs)}`,
      )
    }
    const statementLockRetries = options.statementLockRetries ?? 0
    if (!Number.isInteger(statementLockRetries) || statementLockRetries < 0) {
      throw new RangeError(
        `statementLockRetries must be an integer greater than or equal to 0, got ` +
          `${String(statementLockRetries)}`,
      )
    }
    const statementLockRetryMs = options.statementLockRetryMs ?? DEFAULT_STATEMENT_LOCK_RETRY_MS
    if (!Number.isFinite(statementLockRetryMs) || statementLockRetryMs <= 0) {
      throw new RangeError(
        `statementLockRetryMs must be a finite number greater than 0, got ` +
          `${String(statementLockRetryMs)}`,
      )
    }
    this.sql = options.sql
    this.table = options.table ?? DEFAULT_MIGRATIONS_TABLE
    this.schema = options.schema
    this.lockWaitMs = options.lockWaitMs ?? DEFAULT_MIGRATION_LOCK_WAIT_MS
    this.lockRetryMs = Math.max(1, options.lockRetryMs ?? DEFAULT_MIGRATION_LOCK_RETRY_MS)
    this.statementLockTimeoutMs = options.statementLockTimeoutMs
    this.statementLockRetries = statementLockRetries
    this.statementLockRetryMs = statementLockRetryMs
    this.delay = options.delay ?? defaultDelay
    // Before any SQL runs: see PostgresIdentifierTransformError for why a name the
    // client's own transform would rewrite cannot be used as given.
    assertStableIdentifier(this.sql, "table", this.table)
    if (this.schema !== undefined) assertStableIdentifier(this.sql, "schema", this.schema)
    // `postgres` renders a dot inside an identifier as a quoted separator —
    // `escapeIdentifier` in `postgres@4.2.0/src/build.js:350` turns `a.b` into `"a"."b"`
    // — so one splice carries a qualified name and both halves are still quoted.
    this.tableRef = this.schema === undefined ? this.table : `${this.schema}.${this.table}`
  }

  /**
   * Hold a Postgres advisory lock for the whole run, on one pinned connection.
   *
   * A session-level advisory lock rather than a transaction-scoped one, because the run
   * is not one transaction: it is a transaction per migration plus the bare statements a
   * `.no_transaction` migration needs, and a lock that ended with the first transaction
   * would leave the rest of the run unprotected. A session lock needs a session that
   * outlives the individual transactions, which is what `sql.reserve()` gives — and
   * pinning that connection for the run costs nothing, because the run is sequential
   * anyway and it removes the pool-starvation trap a lock held on a *second* connection
   * would carry for a client with `max: 1`.
   *
   * The key is the first eight bytes of the SHA-256 of the table's **resolved** name,
   * read as a signed 64-bit integer. Resolved, not as the caller spelled it: the server
   * is asked which schema the name reaches, so a driver given `schema: "app"` and a
   * driver that reaches an existing `app.migrations` through its search path take the
   * same key and lock each other out. Deriving it from the spelling alone did not — the
   * two ran at the same time and one of them crashed inside Postgres's own catalogue.
   * {@link resolvedTableRef} has the one case the resolution cannot cover.
   *
   * **The wait is bounded**. `pg_try_advisory_lock` in a retry loop rather than
   * `pg_advisory_lock`, which waits for ever: a second runner starting during a migration
   * should apply nothing and carry on, and one stuck runner must not stop every other
   * instance from starting with nothing in the log to say why. After
   * {@link PostgresMigrationDriverOptions.lockWaitMs} the runner gives up with
   * {@link PostgresMigrationLockError}, having applied nothing. A runner that dies holding
   * the lock releases it when its connection closes, so there is no stale lock to clear by
   * hand.
   *
   * **A second run on this same object is refused at once**, with
   * {@link PostgresMigrationRunInProgressError}, rather than deadlocking against the
   * connection the first run pinned.
   *
   * **A connection lost mid-run rejects the run.** The server releases the advisory lock
   * when the session ends, and nothing is applied twice because the run does not continue.
   * With `postgres@4.2.0` the caller sees a rejection: the unlock sent after the failed
   * statement fails with the driver's `CONNECTION_CLOSED`, and that error is the one
   * thrown, in place of the server's own.
   *
   * `RESET ALL` runs after unlocking and before releasing the reserved connection, so
   * session settings changed by a migration do not leak onto later queries on that pooled
   * connection. The caller's original `search_path` is restored after the reset, even
   * when a migration fails.
   */
  async withLock<T>(run: () => Promise<T>): Promise<T> {
    // Before the first `await`, so two runs started together cannot both pass it.
    if (this.running) throw new PostgresMigrationRunInProgressError()
    this.running = true
    try {
      return await this.withReservedLock(run)
    } finally {
      this.running = false
    }
  }

  /**
   * {@link withLock} with the one-run-per-object guard already passed.
   */
  private async withReservedLock<T>(run: () => Promise<T>): Promise<T> {
    const reserved = await this.sql.reserve()
    const pooled = this.sql
    this.sql = reserved as unknown as Sql
    this.pinned = true
    try {
      // On the reserved connection, because the answer depends on that session's
      // `search_path` and the run is about to use that same session.
      const key = await advisoryLockKey(await this.resolvedTableRef(reserved as unknown as Sql))
      const rows = await reserved`SHOW search_path`.values()
      const [path] = expectRowShape("SHOW search_path", rows[0], 1)
      if (typeof path !== "string") {
        throw new PostgresUnexpectedRowError("SHOW search_path", "a string", path)
      }
      await this.takeLock(reserved as unknown as Sql, key)
      try {
        return await run()
      } finally {
        await reserved`SELECT pg_advisory_unlock(${key})`
        await reserved`RESET ALL`
        await reserved`SELECT pg_catalog.set_config('search_path', ${path}, false)`
      }
    } finally {
      this.sql = pooled
      this.pinned = false
      reserved.release()
    }
  }

  /**
   * Take the advisory lock, or give up after the bound.
   *
   * One attempt is always made, so `lockWaitMs: 0` means "fail on the first refusal"
   * rather than "do not try". The accumulated wait is what the bound is measured against —
   * see {@link PostgresMigrationDriverOptions.lockWaitMs} — so an injected delay makes this
   * loop finish in no time at all and a test of the bound never sleeps.
   */
  private async takeLock(sql: Sql, key: bigint): Promise<void> {
    let waited = 0
    for (;;) {
      const rows = await sql<Record<string, unknown>[]>`
        SELECT pg_try_advisory_lock(${key}) AS locked
      `.values()
      const locked = Array.isArray(rows[0]) && rows[0].length === 1 ? rows[0][0] : undefined
      // `.values()` sidesteps a column-name transform, but a client's `transform.value.from`
      // still runs on the value itself (`postgres@4.2.0/src/connection.js:1050`) — a
      // custom bool parser, or a transform that stringifies every value, would otherwise turn
      // `locked` into `"true"` or `1`, which `=== true` never matches, and the driver would
      // wait out `lockWaitMs` and report a lock conflict that does not exist. Refusing loudly
      // here is the same shape check `expectRowShape` does for the row, one level down: for
      // its one value instead of its length.
      if (typeof locked !== "boolean") {
        // The server may have granted the lock and only the reply was misread: give it back,
        // or the reserved connection returns to the pool still holding the migration lock.
        await sql`SELECT pg_advisory_unlock(${key})`
        expectRowShape("takeLock's lock probe", rows[0], 1)
        throw new PostgresUnexpectedRowError("takeLock's lock probe", "a boolean", locked)
      }
      if (locked) return
      if (waited >= this.lockWaitMs) throw new PostgresMigrationLockError(this.lockWaitMs)
      const step = Math.max(1, Math.min(this.lockRetryMs, this.lockWaitMs - waited))
      await this.delay(step)
      waited += step
    }
  }

  /**
   * `schema.table` for the table this driver will actually read and write.
   *
   * A named schema is the answer already. Without one, the server is asked: `to_regclass`
   * resolves the bare name through this session's `search_path` and gives the schema it
   * found it in, and when the table does not exist yet `current_schema()` is where
   * `CREATE TABLE` will put it. Both are the schema this run ends up working in, which is
   * what the lock key has to follow.
   *
   * The name goes through `quote_ident` first. `to_regclass` parses its argument as SQL
   * text, so a bare `Hist` is folded to `hist` and found nowhere, while every other
   * statement in this driver spells the name exactly as the caller gave it. Measured: with
   * a mixed-case name the lookup missed, the key fell back to `current_schema()`, a driver
   * naming the schema and a driver reaching the same table through its search path took
   * two keys, both held a lock at once and a `.no_transaction` body ran twice.
   * `quote_ident` also doubles an embedded double quote, so a name that carries one
   * resolves too.
   *
   * **One limit stays, and it is not closable here.** The key is resolved before the lock
   * is taken and, on a first run, before the table exists, so `current_schema()` is the
   * answer for both runners — and two runners whose search paths *start* with different
   * schemas resolve two keys. If the second one's existence probe then finds the table the
   * first has just created, they work on one table under two keys. Every runner of one
   * history table must therefore share a `search_path` or pass the same {@link
   * PostgresMigrationDriverOptions.schema}; that is a deployment rule, not something this
   * method can check.
   *
   * **A resolved value that is not a usable schema name throws**, rather than falling back
   * to an empty string. An empty-string fallback would turn a broken read silently into
   * `.table` instead of `public.table`: still a valid-looking key, just the wrong one, so two
   * runners that should lock each other out could take different keys instead and both apply
   * the same migration — worse than failing the run outright.
   */
  private async resolvedTableRef(sql: Sql): Promise<string> {
    if (this.schema !== undefined) return `${this.schema}.${this.table}`
    const rows = await sql<Record<string, unknown>[]>`
      SELECT coalesce(
        (
          SELECT n.nspname
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.oid = to_regclass(quote_ident(${this.table}))
        ),
        current_schema()
      ) AS schema
    `.values()
    const [resolved] = expectRowShape("resolvedTableRef's schema probe", rows[0], 1)
    if (typeof resolved !== "string" || resolved === "") {
      throw new PostgresUnexpectedRowError(
        "resolvedTableRef's schema probe",
        "a non-empty schema name",
        resolved,
      )
    }
    return `${resolved}.${this.table}`
  }

  /**
   * Create the history table when absent, leaving an existing one's rows untouched.
   *
   * The existence probe is schema-aware: asking `information_schema.tables` for the
   * name alone would let a table of that name in any schema on the server (a second
   * tenant's, another application's) answer yes, and the first history insert would then
   * fail on a table that is not there.
   *
   * An existing table gains the `checksum` column, so a deployment upgrading to this
   * version gets the drift check on its next run. The one probe answers both questions —
   * is the table there, and does it have the column — so the usual case, an up-to-date
   * table, costs one round trip and issues no `ALTER` at all. The `ALTER` keeps its
   * `IF NOT EXISTS` anyway, for a caller that runs this outside {@link withLock}.
   */
  async createHistoryTable(): Promise<void> {
    const probe = this.schema === undefined
      ? await this.sql<Record<string, unknown>[]>`
        SELECT
          exists (
            SELECT FROM information_schema.tables
            WHERE table_name = ${this.table} AND table_schema = ANY (current_schemas(false))
          ) AS tableexists,
          exists (
            SELECT FROM information_schema.columns
            WHERE table_name = ${this.table} AND column_name = 'checksum'
            AND table_schema = ANY (current_schemas(false))
          ) AS checksumexists
      `.values()
      : await this.sql<Record<string, unknown>[]>`
        SELECT
          exists (
            SELECT FROM information_schema.tables
            WHERE table_name = ${this.table} AND table_schema = ${this.schema}
          ) AS tableexists,
          exists (
            SELECT FROM information_schema.columns
            WHERE table_name = ${this.table} AND column_name = 'checksum'
            AND table_schema = ${this.schema}
          ) AS checksumexists
      `.values()
    const [tableExists, checksumExists] = expectRowShape(
      "createHistoryTable's probe",
      probe[0],
      2,
    )
    if (tableExists !== true) {
      await this.sql`
        CREATE TABLE ${this.sql(this.tableRef)}
        (
          id         SERIAL PRIMARY KEY,
          name       TEXT NOT NULL UNIQUE,
          checksum   TEXT,
          created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `
      return
    }
    if (checksumExists === true) return
    await this.sql`
      ALTER TABLE ${this.sql(this.tableRef)} ADD COLUMN IF NOT EXISTS checksum TEXT
    `
  }

  /** Every recorded row, oldest first. Order is not used by the runner; it is stable for readers. */
  async appliedMigrations(): Promise<AppliedMigration[]> {
    const rows = await this.sql<Record<string, unknown>[]>`
      SELECT name, checksum FROM ${this.sql(this.tableRef)} ORDER BY id
    `.values()
    return rows.map((row) => {
      const [name, checksum] = expectRowShape("appliedMigrations' read", row, 2)
      return { name: name as string, checksum: (checksum as string | null | undefined) ?? null }
    })
  }

  /**
   * Apply the body and record it, in one transaction.
   *
   * Two ways of opening that transaction, and the second is a workaround for the driver
   * rather than a preference. On a pooled client it is `sql.begin`, which pins a
   * connection for the callback. On the connection {@link withLock} reserved it has to be
   * the statements themselves: `postgres@4.2.0` puts `begin` on the pool object and the
   * transaction handle only (`src/index.js:69-80,283`), so calling it on a reserved
   * connection is a `TypeError`. Sending `BEGIN` by hand is safe in that branch and only in
   * that branch — every statement is going to the one connection the run pinned, which is
   * the thing a pooled client cannot promise.
   */
  async applyInTransaction(migration: Migration): Promise<void> {
    if (this.statementLockTimeoutMs === undefined) {
      await this.applyInTransactionOnce(migration)
      return
    }
    const lockTimeoutMs = this.statementLockTimeoutMs
    const timeoutValue = `${lockTimeoutMs}ms`
    for (let attempt = 1;; attempt += 1) {
      try {
        await this.applyInTransactionOnce(migration, timeoutValue)
        return
      } catch (error) {
        if (!isLockNotAvailable(error)) throw error
        if (attempt > this.statementLockRetries) {
          throw new PostgresMigrationLockTimeoutError(
            migration.name,
            lockTimeoutMs,
            attempt,
            error,
          )
        }
        await this.delay(this.statementLockRetryMs)
      }
    }
  }

  /** One transactional migration attempt, optionally setting transaction-local `lock_timeout`. */
  private async applyInTransactionOnce(
    migration: Migration,
    timeoutValue?: string,
  ): Promise<void> {
    if (!this.pinned) {
      await this.sql.begin(async (transaction) => {
        if (timeoutValue !== undefined) {
          await transaction`SELECT pg_catalog.set_config('lock_timeout', ${timeoutValue}, true)`
        }
        await transaction.unsafe(migration.sqlText)
        await transaction`
          INSERT INTO ${transaction(this.tableRef)} (name, checksum)
          VALUES (${migration.name}, ${migration.checksum})
        `
      })
      return
    }
    const sql = this.sql
    await sql.unsafe("BEGIN")
    try {
      if (timeoutValue !== undefined) {
        await sql`SELECT pg_catalog.set_config('lock_timeout', ${timeoutValue}, true)`
      }
      await sql.unsafe(migration.sqlText)
      await sql`
        INSERT INTO ${sql(this.tableRef)} (name, checksum)
        VALUES (${migration.name}, ${migration.checksum})
      `
      await sql.unsafe("COMMIT")
    } catch (error) {
      try {
        await sql.unsafe("ROLLBACK")
      } catch {
        // The body's error is what the caller can act on, so a rollback that failed on
        // top of it is dropped rather than thrown in its place.
      }
      throw error
    }
  }

  async applyWithoutTransaction(migration: Migration): Promise<void> {
    if (this.statementLockTimeoutMs === undefined) {
      await this.sql.unsafe(migration.sqlText)
      await this.sql`
        INSERT INTO ${this.sql(this.tableRef)} (name, checksum)
        VALUES (${migration.name}, ${migration.checksum})
      `
      return
    }
    const lockTimeoutMs = this.statementLockTimeoutMs
    const reserved = this.pinned ? undefined : await this.sql.reserve()
    const sql = (reserved ?? this.sql) as Sql
    try {
      const rows = await sql`SHOW lock_timeout`.values()
      const [previous] = expectRowShape("SHOW lock_timeout", rows[0], 1)
      if (typeof previous !== "string") {
        throw new PostgresUnexpectedRowError("SHOW lock_timeout", "a string", previous)
      }
      await sql`SELECT pg_catalog.set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, false)`
      try {
        await sql.unsafe(migration.sqlText)
        await sql`
          INSERT INTO ${sql(this.tableRef)} (name, checksum)
          VALUES (${migration.name}, ${migration.checksum})
        `
      } catch (error) {
        if (isLockNotAvailable(error)) {
          throw new PostgresMigrationLockTimeoutError(migration.name, lockTimeoutMs, 1, error)
        }
        throw error
      } finally {
        await sql`SELECT pg_catalog.set_config('lock_timeout', ${previous}, false)`
      }
    } finally {
      reserved?.release()
    }
  }
}

/**
 * A stable advisory-lock key for a history table.
 *
 * `pg_advisory_lock` takes a 64-bit integer and nothing else, so the table name has to
 * become one. The first eight bytes of its SHA-256, read as a signed 64-bit integer:
 * deterministic across processes and releases, and spread widely enough that two
 * different history tables colliding is not a thing that happens. A collision would cost
 * one runner a wait, never a wrong answer.
 *
 * `qualifiedTable` is always `schema.table` with the schema resolved by the server — see
 * {@link PostgresMigrationDriver.resolvedTableRef} — so two runners that reach one
 * *existing* table lock each other out however each of them spelled it. Before the table
 * exists there is nothing to resolve and the answer is each runner's own
 * `current_schema()`, so every runner of one history table must share a `search_path` or
 * pass the same schema; that limit is stated where the resolution happens.
 */
async function advisoryLockKey(qualifiedTable: string): Promise<bigint> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`ts-libs:migrations:${qualifiedTable}`),
  )
  return BigInt.asIntN(64, new DataView(digest).getBigUint64(0))
}
