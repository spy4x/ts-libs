import { assertThrows } from "@std/assert"
import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import postgres from "postgres"
import type { Sql } from "./db/index.ts"
import { createPostgresQuotaStore } from "./quota-postgres.ts"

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

/**
 * A fake `sql` that quotes identifiers like postgres.js and answers every statement with `rows`,
 * so a test can hand the store a value the real driver would never return.
 */
function answering(rows: unknown[][]): Sql {
  const fake = (first: unknown) =>
    typeof first === "string" ? { value: `"${first}"` } : { values: () => Promise.resolve(rows) }
  return fake as unknown as Sql
}

const KEY = { principal: "user:ann", window: "w1" }

describe("createPostgresQuotaStore", () => {
  it("accepts a lower-case table and schema name", () => {
    expect(() => createPostgresQuotaStore({ sql: client(), table: "quota", schema: "app_1" })).not
      .toThrow()
  })

  it("refuses a table name that is not a plain lower-case identifier", () => {
    const sql = client()
    for (
      const name of [`x"; DROP TABLE users; --`, "Quota", "a;drop", "a.b", "1t", "", "a".repeat(64)]
    ) {
      assertThrows(
        () => createPostgresQuotaStore({ sql, table: name }),
        TypeError,
        "quota table name",
      )
    }
  })

  it("refuses a schema name that is not a plain lower-case identifier", () => {
    const sql = client()
    for (const name of ["App", "a;drop", "a.b", "", "a".repeat(64)]) {
      assertThrows(
        () => createPostgresQuotaStore({ sql, table: "quota", schema: name }),
        TypeError,
        "quota schema name",
      )
    }
  })

  it("refuses a name the client's column transform would rewrite", () => {
    const sql = client({ transform: { column: { to: (name: string) => `${name}_x` } } })
    assertThrows(
      () => createPostgresQuotaStore({ sql, table: "quota" }),
      TypeError,
      "this client's transform.column.to would send the quota table name",
    )
  })

  it("throws a TypeError when the driver's used value is not a safe count", async () => {
    for (const used of ["1.5", "-1", "abc", "9007199254740993", null]) {
      const store = createPostgresQuotaStore({ sql: answering([[used]]), table: "quota" })
      await expect(store.read(KEY)).rejects.toThrow(TypeError)
      await expect(store.increment(KEY, 1)).rejects.toThrow(TypeError)
    }
  })

  it("throws when the driver returns a row of the wrong shape", async () => {
    const store = createPostgresQuotaStore({ sql: answering([["1", "2"]]), table: "quota" })
    await expect(store.read(KEY)).rejects.toThrow()
  })
})
