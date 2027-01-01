/**
 * Tests for the Postgres migration driver and the purge helper.
 *
 * The fake `Sql` here is smaller than the one in `services.test.ts` because these two
 * modules use only tagged templates and `unsafe` — no nested `sql(value)` splices, and no
 * `begin` callback beyond the one the driver opens. It records which statements reached
 * the client and which reached a transaction handle, which is the only way to tell a
 * transactional migration from a no-transaction one.
 *
 * **No test opens a Postgres connection.** The SQL is asserted as text; whether
 * `CREATE TABLE ... UNIQUE` or `DROP TABLE ... CASCADE` behaves as written on a live
 * server is not covered here and is named in the PR body.
 */

import { assertEquals, assertRejects, assertStrictEquals, assertThrows } from "@std/assert"
import type { Migration } from "./migrate.ts"
import {
  DEFAULT_MIGRATIONS_TABLE,
  DEFAULT_STATEMENT_LOCK_RETRY_MS,
  PostgresIdentifierTransformError,
  PostgresMigrationDriver,
  PostgresMigrationLockError,
  PostgresMigrationLockTimeoutError,
  PostgresMigrationRunInProgressError,
  PostgresUnexpectedRowError,
} from "./postgres-migrate.ts"
import { ENV_NAME, PROD_FLAG, purgeDatabase, SAFE_ENV_VALUES } from "./postgres-purge.ts"
import { createFakeSql } from "./testing/fake-sql-migrate.ts"

/** A migration as the runner hands it to a driver. */
function migration(overrides: Partial<Migration> = {}): Migration {
  return {
    fileName: "0001_init.sql",
    name: "0001_init",
    sqlText: "CREATE TABLE users (id SERIAL PRIMARY KEY)",
    checksum: "a".repeat(64),
    withoutTransaction: false,
    ...overrides,
  }
}

/**
 * The advisory-lock key for the default `migrations` table resolved to `public`.
 *
 * Written out rather than recomputed from the implementation, so a change to how the key
 * is derived shows up here as a failure instead of agreeing with itself.
 */
const PINNED_LOCK_KEY = 2145828090877900021n

/**
 * The probe `withLock` sends before it derives the key.
 *
 * It asks the server which schema the table name actually reaches, so that a driver given
 * `schema: "public"` and a driver reaching `public.migrations` through its search path
 * take the same key. Deriving the key from the spelling alone gave them different keys
 * and let them run at the same time.
 */
const RESOLVED_SCHEMA_PROBE = "SELECT coalesce( ( SELECT n.nspname FROM pg_class c JOIN " +
  "pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = to_regclass(quote_ident($1)) ), " +
  "current_schema() ) AS schema"

const SESSION_CLEANUP = [
  "SELECT pg_advisory_unlock($1)",
  "RESET ALL",
  "SELECT pg_catalog.set_config('search_path', $1, false)",
]

/**
 * The one probe `createHistoryTable` sends when no schema was named.
 *
 * It answers both questions at once — is the table there, and does it already carry the
 * checksum column — so the ordinary case of an up-to-date table costs one round trip and
 * sends no `ALTER`.
 */
const SEARCH_PATH_PROBE = "SELECT exists ( SELECT FROM information_schema.tables WHERE " +
  "table_name = $1 AND table_schema = ANY (current_schemas(false)) ) AS tableexists, " +
  "exists ( SELECT FROM information_schema.columns WHERE table_name = $2 AND " +
  "column_name = 'checksum' AND table_schema = ANY (current_schemas(false)) ) AS checksumexists"

Deno.test("createHistoryTable creates the table once, with a unique name column", async () => {
  const fake = createFakeSql({ answers: [[{ tableexists: false, checksumexists: false }]] })
  await new PostgresMigrationDriver({ sql: fake.sql }).createHistoryTable()

  assertEquals(fake.topLevel, [
    SEARCH_PATH_PROBE,
    `CREATE TABLE "migrations" ( id SERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE, ` +
    `checksum TEXT, created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP )`,
  ])
})

Deno.test("createHistoryTable adds the checksum column to a table that predates it", async () => {
  // The upgrade path for a deployment that already ran migrations, which is the one that
  // most needs the drift check. `ADD COLUMN IF NOT EXISTS` makes it a no-op afterwards.
  const fake = createFakeSql({ answers: [[{ tableexists: true, checksumexists: false }]] })
  await new PostgresMigrationDriver({ sql: fake.sql }).createHistoryTable()

  assertEquals(fake.topLevel, [
    SEARCH_PATH_PROBE,
    `ALTER TABLE "migrations" ADD COLUMN IF NOT EXISTS checksum TEXT`,
  ])
})

Deno.test("createHistoryTable touches nothing when the table is already up to date", async () => {
  const fake = createFakeSql({ answers: [[{ tableexists: true, checksumexists: true }]] })
  await new PostgresMigrationDriver({ sql: fake.sql }).createHistoryTable()

  assertEquals(fake.topLevel, [SEARCH_PATH_PROBE])
})

Deno.test("the history table is looked for on the search path, not on the whole server", async () => {
  // The probe used to ask for the name alone, so a `migrations` table in any other
  // schema on the server — another tenant's, another application's — answered yes and
  // the driver created nothing. The first history insert then failed on a table that
  // was not there.
  const fake = createFakeSql({ answers: [[{ tableexists: false, checksumexists: false }]] })
  await new PostgresMigrationDriver({ sql: fake.sql }).createHistoryTable()

  // Each half of the probe carries the scope, and it is the table half that matters here:
  // an unscoped one answers yes for somebody else's table and the driver creates nothing.
  assertStrictEquals(
    fake.topLevel[0].includes(
      "table_name = $1 AND table_schema = ANY (current_schemas(false)) ) AS tableexists",
    ),
    true,
  )
  assertStrictEquals(fake.topLevel[0].split("current_schemas(false)").length - 1, 2)
})

Deno.test("a named schema qualifies both the probe and every statement", async () => {
  const fake = createFakeSql({
    answers: [[{ tableexists: false, checksumexists: false }], [{ name: "0001_init" }]],
  })
  const driver = new PostgresMigrationDriver({ sql: fake.sql, schema: "tenant_1" })

  await driver.createHistoryTable()
  await driver.appliedMigrations()
  await driver.applyWithoutTransaction(migration({ withoutTransaction: true }))

  assertEquals(fake.topLevel, [
    "SELECT exists ( SELECT FROM information_schema.tables WHERE table_name = $1 AND " +
    "table_schema = $2 ) AS tableexists, exists ( SELECT FROM information_schema.columns " +
    "WHERE table_name = $3 AND column_name = 'checksum' AND table_schema = $4 ) AS " +
    "checksumexists",
    `CREATE TABLE "tenant_1"."migrations" ( id SERIAL PRIMARY KEY, name TEXT NOT NULL ` +
    `UNIQUE, checksum TEXT, created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP )`,
    `SELECT name, checksum FROM "tenant_1"."migrations" ORDER BY id`,
    "CREATE TABLE users (id SERIAL PRIMARY KEY)",
    `INSERT INTO "tenant_1"."migrations" (name, checksum) VALUES ($1, $2)`,
  ])
})

Deno.test("createHistoryTable honours a custom table name", async () => {
  const fake = createFakeSql({ answers: [[{ tableexists: false, checksumexists: false }]] })
  await new PostgresMigrationDriver({ sql: fake.sql, table: "schema_migrations" })
    .createHistoryTable()

  // The existence probe binds the name as a value; the `CREATE` splices it as an identifier.
  assertEquals(fake.topLevel[0], SEARCH_PATH_PROBE)
  assertStrictEquals(fake.topLevel[1].startsWith(`CREATE TABLE "schema_migrations" (`), true)
})

/**
 * `postgres@4.2.0`'s `fromCamel` (`src/types.js:521`), the half of `postgres.camel` that
 * `transform.column.to` carries. Reproduced here rather than imported, so these tests do
 * not depend on the driver's internals staying named the way they are today.
 */
const decamelize = (identifier: string): string =>
  identifier.replace(/([A-Z])/g, "_$1").toLowerCase()

Deno.test("the constructor refuses a table name the transform would rewrite, before any SQL runs", () => {
  const fake = createFakeSql({ columnTransformTo: decamelize })

  const error = assertThrows(
    () => new PostgresMigrationDriver({ sql: fake.sql, table: "x_MixedHist" }),
    PostgresIdentifierTransformError,
  )
  assertEquals(error.kind, "table")
  assertEquals(error.identifier, "x_MixedHist")
  assertEquals(error.rewrittenTo, "x__mixed_hist")
  assertEquals(fake.topLevel, [])
  assertEquals(fake.reserved, [])
})

Deno.test("the constructor refuses a schema name the transform would rewrite, before any SQL runs", () => {
  const fake = createFakeSql({ columnTransformTo: decamelize })

  const error = assertThrows(
    () => new PostgresMigrationDriver({ sql: fake.sql, schema: "UserProfile" }),
    PostgresIdentifierTransformError,
  )
  assertEquals(error.kind, "schema")
  assertEquals(error.identifier, "UserProfile")
  assertEquals(error.rewrittenTo, "_user_profile")
  assertEquals(fake.topLevel, [])
})

Deno.test("the constructor accepts a table and schema name the transform leaves unchanged", () => {
  const fake = createFakeSql({ columnTransformTo: decamelize })
  // Does not throw: lower-case with underscores is exactly what `decamelize` gives back.
  new PostgresMigrationDriver({ sql: fake.sql, table: "migrations", schema: "tenant_1" })
})

Deno.test("appliedMigrations reads the recorded rows in id order", async () => {
  const fake = createFakeSql({
    answers: [[{ name: "0001_init", checksum: "abc" }, { name: "0002_index", checksum: null }]],
  })
  const rows = await new PostgresMigrationDriver({ sql: fake.sql }).appliedMigrations()

  assertEquals(rows, [
    { name: "0001_init", checksum: "abc" },
    { name: "0002_index", checksum: null },
  ])
  assertEquals(fake.topLevel, [`SELECT name, checksum FROM "migrations" ORDER BY id`])
})

Deno.test("appliedMigrations throws a named, clear error on a row that is not two columns", async () => {
  // A row this shape only happens if something reshaped it after `.values()` built it — a
  // `transform.row.from` that restructures the row, most plausibly. Before this check
  // existed, a wrong-length row was read positionally anyway: index 0 and 1 held whatever
  // landed there, not necessarily `name` and `checksum`, and the caller got silently wrong
  // data instead of a diagnosable failure.
  const fake = createFakeSql({
    answers: [[{ name: "0001_init", checksum: "abc", extra: "unexpected" }]],
  })

  const thrown = await assertRejects(
    () => new PostgresMigrationDriver({ sql: fake.sql }).appliedMigrations(),
    PostgresUnexpectedRowError,
  )
  assertStrictEquals(thrown.message.includes("appliedMigrations"), true)
  assertStrictEquals(thrown.message.includes("3"), true)
})

Deno.test("the lock, the run and the unlock all go through the reserved connection", async () => {
  // The lock is a *session* lock, so it has to be taken on the session the migrations run
  // on. Sending it through the pool instead protects a session the run never touches, and
  // that is exactly what a fake recording every handle into one list could not see.
  const fake = createFakeSql({ answers: [[{ tableexists: true, checksumexists: false }]] })
  const driver = new PostgresMigrationDriver({ sql: fake.sql })

  const inside = await driver.withLock(async () => {
    await driver.createHistoryTable()
    return "ran"
  })

  assertStrictEquals(inside, "ran")
  assertEquals(fake.connections(), { reserves: 1, releases: 1 })
  assertEquals(fake.reserved, [
    RESOLVED_SCHEMA_PROBE,
    "SHOW search_path",
    "SELECT pg_try_advisory_lock($1) AS locked",
    SEARCH_PATH_PROBE,
    `ALTER TABLE "migrations" ADD COLUMN IF NOT EXISTS checksum TEXT`,
    ...SESSION_CLEANUP,
  ])
  // Nothing goes through the pool.
  assertEquals(fake.topLevel, [])
})

Deno.test("withLock unlocks and releases the connection when the run throws", async () => {
  const fake = createFakeSql()
  const driver = new PostgresMigrationDriver({ sql: fake.sql })

  await assertRejects(
    () => driver.withLock(() => Promise.reject(new Error("the run failed"))),
    Error,
    "the run failed",
  )

  assertEquals(fake.reserved, [
    RESOLVED_SCHEMA_PROBE,
    "SHOW search_path",
    "SELECT pg_try_advisory_lock($1) AS locked",
    ...SESSION_CLEANUP,
  ])
  assertEquals(fake.topLevel, [])
  assertEquals(fake.connections(), { reserves: 1, releases: 1 })
})

Deno.test("a runner that cannot take the lock within the bound fails by name", async () => {
  // `pg_advisory_lock` waits for ever, so one stuck runner stopped every other
  // instance from starting and the deployment hung with nothing in the log. The bound is
  // measured against the time spent waiting *between* attempts, so this test injects a
  // delay that returns at once and never sleeps.
  const waits: number[] = []
  const fake = createFakeSql({ lockRefusals: Infinity })
  const driver = new PostgresMigrationDriver({
    sql: fake.sql,
    lockWaitMs: 500,
    lockRetryMs: 200,
    delay: (milliseconds) => {
      waits.push(milliseconds)
      return Promise.resolve()
    },
  })

  let ran = false
  const error = await assertRejects(
    () =>
      driver.withLock(() => {
        ran = true
        return Promise.resolve()
      }),
    PostgresMigrationLockError,
    "500ms",
  )

  assertStrictEquals(error.lockWaitMs, 500)
  // Nothing was applied: the run never started.
  assertStrictEquals(ran, false)
  // 200 + 200 + 100 spends exactly the bound, and the fourth refusal is the one that gives
  // up — so four attempts and three waits.
  assertEquals(waits, [200, 200, 100])
  assertStrictEquals(fake.lockAttempts(), 4)
  // The connection is handed back and no lock is left behind: nothing was taken, so there
  // is nothing to unlock.
  assertEquals(fake.connections(), { reserves: 1, releases: 1 })
  assertEquals(fake.reserved, [
    RESOLVED_SCHEMA_PROBE,
    "SHOW search_path",
    ...Array.from({ length: 4 }, () => "SELECT pg_try_advisory_lock($1) AS locked"),
  ])
})

Deno.test("a lock bound of zero gives up on the first refusal without waiting", async () => {
  const fake = createFakeSql({ lockRefusals: Infinity })
  const driver = new PostgresMigrationDriver({
    sql: fake.sql,
    lockWaitMs: 0,
    delay: () => Promise.reject(new Error("the bound of zero must not wait")),
  })

  await assertRejects(() => driver.withLock(() => Promise.resolve()), PostgresMigrationLockError)
  assertStrictEquals(fake.lockAttempts(), 1)
})

Deno.test("a runner that takes the lock on a later attempt runs normally", async () => {
  // The other half of the bound: waiting is still what a second instance does, and it is
  // only giving up that is new.
  const fake = createFakeSql({ lockRefusals: 2 })
  const driver = new PostgresMigrationDriver({
    sql: fake.sql,
    lockWaitMs: 1_000,
    lockRetryMs: 10,
    delay: () => Promise.resolve(),
  })

  assertStrictEquals(await driver.withLock(() => Promise.resolve("ran")), "ran")
  assertStrictEquals(fake.lockAttempts(), 3)
  assertEquals(fake.reserved.slice(-3), SESSION_CLEANUP)
})

Deno.test("a second run on the same driver object is refused instead of deadlocking", async () => {
  // `withLock` points this instance at the connection it
  // reserved, so a second run on the same object sent its statements down the first run's
  // connection: both held an advisory lock, the winner queued behind the loser, and the
  // process hung until it was killed.
  const fake = createFakeSql()
  const driver = new PostgresMigrationDriver({ sql: fake.sql })

  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const first = driver.withLock(() => held)

  await assertRejects(
    () => driver.withLock(() => Promise.resolve()),
    PostgresMigrationRunInProgressError,
    "already running a migration",
  )

  release()
  await first
  // One reservation, one release: the refused run touched no connection at all.
  assertEquals(fake.connections(), { reserves: 1, releases: 1 })

  // And the guard is not sticky — the object works again once the first run is over.
  assertStrictEquals(await driver.withLock(() => Promise.resolve("again")), "again")
})

Deno.test("the advisory lock key follows the resolved table and does not drift", async () => {
  // Two deployments sharing a server must lock each other out exactly when they reach the
  // same history table, however each of them spelled it — and the key has to be the same
  // value in every process and every release, or an instance running the old code and one
  // running the new code would lock different things and race each other anyway.
  const keyFor = async (
    options: { table?: string; schema?: string; currentSchema?: string },
  ): Promise<bigint> => {
    const { currentSchema, ...driverOptions } = options
    const fake = createFakeSql(currentSchema === undefined ? {} : { currentSchema })
    await new PostgresMigrationDriver({ sql: fake.sql, ...driverOptions })
      .withLock(() => Promise.resolve())
    return fake.boundValues.find((value) => typeof value === "bigint") as bigint
  }

  const plain = await keyFor({})
  assertStrictEquals(typeof plain, "bigint")
  assertStrictEquals(plain, await keyFor({}))
  assertStrictEquals(plain, PINNED_LOCK_KEY)
  // The one that matters: naming the schema the search path would have resolved to takes
  // the same key. Deriving it from the spelling alone gave these two different keys, and
  // they ran at the same time.
  assertStrictEquals(plain, await keyFor({ schema: "public" }))
  assertStrictEquals(plain === await keyFor({ table: "other" }), false)
  assertStrictEquals(plain === await keyFor({ schema: "tenant_1" }), false)
  assertStrictEquals(plain === await keyFor({ currentSchema: "tenant_1" }), false)
})

Deno.test("the resolution probe quotes the table name before looking it up", async () => {
  // `to_regclass` parses its argument as SQL text, so a bare `Hist` is folded to `hist`
  // and found nowhere, while every other statement in this driver spells the name exactly
  // as given. The key then fell back to `current_schema()`, and a driver naming the schema
  // and a driver reaching the same table through its search path took two keys, held both
  // locks at once, and ran a `.no_transaction` body twice.
  const fake = createFakeSql()
  await new PostgresMigrationDriver({ sql: fake.sql, table: "Hist" })
    .withLock(() => Promise.resolve())

  assertStrictEquals(fake.reserved[0].includes("to_regclass(quote_ident($1))"), true)
  // The name is bound, not spliced, so quoting is the server's job and injection is not
  // a question here.
  assertEquals(fake.boundValues[0], "Hist")
})

Deno.test("withLock rejects a non-text search path before locking and releases", async () => {
  const fake = createFakeSql({ searchPath: 42 })
  const driver = new PostgresMigrationDriver({ sql: fake.sql })
  await assertRejects(
    () => driver.withLock(() => Promise.resolve()),
    PostgresUnexpectedRowError,
    "SHOW search_path",
  )
  assertStrictEquals(fake.lockAttempts(), 0)
  assertEquals(fake.connections(), { reserves: 1, releases: 1 })
})

Deno.test("withLock refuses an empty resolved schema instead of locking on `.table`", async () => {
  const fake = createFakeSql({ currentSchema: "" })
  await assertRejects(
    () => new PostgresMigrationDriver({ sql: fake.sql }).withLock(() => Promise.resolve()),
    PostgresUnexpectedRowError,
    "resolvedTableRef",
  )
  assertStrictEquals(fake.boundValues.some((value) => typeof value === "bigint"), false)
})

Deno.test("applyInTransaction runs the body and the history insert in one transaction", async () => {
  const fake = createFakeSql()
  await new PostgresMigrationDriver({ sql: fake.sql }).applyInTransaction(migration())

  assertEquals(fake.topLevel, ["BEGIN", "COMMIT"])
  assertEquals(fake.inner, [
    "CREATE TABLE users (id SERIAL PRIMARY KEY)",
    `INSERT INTO "migrations" (name, checksum) VALUES ($1, $2)`,
  ])
})

Deno.test("inside the lock the transaction is sent as statements on the pinned connection", async () => {
  // `postgres@4.2.0` puts `begin` on the pool and on a transaction handle (a savepoint), never
  // on a reserved connection, so the one `withLock` pins has none and the transaction has to
  // be sent as statements. That is safe here because every one of them goes to the one
  // connection the run pinned.
  const fake = createFakeSql()
  const driver = new PostgresMigrationDriver({ sql: fake.sql })

  await driver.withLock(() => driver.applyInTransaction(migration()))

  assertEquals(fake.inner, [])
  assertEquals(fake.topLevel, [])
  assertEquals(fake.reserved, [
    RESOLVED_SCHEMA_PROBE,
    "SHOW search_path",
    "SELECT pg_try_advisory_lock($1) AS locked",
    "BEGIN",
    "CREATE TABLE users (id SERIAL PRIMARY KEY)",
    `INSERT INTO "migrations" (name, checksum) VALUES ($1, $2)`,
    "COMMIT",
    ...SESSION_CLEANUP,
  ])
})

Deno.test("a migration that fails inside the lock is rolled back and never recorded", async () => {
  const fake = createFakeSql({ failOn: "CREATE TABLE broken" })
  const driver = new PostgresMigrationDriver({ sql: fake.sql })

  await assertRejects(
    () =>
      driver.withLock(() =>
        driver.applyInTransaction(
          migration({ sqlText: "CREATE TABLE broken (id INTEGER", name: "0003_broken" }),
        )
      ),
    Error,
    "fake sql rejects",
  )

  assertEquals(fake.topLevel, [])
  assertEquals(fake.reserved, [
    RESOLVED_SCHEMA_PROBE,
    "SHOW search_path",
    "SELECT pg_try_advisory_lock($1) AS locked",
    "BEGIN",
    "CREATE TABLE broken (id INTEGER",
    "ROLLBACK",
    ...SESSION_CLEANUP,
  ])
})

Deno.test("applyWithoutTransaction runs the body and the history insert with no transaction", async () => {
  const fake = createFakeSql()
  await new PostgresMigrationDriver({ sql: fake.sql }).applyWithoutTransaction(
    migration({
      fileName: "0002_index.no_transaction.sql",
      name: "0002_index",
      sqlText: "CREATE INDEX CONCURRENTLY idx_users ON users (id)",
      withoutTransaction: true,
    }),
  )

  assertEquals(fake.inner, [])
  assertEquals(fake.topLevel, [
    "CREATE INDEX CONCURRENTLY idx_users ON users (id)",
    `INSERT INTO "migrations" (name, checksum) VALUES ($1, $2)`,
  ])
})

Deno.test("a failing transactional migration rolls back and never records", async () => {
  const fake = createFakeSql({ failOn: "CREATE TABLE broken" })
  const driver = new PostgresMigrationDriver({ sql: fake.sql })

  let message = ""
  try {
    await driver.applyInTransaction(
      migration({ sqlText: "CREATE TABLE broken (id INTEGER", name: "0003_broken" }),
    )
  } catch (error) {
    message = (error as Error).message
  }

  assertStrictEquals(message.includes("fake sql rejects"), true)
  assertEquals(fake.topLevel, ["BEGIN", "ROLLBACK"])
  assertEquals(fake.inner, ["CREATE TABLE broken (id INTEGER"])
})

Deno.test("DEFAULT_MIGRATIONS_TABLE is the template's own table name", () => {
  assertStrictEquals(DEFAULT_MIGRATIONS_TABLE, "migrations")
})

Deno.test("DEFAULT_STATEMENT_LOCK_RETRY_MS is one second", () => {
  assertStrictEquals(DEFAULT_STATEMENT_LOCK_RETRY_MS, 1_000)
})

function lockNotAvailableError(): Error & { code: string } {
  return Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" })
}

Deno.test("the constructor rejects invalid statementLockTimeoutMs values", () => {
  const fake = createFakeSql()
  for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assertThrows(
      () => new PostgresMigrationDriver({ sql: fake.sql, statementLockTimeoutMs: value }),
      RangeError,
      "statementLockTimeoutMs",
    )
  }
})

Deno.test("the constructor rejects invalid retries and retry delay values", () => {
  const fake = createFakeSql()
  for (const value of [-1, 1.5, Number.NaN]) {
    assertThrows(
      () => new PostgresMigrationDriver({ sql: fake.sql, statementLockRetries: value }),
      RangeError,
      "statementLockRetries",
    )
  }
  for (const value of [0, -5, Number.POSITIVE_INFINITY]) {
    assertThrows(
      () => new PostgresMigrationDriver({ sql: fake.sql, statementLockRetryMs: value }),
      RangeError,
      "statementLockRetryMs",
    )
  }
})

Deno.test("applyInTransaction sets transaction-local lock_timeout when unpinned", async () => {
  const fake = createFakeSql()
  await new PostgresMigrationDriver({ sql: fake.sql, statementLockTimeoutMs: 250 })
    .applyInTransaction(migration())

  assertEquals(fake.topLevel, ["BEGIN", "COMMIT"])
  assertEquals(fake.inner, [
    "SELECT pg_catalog.set_config('lock_timeout', $1, true)",
    "CREATE TABLE users (id SERIAL PRIMARY KEY)",
    `INSERT INTO "migrations" (name, checksum) VALUES ($1, $2)`,
  ])
  assertStrictEquals(fake.boundValues[0], "250ms")
})

Deno.test("applyInTransaction sets transaction-local lock_timeout when pinned", async () => {
  const fake = createFakeSql()
  const driver = new PostgresMigrationDriver({ sql: fake.sql, statementLockTimeoutMs: 250 })

  await driver.withLock(() => driver.applyInTransaction(migration()))

  assertEquals(fake.inner, [])
  assertEquals(fake.topLevel, [])
  assertEquals(fake.reserved, [
    RESOLVED_SCHEMA_PROBE,
    "SHOW search_path",
    "SELECT pg_try_advisory_lock($1) AS locked",
    "BEGIN",
    "SELECT pg_catalog.set_config('lock_timeout', $1, true)",
    "CREATE TABLE users (id SERIAL PRIMARY KEY)",
    `INSERT INTO "migrations" (name, checksum) VALUES ($1, $2)`,
    "COMMIT",
    ...SESSION_CLEANUP,
  ])
  assertStrictEquals(fake.boundValues.includes("250ms"), true)
})

Deno.test("applyInTransaction retries on 55P03 after delay and succeeds", async () => {
  const waits: number[] = []
  const fake = createFakeSql({
    failOn: "ALTER TABLE users",
    failWithError: lockNotAvailableError(),
    failTimes: 2,
  })
  const driver = new PostgresMigrationDriver({
    sql: fake.sql,
    statementLockTimeoutMs: 50,
    statementLockRetries: 2,
    statementLockRetryMs: 120,
    delay: (ms) => {
      waits.push(ms)
      return Promise.resolve()
    },
  })

  await driver.applyInTransaction(
    migration({ name: "0002_alter", sqlText: "ALTER TABLE users ADD COLUMN bio TEXT" }),
  )

  assertEquals(waits, [120, 120])
  assertEquals(fake.topLevel, ["BEGIN", "ROLLBACK", "BEGIN", "ROLLBACK", "BEGIN", "COMMIT"])
})

Deno.test("applyInTransaction throws PostgresMigrationLockTimeoutError after retries", async () => {
  const cause = lockNotAvailableError()
  for (const retries of [0, 2]) {
    const waits: number[] = []
    const fake = createFakeSql({
      failOn: "ALTER TABLE users",
      failWithError: cause,
    })
    const driver = new PostgresMigrationDriver({
      sql: fake.sql,
      statementLockTimeoutMs: 75,
      statementLockRetries: retries,
      statementLockRetryMs: 40,
      delay: (ms) => {
        waits.push(ms)
        return Promise.resolve()
      },
    })

    const error = await assertRejects(
      () =>
        driver.applyInTransaction(
          migration({ name: "0002_alter", sqlText: "ALTER TABLE users ADD COLUMN bio TEXT" }),
        ),
      PostgresMigrationLockTimeoutError,
      "0002_alter",
    )

    assertStrictEquals(error.migration, "0002_alter")
    assertStrictEquals(error.lockTimeoutMs, 75)
    assertStrictEquals(error.attempts, retries + 1)
    assertStrictEquals(error.cause, cause)
    assertStrictEquals(error.message.includes("pg_locks"), true)
    assertStrictEquals(error.message.includes("pg_stat_activity"), true)
    assertEquals(waits, Array.from({ length: retries }, () => 40))
  }
})

Deno.test("applyInTransaction does not retry non-55P03 errors", async () => {
  const waits: number[] = []
  const cause = Object.assign(new Error("syntax error"), { code: "42601" })
  const fake = createFakeSql({
    failOn: "ALTER TABLE users",
    failWithError: cause,
  })
  const driver = new PostgresMigrationDriver({
    sql: fake.sql,
    statementLockTimeoutMs: 50,
    statementLockRetries: 3,
    statementLockRetryMs: 10,
    delay: (ms) => {
      waits.push(ms)
      return Promise.resolve()
    },
  })

  const thrown = await assertRejects(
    () =>
      driver.applyInTransaction(
        migration({ name: "0002_bad", sqlText: "ALTER TABLE users BAD" }),
      ),
    Error,
    "syntax error",
  )

  assertStrictEquals(thrown, cause)
  assertEquals(waits, [])
  assertEquals(fake.topLevel, ["BEGIN", "ROLLBACK"])
})

Deno.test("applyWithoutTransaction sets and restores lock_timeout pinned and not", async () => {
  const noTxMigration = migration({
    fileName: "0002_index.no_transaction.sql",
    name: "0002_index",
    sqlText: "CREATE INDEX CONCURRENTLY idx_users ON users (id)",
    withoutTransaction: true,
  })

  const unpinned = createFakeSql({ lockTimeout: "5s" })
  await new PostgresMigrationDriver({ sql: unpinned.sql, statementLockTimeoutMs: 100 })
    .applyWithoutTransaction(noTxMigration)

  assertEquals(unpinned.connections(), { reserves: 1, releases: 1 })
  assertEquals(unpinned.topLevel, [])
  assertEquals(unpinned.reserved, [
    "SHOW lock_timeout",
    "SELECT pg_catalog.set_config('lock_timeout', $1, false)",
    "CREATE INDEX CONCURRENTLY idx_users ON users (id)",
    `INSERT INTO "migrations" (name, checksum) VALUES ($1, $2)`,
    "SELECT pg_catalog.set_config('lock_timeout', $1, false)",
  ])
  assertEquals(unpinned.boundValues, ["100ms", "0002_index", noTxMigration.checksum, "5s"])

  const pinned = createFakeSql({ lockTimeout: "2s" })
  const driver = new PostgresMigrationDriver({ sql: pinned.sql, statementLockTimeoutMs: 100 })
  await driver.withLock(() => driver.applyWithoutTransaction(noTxMigration))

  assertEquals(pinned.connections(), { reserves: 1, releases: 1 })
  assertEquals(pinned.topLevel, [])
  assertEquals(pinned.reserved, [
    RESOLVED_SCHEMA_PROBE,
    "SHOW search_path",
    "SELECT pg_try_advisory_lock($1) AS locked",
    "SHOW lock_timeout",
    "SELECT pg_catalog.set_config('lock_timeout', $1, false)",
    "CREATE INDEX CONCURRENTLY idx_users ON users (id)",
    `INSERT INTO "migrations" (name, checksum) VALUES ($1, $2)`,
    "SELECT pg_catalog.set_config('lock_timeout', $1, false)",
    ...SESSION_CLEANUP,
  ])
  assertStrictEquals(pinned.boundValues.includes("100ms"), true)
  assertStrictEquals(pinned.boundValues.includes("2s"), true)
})

Deno.test("applyWithoutTransaction restores lock_timeout and fails on 55P03", async () => {
  const waits: number[] = []
  const cause = lockNotAvailableError()
  const fake = createFakeSql({
    lockTimeout: "3s",
    failOn: "CREATE INDEX CONCURRENTLY",
    failWithError: cause,
  })
  const driver = new PostgresMigrationDriver({
    sql: fake.sql,
    statementLockTimeoutMs: 80,
    statementLockRetries: 4,
    statementLockRetryMs: 10,
    delay: (ms) => {
      waits.push(ms)
      return Promise.resolve()
    },
  })

  const error = await assertRejects(
    () =>
      driver.applyWithoutTransaction(
        migration({
          fileName: "0002_index.no_transaction.sql",
          name: "0002_index",
          sqlText: "CREATE INDEX CONCURRENTLY idx_users ON users (id)",
          withoutTransaction: true,
        }),
      ),
    PostgresMigrationLockTimeoutError,
    "0002_index",
  )

  assertStrictEquals(error.migration, "0002_index")
  assertStrictEquals(error.lockTimeoutMs, 80)
  assertStrictEquals(error.attempts, 1)
  assertStrictEquals(error.cause, cause)
  assertEquals(waits, [])
  assertEquals(fake.connections(), { reserves: 1, releases: 1 })
  assertEquals(fake.reserved, [
    "SHOW lock_timeout",
    "SELECT pg_catalog.set_config('lock_timeout', $1, false)",
    "CREATE INDEX CONCURRENTLY idx_users ON users (id)",
    "SELECT pg_catalog.set_config('lock_timeout', $1, false)",
  ])
  assertEquals(fake.boundValues, ["80ms", "3s"])
})

Deno.test("applyWithoutTransaction restores lock_timeout on non-55P03 errors", async () => {
  const cause = Object.assign(new Error("duplicate index"), { code: "42P07" })
  const fake = createFakeSql({
    lockTimeout: "4s",
    failOn: "CREATE INDEX CONCURRENTLY",
    failWithError: cause,
  })
  const driver = new PostgresMigrationDriver({ sql: fake.sql, statementLockTimeoutMs: 80 })

  const thrown = await assertRejects(
    () =>
      driver.applyWithoutTransaction(
        migration({
          fileName: "0002_index.no_transaction.sql",
          name: "0002_index",
          sqlText: "CREATE INDEX CONCURRENTLY idx_users ON users (id)",
          withoutTransaction: true,
        }),
      ),
    Error,
    "duplicate index",
  )

  assertStrictEquals(thrown, cause)
  assertEquals(fake.connections(), { reserves: 1, releases: 1 })
  assertEquals(fake.reserved, [
    "SHOW lock_timeout",
    "SELECT pg_catalog.set_config('lock_timeout', $1, false)",
    "CREATE INDEX CONCURRENTLY idx_users ON users (id)",
    "SELECT pg_catalog.set_config('lock_timeout', $1, false)",
  ])
  assertEquals(fake.boundValues, ["80ms", "4s"])
})

/** A `test` environment: one of the values the guard admits without the flag. */
const SAFE_ENVIRONMENT = { [ENV_NAME]: "test" }

Deno.test("purgeDatabase refuses every environment it does not recognise", async () => {
  // The guard used to compare against the single literal "prod", so each of these
  // dropped the database: the ones that spell production differently, and the deployment
  // that sets no ENV at all.
  // The last four are the ones a substring comparison would let through: each contains
  // a safe name inside a name that is not safe. `production-test` is the shape that
  // matters — a production environment whose name happens to end in `test`.
  const unsafe = [
    "prod",
    "production",
    "PROD",
    "Prod",
    "prod ",
    "staging",
    "preview",
    "",
    "testing",
    "production-test",
    "dev-prod",
    "prod-ci",
  ]
  for (const value of unsafe) {
    const fake = createFakeSql({ answers: [[{ tablename: "users" }]] })
    const result = await purgeDatabase({ sql: fake.sql, environment: { [ENV_NAME]: value } })

    assertEquals(result, { dropped: [], refused: true })
    // Refused before the listing query, so nothing is even read.
    assertEquals(fake.topLevel, [])
  }
})

Deno.test("purgeDatabase refuses when ENV is unset and when no environment is given", async () => {
  const unset = createFakeSql({ answers: [[{ tablename: "users" }]] })
  assertEquals(await purgeDatabase({ sql: unset.sql, environment: {} }), {
    dropped: [],
    refused: true,
  })
  assertEquals(unset.topLevel, [])

  const missing = createFakeSql({ answers: [[{ tablename: "users" }]] })
  assertEquals(await purgeDatabase({ sql: missing.sql }), { dropped: [], refused: true })
  assertEquals(missing.topLevel, [])
})

Deno.test("purgeDatabase runs for each safe environment, spelled loosely", async () => {
  for (const value of [...SAFE_ENV_VALUES, " Dev ", "TEST", "CI"]) {
    const fake = createFakeSql({ answers: [[{ tablename: "users" }]] })
    const result = await purgeDatabase({ sql: fake.sql, environment: { [ENV_NAME]: value } })

    assertEquals(result, { dropped: ["users"], refused: false })
  }
})

Deno.test("SAFE_ENV_VALUES cannot be extended at runtime", () => {
  // `readonly` is a compile-time claim and nothing more. A consumer that casts the array
  // and pushes onto it used to arm the purge for that environment in every module that
  // had imported it, for the rest of the process.
  assertThrows(() => (SAFE_ENV_VALUES as string[]).push("production"), TypeError)
  assertThrows(() => ((SAFE_ENV_VALUES as string[])[0] = "production"), TypeError)
  assertEquals(SAFE_ENV_VALUES, ["dev", "development", "local", "test", "ci"])
})

Deno.test("purgeDatabase is not armed by an argument that is not the flag", async () => {
  // The override is one exact argument. A command line that carries anything at all —
  // a `--dry-run`, a file path, the script's own name — must not count as asking for a
  // production purge.
  for (const args of [["--dry-run"], ["--PROD"], ["--prod=yes"], [" --prod"], ["purge.ts"]]) {
    const fake = createFakeSql({ answers: [[{ tablename: "users" }]] })
    const result = await purgeDatabase({
      sql: fake.sql,
      environment: { [ENV_NAME]: "production" },
      args,
    })

    assertEquals(result, { dropped: [], refused: true })
    assertEquals(fake.topLevel, [])
  }
})

Deno.test("purgeDatabase proceeds in an unsafe environment when --prod is passed", async () => {
  const fake = createFakeSql({ answers: [[{ tablename: "users" }]] })
  const result = await purgeDatabase({
    sql: fake.sql,
    environment: { [ENV_NAME]: "production" },
    args: [PROD_FLAG],
  })

  assertEquals(result, { dropped: ["users"], refused: false })
})

Deno.test("purgeDatabase drops every base table, schema-qualified and CASCADE", async () => {
  const fake = createFakeSql({
    answers: [[{ tablename: "users" }, { tablename: "sessions" }, { tablename: "migrations" }]],
  })
  const result = await purgeDatabase({ sql: fake.sql, environment: SAFE_ENVIRONMENT })

  assertEquals(result, { dropped: ["users", "sessions", "migrations"], refused: false })
  assertEquals(fake.topLevel, [
    "SELECT table_name AS tablename FROM information_schema.tables WHERE table_schema = $1 AND " +
    "table_type = 'BASE TABLE'",
    `DROP TABLE IF EXISTS "public"."users" CASCADE`,
    `DROP TABLE IF EXISTS "public"."sessions" CASCADE`,
    `DROP TABLE IF EXISTS "public"."migrations" CASCADE`,
  ])
})

Deno.test("purgeDatabase refuses a table name the transform would rewrite, and drops nothing", async () => {
  const fake = createFakeSql({
    answers: [[{ tablename: "plain_one" }, { tablename: "UserProfile" }]],
    columnTransformTo: decamelize,
  })

  const error = await assertRejects(
    () => purgeDatabase({ sql: fake.sql, environment: SAFE_ENVIRONMENT }),
    PostgresIdentifierTransformError,
  )
  assertEquals(error.kind, "table")
  assertEquals(error.identifier, "UserProfile")
  // The listing ran — it is a read, and it is what names the tables to check — but no
  // `DROP` did: every name is checked before the first one runs.
  assertEquals(fake.topLevel.length, 1)
})

Deno.test("purgeDatabase refuses a schema name the transform would rewrite, and drops nothing", async () => {
  const fake = createFakeSql({ answers: [[]], columnTransformTo: decamelize })

  const error = await assertRejects(
    () => purgeDatabase({ sql: fake.sql, schema: "UserProfile", environment: SAFE_ENVIRONMENT }),
    PostgresIdentifierTransformError,
  )
  assertEquals(error.kind, "schema")
  assertEquals(error.identifier, "UserProfile")
})

Deno.test("purgeDatabase reports an empty database without dropping anything", async () => {
  const fake = createFakeSql({ answers: [[]] })
  const result = await purgeDatabase({ sql: fake.sql, environment: SAFE_ENVIRONMENT })

  assertEquals(result, { dropped: [], refused: false })
  assertEquals(fake.topLevel.length, 1)
})

Deno.test("purgeDatabase reads the aliased column, not the bare information_schema name", async () => {
  // The listing is `SELECT table_name AS tablename`, and the code reads `row.tablename`.
  // A fake answers whatever key it is given either way, so this only pins the reading
  // side; whether a real `postgres.camel` client still returns `tablename` unchanged is
  // `postgres-purge.integration.test.ts`'s "against a camelCase client" case — a bare
  // `table_name` would come back as `tableName` under that transform and `row.tablename`
  // would be `undefined`, which is the bug this alias fixes.
  const fake = createFakeSql({ answers: [[{ tablename: "users" }]] })
  const result = await purgeDatabase({ sql: fake.sql, environment: SAFE_ENVIRONMENT })

  assertEquals(result.dropped, ["users"])
})

Deno.test("purgeDatabase drops a custom schema's own tables, not public's", async () => {
  // The listing is answered with a table name, so a DROP is actually issued and can be
  // read. The earlier version of this test answered with no rows, so it asserted the
  // listing and never saw that the DROP dropped an unqualified name — which
  // `search_path` resolves to `public`, a different table that happens to share a name.
  const fake = createFakeSql({ answers: [[{ tablename: "users" }]] })
  const result = await purgeDatabase({
    sql: fake.sql,
    schema: "tenant_1",
    environment: SAFE_ENVIRONMENT,
  })

  assertEquals(result, { dropped: ["users"], refused: false })
  assertEquals(fake.topLevel[0].includes("table_schema = $1"), true)
  assertEquals(fake.topLevel[1], `DROP TABLE IF EXISTS "tenant_1"."users" CASCADE`)
})
