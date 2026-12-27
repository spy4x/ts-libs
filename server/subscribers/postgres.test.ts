import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import type { Sql } from "../db/index.ts"
import {
  createPostgresSendLog,
  createPostgresSubscriberStore,
  SUBSCRIBERS_POSTGRES_SCHEMA,
  SUBSCRIBERS_SEND_LOCKS_POSTGRES_SCHEMA,
  SUBSCRIBERS_SEND_RECIPIENTS_POSTGRES_SCHEMA,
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

  it("creates the subscriber and send log tables", () => {
    for (
      const table of [
        `subscribers`,
        `subscriber_unsubscribes`,
        `subscriber_sends`,
        `subscriber_send_recipients`,
        `subscriber_send_locks`,
        `subscriber_send_failures`,
      ]
    ) {
      expect(SUBSCRIBERS_POSTGRES_SCHEMA).toContain(`CREATE TABLE ${table} (`)
    }
  })

  it("includes the send-lock table that apps already migrated add on their own", () => {
    expect(SUBSCRIBERS_SEND_LOCKS_POSTGRES_SCHEMA).toContain(`CREATE TABLE subscriber_send_locks (`)
    expect(SUBSCRIBERS_POSTGRES_SCHEMA).toContain(SUBSCRIBERS_SEND_LOCKS_POSTGRES_SCHEMA)
  })

  it("includes the send-recipients table that apps already migrated add on their own", () => {
    expect(SUBSCRIBERS_SEND_RECIPIENTS_POSTGRES_SCHEMA).toContain(
      `CREATE TABLE subscriber_send_recipients (`,
    )
    expect(SUBSCRIBERS_SEND_RECIPIENTS_POSTGRES_SCHEMA).toContain(
      `PRIMARY KEY (list_id, issue, mark)`,
    )
    expect(SUBSCRIBERS_SEND_RECIPIENTS_POSTGRES_SCHEMA).toContain(
      `FOREIGN KEY (list_id, issue) REFERENCES subscriber_sends (list_id, issue) ON DELETE CASCADE`,
    )
    expect(SUBSCRIBERS_POSTGRES_SCHEMA).toContain(SUBSCRIBERS_SEND_RECIPIENTS_POSTGRES_SCHEMA)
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
 * A pool that answers the lock row's INSERT with a row (or none when `granted` is false) and its
 * DELETE with the row count `deleted` resolves to, and records every query it was given.
 */
function lockRowPool(
  {
    granted = true,
    updated = () => Promise.resolve(1),
    deleted = () => Promise.resolve(1),
  }: {
    granted?: boolean
    updated?: () => Promise<number>
    deleted?: () => Promise<number>
  } = {},
) {
  const queries: { text: string; values: unknown[] }[] = []
  const sql = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join(`?`)
    queries.push({ text, values })
    if (text.includes(`INSERT INTO subscriber_send_locks`)) {
      return Promise.resolve(granted ? [{ owner: values[2] }] : [])
    }
    if (text.includes(`UPDATE subscriber_send_locks`)) {
      return updated().then((count) => Object.assign([], { count }))
    }
    if (text.includes(`DELETE FROM subscriber_send_locks`)) {
      return deleted().then((count) => Object.assign([], { count }))
    }
    return Promise.reject(new Error(`unexpected query: ${text}`))
  }) as unknown as Sql
  const deletes = () => queries.filter((query) => query.text.includes(`DELETE`)).length
  const updates = () =>
    queries.filter((query) => query.text.includes(`UPDATE subscriber_send_locks`)).length
  return { sql, queries, deletes, updates }
}

describe("createPostgresSendLog: the send lock", () => {
  it("answers undefined when the lock row is held by another run", async () => {
    const { sql } = lockRowPool({ granted: false })
    expect(await createPostgresSendLog(sql, { listId: `news` }).lock(`post`)).toBeUndefined()
  })

  it("releases quietly twice and deletes the lock row once", async () => {
    const { sql, deletes } = lockRowPool()
    const lock = await createPostgresSendLog(sql, { listId: `news` }).lock(`post`)
    await lock?.release()
    await lock?.release()
    expect(deletes()).toBe(1)
  })

  it("reports a lock whose row another run took when it is released", async () => {
    const { sql } = lockRowPool({ deleted: () => Promise.resolve(0) })
    const lock = await createPostgresSendLog(sql, { listId: `news` }).lock(`post`)
    await expect(lock!.release()).rejects.toThrow(`send lock for post was lost`)
  })

  it("reports a release whose query failed and keeps the cause", async () => {
    const dropped = new Error(`write CONNECTION_CLOSED`)
    const { sql } = lockRowPool({ deleted: () => Promise.reject(dropped) })
    const lock = await createPostgresSendLog(sql, { listId: `news` }).lock(`post`)
    const error = await lock!.release().catch((caught: Error) => caught)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain(`send lock for post could not be released`)
    expect((error as Error).cause).toBe(dropped)
  })

  it("renews the lock with the configured time to live and its owner", async () => {
    const { sql, queries, updates } = lockRowPool()
    const lock = await createPostgresSendLog(sql, { listId: `news`, lockTtlMs: 90_000 }).lock(
      `post`,
    )
    const owner = queries[0].values[2]
    await lock!.renew!()
    expect(updates()).toBe(1)
    expect(queries[1].text).toContain(`UPDATE subscriber_send_locks`)
    expect(queries[1].values).toEqual([90_000, `news`, `post`, owner])
  })

  it("rejects renew when another run took the lock and skips the DELETE on release", async () => {
    const { sql, deletes } = lockRowPool({ updated: () => Promise.resolve(0) })
    const lock = await createPostgresSendLog(sql, { listId: `news` }).lock(`post`)
    await expect(lock!.renew!()).rejects.toThrow(`send lock for post was lost`)
    await lock!.release()
    expect(deletes()).toBe(0)
  })

  it("rejects renew after release without querying the database", async () => {
    const { sql, queries } = lockRowPool()
    const lock = await createPostgresSendLog(sql, { listId: `news` }).lock(`post`)
    await lock!.release()
    const countBefore = queries.length
    await expect(lock!.renew!()).rejects.toThrow(`is no longer held`)
    expect(queries.length).toBe(countBefore)
  })

  it("reports a renew whose query failed, keeps cause, and still releases", async () => {
    const dropped = new Error(`write CONNECTION_CLOSED`)
    const { sql, deletes } = lockRowPool({ updated: () => Promise.reject(dropped) })
    const lock = await createPostgresSendLog(sql, { listId: `news` }).lock(`post`)
    const error = await lock!.renew!().catch((caught: Error) => caught)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain(`send lock for post could not be renewed`)
    expect((error as Error).cause).toBe(dropped)
    await lock!.release()
    expect(deletes()).toBe(1)
  })

  it("gives the lock a time to live of 10 minutes by default", async () => {
    const { sql, queries } = lockRowPool()
    await createPostgresSendLog(sql, { listId: `news` }).lock(`post`)
    expect(queries[0].values).toContain(600_000)
  })

  it("gives the lock the time to live lockTtlMs names", async () => {
    const { sql, queries } = lockRowPool()
    await createPostgresSendLog(sql, { listId: `news`, lockTtlMs: 90_000 }).lock(`post`)
    expect(queries[0].values).toContain(90_000)
    expect(queries[0].values).not.toContain(600_000)
  })

  it("refuses a lockTtlMs that is not a positive whole number of milliseconds", () => {
    for (const lockTtlMs of [0, -1, 1.5, NaN, `60` as unknown as number]) {
      expect(() => createPostgresSendLog(noDatabase, { listId: `news`, lockTtlMs })).toThrow(
        TypeError,
      )
    }
  })
})

describe("createPostgresSendLog: recording recipients", () => {
  it("stores temporary refusals in a parameterized recipient write", async () => {
    const { sql, queries } = recordPool(1)
    const log = createPostgresSendLog(sql, { listId: "news" })
    await log.recordFailure?.("post", "mark-1", "temporary")
    expect(queries).toHaveLength(1)
    expect(queries[0].text).toContain("INSERT INTO subscriber_send_failures")
    expect(queries[0].text).not.toContain("INSERT INTO subscriber_send_recipients")
    expect(queries[0].values).toContain("temporary")
  })

  function recordPool(found: number) {
    const queries: { text: string; values: unknown[] }[] = []
    const sql = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join(`?`)
      queries.push({ text, values })
      return Promise.resolve([{ found }])
    }) as unknown as Sql
    return { sql, queries }
  }

  it("inserts into subscriber_send_recipients without updating subscriber_sends", async () => {
    const { sql, queries } = recordPool(1)
    await createPostgresSendLog(sql, { listId: `news` }).record(`post`, `mark-1`)
    expect(queries.length).toBe(1)
    expect(queries[0].text).toContain(`INSERT INTO subscriber_send_recipients`)
    expect(queries[0].text).not.toContain(`UPDATE subscriber_sends`)
    expect(queries[0].values).toContain(`news`)
    expect(queries[0].values).toContain(`post`)
    expect(queries[0].values).toContain(`mark-1`)
  })

  it("throws never started when the send row does not exist", async () => {
    const { sql } = recordPool(0)
    await expect(
      createPostgresSendLog(sql, { listId: `news` }).record(`post`, `mark-1`),
    ).rejects.toThrow(`send log: issue post was never started`)
  })
})
