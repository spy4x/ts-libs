import { assertThrows } from "@std/assert"
import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import postgres from "postgres"
import type { Sql } from "../db/index.ts"
import { createPostgresLockoutStore } from "./postgres.ts"

/** A client that never connects: building the store sends no statement. */
function client(options: postgres.Options<Record<string, never>> = {}): Sql {
  return postgres({
    host: "127.0.0.1",
    port: 1,
    user: "nobody",
    database: "none",
    ...options,
  }) as unknown as Sql
}

describe("createPostgresLockoutStore", () => {
  it("accepts lower-case table, schema and column names", () => {
    expect(() =>
      createPostgresLockoutStore({
        sql: client(),
        table: "user_totp",
        schema: "app_1",
        columns: { subject: "user_id" },
      })
    ).not.toThrow()
  })

  it("refuses a table, schema or column name that is not a plain lower-case identifier", () => {
    const sql = client()
    for (const name of [`x"; DROP TABLE users; --`, "Users", "a.b", "1table", "", "a".repeat(64)]) {
      assertThrows(
        () => createPostgresLockoutStore({ sql, table: name }),
        TypeError,
        "lockout table name",
      )
      assertThrows(
        () => createPostgresLockoutStore({ sql, table: "t", schema: name }),
        TypeError,
        "lockout schema name",
      )
      assertThrows(
        () => createPostgresLockoutStore({ sql, table: "t", columns: { failures: name } }),
        TypeError,
        "lockout failures column name",
      )
    }
  })

  it("refuses a name the client's column transform would rewrite", () => {
    const sql = client({ transform: { column: { to: (name: string) => `${name}_x` } } })
    assertThrows(
      () => createPostgresLockoutStore({ sql, table: "lockouts" }),
      TypeError,
      "this client's transform.column.to would send the lockout table name",
    )
  })

  it("with poolOnly, accepts a pool and refuses a transaction handle or reserved connection", () => {
    expect(() => createPostgresLockoutStore({ sql: client(), table: "t", poolOnly: true })).not
      .toThrow()
    // Each handle forwards to a real client, so it passes every other check of the constructor:
    // only the missing `reserve` can make it throw. The methods are those of `postgres@4.2.0`,
    // whose transaction handle has a `begin` of its own (it opens a savepoint).
    const pool = client()
    const handle = (extra: Record<string, unknown>) =>
      Object.assign(
        (...args: unknown[]) => (pool as unknown as (...a: unknown[]) => unknown)(...args),
        extra,
      ) as unknown as Sql
    const transaction = handle({ begin: () => {}, savepoint: () => {} })
    const reserved = handle({ release: () => {} })
    expect(() =>
      createPostgresLockoutStore({
        sql: handle({ begin: () => {}, reserve: () => {} }),
        table: "t",
        poolOnly: true,
      })
    ).not.toThrow()
    for (const sql of [transaction, reserved]) {
      expect(() => createPostgresLockoutStore({ sql, table: "t", poolOnly: true })).toThrow(
        /poolOnly and needs a pool/,
      )
    }
  })
})
