import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { renderLetter, UNSUBSCRIBE_PLACEHOLDER } from "@spy4x/email/letter"
import type { EmailMessage } from "@spy4x/email/message"
import type { EmailSender, SendResult } from "@spy4x/email/sender"
import { createSubscriptionCrypto } from "./crypto.ts"
import { createMemorySendLog } from "./memory-send-log.ts"
import { createMemorySubscriberStore } from "./memory.ts"
import { sendIssue, type SendIssueInput } from "./send.ts"
import type { SendLog } from "./send-log.ts"
import type { Subscriber } from "./store.ts"

const SECRET = "fixture-secret-not-a-real-one-0123456789"
const NEW_SECRET = "rotated-fixture-secret-not-real-9876543210"
const NOW = Date.UTC(2001, 0, 1)
const letter = renderLetter({
  blocks: [{ html: "<p>Hello</p>", text: "Hello" }],
  footer: { reason: "You subscribed.", unsubscribeLink: UNSUBSCRIBE_PLACEHOLDER },
})

const accepted = (to: string): SendResult => ({
  ok: true,
  accepted: [to],
  duplicates: [],
})
const refused = (error: string): SendResult => ({
  ok: false,
  error,
  accepted: [],
  rejected: [],
  duplicates: [],
})

/** A sender that records every message and answers by `behave(to)`. */
function fakeSender(behave: (to: string) => SendResult = accepted) {
  const messages: EmailMessage[] = []
  const sender: EmailSender = {
    send(message) {
      messages.push(message)
      return Promise.resolve(behave(message.to as string))
    },
  }
  return { sender, messages, recipients: () => messages.map((m) => m.to) }
}

async function row(email: string, secret = SECRET): Promise<Subscriber> {
  const key = await createSubscriptionCrypto({ secret }).subscriberKey(email)
  return { email, key, subscribedAt: new Date(NOW) }
}

const ONE = "one@example.com"
const TWO = "two@example.com"
const THREE = "three@example.com"

/** Everything the log and the console would show of one test. */
function setup(overrides: Partial<SendIssueInput> = {}) {
  const lines: unknown[][] = []
  const sink = {
    info: (...a: unknown[]) => lines.push(a),
    error: (...a: unknown[]) => lines.push(a),
  }
  const log = createMemorySendLog()
  const input = (
    subscribers: readonly Subscriber[],
    extra: Partial<SendIssueInput> = {},
  ): SendIssueInput => ({
    issue: "a-post",
    subject: "A post",
    letter,
    subscribers,
    crypto: createSubscriptionCrypto({ secret: SECRET }),
    unsubscribeLink: (token) => `https://example.com/u?t=${token}`,
    sender: fakeSender().sender,
    log: sink,
    now: () => NOW,
    ...overrides,
    ...extra,
  })
  return { log, lines, input }
}

describe("sendIssue", () => {
  it("closes a refused issue without counting duplicate addresses or deliveries", async () => {
    const { log, input, lines } = setup()
    const relay = fakeSender((to) => ({ ...refused(to), kind: "permanent" }))
    const list = [await row(ONE), await row(ONE)]
    expect(await sendIssue(input(list, { sender: relay.sender }), log)).toEqual({
      status: "sent",
      sent: 0,
      failed: 0,
      skipped: 1,
      refused: 1,
    })
    const entry = await log.find("a-post")
    expect(entry?.sent).toBe(0)
    expect(entry?.completedAt).toEqual(new Date(NOW))
    expect(JSON.stringify([lines, entry])).not.toContain(ONE)
    expect((await sendIssue(input(list), log)).status).toBe("already-sent")
    await sendIssue(input(list, { sender: relay.sender, issue: "other" }), log)
    expect(relay.recipients()).toEqual([ONE, ONE])
  })

  it("retries a permanent refusal when a legacy log cannot store it", async () => {
    const { log, input } = setup()
    delete log.recordFailure
    const relay = fakeSender(() => ({ ...refused("no"), kind: "permanent" }))
    const list = [await row(ONE)]
    await sendIssue(input(list, { sender: relay.sender }), log)
    expect(await sendIssue(input(list), log)).toEqual({
      status: "sent",
      sent: 1,
      failed: 0,
      skipped: 0,
    })
  })

  it("stops on a failed refusal write and releases the lock", async () => {
    const { log, input } = setup()
    const relay = fakeSender(() => ({ ...refused("no"), kind: "permanent" }))
    let writes = 0
    log.recordFailure = () => {
      writes++
      return Promise.reject(new Error("disk full"))
    }
    const list = [await row(ONE), await row(TWO)]
    await expect(sendIssue(input(list, { sender: relay.sender }), log)).rejects.toThrow("disk full")
    expect(writes).toBe(1)
    expect(relay.recipients()).toEqual([ONE])
    expect((await sendIssue(input(list), log)).status).toBe("sent")
  })

  it("mails every subscriber their own unsubscribe link, in the body and the one-click header", async () => {
    const { log, input } = setup()
    const relay = fakeSender()
    const subscribers = [await row(ONE), await row(TWO)]
    const result = await sendIssue(input(subscribers, { sender: relay.sender }), log)
    expect(result).toEqual({ status: "sent", sent: 2, failed: 0, skipped: 0 })
    const crypto = createSubscriptionCrypto({ secret: SECRET })
    for (const [i, sub] of subscribers.entries()) {
      const link = `https://example.com/u?t=${await crypto.unsubscribeToken(sub.email, sub.key)}`
      const message = relay.messages[i]
      expect(message.to).toBe(sub.email)
      expect(message.subject).toBe("A post")
      expect(message.html).toContain(link)
      expect(message.text).toContain(link)
      expect(message.listUnsubscribe).toEqual({ url: link, oneClick: true })
      expect(message.html).not.toContain(UNSUBSCRIBE_PLACEHOLDER)
    }
    expect(relay.messages[0].html).not.toBe(relay.messages[1].html)
  })

  it("mails an http unsubscribe link in the body only, without the one-click header", async () => {
    const { log, input } = setup()
    const relay = fakeSender()
    const result = await sendIssue(
      input([await row(ONE)], {
        sender: relay.sender,
        unsubscribeLink: (token) => `http://localhost:8000/u?t=${token}`,
      }),
      log,
    )
    expect(result).toEqual({ status: "sent", sent: 1, failed: 0, skipped: 0 })
    expect(relay.messages[0].text).toContain("http://localhost:8000/u?t=")
    expect(relay.messages[0]).not.toHaveProperty("listUnsubscribe")
  })

  it("counts a mail whose unsubscribe link does not parse as failed and goes on", async () => {
    const { log, input } = setup()
    const relay = fakeSender()
    let calls = 0
    const result = await sendIssue(
      input([await row(ONE), await row(TWO)], {
        sender: relay.sender,
        unsubscribeLink: (token) =>
          calls++ === 0 ? "not a url" : `https://example.com/u?t=${token}`,
      }),
      log,
    )
    expect(result).toEqual({ status: "sent", sent: 1, failed: 1, skipped: 0 })
    expect(relay.recipients()).toEqual([TWO])
  })

  it("mails only the missed recipients on a rerun after a partial failure, then closes the issue", async () => {
    const { log, input } = setup()
    const subscribers = [await row(ONE), await row(TWO), await row(THREE)]
    const failing = fakeSender((to) => to === TWO ? refused("550 mailbox full") : accepted(to))
    expect(await sendIssue(input(subscribers, { sender: failing.sender }), log)).toEqual({
      status: "sent",
      sent: 2,
      failed: 1,
      skipped: 0,
    })
    expect((await log.find("a-post"))?.completedAt).toBeUndefined()

    const rerun = fakeSender()
    expect(await sendIssue(input(subscribers, { sender: rerun.sender }), log)).toEqual({
      status: "sent",
      sent: 1,
      failed: 0,
      skipped: 2,
    })
    expect(rerun.recipients()).toEqual([TWO])
    expect((await log.find("a-post"))?.completedAt).toEqual(new Date(NOW))
  })

  it("mails nobody on a repeated run after a clean one", async () => {
    const { log, input } = setup()
    const subscribers = [await row(ONE), await row(TWO)]
    await sendIssue(input(subscribers), log)
    const again = fakeSender()
    const result = await sendIssue(input(subscribers, { sender: again.sender }), log)
    expect(result.status).toBe("already-sent")
    expect(again.messages).toEqual([])
  })

  it("never mails a subscriber who joined after the first run started", async () => {
    const { log, input } = setup()
    const first = [await row(ONE), await row(TWO)]
    const failing = fakeSender((to) => to === TWO ? refused("550 mailbox full") : accepted(to))
    await sendIssue(input(first, { sender: failing.sender }), log)
    const rerun = fakeSender()
    const result = await sendIssue(
      input([...first, await row(THREE)], { sender: rerun.sender }),
      log,
    )
    expect(result).toEqual({ status: "sent", sent: 1, failed: 0, skipped: 2 })
    expect(rerun.recipients()).toEqual([TWO])
  })

  it("does not record a recipient whose mail the relay refused or whose send threw", async () => {
    const { log, input } = setup()
    const flaky = fakeSender((to) => {
      if (to === TWO) throw new Error("socket closed")
      return to === ONE ? refused("451 try later") : accepted(to)
    })
    const result = await sendIssue(
      input([await row(ONE), await row(TWO), await row(THREE)], { sender: flaky.sender }),
      log,
    )
    expect(result).toEqual({ status: "sent", sent: 1, failed: 2, skipped: 0 })
    expect(flaky.recipients()).toEqual([ONE, TWO, THREE])
    const entry = await log.find("a-post")
    const marks = await createSubscriptionCrypto({ secret: SECRET }).sentMarks(THREE, "a-post")
    expect(entry?.recipients).toEqual(marks)
    expect(entry?.failed).toBe(2)
  })

  it("answers in-progress and mails nobody while another run holds the send lock", async () => {
    const { log, input } = setup()
    const held = await log.lock("a-post")
    const relay = fakeSender()
    const result = await sendIssue(input([await row(ONE)], { sender: relay.sender }), log)
    expect(result).toEqual({ status: "in-progress" })
    expect(relay.messages).toEqual([])
    expect(await log.find("a-post")).toBeUndefined()
    await held?.release()
    expect((await sendIssue(input([await row(ONE)]), log)).status).toBe("sent")
  })

  it("holds the lock for the whole run, so two overlapping runs mail each person once", async () => {
    const { log, input } = setup()
    const subscribers = [await row(ONE), await row(TWO)]
    const relay = fakeSender()
    const slow: EmailSender = {
      async send(message) {
        await new Promise((resolve) => setTimeout(resolve, 5))
        return relay.sender.send(message)
      },
    }
    const results = await Promise.all([
      sendIssue(input(subscribers, { sender: slow }), log),
      sendIssue(input(subscribers, { sender: slow }), log),
    ])
    expect(results.map((r) => r.status).toSorted()).toEqual(["in-progress", "sent"])
    expect(relay.recipients()).toEqual([ONE, TWO])
  })

  it("frees the send lock when the run throws", async () => {
    const { log, input } = setup()
    const broken: SendLog = {
      ...log,
      record: () => Promise.reject(new Error("disk full")),
    }
    await expect(sendIssue(input([await row(ONE)]), broken)).rejects.toThrow("disk full")
    const lock = await log.lock("a-post")
    expect(lock).toBeDefined()
  })

  it("throws both errors, unchanged, when releasing the lock also fails", async () => {
    const { log, input } = setup()
    const runError = new Error("disk full")
    // Frozen and with a cause of its own: the adapter's error must come through as it was.
    const adapterCause = new Error("connection reset")
    const releaseError = Object.freeze(new Error("lock lost", { cause: adapterCause }))
    const broken: SendLog = {
      ...log,
      record: () => Promise.reject(runError),
      lock: async (issue) => {
        const held = await log.lock(issue)
        return held && { release: () => Promise.reject(releaseError) }
      },
    }
    const error = await sendIssue(input([await row(ONE)]), broken).catch((e) => e)
    expect(error).toBeInstanceOf(AggregateError)
    expect(error.errors).toEqual([runError, releaseError])
    expect(error.errors[0]).toBe(runError)
    expect(error.errors[1]).toBe(releaseError)
    expect(error.cause).toBe(runError)
    expect(releaseError.cause).toBe(adapterCause)
    expect(runError.cause).toBeUndefined()
  })

  it("rejects after every mail went out when the lock was lost, and a retry mails nobody", async () => {
    const { log, input } = setup()
    const relay = fakeSender()
    const losing: SendLog = {
      ...log,
      lock: async (issue) => {
        const held = await log.lock(issue)
        return held && {
          release: async () => {
            await held.release()
            throw new Error("lock lost")
          },
        }
      },
    }
    const subscribers = [await row(ONE), await row(TWO)]
    await expect(sendIssue(input(subscribers, { sender: relay.sender }), losing)).rejects
      .toThrow("lock lost")
    expect(relay.recipients()).toEqual([ONE, TWO])
    expect(await sendIssue(input(subscribers, { sender: relay.sender }), log)).toMatchObject({
      status: "already-sent",
    })
    expect(relay.recipients()).toEqual([ONE, TWO])
  })

  for (const failures of [0, 1, 2]) {
    it(`mails once across a rerun when delivery write ${failures + 1} succeeds`, async () => {
      const { log, input } = setup()
      const relay = fakeSender()
      const run = input([await row(ONE)], { sender: relay.sender })
      const [mark] = await run.crypto.sentMarks(ONE, run.issue)
      const writes: string[][] = []
      const record = log.record
      log.record = async (issue, recipient) => {
        writes.push([issue, recipient])
        expect(await log.lock(issue)).toBeUndefined()
        if (writes.length <= failures) throw new Error("connection reset")
        await record(issue, recipient)
      }
      expect(await sendIssue(run, log)).toMatchObject({ status: "sent", sent: 1 })
      expect((await sendIssue(run, log)).status).toBe("already-sent")
      expect(relay.recipients()).toEqual([ONE])
      expect(writes).toEqual(Array(failures + 1).fill([run.issue, mark]))
    })
  }

  for (const saved of [false, true]) {
    const action = saved ? "skips a saved delivery" : "repeats an unrecorded delivery"
    it(`${action} on recovery after three failed writes`, async () => {
      const { log, input } = setup()
      const relay = fakeSender()
      const run = input([await row(ONE), await row(TWO)], { sender: relay.sender })
      const [one] = await run.crypto.sentMarks(ONE, run.issue)
      const [two] = await run.crypto.sentMarks(TWO, run.issue)
      const errors: Error[] = []
      const record = log.record
      log.record = async (issue, recipient) => {
        if (saved && errors.length === 0) await record(issue, recipient)
        const error = new Error("disk full")
        errors.push(error)
        throw error
      }
      const error = await sendIssue(run, log).catch((e) => e)
      expect(errors).toHaveLength(3)
      expect(error).toBe(errors[2])
      expect(relay.recipients()).toEqual([ONE])
      const open = await log.find(run.issue)
      expect(open?.completedAt).toBeUndefined()
      expect(open?.recipients).toEqual(saved ? [one] : [])

      log.record = record
      const result = await sendIssue(run, log)
      const deliveries = saved ? [ONE, TWO] : [ONE, ONE, TWO]
      expect(relay.recipients()).toEqual(deliveries)
      expect(result).toEqual({
        status: "sent",
        sent: saved ? 1 : 2,
        failed: 0,
        skipped: saved ? 1 : 0,
      })
      const closed = await log.find(run.issue)
      expect(closed?.recipients).toEqual([one, two])
      expect(closed?.sent).toBe(2)
      expect(closed?.completedAt).toEqual(new Date(NOW))
      expect((await sendIssue(run, log)).status).toBe("already-sent")
      expect(relay.recipients()).toEqual(deliveries)
    })
  }

  it("does not mail again someone reached before a secret rotation, and mails the one missed", async () => {
    const { log, input } = setup()
    const subscribers = [await row(ONE), await row(TWO)]
    const failing = fakeSender((to) => to === TWO ? refused("550 mailbox full") : accepted(to))
    await sendIssue(input(subscribers, { sender: failing.sender }), log)

    const rotated = createSubscriptionCrypto({ secret: NEW_SECRET, previousSecrets: [SECRET] })
    const rerun = fakeSender()
    const result = await sendIssue(
      input(subscribers, { sender: rerun.sender, crypto: rotated }),
      log,
    )
    expect(result).toEqual({ status: "sent", sent: 1, failed: 0, skipped: 1 })
    expect(rerun.recipients()).toEqual([TWO])
    // The new recipient is recorded under the new secret, the earlier one stays as it was.
    const entry = await log.find("a-post")
    const [current] = await rotated.sentMarks(TWO, "a-post")
    expect(entry?.recipients).toContain(current)
    expect(entry?.recipients).toHaveLength(2)
  })

  it("mails nobody on a repeat after a rotation when the issue was already closed", async () => {
    const { log, input } = setup()
    const subscribers = [await row(ONE)]
    await sendIssue(input(subscribers), log)
    const rotated = createSubscriptionCrypto({ secret: NEW_SECRET, previousSecrets: [SECRET] })
    const again = fakeSender()
    const result = await sendIssue(
      input(subscribers, { sender: again.sender, crypto: rotated }),
      log,
    )
    expect(result.status).toBe("already-sent")
    expect(again.messages).toEqual([])
  })

  it("keeps the audience across a rotation, so a subscriber who joined meanwhile is still left out", async () => {
    const { log, input } = setup()
    const failing = fakeSender((to) => to === TWO ? refused("550") : accepted(to))
    await sendIssue(input([await row(ONE), await row(TWO)], { sender: failing.sender }), log)
    const rotated = createSubscriptionCrypto({ secret: NEW_SECRET, previousSecrets: [SECRET] })
    const rerun = fakeSender()
    await sendIssue(
      input([await row(ONE), await row(TWO), await row(THREE, NEW_SECRET)], {
        sender: rerun.sender,
        crypto: rotated,
      }),
      log,
    )
    expect(rerun.recipients()).toEqual([TWO])
  })

  it("mints a link that still finds a row added before a rotation", async () => {
    const { log, input } = setup()
    const old = await row(ONE)
    const rotated = createSubscriptionCrypto({ secret: NEW_SECRET, previousSecrets: [SECRET] })
    const relay = fakeSender()
    await sendIssue(
      input([old], {
        sender: relay.sender,
        crypto: rotated,
      }),
      log,
    )
    const store = createMemorySubscriberStore()
    await store.add({
      email: ONE,
      key: old.key!,
      mark: "m",
      issuedAt: NOW,
      at: new Date(NOW),
    })
    const token = new URL(relay.messages[0].listUnsubscribe!.url).searchParams.get("t")!
    expect((await rotated.verifyUnsubscribeToken(token, store))?.email).toBe(ONE)
  })

  it("writes no address to the log lines, the relay error in any letter case, or the send log", async () => {
    const { log, lines, input } = setup()
    const subscribers: Subscriber[] = [
      await row(ONE),
      await row(TWO),
      await row(THREE),
      { email: "Jane Doe <jane@example.com>", subscribedAt: new Date(NOW) },
    ]
    const relay = fakeSender((to) => {
      if (to === TWO) return refused(`550 5.1.1 <${TWO.toUpperCase()}> unknown user`)
      if (to === THREE) throw new Error(`connection reset while sending to ${THREE.toUpperCase()}`)
      return accepted(to)
    })
    const result = await sendIssue(input(subscribers, { sender: relay.sender }), log)
    expect(result).toEqual({ status: "sent", sent: 1, failed: 2, skipped: 1 })
    const everything = JSON.stringify([lines, await log.find("a-post")])
    expect(lines.length).toBeGreaterThanOrEqual(4)
    expect(everything.toLowerCase()).not.toContain("example.com")
    expect(everything).toContain("row 2")
    expect(everything).toContain("<REDACTED:EMAIL>")
  })

  it("skips a row that is not a bare address and still closes the issue", async () => {
    const { log, input } = setup()
    const relay = fakeSender()
    const result = await sendIssue(
      input(
        [
          await row(ONE),
          { email: "Jane Doe <jane@example.com>", subscribedAt: new Date(NOW) },
        ],
        { sender: relay.sender },
      ),
      log,
    )
    expect(result).toEqual({ status: "sent", sent: 1, failed: 0, skipped: 1 })
    expect(relay.recipients()).toEqual([ONE])
    expect((await log.find("a-post"))?.completedAt).toEqual(new Date(NOW))
  })

  it("refuses an empty list and records nothing, so the real send can still happen", async () => {
    const { log, input } = setup()
    expect(await sendIssue(input([]), log)).toEqual({ status: "no-subscribers" })
    expect(await log.find("a-post")).toBeUndefined()
  })

  describe("with a deadline", () => {
    /** A relay whose clock moves one millisecond per mail it was handed, accepted or not. */
    function tickingRelay(behave?: (to: string) => SendResult) {
      const relay = fakeSender(behave)
      return { ...relay, now: () => NOW + relay.messages.length }
    }
    const FOUR = "four@example.com"
    it("retries a briefly busy mailbox while the first stays busy across rotation", async () => {
      const { log, input } = setup()
      const list = [await row(ONE), await row(TWO)]
      let busy = true
      const relay = tickingRelay((to) => {
        if (to === TWO) {
          if (!busy) return accepted(to)
          busy = false
        }
        return { ...refused(to), kind: "temporary" }
      })
      const crypto = createSubscriptionCrypto({ secret: NEW_SECRET, previousSecrets: [SECRET] })
      for (let i = 0; i < 4; i++) {
        const result = await sendIssue(
          input(list, {
            sender: relay.sender,
            now: relay.now,
            deadline: relay.now() + 1,
            ...(i >= 2 && { crypto }),
          }),
          log,
        )
        expect(result.status === "partial" && result.remaining).toBe(1)
        expect(relay.recipients()).toEqual([ONE, TWO, ONE, TWO].slice(0, i + 1))
        expect(result.status === "partial" && result.sent).toBe(i === 3 ? 1 : 0)
      }
    })

    it("tries new rows before temporary retries across deadlines and rotation", async () => {
      const { log, input } = setup()
      const list = await Promise.all([ONE, TWO, THREE, FOUR].map((email) => row(email)))
      const relay = tickingRelay((to) => {
        if (to === FOUR) return accepted(to)
        return { ...refused(to), kind: to === TWO ? "permanent" : "temporary" }
      })
      const crypto = createSubscriptionCrypto({ secret: NEW_SECRET, previousSecrets: [SECRET] })
      for (let i = 0; i < 4; i++) {
        const result = await sendIssue(
          input(list, {
            sender: relay.sender,
            now: relay.now,
            deadline: relay.now() + 1,
            ...(i >= 2 && { crypto }),
          }),
          log,
        )
        expect(relay.recipients()).toEqual([ONE, TWO, THREE, FOUR].slice(0, i + 1))
        expect(result.status === "partial" && result.remaining).toBe(i < 2 ? 3 : 2)
      }
      const retry = fakeSender()
      // ONE unsubscribed while deferred. A new subscriber is outside the original audience.
      const current = [...list.slice(1), await row("new@example.com")]
      await sendIssue(input(current, { sender: retry.sender, crypto }), log)
      expect(retry.recipients()).toEqual([THREE])
    })

    it("retries unknown, authentication and thrown failures", async () => {
      const { log, input } = setup()
      const list = [await row(ONE), await row(TWO), await row(THREE)]
      const relay = fakeSender((to) => {
        if (to === ONE) throw new Error("550 no")
        if (to === TWO) return { ...refused("authentication"), responseCode: 535 }
        return { ...refused("550 no"), kind: "unknown" }
      })
      await sendIssue(input(list, { sender: relay.sender }), log)
      const retry = fakeSender()
      await sendIssue(input(list, { sender: retry.sender }), log)
      expect(retry.recipients()).toEqual([ONE, TWO, THREE])
    })
    const notBare = { email: "Jane Doe <jane@example.com>", subscribedAt: new Date(NOW) }

    it("mails everyone and closes the issue when the deadline is never reached", async () => {
      const { log, input } = setup()
      const relay = tickingRelay()
      const subscribers = [await row(ONE), await row(TWO), await row(THREE)]
      const result = await sendIssue(
        input(subscribers, { sender: relay.sender, now: relay.now, deadline: NOW + 100 }),
        log,
      )
      expect(result).toEqual({ status: "sent", sent: 3, failed: 0, skipped: 0 })
      expect(relay.recipients()).toEqual([ONE, TWO, THREE])
      expect((await log.find("a-post"))?.completedAt).toEqual(new Date(NOW + 3))
    })

    it("stops at the deadline with partial, the issue open and the lock free", async () => {
      const { log, input } = setup()
      const relay = tickingRelay()
      const subscribers = [await row(ONE), await row(TWO), await row(THREE)]
      const result = await sendIssue(
        input(subscribers, { sender: relay.sender, now: relay.now, deadline: NOW + 1 }),
        log,
      )
      expect(result).toEqual({ status: "partial", sent: 1, failed: 0, skipped: 0, remaining: 2 })
      expect(relay.recipients()).toEqual([ONE])
      const entry = await log.find("a-post")
      expect(entry).toBeDefined()
      expect(entry?.completedAt).toBeUndefined()
      expect(await log.lock("a-post")).toBeDefined()
    })

    it("finishes the list over calls with later deadlines, mailing each once", async () => {
      const { log, input } = setup()
      const relay = tickingRelay()
      const subscribers = [await row(ONE), await row(TWO), await row(THREE)]
      const statuses: string[] = []
      for (let call = 0; call < 5 && statuses.at(-1) !== "sent"; call++) {
        const deadline = relay.now() + 1
        const result = await sendIssue(
          input(subscribers, { sender: relay.sender, now: relay.now, deadline }),
          log,
        )
        statuses.push(result.status)
      }
      expect(statuses).toEqual(["partial", "partial", "sent"])
      expect(relay.recipients()).toEqual([ONE, TWO, THREE])
      expect((await log.find("a-post"))?.completedAt).toBeDefined()
    })

    it("requeues partial and sent with failures, delivering to each recipient once", async () => {
      const { log, input } = setup()
      let busy = true
      const relay = tickingRelay((to) => {
        if (to !== THREE || !busy) return accepted(to)
        busy = false
        return { ...refused(to), kind: "temporary" }
      })
      const subscribers = [await row(ONE), await row(TWO), await row(THREE)]
      const runs = []
      for (let call = 0; call < 4; call++) {
        const deadline = relay.now() + 2
        const result = await sendIssue(
          input(subscribers, { sender: relay.sender, now: relay.now, deadline }),
          log,
        )
        const entry = await log.find("a-post")
        expect(entry).toBeDefined()
        runs.push({ ...result, closed: !!entry?.completedAt })
        const requeue = result.status === "partial" ||
          (result.status === "sent" && result.failed > 0)
        if (!requeue) break
      }
      expect(runs).toEqual([
        { status: "partial", sent: 2, failed: 0, skipped: 0, remaining: 1, closed: false },
        { status: "sent", sent: 0, failed: 1, skipped: 2, closed: false },
        { status: "sent", sent: 1, failed: 0, skipped: 2, closed: true },
      ])
      expect(relay.recipients()).toEqual([ONE, TWO, THREE, THREE])
    })

    it("answers sent when the deadline passes with only reached or outside rows left", async () => {
      const { log, input } = setup()
      const failing = fakeSender((to) => to === TWO ? refused("550 mailbox full") : accepted(to))
      const first = [await row(ONE), await row(TWO), await row(THREE)]
      await sendIssue(input(first, { sender: failing.sender }), log)
      const relay = tickingRelay()
      const result = await sendIssue(
        input(
          [await row(ONE), await row(TWO), await row(THREE), await row(FOUR), notBare],
          { sender: relay.sender, now: relay.now, deadline: NOW + 1 },
        ),
        log,
      )
      expect(result).toEqual({ status: "sent", sent: 1, failed: 0, skipped: 4 })
      expect(relay.recipients()).toEqual([TWO])
      expect((await log.find("a-post"))?.completedAt).toEqual(new Date(NOW + 1))
    })

    it("mails nobody and counts the audience as remaining once the deadline passed", async () => {
      const { log, input } = setup()
      const relay = tickingRelay()
      const subscribers = [await row(ONE), await row(TWO), await row(THREE), notBare]
      const result = await sendIssue(
        input(subscribers, { sender: relay.sender, now: relay.now, deadline: NOW }),
        log,
      )
      expect(result).toEqual({ status: "partial", sent: 0, failed: 0, skipped: 0, remaining: 3 })
      expect(relay.messages).toEqual([])
      expect((await log.find("a-post"))?.completedAt).toBeUndefined()
    })

    it("reports a mail that failed before the stop, and a later run retries it", async () => {
      const { log, input } = setup()
      const relay = tickingRelay((to) => to === TWO ? refused("550 mailbox full") : accepted(to))
      const subscribers = [await row(ONE), await row(TWO), await row(THREE)]
      const result = await sendIssue(
        input(subscribers, { sender: relay.sender, now: relay.now, deadline: NOW + 2 }),
        log,
      )
      expect(result).toEqual({ status: "partial", sent: 1, failed: 1, skipped: 0, remaining: 1 })
      const rerun = fakeSender()
      expect(await sendIssue(input(subscribers, { sender: rerun.sender }), log)).toEqual({
        status: "sent",
        sent: 2,
        failed: 0,
        skipped: 1,
      })
      expect(rerun.recipients()).toEqual([TWO, THREE])
    })
  })

  it("refuses an issue that has a legacy entry with no recipient list", async () => {
    const { log, input } = setup()
    const relay = fakeSender()
    const legacy: SendLog = {
      ...log,
      find: () => Promise.resolve({ issue: "a-post", subject: "Old", startedAt: new Date(NOW) }),
    }
    const result = await sendIssue(input([await row(ONE)], { sender: relay.sender }), legacy)
    expect(result.status).toBe("already-sent")
    expect(relay.messages).toEqual([])
  })

  it("renews the lock before each due mail and before finish, and skips at deadline", async () => {
    const { log, input } = setup()
    const events: string[] = []
    const tracking: SendLog = {
      ...log,
      lock: async (issue) => {
        const held = await log.lock(issue)
        return held && {
          renew: () => {
            events.push("renew")
            return Promise.resolve()
          },
          release: async () => {
            events.push("release")
            await held.release()
          },
        }
      },
      finish: async (fin) => {
        events.push("finish")
        await log.finish(fin)
      },
    }
    const relay: EmailSender = {
      send(message) {
        events.push(`send:${message.to}`)
        return Promise.resolve(accepted(message.to as string))
      },
    }
    const notBare = { email: "Jane Doe <jane@example.com>", subscribedAt: new Date(NOW) }
    const result = await sendIssue(
      input([notBare, await row(ONE), await row(TWO)], { sender: relay }),
      tracking,
    )
    expect(result).toEqual({ status: "sent", sent: 2, failed: 0, skipped: 1 })
    expect(events).toEqual([
      "renew",
      `send:${ONE}`,
      "renew",
      `send:${TWO}`,
      "renew",
      "finish",
      "release",
    ])

    events.length = 0
    let clock = NOW
    const tickingSender: EmailSender = {
      send(message) {
        events.push(`send:${message.to}`)
        clock++
        return Promise.resolve(accepted(message.to as string))
      },
    }
    const partial = await sendIssue(
      input([await row(ONE), await row(TWO), await row(THREE)], {
        issue: "partial-post",
        sender: tickingSender,
        now: () => clock,
        deadline: NOW + 1,
      }),
      tracking,
    )
    expect(partial.status).toBe("partial")
    expect(events).toEqual(["renew", `send:${ONE}`, "release"])
  })

  it("stops before mailing the next recipient and skips finish when renew rejects", async () => {
    const { log, input } = setup()
    const relay = fakeSender()
    let renewCalls = 0
    let finishCalls = 0
    let releaseCalls = 0
    const losing: SendLog = {
      ...log,
      lock: async (issue) => {
        const held = await log.lock(issue)
        return held && {
          renew: () => {
            renewCalls++
            return renewCalls === 2
              ? Promise.reject(new Error("send lock lost"))
              : Promise.resolve()
          },
          release: async () => {
            releaseCalls++
            await held.release()
          },
        }
      },
      finish: async (fin) => {
        finishCalls++
        await log.finish(fin)
      },
    }
    await expect(
      sendIssue(input([await row(ONE), await row(TWO)], { sender: relay.sender }), losing),
    ).rejects.toThrow("send lock lost")
    expect(relay.recipients()).toEqual([ONE])
    expect(finishCalls).toBe(0)
    expect(releaseCalls).toBe(1)
  })
})
