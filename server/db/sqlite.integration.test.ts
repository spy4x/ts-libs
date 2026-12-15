/**
 * `SqliteDb.transaction` against a second connection writing to the same file.
 *
 * The second connection runs in a worker (`testing/sqlite-writer-worker.ts`): `node:sqlite`
 * is synchronous, so its blocked write would otherwise freeze the transaction it waits on.
 * A real file is needed because two connections cannot share an in-memory database.
 */

import { assertEquals } from "@std/assert"
import { join } from "@std/path"
import { createScratchFolder, removeScratchFolder } from "@integration-testing"
import { openSqliteDb, removeSqliteFiles } from "./sqlite.ts"
import { createNodeSqliteDriver } from "./testing/node-sqlite-driver.ts"

/**
 * How long the transaction waits for the worker's write, in milliseconds.
 *
 * With `BEGIN IMMEDIATE` the worker cannot write before the transaction commits, so the
 * wait always runs out and the test passes whatever the timing. With a deferred `BEGIN`
 * the worker commits at once and ends the wait early, and the transaction's write then
 * fails. 1000 ms leaves a slow worker time to start; the worker's `busy_timeout` of
 * 5000 ms outlasts the wait plus the commit by a wide margin.
 */
const WAIT_FOR_WORKER_MS = 1000

Deno.test("a transaction that reads, then writes after another connection tried to write, commits", async () => {
  const folder = await createScratchFolder("it_sqlite_lock")
  const worker = new Worker(new URL("./testing/sqlite-writer-worker.ts", import.meta.url), {
    type: "module",
  })
  const messages: unknown[] = []
  let notify = () => {}
  worker.onmessage = (event) => {
    messages.push(event.data)
    notify()
  }
  /** Resolve once the worker has sent `count` messages, or after `ms` when given. */
  const received = (count: number, ms?: number) =>
    new Promise<void>((resolve) => {
      if (messages.length >= count) return resolve()
      const timer = ms === undefined ? undefined : setTimeout(resolve, ms)
      notify = () => {
        if (messages.length < count) return
        clearTimeout(timer)
        resolve()
      }
    })

  const path = join(folder, "lock.sqlite")
  const db = await openSqliteDb({ createDriver: createNodeSqliteDriver, path })
  try {
    await db.exec("CREATE TABLE counter (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)")
    await db.execute("INSERT INTO counter (id, value) VALUES (1, 0)")

    worker.postMessage({ path })
    await received(1)
    assertEquals(messages, ["ready"])

    const seen = await db.transaction(async (transaction) => {
      const before = await transaction.queryOne<{ value: number }>(
        "SELECT value FROM counter WHERE id = 1",
      )
      worker.postMessage("write")
      await received(2, WAIT_FOR_WORKER_MS)
      await transaction.execute("UPDATE counter SET value = value + 1 WHERE id = 1")
      return before?.value
    })
    await received(2)

    assertEquals(seen, 0)
    assertEquals(messages, ["ready", "wrote"])
    assertEquals(await db.queryOne("SELECT value FROM counter WHERE id = 1"), { value: 11 })
  } finally {
    worker.terminate()
    await db.close()
    await removeScratchFolder(folder)
  }
})

Deno.test("a write waits for a lock another connection holds instead of failing", async () => {
  const folder = await createScratchFolder("it_sqlite_busy")
  const worker = new Worker(new URL("./testing/sqlite-writer-worker.ts", import.meta.url), {
    type: "module",
  })
  const messages: unknown[] = []
  let notify = () => {}
  worker.onmessage = (event) => {
    messages.push(event.data)
    notify()
  }
  /** Resolve once the worker has sent `count` messages. */
  const received = (count: number) =>
    new Promise<void>((resolve) => {
      notify = () => {
        if (messages.length >= count) resolve()
      }
      notify()
    })

  const path = join(folder, "busy.sqlite")
  // No hand-written `PRAGMA busy_timeout`: the default `openSqliteDb` applies is under test.
  const db = await openSqliteDb({ createDriver: createNodeSqliteDriver, path })
  try {
    await db.exec("CREATE TABLE counter (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)")
    await db.execute("INSERT INTO counter (id, value) VALUES (1, 0)")
    worker.postMessage({ path })
    await received(1)
    worker.postMessage("hold")
    await received(2)
    assertEquals(messages, ["ready", "holding"])

    // The worker commits 200 ms after "holding"; until then this write meets a held lock.
    await db.transaction(async (transaction) => {
      await transaction.execute("UPDATE counter SET value = value + 1 WHERE id = 1")
    })

    assertEquals(await db.queryOne("SELECT value FROM counter WHERE id = 1"), { value: 1 })
    assertEquals(messages, ["ready", "holding"])
  } finally {
    worker.terminate()
    await db.close()
    await removeScratchFolder(folder)
  }
})

Deno.test("default directory creator and remover touch only what exists", async () => {
  const folder = await createScratchFolder("it_sqlite_files")
  try {
    const path = join(folder, "nested", "deeper", "app.sqlite")
    const db = await openSqliteDb({ createDriver: createNodeSqliteDriver, path })
    await db.exec("CREATE TABLE note (id INTEGER PRIMARY KEY)")
    await db.close()
    // A clean close checkpoints the WAL and removes both sidecars, so only the file is left.
    assertEquals(await removeSqliteFiles(path), [path])
    assertEquals(await removeSqliteFiles(path), [])
  } finally {
    await removeScratchFolder(folder)
  }
})
