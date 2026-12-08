/**
 * The Postgres {@link QuotaStore}: the counters of `@spy4x/server/quota`'s meter in one table,
 * shared by every server instance on the database and kept across a restart.
 *
 * The table, with these exact column names (`period` holds `QuotaKey.window`, a reserved word in
 * SQL):
 *
 * ```sql
 * CREATE TABLE quota (
 *   principal TEXT NOT NULL,
 *   period    TEXT NOT NULL,
 *   used      BIGINT NOT NULL DEFAULT 0,
 *   PRIMARY KEY (principal, period)
 * );
 * ```
 *
 * Each method is one statement, so parallel reservations on any number of connections never grant
 * more than the limit. A refused reservation inserts no row, and a release never creates one.
 *
 * ```ts
 * import { createQuotaMeter } from "@spy4x/server/quota"
 * import { createPostgresQuotaStore } from "@spy4x/server/quota/postgres"
 * import type { Sql } from "@spy4x/server/db"
 *
 * declare const sql: Sql
 *
 * const meter = createQuotaMeter({
 *   policy: { limit: 1_000_000, windowSeconds: 30 * 24 * 60 * 60 },
 *   store: createPostgresQuotaStore({ sql, table: "quota" }),
 *   meteredResourceAvailable: true,
 * })
 * ```
 *
 * The table and schema names are validated as lower-case identifiers and sent through the driver's
 * identifier quoting, never spliced into the SQL text. One that the client's own column transform
 * (such as `postgres.camel`) would rewrite is refused too.
 *
 * @module
 */

import { type } from "arktype"
import type { Sql, Transaction } from "./db/index.ts"
import { expectRowShape, identifierRewrittenBy } from "./db/postgres-migrate.ts"
import type { QuotaKey, QuotaStore } from "./quota-types.ts"

/** Options for {@link createPostgresQuotaStore}. */
export interface PostgresQuotaStoreOptions {
  /** The pool, or a transaction handle when the counters should commit with the caller's work. */
  sql: Sql | Transaction
  /** The table holding the counters, shaped as the module doc shows. */
  table: string
  /** The table's schema. Defaults to the connection's `search_path`. */
  schema?: string
}

const identifier = type(/^[a-z_][a-z0-9_]{0,62}$/)

function checkIdentifier(sql: Sql | Transaction, role: string, name: string): string {
  if (identifier(name) instanceof type.errors) {
    throw new TypeError(
      `quota ${role} name ${JSON.stringify(name)} must be a lower-case identifier of 1 to 63 ` +
        `characters: letters, digits and underscores, not starting with a digit`,
    )
  }
  const rewritten = identifierRewrittenBy(sql, name)
  if (rewritten !== undefined) {
    throw new TypeError(
      `this client's transform.column.to would send the quota ${role} name ` +
        `${JSON.stringify(name)} as ${JSON.stringify(rewritten)}; use a client without it`,
    )
  }
  return name
}

/** The `used` of a returned row; postgres.js sends a `BIGINT` as a string. */
function readUsed(rows: unknown[][]): number | undefined {
  if (rows[0] === undefined) return undefined
  const value = expectRowShape("quota counter", rows[0], 1)[0]
  const used = typeof value === "string" || typeof value === "number" ? Number(value) : NaN
  if (!Number.isSafeInteger(used) || used < 0) {
    throw new TypeError(`quota counter ${JSON.stringify(value)} is not a count`)
  }
  return used
}

/**
 * Builds a `QuotaStore` over the counters table the module doc shows. Throws a `TypeError` for a
 * table or schema name that is not a plain lower-case identifier, or that the client's column
 * transform would rewrite. A counter the database returns that is not a safe non-negative integer
 * rejects the call with a `TypeError`.
 */
export function createPostgresQuotaStore(options: PostgresQuotaStoreOptions): QuotaStore {
  const { sql } = options
  const table = checkIdentifier(sql, "table", options.table)
  const schema = options.schema === undefined
    ? undefined
    : checkIdentifier(sql, "schema", options.schema)
  const target = sql(schema === undefined ? table : `${schema}.${table}`)

  const read = async ({ principal, window }: QuotaKey): Promise<number> =>
    readUsed(
      await sql`
        SELECT used FROM ${target} WHERE principal = ${principal} AND period = ${window}
      `.values(),
    ) ?? 0

  return {
    read,
    increment: async ({ principal, window }, count) =>
      readUsed(
        await sql`
          INSERT INTO ${target} AS t (principal, period, used)
          VALUES (${principal}, ${window}, ${count}::bigint)
          ON CONFLICT (principal, period) DO UPDATE SET used = t.used + EXCLUDED.used
          RETURNING used
        `.values(),
      ) ?? 0,
    // `INSERT … SELECT … WHERE` inserts nothing for a count above the limit; a plain `VALUES`
    // would insert it on a missing key, since the `DO UPDATE … WHERE` only guards a conflict.
    reserve: async (key, count, limit) => {
      const used = readUsed(
        await sql`
          INSERT INTO ${target} AS t (principal, period, used)
          SELECT ${key.principal}::text, ${key.window}::text, ${count}::bigint
          WHERE ${count}::bigint <= ${limit}::bigint
          ON CONFLICT (principal, period) DO UPDATE SET used = t.used + EXCLUDED.used
          WHERE t.used + EXCLUDED.used <= ${limit}::bigint
          RETURNING used
        `.values(),
      )
      return used === undefined
        ? { granted: false, used: await read(key) }
        : { granted: true, used }
    },
    release: async ({ principal, window }, count) =>
      readUsed(
        await sql`
          UPDATE ${target} SET used = GREATEST(used - ${count}::bigint, 0)
          WHERE principal = ${principal} AND period = ${window}
          RETURNING used
        `.values(),
      ) ?? 0,
  }
}
