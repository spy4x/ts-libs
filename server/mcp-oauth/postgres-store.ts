/**
 * A persistent MCP OAuth store shared by servers using the same Postgres schema.
 *
 * Run `MCP_OAUTH_POSTGRES_SCHEMA` in a migration before opening the store. All pool
 * connections must use the same search path. Pending consents have no count cap, so
 * rate-limit `/authorize`. Writes reclaim expired rows through the expiry index.
 * @module
 */

import { type Clock, systemClock } from "@spy4x/platform/universal/time"
import type { Sql, Transaction } from "../db/index.ts"
import type {
  AccessTokenRecord,
  ApprovalCodeRecord,
  CodeRecord,
  GrantRecord,
  OAuthStore,
  PendingAuthorization,
  RefreshTokenRecord,
} from "./model.ts"

/** Tables and indexes for {@link PostgresOAuthStore}. Times are epoch milliseconds. */
export const MCP_OAUTH_POSTGRES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS mcp_oauth (
    kind text NOT NULL,
    key text NOT NULL,
    payload text NOT NULL,
    expires_at bigint NOT NULL,
    grant_id text,
    PRIMARY KEY (kind, key)
  );
  CREATE INDEX IF NOT EXISTS mcp_oauth_expiry ON mcp_oauth (expires_at);
  CREATE INDEX IF NOT EXISTS mcp_oauth_grant ON mcp_oauth (grant_id) WHERE grant_id IS NOT NULL;
`

/** Options for {@link PostgresOAuthStore}. */
export interface PostgresOAuthStoreOptions {
  /** A postgres.js pool. The caller owns and closes it. */
  sql: Sql
  /** The clock for expiry and redemption. Defaults to the system clock. */
  clock?: Clock
}

/** Stores OAuth records as JSON text so a client's JSON transforms cannot rename their fields. */
export class PostgresOAuthStore implements OAuthStore {
  readonly #sql: Sql
  readonly #clock: Clock

  /** Uses the caller's pool and rejects transaction handles. */
  constructor({ sql, clock = systemClock }: PostgresOAuthStoreOptions) {
    if (typeof sql.reserve !== "function") throw new TypeError("PostgresOAuthStore needs a pool")
    this.#sql = sql
    this.#clock = clock
  }

  async savePending(key: string, record: PendingAuthorization): Promise<void> {
    await this.#prune()
    await write(this.#sql, "pending", key, record, record.expiresAt)
  }

  async takePending(key: string): Promise<PendingAuthorization | undefined> {
    const record = await this.#take("pending", key)
    return record && { state: undefined, ...record }
  }

  async saveApprovalCode(key: string, record: ApprovalCodeRecord): Promise<void> {
    await this.#prune()
    await write(this.#sql, "approval", key, record, record.expiresAt)
  }

  takeApprovalCode(key: string): Promise<ApprovalCodeRecord | undefined> {
    return this.#take("approval", key)
  }

  async #take(kind: string, key: string) {
    const [row] = await this.#sql`
      DELETE FROM mcp_oauth WHERE kind = ${kind} AND key = ${key} RETURNING payload
    `
    return row && JSON.parse(row.payload)
  }

  async saveCode(key: string, record: CodeRecord): Promise<void> {
    await this.#prune()
    await write(this.#sql, "code", key, record, record.expiresAt)
  }

  findCode(key: string): Promise<CodeRecord | undefined> {
    return read(this.#sql, "code", key)
  }

  consumeCode(key: string): Promise<CodeRecord | undefined> {
    return this.#consume("code", key)
  }

  consumeRefreshToken(key: string): Promise<RefreshTokenRecord | undefined> {
    return this.#consume("refresh", key)
  }

  /** Hold the row lock until the first redemption time is durable. */
  #consume(kind: string, key: string) {
    return this.#sql.begin(async (tx) => {
      const [row] = await tx`
        SELECT payload FROM mcp_oauth WHERE kind = ${kind} AND key = ${key} FOR UPDATE
      `
      if (!row) return undefined
      const record = JSON.parse(row.payload)
      if (record.usedAt === undefined) {
        await tx`
          UPDATE mcp_oauth SET payload = ${JSON.stringify({ ...record, usedAt: this.#clock.now() })}
          WHERE kind = ${kind} AND key = ${key}
        `
      }
      return record
    })
  }

  saveAccessToken(key: string, record: AccessTokenRecord): Promise<boolean> {
    return this.#saveForGrant("access", key, record)
  }

  saveRefreshToken(key: string, record: RefreshTokenRecord): Promise<boolean> {
    return this.#saveForGrant("refresh", key, record)
  }

  saveGrant(record: GrantRecord): Promise<boolean> {
    return this.#saveForGrant("grant", record.grantId, record)
  }

  async #saveForGrant(kind: string, key: string, record: AccessTokenRecord): Promise<boolean> {
    await this.#prune()
    return this.#locked("grant", record.grantId, async (tx) => {
      const [revoked] = await tx`
        SELECT 1 FROM mcp_oauth WHERE kind = 'revoked' AND key = ${record.grantId}
          AND expires_at > ${this.#clock.now()}
      `
      if (revoked) return false
      await write(tx, kind, key, record, record.expiresAt, record.grantId)
      return true
    })
  }

  async revokeGrant(grantId: string, until: number): Promise<void> {
    await this.#prune()
    await this.#locked("grant", grantId, async (tx) => {
      await tx`
        INSERT INTO mcp_oauth (kind, key, payload, expires_at)
        VALUES ('revoked', ${grantId}, '', ${until})
        ON CONFLICT (kind, key) DO UPDATE
        SET expires_at = greatest(mcp_oauth.expires_at, excluded.expires_at)
      `
      await tx`DELETE FROM mcp_oauth WHERE grant_id = ${grantId}`
    })
  }

  async listGrants(): Promise<GrantRecord[]> {
    const rows = await this.#sql`
      SELECT payload FROM mcp_oauth WHERE kind = 'grant' AND expires_at > ${this.#clock.now()}
    `
    return rows.map((row): GrantRecord => JSON.parse(row.payload))
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  findAccessToken(key: string): Promise<AccessTokenRecord | undefined> {
    return read(this.#sql, "access", key)
  }

  findRefreshToken(key: string): Promise<RefreshTokenRecord | undefined> {
    return read(this.#sql, "refresh", key)
  }

  async deleteAccessToken(key: string): Promise<void> {
    await this.#sql`DELETE FROM mcp_oauth WHERE kind = 'access' AND key = ${key}`
  }

  /** Count in timestamp order even when concurrent requests acquire the lock out of order. */
  async takeAttempt(key: string, at: number, limit: number, windowMs: number): Promise<number> {
    await this.#prune()
    return this.#locked("attempt", key, async (tx) => {
      const times: number[] = await read(tx, "attempt", key) ?? []
      const recent = times.filter((time) => time + windowMs > at)
      if (recent.length >= limit) return recent[recent.length - limit] + windowMs - at
      recent.push(at)
      recent.sort((a, b) => a - b)
      await write(tx, "attempt", key, recent, recent[recent.length - 1] + windowMs)
      return 0
    })
  }

  async releaseAttempt(key: string, at: number): Promise<void> {
    await this.#locked("attempt", key, async (tx) => {
      const times: number[] = await read(tx, "attempt", key) ?? []
      const index = times.indexOf(at)
      if (index < 0) return
      times.splice(index, 1)
      await tx`
        UPDATE mcp_oauth SET payload = ${JSON.stringify(times)}
        WHERE kind = 'attempt' AND key = ${key}
      `
    })
  }

  /** Lock even absent keys. The next statement must see the preceding lock holder's commit. */
  #locked<T>(kind: string, key: string, run: (tx: Transaction) => Promise<T>) {
    return this.#sql.begin("isolation level read committed", async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${kind}:${key}`}, 0))`
      return await run(tx)
    })
  }

  async #prune(): Promise<void> {
    await this.#sql`DELETE FROM mcp_oauth WHERE expires_at <= ${this.#clock.now()}`
  }
}

async function read(sql: Sql | Transaction, kind: string, key: string) {
  const [row] = await sql`SELECT payload FROM mcp_oauth WHERE kind = ${kind} AND key = ${key}`
  return row && JSON.parse(row.payload)
}

/** Only grants and their tokens carry the indexed grant id used by revocation. */
async function write(
  sql: Sql | Transaction,
  kind: string,
  key: string,
  record: object,
  expiresAt: number,
  grantId: string | null = null,
): Promise<void> {
  await sql`
    INSERT INTO mcp_oauth (kind, key, payload, expires_at, grant_id)
    VALUES (${kind}, ${key}, ${JSON.stringify(record)}, ${expiresAt}, ${grantId})
    ON CONFLICT (kind, key) DO UPDATE SET payload = excluded.payload,
      expires_at = excluded.expires_at, grant_id = excluded.grant_id
  `
}
