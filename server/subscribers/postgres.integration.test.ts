/**
 * The Postgres subscriber store and send log against a real server, held to the shared contracts,
 * plus what only a database can show: concurrent add and remove, and the send lock.
 *
 * Isolation: every test creates its own schema, points a pool at it with `search_path`, and drops
 * the schema in a `finally`. Nothing shared is touched.
 */
import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import postgres from "postgres"
import { buildPostgresOptions, type Sql } from "../db/index.ts"
import { postgresSettings, requireReachable, uniqueIdentifier } from "@integration-testing"
import { renderLetter, UNSUBSCRIBE_PLACEHOLDER } from "@spy4x/email/letter"
import type { EmailSender } from "@spy4x/email/sender"
import { createSubscriptionCrypto } from "./crypto.ts"
import {
  createPostgresSendLog,
  createPostgresSubscriberStore,
  SUBSCRIBERS_POSTGRES_SCHEMA,
} from "./postgres.ts"
import { sendIssue } from "./send.ts"
import { describeSubscriberStoreContract } from "./store-contract.test.ts"
import { describeSendLogContract } from "./send-log-contract.test.ts"

/**
 * A fresh schema holding the tables, a pool of `max` connections on it, `connect` for one more
 * single-connection client on it, and the cleanup, which also ends those clients.
 */
async function openSchema(
  max = 12,
): Promise<{ sql: Sql; connect(): Sql; close(): Promise<void> }> {
  const settings = postgresSettings()
  await requireReachable(settings.address)

  const schema = uniqueIdentifier("it_subs")
  const admin = postgres({
    ...buildPostgresOptions({ connection: settings.connection, max: 1 }),
    onnotice: () => {},
  }) as unknown as Sql
  await admin`CREATE SCHEMA ${admin(schema)}`
  const open = (max: number) =>
    postgres({
      ...buildPostgresOptions({ connection: settings.connection, max }),
      connection: { application_name: schema, search_path: schema },
      onnotice: () => {},
    }) as unknown as Sql
  const sql = open(max)
  const clients: Sql[] = []
  const connect = () => {
    const client = open(1)
    clients.push(client)
    return client
  }
  const close = async () => {
    for (const client of clients) await client.end()
    await sql.end()
    await admin`DROP SCHEMA IF EXISTS ${admin(schema)} CASCADE`
    await admin.end()
  }
  try {
    await sql.unsafe(SUBSCRIBERS_POSTGRES_SCHEMA)
  } catch (error) {
    await close()
    throw error
  }
  return { sql, connect, close }
}

/**
 * A client that sends each query to the next of `servers` in turn, as a transaction-mode pooler
 * such as PgBouncer does: two statements of one caller can run on different server connections.
 * Its `reserve` hands out the same dispatcher, because a pooler client cannot pin a server session
 * either.
 */
function roundRobin(servers: Sql[]): Sql {
  let next = 0
  const dispatch =
    ((strings: TemplateStringsArray, ...values: unknown[]) =>
      servers[next++ % servers.length](strings, ...(values as never[]))) as unknown as Sql
  return Object.assign(dispatch, {
    reserve: () => Promise.resolve(Object.assign(dispatch, { release: () => {} })),
  })
}

/** Moves every send lock's expiry `ms` earlier, which to the database is `ms` passing. */
const ageLocks = (sql: Sql, ms: number) =>
  sql`UPDATE subscriber_send_locks
    SET expires_at = expires_at - ${ms} * INTERVAL '1 millisecond'`

describeSubscriberStoreContract("createPostgresSubscriberStore", async () => {
  const { sql, close } = await openSchema()
  return { store: createPostgresSubscriberStore(sql, { listId: `news` }), close }
})

describeSendLogContract("createPostgresSendLog", async () => {
  const { sql, close } = await openSchema()
  return { log: createPostgresSendLog(sql, { listId: `news` }), close }
})

const NOW = Date.UTC(2001, 0, 1)

describe("createPostgresSubscriberStore on a real server", () => {
  it("keeps two lists in one schema apart", async () => {
    const { sql, close } = await openSchema()
    try {
      const news = createPostgresSubscriberStore(sql, { listId: `news` })
      const promo = createPostgresSubscriberStore(sql, { listId: `promo` })
      const input = {
        email: `ann@example.com`,
        key: `ann-key`,
        mark: `ann-mark`,
        issuedAt: NOW,
        at: new Date(NOW),
      }
      expect(await news.add(input)).toBe(`added`)
      expect(await promo.list()).toEqual([])
      expect(await promo.count()).toBe(0)
      expect(await promo.findByKey(`ann-key`)).toBeUndefined()
      // The same address joins the other list, and leaving one list does not leave the other.
      expect(await promo.add(input)).toBe(`added`)
      await news.remove({ ...input, at: new Date(NOW + 1), pruneBefore: new Date(0) })
      expect(await news.count()).toBe(0)
      expect(await promo.count()).toBe(1)
      // The unsubscribe is recorded on `news` only.
      expect(await news.add({ ...input, issuedAt: NOW })).toBe(`replay`)
      await promo.remove({ ...input, email: `other@example.com`, pruneBefore: new Date(0) })
      expect(await promo.add({ ...input, email: `bob@example.com`, key: `bob-key` })).toBe(`replay`)
    } finally {
      await close()
    }
  })

  it("refuses two addresses that carry one key", async () => {
    const { sql, close } = await openSchema()
    try {
      const store = createPostgresSubscriberStore(sql, { listId: `news` })
      const at = new Date(NOW)
      await store.add({ email: `ann@example.com`, key: `same`, mark: `a`, issuedAt: NOW, at })
      await expect(
        store.add({ email: `bob@example.com`, key: `same`, mark: `b`, issuedAt: NOW, at }),
      ).rejects.toThrow()
      expect(await store.count()).toBe(1)
    } finally {
      await close()
    }
  })

  it("keeps the later unsubscribe when an earlier one is recorded after it", async () => {
    const { sql, close } = await openSchema()
    try {
      const store = createPostgresSubscriberStore(sql, { listId: `news` })
      const removal = (at: number) => ({
        email: `ann@example.com`,
        mark: `ann-mark`,
        at: new Date(at),
        pruneBefore: new Date(0),
      })
      await store.remove(removal(NOW + 2 * 3600_000))
      await store.remove(removal(NOW))
      const link = { email: `ann@example.com`, key: `ann-key`, mark: `ann-mark`, at: new Date(NOW) }
      expect(await store.add({ ...link, issuedAt: NOW + 3600_000 })).toBe(`replay`)
    } finally {
      await close()
    }
  })

  it("never brings an address back when a replayed confirm link races its removal", async () => {
    const { sql, close } = await openSchema()
    try {
      const store = createPostgresSubscriberStore(sql, { listId: `news` })
      const names = Array.from({ length: 120 }, (_, i) => `user${i}`)
      // Every link was issued before the removal, so each one is a replay if the removal ran first,
      // and the removal deletes the row if the add ran first. The address ends up absent either way.
      await Promise.all(names.flatMap((name) => [
        store.add({
          email: `${name}@example.com`,
          key: `${name}-key`,
          mark: `${name}-mark`,
          issuedAt: NOW,
          at: new Date(NOW + 1),
        }),
        store.remove({
          email: `${name}@example.com`,
          mark: `${name}-mark`,
          at: new Date(NOW + 2),
          pruneBefore: new Date(0),
        }),
      ]))
      expect(await store.list()).toEqual([])
      expect(await store.count()).toBe(0)
    } finally {
      await close()
    }
  })
})

describe("createPostgresSendLog on a real server", () => {
  it("grants one of several simultaneous locks on an issue", async () => {
    const { sql, close } = await openSchema()
    try {
      const log = createPostgresSendLog(sql, { listId: `news` })
      const locks = await Promise.all(Array.from({ length: 6 }, () => log.lock(`post`)))
      try {
        expect(locks.filter((lock) => lock !== undefined).length).toBe(1)
      } finally {
        for (const lock of locks) await lock?.release()
      }
    } finally {
      await close()
    }
  })

  it("keeps refusing a second lock while the holder's pool is busy with other queries", async () => {
    const { sql, close } = await openSchema()
    try {
      const log = createPostgresSendLog(sql, { listId: `news` })
      const held = await log.lock(`post`)
      try {
        expect(held).toBeDefined()
        await Promise.all(Array.from({ length: 30 }, () => log.find(`post`)))
        expect(await log.lock(`post`)).toBeUndefined()
      } finally {
        await held?.release()
      }
      const again = await log.lock(`post`)
      expect(again).toBeDefined()
      await again?.release()
    } finally {
      await close()
    }
  })

  it("locks one issue at a time and another list's issue separately", async () => {
    const { sql, close } = await openSchema()
    try {
      const news = createPostgresSendLog(sql, { listId: `news` })
      const promo = createPostgresSendLog(sql, { listId: `promo` })
      const first = await news.lock(`post`)
      const other = await news.lock(`other`)
      const sameName = await promo.lock(`post`)
      try {
        expect(first).toBeDefined()
        expect(other).toBeDefined()
        expect(sameName).toBeDefined()
      } finally {
        await first?.release()
        await other?.release()
        await sameName?.release()
      }
    } finally {
      await close()
    }
  })

  it("locks the same list and issue separately in two schemas of one database", async () => {
    const one = await openSchema()
    try {
      const two = await openSchema()
      try {
        const first = await createPostgresSendLog(one.sql, { listId: `news` }).lock(`post`)
        const second = await createPostgresSendLog(two.sql, { listId: `news` }).lock(`post`)
        try {
          expect(first).toBeDefined()
          expect(second).toBeDefined()
        } finally {
          await first?.release()
          await second?.release()
        }
      } finally {
        await two.close()
      }
    } finally {
      await one.close()
    }
  })

  it("takes the lock on one connection and releases it on another", async () => {
    const { connect, close } = await openSchema()
    try {
      const log = createPostgresSendLog(roundRobin([connect(), connect()]), { listId: `news` })
      const first = await log.lock(`post`)
      expect(first).toBeDefined()
      await first!.release()
      const again = await log.lock(`post`)
      expect(again).toBeDefined()
      await again!.release()
    } finally {
      await close()
    }
  })

  it("takes again a lock whose holder never released it, after its time to live", async () => {
    const { sql, close } = await openSchema()
    try {
      const log = createPostgresSendLog(sql, { listId: `news`, lockTtlMs: 60_000 })
      expect(await log.lock(`post`)).toBeDefined()
      expect(await log.lock(`post`)).toBeUndefined()
      await ageLocks(sql, 61_000)
      const retaken = await log.lock(`post`)
      expect(retaken).toBeDefined()
      await retaken!.release()
    } finally {
      await close()
    }
  })

  it("rejects a release after another run took the expired lock", async () => {
    const { sql, close } = await openSchema()
    try {
      const log = createPostgresSendLog(sql, { listId: `news`, lockTtlMs: 60_000 })
      const first = await log.lock(`post`)
      expect(first).toBeDefined()
      await ageLocks(sql, 61_000)
      const second = await log.lock(`post`)
      expect(second).toBeDefined()
      await expect(first!.release()).rejects.toThrow(`was lost`)
      await second!.release()
      expect(await log.lock(`post`)).toBeDefined()
    } finally {
      await close()
    }
  })

  it("keeps its send lock across a sendIssue run longer than lockTtlMs", async () => {
    const { sql, close } = await openSchema()
    try {
      const log = createPostgresSendLog(sql, { listId: `news`, lockTtlMs: 60_000 })
      const crypto = createSubscriptionCrypto({ secret: `fixture-secret-not-real-0123456789` })
      const letter = renderLetter({
        blocks: [{ html: `<p>Hi</p>`, text: `Hi` }],
        footer: { reason: `You subscribed.`, unsubscribeLink: UNSUBSCRIBE_PLACEHOLDER },
      })
      const subscribers = await Promise.all(
        [`one@example.com`, `two@example.com`, `three@example.com`].map(async (email) => ({
          email,
          key: await crypto.subscriberKey(email),
          subscribedAt: new Date(NOW),
        })),
      )
      const probes: boolean[] = []
      const sender: EmailSender = {
        async send(message) {
          await ageLocks(sql, 40_000)
          probes.push((await log.lock(`post`)) === undefined)
          return { ok: true, accepted: [message.to as string], duplicates: [] }
        },
      }
      const result = await sendIssue({
        issue: `post`,
        subject: `Hi`,
        letter,
        subscribers,
        crypto,
        unsubscribeLink: (token) => `https://example.com/u?t=${token}`,
        sender,
        log: { info: () => {}, error: () => {} },
        now: () => NOW,
      }, log)
      expect(result).toEqual({ status: `sent`, sent: 3, failed: 0, skipped: 0 })
      expect(probes).toEqual([true, true, true])
      const after = await log.lock(`post`)
      expect(after).toBeDefined()
      await after!.release()
    } finally {
      await close()
    }
  })

  it("stops before the next recipient when another run takes the expired lock", async () => {
    const { sql, close } = await openSchema()
    try {
      const log = createPostgresSendLog(sql, { listId: `news` })
      const crypto = createSubscriptionCrypto({ secret: `fixture-secret-not-real-0123456789` })
      const letter = renderLetter({
        blocks: [{ html: `<p>Hi</p>`, text: `Hi` }],
        footer: { reason: `You subscribed.`, unsubscribeLink: UNSUBSCRIBE_PLACEHOLDER },
      })
      const subscribers = await Promise.all(
        [`one@example.com`, `two@example.com`].map(async (email) => ({
          email,
          key: await crypto.subscriberKey(email),
          subscribedAt: new Date(NOW),
        })),
      )
      const sent: string[] = []
      let secondLock: Awaited<ReturnType<typeof log.lock>>
      const sender: EmailSender = {
        async send(message) {
          if (sent.length === 0) {
            await sql`
              UPDATE subscriber_send_locks
              SET expires_at = clock_timestamp() - interval '1 second'
              WHERE list_id = 'news' AND issue = 'post'
            `
            secondLock = await log.lock(`post`)
          }
          sent.push(message.to as string)
          return { ok: true, accepted: [message.to as string], duplicates: [] }
        },
      }
      await expect(sendIssue({
        issue: `post`,
        subject: `Hi`,
        letter,
        subscribers,
        crypto,
        unsubscribeLink: (token) => `https://example.com/u?t=${token}`,
        sender,
        log: { info: () => {}, error: () => {} },
        now: () => NOW,
      }, log)).rejects.toThrow(`was lost`)
      expect(secondLock).toBeDefined()
      expect(sent).toEqual([`one@example.com`])
      await secondLock!.renew!()
      expect(await log.lock(`post`)).toBeUndefined()
      await secondLock!.release()
    } finally {
      await close()
    }
  })

  it("keeps two lists' entries for one issue apart", async () => {
    const { sql, close } = await openSchema()
    try {
      const news = createPostgresSendLog(sql, { listId: `news` })
      const promo = createPostgresSendLog(sql, { listId: `promo` })
      await news.start({ issue: `post`, subject: `S`, audience: [`a1`], at: new Date(NOW) })
      await news.record(`post`, `a1`)
      expect(await promo.find(`post`)).toBeUndefined()
      await expect(promo.record(`post`, `a1`)).rejects.toThrow(`never started`)
    } finally {
      await close()
    }
  })

  it("treats an entry with no recipients as legacy and gives an audience only to a recorded one", async () => {
    const { sql, close } = await openSchema()
    try {
      const log = createPostgresSendLog(sql, { listId: `news` })
      const at = new Date(NOW)
      await sql`
        INSERT INTO subscriber_sends (list_id, issue, subject, started_at)
        VALUES ('news', 'legacy', 'L', ${at})
      `
      await sql`
        INSERT INTO subscriber_sends (list_id, issue, subject, started_at, recipients)
        VALUES ('news', 'noaudience', 'N', ${at}, ARRAY['a1'])
      `
      const legacy = await log.start({ issue: `legacy`, subject: `X`, audience: [`z`], at })
      expect(legacy).toEqual({ issue: `legacy`, subject: `L`, startedAt: at })
      const noAudience = await log.start({ issue: `noaudience`, subject: `X`, audience: [`z`], at })
      expect(noAudience.audience).toEqual([`z`])
      expect(noAudience.recipients).toEqual([`a1`])
    } finally {
      await close()
    }
  })

  it("stores recipients in subscriber_send_recipients without rewriting sends", async () => {
    const { sql, close } = await openSchema()
    try {
      const log = createPostgresSendLog(sql, { listId: `news` })
      await log.start({ issue: `post`, subject: `S`, audience: [`m1`, `m2`], at: new Date(NOW) })
      await log.record(`post`, `m2`)
      await log.record(`post`, `m1`)
      await log.record(`post`, `m1`)

      const sendRows = await sql<{ recipients: string[] }[]>`
        SELECT recipients FROM subscriber_sends WHERE list_id = 'news' AND issue = 'post'
      `
      expect(sendRows[0].recipients).toEqual([])

      const recipientRows = await sql<{ mark: string }[]>`
        SELECT mark FROM subscriber_send_recipients
        WHERE list_id = 'news' AND issue = 'post'
        ORDER BY mark
      `
      expect(recipientRows.map((row) => row.mark)).toEqual([`m1`, `m2`])

      expect((await log.find(`post`))?.recipients).toEqual([`m1`, `m2`])
      await log.finish({ issue: `post`, failed: 0, at: new Date(NOW + 1) })
      expect((await log.find(`post`))?.sent).toBe(2)
    } finally {
      await close()
    }
  })

  it("resumes a pre-upgrade send without remailing subscriber_sends.recipients", async () => {
    const { sql, close } = await openSchema()
    try {
      const log = createPostgresSendLog(sql, { listId: `news` })
      const crypto = createSubscriptionCrypto({ secret: `fixture-secret-not-real-0123456789` })
      const letter = renderLetter({
        blocks: [{ html: `<p>Hi</p>`, text: `Hi` }],
        footer: { reason: `You subscribed.`, unsubscribeLink: UNSUBSCRIBE_PLACEHOLDER },
      })
      const subscribers = await Promise.all(
        [`one@example.com`, `two@example.com`, `three@example.com`].map(async (email) => ({
          email,
          key: await crypto.subscriberKey(email),
          subscribedAt: new Date(NOW),
        })),
      )
      const [markOne, markTwo, markThree] = await Promise.all(
        subscribers.map((subscriber) => crypto.sentMark(subscriber.email, `pre-upgrade`)),
      )
      const at = new Date(NOW)
      await sql`
        INSERT INTO subscriber_sends (list_id, issue, subject, started_at, audience, recipients)
        VALUES ('news', 'pre-upgrade', 'Hi', ${at}, ${[markOne, markTwo, markThree]}, ${[markOne]})
      `

      const sent: string[] = []
      const sender: EmailSender = {
        send(message) {
          sent.push(message.to as string)
          return Promise.resolve({ ok: true, accepted: [message.to as string], duplicates: [] })
        },
      }
      const result = await sendIssue({
        issue: `pre-upgrade`,
        subject: `Hi`,
        letter,
        subscribers,
        crypto,
        unsubscribeLink: (token) => `https://example.com/u?t=${token}`,
        sender,
        log: { info: () => {}, error: () => {} },
        now: () => NOW + 1,
      }, log)
      expect(result).toEqual({ status: `sent`, sent: 2, failed: 0, skipped: 1 })
      expect(sent.sort()).toEqual([`three@example.com`, `two@example.com`])

      // Recording a pre-upgrade mark again stays deduplicated in both find and finish.
      await log.record(`pre-upgrade`, markOne)
      const sendRows = await sql<{ recipients: string[] }[]>`
        SELECT recipients FROM subscriber_sends WHERE list_id = 'news' AND issue = 'pre-upgrade'
      `
      expect(sendRows[0].recipients).toEqual([markOne])

      const recipientRows = await sql<{ mark: string }[]>`
        SELECT mark FROM subscriber_send_recipients
        WHERE list_id = 'news' AND issue = 'pre-upgrade'
        ORDER BY mark
      `
      expect(recipientRows.map((row) => row.mark)).toEqual([markOne, markTwo, markThree].sort())

      const entry = await log.find(`pre-upgrade`)
      expect(entry?.recipients).toEqual([markOne, markTwo, markThree].sort())
      await log.finish({ issue: `pre-upgrade`, failed: 0, at: new Date(NOW + 2) })
      expect((await log.find(`pre-upgrade`))?.sent).toBe(3)
    } finally {
      await close()
    }
  })
})
