import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"
import { FakeTime } from "@std/testing/time"
import { withProperties } from "@integration-testing"
import {
  claimTelegramUpdateId,
  createTelegramWebhookHandler,
  pollTelegramUpdates,
  TelegramBot,
  TelegramClient,
  type TelegramConversationStore,
  type TelegramUpdate,
  type TelegramUpdateStore,
} from "./telegram.ts"

const TOKEN = `123456:TEST-token_not-real`
const SECRET = `webhook-secret_1`

interface Call {
  url: string
  method: string
  params: Record<string, unknown>
}

/** A fake Bot API: records every call and answers from `answer`, or `{ ok: true, result: true }`. */
function fakeTelegram(answer?: (call: Call, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = []
  const fetcher: typeof fetch = async (input, init = {}) => {
    const url = String(input)
    const call = {
      url,
      method: url.slice(url.lastIndexOf(`/`) + 1),
      params: JSON.parse(String(init.body)),
    }
    calls.push(call)
    return answer ? await answer(call, init) : Response.json({ ok: true, result: true })
  }
  const delays: number[] = []
  const client = new TelegramClient({ token: TOKEN }, {
    fetcher,
    sleep: () => Promise.resolve(),
    onDelay: (ms) => delays.push(ms),
    random: () => 0.5,
  })
  return { client, calls, delays }
}

function memoryStore() {
  const values = new Map<string, string>()
  const ttls: number[] = []
  const store: TelegramConversationStore = {
    get: (key) => Promise.resolve(values.get(key) ?? null),
    set: (key, value, ttlSec) => {
      values.set(key, value)
      ttls.push(ttlSec)
      return Promise.resolve()
    },
    del: (key) => {
      values.delete(key)
      return Promise.resolve()
    },
  }
  return { store, values, ttls }
}

const person = { id: 7, is_bot: false, first_name: `Ann` }
const chat = { id: 42, type: `private` }
let nextId = 1

function textUpdate(text: string): TelegramUpdate {
  return {
    update_id: nextId++,
    message: { message_id: nextId, date: 1, chat, from: person, text },
  }
}

function pressUpdate(data: string): TelegramUpdate {
  return {
    update_id: nextId++,
    callback_query: {
      id: `q${nextId}`,
      from: person,
      data,
      message: { message_id: 1, date: 1, chat },
    },
  }
}

function webhookRequest(body: unknown, secret: string | null = SECRET): Request {
  const headers = new Headers({ "content-type": `application/json` })
  if (secret !== null) headers.set(`x-telegram-bot-api-secret-token`, secret)
  return new Request(`https://bot.example.com/telegram`, {
    method: `POST`,
    headers,
    body: typeof body === `string` ? body : JSON.stringify(body),
  })
}

describe(`TelegramClient`, () => {
  it(`posts the parameters as JSON to the bot's method and returns Telegram's result`, async () => {
    const sent = { message_id: 5, date: 1, chat, text: `Hi` }
    const { client, calls } = fakeTelegram(() => Response.json({ ok: true, result: sent }))
    const result = await client.sendMessage({ chat_id: 42, text: `Hi` })
    expect(result).toEqual({ ok: true, result: sent, attempts: 1 })
    expect(calls).toEqual([{
      url: `https://api.telegram.org/bot${TOKEN}/sendMessage`,
      method: `sendMessage`,
      params: { chat_id: 42, text: `Hi` },
    }])
  })

  it(`returns Telegram's description on a 400 and does not retry it`, async () => {
    const { client, calls } = fakeTelegram(() =>
      Response.json({ ok: false, error_code: 400, description: `Bad Request: chat not found` }, {
        status: 400,
      })
    )
    const result = await client.sendMessage({ chat_id: 1, text: `x` })
    expect(result).toEqual({
      ok: false,
      code: `http_error`,
      message: `Bad Request: chat not found`,
      status: 400,
      attempts: 1,
    })
    expect(calls.length).toBe(1)
  })

  it(`waits Telegram's retry_after on a 429, then succeeds`, async () => {
    let first = true
    const { client, delays } = fakeTelegram(() => {
      if (!first) return Response.json({ ok: true, result: true })
      first = false
      return Response.json(
        {
          ok: false,
          error_code: 429,
          description: `Too Many Requests`,
          parameters: { retry_after: 3 },
        },
        { status: 429 },
      )
    })
    const result = await client.deleteWebhook()
    expect(result).toEqual({ ok: true, result: true, attempts: 2 })
    expect(delays).toEqual([3000])
  })

  it(`keeps the token out of a transport error`, async () => {
    const { client } = fakeTelegram((call) => {
      throw new TypeError(`error sending request for url (${call.url})`)
    })
    const result = await client.getMe()
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).not.toContain(TOKEN)
  })

  it(`refuses a redirect instead of following it`, async () => {
    const { client, calls } = fakeTelegram(() =>
      new Response(null, { status: 302, headers: { location: `https://elsewhere.example` } })
    )
    const result = await client.getMe()
    expect(result).toMatchObject({ ok: false, code: `redirected`, status: 302 })
    expect(calls.length).toBe(1)
  })

  it(`names the method it refuses to call`, async () => {
    const { client, calls } = fakeTelegram()
    const result = await client.call(`send message`)
    expect(result).toEqual({
      ok: false,
      code: `invalid_response`,
      message: `"send message" is not a Bot API method name`,
      attempts: 0,
    })
    expect(calls.length).toBe(0)
  })

  it(`quotes at most 64 characters of a method name it refuses`, async () => {
    const { client, calls } = fakeTelegram()
    const result = await client.call(`${"a".repeat(64)} and more`)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toBe(`${JSON.stringify("a".repeat(64))} is not a Bot API method name`)
    expect(calls.length).toBe(0)
  })

  /** A 429 asking for a 30s wait, so a call that is not cut short would take that long. */
  const tooManyRequests = () =>
    Promise.resolve(Response.json(
      {
        ok: false,
        error_code: 429,
        description: `Too Many Requests`,
        parameters: { retry_after: 30 },
      },
      { status: 429 },
    ))

  for (const outcome of ["throws", "rejects", "completes", "is aborted"]) {
    it(`with a signal, retries a 429 only on success when sleep ${outcome}`, async () => {
      const controller = new AbortController()
      const { signal } = controller
      let listeners = 0
      const add = signal.addEventListener.bind(signal)
      const remove = signal.removeEventListener.bind(signal)
      signal.addEventListener = (...args: Parameters<typeof add>) => (listeners++, add(...args))
      signal.removeEventListener = (
        ...args: Parameters<typeof remove>
      ) => (listeners--, remove(...args))
      let requests = 0
      const waits: number[] = []
      const pending = Promise.withResolvers<void>()
      const client = new TelegramClient({ token: TOKEN }, {
        fetcher: () =>
          ++requests === 1
            ? tooManyRequests()
            : Promise.resolve(Response.json({ ok: true, result: true })),
        sleep: (ms) => {
          waits.push(ms)
          if (outcome === "throws") throw new Error("sleep failed")
          if (outcome === "rejects") return Promise.reject(new Error("sleep failed"))
          if (outcome === "completes") return Promise.resolve()
          queueMicrotask(() => controller.abort())
          return pending.promise
        },
      })
      const result = await client.call("getMe", {}, { signal })
      expect(listeners).toBe(0)
      expect(waits).toEqual([30_000])
      expect(requests).toBe(outcome === "completes" ? 2 : 1)
      if (outcome === "completes") {
        expect(result).toEqual({ ok: true, result: true, attempts: 2 })
      } else if (outcome === "is aborted") {
        pending.reject(new Error("late failure"))
        expect(result).toMatchObject({ ok: false, code: "aborted", attempts: 1 })
      } else {
        expect(result).toEqual({
          ok: false,
          code: "http_error",
          message: "Too Many Requests",
          status: 429,
          attempts: 1,
        })
      }
    })
  }

  it(`ends at once when aborted while it waits to retry, leaving no timer behind`, async () => {
    const controller = new AbortController()
    let requests = 0
    const client = new TelegramClient({ token: TOKEN }, {
      fetcher: () => (requests++, tooManyRequests()),
      // Runs once the wait has started, the way a person cancels during it.
      onDelay: () => queueMicrotask(() => controller.abort()),
    })
    // Tracks the retry wait's timer: the test runner does not report one left pending.
    const pendingWaits = new Set<number>()
    const { setTimeout: realSet, clearTimeout: realClear } = globalThis
    const fakes = {
      setTimeout: ((fn: () => void, ms?: number) => {
        const id = realSet(fn, ms)
        if ((ms ?? 0) >= 20_000) pendingWaits.add(id)
        return id
      }) as typeof setTimeout,
      clearTimeout: (id?: number) => {
        pendingWaits.delete(id!)
        realClear(id)
      },
    }
    await withProperties(globalThis, fakes, async () => {
      const startedAt = Date.now()
      const result = await client.call(`getMe`, {}, { signal: controller.signal })
      // One request went out; the attempt that only saw the abort sent nothing and is not counted.
      expect(result).toMatchObject({ ok: false, code: `aborted`, attempts: 1 })
      expect(requests).toBe(1)
      // Five seconds of slack for a loaded machine, against a 30-second retry wait.
      expect(Date.now() - startedAt).toBeLessThan(5_000)
      expect(pendingWaits.size).toBe(0)
    })
  })

  it("skips the retry wait if already aborted", async () => {
    const controller = new AbortController()
    let waits = 0
    const client = new TelegramClient({ token: TOKEN }, {
      fetcher: tooManyRequests,
      sleep: () => {
        waits++
        return Promise.resolve()
      },
      onDelay: () => controller.abort(),
    })
    const result = await client.call(`getMe`, {}, { signal: controller.signal })
    expect(result).toMatchObject({ ok: false, code: "aborted", attempts: 1 })
    expect(waits).toBe(0)
  })

  it(`throws on a malformed token without quoting it`, () => {
    expect(() => new TelegramClient({ token: `secret-without-colon` })).toThrow(
      /malformed; expected <digits>:<letters>$/,
    )
  })

  it(`answers a bad timeoutMs or requestTimeoutMs with a failure and sends nothing`, async () => {
    const { client, calls } = fakeTelegram()
    for (const timeoutMs of [-1, NaN, Infinity, 2 ** 53]) {
      const result = await client.call(`getMe`, {}, { timeoutMs })
      expect(result).toEqual({
        ok: false,
        code: `invalid_response`,
        message: `timeoutMs must be between 0 and ${2 ** 53 - 1}`,
        attempts: 0,
      })
    }
    expect(calls).toEqual([])

    let badClientCalls = 0
    const badClient = new TelegramClient({ token: TOKEN }, {
      fetcher: () => {
        badClientCalls++
        return Promise.resolve(Response.json({ ok: true, result: true }))
      },
      requestTimeoutMs: NaN,
    })
    const result = await badClient.call(`getMe`)
    expect(result).toEqual({
      ok: false,
      code: `invalid_response`,
      message: `requestTimeoutMs must be between 0 and ${2 ** 53 - 1}`,
      attempts: 0,
    })
    const perCallResult = await badClient.call(`getMe`, {}, { timeoutMs: -1 })
    expect(perCallResult).toEqual({
      ok: false,
      code: `invalid_response`,
      message: `timeoutMs must be between 0 and ${2 ** 53 - 1}`,
      attempts: 0,
    })
    expect(badClientCalls).toBe(0)
  })

  it("accepts timeoutMs: 0 as the lower bound and sends the request", async () => {
    const { client, calls } = fakeTelegram()
    const result = await client.call("getMe", {}, { timeoutMs: 0, retry: false })
    expect(calls.length).toBe(1)
    expect(result.attempts).toBe(1)
    expect(result.ok || result.code === "timeout").toBe(true)
  })

  it("returns invalid_response when params cannot be serialized and sends nothing", async () => {
    const { client, calls } = fakeTelegram()
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const cases: [string, object][] = [
      ["circular JSON params", circular],
      ["Blob with circular nested object", { video: video(), extra: circular }],
      ["BigInt in JSON params", { chat_id: 1n }],
      [
        "throwing toJSON containing token",
        {
          toJSON() {
            throw new Error(`secret ${TOKEN}`)
          },
        },
      ],
    ]
    for (const [name, params] of cases) {
      const result = await client.call("sendMessage", params)
      expect(result, name).toEqual({
        ok: false,
        code: "invalid_response",
        message: "Telegram call parameters could not be serialized",
        attempts: 0,
      })
    }
    expect(calls).toEqual([])
  })

  it("ignores non-finite retry_after values and falls back to Retry-After or backoff", async () => {
    const cases: [string, string, HeadersInit | undefined, number][] = [
      ["1e309 without header", "1e309", undefined, 1_000],
      ["1e309 with Retry-After header", "1e309", { "Retry-After": "3" }, 3_000],
      ["1e306 overflowing * 1000 without header", "1e306", undefined, 1_000],
    ]
    for (const [name, rawRetryAfter, headers, expectedDelay] of cases) {
      let first = true
      const { client, delays } = fakeTelegram(() => {
        if (!first) return Response.json({ ok: true, result: true })
        first = false
        const body = `{"ok":false,"error_code":429,"description":"Too Many Requests",` +
          `"parameters":{"retry_after":${rawRetryAfter}}}`
        return new Response(
          body,
          { status: 429, headers: { "content-type": "application/json", ...headers } },
        )
      })
      const result = await client.call("getMe")
      expect(result, name).toEqual({ ok: true, result: true, attempts: 2 })
      expect(delays, name).toEqual([expectedDelay])
    }
  })

  for (const statusCode of [429, 503]) {
    it(`waits Retry-After on a plain-text ${statusCode} response, then succeeds`, async () => {
      let first = true
      const { client, delays } = fakeTelegram(() => {
        if (!first) return Response.json({ ok: true, result: true })
        first = false
        return new Response(`busy`, { status: statusCode, headers: { "Retry-After": `3` } })
      })
      const result = await client.call(`getMe`)
      expect(result).toEqual({ ok: true, result: true, attempts: 2 })
      expect(delays).toEqual([3_000])
    })
  }

  it(`redacts the bot token from JSON description and non-JSON statusText`, async () => {
    const [tokenId, tokenSecret] = TOKEN.split(`:`)
    const encodedUpper = `${tokenId}%3A${tokenSecret}`
    const encodedLower = `${tokenId}%3a${tokenSecret}`
    const doubleEncodedUpper = `${tokenId}%253A${tokenSecret}`
    const doubleEncodedLower = `${tokenId}%253a${tokenSecret}`
    const cases: { name: string; response: () => Response; expectedSubstring: string }[] = [
      {
        name: `JSON description with literal colon`,
        response: () =>
          Response.json(
            { ok: false, error_code: 400, description: `bad url bot${TOKEN}/getMe` },
            { status: 400 },
          ),
        expectedSubstring: `bad url bot[redacted]/getMe`,
      },
      {
        name: `JSON description with multiple tokens`,
        response: () =>
          Response.json(
            {
              ok: false,
              error_code: 400,
              description: `first bot${TOKEN}/a second bot${TOKEN}/b`,
            },
            { status: 400 },
          ),
        expectedSubstring: `first bot[redacted]/a second bot[redacted]/b`,
      },
      {
        name: `JSON description with %3A`,
        response: () =>
          Response.json(
            { ok: false, error_code: 400, description: `bad url bot${encodedUpper}/getMe` },
            { status: 400 },
          ),
        expectedSubstring: `bad url bot[redacted]/getMe`,
      },
      {
        name: `JSON description with %253A`,
        response: () =>
          Response.json(
            { ok: false, error_code: 400, description: `bad url bot${doubleEncodedUpper}/getMe` },
            { status: 400 },
          ),
        expectedSubstring: `bad url bot[redacted]/getMe`,
      },
      {
        name: `JSON description with %253a`,
        response: () =>
          Response.json(
            { ok: false, error_code: 400, description: `bad url bot${doubleEncodedLower}/getMe` },
            { status: 400 },
          ),
        expectedSubstring: `bad url bot[redacted]/getMe`,
      },
      {
        name: `non-JSON statusText with literal colon`,
        response: () =>
          new Response(`not json`, { status: 400, statusText: `bad bot${TOKEN}/getMe` }),
        expectedSubstring: `400 bad bot[redacted]/getMe`,
      },
      {
        name: `non-JSON statusText with %3a`,
        response: () =>
          new Response(`not json`, { status: 400, statusText: `bad bot${encodedLower}/getMe` }),
        expectedSubstring: `400 bad bot[redacted]/getMe`,
      },
      {
        name: `non-JSON statusText with %253A`,
        response: () =>
          new Response(`not json`, {
            status: 400,
            statusText: `bad bot${doubleEncodedUpper}/getMe`,
          }),
        expectedSubstring: `400 bad bot[redacted]/getMe`,
      },
      {
        name: `non-JSON statusText with %253a`,
        response: () =>
          new Response(`not json`, {
            status: 400,
            statusText: `bad bot${doubleEncodedLower}/getMe`,
          }),
        expectedSubstring: `400 bad bot[redacted]/getMe`,
      },
    ]
    for (const c of cases) {
      const { client } = fakeTelegram(c.response)
      const result = await client.call(`getMe`)
      expect(result.ok, c.name).toBe(false)
      if (result.ok) continue
      expect(result.message, c.name).toBe(c.expectedSubstring)
      const serialized = JSON.stringify(result)
      expect(serialized, c.name).not.toContain(TOKEN)
      expect(serialized, c.name).not.toContain(tokenSecret)
      expect(serialized, c.name).not.toContain(encodedUpper)
      expect(serialized, c.name).not.toContain(encodedLower)
      expect(serialized, c.name).not.toContain(doubleEncodedUpper)
      expect(serialized, c.name).not.toContain(doubleEncodedLower)
    }
  })
})

/**
 * A fake Bot API that keeps every request as `fetch` would send it: the body is serialized into a
 * `Request` per attempt, so a body that cannot be sent twice fails the second attempt.
 */
function fakeUploadTelegram(answer?: (attempt: number) => Response) {
  const requests: Request[] = []
  const fetcher: typeof fetch = (input, init = {}) => {
    requests.push(new Request(String(input), init))
    return Promise.resolve(
      answer ? answer(requests.length) : Response.json({ ok: true, result: true }),
    )
  }
  const client = new TelegramClient({ token: TOKEN }, {
    fetcher,
    sleep: () => Promise.resolve(),
    random: () => 0.5,
  })
  return { client, requests }
}

const VIDEO_BYTES = new Uint8Array([0, 1, 2, 3, 250, 251, 252, 253])
const video = () => new File([VIDEO_BYTES], `short.mp4`, { type: `video/mp4` })

describe(`TelegramClient file uploads`, () => {
  it(`sends the same JSON as before, as application/json, when no value is a Blob`, async () => {
    const { client, requests } = fakeUploadTelegram()
    const params = { chat_id: 42, video: `https://example.com/short.mp4`, reply_markup: { a: 1 } }
    await client.call(`sendVideo`, params)
    expect(requests[0].headers.get(`content-type`)).toBe(`application/json`)
    expect(await requests[0].text()).toBe(JSON.stringify(params))
  })

  it(`sends a Blob value as a file part of a multipart body with fetch's boundary`, async () => {
    const { client, requests } = fakeUploadTelegram()
    const result = await client.call(`sendVideo`, { chat_id: 42, video: video() })
    expect(result).toEqual({ ok: true, result: true, attempts: 1 })
    expect(requests.length).toBe(1)
    expect(requests[0].headers.get(`content-type`)).toMatch(/^multipart\/form-data; boundary=/)
    const part = (await requests[0].formData()).get(`video`)
    expect(part).toBeInstanceOf(File)
    expect((part as File).name).toBe(`short.mp4`)
    expect(new Uint8Array(await (part as File).arrayBuffer())).toEqual(VIDEO_BYTES)
  })

  it(`sends a string value next to a Blob as it is`, async () => {
    const { client, requests } = fakeUploadTelegram()
    await client.call(`sendVideo`, { video: video(), caption: `New Short: "a" & b` })
    expect((await requests[0].formData()).get(`caption`)).toBe(`New Short: "a" & b`)
  })

  it(`sends a number or boolean value next to a Blob as its text`, async () => {
    const { client, requests } = fakeUploadTelegram()
    await client.call(`sendVideo`, { video: video(), chat_id: -100123, supports_streaming: true })
    const form = await requests[0].formData()
    expect(form.get(`chat_id`)).toBe(`-100123`)
    expect(form.get(`supports_streaming`)).toBe(`true`)
  })

  it(`sends an object or array value next to a Blob as JSON`, async () => {
    const { client, requests } = fakeUploadTelegram()
    const reply_markup = { inline_keyboard: [[{ text: `Read`, url: `https://example.com` }]] }
    const caption_entities = [{ type: `bold`, offset: 0, length: 3 }]
    await client.call(`sendVideo`, { video: video(), reply_markup, caption_entities })
    const form = await requests[0].formData()
    expect(form.get(`reply_markup`)).toBe(JSON.stringify(reply_markup))
    expect(form.get(`caption_entities`)).toBe(JSON.stringify(caption_entities))
  })

  it(`leaves out an undefined or null value next to a Blob`, async () => {
    const { client, requests } = fakeUploadTelegram()
    await client.call(`sendVideo`, { video: video(), caption: undefined, reply_markup: null })
    expect([...(await requests[0].formData()).keys()]).toEqual([`video`])
  })

  it(`sends the whole file again when a failed upload is retried`, async () => {
    const { client, requests } = fakeUploadTelegram((attempt) =>
      attempt === 1
        ? Response.json(
          { ok: false, error_code: 429, description: `Too Many Requests` },
          { status: 429 },
        )
        : Response.json({ ok: true, result: true })
    )
    const result = await client.call(`sendVideo`, { chat_id: 42, video: video() })
    expect(result).toEqual({ ok: true, result: true, attempts: 2 })
    const part = (await requests[1].formData()).get(`video`)
    expect(part).toBeInstanceOf(File)
    expect(new Uint8Array(await (part as File).arrayBuffer())).toEqual(VIDEO_BYTES)
  })

  it(`refuses a redirect on an upload instead of following it`, async () => {
    const { client, requests } = fakeUploadTelegram(() =>
      new Response(null, { status: 302, headers: { location: `https://elsewhere.example` } })
    )
    const result = await client.call(`sendVideo`, { chat_id: 42, video: video() })
    expect(result).toMatchObject({ ok: false, code: `redirected`, status: 302 })
    expect(requests.length).toBe(1)
  })
})

describe(`TelegramBot behind the webhook handler`, () => {
  function setup(options: { username?: string } = {}) {
    const telegram = fakeTelegram()
    const { store, values, ttls } = memoryStore()
    const bot = new TelegramBot({
      client: telegram.client,
      username: options.username,
      conversations: { store, ttlSec: 600 },
    })
    const errors: unknown[] = []
    const webhook = createTelegramWebhookHandler({
      secretToken: SECRET,
      onUpdate: (update) => bot.handleUpdate(update),
      onError: (error) => errors.push(error),
    })
    return { ...telegram, bot, webhook, errors, store, values, ttls }
  }

  it(`routes /start to its handler, which replies in the chat`, async () => {
    const { bot, webhook, calls } = setup()
    bot.command(`start`, (ctx) => ctx.reply(`Welcome`))
    const response = await webhook(webhookRequest(textUpdate(`/start`)))
    expect(response.status).toBe(200)
    expect(calls.map((call) => [call.method, call.params])).toEqual([
      [`sendMessage`, { chat_id: 42, text: `Welcome` }],
    ])
  })

  it(`routes a button press by its prefix and answers the press`, async () => {
    const { bot, webhook, calls } = setup()
    bot.callback(`menu`, (ctx) => ctx.reply(`You chose ${ctx.args}`))
    await webhook(webhookRequest(pressUpdate(`menu:reports`)))
    expect(calls.map((call) => call.method)).toEqual([`sendMessage`, `answerCallbackQuery`])
    expect(calls[0].params.text).toBe(`You chose reports`)
  })

  it(`still answers a button press whose handler threw`, async () => {
    const { bot, calls } = setup()
    bot.callback(`menu`, () => {
      throw new Error(`boom`)
    })
    await expect(bot.handleUpdate(pressUpdate(`menu`))).rejects.toThrow(`boom`)
    expect(calls.map((call) => call.method)).toEqual([`answerCallbackQuery`])
  })

  it(`answers a press only once when the handler answered it`, async () => {
    const { bot, calls } = setup()
    bot.callback(`save`, (ctx) => ctx.answer(`Saved`))
    await bot.handleUpdate(pressUpdate(`save`))
    expect(calls.map((call) => [call.method, call.params.text])).toEqual([
      [`answerCallbackQuery`, `Saved`],
    ])
  })

  it(`answers a press on a message the bot cannot see, without a handler`, async () => {
    const { bot, calls } = setup()
    const seen: string[] = []
    bot.callback(`menu`, () => seen.push(`menu`))
    const update: TelegramUpdate = {
      update_id: nextId++,
      callback_query: { id: `inline-1`, from: person, data: `menu` },
    }
    expect(await bot.handleUpdate(update)).toBe(false)
    expect(seen).toEqual([])
    expect(calls.map((call) => [call.method, call.params.callback_query_id])).toEqual([
      [`answerCallbackQuery`, `inline-1`],
    ])
  })

  it(`gives a command the text after it as args`, async () => {
    const { bot } = setup()
    let args = ``
    bot.command(`link`, (ctx) => (args = ctx.args))
    await bot.handleUpdate(textUpdate(`/link ABC123`))
    expect(args).toBe(`ABC123`)
  })

  it(`ignores a command addressed to another bot`, async () => {
    const { bot } = setup({ username: `our_bot` })
    const seen: string[] = []
    bot.command(`start`, () => seen.push(`start`))
    bot.text((ctx) => seen.push(`text: ${ctx.text}`))
    expect(await bot.handleUpdate(textUpdate(`/start@other_bot`))).toBe(false)
    expect(await bot.handleUpdate(textUpdate(`/start@Our_Bot`))).toBe(true)
    expect(seen).toEqual([`start`])
  })

  it(`refuses a call with a wrong secret and never runs a handler`, async () => {
    const { bot, webhook, calls } = setup()
    bot.command(`start`, (ctx) => ctx.reply(`Welcome`))
    const response = await webhook(webhookRequest(textUpdate(`/start`), `webhook-secret_2`))
    expect(response.status).toBe(401)
    expect(calls).toEqual([])
  })

  it(`refuses a call with no secret header`, async () => {
    const { bot, webhook, calls } = setup()
    bot.command(`start`, (ctx) => ctx.reply(`Welcome`))
    const response = await webhook(webhookRequest(textUpdate(`/start`), null))
    expect(response.status).toBe(401)
    expect(calls).toEqual([])
  })

  it(`answers 400 to a body that is not an update, and 413 to one over the cap`, async () => {
    const { webhook } = setup()
    expect((await webhook(webhookRequest(`{not json`))).status).toBe(400)
    expect((await webhook(webhookRequest({ update_id: `one` }))).status).toBe(400)
    const small = createTelegramWebhookHandler({
      secretToken: SECRET,
      onUpdate: () => {},
      onError: () => {},
      maxBodyBytes: 16,
    })
    expect((await small(webhookRequest(textUpdate(`/start`)))).status).toBe(413)
  })

  it(`checks the secret before it reads the body`, async () => {
    const { webhook } = setup()
    let pulled = false
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled = true
        controller.enqueue(new TextEncoder().encode(JSON.stringify(textUpdate(`/start`))))
        controller.close()
      },
    }, { highWaterMark: 0 }) // pulled only when someone reads it
    const request = new Request(`https://bot.example.com/telegram`, {
      method: `POST`,
      headers: { "x-telegram-bot-api-secret-token": `wrong` },
      body,
    })
    expect((await webhook(request)).status).toBe(401)
    expect(pulled).toBe(false)
  })

  it(`accepts a body up to 1 MiB by default and refuses one byte more`, async () => {
    const { webhook } = setup()
    const padded = (size: number) => {
      const base = JSON.stringify({ update_id: 1, pad: `` })
      return JSON.stringify({ update_id: 1, pad: `x`.repeat(size - base.length) })
    }
    expect((await webhook(webhookRequest(padded(1024 * 1024)))).status).toBe(200)
    expect((await webhook(webhookRequest(padded(1024 * 1024 + 1)))).status).toBe(413)
  })

  it(`answers 200 when the handler throws, and reports the error`, async () => {
    const { bot, webhook, errors } = setup()
    bot.command(`start`, () => {
      throw new Error(`boom`)
    })
    const response = await webhook(webhookRequest(textUpdate(`/start`)))
    expect(response.status).toBe(200)
    expect(errors).toEqual([new Error(`boom`)])
  })

  it(`refuses to build with a secret Telegram would not accept`, () => {
    expect(() =>
      createTelegramWebhookHandler({
        secretToken: `has space`,
        onUpdate: () => {},
        onError: () => {},
      })
    ).toThrow(TypeError)
  })
})

describe(`TelegramBot conversations`, () => {
  /** A product's two-step rename flow, registered the same way on every bot instance. */
  function renameBot(store: TelegramConversationStore) {
    const { client, calls } = fakeTelegram()
    const bot = new TelegramBot({ client, conversations: { store, ttlSec: 600 } })
      .command(`rename`, async (ctx) => {
        await ctx.conversation.start(`rename`)
        await ctx.reply(`New name?`)
      })
      .command(`cancel`, (ctx) => ctx.conversation.end())
      .conversation(`rename`, {
        name: async (ctx) => {
          await ctx.reply(`Sure? yes or no`)
          return { step: `confirm`, data: { name: ctx.text } }
        },
        confirm: async (ctx, data) => {
          await ctx.reply(ctx.text === `yes` ? `Renamed to ${data.name}` : `Kept`)
          return { done: true }
        },
      })
    return { bot, calls }
  }

  it(`survives a restart, because its state lives in the passed-in store`, async () => {
    const { store, values } = memoryStore()
    const before = renameBot(store)
    await before.bot.handleUpdate(textUpdate(`/rename`))
    await before.bot.handleUpdate(textUpdate(`Budget`))

    const after = renameBot(store) // a new process: nothing but the store carries over
    await after.bot.handleUpdate(textUpdate(`yes`))
    expect(after.calls.map((call) => call.params.text)).toEqual([`Renamed to Budget`])
    expect(values.size).toBe(0)
  })

  it(`saves each step with the configured expiry`, async () => {
    const { store, ttls } = memoryStore()
    const { bot } = renameBot(store)
    await bot.handleUpdate(textUpdate(`/rename`))
    await bot.handleUpdate(textUpdate(`Budget`))
    expect(ttls).toEqual([600, 600])
  })

  it(`lets a command end a running conversation`, async () => {
    const { store, values } = memoryStore()
    const { bot, calls } = renameBot(store)
    await bot.handleUpdate(textUpdate(`/rename`))
    await bot.handleUpdate(textUpdate(`/cancel`))
    expect(values.size).toBe(0)
    await bot.handleUpdate(textUpdate(`Budget`))
    expect(calls.map((call) => call.params.text)).toEqual([`New name?`])
  })

  it(`drops a saved state whose step no longer exists`, async () => {
    const { store, values } = memoryStore()
    values.set(
      `telegram:conversation:42:7`,
      JSON.stringify({ name: `rename`, step: `old`, data: {} }),
    )
    const { bot } = renameBot(store)
    expect(await bot.handleUpdate(textUpdate(`hello`))).toBe(false)
    expect(values.size).toBe(0)
  })

  it(`drops a saved state whose step is a name every object inherits, such as constructor`, async () => {
    const { store, values } = memoryStore()
    values.set(
      `telegram:conversation:42:7`,
      JSON.stringify({ name: `rename`, step: `constructor`, data: {} }),
    )
    const { bot } = renameBot(store)
    expect(await bot.handleUpdate(textUpdate(`hello`))).toBe(false)
    expect(values.size).toBe(0)
  })

  it(`refuses a next step named constructor`, async () => {
    const { store } = memoryStore()
    const bot = new TelegramBot({ client: fakeTelegram().client, conversations: { store } })
      .command(`go`, (ctx) => ctx.conversation.start(`flow`))
      .conversation(`flow`, { first: () => ({ step: `constructor` }) })
    await bot.handleUpdate(textUpdate(`/go`))
    await expect(bot.handleUpdate(textUpdate(`answer`))).rejects.toThrow(
      `Conversation "flow" has no step "constructor"`,
    )
  })

  it(`gives two answers sent at once each their own step`, async () => {
    const { store } = memoryStore()
    const { bot, calls } = renameBot(store)
    await bot.handleUpdate(textUpdate(`/rename`))
    await Promise.all([
      bot.handleUpdate(textUpdate(`Budget`)),
      bot.handleUpdate(textUpdate(`yes`)),
    ])
    expect(calls.map((call) => call.params.text)).toEqual([
      `New name?`,
      `Sure? yes or no`,
      `Renamed to Budget`,
    ])
  })

  it(`runs a person's next update after the previous one threw`, async () => {
    const { client } = fakeTelegram()
    const seen: string[] = []
    const bot = new TelegramBot({ client })
      .command(`fail`, () => Promise.reject(new Error(`boom`)))
      .text((ctx) => void seen.push(ctx.text ?? ``))
    const [failed, next] = await Promise.allSettled([
      bot.handleUpdate(textUpdate(`/fail`)),
      bot.handleUpdate(textUpdate(`after`)),
    ])
    expect(failed.status).toBe(`rejected`)
    expect(next).toEqual({ status: `fulfilled`, value: true })
    expect(seen).toEqual([`after`])
  })

  it(`refuses to register a conversation without a store`, () => {
    const bot = new TelegramBot({ client: fakeTelegram().client })
    expect(() => bot.conversation(`rename`, { name: () => ({ done: true }) })).toThrow(
      /needs options.conversations/,
    )
  })
})

describe(`pollTelegramUpdates`, () => {
  it(`stops when its signal aborts during a long poll`, async () => {
    const controller = new AbortController()
    const { client, calls } = fakeTelegram((_call, init) =>
      new Promise((_resolve, reject) => {
        init.signal!.addEventListener(`abort`, () => reject(init.signal!.reason))
      })
    )
    const errors: unknown[] = []
    const started = Date.now()
    const loop = pollTelegramUpdates({
      client,
      signal: controller.signal,
      onUpdate: () => {},
      onError: (error) => errors.push(error),
    })
    while (calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 0))
    controller.abort()
    await loop
    // Five seconds of slack for a loaded machine; without the abort the call would hang until its
    // 40s timeout.
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(calls.length).toBe(1)
    expect(calls[0].params.timeout).toBe(30)
    expect(errors).toEqual([])
  })

  it(`stops while waiting after a failed call when its signal aborts`, async () => {
    const controller = new AbortController()
    const { client } = fakeTelegram(() =>
      Response.json({ ok: false, error_code: 409, description: `Conflict` }, { status: 409 })
    )
    const errors: unknown[] = []
    using time = new FakeTime()
    let stopped = false
    // The first backoff is 1s, and the abort comes 20ms into it.
    const loop = pollTelegramUpdates({
      client,
      signal: controller.signal,
      onUpdate: () => {},
      onError: (error) => {
        errors.push(error)
        setTimeout(() => controller.abort(), 20)
      },
    }).then(() => stopped = true)
    // Half a second in steps of 10 ms, so the failed call's retries settle before the clock moves.
    for (let step = 0; step < 50 && !stopped; step++) await time.tickAsync(10)
    expect(stopped).toBe(true)
    await loop
    expect(errors.map(String)).toEqual([`Error: Telegram getUpdates failed: http_error: Conflict`])
  })

  it(`moves the offset past an update that is not valid, and reports it`, async () => {
    const controller = new AbortController()
    const batches: unknown[][] = [[{ update_id: 20, message: `not a message` }]]
    const { client, calls } = fakeTelegram(() => {
      const batch = batches.shift()
      if (!batch) controller.abort()
      return Response.json({ ok: true, result: batch ?? [] })
    })
    const seen: number[] = []
    const errors: unknown[] = []
    await pollTelegramUpdates({
      client,
      signal: controller.signal,
      onUpdate: (update) => seen.push(update.update_id),
      onError: (error) => errors.push(error),
    })
    expect(seen).toEqual([])
    expect(errors.map(String)).toEqual([`Error: Telegram sent an update that is not valid`])
    expect(calls.map((call) => call.params.offset)).toEqual([undefined, 21])
  })

  it(`hands every update over in order and moves the offset past each, even one that threw`, async () => {
    const controller = new AbortController()
    const batches: unknown[][] = [[
      { update_id: 10, message: { message_id: 1, date: 1, chat, text: `a` } },
      { update_id: 11, message: { message_id: 2, date: 1, chat, text: `b` } },
    ]]
    const { client, calls } = fakeTelegram(() => {
      const batch = batches.shift()
      if (!batch) controller.abort()
      return Response.json({ ok: true, result: batch ?? [] })
    })
    const seen: number[] = []
    const errors: unknown[] = []
    await pollTelegramUpdates({
      client,
      signal: controller.signal,
      onUpdate: (update) => {
        seen.push(update.update_id)
        if (update.update_id === 10) throw new Error(`handler failed`)
      },
      onError: (error) => errors.push(error),
    })
    expect(seen).toEqual([10, 11])
    expect(errors).toEqual([new Error(`handler failed`)])
    expect(calls.map((call) => call.params.offset)).toEqual([undefined, 12])
  })

  it("reports invalid_response and sends nothing when timeoutSec is NaN", async () => {
    const controller = new AbortController()
    const { client, calls } = fakeTelegram()
    const errors: unknown[] = []
    await pollTelegramUpdates({
      client,
      signal: controller.signal,
      timeoutSec: NaN,
      sleep: () => Promise.resolve(),
      onUpdate: () => {},
      onError: (error) => {
        errors.push(error)
        controller.abort()
      },
    })
    expect(calls).toEqual([])
    expect(errors.map(String)).toEqual([
      `Error: Telegram getUpdates failed: invalid_response: timeoutMs must be between 0 and ${
        2 ** 53 - 1
      }`,
    ])
  })
})

function updateMemoryStore() {
  const values = new Map<string, string>()
  const setCalls: Array<{ key: string; value: string; ttlSec: number }> = []
  const getCalls: string[] = []
  const store: TelegramUpdateStore = {
    get(key) {
      getCalls.push(key)
      return Promise.resolve(values.get(key) ?? null)
    },
    setIfAbsent(key, value, ttlSec) {
      setCalls.push({ key, value, ttlSec })
      if (values.has(key)) return Promise.resolve(false)
      values.set(key, value)
      return Promise.resolve(true)
    },
  }
  return { store, values, setCalls, getCalls }
}

describe("claimTelegramUpdateId", () => {
  it("claims a new update with default keyPrefix and 24-hour ttlSec", async () => {
    const { store, setCalls, getCalls } = updateMemoryStore()
    const id = "0195f1a2-3b4c-7d8e-9f0a-1b2c3d4e5f60"
    const claim = await claimTelegramUpdateId(store, 987654321, id)
    expect(claim).toEqual({ id, claimed: true })
    expect(setCalls).toEqual([{ key: "telegram:update:987654321", value: id, ttlSec: 86_400 }])
    expect(getCalls).toEqual([])
  })

  it("returns the original id and claimed false on repeat delivery", async () => {
    const { store, setCalls, getCalls } = updateMemoryStore()
    const originalId = "0195f1a2-3b4c-7d8e-9f0a-1b2c3d4e5f60"
    const duplicateId = "0195f1a2-3b4c-7d8e-9f0a-1b2c3d4e5f61"
    const first = await claimTelegramUpdateId(store, 123, originalId)
    const second = await claimTelegramUpdateId(store, 123, duplicateId)
    expect(first).toEqual({ id: originalId, claimed: true })
    expect(second).toEqual({ id: originalId, claimed: false })
    expect(setCalls).toHaveLength(2)
    expect(getCalls).toEqual(["telegram:update:123"])
  })

  it("resolves concurrent claims to one winner with the same id", async () => {
    const { store } = updateMemoryStore()
    const idA = "0195f1a2-3b4c-7d8e-9f0a-1b2c3d4e5f60"
    const idB = "0195f1a2-3b4c-7d8e-9f0a-1b2c3d4e5f61"
    const [a, b] = await Promise.all([
      claimTelegramUpdateId(store, 555, idA),
      claimTelegramUpdateId(store, 555, idB),
    ])
    const claimedCount = Number(a.claimed) + Number(b.claimed)
    expect(claimedCount).toBe(1)
    expect(a.id).toBe(b.id)
    expect([idA, idB]).toContain(a.id)
  })

  it("retries setIfAbsent once when the key expires before get and wins", async () => {
    const setResults = [false, true]
    const getResults: Array<string | null> = [null]
    const store: TelegramUpdateStore = {
      setIfAbsent: () => Promise.resolve(setResults.shift() ?? false),
      get: () => Promise.resolve(getResults.shift() ?? null),
    }
    const id = "0195f1a2-3b4c-7d8e-9f0a-1b2c3d4e5f60"
    const claim = await claimTelegramUpdateId(store, 42, id)
    expect(claim).toEqual({ id, claimed: true })
    expect(setResults).toEqual([])
    expect(getResults).toEqual([])
  })

  it("returns the new winner when retry loses to another writer", async () => {
    const winnerId = "0195f1a2-3b4c-7d8e-9f0a-1b2c3d4e5f99"
    const setResults = [false, false]
    const getResults: Array<string | null> = [null, winnerId]
    const store: TelegramUpdateStore = {
      setIfAbsent: () => Promise.resolve(setResults.shift() ?? false),
      get: () => Promise.resolve(getResults.shift() ?? null),
    }
    const claim = await claimTelegramUpdateId(store, 42, "0195f1a2-3b4c-7d8e-9f0a-1b2c3d4e5f60")
    expect(claim).toEqual({ id: winnerId, claimed: false })
    expect(setResults).toEqual([])
    expect(getResults).toEqual([])
  })

  it("throws after two attempts when the key disappears twice", async () => {
    let setCalls = 0
    let getCalls = 0
    const store: TelegramUpdateStore = {
      setIfAbsent: () => {
        setCalls++
        return Promise.resolve(false)
      },
      get: () => {
        getCalls++
        return Promise.resolve(null)
      },
    }
    await expect(
      claimTelegramUpdateId(store, 42, "0195f1a2-3b4c-7d8e-9f0a-1b2c3d4e5f60"),
    ).rejects.toThrow(Error)
    expect(setCalls).toBe(2)
    expect(getCalls).toBe(2)
  })

  it("propagates errors from setIfAbsent and get", async () => {
    const setError = new Error("redis write failed")
    const getError = new Error("redis read failed")
    const failingSetStore: TelegramUpdateStore = {
      setIfAbsent: () => Promise.reject(setError),
      get: () => Promise.resolve(null),
    }
    const failingGetStore: TelegramUpdateStore = {
      setIfAbsent: () => Promise.resolve(false),
      get: () => Promise.reject(getError),
    }
    await expect(claimTelegramUpdateId(failingSetStore, 1, "id-1")).rejects.toBe(setError)
    await expect(claimTelegramUpdateId(failingGetStore, 1, "id-1")).rejects.toBe(getError)
  })

  it("passes custom keyPrefix and ttlSec verbatim to setIfAbsent and get", async () => {
    const { store, setCalls, getCalls } = updateMemoryStore()
    const id = "0195f1a2-3b4c-7d8e-9f0a-1b2c3d4e5f60"
    await claimTelegramUpdateId(store, 7, id, { keyPrefix: "", ttlSec: 120 })
    await claimTelegramUpdateId(store, 7, "other", { keyPrefix: "", ttlSec: 120 })
    await claimTelegramUpdateId(store, 8, id, {
      keyPrefix: "pursekin:telegram:update:",
      ttlSec: 3600,
    })
    await claimTelegramUpdateId(store, 8, "other", {
      keyPrefix: "pursekin:telegram:update:",
      ttlSec: 3600,
    })
    expect(setCalls).toEqual([
      { key: "7", value: id, ttlSec: 120 },
      { key: "7", value: "other", ttlSec: 120 },
      { key: "pursekin:telegram:update:8", value: id, ttlSec: 3600 },
      { key: "pursekin:telegram:update:8", value: "other", ttlSec: 3600 },
    ])
    expect(getCalls).toEqual(["7", "pursekin:telegram:update:8"])
  })

  it("accepts boundary valid updateId and ttlSec values", async () => {
    const { store, setCalls } = updateMemoryStore()
    const id = "0195f1a2-3b4c-7d8e-9f0a-1b2c3d4e5f60"
    const zero = await claimTelegramUpdateId(store, 0, id, { ttlSec: 1 })
    const max = await claimTelegramUpdateId(store, Number.MAX_SAFE_INTEGER, id, { ttlSec: 1 })
    expect(zero).toEqual({ id, claimed: true })
    expect(max).toEqual({ id, claimed: true })
    expect(setCalls).toEqual([
      { key: "telegram:update:0", value: id, ttlSec: 1 },
      { key: `telegram:update:${Number.MAX_SAFE_INTEGER}`, value: id, ttlSec: 1 },
    ])
  })

  it("rejects invalid updateId without calling the store", async () => {
    const { store, setCalls, getCalls } = updateMemoryStore()
    for (const bad of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(claimTelegramUpdateId(store, bad, "id-1")).rejects.toThrow(RangeError)
    }
    expect(setCalls).toEqual([])
    expect(getCalls).toEqual([])
  })

  it("rejects empty id without calling the store", async () => {
    const { store, setCalls, getCalls } = updateMemoryStore()
    await expect(claimTelegramUpdateId(store, 1, "")).rejects.toThrow(RangeError)
    expect(setCalls).toEqual([])
    expect(getCalls).toEqual([])
  })

  it("rejects invalid ttlSec without calling the store", async () => {
    const { store, setCalls, getCalls } = updateMemoryStore()
    for (const bad of [0, -10, 1.5, NaN, Infinity]) {
      await expect(claimTelegramUpdateId(store, 1, "id-1", { ttlSec: bad })).rejects.toThrow(
        RangeError,
      )
    }
    expect(setCalls).toEqual([])
    expect(getCalls).toEqual([])
  })
})
