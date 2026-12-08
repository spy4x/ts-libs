/**
 * The Postgres `QuotaStore` against a real server.
 *
 * Isolation: every test creates its own schema from `uniqueIdentifier` and drops it in a `finally`.
 * The pool has ten connections, each with `search_path` set to that schema, so parallel
 * reservations really do arrive on separate connections.
 */

import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import postgres from "postgres"
import { buildPostgresOptions, type Sql } from "./db/index.ts"
import { postgresSettings, requireReachable, uniqueIdentifier } from "@integration-testing"
import { createQuotaMeter, QuotaDecision, QuotaPrincipalKind } from "./quota.ts"
import { createPostgresQuotaStore } from "./quota-postgres.ts"
import type { QuotaStore } from "./quota-types.ts"

const POOL_SIZE = 10

interface Database {
  sql: Sql
  store: QuotaStore
  /** Every row of the table, as `[principal, period, used]`, in key order. */
  rows(): Promise<unknown[][]>
  close(): Promise<void>
}

/** A pool on a fresh schema with the documented table. `close` ends the pool and drops the schema. */
async function openDatabase(): Promise<Database> {
  const settings = postgresSettings()
  await requireReachable(settings.address)

  const schema = uniqueIdentifier("it_quota")
  const admin = postgres({
    ...buildPostgresOptions({ connection: settings.connection, max: 1 }),
    onnotice: () => {},
  }) as unknown as Sql
  await admin`CREATE SCHEMA ${admin(schema)}`

  const sql = postgres({
    ...buildPostgresOptions({ connection: settings.connection, max: POOL_SIZE }),
    connection: { application_name: schema, search_path: schema },
    onnotice: () => {},
  }) as unknown as Sql

  const close = async () => {
    try {
      await sql.end()
      await admin`DROP SCHEMA IF EXISTS ${admin(schema)} CASCADE`
    } finally {
      await admin.end()
    }
  }
  try {
    await sql`
      CREATE TABLE quota (
        principal TEXT NOT NULL,
        period    TEXT NOT NULL,
        used      BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY (principal, period)
      )
    `
  } catch (error) {
    await close()
    throw error
  }
  return {
    sql,
    store: createPostgresQuotaStore({ sql, table: "quota", schema }),
    rows: async () =>
      (await sql`SELECT principal, period, used FROM quota ORDER BY principal, period`.values())
        .map((row) => [row[0], row[1], Number(row[2])]),
    close,
  }
}

const KEY = { principal: "user:ann", window: "w1" }

describe("Postgres quota store", () => {
  it("reads 0 for a key without a row", async () => {
    const db = await openDatabase()
    try {
      expect(await db.store.read(KEY)).toBe(0)
      expect(await db.rows()).toEqual([])
    } finally {
      await db.close()
    }
  })

  it("increments a missing key to the count and an existing one past any limit", async () => {
    const db = await openDatabase()
    try {
      expect(await db.store.increment(KEY, 3)).toBe(3)
      expect(await db.store.increment(KEY, 1_000_000)).toBe(1_000_003)
      expect(await db.store.read(KEY)).toBe(1_000_003)
    } finally {
      await db.close()
    }
  })

  it("grants a reservation on a missing key when the count fits the limit", async () => {
    const db = await openDatabase()
    try {
      expect(await db.store.reserve(KEY, 4, 10)).toEqual({ granted: true, used: 4 })
      expect(await db.rows()).toEqual([["user:ann", "w1", 4]])
    } finally {
      await db.close()
    }
  })

  it("refuses a reservation on a missing key larger than the limit and creates no row", async () => {
    const db = await openDatabase()
    try {
      expect(await db.store.reserve(KEY, 11, 10)).toEqual({ granted: false, used: 0 })
      expect(await db.rows()).toEqual([])
    } finally {
      await db.close()
    }
  })

  it("grants a reservation that reaches the limit exactly", async () => {
    const db = await openDatabase()
    try {
      await db.store.increment(KEY, 7)
      expect(await db.store.reserve(KEY, 3, 10)).toEqual({ granted: true, used: 10 })
    } finally {
      await db.close()
    }
  })

  it("refuses a reservation that would pass the limit and leaves the counter unchanged", async () => {
    const db = await openDatabase()
    try {
      await db.store.increment(KEY, 7)
      expect(await db.store.reserve(KEY, 4, 10)).toEqual({ granted: false, used: 7 })
      expect(await db.store.read(KEY)).toBe(7)
    } finally {
      await db.close()
    }
  })

  it("grants exactly the limit when far more reservations than connections race", async () => {
    const db = await openDatabase()
    try {
      const answers = await Promise.all(
        Array.from({ length: POOL_SIZE * 2 }, () => db.store.reserve(KEY, 1, 10)),
      )
      expect(answers.filter((answer) => answer.granted).length).toBe(10)
      expect(await db.store.read(KEY)).toBe(10)
    } finally {
      await db.close()
    }
  })

  it("releases down to the difference, stops at zero, and creates no row for a missing key", async () => {
    const db = await openDatabase()
    try {
      await db.store.increment(KEY, 5)
      expect(await db.store.release(KEY, 2)).toBe(3)
      expect(await db.store.release(KEY, 4)).toBe(0)
      const missing = { principal: "user:bob", window: "w1" }
      expect(await db.store.release(missing, 1)).toBe(0)
      expect(await db.rows()).toEqual([["user:ann", "w1", 0]])
    } finally {
      await db.close()
    }
  })

  it("keeps the counters of one principal in two periods apart", async () => {
    const db = await openDatabase()
    try {
      const next = { principal: KEY.principal, window: "w2" }
      await db.store.increment(KEY, 5)
      expect(await db.store.reserve(next, 2, 2)).toEqual({ granted: true, used: 2 })
      expect(await db.store.read(KEY)).toBe(5)
      expect(await db.store.read(next)).toBe(2)
    } finally {
      await db.close()
    }
  })

  it("lets a quota meter spend its budget, then answers Exhausted", async () => {
    const db = await openDatabase()
    try {
      const meter = createQuotaMeter({
        policy: { limit: 3 },
        store: db.store,
        meteredResourceAvailable: true,
        now: () => 0,
      })
      const ann = { kind: QuotaPrincipalKind.User, id: "ann" }
      const decisions = []
      for (let index = 0; index < 4; index += 1) {
        decisions.push((await meter.reserve(ann)).decision)
      }
      expect(decisions).toEqual([
        QuotaDecision.Allowed,
        QuotaDecision.Allowed,
        QuotaDecision.Allowed,
        QuotaDecision.Exhausted,
      ])
      expect((await meter.check(ann)).used).toBe(3)
    } finally {
      await db.close()
    }
  })
})
