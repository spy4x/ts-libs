/**
 * A second SQLite connection on its own thread, for `sqlite.integration.test.ts`.
 *
 * `node:sqlite` is synchronous: a write that waits on another connection's lock blocks
 * its whole thread. Run on the test's thread, it would block the very transaction it
 * waits for. Here it blocks only this worker.
 *
 * Messages in: `{ path }` opens the database and answers `"ready"`; `"write"` adds 10 to
 * `counter.value`, closes the connection and answers `"wrote"`; `"hold"` takes the write
 * lock with `BEGIN IMMEDIATE`, answers `"holding"` and commits {@link HOLD_MS} later. A
 * failure answers `{ error }`.
 */

import { createNodeSqliteDriver } from "./node-sqlite-driver.ts"
import type { SqliteDriver } from "../sqlite.ts"

/** The worker scope, typed as far as this file uses it. */
const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<{ path: string } | "write" | "hold">) => void
  postMessage(message: unknown): void
}

/** How long `"hold"` keeps the write lock, in milliseconds. */
const HOLD_MS = 200

let driver: SqliteDriver | undefined

scope.onmessage = async (event) => {
  try {
    if (event.data === "hold") {
      if (driver === undefined) throw new Error("hold before open")
      const held = driver
      await held.exec("BEGIN IMMEDIATE")
      scope.postMessage("holding")
      setTimeout(async () => {
        try {
          await held.exec("COMMIT")
        } catch (error) {
          scope.postMessage({ error: error instanceof Error ? error.message : String(error) })
        }
      }, HOLD_MS)
      return
    }
    if (event.data === "write") {
      if (driver === undefined) throw new Error("write before open")
      await driver.exec("UPDATE counter SET value = value + 10 WHERE id = 1")
      await driver.close()
      scope.postMessage("wrote")
      return
    }
    driver = await createNodeSqliteDriver({ path: event.data.path })
    await driver.exec("PRAGMA journal_mode = WAL")
    await driver.exec("PRAGMA busy_timeout = 5000")
    scope.postMessage("ready")
  } catch (error) {
    scope.postMessage({ error: error instanceof Error ? error.message : String(error) })
  }
}
