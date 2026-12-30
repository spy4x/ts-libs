/**
 * The Postgres smoke test of the integration tier.
 *
 * `server/db/postgres.test.ts` asserts the options object the driver is handed and
 * says so in its own header: "the claim that they reach the wire is the one thing
 * here a reviewer should treat as untested". This is the test that opens the socket.
 * It covers a round trip, cancellation during preparation and failures at commit.
 *
 * Isolation: every run creates its own schema or table with a random suffix and drops
 * it in a `finally`. Two runs against the same container never see each other's
 * tables.
 */

import { assert, assertEquals, assertRejects } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import postgres from "postgres"
import { postgresSettings, requireReachable, uniqueIdentifier } from "@integration-testing"
import type { Sql } from "./ports.ts"
import { buildPostgresOptions, createSql } from "./postgres.ts"

describe("postgres against a real server", () => {
  it("writes a row in its own schema and reads it back", async () => {
    const settings = postgresSettings()
    await requireReachable(settings.address)

    const schema = uniqueIdentifier("it_db")
    // One connection, so the `client_min_messages` below holds for every statement
    // this test sends: `DROP SCHEMA … CASCADE` is otherwise a page of NOTICE output.
    const sql = createSql({ connection: settings.connection, max: 1, applicationName: schema })

    try {
      await sql`SET client_min_messages = warning`
      await sql`CREATE SCHEMA ${sql(schema)}`
      await sql`CREATE TABLE ${sql(schema)}.note (id integer PRIMARY KEY, body text NOT NULL)`
      await sql`INSERT INTO ${sql(schema)}.note (id, body) VALUES (1, ${"written over a socket"})`

      const rows = await sql`SELECT id, body FROM ${sql(schema)}.note ORDER BY id`
      assertEquals(rows.map((row) => ({ id: row.id, body: row.body })), [
        { id: 1, body: "written over a socket" },
      ])
    } finally {
      await sql`DROP SCHEMA IF EXISTS ${sql(schema)} CASCADE`
      await sql.end()
    }
  })

  it("cancels a blocked first read and reuses the backend before unlock", async () => {
    const settings = postgresSettings()
    await requireReachable(settings.address)
    const table = uniqueIdentifier("it_db_cancel")
    const options = { connection: settings.connection, max: 1 }
    const owner = createSql(options)
    const reader = postgres({ ...buildPostgresOptions(options), query_timeout: 2 })

    try {
      await owner`CREATE TABLE ${owner(table)} (id integer PRIMARY KEY)`
      // A broken driver still gets a server error (55P03) instead of waiting forever.
      await reader`SET lock_timeout = '8s'`
      const [{ pid }] = await reader`SELECT pg_backend_pid() AS pid`
      await owner.begin(async (tx) => {
        await tx`LOCK TABLE ${tx(table)} IN ACCESS EXCLUSIVE MODE`
        // No warm-up: the lock must block Describe, before the first Execute (#1859).
        const read = assertRejects(() => reader`SELECT id FROM ${reader(table)} WHERE id = ${1}`)
        let blocked = false
        const deadline = Date.now() + 4000
        while (!blocked && Date.now() < deadline) {
          const [row] = await tx`SELECT pg_backend_pid() = ANY(pg_blocking_pids(${pid})) AS blocked`
          blocked = row.blocked
          if (!blocked) await new Promise((resolve) => setTimeout(resolve, 10))
        }
        const error = await read as { code?: string; cause?: { code?: string } }
        assert(blocked, "The reader never waited on the table lock")
        assertEquals(error.code, "QUERY_TIMEOUT")
        assertEquals(error.cause?.code, "57014")
        const [next] = await reader`SELECT pg_backend_pid() AS pid`
        assertEquals(next.pid, pid)
      })
    } finally {
      await owner`DROP TABLE IF EXISTS ${owner(table)}`
      await Promise.all([reader.end(), owner.end()])
    }
  })
})

/** The ways a single write reaches the server, each against a schema whose `c.p` is deferred. */
const DEFERRED_WRITES: Array<[string, (sql: Sql, schema: string) => Promise<unknown>]> = [
  ["a tagged template", (sql, schema) => sql`INSERT INTO ${sql(schema)}.c (id, p) VALUES (1, 9)`],
  [
    "a parameterised sql.unsafe",
    (sql, schema) => sql.unsafe(`INSERT INTO ${schema}.c (id, p) VALUES ($1, $2)`, [1, 9]),
  ],
  [
    "sql.begin",
    (sql, schema) => sql.begin((tx) => tx`INSERT INTO ${tx(schema)}.c (id, p) VALUES (1, 9)`),
  ],
]

describe("postgres against a real server — a deferred constraint at implicit commit", () => {
  // `postgres@3.4.7` resolved a single statement from the server's `CommandComplete`, which
  // arrives before the implicit commit that checks a `DEFERRABLE INITIALLY DEFERRED` constraint,
  // so a write that commit refused was reported as saved (porsager/postgres#1117, #134 here).
  // 4.2.0 rejects it on every path; these tests keep it that way.
  for (const [path, write] of DEFERRED_WRITES) {
    it(`rejects a write through ${path} that the commit refused, and writes nothing`, async () => {
      const settings = postgresSettings()
      await requireReachable(settings.address)

      const schema = uniqueIdentifier("it_db_deferred")
      const sql = createSql({ connection: settings.connection, max: 1, applicationName: schema })

      try {
        await sql`SET client_min_messages = warning`
        await sql`CREATE SCHEMA ${sql(schema)}`
        await sql`CREATE TABLE ${sql(schema)}.p (id int PRIMARY KEY)`
        await sql`
          CREATE TABLE ${sql(schema)}.c (
            id int PRIMARY KEY,
            p  int REFERENCES ${sql(schema)}.p (id) DEFERRABLE INITIALLY DEFERRED
          )
        `

        // No parent row 9 exists, so the deferred foreign-key check fails at the commit.
        const error = await assertRejects(() => write(sql, schema))
        assertEquals((error as { code?: unknown }).code, "23503")

        const rows = await sql`SELECT id FROM ${sql(schema)}.c`
        assertEquals(rows.length, 0)
      } finally {
        await sql`DROP SCHEMA IF EXISTS ${sql(schema)} CASCADE`
        await sql.end()
      }
    })
  }
})
