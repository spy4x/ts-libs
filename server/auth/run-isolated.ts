// The transaction-or-savepoint rule shared by the Postgres stores of `auth` and `lockout`.
// Internal: no entry point of the package exports this file.

import type { Sql, Transaction } from "../db/index.ts"

/**
 * Runs `body` isolated from the rest of the caller's work, on the handle a store was given
 * (`postgres@4.2.0`):
 *
 * - A pool (`postgres(...)`, `createSql`): `begin` runs `body` in a new transaction on one
 *   connection, and commits when it returns.
 * - A transaction handle (the `tx` inside the caller's `sql.begin`, or a savepoint's handle):
 *   `begin` runs `body` in a savepoint of the caller's transaction. Its writes commit or roll back
 *   with the caller's transaction; when `body` throws, only the savepoint rolls back, so the caller
 *   can catch the error and keep using its transaction.
 * - A reserved connection (`sql.reserve()`) has no `begin`, and is refused with a `TypeError`
 *   rather than written through without a transaction.
 *
 * @param store Names the store in the `TypeError`, such as `"auth store"`.
 */
export async function runIsolated<T>(
  sql: Sql | Transaction,
  body: (tx: Transaction) => Promise<T>,
  store: string,
): Promise<T> {
  if (typeof (sql as { begin?: unknown }).begin !== "function") {
    throw new TypeError(
      `the Postgres ${store} needs a pool or a transaction handle, to open a transaction or a ` +
        "savepoint; this handle has no `begin` (a `sql.reserve()` connection has none)",
    )
  }
  // Both overloads take the same callback; the pool's returns a `Leasing`, which is a promise.
  return (await (sql as Transaction).begin((tx) => body(tx))) as T
}
