import { type } from "arktype"
import type { Sql, Transaction } from "./index.ts"
import { identifierRewrittenBy } from "./postgres-migrate.ts"

const identifier = type(/^[a-z_][a-z0-9_]{0,62}$/)

/** Reject store names that Postgres would truncate or the client would rewrite. */
export function checkIdentifier(sql: Sql | Transaction, role: string, name: string): string {
  if (identifier(name) instanceof type.errors) {
    throw new TypeError(
      `${role} name ${JSON.stringify(name)} must be a lower-case identifier of 1 to 63 ` +
        `characters: letters, digits and underscores, not starting with a digit`,
    )
  }
  const rewritten = identifierRewrittenBy(sql, name)
  if (rewritten !== undefined) {
    throw new TypeError(
      `this client's transform.column.to would send the ${role} name ` +
        `${JSON.stringify(name)} as ${JSON.stringify(rewritten)}; use a client without it`,
    )
  }
  return name
}
