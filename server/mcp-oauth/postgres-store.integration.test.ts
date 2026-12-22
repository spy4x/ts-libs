import { expect } from "@std/expect"
import { afterEach, beforeEach, describe, it } from "@std/testing/bdd"
import postgres from "postgres"
import { buildPostgresOptions, type Sql } from "../db/index.ts"
import { postgresSettings, requireReachable, uniqueIdentifier } from "@integration-testing"
import {
  MCP_OAUTH_POSTGRES_SCHEMA,
  PostgresOAuthStore,
} from "@spy4x/server/mcp-oauth/postgres-store"
import {
  describeOAuthStoreContract,
  grant,
  manualClock,
  pending,
  refresh,
} from "./store-contract.test.ts"

describe("PostgresOAuthStore", () => {
  let sql: Sql
  let schema: string

  beforeEach(async () => {
    const settings = postgresSettings()
    await requireReachable(settings.address)
    schema = uniqueIdentifier("it_oauth")
    sql = postgres({
      ...buildPostgresOptions({ connection: settings.connection, transform: postgres.camel }),
      connection: { search_path: schema },
      onnotice: () => {},
    }) as Sql
    await sql`CREATE SCHEMA ${sql(schema)}`
    await sql.unsafe(MCP_OAUTH_POSTGRES_SCHEMA)
  })

  afterEach(async () => {
    try {
      await sql`DROP SCHEMA ${sql(schema)} CASCADE`
    } finally {
      await sql.end()
    }
  })

  describeOAuthStoreContract("Postgres", (clock) => new PostgresOAuthStore({ sql, clock }))

  it("rejects a transaction that could roll back the password attempt count", async () => {
    await sql.begin((tx) => {
      // @ts-expect-error A JavaScript caller can pass the transaction despite the pool type.
      expect(() => new PostgresOAuthStore({ sql: tx })).toThrow(/needs a pool/)
    })
  })

  it("leaves no grant or tokens after revocation races saves on another store", async () => {
    const clock = manualClock()
    const a = new PostgresOAuthStore({ sql, clock })
    const b = new PostgresOAuthStore({ sql, clock })
    await Promise.all([
      a.saveGrant(grant),
      a.saveAccessToken("a", refresh),
      b.revokeGrant(grant.grantId, grant.expiresAt),
      a.saveRefreshToken("r", refresh),
    ])
    expect(await a.listGrants()).toEqual([])
    expect(await a.findAccessToken("a")).toBeUndefined()
    expect(await a.findRefreshToken("r")).toBeUndefined()
    expect(await a.saveGrant(grant)).toBe(false)
  })

  it("releases just one of two attempts in the same millisecond", async () => {
    const store = new PostgresOAuthStore({ sql, clock: manualClock() })
    const take = () => store.takeAttempt("a", 1_000, 2, 500)
    await Promise.all([take(), take()])
    await store.releaseAttempt("a", 1_000)
    expect(await take()).toBe(0)
    expect(await take()).toBe(500)
  })

  it("preserves opaque state and clears expired records on the next save", async () => {
    const clock = manualClock()
    const store = new PostgresOAuthStore({ sql, clock })
    const record = { ...pending, state: "a_b\u0000" }
    await store.savePending("a", record)
    expect(await store.takePending("a")).toEqual(record)
    await store.savePending("b", pending)
    clock.set(pending.expiresAt)
    await store.saveGrant(grant)
    expect(await store.takePending("b")).toBeUndefined()
  })

  it("propagates database errors instead of accepting an uncounted attempt", async () => {
    const store = new PostgresOAuthStore({ sql })
    await sql`DROP TABLE mcp_oauth`
    await expect(store.takeAttempt("a", 1_000, 2, 500)).rejects.toMatchObject({ code: "42P01" })
  })
})
