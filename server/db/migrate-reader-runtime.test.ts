/**
 * `fileMigrationReader`, the default migration reader, written without `Deno.*` so it runs
 * unchanged on Deno, Node and Bun (#1192).
 *
 * It reads the committed fixtures in `server/db/testing/migrations/` instead of writing a
 * temporary folder: the repo's `test` task has no write access. The path starts at the process
 * working directory, the repository root, because a bundled test's `import.meta.url` may not
 * point at the source file.
 */

import { assertEquals, assertRejects } from "@std/assert"
import { join } from "@std/path"
import { withProperties } from "@integration-testing"
import { workingDirectory } from "@spy4x/platform/server/process"
import { runtimeFileSystem } from "@spy4x/platform/server/runtime-fs"
import { discoverMigrations, fileMigrationReader } from "./migrate.ts"

/** The on-disk fixtures read by these tests. */
const FIXTURE_FOLDER = join(workingDirectory(), "server/db/testing/migrations")

Deno.test("fileMigrationReader reads a real migrations directory", async () => {
  assertEquals(await discoverMigrations({ folder: FIXTURE_FOLDER }), [
    "0001_fixture.sql",
    "0002_fixture.no_transaction.sql",
  ])
  assertEquals(
    await fileMigrationReader.readText(FIXTURE_FOLDER, "0001_fixture.sql"),
    "CREATE TABLE IF NOT EXISTS fixture (id INTEGER PRIMARY KEY) STRICT;\n",
  )
})

Deno.test("fileMigrationReader skips a directory entry", async () => {
  const entries = await fileMigrationReader.list(FIXTURE_FOLDER)
  assertEquals(entries.includes("nested"), false)
})

Deno.test(
  "fileMigrationReader throws for a missing folder instead of listing nothing",
  async () => {
    await assertRejects(
      () => fileMigrationReader.list(`${FIXTURE_FOLDER}/does-not-exist`),
      Error,
      "Migrations folder not found",
    )
  },
)

Deno.test(
  "fileMigrationReader throws when the folder disappears while it is being listed",
  async () => {
    // The folder exists until it is listed: the listing finds nothing because it is gone.
    let listed = false
    const fakes = {
      exists: () => Promise.resolve(!listed),
      readDir: () => {
        listed = true
        return Promise.resolve([])
      },
    }
    await withProperties(runtimeFileSystem, fakes, () =>
      assertRejects(
        () => fileMigrationReader.list("/srv/app/migrations"),
        Error,
        "Migrations folder not found",
      ))
  },
)

Deno.test("fileMigrationReader throws for a missing migration file", async () => {
  await assertRejects(
    () => fileMigrationReader.readText(FIXTURE_FOLDER, "9999_missing.sql"),
    Error,
    "Migration not found",
  )
})
