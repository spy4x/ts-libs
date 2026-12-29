import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { encodeBase64Url } from "@std/encoding"
import type { DnsResolver } from "@spy4x/net/url-policy"
import {
  type PushNotificationMessage,
  pushNotificationMessageSchema,
  type PushSubscriptionJson,
} from "@spy4x/platform/model"
import { createReminderRunner } from "@spy4x/platform/server/reminder-runner"
import { type } from "arktype"
import { fakeClock, fakeTimers } from "../platform/server/_fake-fs.ts"
import {
  createWebPushSender,
  generateVapidKeyPair,
  MAX_PUSH_PAYLOAD_BYTES,
  type PushDelivery,
  type PushSendResult,
} from "./push.ts"
import {
  createReminderNotify,
  reminderDeliveryOutcome,
  reminderPushMessage,
} from "./push-reminders.ts"

const reminder = (summary: string, key = "task-1|2026-10-12T10:00:00.000Z") => ({ summary, key })

const delivery = (status: PushDelivery["status"], httpStatus?: number): PushDelivery => ({
  endpoint: "https://push.example.com/send/x",
  status,
  httpStatus,
  error: status === "failed" ? `HTTP ${httpStatus ?? "none"}` : "",
  deleted: status === "gone",
})

const result = (deliveries: PushDelivery[], success?: boolean): PushSendResult => ({
  success: success ?? deliveries.every((entry) => entry.status !== "failed"),
  output: "",
  error: deliveries.filter((entry) => entry.status === "failed").map((entry) => entry.error)
    .join("; "),
  deliveries,
})

/** A sender that records what it was asked to send and answers with `answer`. */
function fakeSender(answer: () => PushSendResult) {
  const sent: { userId: string | number; message: PushNotificationMessage; options: unknown }[] = []
  return {
    sent,
    send: (userId: string | number, message: PushNotificationMessage, options?: unknown) => {
      sent.push({ userId, message, options })
      return Promise.resolve(answer())
    },
  }
}

const TASK = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTODO\r\nUID:task-1\r\n" +
  "SUMMARY:Water the plants\r\nDUE:20261012T100000Z\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\n" +
  "TRIGGER;RELATED=END:PT0S\r\nEND:VALARM\r\nEND:VTODO\r\nEND:VCALENDAR\r\n"

/**
 * The real sender with throwaway keys, `devices` subscribed devices of user `owner`, and a push
 * service that answers every request with `status`. `requests` counts what reached the service.
 */
async function realSender(devices: number, status: number, lookup?: () => Promise<void>) {
  const subscriptions: PushSubscriptionJson[] = []
  for (let device = 0; device < devices; device++) {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveKey",
    ])
    subscriptions.push({
      endpoint: `https://push.example.com/send/device-${device}`,
      expirationTime: null,
      keys: {
        p256dh: encodeBase64Url(await crypto.subtle.exportKey("raw", pair.publicKey)),
        auth: encodeBase64Url(crypto.getRandomValues(new Uint8Array(16))),
      },
    })
  }
  const world = { requests: 0 }
  const resolver: DnsResolver = { resolve: () => Promise.resolve(["93.184.216.34"]) }
  const sender = await createWebPushSender({
    vapidKeys: (await generateVapidKeyPair()).keys,
    subject: "mailto:ops@example.com",
    store: {
      listByUser: async (userId) => {
        await lookup?.()
        return userId === "owner" ? subscriptions : []
      },
      deleteByEndpoint: () => Promise.resolve(),
    },
    fetch: (() => {
      world.requests++
      return Promise.resolve(new Response("", { status }))
    }) as typeof fetch,
    resolver,
  })
  return { sender, world }
}

/** A URL of exactly `bytes` bytes in UTF-8 and about half as many characters. */
const urlOf = (bytes: number) =>
  `/${"é".repeat(Math.floor((bytes - 1) / 2))}${"x".repeat((bytes - 1) % 2)}`

/** The byte length of the longest URL `createReminderNotify` takes for this sender. */
function longestUrlItBuilds(sender: Parameters<typeof createReminderNotify>[0]["sender"]): number {
  const builds = (bytes: number) => {
    try {
      createReminderNotify({ sender, userId: "owner", url: urlOf(bytes) })
      return true
    } catch {
      return false
    }
  }
  // A URL of 4096 bytes has 2049 characters, more than any message takes.
  let [fits, tooLong] = [1, 4096]
  while (tooLong - fits > 1) {
    const middle = Math.floor((fits + tooLong) / 2)
    if (builds(middle)) fits = middle
    else tooLong = middle
  }
  return fits
}

/** Titles of 120 characters that take the most room: JSON writes the first two as six bytes each. */
const WIDE_TITLES: [string, string][] = [
  ["control characters", "\u0001".repeat(120)],
  ["halves of an emoji", "\ud83d".repeat(120)],
  ["quotation marks", '"'.repeat(120)],
  ["Chinese characters", "界".repeat(120)],
  ["emoji", "😀".repeat(60)],
]

describe("reminder push message", () => {
  it("carries the task's title, the URL it was given and a tag", async () => {
    const message = await reminderPushMessage(reminder("Water the plants"), { url: "/tasks" })
    expect(message).toEqual({
      title: "Water the plants",
      body: null,
      url: "/tasks",
      tag: message.tag,
    })
    expect(message.tag).toMatch(/^[0-9a-f]{64}$/)
  })

  it("leaves the URL to the worker when none is given", async () => {
    expect((await reminderPushMessage(reminder("a"))).url).toBeNull()
  })

  it("gives the same reminder the same tag and another reminder another one", async () => {
    const first = await reminderPushMessage(reminder("a", "task-1|2026-10-12T10:00:00.000Z"))
    const again = await reminderPushMessage(reminder("renamed", "task-1|2026-10-12T10:00:00.000Z"))
    const other = await reminderPushMessage(reminder("a", "task-1|2026-10-12T10:05:00.000Z"))
    expect(again.tag).toBe(first.tag)
    expect(other.tag).not.toBe(first.tag)
  })

  it("keeps the tag at 64 characters for a key far longer than a tag may be", async () => {
    const message = await reminderPushMessage(reminder("a", `${"u".repeat(5000)}|2026`))
    expect(message.tag).toHaveLength(64)
    expect(pushNotificationMessageSchema(message) instanceof type.errors).toBe(false)
  })

  it("keeps a title of exactly 120 characters whole", async () => {
    const title = "a".repeat(120)
    expect((await reminderPushMessage(reminder(title))).title).toBe(title)
  })

  it("cuts a longer title to 120 characters ending in an ellipsis", async () => {
    const { title } = await reminderPushMessage(reminder("a".repeat(121)))
    expect(title).toBe(`${"a".repeat(119)}…`)
  })

  it("never cuts inside an emoji or between a letter and its accent", async () => {
    const family = "👨‍👩‍👧‍👦" // one character on screen, 11 code units
    const emoji = await reminderPushMessage(reminder(`${"a".repeat(115)}${family}${family}`))
    expect(emoji.title).toBe(`${"a".repeat(115)}…`)
    const accent = await reminderPushMessage(reminder(`${"a".repeat(118)}é${"b".repeat(9)}`))
    expect(accent.title).toBe(`${"a".repeat(118)}…`)
    expect(emoji.title.length).toBeLessThanOrEqual(120)
  })

  it("drops the space before the ellipsis", async () => {
    const { title } = await reminderPushMessage(reminder(`${"a".repeat(118)} ${"b".repeat(9)}`))
    expect(title).toBe(`${"a".repeat(118)}…`)
  })

  it("titles a task with no summary, or only spaces, Reminder or the text it was given", async () => {
    expect((await reminderPushMessage(reminder(""))).title).toBe("Reminder")
    expect((await reminderPushMessage(reminder("   "))).title).toBe("Reminder")
    expect((await reminderPushMessage(reminder(""), { untitled: "Erinnerung" })).title)
      .toBe("Erinnerung")
  })

  it("refuses a URL too long for a message", async () => {
    let thrown: unknown
    try {
      await reminderPushMessage(reminder("a"), { url: `/${"x".repeat(2048)}` })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(RangeError)
  })
})

describe("reminder delivery outcome", () => {
  const outcomes: [string, PushSendResult, "delivered" | "retry" | "drop"][] = [
    ["every device got it", result([delivery("sent"), delivery("sent")]), "delivered"],
    [
      "one device got it and one failed with 503",
      result([delivery("sent"), delivery("failed", 503)]),
      "delivered",
    ],
    [
      "one device got it and one gave no answer",
      result([delivery("failed"), delivery("sent")]),
      "delivered",
    ],
    ["no device is subscribed", result([]), "delivered"],
    ["the only device was gone and removed", result([delivery("gone", 410)]), "delivered"],
    [
      "every device was gone and removed",
      result([delivery("gone", 410), delivery("gone", 404)]),
      "delivered",
    ],
    [
      "one device got it and one was refused for good (403)",
      result([delivery("failed", 403), delivery("sent")]),
      "delivered",
    ],
    [
      "every device was refused for good (403, 400)",
      result([delivery("failed", 403), delivery("failed", 400)]),
      "drop",
    ],
    ["the only device was refused with 401", result([delivery("failed", 401)]), "drop"],
    ["the only device was refused with 413", result([delivery("failed", 413)]), "drop"],
    [
      "one was gone and removed and one was refused for good (403)",
      result([delivery("gone", 410), delivery("failed", 403)]),
      "drop",
    ],
    [
      "the only device was gone but could not be removed",
      result([delivery("failed", 410)]),
      "drop",
    ],
    ["the only device failed with 503", result([delivery("failed", 503)]), "retry"],
    ["the only device failed with 500", result([delivery("failed", 500)]), "retry"],
    ["the only device failed with 429", result([delivery("failed", 429)]), "retry"],
    ["the only device failed with 408", result([delivery("failed", 408)]), "retry"],
    ["the only device gave no answer", result([delivery("failed")]), "retry"],
    [
      "one was refused for good and one failed with 502",
      result([delivery("failed", 403), delivery("failed", 502)]),
      "retry",
    ],
    [
      "one was gone and one gave no answer",
      result([delivery("gone", 404), delivery("failed")]),
      "retry",
    ],
    ["the store could not be read", result([], false), "retry"],
  ]
  for (const [label, sendResult, expected] of outcomes) {
    it(`is ${expected} when ${label}`, () => {
      expect(reminderDeliveryOutcome(sendResult)).toBe(expected)
    })
  }
})

describe("reminder notify", () => {
  it("sends only on the fresh tick when the first expires during subscription lookup", async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const { sender, world } = await realSender(1, 201, () => {
      started.resolve()
      return release.promise
    })
    const notify = createReminderNotify({ sender, userId: "owner" })
    const timers = fakeTimers()
    const clock = fakeClock(Date.parse("2026-10-12T09:59:30Z"))
    let pending: ReturnType<typeof notify> | undefined
    const runner = createReminderRunner({
      listTasks: () => [TASK],
      notify: (due, signal) => pending = notify(due, signal),
      state: { load: () => Promise.resolve(null), save: () => Promise.resolve() },
      onError: () => {},
      zone: "UTC",
      clock,
      timers,
    })
    await runner.tick()
    clock.advance(60_000)
    const first = runner.tick()
    await started.promise
    timers.runAll()
    await first
    release.resolve()
    await expect(pending).rejects.toThrow("cancelled by the caller")
    expect(world.requests).toBe(0)
    await runner.tick()
    expect(world.requests).toBe(1)
  })

  for (
    const [source, withTick] of [["shutdown", false], ["shutdown", true], ["tick", true]] as const
  ) {
    const context = withTick ? "with" : "without"
    it(`cancels on ${source} during lookup ${context} a tick signal`, async () => {
      const configured = new AbortController()
      const tick = new AbortController()
      const { sender, world } = await realSender(1, 201, () => {
        const controller = source === "tick" ? tick : configured
        controller.abort()
        return Promise.resolve()
      })
      const push = Object.freeze({ signal: configured.signal, ttl: 600 })
      const notify = createReminderNotify({ sender, userId: "owner", push })
      const call = notify(reminder("a"), withTick ? tick.signal : undefined)
      await expect(call).rejects.toThrow("cancelled by the caller")
      expect(world.requests).toBe(0)
    })
  }

  it("never fetches for an already aborted tick and still sends on a direct call", async () => {
    const { sender, world } = await realSender(1, 201)
    const push = Object.freeze({ ttl: 600 })
    const notify = createReminderNotify({ sender, userId: "owner", push })
    const call = notify(reminder("a"), AbortSignal.abort())
    await expect(call).rejects.toThrow("cancelled by the caller")
    expect(world.requests).toBe(0)
    expect(await notify(reminder("b"))).toBe("delivered")
    expect(world.requests).toBe(1)
  })

  it("keeps push options across ticks without reusing the previous signal", async () => {
    const sender = fakeSender(() => result([delivery("sent")]))
    const push = Object.freeze({ ttl: 600, topic: "due", urgency: "high" })
    const notify = createReminderNotify({ sender, userId: "owner", push })
    for (const signal of [AbortSignal.abort(), new AbortController().signal]) {
      await notify(reminder("a"), signal)
      expect(sender.sent.at(-1)?.options).toEqual({ ...push, signal })
    }
  })

  it("pushes the reminder's message to the user's devices with the push options", async () => {
    const sender = fakeSender(() => result([delivery("sent")]))
    const notify = createReminderNotify({ sender, userId: "owner", url: "/", push: { ttl: 600 } })
    expect(await notify(reminder("Water the plants"))).toBe("delivered")
    expect(sender.sent).toEqual([{
      userId: "owner",
      message: await reminderPushMessage(reminder("Water the plants"), { url: "/" }),
      options: { ttl: 600 },
    }])
  })

  it("answers delivered when one of two devices failed", async () => {
    const sender = fakeSender(() => result([delivery("sent"), delivery("failed", 503)]))
    const notify = createReminderNotify({ sender, userId: "owner" })
    expect(await notify(reminder("a"))).toBe("delivered")
  })

  it("answers drop when every device was refused for good", async () => {
    const sender = fakeSender(() => result([delivery("failed", 403), delivery("failed", 401)]))
    const notify = createReminderNotify({ sender, userId: "owner" })
    expect(await notify(reminder("a"))).toBe("drop")
  })

  it("tells onDeviceFailure how many devices failed, with which status, when another got it", async () => {
    const sender = fakeSender(() =>
      result([
        delivery("failed", 403),
        delivery("sent"),
        delivery("failed"),
        delivery("gone", 410),
        delivery("failed", 403),
      ])
    )
    const told: unknown[] = []
    const notify = createReminderNotify({
      sender,
      userId: "owner",
      onDeviceFailure: (error) => told.push(error),
    })
    expect(await notify(reminder("a"))).toBe("delivered")
    expect(told).toHaveLength(1)
    expect(told[0]).toBeInstanceOf(Error)
    expect((told[0] as Error).message)
      .toBe("3 of 5 devices did not get a reminder: HTTP 403 (2), no HTTP status (1)")
  })

  it("tells onDeviceFailure which status refused every device of a dropped reminder", async () => {
    const sender = fakeSender(() => result([delivery("failed", 403), delivery("failed", 403)]))
    const told: string[] = []
    const notify = createReminderNotify({
      sender,
      userId: "owner",
      onDeviceFailure: (error) => told.push(error.message),
    })
    expect(await notify(reminder("a"))).toBe("drop")
    expect(told).toEqual(["2 of 2 devices did not get a reminder: HTTP 403 (2)"])
  })

  it("keeps the endpoint and the sender's error text out of what onDeviceFailure is told", async () => {
    const sender = fakeSender(() =>
      result([{
        ...delivery("failed", 403),
        endpoint: "https://push.example.com/send/secret-token",
        error: "the push service said secret-answer",
      }])
    )
    const told: string[] = []
    const notify = createReminderNotify({
      sender,
      userId: "owner",
      onDeviceFailure: (error) => told.push(String(error), error.stack ?? ""),
    })
    await notify(reminder("a"))
    expect(told).toHaveLength(2)
    for (const text of told) {
      expect(text).not.toContain("secret-token")
      expect(text).not.toContain("secret-answer")
      expect(text).not.toContain("push.example.com")
    }
  })

  it("does not call onDeviceFailure when every device got it, none is subscribed or the gone ones were removed", async () => {
    for (
      const deliveries of [
        [delivery("sent"), delivery("sent")],
        [],
        [delivery("gone", 410)],
        [delivery("sent"), delivery("gone", 404)],
      ]
    ) {
      const sender = fakeSender(() => result(deliveries))
      let told = 0
      const notify = createReminderNotify({
        sender,
        userId: "owner",
        onDeviceFailure: () => told++,
      })
      expect(await notify(reminder("a"))).toBe("delivered")
      expect(told).toBe(0)
    }
  })

  it("does not call onDeviceFailure for a reminder that will be tried again", async () => {
    const sender = fakeSender(() => result([delivery("failed", 403), delivery("failed", 503)]))
    let told = 0
    const notify = createReminderNotify({ sender, userId: "owner", onDeviceFailure: () => told++ })
    let thrown: unknown
    try {
      await notify(reminder("a"))
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Error)
    expect(told).toBe(0)
  })

  it("still answers delivered, or drop, when onDeviceFailure throws", async () => {
    const answers = [
      result([delivery("sent"), delivery("failed", 403)]),
      result([delivery("failed", 403)]),
    ]
    const sender = fakeSender(() => answers.shift()!)
    const notify = createReminderNotify({
      sender,
      userId: "owner",
      onDeviceFailure: () => {
        throw new Error("the log is full")
      },
    })
    expect(await notify(reminder("a"))).toBe("delivered")
    expect(await notify(reminder("a"))).toBe("drop")
  })

  it("rejects with the sender's error text when no device got it and one may get it later", async () => {
    const sender = fakeSender(() => result([delivery("failed", 503)]))
    const notify = createReminderNotify({ sender, userId: "owner" })
    let thrown: unknown
    try {
      await notify(reminder("a"))
    } catch (error) {
      thrown = error
    }
    expect((thrown as Error).message).toBe("no device got the reminder: HTTP 503")
  })

  it("sends a task title of 300 characters instead of failing on it", async () => {
    const sender = fakeSender(() => result([delivery("sent")]))
    const notify = createReminderNotify({ sender, userId: "owner" })
    await notify(reminder("a".repeat(300), `${"u".repeat(300)}|2026`))
    expect(pushNotificationMessageSchema(sender.sent[0].message) instanceof type.errors).toBe(false)
  })

  it("refuses a URL too long for a message when it is built, before any reminder", () => {
    const sender = fakeSender(() => result([]))
    expect(() => createReminderNotify({ sender, userId: "owner", url: `/${"x".repeat(2048)}` }))
      .toThrow(RangeError)
    expect(sender.sent).toEqual([])
  })

  it("refuses a URL short enough in characters but too long in bytes when it is built", () => {
    const sender = fakeSender(() => result([]))
    const url = `/${"é".repeat(2047)}`
    expect(pushNotificationMessageSchema({ title: "a", url }) instanceof type.errors).toBe(false)
    let thrown: unknown
    try {
      createReminderNotify({ sender, userId: "owner", url })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(RangeError)
    expect((thrown as Error).message).toBe("the url takes too many bytes for a push message")
    expect(sender.sent).toEqual([])
  })

  it("takes at build the longest URL the sender can push beside the widest title, and not a byte more", async () => {
    const { sender, world } = await realSender(1, 201)
    const longest = longestUrlItBuilds(sender)
    const widest = await reminderPushMessage(reminder(WIDE_TITLES[0][1]))
    const fits = await sender.send("owner", { ...widest, url: urlOf(longest) })
    expect(fits.error).toBe("")
    expect(world.requests).toBe(1)
    const over = await sender.send("owner", { ...widest, url: urlOf(longest + 1) })
    expect(over.error).toBe(
      `push payload is ${MAX_PUSH_PAYLOAD_BYTES + 1} bytes; the limit is ${MAX_PUSH_PAYLOAD_BYTES}`,
    )
    expect(world.requests).toBe(1)
  })

  for (const [label, title] of WIDE_TITLES) {
    it(`pushes a title of ${label} with the longest URL it takes at build`, async () => {
      const { sender, world } = await realSender(1, 201)
      const url = urlOf(longestUrlItBuilds(sender))
      const notify = createReminderNotify({ sender, userId: "owner", url })
      expect(await notify(reminder(title))).toBe("delivered")
      expect(world.requests).toBe(1)
    })
  }

  for (const status of [400, 401, 403, 413]) {
    it(`pushes once and reports once when the push service refuses every device with ${status}`, async () => {
      const { sender, world } = await realSender(2, status)
      const clock = fakeClock(Date.parse("2026-10-12T09:59:30Z"))
      const errors: string[] = []
      const failures: string[] = []
      let stored: unknown = null
      const runner = createReminderRunner({
        listTasks: () => [TASK],
        notify: createReminderNotify({
          sender,
          userId: "owner",
          onDeviceFailure: (error) => failures.push(error.message),
        }),
        state: {
          load: () => Promise.resolve(stored),
          save: (state) => {
            stored = state
            return Promise.resolve()
          },
        },
        zone: "UTC",
        onError: (error, step) => errors.push(`${step}: ${(error as Error).message}`),
        clock,
        timers: fakeTimers(),
      })
      for (let tick = 0; tick < 71; tick++) {
        await runner.tick()
        clock.advance(60_000)
      }
      expect(world.requests).toBe(2)
      expect(errors).toEqual(["notify: a reminder can never be delivered and was dropped"])
      expect(failures).toEqual([`2 of 2 devices did not get a reminder: HTTP ${status} (2)`])
    })
  }

  it("pushes a reminder once through a runner while one of two devices keeps failing", async () => {
    const sender = fakeSender(() => result([delivery("sent"), delivery("failed", 503)]))
    const clock = fakeClock(Date.parse("2026-10-12T09:59:30Z"))
    const errors: string[] = []
    let stored: unknown = null
    const runner = createReminderRunner({
      listTasks: () => [TASK],
      notify: createReminderNotify({ sender, userId: "owner", url: "/" }),
      state: {
        load: () => Promise.resolve(stored),
        save: (state) => {
          stored = state
          return Promise.resolve()
        },
      },
      zone: "UTC",
      onError: (error, step) => errors.push(`${step}: ${String(error)}`),
      clock,
      timers: fakeTimers(),
    })
    for (let tick = 0; tick < 70; tick++) {
      await runner.tick()
      clock.advance(60_000)
    }
    expect(sender.sent.map((entry) => entry.message.title)).toEqual(["Water the plants"])
    expect(errors).toEqual([])
  })
})

describe("reminder notify with a URL per reminder", () => {
  /** The parts of a `DueReminder` these tests use. */
  type TaskReminder = { uid: string; summary: string; key: string }
  const taskReminder = (uid: string): TaskReminder => ({ uid, summary: uid, key: `${uid}|2026` })
  const taskUrl = (task: TaskReminder) => `/tasks/${encodeURIComponent(task.uid)}`

  it("pushes each reminder with the URL its function builds from that reminder", async () => {
    const sender = fakeSender(() => result([delivery("sent")]))
    const notify = createReminderNotify({ sender, userId: "owner", url: taskUrl })
    expect(await notify(taskReminder("a b"))).toBe("delivered")
    expect(await notify(taskReminder("c"))).toBe("delivered")
    expect(sender.sent.map((entry) => entry.message.url)).toEqual(["/tasks/a%20b", "/tasks/c"])
  })

  it("leaves the URL to the worker when the function returns null", async () => {
    const sender = fakeSender(() => result([delivery("sent")]))
    const notify = createReminderNotify({ sender, userId: "owner", url: () => null })
    expect(await notify(reminder("a"))).toBe("delivered")
    expect(sender.sent[0].message.url).toBeNull()
  })

  it("drops only the reminder whose URL is too long, tells onDeviceFailure, and sends the others", async () => {
    const sender = fakeSender(() => result([delivery("sent")]))
    const told: unknown[] = []
    const notify = createReminderNotify({
      sender,
      userId: "owner",
      url: (task: TaskReminder) => task.uid === "long" ? `/${"é".repeat(2047)}` : taskUrl(task),
      onDeviceFailure: (error) => told.push(error),
    })
    expect(await notify(taskReminder("a"))).toBe("delivered")
    expect(await notify(taskReminder("long"))).toBe("drop")
    expect(await notify(taskReminder("b"))).toBe("delivered")
    expect(sender.sent.map((entry) => entry.message.url)).toEqual(["/tasks/a", "/tasks/b"])
    expect(told).toHaveLength(1)
    expect(told[0]).toBeInstanceOf(RangeError)
    expect((told[0] as Error).message).toBe("the url takes too many bytes for a push message")
  })

  for (
    const url of [
      "//evil.example/x",
      "/\\evil.example/x",
      "https://evil.example/x",
      "javascript:alert(1)",
      "tasks/a",
    ]
  ) {
    it(`drops a reminder whose function builds ${JSON.stringify(url)}, which is no path`, async () => {
      const sender = fakeSender(() => result([delivery("sent")]))
      const told: string[] = []
      const notify = createReminderNotify({
        sender,
        userId: "owner",
        url: () => url,
        onDeviceFailure: (error) => told.push(error.message),
      })
      expect(await notify(reminder("a"))).toBe("drop")
      expect(sender.sent).toEqual([])
      expect(told).toEqual(["the url must be a path on the app's own origin"])
    })
  }

  it("drops only the reminder whose URL function throws, tells onDeviceFailure what it threw, and sends the others", async () => {
    const sender = fakeSender(() => result([delivery("sent")]))
    const told: unknown[] = []
    const broken = new Error("no route for this task")
    const notify = createReminderNotify({
      sender,
      userId: "owner",
      url: (task: TaskReminder) => {
        if (task.uid === "broken") throw broken
        return taskUrl(task)
      },
      onDeviceFailure: (error) => told.push(error),
    })
    expect(await notify(taskReminder("broken"))).toBe("drop")
    expect(await notify(taskReminder("b"))).toBe("delivered")
    expect(sender.sent.map((entry) => entry.message.url)).toEqual(["/tasks/b"])
    expect(told).toEqual([broken])
  })

  it("drops a reminder whose URL function returns neither a string nor null, with a TypeError", async () => {
    const sender = fakeSender(() => result([delivery("sent")]))
    const told: unknown[] = []
    const notify = createReminderNotify({
      sender,
      userId: "owner",
      url: (() => 42) as unknown as () => string,
      onDeviceFailure: (error) => told.push(error),
    })
    expect(await notify(reminder("a"))).toBe("drop")
    expect(sender.sent).toEqual([])
    expect(told).toHaveLength(1)
    expect(told[0]).toBeInstanceOf(TypeError)
    expect((told[0] as Error).message).toBe("the url function must return a string or null")
  })

  it("reports a reminder dropped for its URL once through the runner and still sends the other", async () => {
    const clock = fakeClock(Date.parse("2026-10-12T09:59:30Z"))
    const sender = fakeSender(() => result([delivery("sent")]))
    const errors: string[] = []
    const second = TASK.replaceAll("task-1", "task-2").replace("Water", "Feed")
    const runner = createReminderRunner({
      listTasks: () => [TASK, second],
      notify: createReminderNotify({
        sender,
        userId: "owner",
        url: (task: TaskReminder) => task.uid === "task-1" ? "//evil.example" : taskUrl(task),
      }),
      state: { load: () => Promise.resolve(null), save: () => Promise.resolve() },
      zone: "UTC",
      onError: (error, step) => errors.push(`${step}: ${String(error)}`),
      clock,
      timers: fakeTimers(),
    })
    for (let tick = 0; tick < 5; tick++) {
      await runner.tick()
      clock.advance(60_000)
    }
    expect(sender.sent.map((entry) => entry.message.url)).toEqual(["/tasks/task-2"])
    expect(errors).toEqual(["notify: Error: a reminder can never be delivered and was dropped"])
  })
})
