/**
 * Tests for the shared migration runner.
 *
 * The runner is measured two ways:
 *
 *  - the sequence of calls it makes on its driver, because whether a migration was
 *    wrapped in a transaction and whether the history insert happened inside or after
 *    it is the behaviour a `CREATE INDEX CONCURRENTLY` depends on, and it is invisible
 *    in the returned report;
 *  - the statements the **real** SQLite driver receives, because a driver double
 *    cannot prove that the transaction path issues `BEGIN`/`COMMIT` at all.
 *
 * Files arrive through `MigrationReader` (`migrate.ts`), so nothing here writes to
 * disk and the repo's `test` task — `--allow-read --allow-env`, no write access —
 * runs every test in this file. That is not only a permission convenience: the port is
 * also what lets a consumer keep migrations in a bundled asset or a database.
 *
 * `fileMigrationReader`, the default reader, is exercised in
 * `migrate-reader-runtime.test.ts`, which also runs on Node and Bun.
 */

import {
  assertEquals,
  assertMatch,
  assertNotMatch,
  assertRejects,
  assertStrictEquals,
} from "@std/assert"
import { fromFileUrl } from "@std/path"
import {
  type AppliedMigration,
  checksumOf,
  compareMigrationFiles,
  denoMigrationReader,
  discoverMigrations,
  fileMigrationReader,
  type Migration,
  type MigrationDriver,
  MigrationEditedError,
  type MigrationReader,
  MigrationRenamedError,
  NO_TRANSACTION_SUFFIX,
  parseMigrationName,
  runMigrations,
} from "./migrate.ts"
import {
  compareMigrationFiles as barrelCompareMigrationFiles,
  fileMigrationReader as barrelFileMigrationReader,
} from "./index.ts"
import { SqliteDb, SqliteMigrationDriver } from "./sqlite.ts"
import { migrationRace } from "./testing/migration-race.ts"
import { createNodeSqliteDriver } from "./testing/node-sqlite-driver.ts"

/** One call the runner made, in order. */
type Call = { method: string; name?: string; withoutTransaction?: boolean }

/**
 * A {@link MigrationDriver} that records its calls and keeps a history.
 *
 * `alreadyApplied` seeds the history. A bare string is a row written before checksums
 * existed, which the runner must treat as unknown rather than as a match.
 */
function recordingDriver(alreadyApplied: Array<string | AppliedMigration> = []) {
  const calls: Call[] = []
  const applied = new Map<string, string | null>(
    alreadyApplied.map((entry) =>
      typeof entry === "string" ? [entry, null] : [entry.name, entry.checksum]
    ),
  )
  const record = (method: string, migration: Migration) => {
    calls.push({
      method,
      name: migration.name,
      withoutTransaction: migration.withoutTransaction,
    })
    applied.set(migration.name, migration.checksum)
    return Promise.resolve()
  }
  return {
    calls,
    applied,
    driver: {
      withLock: <T>(run: () => Promise<T>): Promise<T> => {
        calls.push({ method: "withLock" })
        return run()
      },
      createHistoryTable: () => {
        calls.push({ method: "createHistoryTable" })
        return Promise.resolve()
      },
      appliedMigrations: () => {
        calls.push({ method: "appliedMigrations" })
        return Promise.resolve(
          [...applied].map(([name, checksum]) => ({ name, checksum })),
        )
      },
      applyInTransaction: (migration: Migration) => record("applyInTransaction", migration),
      applyWithoutTransaction: (migration: Migration) =>
        record("applyWithoutTransaction", migration),
    } satisfies MigrationDriver,
  }
}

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

/** The on-disk fixtures read by the `fileMigrationReader` test. */
const FIXTURE_FOLDER = fromFileUrl(new URL("./testing/migrations", import.meta.url))

/** The recorded names of a driver's history, for the assertions that only need those. */
async function appliedNames(driver: MigrationDriver): Promise<string[]> {
  return (await driver.appliedMigrations()).map((row) => row.name)
}

Deno.test("runMigrations applies every pending migration in name order", async () => {
  const { driver, calls } = recordingDriver()
  const report = await runMigrations(driver, {
    folder: "/migrations",
    reader: memoryReader({
      "0002_two.sql": "CREATE TABLE two (id INTEGER)",
      "0001_one.sql": "CREATE TABLE one (id INTEGER)",
      "0003_three.sql": "CREATE TABLE three (id INTEGER)",
    }),
  })

  assertEquals(report, {
    applied: ["0001_one", "0002_two", "0003_three"],
    skipped: [],
    missing: [],
  })
  assertEquals(calls, [
    { method: "withLock" },
    { method: "createHistoryTable" },
    { method: "appliedMigrations" },
    { method: "applyInTransaction", name: "0001_one", withoutTransaction: false },
    { method: "applyInTransaction", name: "0002_two", withoutTransaction: false },
    { method: "applyInTransaction", name: "0003_three", withoutTransaction: false },
  ])
})

Deno.test("runMigrations routes a no_transaction migration around the transaction path", async () => {
  const { driver, calls } = recordingDriver()
  const report = await runMigrations(driver, {
    folder: "/migrations",
    reader: memoryReader({
      "0001_plain.sql": "CREATE TABLE plain (id INTEGER)",
      "0002_index.no_transaction.sql": "CREATE INDEX CONCURRENTLY idx_plain ON plain (id)",
    }),
  })

  assertEquals(report.applied, ["0001_plain", "0002_index"])
  assertEquals(calls, [
    { method: "withLock" },
    { method: "createHistoryTable" },
    { method: "appliedMigrations" },
    { method: "applyInTransaction", name: "0001_plain", withoutTransaction: false },
    { method: "applyWithoutTransaction", name: "0002_index", withoutTransaction: true },
  ])
})

Deno.test("runMigrations hands the whole SQL body to the driver", async () => {
  const body = "CREATE TABLE a (id INTEGER);\nCREATE TABLE b (id INTEGER);\n"
  const seen: string[] = []
  const { driver } = recordingDriver()
  driver.applyInTransaction = (migration: Migration) => {
    seen.push(migration.sqlText)
    return Promise.resolve()
  }

  await runMigrations(driver, {
    folder: "/migrations",
    reader: memoryReader({ "0001_two_statements.sql": body }),
  })

  assertEquals(seen, [body])
})

Deno.test("runMigrations skips what the history table already records", async () => {
  const files = {
    "0001_one.sql": "CREATE TABLE one (id INTEGER)",
    "0002_two.no_transaction.sql": "CREATE TABLE two (id INTEGER)",
  }
  const first = recordingDriver()
  await runMigrations(first.driver, { folder: "/migrations", reader: memoryReader(files) })
  const applied = first.calls.flatMap((call) => (call.name === undefined ? [] : [call.name]))

  const second = recordingDriver(applied)
  const report = await runMigrations(second.driver, {
    folder: "/migrations",
    reader: memoryReader(files),
  })

  assertEquals(applied, ["0001_one", "0002_two"])
  assertEquals(report, { applied: [], skipped: ["0001_one", "0002_two"], missing: [] })
  assertEquals(second.calls, [
    { method: "withLock" },
    { method: "createHistoryTable" },
    { method: "appliedMigrations" },
  ])
})

for (
  const [scenario, history, files, pending, skipped, missing] of [
    ["missing only", ["gone"], [], [], [], ["gone"]],
    ["pending only", [], ["one.sql"], ["one"], [], []],
    ["no changes", ["one"], ["one.sql"], [], ["one"], []],
    ["legacy file name", ["one.sql"], ["one.sql"], [], ["one"], []],
  ] as const
) {
  Deno.test(`beforeApply receives one plan with ${scenario}`, async () => {
    const { driver } = recordingDriver([...history])
    const plans: unknown[] = []
    const report = await runMigrations(driver, {
      folder: "/migrations",
      reader: memoryReader(Object.fromEntries(files.map((file) => [file, "SELECT 1"]))),
      beforeApply(plan) {
        plans.push(plan)
        return Promise.resolve()
      },
    })

    assertEquals(plans, [{ pending, missing }])
    assertEquals(report, { applied: [...pending], skipped: [...skipped], missing: [...missing] })
  })
}

Deno.test("runMigrations ignores a file that is not a migration", async () => {
  const { driver, calls } = recordingDriver()
  const report = await runMigrations(driver, {
    folder: "/migrations",
    reader: memoryReader({ "README.md": "not a migration" }),
  })

  assertEquals(report, { applied: [], skipped: [], missing: [] })
  assertEquals(calls, [
    { method: "withLock" },
    { method: "createHistoryTable" },
    { method: "appliedMigrations" },
  ])
})

Deno.test("discoverMigrations filters by extension and sorts by name", async () => {
  const reader = memoryReader({
    "0002_b.sql": "SELECT 1",
    "0001_a.sql": "SELECT 1",
    "notes.txt": "SELECT 1",
  })
  assertEquals(await discoverMigrations({ folder: "/migrations", reader }), [
    "0001_a.sql",
    "0002_b.sql",
  ])
  assertEquals(await discoverMigrations({ folder: "/migrations", reader, extension: ".txt" }), [
    "notes.txt",
  ])
  assertEquals(await discoverMigrations({ folder: FIXTURE_FOLDER }), [
    "0001_fixture.sql",
    "0002_fixture.no_transaction.sql",
  ])
})

/** A folder of empty migrations under the given file names. */
function emptyMigrations(...fileNames: string[]): MigrationReader {
  return memoryReader(Object.fromEntries(fileNames.map((name) => [name, `-- ${name}`])))
}

Deno.test("discoverMigrations orders counter, then t_, then UTC timestamp names", async () => {
  const reader = emptyMigrations(
    "2027_01_01_180001_next.sql",
    "t_2026_12_31_134500_old_t.sql",
    "2027_01_01_180000_new_utc.sql",
    "2027_02_10_0030_legacy.sql",
  )
  assertEquals(await discoverMigrations({ folder: "/migrations", reader }), [
    "2027_02_10_0030_legacy.sql",
    "t_2026_12_31_134500_old_t.sql",
    "2027_01_01_180000_new_utc.sql",
    "2027_01_01_180001_next.sql",
  ])
})

Deno.test("compareMigrationFiles keeps the plain-sort order of counter and t_ names", () => {
  const counters = ["2026_01_02_0001_b.sql", "2026_01_01_0002_c.sql", "2026_01_01_0001_a.sql"]
  assertEquals(counters.toSorted(compareMigrationFiles), [
    "2026_01_01_0001_a.sql",
    "2026_01_01_0002_c.sql",
    "2026_01_02_0001_b.sql",
  ])
  const prefixed = ["t_2026_02_01_000000_b.sql", "t_2026_01_01_000000_a.sql"]
  assertEquals(prefixed.toSorted(compareMigrationFiles), [
    "t_2026_01_01_000000_a.sql",
    "t_2026_02_01_000000_b.sql",
  ])
  assertEquals([...prefixed, ...counters].toSorted(compareMigrationFiles), [
    "2026_01_01_0001_a.sql",
    "2026_01_01_0002_c.sql",
    "2026_01_02_0001_b.sql",
    "t_2026_01_01_000000_a.sql",
    "t_2026_02_01_000000_b.sql",
  ])
})

Deno.test("compareMigrationFiles treats a near-miss timestamp name as the oldest era", () => {
  const names = [
    "2000_01_01_000000_utc.sql",
    "t_2000_01_01_000000_prefixed.sql",
    "t_2027_02_01_0030_t_counter.sql",
    "2027_02_01_18000_five_digits.sql",
    "2027_02_01_1800000_seven_digits.sql",
    "2027_02_01_180000.sql",
    "0001_x.sql",
  ]
  assertEquals(names.toSorted(compareMigrationFiles), [
    "0001_x.sql",
    "2027_02_01_180000.sql",
    "2027_02_01_1800000_seven_digits.sql",
    "2027_02_01_18000_five_digits.sql",
    "t_2027_02_01_0030_t_counter.sql",
    "t_2000_01_01_000000_prefixed.sql",
    "2000_01_01_000000_utc.sql",
  ])
})

Deno.test("compareMigrationFiles orders by code unit within an era, not by locale", () => {
  const names = ["2027_01_01_180000_a.sql", "2027_01_01_180000_B.sql"]
  assertEquals(names.toSorted(compareMigrationFiles), [
    "2027_01_01_180000_B.sql",
    "2027_01_01_180000_a.sql",
  ])
  assertEquals(compareMigrationFiles(names[0], names[0]), 0)
})

Deno.test("discoverMigrations orders no_transaction and custom extensions by era", async () => {
  const reader = emptyMigrations(
    "2027_01_01_180000_new.no_transaction.psql",
    "t_2026_12_31_134500_old.psql",
    "2027_02_10_0030_legacy.no_transaction.psql",
    "2027_01_01_000000_other.sql",
  )
  assertEquals(
    await discoverMigrations({ folder: "/migrations", reader, extension: ".psql" }),
    [
      "2027_02_10_0030_legacy.no_transaction.psql",
      "t_2026_12_31_134500_old.psql",
      "2027_01_01_180000_new.no_transaction.psql",
    ],
  )
})

Deno.test("runMigrations applies a new UTC timestamp file after the older-named ones", async () => {
  const reader = emptyMigrations(
    "2027_01_01_180000_new.sql",
    "t_2026_12_31_134500_old_t.sql",
    "2027_02_10_0030_legacy.sql",
  )
  const ordered = ["2027_02_10_0030_legacy", "t_2026_12_31_134500_old_t", "2027_01_01_180000_new"]
  const runs = [
    { history: ordered.slice(0, 2), pending: ["2027_01_01_180000_new"] },
    { history: [], pending: ordered },
  ]
  for (const { history, pending } of runs) {
    const planned: string[] = []
    const report = await runMigrations(recordingDriver(history).driver, {
      folder: "/migrations",
      reader,
      beforeApply: (plan) => {
        planned.push(...plan.pending)
        return Promise.resolve()
      },
    })
    assertEquals(planned, pending)
    assertEquals(report.applied, pending)
    assertEquals(report.skipped, history)
  }
})

Deno.test("@spy4x/server/db exports the same compareMigrationFiles as its /migrate subpath", () => {
  assertStrictEquals(barrelCompareMigrationFiles, compareMigrationFiles)
})

Deno.test("denoMigrationReader, deprecated, is the same reader", () => {
  assertStrictEquals(denoMigrationReader, fileMigrationReader)
})

Deno.test("@spy4x/server/db exports the same fileMigrationReader as its /migrate subpath", () => {
  assertStrictEquals(barrelFileMigrationReader, fileMigrationReader)
})

Deno.test("parseMigrationName strips the extension and the no_transaction suffix", () => {
  assertEquals(parseMigrationName("0001_init.sql"), "0001_init")
  assertEquals(parseMigrationName(`0002_index${NO_TRANSACTION_SUFFIX}.sql`), "0002_index")
  assertEquals(parseMigrationName("0003_other.txt", ".txt"), "0003_other")
  assertEquals(parseMigrationName("0004_bare"), "0004_bare")
  assertNotMatch(parseMigrationName(`0005_mention${NO_TRANSACTION_SUFFIX}.sql`), /no_transaction/)
})

Deno.test("a driver failure stops the run and propagates unchanged", async () => {
  const attempted: string[] = []
  const { driver } = recordingDriver()
  driver.applyInTransaction = (migration: Migration) => {
    attempted.push(migration.name)
    return migration.name === "0001_one"
      ? Promise.reject(new Error("driver refused"))
      : Promise.resolve()
  }

  let message = ""
  try {
    await runMigrations(driver, {
      folder: "/migrations",
      reader: memoryReader({
        "0001_one.sql": "CREATE TABLE one (id INTEGER)",
        "0002_two.sql": "CREATE TABLE two (id INTEGER)",
      }),
    })
  } catch (error) {
    message = (error as Error).message
  }

  assertStrictEquals(message, "driver refused")
  assertEquals(attempted, ["0001_one"])
})

Deno.test("the whole run happens inside the lock, history read included", async () => {
  // The order is the whole point. The race is two runners each reading an
  // empty history before either applies anything, so a lock taken after the read — or
  // around one migration at a time — would not see it.
  const { driver, calls } = recordingDriver()
  await runMigrations(driver, {
    folder: "/migrations",
    reader: memoryReader({ "0001_one.sql": "CREATE TABLE one (id INTEGER)" }),
  })

  assertStrictEquals(calls[0].method, "withLock")
  assertEquals(calls.map((call) => call.method).slice(1), [
    "createHistoryTable",
    "appliedMigrations",
    "applyInTransaction",
  ])
})

Deno.test("the lock is released when a migration fails", async () => {
  const { driver } = recordingDriver()
  let held = 0
  let highWater = 0
  driver.withLock = async <T>(run: () => Promise<T>): Promise<T> => {
    held += 1
    highWater = Math.max(highWater, held)
    try {
      return await run()
    } finally {
      held -= 1
    }
  }
  driver.applyInTransaction = () => Promise.reject(new Error("driver refused"))

  await assertRejects(
    () =>
      runMigrations(driver, {
        folder: "/migrations",
        reader: memoryReader({ "0001_one.sql": "CREATE TABLE one (id INTEGER)" }),
      }),
    Error,
    "driver refused",
  )

  assertStrictEquals(highWater, 1)
  assertStrictEquals(held, 0)
})

Deno.test("checksumOf is the lower-case hex SHA-256 of the body as read", async () => {
  // Pinned to `printf 'CREATE TABLE t (id int);\n' | sha256sum`: a checksum that changes its
  // hash or its encoding would mark every migration already applied as edited.
  assertStrictEquals(
    await checksumOf("CREATE TABLE t (id int);\n"),
    "12c83f983b0c94b9c7010dcc92149589d5fb01a3d32af8f6d699545d95db9040",
  )
})

Deno.test("a migration recorded with a checksum is skipped when the file is unchanged", async () => {
  const body = "CREATE TABLE one (id INTEGER)"
  const { driver } = recordingDriver([{ name: "0001_one", checksum: await checksumOf(body) }])

  const report = await runMigrations(driver, {
    folder: "/migrations",
    reader: memoryReader({ "0001_one.sql": body }),
  })

  assertEquals(report, { applied: [], skipped: ["0001_one"], missing: [] })
})

Deno.test("an applied migration that was edited afterwards stops the run", async () => {
  // It used to be skipped in silence: the runner compared names only, so the edit was
  // never applied anywhere and no database matched the file.
  const applied = "CREATE TABLE one (id INTEGER)"
  const edited = "CREATE TABLE one (id INTEGER, extra TEXT)"
  const recorded = await checksumOf(applied)
  const { driver, calls } = recordingDriver([{ name: "0001_one", checksum: recorded }])

  const error = await assertRejects(
    () =>
      runMigrations(driver, {
        folder: "/migrations",
        reader: memoryReader({
          "0001_one.sql": edited,
          "0002_two.sql": "CREATE TABLE two (id INTEGER)",
        }),
      }),
    MigrationEditedError,
    "was applied from a different body than the file now holds",
  )

  assertStrictEquals(error.migration, "0001_one")
  assertStrictEquals(error.recordedChecksum, recorded)
  assertStrictEquals(error.fileChecksum, await checksumOf(edited))
  // The run stops there: the migration after the edited one is not applied either,
  // because the history the edit calls into question is the history it would be
  // applied against.
  assertEquals(calls.filter((call) => call.method.startsWith("apply")), [])
})

Deno.test("an edited migration prevents beforeApply and all file execution", async () => {
  // The checks used to run file by file as the run went, so a
  // pending file that sorted *before* an edited one was applied and only then did the run
  // stop — "the run was refused" did not mean "nothing was applied". Measured on 6bfa1e8:
  // `0000_early` was in the history although the run ended in MigrationEditedError.
  const applied = "CREATE TABLE one (id INTEGER)"
  const { driver, calls } = recordingDriver([
    { name: "0001_a", checksum: await checksumOf(applied) },
  ])

  await assertRejects(
    () =>
      runMigrations(driver, {
        folder: "/migrations",
        reader: memoryReader({
          // Sorts first, and is new: it used to be applied on the way to the error.
          "0000_early.sql": "CREATE TABLE early (id INTEGER)",
          "0001_a.sql": `${applied}, extra TEXT`,
        }),
        beforeApply: () => Promise.reject(new Error("unexpected beforeApply")),
      }),
    MigrationEditedError,
  )

  assertEquals(calls.filter((call) => call.method.startsWith("apply")), [])
  assertEquals(await appliedNames(driver), ["0001_a"])
})

Deno.test("a history row with no file on disk is reported as missing", async () => {
  // An applied migration whose file was deleted used to be ignored, so the
  // history and the folder disagreed with nobody told. Squashing is allowed by default.
  const first = "CREATE TABLE one (id INTEGER)"
  const { driver } = recordingDriver([
    { name: "0001_gone", checksum: await checksumOf(first) },
    { name: "0002_kept", checksum: await checksumOf("CREATE TABLE two (id INTEGER)") },
  ])

  const report = await runMigrations(driver, {
    folder: "/migrations",
    reader: memoryReader({
      "0002_kept.sql": "CREATE TABLE two (id INTEGER)",
      "0003_new.sql": "CREATE TABLE three (id INTEGER)",
    }),
  })

  assertEquals(report, {
    applied: ["0003_new"],
    skipped: ["0002_kept"],
    missing: ["0001_gone"],
  })
})

const mixedFiles = {
  "0003_index.no_transaction.sql": "CREATE INDEX idx ON t (id)",
  "0002_table.sql": "CREATE TABLE t (id INTEGER)",
}

Deno.test("beforeApply rejection releases the lock without applying either file", async () => {
  const { driver, calls } = recordingDriver(["0001_gone"])
  let held = false
  driver.withLock = async <T>(run: () => Promise<T>) => {
    held = true
    try {
      return await run()
    } finally {
      held = false
    }
  }
  const refusal = new Error("missing migration")
  const error = await assertRejects(() =>
    runMigrations(driver, {
      folder: "/migrations",
      reader: memoryReader(mixedFiles),
      beforeApply({ missing }) {
        assertStrictEquals(held, true)
        assertEquals(missing, ["0001_gone"])
        return Promise.reject(refusal)
      },
    })
  )

  assertStrictEquals(error, refusal)
  assertStrictEquals(held, false)
  assertEquals(calls.map(({ method }) => method), ["createHistoryTable", "appliedMigrations"])
})

Deno.test("beforeApply finishes once before both modes and cannot change the plan", async () => {
  const { driver, calls } = recordingDriver(["0001_gone", "0000_kept"])
  const report = await runMigrations(driver, {
    folder: "/migrations",
    reader: memoryReader({ ...mixedFiles, "0000_kept.sql": "SELECT 1" }),
    async beforeApply({ pending, missing }) {
      assertEquals(pending, ["0002_table", "0003_index"])
      assertEquals(missing, ["0001_gone"])
      // A JavaScript caller can mutate the snapshots despite the readonly types.
      Reflect.set(pending, "length", 0)
      Reflect.set(missing, "length", 0)
      await Promise.resolve()
      calls.push({ method: "approved" })
    },
  })

  assertEquals(calls.map(({ method }) => method), [
    "withLock",
    "createHistoryTable",
    "appliedMigrations",
    "approved",
    "applyInTransaction",
    "applyWithoutTransaction",
  ])
  assertEquals(report, {
    applied: ["0002_table", "0003_index"],
    skipped: ["0000_kept"],
    missing: ["0001_gone"],
  })
})

Deno.test("a renamed migration prevents beforeApply and all file execution", async () => {
  // The renamed file looked new, so its body ran again
  // against a database that already had it — measured: `INSERT INTO counter VALUES (1)`
  // ran twice and the history held both names.
  const body = "INSERT INTO counter VALUES (1)"
  const checksum = await checksumOf(body)
  const { driver, calls } = recordingDriver([{ name: "0001_a", checksum }])

  const error = await assertRejects(
    () =>
      runMigrations(driver, {
        folder: "/migrations",
        reader: memoryReader({ "0001_renamed.sql": body }),
        beforeApply: () => Promise.reject(new Error("unexpected beforeApply")),
      }),
    MigrationRenamedError,
    "has the body of 0001_a",
  )

  assertStrictEquals(error.recordedName, "0001_a")
  assertStrictEquals(error.pendingName, "0001_renamed")
  assertStrictEquals(error.checksum, checksum)
  assertEquals(calls.filter((call) => call.method.startsWith("apply")), [])
})

Deno.test("a new migration that repeats a still-present migration's body is applied", async () => {
  // The limit of the rename check, written down rather than implied. A body shared with a
  // migration whose file is still on disk is a copy, not a rename — two `ANALYZE` files
  // are a legitimate thing to have — so only a history row with no file triggers it.
  const body = "ANALYZE"
  const { driver } = recordingDriver([{ name: "0001_a", checksum: await checksumOf(body) }])

  const report = await runMigrations(driver, {
    folder: "/migrations",
    reader: memoryReader({ "0001_a.sql": body, "0002_b.sql": body }),
  })

  assertEquals(report, { applied: ["0002_b"], skipped: ["0001_a"], missing: [] })
})

Deno.test("renaming only the transaction mode is not read as a rename", async () => {
  // `parseMigrationName` strips `.no_transaction` before the history name, so switching a
  // migration's transaction mode keeps its row. The rename check must not undo that.
  const body = "CREATE INDEX CONCURRENTLY idx ON one (id)"
  const { driver } = recordingDriver([{ name: "0001_one", checksum: await checksumOf(body) }])

  const report = await runMigrations(driver, {
    folder: "/migrations",
    reader: memoryReader({ "0001_one.no_transaction.sql": body }),
  })

  assertEquals(report, { applied: [], skipped: ["0001_one"], missing: [] })
})

Deno.test("whitespace alone is enough to count as an edit", async () => {
  const applied = "CREATE TABLE one (id INTEGER)"
  const { driver } = recordingDriver([{ name: "0001_one", checksum: await checksumOf(applied) }])

  await assertRejects(
    () =>
      runMigrations(driver, {
        folder: "/migrations",
        reader: memoryReader({ "0001_one.sql": `${applied}\n` }),
      }),
    MigrationEditedError,
  )
})

Deno.test("a history row written before checksums existed is not checked", async () => {
  // `null` is unknown, not "matches". The alternative — back-filling the row from the
  // file in front of the runner — would record the current file as the one that ran,
  // which is the assumption the check exists to stop making.
  const { driver } = recordingDriver([{ name: "0001_one", checksum: null }])

  const report = await runMigrations(driver, {
    folder: "/migrations",
    reader: memoryReader({ "0001_one.sql": "CREATE TABLE one (id INTEGER, changed TEXT)" }),
  })

  assertEquals(report, { applied: [], skipped: ["0001_one"], missing: [] })
})

Deno.test("the checksum a driver records is the SHA-256 of the body it was given", async () => {
  const body = "CREATE TABLE one (id INTEGER)"
  const seen: Migration[] = []
  const { driver } = recordingDriver()
  driver.applyInTransaction = (migration: Migration) => {
    seen.push(migration)
    return Promise.resolve()
  }

  await runMigrations(driver, {
    folder: "/migrations",
    reader: memoryReader({ "0001_one.sql": body }),
  })

  assertStrictEquals(seen.length, 1)
  assertStrictEquals(seen[0].checksum, await checksumOf(body))
  // A known vector, so the hash cannot drift to another algorithm unnoticed.
  assertStrictEquals(
    await checksumOf(""),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  )
})

/**
 * The real SQLite driver, with every statement it receives recorded.
 *
 * This is what makes the transaction claim falsifiable: a driver double reports which
 * *method* the runner called, while this reports the `BEGIN`/`COMMIT` the database
 * actually saw.
 */
async function recordingSqlite() {
  const real = await createNodeSqliteDriver({ path: ":memory:" })
  const statements: string[] = []
  const db = new SqliteDb({
    exec: (sql: string) => {
      statements.push(sql)
      return real.exec(sql)
    },
    prepare: (sql: string) => real.prepare(sql),
    close: () => real.close(),
  }, ":memory:")
  return {
    statements,
    db,
    migrations: (table = "migrations") => new SqliteMigrationDriver({ db, table }),
  }
}

Deno.test("the SQLite migrator wraps a transactional migration in BEGIN and COMMIT", async () => {
  const { db, migrations, statements } = await recordingSqlite()
  const report = await runMigrations(migrations(), {
    folder: "/migrations",
    reader: memoryReader({ "0001_one.sql": "CREATE TABLE one (id INTEGER)" }),
  })

  assertEquals(report.applied, ["0001_one"])
  // The history table is created first; everything after it disables foreign keys,
  // runs the transaction around the migration and its history insert, and turns them
  // back on.
  assertEquals(statements.slice(1), [
    "PRAGMA foreign_keys = OFF",
    "BEGIN IMMEDIATE",
    "CREATE TABLE one (id INTEGER)",
    "COMMIT",
    "PRAGMA foreign_keys = ON",
  ])
  assertEquals(await appliedNames(migrations()), ["0001_one"])
  await db.close()
})

Deno.test("the SQLite migrator runs a no_transaction migration with no BEGIN and no COMMIT", async () => {
  const { db, migrations, statements } = await recordingSqlite()
  const report = await runMigrations(migrations(), {
    folder: "/migrations",
    reader: memoryReader({
      "0002_vacuum.no_transaction.sql": "CREATE TABLE two (id INTEGER)",
    }),
  })

  assertEquals(report.applied, ["0002_vacuum"])
  assertEquals(statements.slice(1), ["CREATE TABLE two (id INTEGER)"])
  assertEquals(statements.filter((sql) => sql.startsWith("BEGIN") || sql === "COMMIT"), [])
  assertEquals(await appliedNames(migrations()), ["0002_vacuum"])
  await db.close()
})

Deno.test("the SQLite migrator rolls a failing migration back and records nothing", async () => {
  const { db, migrations, statements } = await recordingSqlite()
  const reader = memoryReader({
    "0001_broken.sql": "CREATE TABLE one (id INTEGER);\nCREATE TABLE one (id INTEGER);\n",
  })

  let message = ""
  try {
    await runMigrations(migrations(), { folder: "/migrations", reader })
  } catch (error) {
    message = (error as Error).message
  }

  assertMatch(message, /table one already exists/)
  assertEquals(statements.includes("ROLLBACK"), true)
  assertEquals(await appliedNames(migrations()), [])
  await db.close()
})

Deno.test("two SQLite runners started together apply each migration once", async () => {
  // Measured on `5c7a40f`: the body ran twice — `INSERT INTO counter` inserted two rows
  // — and the second runner then failed on `UNIQUE constraint failed: migrations.name`.
  // Both runners had read an empty history before either wrote to it, which is what the
  // barrier below makes certain rather than likely.
  const { db, migrations } = await recordingSqlite()
  await db.exec("CREATE TABLE counter (id INTEGER PRIMARY KEY AUTOINCREMENT)")
  const race = migrationRace({
    // A `.no_transaction` migration on purpose: its body and its history row are separate
    // statements, so the `UNIQUE` constraint on the name cannot undo a doubled body.
    "0001_bump.no_transaction.sql": "INSERT INTO counter DEFAULT VALUES",
  }, 2)
  const options = { folder: "/migrations", reader: race.reader }

  const outcomes = await Promise.all([
    runMigrations(race.gate(migrations()), options),
    runMigrations(race.gate(migrations()), options),
  ])

  assertEquals(outcomes.map((report) => report.applied).flat(), ["0001_bump"])
  assertEquals(outcomes.map((report) => report.skipped).flat(), ["0001_bump"])
  assertEquals(await db.queryAll<{ id: number }>("SELECT id FROM counter"), [{ id: 1 }])
  assertEquals(await appliedNames(migrations()), ["0001_bump"])
  await db.close()
})

Deno.test("the SQLite migrator refuses a migration whose file changed after it ran", async () => {
  const { db, migrations } = await recordingSqlite()
  const options = {
    folder: "/migrations",
    reader: memoryReader({ "0001_one.sql": "CREATE TABLE one (id INTEGER)" }),
  }
  await runMigrations(migrations(), options)

  await assertRejects(
    () =>
      runMigrations(migrations(), {
        folder: "/migrations",
        reader: memoryReader({ "0001_one.sql": "CREATE TABLE one (id INTEGER, extra TEXT)" }),
      }),
    MigrationEditedError,
    "0001_one",
  )
  await db.close()
})

Deno.test("the SQLite migrator refuses a renamed migration instead of running it again", async () => {
  // Against the real driver: run again under the new name, `INSERT INTO counter VALUES (1)`
  // would leave the table with rows [1, 2, 1].
  const { db, migrations } = await recordingSqlite()
  await db.exec("CREATE TABLE counter (n INTEGER)")
  const body = "INSERT INTO counter VALUES (1)"
  await runMigrations(migrations(), {
    folder: "/migrations",
    reader: memoryReader({ "0001_a.sql": body }),
  })

  const error = await assertRejects(
    () =>
      runMigrations(migrations(), {
        folder: "/migrations",
        reader: memoryReader({ "0001_renamed.sql": body }),
      }),
    MigrationRenamedError,
    "0001_a",
  )

  assertStrictEquals(error.pendingName, "0001_renamed")
  // The body ran once, and the history still holds only the name it ran under.
  assertEquals((await db.queryAll<{ n: number }>("SELECT n FROM counter")).map((row) => row.n), [1])
  assertEquals(await appliedNames(migrations()), ["0001_a"])
  await db.close()
})

Deno.test("the SQLite migrator reports an applied migration whose file was deleted", async () => {
  const { db, migrations } = await recordingSqlite()
  await runMigrations(migrations(), {
    folder: "/migrations",
    reader: memoryReader({ "0001_gone.sql": "CREATE TABLE one (id INTEGER)" }),
  })

  const report = await runMigrations(migrations(), {
    folder: "/migrations",
    reader: memoryReader({ "0002_new.sql": "CREATE TABLE two (id INTEGER)" }),
  })

  assertEquals(report, { applied: ["0002_new"], skipped: [], missing: ["0001_gone"] })
  await db.close()
})

Deno.test("the SQLite migrator adds the checksum column to a table that predates it", async () => {
  // The upgrade path a deployment that already ran migrations takes. Without it the
  // drift check would never see a checksum on the databases that most need it.
  const { db, migrations } = await recordingSqlite()
  await db.exec(`
    CREATE TABLE "migrations" (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `)
  await db.execute(`INSERT INTO "migrations" (name) VALUES (?)`, "0001_one")

  const report = await runMigrations(migrations(), {
    folder: "/migrations",
    reader: memoryReader({
      "0001_one.sql": "CREATE TABLE one (id INTEGER)",
      "0002_two.sql": "CREATE TABLE two (id INTEGER)",
    }),
  })

  // The old row is unknown, so it is skipped without a comparison; the new one is
  // recorded with its checksum.
  assertEquals(report, { applied: ["0002_two"], skipped: ["0001_one"], missing: [] })
  assertEquals(await migrations().appliedMigrations(), [
    { name: "0001_one", checksum: null },
    { name: "0002_two", checksum: await checksumOf("CREATE TABLE two (id INTEGER)") },
  ])
  await db.close()
})

Deno.test("the SQLite migrator is idempotent across two runs", async () => {
  const { db, migrations, statements } = await recordingSqlite()
  const options = {
    folder: "/migrations",
    reader: memoryReader({ "0001_one.sql": "CREATE TABLE one (id INTEGER)" }),
  }

  await runMigrations(migrations(), options)
  const before = statements.length
  const second = await runMigrations(migrations(), options)

  assertEquals(second, { applied: [], skipped: ["0001_one"], missing: [] })
  // `createHistoryTable` runs every time and is idempotent by `IF NOT EXISTS`; the
  // migration itself and its `BEGIN`/`COMMIT` are what must not run again. The table
  // name is quoted, which is what the statement's own text shows.
  assertEquals(statements.slice(before), [
    "\n" +
    '      CREATE TABLE IF NOT EXISTS "migrations"\n' +
    "      (\n" +
    "        id         INTEGER PRIMARY KEY AUTOINCREMENT,\n" +
    "        name       TEXT NOT NULL UNIQUE,\n" +
    "        checksum   TEXT,\n" +
    "        created_at TEXT NOT NULL DEFAULT (datetime('now'))\n" +
    "      )\n" +
    "    ",
  ])
  assertEquals(statements.includes("BEGIN IMMEDIATE"), true)
  assertEquals(await appliedNames(migrations()), ["0001_one"])
  await db.close()
})

Deno.test("a SQLite migration rebuilding a parent keeps CASCADE and SET NULL rows", async () => {
  const { db, migrations } = await recordingSqlite()
  await db.exec("PRAGMA foreign_keys = ON")
  await db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE notes (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE TABLE audit (
      id INTEGER PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL
    );
    INSERT INTO users (id, name) VALUES (1, 'Alice');
    INSERT INTO notes (id, user_id) VALUES (10, 1);
    INSERT INTO audit (id, user_id) VALUES (20, 1);
  `)

  const report = await runMigrations(migrations(), {
    folder: "/migrations",
    reader: memoryReader({
      "0001_rebuild_users.sql": `
        CREATE TABLE users_new (
          id INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'member'
        );
        INSERT INTO users_new (id, name) SELECT id, name FROM users;
        DROP TABLE users;
        ALTER TABLE users_new RENAME TO users;
      `,
    }),
  })

  assertEquals(report.applied, ["0001_rebuild_users"])
  assertEquals(await db.queryAll("SELECT id, user_id FROM notes"), [{ id: 10, user_id: 1 }])
  assertEquals(await db.queryAll("SELECT id, user_id FROM audit"), [{ id: 20, user_id: 1 }])
  assertEquals(await db.foreignKeysEnabled(), true)
  await db.close()
})

Deno.test("a SQLite migration leaving a dangling foreign key rolls back", async () => {
  const { db, migrations } = await recordingSqlite()
  await db.exec("PRAGMA foreign_keys = ON")
  await db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE notes (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE
    );
    INSERT INTO users (id, name) VALUES (1, 'Alice'), (2, 'Bob');
    INSERT INTO notes (id, user_id) VALUES (10, 1), (11, 2);
  `)

  await assertRejects(
    () =>
      runMigrations(migrations(), {
        folder: "/migrations",
        reader: memoryReader({
          "0001_drop_user_2.sql": `
            CREATE TABLE users_new (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
            INSERT INTO users_new (id, name) SELECT id, name FROM users WHERE id = 1;
            DROP TABLE users;
            ALTER TABLE users_new RENAME TO users;
          `,
        }),
      }),
    Error,
    "foreign key check failed",
  )

  assertEquals(await db.queryAll("SELECT id FROM users ORDER BY id"), [{ id: 1 }, { id: 2 }])
  assertEquals(await db.queryAll("SELECT id, user_id FROM notes ORDER BY id"), [
    { id: 10, user_id: 1 },
    { id: 11, user_id: 2 },
  ])
  assertEquals(await appliedNames(migrations()), [])
  assertEquals(await db.foreignKeysEnabled(), true)
  await db.close()
})

Deno.test("a failing SQLite migration restores foreign key enforcement", async () => {
  const { db, migrations } = await recordingSqlite()
  await db.exec("PRAGMA foreign_keys = ON")

  await assertRejects(
    () =>
      runMigrations(migrations(), {
        folder: "/migrations",
        reader: memoryReader({
          "0001_bad.sql": "CREATE TABLE broken (id INTEGER); SELECT * FROM missing_table;",
        }),
      }),
    Error,
    "no such table: missing_table",
  )

  assertEquals(await appliedNames(migrations()), [])
  assertEquals(await db.foreignKeysEnabled(), true)
  await db.close()
})

Deno.test("a SQLite migration leaves foreign keys off when they were already off", async () => {
  const { db, migrations, statements } = await recordingSqlite()
  await db.exec("PRAGMA foreign_keys = OFF")
  statements.length = 0

  await runMigrations(migrations(), {
    folder: "/migrations",
    reader: memoryReader({ "0001_one.sql": "CREATE TABLE one (id INTEGER)" }),
  })

  assertEquals(statements.slice(1), [
    "BEGIN IMMEDIATE",
    "CREATE TABLE one (id INTEGER)",
    "COMMIT",
  ])
  assertEquals(await db.foreignKeysEnabled(), false)
  await db.close()
})
