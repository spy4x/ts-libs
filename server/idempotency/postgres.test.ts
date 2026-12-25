import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { isUuid } from "@spy4x/platform/universal/uuid"
import type { Sql } from "../db/index.ts"
import { PostgresIdempotencyStore } from "./postgres.ts"

/**
 * A stand-in for the driver that answers each statement of `begin` by its first keyword and keeps
 * what was sent. `rowExists` decides whether the insert finds the key free or already claimed by a
 * run whose lease has ended.
 */
function fakeSql(
  rowExists: boolean,
  selectedRow?: Partial<{ status: number; result: unknown; leaseExpired: boolean }>,
): { sql: Sql; sent: { text: string; values: unknown[] }[] } {
  const sent: { text: string; values: unknown[] }[] = []
  const sql = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?").trim()
    sent.push({ text, values })
    if (text.startsWith("INSERT")) return Promise.resolve(rowExists ? [] : [{ claimed: 1 }])
    if (text.startsWith("SELECT")) {
      return Promise.resolve([
        {
          commandName: "C",
          requestHash: "h",
          status: 1,
          result: null,
          leaseExpired: true,
          ...selectedRow,
        },
      ])
    }
    if (text.startsWith("UPDATE")) return Promise.resolve([{ claimed: 1 }])
    return Promise.resolve([])
  }
  return { sql: sql as unknown as Sql, sent }
}

describe("PostgresIdempotencyStore options", () => {
  it("refuses a lease at or above the retention, naming both values", () => {
    const { sql } = fakeSql(false)
    expect(() => new PostgresIdempotencyStore(sql, { leaseSeconds: 86_400, retentionDays: 1 }))
      .toThrow("leaseSeconds (86400) must be below retentionDays (1 days = 86400 seconds)")
    expect(() => new PostgresIdempotencyStore(sql, { leaseSeconds: 86_399, retentionDays: 1 })).not
      .toThrow()
  })
})

describe("PostgresIdempotencyStore claim token", () => {
  const claim = { userId: 1, key: "k", commandName: "C", requestHash: "h" }

  it("claims a free key with a version 7 UUID and writes that same token to the row", async () => {
    const { sql, sent } = fakeSql(false)
    const outcome = await new PostgresIdempotencyStore(sql).begin(claim)
    if (outcome.status !== "claimed") throw new Error(`expected a claim, got ${outcome.status}`)
    expect(isUuid(outcome.token, 7)).toBe(true)
    const insert = sent.find((statement) => statement.text.startsWith("INSERT"))
    expect(insert?.values).toContain(outcome.token)
  })

  it("takes over an expired claim with a version 7 UUID and writes that same token to the row", async () => {
    const { sql, sent } = fakeSql(true)
    const outcome = await new PostgresIdempotencyStore(sql).begin(claim)
    if (outcome.status !== "claimed") throw new Error(`expected a claim, got ${outcome.status}`)
    expect(isUuid(outcome.token, 7)).toBe(true)
    const update = sent.find((statement) => statement.text.startsWith("UPDATE"))
    expect(update?.values).toContain(outcome.token)
  })
})

describe("PostgresIdempotencyStore replay", () => {
  const claim = { userId: 1, key: "k", commandName: "C", requestHash: "h" }

  it("selects result::text and parses stored JSON text with snake_case keys intact", async () => {
    const payload = {
      note_id: 42,
      nested_obj: { created_by: "u1", deep_list: [{ item_key: "x" }] },
    }
    const { sql, sent } = fakeSql(true, { status: 2, result: JSON.stringify(payload) })
    const outcome = await new PostgresIdempotencyStore(sql).begin(claim)
    const select = sent.find((statement) => statement.text.startsWith("SELECT"))
    expect(select?.text).toContain("result::text AS result")
    expect(outcome).toEqual({ status: "replay", result: payload })
  })

  it("parses stored JSON text null back to null", async () => {
    const { sql } = fakeSql(true, { status: 2, result: "null" })
    const outcome = await new PostgresIdempotencyStore(sql).begin(claim)
    expect(outcome).toEqual({ status: "replay", result: null })
  })

  it("returns null when a done row has SQL NULL in result", async () => {
    const { sql } = fakeSql(true, { status: 2, result: null })
    const outcome = await new PostgresIdempotencyStore(sql).begin(claim)
    expect(outcome).toEqual({ status: "replay", result: null })
  })
})
