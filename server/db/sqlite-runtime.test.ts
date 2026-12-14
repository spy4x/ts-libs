/**
 * The SQLite helpers that touch the process or the file system, written without `Deno.*` so
 * they run unchanged on Deno, Node and Bun (#1172).
 */

import { assertEquals, assertRejects } from "@std/assert"
import { join } from "@std/path"
import { workingDirectory } from "@spy4x/platform/server/process"
import { uuidV7 } from "@spy4x/platform/universal/uuid"
import { openSqliteDb, removeSqliteFiles, resolveSqlitePath, type SqliteDriver } from "./sqlite.ts"

/** A driver that answers nothing, for an open with both pragma checks off. */
const silentDriver: SqliteDriver = {
  exec: () => undefined,
  prepare: () => {
    throw new Error("no statement expected")
  },
  close: () => undefined,
}

/** An error shaped as Node and Bun throw it, with only a `code`. */
function nodeError(code: string): Error {
  return Object.assign(new Error(code), { code })
}

/** A path under a folder that does not exist, so nothing is ever written. */
const missing = join(workingDirectory(), `.missing-${uuidV7()}`, "app.sqlite")

Deno.test("resolveSqlitePath defaults the root to the process working directory", () => {
  assertEquals(resolveSqlitePath(), join(workingDirectory(), "db.sqlite"))
  assertEquals(
    resolveSqlitePath({ path: "data/app.sqlite" }),
    join(workingDirectory(), "data/app.sqlite"),
  )
})

Deno.test("openSqliteDb treats a directory that already exists as created", async () => {
  const db = await openSqliteDb({
    createDriver: () => silentDriver,
    path: "/srv/app/app.sqlite",
    createDirectory: () => {
      throw nodeError("EEXIST")
    },
    foreignKeys: false,
    writeAheadLog: false,
  })
  assertEquals(db.databasePath, "/srv/app/app.sqlite")
  await db.close()
})

Deno.test("openSqliteDb waits for an asynchronous createDirectory and keeps its failure", async () => {
  const created: string[] = []
  const db = await openSqliteDb({
    createDriver: () => {
      assertEquals(created, ["/srv/app"])
      return silentDriver
    },
    path: "/srv/app/app.sqlite",
    createDirectory: async (directory) => {
      await Promise.resolve()
      created.push(directory)
    },
    foreignKeys: false,
    writeAheadLog: false,
  })
  await db.close()

  await assertRejects(
    () =>
      openSqliteDb({
        createDriver: () => silentDriver,
        path: "/srv/app/app.sqlite",
        createDirectory: () => Promise.reject(nodeError("EACCES")),
      }),
    Error,
    "EACCES",
  )
})

Deno.test("removeSqliteFiles skips a file the runtime reports missing", async () => {
  const removed = await removeSqliteFiles("/srv/app/app.sqlite", (file) => {
    if (file.endsWith("-wal")) return Promise.resolve()
    return Promise.reject(nodeError("ENOENT"))
  })
  assertEquals(removed, ["/srv/app/app.sqlite-wal"])
})

Deno.test("removeSqliteFiles rethrows a failure that is not a missing file", async () => {
  await assertRejects(
    () => removeSqliteFiles("/srv/app/app.sqlite", () => Promise.reject(nodeError("EACCES"))),
    Error,
    "EACCES",
  )
})

Deno.test("removeSqliteFiles by default lists nothing for files that do not exist", async () => {
  assertEquals(await removeSqliteFiles(missing), [])
  assertEquals(await removeSqliteFiles(":memory:"), [])
})
