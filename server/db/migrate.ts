/**
 * The migration runner both adapters share.
 *
 * Mechanics only: discover `.sql` files, sort them, skip what the history table
 * already records, and apply the rest in one transaction each. It touches no
 * driver — `MigrationDriver` below is the port, and `postgres.ts` /
 * `sqlite.ts` each ship one implementation.
 *
 * Two behaviours come from source repos that only one of them had:
 *
 *  - the `.no_transaction` filename suffix. A `CREATE INDEX CONCURRENTLY` cannot run inside a
 *    transaction, so a migration whose name ends in that suffix is handed to
 *    `applyWithoutTransaction` and recorded in the same call: the record insert is what proves
 *    the migration ran, and it has to happen outside the transaction the statement cannot be
 *    wrapped in.
 *  - the name-based history table. The applied set is read once per run into a `Set`.
 *
 * History rows store the migration **name**, not the file name: the `.sql` extension is
 * stripped and so is the `.no_transaction` suffix, so renaming a migration's transaction
 * mode does not orphan its history row.
 *
 * Two rules:
 *
 *  - **one runner at a time.** Two application instances starting together would
 *    otherwise both read an empty history and both apply every migration. The whole run — the history table,
 *    the applied set and every apply — happens inside {@link MigrationDriver.withLock},
 *    so the second runner reads the history the first one wrote and skips.
 *  - **an applied migration's file may not change.** Every run hashes each file and
 *    compares it with the hash the history row carries; a mismatch is
 *    {@link MigrationEditedError} and stops the run. A row written before checksums
 *    existed carries `null` and is not checked, because there is nothing to compare it
 *    with and assuming the current file is the one that ran would be the silent answer
 *    this check exists to replace.
 *
 * Three neighbouring kinds of drift are caught too:
 *
 *  - **nothing is applied by a run that is going to be refused.** Every file is read,
 *    hashed and checked before the first apply, so a new file that sorts before an edited
 *    one does not land in the database on the way to the error.
 *  - **a history row with no file is reported** as {@link MigrationReport.missing}.
 *    A caller can reject the run in `beforeApply` if it requires every file.
 *  - **a renamed migration is refused.** A pending file whose body is exactly what a
 *    missing row recorded is {@link MigrationRenamedError}; treated as new, its body
 *    would run a second time.
 *
 * ## Migrations: one runner at a time, and no editing what has run
 *
 * `runMigrations` does the whole run — create the history table, read the applied set, apply
 * everything — inside `MigrationDriver.withLock`. Locking one migration at a time would not help: the
 * race is between the two runners' _reads_ of the history, not between their writes.
 *
 * | Adapter  | What the lock is                                                          | What it covers                                              |
 * | -------- | ------------------------------------------------------------------------- | ----------------------------------------------------------- |
 * | Postgres | `pg_try_advisory_lock` on the connection `sql.reserve()` pins for the run | every runner that reaches that history table once it exists |
 * | SQLite   | a queue per handle and history table                                      | every runner sharing one `SqliteDb`, and no wider           |
 *
 * The Postgres lock is held on the connection the migrations themselves run on, because a session lock
 * protects the session it was taken on and nothing else. Its key follows the table as the _server_
 * resolves the name — quoted, so a name with a capital letter is found rather than folded away — not
 * as the caller spelled it, so a driver given `schema: "app"` and a driver that reaches an existing
 * `app.migrations` through its search path lock each other out. A runner that dies releases it when its
 * connection closes, so there is no stale lock to clear by hand.
 *
 * **The driver works on a client built with any column-name transform** (`postgres.camel`,
 * `postgres.pascal`, `postgres.kebab`, or a custom `transform.column.from`, including one that maps
 * two different columns to the same name). Every probe this driver runs (the lock check, the
 * schema resolution, the history-table existence check, the applied-migrations read) is read through
 * `.values()`, not by the name written in the query: the driver builds a `.values()` row as a plain
 * array in `SELECT` order and never keys it by a column's (possibly transformed) name at all
 * (`postgres@4.2.0/src/query.js`, `src/connection.js`), so no column-name transform can affect it,
 * however it rewrites — or collides — names. Before this, every one of these reads went by name,
 * which broke under `postgres.pascal` (it upper-cases a column's first letter regardless of case or
 * underscores; the lock probe read `undefined` where it expected `locked`, so a run never took the
 * lock and failed with `PostgresMigrationLockError` as though another runner held it, although none
 * did) and, separately, would have silently misread a history row under any transform that mapped two
 * of these columns to the same name. A row that is not shaped the way a query expects — a
 * `transform.row.from` that restructures it, rather than merely relabelling its columns — is refused
 * with `PostgresUnexpectedRowError` naming the query and what came back, instead of being read
 * positionally anyway and misreported as something else.
 *
 * **The wait is bounded**. A second runner retries `pg_try_advisory_lock` every
 * `lockRetryMs` (250 ms by default) and gives up after `lockWaitMs` — one minute by default — with
 * `PostgresMigrationLockError`, having applied nothing. Raise `lockWaitMs` when the slowest honest run
 * in the deployment is longer than that. When it is hit, find the holder: `SELECT * FROM pg_locks WHERE
 * locktype = 'advisory'` names the backend and `pg_stat_activity` says what it is running. A holder
 * that is genuinely still migrating needs a longer bound behind it; a holder that is stuck needs
 * dealing with, and killing its backend releases the lock with its session. `lockWaitMs` counts the
 * time spent waiting between attempts, not the round trips, which is what lets a test of the bound
 * inject a delay and finish at once. Before this, the lock was `pg_advisory_lock`, which waits for
 * ever: one stuck runner stopped every other instance from starting and the deployment hung with
 * nothing in the log.
 *
 * **Two runs on one `PostgresMigrationDriver` object** are refused with
 * `PostgresMigrationRunInProgressError` rather than deadlocking. The object points itself at the
 * connection a run reserved, so a second run would send its statements on the first run's
 * connection and deadlock on the lock both hold. Two concurrent runs are two
 * driver objects, which is also what two application instances are.
 *
 * **A client built with `fetch_types: false` works.** `postgres@3` left `sql.reserve()` on such
 * a client unresolved forever
 * ([porsager/postgres#1219](https://github.com/porsager/postgres/issues/1219)); `postgres@4.2.0`
 * does not, and `postgres-migrate.integration.test.ts`'s "against a client built with
 * fetch_types: false" test keeps it that way.
 *
 * **A connection lost mid-run rejects the run.** The server releases the advisory lock when the
 * session ends and the run does not continue, so nothing is applied twice. The rejection is the
 * driver's `CONNECTION_CLOSED` from the unlock sent after the failed statement, not the server's
 * own error.
 *
 * **Every runner of one history table must share a `search_path` or pass the same `schema`.** The key
 * is resolved before the lock is taken, and on a first run there is no table to resolve, so each runner
 * answers with its own `current_schema()`. Two runners whose search paths start with different schemas,
 * both started before the table exists, take two keys; if the second one's existence probe then finds
 * the table the first has just created, they work on one table under two locks. That is a
 * misconfiguration rather than a race the library can settle, and it is the one case the resolved key
 * does not cover.
 *
 * The SQLite queue is narrower, and the difference matters. It is held per `SqliteDb`, so two runners
 * given the same handle are serialised and two handles opened on the same file are not — measured,
 * that pair still ran a `.no_transaction` body twice, in one process as much as in two. SQLite has no
 * advisory locks and its own locks end with the transaction that took them, so nothing here spans a
 * run. What its single-writer lock does still give, between any two handles, is that a _transactional_
 * migration cannot be applied twice: the loser's whole transaction, migration and history row
 * together, rolls back. A `.no_transaction` migration has no such protection.
 *
 * **A cross-process SQLite lock is deliberately not built**. The design that would work is an
 * operating-system file lock on a sibling file (`<database>.migrate.lock`, `Deno.FsFile.lock()`), which
 * the kernel releases when the process dies and so has no stale-lock problem. It is not built because
 * it needs write permission next to the database, does not apply to `:memory:`, and no project this
 * library serves runs two processes against one SQLite file — a SQLite deployment here is one process
 * with Litestream behind it. The rule until one does: one handle per database in a process, and one
 * process running migrations at a time.
 *
 * ## Migrations: drift between the folder and the history
 *
 * Every run hashes each migration file and compares it with the SHA-256 the history row carries, and
 * **the whole plan is checked before anything is applied**. A file edited after it was applied stops
 * the run with `MigrationEditedError`, instead of being skipped in silence and leaving the edit
 * unapplied everywhere. A row written before checksums existed carries `null` and is not checked,
 * because back-filling it from the file in front of the runner would record the current file as the one
 * that ran. The cost is that a run reads every migration from disk, not only the pending ones.
 *
 * Three neighbouring kinds of drift are caught too:
 *
 * | Drift                                   | Result                                                                     |
 * | --------------------------------------- | -------------------------------------------------------------------------- |
 * | a new file sorts before an edited one   | nothing is applied; the plan is checked first, so the run is refused whole |
 * | an applied migration's file was deleted | reported in `MigrationReport.missing`, oldest row first                    |
 * | an applied migration's file was renamed | `MigrationRenamedError` instead of running its body a second time          |
 *
 * Squashing old migrations is allowed by default. To refuse a deleted file, reject the run
 * in `beforeApply` when `missing` has entries.
 * A rename is recognised by checksum, and only against a history row that has no
 * file of its own — a pending file sharing its body with a migration whose file is still on disk is a
 * copy, not a rename, and two honestly identical bodies must still be allowed. A migration that really
 * is new and really does repeat a deleted one's body needs a body of its own; a comment naming what it
 * is for is enough.
 *
 * The history table gains its `checksum` column on the next run whether it is new or already there, so
 * an existing deployment upgrades without a manual step.
 *
 * @module
 */

import { extname, join } from "@std/path"
import { runtimeFileSystem } from "@spy4x/platform/server/runtime-fs"
import { sha256Hex } from "@spy4x/platform/tokens"

/** Suffix that marks a migration which must run outside a transaction. */
export const NO_TRANSACTION_SUFFIX = ".no_transaction"

/** One pending migration, resolved from disk. */
export interface Migration {
  /** File name, extension included — `2026_01_18_0002_add_index.no_transaction.sql`. */
  fileName: string
  /** History-table name — `2026_01_18_0002_add_index`, suffixes stripped. */
  name: string
  /** SQL body, read once by the runner so a driver never touches the filesystem. */
  sqlText: string
  /** SHA-256 of {@link sqlText}, lower-case hex. A driver records it with the name. */
  checksum: string
  /** `true` when the file name carried {@link NO_TRANSACTION_SUFFIX}. */
  withoutTransaction: boolean
}

/** One row of the history table, as a driver reads it back. */
export interface AppliedMigration {
  /** The recorded name, suffixes stripped, as {@link Migration.name} spells it. */
  name: string
  /**
   * The recorded SHA-256 of the body, or `null` when the row predates checksums.
   *
   * `null` is "unknown", not "matches": such a row is skipped by the drift check
   * entirely. Back-filling it from the current file would record the file as the one
   * that ran, which is precisely the assumption the check exists to stop making.
   */
  checksum: string | null
}

/**
 * Thrown when a migration file changed after it was applied.
 *
 * The file on disk no longer hashes to what the history table recorded when the
 * migration ran, so the database does not hold what the file says it holds. The runner
 * stops rather than silently choosing one of two wrong answers: skipping the file, which leaves the edit unapplied for ever, or re-running
 * it, which applies it twice everywhere it had already run.
 *
 * The way out is a new migration carrying the change. Restoring the file to its applied
 * body also clears it, and is the right move when the edit was an accident.
 */
export class MigrationEditedError extends Error {
  /** The migration's history name. */
  readonly migration: string
  /** The checksum the history table holds. */
  readonly recordedChecksum: string
  /** The checksum of the file as it is now. */
  readonly fileChecksum: string

  /** An error naming the migration and both checksums. */
  constructor(migration: string, recordedChecksum: string, fileChecksum: string) {
    super(
      `migration ${migration} was applied from a different body than the file now holds ` +
        `(recorded ${recordedChecksum}, file ${fileChecksum}); the database does not hold ` +
        `what this file says it does, so write a new migration for the change instead of ` +
        `editing an applied one`,
    )
    this.name = "MigrationEditedError"
    this.migration = migration
    this.recordedChecksum = recordedChecksum
    this.fileChecksum = fileChecksum
  }
}

/**
 * SHA-256 of a migration body, as lower-case hex.
 *
 * The body is hashed exactly as it was read: no trimming, no newline normalisation. A
 * migration whose only change is whitespace is still a changed file, and a runner that
 * forgave whitespace would have to decide which whitespace is significant inside a
 * string literal.
 */
export function checksumOf(sqlText: string): Promise<string> {
  return sha256Hex(sqlText)
}

/**
 * Thrown when a pending file carries the body of an applied migration whose file is gone.
 *
 * That is what a rename looks like from the runner's side: the history holds a name with
 * no file behind it any more, and a file the history has never seen hashes to exactly what
 * that row recorded. Treating it as new would run the body a second time against a
 * database that already has it, which is the one kind of drift that can damage data.
 *
 * The way out is to rename the file back. A migration that really is new and really does
 * have the same body as a deleted one needs a body that differs — a comment naming what it
 * is for is enough — because the runner has nothing else to tell the two apart by.
 */
export class MigrationRenamedError extends Error {
  /** The history name whose file is gone. */
  readonly recordedName: string
  /** The pending migration carrying that body. */
  readonly pendingName: string
  /** The checksum both of them have. */
  readonly checksum: string

  /** An error naming both migrations and the checksum they share. */
  constructor(recordedName: string, pendingName: string, checksum: string) {
    super(
      `migration ${pendingName} has the body of ${recordedName}, which was applied and ` +
        `whose file is no longer on disk (checksum ${checksum}); applying it would run that ` +
        `body a second time against a database that already has it, so rename the file back ` +
        `or give the new migration a body of its own`,
    )
    this.name = "MigrationRenamedError"
    this.recordedName = recordedName
    this.pendingName = pendingName
    this.checksum = checksum
  }
}

/** What one run did. Returned instead of logged, so a caller owns its output. */
export interface MigrationReport {
  /** Names applied by this run, in application order. */
  applied: string[]
  /** Names already present in the history table. */
  skipped: string[]
  /**
   * Names in the history table that no file on disk accounts for, oldest row first.
   *
   * To check these names before any migration runs, use `beforeApply`.
   */
  missing: string[]
}

/**
 * The per-driver half of the runner.
 *
 * Every method is async even where the driver is synchronous — `node:sqlite` and
 * `better-sqlite3` both are — so one runner serves both adapters and a caller can
 * wrap a synchronous driver in `Promise.resolve` rather than forking the runner.
 */
export interface MigrationDriver {
  /**
   * Run `run` with no other migration runner working on the same history table.
   *
   * The lock covers the whole run, not one migration: the race that costs a database is
   * two runners each reading an empty history before either has applied anything, and a
   * lock taken per migration would not see it. A driver releases the lock whatever `run`
   * does, and a runner that cannot take the lock waits for the one holding it.
   */
  withLock<T>(run: () => Promise<T>): Promise<T>
  /** Create the history table when it is absent. Must be idempotent. */
  createHistoryTable(): Promise<void>
  /** Rows already recorded, read once per run, with the checksum each one carries. */
  appliedMigrations(): Promise<AppliedMigration[]>
  /** Apply `migration` and record it with its checksum, atomically. */
  applyInTransaction(migration: Migration): Promise<void>
  /**
   * Apply `migration` with no surrounding transaction, then record it. For
   * statements a transaction forbids, such as `CREATE INDEX CONCURRENTLY`.
   */
  applyWithoutTransaction(migration: Migration): Promise<void>
}

/** Options for {@link discoverMigrations} and {@link runMigrations}. */
export interface DiscoverMigrationsOptions {
  /** Directory holding the `.sql` files. */
  folder: string
  /** Extension to accept. Defaults to `.sql`. */
  extension?: string
  /**
   * Directory listing and file reading. Defaults to {@link fileMigrationReader}, which reads
   * real files on Deno, Node and Bun, so a caller that does nothing gets real files.
   */
  reader?: MigrationReader
}

/**
 * Disk access, as a port.
 *
 * The runner reads files, and reading files is the only thing that would otherwise
 * force a test of the runner to write them — which the repo's `test` task cannot do,
 * since it grants `--allow-read --allow-env` and no write access. With the two calls
 * behind this interface, every ordering, transaction and history rule is testable
 * with a map of file name to SQL text and no filesystem at all. It is also the port
 * a consumer that keeps migrations in a bundled asset or a database would implement.
 */
export interface MigrationReader {
  /** File names in `folder`. Directories and unreadable entries are the caller's concern. */
  list(folder: string): Promise<string[]>
  /** Contents of `folder/fileName`. */
  readText(folder: string, fileName: string): Promise<string>
}

/**
 * {@link MigrationReader} over the real filesystem, on Deno, Node and Bun. A missing folder throws
 * instead of listing nothing, so a wrong path never reads as "no migrations to apply".
 */
export const fileMigrationReader: MigrationReader = {
  async list(folder: string): Promise<string[]> {
    // `readDir` lists a missing folder as empty, so an empty listing is checked after it: a folder
    // that disappears between a check and the listing still throws.
    const entries = await runtimeFileSystem.readDir(folder)
    if (entries.length === 0 && !(await runtimeFileSystem.exists(folder))) {
      throw new Error(`Migrations folder not found: ${folder}`)
    }
    return entries.filter((entry) => entry.isFile).map((entry) => entry.name)
  },
  async readText(folder: string, fileName: string): Promise<string> {
    const text = await runtimeFileSystem.readText(join(folder, fileName))
    if (text === null) throw new Error(`Migration not found: ${join(folder, fileName)}`)
    return text
  },
}

/** @deprecated Use {@link fileMigrationReader}, the same reader, which runs on every runtime. */
export const denoMigrationReader: MigrationReader = fileMigrationReader

/**
 * Order two migration file names, for `Array.prototype.sort`. Names fall into three eras, and an
 * earlier era always comes first:
 *
 * 1. every other name, such as the counter form `YYYY_MM_DD_NNNN_<slug>`;
 * 2. `t_YYYY_MM_DD_HHMMSS_<slug>`;
 * 3. `YYYY_MM_DD_HHMMSS_<slug>`, a UTC timestamp.
 *
 * So a new timestamp file runs after the older-named ones a database has already applied, even
 * when their dates run ahead of the calendar. Within an era names sort by UTF-16 code unit, as a
 * bare `.sort()` does.
 *
 * @example
 * ```ts
 * import { compareMigrationFiles } from "@spy4x/server/db"
 *
 * const files = [
 *   "2027_01_01_180000_new.sql",
 *   "t_2026_12_31_134500_old.sql",
 *   "2027_02_10_0030_legacy.sql",
 * ]
 * files.sort(compareMigrationFiles)
 * // ["2027_02_10_0030_legacy.sql", "t_2026_12_31_134500_old.sql", "2027_01_01_180000_new.sql"]
 * ```
 */
export function compareMigrationFiles(a: string, b: string): number {
  const era = (name: string) =>
    /^t_\d{4}_\d{2}_\d{2}_\d{6}_/.test(name) ? 1 : /^\d{4}_\d{2}_\d{2}_\d{6}_/.test(name) ? 2 : 0
  return era(a) - era(b) || (a < b ? -1 : a > b ? 1 : 0)
}

/**
 * A file that is not a migration is skipped, not reported: `.gitkeep` is common.
 *
 * Ordered by {@link compareMigrationFiles}, not by the order `readDir` happens to return.
 * Name a new file `YYYY_MM_DD_HHMMSS_<slug>` in UTC.
 */
export async function discoverMigrations(
  options: DiscoverMigrationsOptions,
): Promise<string[]> {
  const extension = options.extension ?? ".sql"
  const reader = options.reader ?? fileMigrationReader
  const fileNames = await reader.list(options.folder)
  return fileNames.filter((fileName) => extname(fileName) === extension).sort(compareMigrationFiles)
}

/**
 * Turn a file name into a {@link Migration}: strip the extension, then the
 * `.no_transaction` suffix.
 *
 * Order matters. Stripping the suffix first would leave `..._index.no_transaction`,
 * whose `extname` is `.no_transaction`, and the name in history would keep the
 * suffix a later rename was supposed to be free of.
 */
export function parseMigrationName(fileName: string, extension = ".sql"): Migration["name"] {
  const withoutExtension = fileName.endsWith(extension)
    ? fileName.slice(0, -extension.length)
    : fileName
  return withoutExtension.endsWith(NO_TRANSACTION_SUFFIX)
    ? withoutExtension.slice(0, -NO_TRANSACTION_SUFFIX.length)
    : withoutExtension
}

/**
 * Options for {@link runMigrations}.
 */
export interface RunMigrationsOptions extends DiscoverMigrationsOptions {
  /**
   * Awaited once under the lock after drift checks, even when nothing is pending.
   * Receives snapshots of pending names in execution order and missing history names.
   * Reject to stop the run before any file executes. The rejection propagates unchanged.
   */
  beforeApply?: (plan: {
    readonly pending: readonly string[]
    readonly missing: readonly string[]
  }) => Promise<void>
}

/**
 * Apply every pending migration under `options.folder`, in {@link compareMigrationFiles} order.
 *
 * The whole run happens inside {@link MigrationDriver.withLock}: the history table, the
 * applied set and every apply. That is what makes two runners started together apply
 * each migration once — the second one takes the lock after the first has finished and
 * reads the history it wrote. Locking a single migration would not do it, because the
 * race is between the two reads of the history, not between the two writes.
 *
 * Every file is read and hashed, applied or not, and **the whole plan is checked before
 * anything is applied**. A file whose hash differs from the one its history row carries
 * stops the run with {@link MigrationEditedError}, and a pending file carrying the body of
 * an applied migration whose own file is gone stops it with {@link MigrationRenamedError};
 * either way nothing has been applied by the time the error is thrown. That is the cost of
 * the check: a run reads every migration from disk rather than only the pending ones.
 *
 * Reads the whole applied set once, then applies sequentially: order is significant
 * for migrations and a driver that serialises writes itself would otherwise reorder
 * them. A driver failure propagates unchanged — the runner catches nothing, so a
 * caller sees the driver's error rather than a summary of it, and the migrations
 * already applied stay applied while the failing one and everything after it do not.
 */
export function runMigrations(
  driver: MigrationDriver,
  options: RunMigrationsOptions,
): Promise<MigrationReport> {
  return driver.withLock(() => applyPending(driver, options))
}

/** One file, read and hashed, with whatever history row it matched. */
interface PlannedMigration {
  /** The file, ready for a driver. */
  migration: Migration
  /** The history name this file matched, or `undefined` when the history has never seen it. */
  recordedUnder: string | undefined
  /** The checksum that row carries; `null` when it predates checksums or there is no row. */
  recordedChecksum: string | null
}

/**
 * The body of one {@link runMigrations} run, with the lock already held.
 *
 * Three passes, and the split is the point. Every file is read and hashed first,
 * then the whole plan is checked, and only then is anything applied. Applying as it went
 * meant a new file that sorted *before* an edited one was applied and only then did the
 * run stop, so "the run was refused" did not mean "nothing was applied". The extra pass
 * costs nothing: every file is read either way.
 */
async function applyPending(
  driver: MigrationDriver,
  options: RunMigrationsOptions,
): Promise<MigrationReport> {
  const extension = options.extension ?? ".sql"
  const reader = options.reader ?? fileMigrationReader
  await driver.createHistoryTable()
  const known = new Map<string, string | null>()
  for (const row of await driver.appliedMigrations()) {
    known.set(row.name, row.checksum)
  }

  const planned: PlannedMigration[] = []
  const accountedFor = new Set<string>()
  for (const fileName of await discoverMigrations(options)) {
    const name = parseMigrationName(fileName, extension)
    const sqlText = await reader.readText(options.folder, fileName)
    const checksum = await checksumOf(sqlText)
    // The file-name form only matches a history written by a runner that recorded the
    // file name.
    const recordedUnder = known.has(name) ? name : known.has(fileName) ? fileName : undefined
    if (recordedUnder !== undefined) accountedFor.add(recordedUnder)
    planned.push({
      migration: {
        fileName,
        name,
        sqlText,
        checksum,
        withoutTransaction: fileName.endsWith(`${NO_TRANSACTION_SUFFIX}${extension}`),
      },
      recordedUnder,
      recordedChecksum: recordedUnder === undefined ? null : known.get(recordedUnder) ?? null,
    })
  }

  const missing = [...known.keys()].filter((name) => !accountedFor.has(name))
  refuseDrift(planned, known, missing)
  if (options.beforeApply) {
    await options.beforeApply({
      pending: planned.filter((entry) => entry.recordedUnder === undefined)
        .map((entry) => entry.migration.name),
      missing: [...missing],
    })
  }

  const appliedNow: string[] = []
  const skipped: string[] = []
  for (const entry of planned) {
    if (entry.recordedUnder !== undefined) {
      skipped.push(entry.migration.name)
      continue
    }
    if (entry.migration.withoutTransaction) {
      await driver.applyWithoutTransaction(entry.migration)
    } else {
      await driver.applyInTransaction(entry.migration)
    }
    appliedNow.push(entry.migration.name)
  }

  return { applied: appliedNow, skipped, missing }
}

/**
 * Stop the run when the folder and the history disagree in a way that would damage data.
 *
 * Two refusals, both checked over the whole plan before anything is applied, and reported
 * in the order the files would apply, so the message names the first problem a run would reach.
 *
 * An **edited** file is one whose history row records a different body. A **renamed** one
 * is a file the history has never seen whose body is exactly what a row with no file of
 * its own recorded: applying it would run that body a second time against a database that
 * already has it. The rename check is deliberately limited to rows in `missing` — a
 * pending file that shares its body with an applied migration whose file is still there is
 * a copy, not a rename, and refusing that would stop two honestly identical bodies.
 */
function refuseDrift(
  planned: PlannedMigration[],
  known: Map<string, string | null>,
  missing: string[],
): void {
  for (const entry of planned) {
    if (entry.recordedUnder !== undefined) {
      if (
        entry.recordedChecksum !== null && entry.recordedChecksum !== entry.migration.checksum
      ) {
        throw new MigrationEditedError(
          entry.migration.name,
          entry.recordedChecksum,
          entry.migration.checksum,
        )
      }
      continue
    }
    const renamedFrom = missing.find((name) => known.get(name) === entry.migration.checksum)
    if (renamedFrom !== undefined) {
      throw new MigrationRenamedError(renamedFrom, entry.migration.name, entry.migration.checksum)
    }
  }
}
