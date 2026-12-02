import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import type { Sql } from "../db/index.ts"
import {
  createPostgresSendLog,
  createPostgresSubscriberStore,
  SUBSCRIBERS_POSTGRES_SCHEMA,
} from "./postgres.ts"

// Neither factory touches the database while it validates its options.
const noDatabase = {} as unknown as Sql

describe("SUBSCRIBERS_POSTGRES_SCHEMA", () => {
  it("keys every table by list and makes the subscriber key unique per list", () => {
    expect(SUBSCRIBERS_POSTGRES_SCHEMA).toContain(`PRIMARY KEY (list_id, email)`)
    expect(SUBSCRIBERS_POSTGRES_SCHEMA).toContain(`UNIQUE (list_id, key)`)
    expect(SUBSCRIBERS_POSTGRES_SCHEMA).toContain(`PRIMARY KEY (list_id, mark)`)
    expect(SUBSCRIBERS_POSTGRES_SCHEMA).toContain(`PRIMARY KEY (list_id, issue)`)
  })

  it("creates the subscriber, unsubscribe-mark and send-log tables", () => {
    for (const table of [`subscribers`, `subscriber_unsubscribes`, `subscriber_sends`]) {
      expect(SUBSCRIBERS_POSTGRES_SCHEMA).toContain(`CREATE TABLE ${table} (`)
    }
  })
})

describe("the Postgres subscriber store and send log options", () => {
  const factories = {
    createPostgresSubscriberStore,
    createPostgresSendLog,
  }
  for (const [name, create] of Object.entries(factories)) {
    it(`${name} refuses a missing or empty listId`, () => {
      expect(() => create(noDatabase, { listId: `` })).toThrow(TypeError)
      expect(() => create(noDatabase, { listId: undefined as unknown as string })).toThrow(
        TypeError,
      )
      expect(() => create(noDatabase, undefined as unknown as { listId: string })).toThrow(
        TypeError,
      )
    })

    it(`${name} accepts a non-empty listId`, () => {
      expect(() => create(noDatabase, { listId: `news` })).not.toThrow()
    })
  }
})

/**
 * A pool whose one reserved connection answers the lock query with `locked: true` and the unlock
 * query with `unlock`, and counts how often it is handed back.
 */
function reservingPool(unlock: () => Promise<unknown[]>) {
  const state = { released: 0 }
  let queries = 0
  const connection = Object.assign(
    () => ++queries === 1 ? Promise.resolve([{ locked: true }]) : unlock(),
    { release: () => void state.released++ },
  )
  const sql = { reserve: () => Promise.resolve(connection) } as unknown as Sql
  return { sql, state }
}

describe("createPostgresSendLog: the send lock", () => {
  it("releases quietly when the session still held the lock", async () => {
    const { sql, state } = reservingPool(() => Promise.resolve([{ unlocked: true }]))
    const lock = await createPostgresSendLog(sql, { listId: `news` }).lock(`post`)
    await lock?.release()
    await lock?.release()
    expect(state.released).toBe(1)
  })

  it("reports a lock the session no longer held when it is released", async () => {
    const { sql, state } = reservingPool(() => Promise.resolve([{ unlocked: false }]))
    const lock = await createPostgresSendLog(sql, { listId: `news` }).lock(`post`)
    await expect(lock!.release()).rejects.toThrow(`send lock for post was lost`)
    expect(state.released).toBe(1)
  })

  it("reports a lock whose connection dropped while it was held", async () => {
    const dropped = new Error(`write CONNECTION_CLOSED`)
    const { sql, state } = reservingPool(() => Promise.reject(dropped))
    const lock = await createPostgresSendLog(sql, { listId: `news` }).lock(`post`)
    const error = await lock!.release().catch((caught: Error) => caught)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain(`send lock for post was lost`)
    expect((error as Error).cause).toBe(dropped)
    expect(state.released).toBe(1)
  })
})
