/**
 * The Postgres migration driver against a real server.
 *
 * `postgres-migrate.test.ts` asserts the statements the driver sends. Four of the claims
 * in this module are not about the text but about what the server does with it, and only
 * a real connection answers them:
 *
 *  - two runners started together apply each migration once. Against a fake that is a
 *    call count; against a server it is whether `pg_advisory_lock` on one reserved
 *    connection actually makes the second runner wait;
 *  - a `.no_transaction` migration is the shape the lock has to carry, because its body
 *    and its history row are separate statements and the `UNIQUE` constraint on the name
 *    cannot undo a body that ran twice;
 *  - `ALTER TABLE … ADD COLUMN IF NOT EXISTS checksum` upgrades a history table that was
 *    created before checksums existed, and rows in it read back as `null`;
 *  - a `.no_transaction` migration runs outside any transaction, so the server accepts
 *    `CREATE INDEX CONCURRENTLY`, which it refuses inside a transaction block.
 *
 * Isolation: every test names its own history table and its own migration-made tables
 * from a random suffix and drops them in a `finally`. They live in the connection's
 * default schema, which is what the driver's unqualified form uses, so nothing shared is
 * touched and nothing is truncated.
 */

import { assertEquals, assertRejects, assertStrictEquals, assertThrows } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import postgres from "postgres"
import { postgresSettings, requireReachable, uniqueIdentifier } from "@integration-testing"
import { MigrationEditedError, type MigrationReader, runMigrations } from "./migrate.ts"
import {
  PostgresIdentifierTransformError,
  PostgresMigrationDriver,
  PostgresMigrationLockError,
  PostgresMigrationLockTimeoutError,
  PostgresUnexpectedRowError,
} from "./postgres-migrate.ts"
import { ENV_NAME, purgeDatabase } from "./postgres-purge.ts"
import { createSql } from "./postgres.ts"
import type { Sql } from "./ports.ts"
import { migrationRace } from "./testing/migration-race.ts"

/** A {@link MigrationReader} over a map of file name to SQL text. */
function memoryReader(files: Record<string, string>): MigrationReader {
  return {
    list: () => Promise.resolve(Object.keys(files)),
    readText: (_folder: string, fileName: string) => {
      const text = files[fileName]
      return text === undefined
        ? Promise.reject(new Error(`no such migration: ${fileName}`))
        : Promise.resolve(text)
    },
  }
}

/** Names this run owns, and a client. Everything named here is dropped afterwards. */
interface Run {
  sql: Sql
  /** The history table, unique to this run. */
  table: string
  /** A table the migrations under test create or write to, unique to this run. */
  subject: string
  /** `application_name` of {@link sql}, so this run's backends can be found in the catalogue. */
  applicationName: string
  /** A second client, for looking at the server while the run is going on. */
  observer: Sql
}

/**
 * Open a client, run `body`, and drop both of this run's tables afterwards.
 *
 * `transform` defaults to none — a plain client, column names exactly as Postgres sends
 * them. Passing `postgres.camel` is what the template's own client used
 * (`template/libs/server/db/+index.ts:13`); the "against a camelCase client" tests below
 * pass it to prove the same driver behaviour holds under that transform. Passing `postgres.pascal` is what the "against a
 * postgres.pascal client" tests below use: unlike `postgres.camel`, it rewrites
 * every column name, including the bare lower-case words (`locked`, `tableexists`, …)
 * `postgres.camel` leaves alone.
 */
async function withRun(
  body: (run: Run) => Promise<void>,
  options: { transform?: typeof postgres.camel | typeof postgres.pascal } = {},
): Promise<void> {
  const settings = postgresSettings()
  await requireReachable(settings.address)

  const table = uniqueIdentifier("it_migrations")
  const subject = uniqueIdentifier("it_subject")
  // The default pool size: `withLock` reserves a connection for the run, and a second
  // runner needs one of its own to wait for the lock on.
  const sql = createSql({
    connection: settings.connection,
    applicationName: table,
    transform: options.transform,
  })
  // A separate client, under a name of its own, so a query about the run's backends is
  // never answered about itself.
  const observer = createSql({
    connection: settings.connection,
    max: 1,
    applicationName: `${table}_observer`,
  })
  try {
    await sql`SET client_min_messages = warning`
    await body({ sql, table, subject, applicationName: table, observer })
  } finally {
    await sql`DROP TABLE IF EXISTS ${sql(subject)}`
    await sql`DROP TABLE IF EXISTS ${sql(table)}`
    await sql.end()
    await observer.end()
  }
}

/** The backends of `applicationName` that hold a granted advisory lock, right now. */
async function advisoryLockHolders(observer: Sql, applicationName: string): Promise<number[]> {
  const rows = await observer<{ pid: number }[]>`
    SELECT l.pid
    FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
    WHERE l.locktype = 'advisory' AND l.granted AND a.application_name = ${applicationName}
    ORDER BY l.pid
  `
  return rows.map((row) => row.pid)
}

describe("the Postgres migration runner against a real server", () => {
  it("applies each migration once when two runners start together", async () => {
    await withRun(async ({ sql, table, subject }) => {
      await sql`CREATE TABLE ${sql(subject)} (id serial PRIMARY KEY)`
      // A `.no_transaction` migration, because it is the case the UNIQUE constraint on
      // the history name cannot rescue: the body and the history row are two statements,
      // so a doubled body is a doubled row in this table and no error anywhere.
      const race = migrationRace({
        "0001_bump.no_transaction.sql": `INSERT INTO ${subject} DEFAULT VALUES`,
      }, 2)
      const options = { folder: "/migrations", reader: race.reader }

      const reports = await Promise.all([
        runMigrations(race.gate(new PostgresMigrationDriver({ sql, table })), options),
        runMigrations(race.gate(new PostgresMigrationDriver({ sql, table })), options),
      ])

      assertEquals(reports.flatMap((report) => report.applied), ["0001_bump"])
      assertEquals(reports.flatMap((report) => report.skipped), ["0001_bump"])
      const rows = await sql<{ id: number }[]>`SELECT id FROM ${sql(subject)} ORDER BY id`
      // Measured on `5c7a40f`: two rows, and one of the two runners then failed on the
      // history table's unique constraint.
      assertStrictEquals(rows.length, 1)
      const history = await new PostgresMigrationDriver({ sql, table }).appliedMigrations()
      assertEquals(history.map((row) => row.name), ["0001_bump"])
    })
  })

  it("holds the lock on the very backend the migrations run on, and lets it go", async () => {
    // The design the lock rests on: a *session* lock protects the session it was taken
    // on, so taking it on a pooled connection while the migrations run on the reserved
    // one protects a session nothing uses. Reading the statements alone cannot see that —
    // the reviewer sent lock and unlock through the pool and every assertion stayed green
    // — so this asks the server which backend holds the lock and which backend is running
    // the migration.
    await withRun(async ({ sql, table, subject, applicationName, observer }) => {
      let holdersDuringRun: number[] = []
      const reader: MigrationReader = {
        list: () => Promise.resolve(["0001_pid.sql"]),
        readText: async () => {
          // Called inside the lock, before the migration is applied.
          holdersDuringRun = await advisoryLockHolders(observer, applicationName)
          return `CREATE TABLE ${subject} (pid integer);
                  INSERT INTO ${subject} (pid) SELECT pg_backend_pid()`
        },
      }

      await runMigrations(new PostgresMigrationDriver({ sql, table }), {
        folder: "/migrations",
        reader,
      })

      const rows = await sql<{ pid: number }[]>`SELECT pid FROM ${sql(subject)}`
      assertStrictEquals(rows.length, 1)
      // One lock, and it is held by the backend the migration's own statement ran on.
      assertEquals(holdersDuringRun, [rows[0].pid])
      // And nothing of this run's is still holding one.
      assertEquals(await advisoryLockHolders(observer, applicationName), [])
    })
  })

  it("gives up by name when another runner holds the lock past the bound", async () => {
    // The lock used to be `pg_advisory_lock`, which waits for ever, so one
    // stuck runner stopped every other instance from starting and the deployment hung with
    // nothing in the log. The holder here is a real backend holding a real advisory lock,
    // which is the part a fake cannot show.
    await withRun(async ({ sql, table, applicationName, observer }) => {
      const holder = new PostgresMigrationDriver({ sql, table })
      const blocked = new PostgresMigrationDriver({
        sql,
        table,
        lockWaitMs: 30,
        lockRetryMs: 10,
        // The bound counts the waits, so an injected delay makes this test finish at the
        // speed of three round trips instead of sleeping through it.
        delay: () => Promise.resolve(),
      })

      let lockTaken: () => void = () => {}
      let releaseHolder: () => void = () => {}
      const granted = new Promise<void>((resolve) => {
        lockTaken = resolve
      })
      const held = new Promise<void>((resolve) => {
        releaseHolder = resolve
      })

      const first = holder.withLock(() => {
        lockTaken()
        return held
      })
      await granted
      assertStrictEquals((await advisoryLockHolders(observer, applicationName)).length, 1)

      await assertRejects(
        () => blocked.withLock(() => Promise.resolve()),
        PostgresMigrationLockError,
        "30ms",
      )

      releaseHolder()
      await first
      // The runner that gave up took no lock, and the holder let its own go.
      assertEquals(await advisoryLockHolders(observer, applicationName), [])
      // And the lock is free again for a runner that comes along afterwards.
      assertStrictEquals(await blocked.withLock(() => Promise.resolve("ran")), "ran")
    })
  })

  it("makes two runners that spell the same table differently wait for each other", async () => {
    // The lock key follows the table as the server resolves it, not as the caller spelled
    // it. Deriving it from the spelling gave a driver with `schema: "public"` and a driver
    // reaching `public.migrations` through its search path two different keys: they ran at
    // the same time, and one crashed inside Postgres's own catalogue.
    await withRun(async ({ sql, table, subject }) => {
      await sql`CREATE TABLE ${sql(subject)} (id serial PRIMARY KEY)`
      const race = migrationRace({
        "0001_bump.no_transaction.sql": `INSERT INTO ${subject} DEFAULT VALUES`,
      }, 2)
      const options = { folder: "/migrations", reader: race.reader }

      const reports = await Promise.all([
        runMigrations(race.gate(new PostgresMigrationDriver({ sql, table })), options),
        runMigrations(
          race.gate(new PostgresMigrationDriver({ sql, table, schema: "public" })),
          options,
        ),
      ])

      assertEquals(reports.flatMap((report) => report.applied), ["0001_bump"])
      assertEquals(reports.flatMap((report) => report.skipped), ["0001_bump"])
      const rows = await sql<{ id: number }[]>`SELECT id FROM ${sql(subject)}`
      assertStrictEquals(rows.length, 1)
    })
  })

  it("does the same for a history table whose name needs quoting", async () => {
    // `to_regclass` parses its argument as SQL text, so a mixed-case name was folded and
    // found nowhere, and the key fell back to `current_schema()` — which here is a schema
    // the table is *not* in. Measured on the round 2 head, three rounds out of three: two
    // keys, both locks held at once, and the `.no_transaction` body ran twice.
    const settings = postgresSettings()
    await requireReachable(settings.address)

    const other = uniqueIdentifier("it_other")
    const table = `${uniqueIdentifier("it")}_MixedHist`
    const subject = uniqueIdentifier("it_subject")
    // `search_path` is a connection setting, and `withLock` reserves a connection of its
    // own, so it goes in the startup parameters rather than a `SET` on one session. Its
    // first schema is deliberately not the one the history table lives in.
    const sql = postgres({
      host: settings.connection.host,
      port: settings.connection.port,
      user: settings.connection.user,
      pass: settings.connection.password,
      db: settings.connection.database,
      connection: { application_name: table, search_path: `${other},public` },
    }) as unknown as Sql

    try {
      await sql`SET client_min_messages = warning`
      await sql`CREATE SCHEMA ${sql(other)}`
      await sql`CREATE TABLE public.${sql(subject)} (id serial PRIMARY KEY)`
      // The history table exists before the race and lives in `public`, so there is
      // something for the resolution to find.
      await new PostgresMigrationDriver({ sql, table, schema: "public" }).createHistoryTable()

      const race = migrationRace({
        "0001_bump.no_transaction.sql": `INSERT INTO public.${subject} DEFAULT VALUES`,
      }, 2)
      const options = { folder: "/migrations", reader: race.reader }

      const reports = await Promise.all([
        // Reaches `public.<table>` through the search path, whose first schema is `other`.
        runMigrations(race.gate(new PostgresMigrationDriver({ sql, table })), options),
        runMigrations(
          race.gate(new PostgresMigrationDriver({ sql, table, schema: "public" })),
          options,
        ),
      ])

      assertEquals(reports.flatMap((report) => report.applied), ["0001_bump"])
      assertEquals(reports.flatMap((report) => report.skipped), ["0001_bump"])
      const rows = await sql<{ id: number }[]>`SELECT id FROM public.${sql(subject)}`
      assertStrictEquals(rows.length, 1)
    } finally {
      await sql`DROP TABLE IF EXISTS public.${sql(subject)}`
      await sql`DROP TABLE IF EXISTS public.${sql(table)}`
      await sql`DROP SCHEMA IF EXISTS ${sql(other)} CASCADE`
      await sql.end()
    }
  })

  it("refuses to run when an applied migration's file changed afterwards", async () => {
    await withRun(async ({ sql, table, subject }) => {
      const driver = () => new PostgresMigrationDriver({ sql, table })
      const applied = `CREATE TABLE ${subject} (id integer PRIMARY KEY)`
      await runMigrations(driver(), {
        folder: "/migrations",
        reader: memoryReader({ "0001_init.sql": applied }),
      })

      await assertRejects(
        () =>
          runMigrations(driver(), {
            folder: "/migrations",
            reader: memoryReader({ "0001_init.sql": `${applied} -- one more column, later` }),
          }),
        MigrationEditedError,
        "0001_init",
      )

      // Unchanged again, and the run goes through: the check is about the body, not
      // about having ever seen a mismatch.
      const report = await runMigrations(driver(), {
        folder: "/migrations",
        reader: memoryReader({ "0001_init.sql": applied }),
      })
      assertEquals(report, { applied: [], skipped: ["0001_init"], missing: [] })
    })
  })

  it("adds the checksum column to a history table created without one", async () => {
    await withRun(async ({ sql, table, subject }) => {
      // The shape this driver created before checksums existed, `VARCHAR(100)` included.
      await sql`
        CREATE TABLE ${sql(table)} (
          id         SERIAL PRIMARY KEY,
          name       VARCHAR(100) NOT NULL UNIQUE,
          created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `
      await sql`INSERT INTO ${sql(table)} (name) VALUES (${"0001_init"})`

      const report = await runMigrations(new PostgresMigrationDriver({ sql, table }), {
        folder: "/migrations",
        reader: memoryReader({
          // Edited since it was applied, and skipped all the same: the row carries no
          // checksum, so there is nothing to compare it with.
          "0001_init.sql": "SELECT 'this is not what ran'",
          "0002_add.sql": `CREATE TABLE ${subject} (id integer PRIMARY KEY)`,
        }),
      })

      assertEquals(report, { applied: ["0002_add"], skipped: ["0001_init"], missing: [] })
      const history = await new PostgresMigrationDriver({ sql, table }).appliedMigrations()
      assertEquals(history.map((row) => row.name), ["0001_init", "0002_add"])
      assertStrictEquals(history[0].checksum, null)
      assertStrictEquals(history[1].checksum?.length, 64)
    })
  })

  it("applies a CREATE INDEX CONCURRENTLY migration outside a transaction", async () => {
    await withRun(async ({ sql, table, subject }) => {
      await sql`CREATE TABLE ${sql(subject)} (id integer PRIMARY KEY, label text)`
      const index = `${subject}_label`
      // The statement `.no_transaction` exists for: Postgres refuses it inside a
      // transaction block, so this fails if the body is ever wrapped in one again.
      const report = await runMigrations(new PostgresMigrationDriver({ sql, table }), {
        folder: "/migrations",
        reader: memoryReader({
          "0001_index.no_transaction.sql":
            `CREATE INDEX CONCURRENTLY ${index} ON ${subject} (label)`,
        }),
      })

      assertEquals(report, { applied: ["0001_index"], skipped: [], missing: [] })
      const indexes = await sql<{ indexname: string }[]>`
        SELECT indexname FROM pg_indexes WHERE tablename = ${subject} AND indexname = ${index}
      `
      assertEquals(indexes.map((row) => row.indexname), [index])
      const history = await new PostgresMigrationDriver({ sql, table }).appliedMigrations()
      assertEquals(history.map((row) => row.name), ["0001_index"])
    })
  })
})

describe("the Postgres migration runner against a camelCase client", () => {
  // This probe's columns were originally aliased to one lower-case word (`tableexists`,
  // `checksumexists`) precisely so a client configured with `transform: postgres.camel`
  // read them the same way a plain client does. Before that alias existed, the probe read
  // `undefined` for both flags on a camelCase client, so `createHistoryTable` treated an
  // existing history table as absent and reissued `CREATE TABLE`, failing every run after
  // the first with `relation "migrations" already exists`, where the
  // template's API container runs migrations on every start. The alias no longer does the
  // work — every probe is read by column position now, which is what also fixed
  // `postgres.pascal` below — but this test still holds and the alias still reads
  // fine under `postgres.camel`, so it stays as a regression test.

  it("skips on the second run instead of failing on relation already exists", async () => {
    await withRun(async ({ sql, table, subject }) => {
      const reader = memoryReader({
        "0001_init.sql": `CREATE TABLE ${subject} (id serial PRIMARY KEY)`,
      })
      const options = { folder: "/migrations", reader }

      const first = await runMigrations(new PostgresMigrationDriver({ sql, table }), options)
      assertEquals(first, { applied: ["0001_init"], skipped: [], missing: [] })

      // Before the fix, this run's `createHistoryTable` saw
      // `tableexists: undefined` and reissued `CREATE TABLE`, which Postgres rejects with
      // `relation "…" already exists` rather than skipping the already-applied migration.
      const second = await runMigrations(new PostgresMigrationDriver({ sql, table }), options)
      assertEquals(second, { applied: [], skipped: ["0001_init"], missing: [] })
    }, { transform: postgres.camel })
  })

  it("takes over a pre-existing history table in the template's shape", async () => {
    await withRun(async ({ sql, table, subject }) => {
      // The shape `template/libs/server/db/migrate.ts:24-30` created, with a row already
      // in it: no `checksum` column, and no `UNIQUE` on `name` either.
      await sql`
        CREATE TABLE ${sql(table)} (
          id         SERIAL PRIMARY KEY,
          name       VARCHAR(100) NOT NULL,
          created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `
      await sql`INSERT INTO ${sql(table)} (name) VALUES (${"0001_init"})`

      const report = await runMigrations(new PostgresMigrationDriver({ sql, table }), {
        folder: "/migrations",
        reader: memoryReader({
          "0001_init.sql": "SELECT 'this is not what ran'",
          "0002_add.sql": `CREATE TABLE ${subject} (id integer PRIMARY KEY)`,
        }),
      })

      assertEquals(report, { applied: ["0002_add"], skipped: ["0001_init"], missing: [] })
      const history = await new PostgresMigrationDriver({ sql, table }).appliedMigrations()
      assertEquals(history.map((row) => row.name), ["0001_init", "0002_add"])
    }, { transform: postgres.camel })
  })

  // Round 2 found the fix above incomplete: `sql(name)` — the identifier form every
  // `CREATE TABLE`/`ALTER TABLE`/`INSERT` in this driver uses — runs the client's own
  // `transform.column.to` on the name first, but every *other* place the driver names the
  // table or schema (this probe, `to_regclass`, the lock key) passes it as a bound value,
  // which that transform never touches. A mixed-case name therefore creates one object and
  // looks the rest of the driver's statements up against a differently-spelled one.
  // `PostgresIdentifierTransformError` refuses instead of trying to reconcile the two.

  it("refuses a mixed-case table name the transform would rewrite, before creating anything", async () => {
    const settings = postgresSettings()
    await requireReachable(settings.address)

    // `fromCamel` turns this into `..._mixed_hist`; the driver would create one and the
    // probe would keep asking about the other.
    const table = `${uniqueIdentifier("it")}_MixedHist`
    const sql = createSql({
      connection: settings.connection,
      transform: postgres.camel,
      applicationName: uniqueIdentifier("it_migrations_camel_refuse"),
    })

    try {
      await sql`SET client_min_messages = warning`
      const error = assertThrows(
        () => new PostgresMigrationDriver({ sql, table }),
        PostgresIdentifierTransformError,
      )
      assertEquals(error.kind, "table")
      assertEquals(error.identifier, table)

      const rows = await sql<{ present: boolean }[]>`
        SELECT EXISTS (
          SELECT FROM information_schema.tables WHERE table_name = ${table}
        ) AS present
      `
      assertStrictEquals(rows[0].present, false)
    } finally {
      await sql`DROP TABLE IF EXISTS ${sql(table)}`
      await sql.end()
    }
  })

  it("refuses a camelCase schema name the transform would rewrite, before creating anything", async () => {
    const settings = postgresSettings()
    await requireReachable(settings.address)

    const schema = `${uniqueIdentifier("it")}TenantOne`
    const sql = createSql({
      connection: settings.connection,
      transform: postgres.camel,
      applicationName: uniqueIdentifier("it_migrations_camel_refuse"),
    })

    try {
      await sql`SET client_min_messages = warning`
      const error = assertThrows(
        () => new PostgresMigrationDriver({ sql, schema }),
        PostgresIdentifierTransformError,
      )
      assertEquals(error.kind, "schema")
      assertEquals(error.identifier, schema)

      const rows = await sql<{ present: boolean }[]>`
        SELECT EXISTS (SELECT FROM information_schema.schemata WHERE schema_name = ${schema}) AS present
      `
      assertStrictEquals(rows[0].present, false)
    } finally {
      await sql`DROP SCHEMA IF EXISTS ${sql(schema)} CASCADE`
      await sql.end()
    }
  })
})

describe("the Postgres migration runner against a postgres.pascal client", () => {
  // `postgres.pascal` upper-cases every column's first letter, including a bare
  // lower-case word with no underscore — `locked` back as `Locked`, `tableexists` as
  // `Tableexists` — which is exactly what the `postgres.camel` alias above does not
  // rewrite. Before the fix every probe in this driver, and the table listing in
  // `purgeDatabase`, read `undefined` for the field it expected: `takeLock` never saw
  // `locked === true`, so every run waited out `lockWaitMs` and failed with
  // `PostgresMigrationLockError` although nothing else held the lock.
  // `lockWaitMs` is set to a few milliseconds here so a regression fails fast instead of
  // waiting out the real one-minute default.

  it("runs twice without ever taking the lock error", async () => {
    await withRun(async ({ sql, table, subject }) => {
      const reader = memoryReader({
        "0001_init.sql": `CREATE TABLE ${subject} (id serial PRIMARY KEY)`,
      })
      const options = { folder: "/migrations", reader }
      const driverOptions = { sql, table, lockWaitMs: 200, lockRetryMs: 10 }

      const first = await runMigrations(new PostgresMigrationDriver(driverOptions), options)
      assertEquals(first, { applied: ["0001_init"], skipped: [], missing: [] })

      // Before the fix this run's `takeLock` read `Locked`
      // where it looked for `locked`, always found it `undefined`, and gave up with
      // `PostgresMigrationLockError` after waiting out `lockWaitMs` — although this
      // process itself was the only one that ever tried to take the lock.
      const second = await runMigrations(new PostgresMigrationDriver(driverOptions), options)
      assertEquals(second, { applied: [], skipped: ["0001_init"], missing: [] })

      const history = await new PostgresMigrationDriver(driverOptions).appliedMigrations()
      assertEquals(history.map((row) => row.name), ["0001_init"])
    }, { transform: postgres.pascal })
  })

  it("purgeDatabase reports and drops the tables the migration created", async () => {
    // A schema of its own, not `withRun`'s unqualified default: `purgeDatabase` without a
    // named schema purges `public`, which every test in this suite shares, and dropping
    // `public`'s tables is not this test's to do. Isolated the same way
    // `postgres-purge.integration.test.ts` isolates its own camelCase-client purge test.
    const settings = postgresSettings()
    await requireReachable(settings.address)

    const schema = uniqueIdentifier("it_migrations_pascal_purge")
    const table = uniqueIdentifier("it_migrations")
    const subject = uniqueIdentifier("it_subject")
    const sql = createSql({
      connection: settings.connection,
      transform: postgres.pascal,
      applicationName: schema,
    })

    try {
      await sql`SET client_min_messages = warning`
      await sql`CREATE SCHEMA ${sql(schema)}`

      const reader = memoryReader({
        "0001_init.sql": `CREATE TABLE ${schema}.${subject} (id serial PRIMARY KEY)`,
      })
      await runMigrations(
        new PostgresMigrationDriver({ sql, table, schema, lockWaitMs: 200 }),
        { folder: "/migrations", reader },
      )

      // Before the fix, `TableRow`'s `tablename` came back as `Tablename` under this
      // transform, `row.tablename` was `undefined`, and the identifier splice inside
      // `purgeDatabase` threw rather than dropping anything.
      const purged = await purgeDatabase({ sql, schema, environment: { [ENV_NAME]: "test" } })
      assertEquals(new Set(purged.dropped), new Set([table, subject]))
      assertEquals(purged.refused, false)
    } finally {
      await sql`DROP SCHEMA IF EXISTS ${sql(schema)} CASCADE`
      await sql.end()
    }
  })

  it('a driver with no schema and a driver with schema: "public" lock each other out', async () => {
    // `resolvedTableRef`'s schema probe is read through `.values()` too:
    // reverting it to a name-based `rows[0]?.schema` read left every other test in this file
    // green, because `takeLock` and the rest already worked under pascal — only the *key* was
    // wrong, silently, with the old fallback ("" instead of "public") producing a `.table` key
    // that a schema-qualified driver's `public.table` key never collides with. This test is
    // the one that goes red on that mutation: two runners that should share a lock, on a
    // `postgres.pascal` client, actually do.
    await withRun(async ({ sql, table, applicationName, observer }) => {
      const holder = new PostgresMigrationDriver({ sql, table })
      const blocked = new PostgresMigrationDriver({
        sql,
        table,
        schema: "public",
        lockWaitMs: 30,
        lockRetryMs: 10,
        delay: () => Promise.resolve(),
      })

      let lockTaken: () => void = () => {}
      let releaseHolder: () => void = () => {}
      const granted = new Promise<void>((resolve) => {
        lockTaken = resolve
      })
      const held = new Promise<void>((resolve) => {
        releaseHolder = resolve
      })

      const first = holder.withLock(() => {
        lockTaken()
        return held
      })
      await granted
      assertStrictEquals((await advisoryLockHolders(observer, applicationName)).length, 1)

      // `releaseHolder` must fire whether or not the assertion below passes — the holder's
      // reserved connection stays pinned, and its lock stays held, until `held` resolves, so
      // an assertion failure that skipped this would leak the connection and hang the pool's
      // own `end()` in `withRun`'s `finally` rather than reporting a clean failure.
      try {
        // If the two drivers resolved different keys, this would take the lock at once
        // instead of waiting out `lockWaitMs`.
        await assertRejects(
          () => blocked.withLock(() => Promise.resolve()),
          PostgresMigrationLockError,
          "30ms",
        )
      } finally {
        releaseHolder()
        await first
      }
      assertEquals(await advisoryLockHolders(observer, applicationName), [])
    }, { transform: postgres.pascal })
  })
})

/**
 * A `transform.row.from` that adds a field to a row without changing its shape: a `.values()`
 * row stays an array of the same length (`.slice()`, then a non-index property), an ordinary
 * object row stays an object with its original keys plus one more. A caller writing an
 * audit/debug hook is the plausible shape this stands in for.
 */
const auditFieldTransform = {
  row: {
    from: (row: unknown) => {
      if (Array.isArray(row)) {
        const copy = row.slice() as unknown[] & { auditedAt?: string }
        copy.auditedAt = "audit-marker"
        return copy
      }
      return { ...(row as Record<string, unknown>), auditedAt: "audit-marker" }
    },
  },
}

/**
 * A `transform.column.from` that collapses every column to the same output name — the
 * sharpest case of "two columns, one name" a custom transform could produce. `column.to` is
 * left unset, so it only affects reads: every identifier this driver writes (`sql(name)`)
 * still goes through unchanged.
 */
const collidingColumnTransform = {
  column: {
    from: () => "col",
  },
}

describe("the Postgres migration runner against a client with a custom row or column transform", () => {
  // The positional `resultColumns`/`Object.values(row)` fix this replaced read
  // whatever a name-keyed row object happened to look like after a client's own transform ran
  // on it — which a `transform.row.from` that added a field (by spreading, `{ ...row, x: 1 }`)
  // could reorder, and which a `transform.column.from` that mapped two columns to the same
  // name would silently collapse to one, losing a column outright. `.values()` reads a row
  // that was never built from names at all, so neither case is a special case here — both
  // migrate correctly instead of misreading a field or losing one.

  it("migrates correctly under a transform.row.from that adds a field to every row", async () => {
    await withRun(async ({ sql, table, subject }) => {
      const reader = memoryReader({
        "0001_init.sql": `CREATE TABLE ${subject} (id serial PRIMARY KEY)`,
      })
      const options = { folder: "/migrations", reader }
      const driverOptions = { sql, table, lockWaitMs: 200, lockRetryMs: 10 }

      const first = await runMigrations(new PostgresMigrationDriver(driverOptions), options)
      assertEquals(first, { applied: ["0001_init"], skipped: [], missing: [] })

      const second = await runMigrations(new PostgresMigrationDriver(driverOptions), options)
      assertEquals(second, { applied: [], skipped: ["0001_init"], missing: [] })

      const history = await new PostgresMigrationDriver(driverOptions).appliedMigrations()
      assertEquals(history.map((row) => row.name), ["0001_init"])
      assertStrictEquals(history[0].checksum?.length, 64)
    }, { transform: auditFieldTransform as unknown as typeof postgres.camel })
  })

  it("migrates correctly, and does not re-apply the first migration, when every column reads back with the same name", async () => {
    await withRun(async ({ sql, table, subject }) => {
      const reader = memoryReader({
        "0001_init.sql": `CREATE TABLE ${subject} (id serial PRIMARY KEY)`,
      })
      const options = { folder: "/migrations", reader }
      const driverOptions = { sql, table, lockWaitMs: 200, lockRetryMs: 10 }

      const first = await runMigrations(new PostgresMigrationDriver(driverOptions), options)
      assertEquals(first, { applied: ["0001_init"], skipped: [], missing: [] })

      // Reproduces the regression a name-keyed read would have: `createHistoryTable`'s probe
      // returns `tableexists` and `checksumexists` as the same column name under this
      // transform, so an object built by name would carry only the second value and read the
      // table as absent — reissuing `CREATE TABLE` and failing on `relation already exists`,
      // or (worse, on `appliedMigrations`) reading `name` and `checksum` as the same field and
      // re-applying migration 1.
      const second = await runMigrations(new PostgresMigrationDriver(driverOptions), options)
      assertEquals(second, { applied: [], skipped: ["0001_init"], missing: [] })

      const history = await new PostgresMigrationDriver(driverOptions).appliedMigrations()
      assertEquals(history.map((row) => row.name), ["0001_init"])
    }, { transform: collidingColumnTransform as unknown as typeof postgres.camel })
  })
})

describe("the Postgres migration runner against a client with a custom value transform", () => {
  it("takeLock refuses a stringified lock flag instead of reporting a false lock conflict", async () => {
    // `.values()` sidesteps a column-name transform, but a client's
    // `transform.value.from` still runs on the value itself
    // (`postgres@4.2.0/src/connection.js:1015-1050`). A client whose value transform
    // stringifies every boolean — or a custom bool parser doing the same — turns
    // `locked: true` into `locked: "true"`, which `typeof locked !== "boolean"` catches
    // before it can be misread as `locked !== true` and reported as a lock conflict that
    // does not exist.
    const settings = postgresSettings()
    await requireReachable(settings.address)

    const table = uniqueIdentifier("it_migrations_value_xform")
    const stringifyBooleans = {
      value: {
        from: (value: unknown) => typeof value === "boolean" ? String(value) : value,
      },
    }
    const sql = createSql({
      connection: settings.connection,
      transform: stringifyBooleans as unknown as typeof postgres.camel,
      applicationName: table,
    })

    try {
      await sql`SET client_min_messages = warning`
      const driver = new PostgresMigrationDriver({ sql, table })
      // `withLock` reserves a connection and, on this rejection, its own `finally` releases
      // it back to the pool before the error propagates here — nothing to release by hand.
      await assertRejects(
        () => driver.withLock(() => Promise.resolve()),
        PostgresUnexpectedRowError,
        "takeLock's lock probe",
      )
      // `pg_try_advisory_lock` granted the lock before the reply was misread; `takeLock`
      // must give it back before refusing, or the pooled connection keeps holding it.
      const holders = await sql`
        SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE l.locktype = 'advisory' AND l.granted AND a.application_name = ${table}
      `
      assertEquals(holders.length, 0)
    } finally {
      // Cleanup only: the lock was already given back above.
      await sql.end()
    }
  })
})

describe("the Postgres migration runner against a client built with fetch_types: false", () => {
  it("runs twice without hanging", async () => {
    // `createSql` has no `fetch_types` knob, so this client is built from `postgres`
    // directly, the way a caller who wants a faster cold start or a pooler that does not
    // support the type lookup would build one.
    //
    // On a pool with no idle connection yet, `postgres@3`'s `sql.reserve()` never resolved
    // on such a client (porsager/postgres#1219), and the runner sent a warm-up query before
    // it. `postgres@4.2.0` fixed it and the warm-up is gone; this test keeps the hang from
    // coming back.
    //
    // **No query runs on `sql` before `runMigrations`.** A plain query here would open a
    // pooled connection and leave it idle, so `reserve()` right after would take an already
    // open connection and the hang could not reproduce. `client_min_messages` is set through
    // the connection options instead, which the driver applies during startup rather than
    // as a query this test would send.
    const settings = postgresSettings()
    await requireReachable(settings.address)

    const table = uniqueIdentifier("it_migrations_fetch_types_false")
    const sql = postgres({
      host: settings.connection.host,
      port: settings.connection.port,
      user: settings.connection.user,
      pass: settings.connection.password,
      db: settings.connection.database,
      fetch_types: false,
      connection: { application_name: table, client_min_messages: "warning" },
    }) as unknown as Sql

    const reader: MigrationReader = {
      list: () => Promise.resolve(["0001_init.sql"]),
      readText: () => Promise.resolve("SELECT 1"),
    }
    const options = { folder: "/migrations", reader }

    // A hang here must fail this test in seconds, not stall the suite: race every run
    // against its own timer and clear that timer in `finally`, whichever side wins.
    async function withDeadline<T>(label: string, promise: Promise<T>, ms = 5000): Promise<T> {
      let timer: ReturnType<typeof setTimeout>
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} did not finish within ${ms}ms — it hung`)),
          ms,
        )
      })
      try {
        return await Promise.race([promise, timeout])
      } finally {
        clearTimeout(timer!)
      }
    }

    try {
      const first = await withDeadline(
        "the first run",
        runMigrations(new PostgresMigrationDriver({ sql, table }), options),
      )
      assertEquals(first, { applied: ["0001_init"], skipped: [], missing: [] })

      const second = await withDeadline(
        "the second run",
        runMigrations(new PostgresMigrationDriver({ sql, table }), options),
      )
      assertEquals(second, { applied: [], skipped: ["0001_init"], missing: [] })
    } finally {
      // Force-close first: a graceful end waits for the hung reserve, and a query on this
      // pool would hand the hung run a connection and let it recreate the table.
      await sql.end({ timeout: 0 })
      const admin = createSql({ connection: settings.connection, max: 1 })
      try {
        await admin`DROP TABLE IF EXISTS ${admin(table)}`
      } finally {
        await admin.end()
      }
    }
  })
})

describe("PostgresMigrationDriver.withLock session setting cleanup", () => {
  it("retries only the failed migration on the caller's SQL-set search path", async () => {
    const settings = postgresSettings()
    await requireReachable(settings.address)
    const schema = uniqueIdentifier("it_retry")
    const table = uniqueIdentifier("it_history")
    const subject = uniqueIdentifier("it_subject")
    const prerequisite = uniqueIdentifier("it_source")
    const sql = createSql({ connection: settings.connection, max: 1, applicationName: table })
    const path = `"${schema}", public`
    const driver = new PostgresMigrationDriver({ sql, table })
    const session = () =>
      sql`SELECT current_setting('search_path'), current_setting('statement_timeout')`.values()
    const options = {
      folder: "/migrations",
      reader: memoryReader({
        "0001_create.sql": `SET statement_timeout = '15s'; CREATE TABLE ${subject} (id int)`,
        "0002_copy.sql": `SET statement_timeout = '15s';
          INSERT INTO ${subject} SELECT id FROM ${schema}.${prerequisite}`,
      }),
    }
    try {
      await sql`CREATE SCHEMA ${sql(schema)}`
      await sql`SELECT set_config('search_path', ${path}, false)`
      await assertRejects(() => runMigrations(driver, options), Error, prerequisite)
      const failed = await session()
      const history = sql(`${schema}.${table}`)
      assertEquals([...(await sql`SELECT name FROM ${history}`.values())], [["0001_create"]])

      await sql`CREATE TABLE ${sql(`${schema}.${prerequisite}`)} AS SELECT 42 AS id`
      const report = await runMigrations(driver, options)
      assertEquals(report, { applied: ["0002_copy"], skipped: ["0001_create"], missing: [] })
      assertEquals(failed[0], [path, "0"])
      assertEquals((await session())[0], [path, "0"])
      assertEquals([...(await sql`SELECT name FROM ${history} ORDER BY name`.values())], [
        ["0001_create"],
        ["0002_copy"],
      ])
      assertEquals([...(await sql`SELECT id FROM ${sql(`${schema}.${subject}`)}`.values())], [[42]])
      const defaults = await sql`
        SELECT to_regclass(${`public.${table}`}), to_regclass(${`public.${subject}`})
      `.values()
      assertEquals(defaults[0], [null, null])
    } finally {
      await sql`DROP SCHEMA IF EXISTS ${sql(schema)} CASCADE`
      await sql`DROP TABLE IF EXISTS ${sql(`public.${table}`)}, ${sql(`public.${subject}`)}`
      await sql.end()
    }
  })

  it("resets session settings before returning the reserved connection to the pool", async () => {
    const settings = postgresSettings()
    await requireReachable(settings.address)
    const table = uniqueIdentifier("it_mig_reset")
    const applicationName = table
    const sql = createSql({ connection: settings.connection, max: 1, applicationName })
    try {
      const driver = new PostgresMigrationDriver({ sql, table, schema: "public" })
      const before = await sql<{ search_path: string; app: string }[]>`
        SELECT current_setting('search_path') AS search_path,
               current_setting('application_name') AS app
      `
      assertStrictEquals(before[0].app, applicationName)

      await driver.withLock(async () => {
        await driver.createHistoryTable()
        await driver.applyWithoutTransaction({
          name: "0001_settings",
          fileName: "0001_settings.no_transaction.sql",
          sqlText: "SELECT set_config('search_path', '', false), " +
            "set_config('statement_timeout', '1234', false)",
          checksum: "abc",
          withoutTransaction: true,
        })
      })

      const after = await sql<{ search_path: string; timeout: string; app: string }[]>`
        SELECT current_setting('search_path') AS search_path,
               current_setting('statement_timeout') AS timeout,
               current_setting('application_name') AS app
      `
      assertStrictEquals(after[0].search_path, before[0].search_path)
      assertStrictEquals(after[0].timeout, "0")
      assertStrictEquals(after[0].app, applicationName)
    } finally {
      await sql`DROP TABLE IF EXISTS ${sql(table)}`
      await sql.end()
    }
  })

  it("retries a blocked ALTER TABLE after lock_timeout until the blocker releases", async () => {
    await withRun(async ({ sql, table, subject, observer }) => {
      await sql`CREATE TABLE ${sql(subject)} (id integer PRIMARY KEY)`
      let releaseBlocker: () => void = () => {}
      const blockerHeld = new Promise<void>((resolve) => {
        releaseBlocker = resolve
      })
      let blockerReady: () => void = () => {}
      const started = new Promise<void>((resolve) => {
        blockerReady = resolve
      })
      const blocker = observer.begin(async (tx) => {
        await tx`LOCK TABLE ${tx(subject)} IN ACCESS SHARE MODE`
        blockerReady()
        await blockerHeld
      })
      await started

      let retryCount = 0
      const driver = new PostgresMigrationDriver({
        sql,
        table,
        statementLockTimeoutMs: 50,
        statementLockRetries: 3,
        statementLockRetryMs: 10,
        delay: async () => {
          retryCount += 1
          releaseBlocker()
          await blocker
        },
      })
      try {
        const report = await runMigrations(driver, {
          folder: "/migrations",
          reader: memoryReader({
            "0001_alter.sql": `ALTER TABLE ${subject} ADD COLUMN note text`,
          }),
        })
        assertEquals(report.applied, ["0001_alter"])
        assertStrictEquals(retryCount, 1)
        const history = await driver.appliedMigrations()
        assertEquals(history.map((row) => row.name), ["0001_alter"])
      } finally {
        releaseBlocker()
        await blocker
      }
    })
  })

  it("fails with lock timeout error when a lock is held past all retries", async () => {
    await withRun(async ({ sql, table, subject, observer }) => {
      await sql`CREATE TABLE ${sql(subject)} (id integer PRIMARY KEY)`
      let releaseBlocker: () => void = () => {}
      const blockerHeld = new Promise<void>((resolve) => {
        releaseBlocker = resolve
      })
      let blockerReady: () => void = () => {}
      const started = new Promise<void>((resolve) => {
        blockerReady = resolve
      })
      const blocker = observer.begin(async (tx) => {
        await tx`LOCK TABLE ${tx(subject)} IN ACCESS SHARE MODE`
        blockerReady()
        await blockerHeld
      })
      await started

      const driver = new PostgresMigrationDriver({
        sql,
        table,
        statementLockTimeoutMs: 50,
        statementLockRetries: 1,
        statementLockRetryMs: 10,
        delay: () => Promise.resolve(),
      })
      try {
        const error = await assertRejects(
          () =>
            runMigrations(driver, {
              folder: "/migrations",
              reader: memoryReader({
                "0001_alter.sql": `ALTER TABLE ${subject} ADD COLUMN note text`,
              }),
            }),
          PostgresMigrationLockTimeoutError,
          "0001_alter",
        )
        assertStrictEquals(error.migration, "0001_alter")
        assertStrictEquals(error.lockTimeoutMs, 50)
        assertStrictEquals(error.attempts, 2)
        assertStrictEquals((error.cause as { code?: unknown } | undefined)?.code, "55P03")
        const history = await driver.appliedMigrations()
        assertEquals(history, [])
      } finally {
        releaseBlocker()
        await blocker
      }
    })
  })

  it("lets a slow active migration run longer than statementLockTimeoutMs", async () => {
    await withRun(async ({ sql, table, subject }) => {
      await sql`CREATE TABLE ${sql(subject)} (id integer PRIMARY KEY)`
      const driver = new PostgresMigrationDriver({
        sql,
        table,
        statementLockTimeoutMs: 50,
        statementLockRetries: 0,
      })
      const report = await runMigrations(driver, {
        folder: "/migrations",
        reader: memoryReader({
          "0001_slow.sql": `SELECT pg_sleep(0.25); INSERT INTO ${subject} (id) VALUES (1)`,
        }),
      })
      assertEquals(report.applied, ["0001_slow"])
      const rows = await sql<{ id: number }[]>`SELECT id FROM ${sql(subject)}`
      assertEquals([...rows], [{ id: 1 }])
    })
  })

  it("fails a blocked no_transaction migration on attempt 1 and restores timeout", async () => {
    const settings = postgresSettings()
    await requireReachable(settings.address)
    const table = uniqueIdentifier("it_mig_notx_lock")
    const subject = uniqueIdentifier("it_subject_notx")
    const sql = createSql({ connection: settings.connection, max: 1, applicationName: table })
    const observer = createSql({
      connection: settings.connection,
      max: 1,
      applicationName: `${table}_observer`,
    })
    let releaseBlocker: () => void = () => {}
    const blockerHeld = new Promise<void>((resolve) => {
      releaseBlocker = resolve
    })
    let blockerReady: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      blockerReady = resolve
    })
    try {
      await sql`CREATE TABLE ${sql(subject)} (id integer PRIMARY KEY)`
      await sql`SELECT pg_catalog.set_config('lock_timeout', '5s', false)`
      const blocker = observer.begin(async (tx) => {
        await tx`LOCK TABLE ${tx(subject)} IN ACCESS SHARE MODE`
        blockerReady()
        await blockerHeld
      })
      await started

      const driver = new PostgresMigrationDriver({
        sql,
        table,
        statementLockTimeoutMs: 50,
        statementLockRetries: 3,
        statementLockRetryMs: 10,
      })
      try {
        const error = await assertRejects(
          () =>
            driver.applyWithoutTransaction({
              name: "0001_notx",
              fileName: "0001_notx.no_transaction.sql",
              sqlText: `ALTER TABLE ${subject} ADD COLUMN note text`,
              checksum: "abc",
              withoutTransaction: true,
            }),
          PostgresMigrationLockTimeoutError,
          "0001_notx",
        )
        assertStrictEquals(error.attempts, 1)
        assertStrictEquals((error.cause as { code?: unknown } | undefined)?.code, "55P03")
        const [row] = await sql`SHOW lock_timeout`.values()
        assertEquals(row, ["5s"])
      } finally {
        releaseBlocker()
        await blocker
      }
    } finally {
      await sql`DROP TABLE IF EXISTS ${sql(subject)}`
      await sql`DROP TABLE IF EXISTS ${sql(table)}`
      await sql.end()
      await observer.end()
    }
  })
})
