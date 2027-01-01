import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"
import {
  createTelegramWebhookHandler,
  pollTelegramUpdates,
  TelegramBot,
  TelegramClient,
  type TelegramClientConfig,
  type TelegramClientOptions,
  type TelegramContext,
  type TelegramMessage,
  type TelegramPhotoSize,
  type TelegramUpdate,
  type TelegramVoice,
} from "./telegram.ts"

const TOKEN = "123456:TEST-token_not-real"
const SECRET = "webhook-secret_1"
const PATH = "voice/file_12.oga"
const FILE_URL = `https://api.telegram.org/file/bot${TOKEN}/${PATH}`

const voice: TelegramVoice = {
  file_id: "voice-1",
  file_unique_id: "v1",
  duration: 3,
  mime_type: "audio/ogg",
  file_size: 9,
}
const photo: TelegramPhotoSize[] = [
  { file_id: "photo-s", file_unique_id: "s", width: 90, height: 60, file_size: 1_000 },
  { file_id: "photo-m", file_unique_id: "m", width: 320, height: 213 },
  { file_id: "photo-l", file_unique_id: "l", width: 1280, height: 853, file_size: 90_000 },
]

const person = { id: 7, is_bot: false, first_name: "Ann" }
const chat = { id: 42, type: "private" }
let nextId = 1

const message = (fields: Partial<TelegramMessage>): TelegramMessage => ({
  message_id: nextId++,
  date: 1,
  chat,
  from: person,
  ...fields,
})
const update = (fields: Partial<TelegramMessage>): TelegramUpdate => ({
  update_id: nextId++,
  message: message(fields),
})

/** A bot with a two-step conversation, and every Bot API method it called. */
function setup() {
  const sent: string[] = []
  const client = new TelegramClient({ token: TOKEN }, {
    fetcher: (input) => {
      sent.push(String(input).split("/").at(-1)!)
      return Promise.resolve(Response.json({ ok: true, result: true }))
    },
  })
  const values = new Map<string, string>()
  const answers: unknown[] = []
  const bot = new TelegramBot({
    client,
    conversations: {
      store: {
        get: (key) => Promise.resolve(values.get(key) ?? null),
        set: (key, value) => Promise.resolve(void values.set(key, value)),
        del: (key) => Promise.resolve(void values.delete(key)),
      },
    },
  })
    .command("rename", (ctx) => ctx.conversation.start("rename"))
    .conversation("rename", {
      name: (ctx) => {
        answers.push(ctx.text)
        return { step: "confirm", data: { name: ctx.text } }
      },
      confirm: () => ({ done: true }),
    })
  const webhook = createTelegramWebhookHandler({
    secretToken: SECRET,
    onUpdate: (next) => bot.handleUpdate(next),
    onError: (error) => {
      throw error
    },
  })
  const post = (body: unknown) =>
    webhook(
      new Request("https://bot.example.com/telegram", {
        method: "POST",
        headers: { "x-telegram-bot-api-secret-token": SECRET },
        body: JSON.stringify(body),
      }),
    )
  return { bot, sent, values, answers, post }
}

/** Hands `updates` to `bot` through the polling loop, and returns what the loop reported. */
async function poll(bot: TelegramBot, updates: unknown[]): Promise<string[]> {
  const controller = new AbortController()
  const batches = [updates]
  const client = new TelegramClient({ token: TOKEN }, {
    fetcher: () => {
      const batch = batches.shift()
      if (!batch) controller.abort()
      return Promise.resolve(Response.json({ ok: true, result: batch ?? [] }))
    },
  })
  const errors: string[] = []
  await pollTelegramUpdates({
    client,
    signal: controller.signal,
    onUpdate: (next) => bot.handleUpdate(next),
    onError: (error) => errors.push(String(error)),
  })
  return errors
}

describe("TelegramBot voice notes and photos", () => {
  it("hands a voice note sent to the webhook to the voice handler, with typed fields", async () => {
    const { bot, post } = setup()
    const seen: (TelegramVoice | undefined)[] = []
    bot.voice((ctx) => {
      expect(ctx.text).toBeUndefined()
      seen.push(ctx.update.message?.voice)
    })
    expect((await post(update({ voice }))).status).toBe(200)
    expect(seen).toEqual([voice])
  })

  it("hands a captioned album photo sent to the webhook to the photo handler", async () => {
    const { bot, post } = setup()
    const seen: unknown[] = []
    bot.photo((ctx) => {
      expect(ctx.text).toBeUndefined()
      const { photo, caption, media_group_id } = ctx.update.message!
      seen.push({ photo, caption, media_group_id })
    })
    await post(update({ photo, caption: "Lunch", media_group_id: "album-1" }))
    expect(seen).toEqual([{ photo, caption: "Lunch", media_group_id: "album-1" }])
  })

  it("hands a voice note and a captioned photo from polling to their handlers", async () => {
    const { bot } = setup()
    const seen: unknown[] = []
    bot
      .voice((ctx) => seen.push(ctx.update.message?.voice?.file_id))
      .photo((ctx) => seen.push(ctx.update.message?.caption))
    expect(await poll(bot, [update({ voice }), update({ photo, caption: "Lunch" })])).toEqual([])
    expect(seen).toEqual(["voice-1", "Lunch"])
  })

  for (const [kind, fields] of [["voice", { voice }], ["photo", { photo }]] as const) {
    it(`runs the ${kind} handler in a conversation and keeps its step for the text`, async () => {
      const { bot, values, answers } = setup()
      const names: unknown[] = []
      bot[kind]((ctx) => names.push(ctx.conversation.name))
      await bot.handleUpdate(update({ text: "/rename" }))
      const saved = [...values]
      expect(await bot.handleUpdate(update(fields))).toBe(true)
      expect(names).toEqual(["rename"])
      expect([...values]).toEqual(saved)
      expect(answers).toEqual([])
      await bot.handleUpdate(update({ text: "Budget" }))
      expect(answers).toEqual(["Budget"])
    })

    it(`lets the ${kind} handler end the running conversation`, async () => {
      const { bot, values } = setup()
      bot[kind]((ctx) => ctx.conversation.end())
      await bot.handleUpdate(update({ text: "/rename" }))
      expect(values.size).toBe(1)
      await bot.handleUpdate(update(fields))
      expect(values.size).toBe(0)
    })

    it(`ignores a ${kind} without a handler, in or out of a conversation`, async () => {
      const { bot, sent, values, answers } = setup()
      bot.text((ctx) => ctx.reply("text"))
      expect(await bot.handleUpdate(update(fields))).toBe(false)
      await bot.handleUpdate(update({ text: "/rename" }))
      const saved = [...values]
      expect(await bot.handleUpdate(update(fields))).toBe(false)
      expect([...values]).toEqual(saved)
      expect(answers).toEqual([])
      expect(sent).toEqual([])
    })
  }

  it("does not read a caption as a command", async () => {
    const { bot } = setup()
    const seen: string[] = []
    bot.command("start", () => seen.push("command")).photo(() => seen.push("photo"))
    await bot.handleUpdate(update({ photo, caption: "/start" }))
    expect(seen).toEqual(["photo"])
  })

  it("does not run the photo or voice handler for an edited message", async () => {
    const { bot } = setup()
    const seen: string[] = []
    bot.photo(() => seen.push("photo")).voice(() => seen.push("voice"))
    for (const fields of [{ photo }, { voice }]) {
      const edited = { update_id: nextId++, edited_message: message(fields) }
      expect(await bot.handleUpdate(edited)).toBe(false)
    }
    expect(seen).toEqual([])
  })

  it("never runs a media handler for a button under a photo or voice note", async () => {
    const { bot, sent } = setup()
    const seen: string[] = []
    const note = (name: string) => (ctx: TelegramContext) => seen.push(`${name} ${ctx.args}`)
    bot.callback("menu", note("callback")).photo(note("photo")).voice(note("voice"))
    const press = (data: string, fields: Partial<TelegramMessage>) => ({
      update_id: nextId++,
      callback_query: { id: "q1", from: person, data, message: message(fields) },
    })
    expect(await bot.handleUpdate(press("menu:open", { photo }))).toBe(true)
    expect(await bot.handleUpdate(press("other", { photo }))).toBe(false)
    expect(await bot.handleUpdate(press("other", { voice }))).toBe(false)
    expect(seen).toEqual(["callback open"])
    expect(sent).toEqual(["answerCallbackQuery", "answerCallbackQuery", "answerCallbackQuery"])
  })

  it("answers 400 to a malformed voice, photo, caption or album id; polling skips it", async () => {
    const { bot, post } = setup()
    const seen: string[] = []
    bot.voice(() => seen.push("voice")).photo(() => seen.push("photo"))
    for (
      const fields of [
        { voice: { ...voice, file_id: 1 } },
        { voice: { ...voice, duration: "3" } },
        { voice: { file_id: "a", duration: 3 } },
        { photo: photo[0] },
        { photo: [{ ...photo[0], width: null }] },
        { photo, caption: 5 },
        { photo, media_group_id: 5 },
      ]
    ) {
      const bad = { update_id: nextId++, message: { ...message({}), ...fields } }
      expect((await post(bad)).status).toBe(400)
      expect(await poll(bot, [bad])).toEqual(["Error: Telegram sent an update that is not valid"])
    }
    expect(seen).toEqual([])
  })

  it("gives a message with an empty photo list to no handler", async () => {
    const { bot, post } = setup()
    const seen: string[] = []
    bot.photo(() => seen.push("photo"))
    expect((await post(update({ photo: [] }))).status).toBe(200)
    expect(await bot.handleUpdate(update({ photo: [] }))).toBe(false)
    expect(seen).toEqual([])
  })
})

type Answer = (init: RequestInit) => Response | Promise<Response>

/** A Bot API with one file: `getFile` and the file address each answer from their own queue. */
function fakeFiles(
  answers: { getFile?: Answer[]; file?: Answer[] } = {},
  options: TelegramClientOptions = {},
  config: Partial<TelegramClientConfig> = {},
) {
  const getFile = answers.getFile ?? [described({ file_path: PATH })]
  const file = answers.file ?? [() => new Response(BYTES)]
  const requests: string[] = []
  const inits: RequestInit[] = []
  const delays: number[] = []
  const client = new TelegramClient({ token: TOKEN, ...config }, {
    fetcher: async (input, init = {}) => {
      requests.push(String(input))
      inits.push(init)
      const queue = String(input).endsWith("/getFile") ? getFile : file
      return await queue.shift()!(init)
    },
    sleep: () => Promise.resolve(),
    onDelay: (ms) => delays.push(ms),
    random: () => 0.5,
    ...options,
  })
  return { client, requests, inits, delays }
}

const BYTES = new Uint8Array([0, 255, 10, 13, 128, 0, 195, 40, 7])
const described = (file: unknown): Answer => () => Response.json({ ok: true, result: file })
const status = (code: number, headers?: HeadersInit): Answer => () =>
  new Response("busy", { status: code, headers })
const redirect: Answer = () =>
  new Response(null, { status: 302, headers: { location: `https://elsewhere.example/${TOKEN}` } })

/** Rejects with the request's abort reason, as `fetch` does, and keeps the test alive till then. */
const untilAborted = (init: RequestInit): Promise<never> =>
  new Promise((_resolve, reject) => {
    // `AbortSignal.timeout` alone does not keep the event loop running.
    const alive = setTimeout(() => reject(new Error("never aborted")), 10_000)
    init.signal!.addEventListener("abort", () => {
      clearTimeout(alive)
      reject(init.signal!.reason)
    }, { once: true })
  })
/** Sends its first byte, then nothing until the request is aborted. */
const stalledBody: Answer = (init) => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(BYTES.slice(0, 1))
      untilAborted(init).catch((reason) => controller.error(reason))
    },
  })
  return new Response(body)
}

/** No result may hold the token, any part of the address, or the path. */
function expectNoLeak(result: unknown) {
  const text = JSON.stringify(result)
  for (const secret of [TOKEN, "api.telegram.org", "/file/", "file_12", "elsewhere"]) {
    expect(text).not.toContain(secret)
  }
}

describe("TelegramClient.downloadFile", () => {
  it("returns the exact bytes at getFile's path, with the requested type", async () => {
    const { client, requests, inits } = fakeFiles()
    const result = await client.downloadFile("voice-1", { maxBytes: 100, type: "audio/ogg" })
    expect(result).toMatchObject({ ok: true, attempts: 1 })
    if (!result.ok) return
    expect(result.result.type).toBe("audio/ogg")
    expect(new Uint8Array(await result.result.arrayBuffer())).toEqual(BYTES)
    expect(requests).toEqual([`https://api.telegram.org/bot${TOKEN}/getFile`, FILE_URL])
    expect(inits[0].body).toBe(JSON.stringify({ file_id: "voice-1" }))
    expect(inits[1].redirect).toBe("manual")
  })

  it("leaves the Blob's type empty when none is asked for, whatever the server says", async () => {
    const { client } = fakeFiles({
      file: [() => new Response(BYTES, { headers: { "content-type": "text/html" } })],
    })
    const result = await client.downloadFile("voice-1", { maxBytes: 100 })
    expect(result.ok && result.result.type).toBe("")
  })

  it("uses a local server's address, with a path and a trailing slash", async () => {
    const { client, requests } = fakeFiles({}, {}, { apiBaseUrl: "http://127.0.0.1:8081/tg/" })
    expect((await client.downloadFile("voice-1", { maxBytes: 100 })).ok).toBe(true)
    expect(requests).toEqual([
      `http://127.0.0.1:8081/tg/bot${TOKEN}/getFile`,
      `http://127.0.0.1:8081/tg/file/bot${TOKEN}/${PATH}`,
    ])
  })

  it("refuses a file whose declared size is over maxBytes without downloading it", async () => {
    const { client, requests } = fakeFiles({
      getFile: [described({ file_path: PATH, file_size: 101 })],
    })
    const result = await client.downloadFile("voice-1", { maxBytes: 100 })
    expect(result).toEqual({
      ok: false,
      code: "too_large",
      message: "the file is over 100 bytes",
      status: undefined,
      attempts: 1,
    })
    expect(requests.length).toBe(1)
  })

  for (const [name, file_size] of [["no", undefined], ["a lying", 1]] as const) {
    it(`stops a download over maxBytes when getFile gave ${name} size`, async () => {
      // A stream has no `Content-Length`, so only the count of bytes received can refuse it.
      const body = new Response(BYTES).body!.pipeThrough(new TransformStream())
      const { client, requests } = fakeFiles({
        getFile: [described({ file_path: PATH, file_size })],
        file: [() => new Response(body)],
      })
      const result = await client.downloadFile("voice-1", { maxBytes: BYTES.length - 1 })
      expect(result).toMatchObject({ ok: false, code: "too_large", attempts: 1 })
      expect(requests.length).toBe(2)
      expectNoLeak(result)
    })
  }

  it("accepts a file of exactly maxBytes", async () => {
    const { client } = fakeFiles({
      getFile: [described({ file_path: PATH, file_size: BYTES.length })],
    })
    const result = await client.downloadFile("voice-1", { maxBytes: BYTES.length })
    expect(result.ok && result.result.size).toBe(BYTES.length)
  })

  it("answers a bad maxBytes or timeoutMs with a failure and sends nothing", async () => {
    const { client, requests } = fakeFiles()
    for (
      const options of [
        ...[0, -1, NaN, Infinity].map((maxBytes) => ({ maxBytes })),
        ...[-1, NaN, Infinity, 2 ** 53].map((timeoutMs) => ({ maxBytes: 1, timeoutMs })),
      ]
    ) {
      const result = await client.downloadFile("voice-1", options)
      expect(result).toMatchObject({ ok: false, code: "invalid_response", attempts: 0 })
    }
    expect(requests).toEqual([])
  })

  it("reports requestTimeoutMs when the client's requestTimeoutMs is invalid", async () => {
    const { client, requests } = fakeFiles({}, { requestTimeoutMs: NaN })
    const result = await client.downloadFile("voice-1", { maxBytes: 100 })
    expect(result).toEqual({
      ok: false,
      code: "invalid_response",
      message: `requestTimeoutMs must be between 0 and ${2 ** 53 - 1}`,
      attempts: 0,
    })
    expect(requests).toEqual([])
  })

  for (const [index, step] of (["getFile", "file"] as const).entries()) {
    it(`refuses a redirect on the ${step} request instead of following it`, async () => {
      const { client, requests, inits } = fakeFiles({ [step]: [redirect] })
      const result = await client.downloadFile("voice-1", { maxBytes: 100 })
      expect(result).toMatchObject({ ok: false, code: "redirected", status: 302, attempts: 1 })
      expect(requests.length).toBe(index + 1)
      expect(inits.every((init) => init.redirect === "manual")).toBe(true)
      expectNoLeak(result)
    })
  }

  it("returns Telegram's description when getFile fails, and downloads nothing", async () => {
    const description = "Bad Request: file is too big"
    const { client, requests } = fakeFiles({
      getFile: [() => Response.json({ ok: false, description }, { status: 400 })],
    })
    expect(await client.downloadFile("voice-1", { maxBytes: 100 })).toEqual({
      ok: false,
      code: "http_error",
      message: description,
      status: 400,
      attempts: 1,
    })
    expect(requests.length).toBe(1)
  })

  it("redacts the token from a getFile error description", async () => {
    const { client, requests } = fakeFiles({
      getFile: [() =>
        Response.json(
          { ok: false, description: `bad url bot${TOKEN}/getFile` },
          { status: 400 },
        )],
    })
    const result = await client.downloadFile("voice-1", { maxBytes: 100 })
    expect(result).toEqual({
      ok: false,
      code: "http_error",
      message: "bad url bot[redacted]/getFile",
      status: 400,
      attempts: 1,
    })
    expect(requests.length).toBe(1)
    expectNoLeak(result)
  })

  const answers: [string, unknown][] = [
    ["that is not an object", "voice"],
    ["with a text size", { file_path: PATH, file_size: "9" }],
    ["with a negative size", { file_path: PATH, file_size: -1 }],
    ["with no path", {}],
    ["with a path that is not text", { file_path: 5 }],
    ["with an empty path", { file_path: "" }],
    ["with an absolute path", { file_path: `/var/lib/${PATH}` }],
    ["with a .. segment", { file_path: `../${PATH}` }],
    ["with a .. segment at the end", { file_path: "voice/.." }],
    ["with a .. segment before a space the URL parser drops", { file_path: "voice/.. " }],
    ["with a . segment", { file_path: `./${PATH}` }],
    ["with an empty segment", { file_path: "voice//file_12.oga" }],
    ["with a backslash", { file_path: "voice\\file_12.oga" }],
    ["with a scheme", { file_path: `https://elsewhere.example/${PATH}` }],
    ["with a scheme and no slashes", { file_path: "data:file_12" }],
    ["with a query", { file_path: `${PATH}?a=1` }],
    ["with a fragment", { file_path: `${PATH}#a` }],
    ["with an escape", { file_path: "voice/%2e%2e/file_12.oga" }],
    ["with a control character", { file_path: "voice/.\t./file_12.oga" }],
  ]
  for (const [name, file] of answers) {
    it(`refuses a getFile answer ${name}, without a second request`, async () => {
      const { client, requests } = fakeFiles({ getFile: [described(file)] })
      const result = await client.downloadFile("voice-1", { maxBytes: 100 })
      expect(result).toMatchObject({ ok: false, code: "invalid_response", attempts: 1 })
      expect(requests.length).toBe(1)
      expectNoLeak(result)
    })
  }

  it("returns a 404 on the file at once, without the server's own words", async () => {
    const { client, requests } = fakeFiles({
      file: [() =>
        Response.json({ ok: false, description: `no ${FILE_URL}` }, {
          status: 404,
          statusText: `no ${PATH}`,
        })],
    })
    const result = await client.downloadFile("voice-1", { maxBytes: 100 })
    expect(result).toEqual({
      ok: false,
      code: "http_error",
      message: "Telegram answered 404 to the file download",
      status: 404,
      attempts: 1,
    })
    expect(requests.length).toBe(2)
  })

  it("retries a 500 on the file without asking getFile again", async () => {
    const { client, requests, delays } = fakeFiles({
      file: [status(500), () => new Response(BYTES)],
    })
    const result = await client.downloadFile("voice-1", { maxBytes: 100 })
    expect(result).toMatchObject({ ok: true, attempts: 2 })
    expect(requests.slice(1)).toEqual([FILE_URL, FILE_URL])
    expect(delays).toEqual([1_000])
  })

  it("counts getFile's retries and the file's against one limit", async () => {
    const { client, requests } = fakeFiles({
      getFile: [status(500), described({ file_path: PATH })],
      file: [
        () => new Response("busy", { status: 500, statusText: `err ${FILE_URL}` }),
        () => new Response("busy", { status: 500, statusText: `err ${FILE_URL}` }),
      ],
    })
    const result = await client.downloadFile("voice-1", { maxBytes: 100 })
    expect(result).toMatchObject({ ok: false, code: "http_error", status: 500, attempts: 3 })
    expect(requests.length).toBe(4)
    expectNoLeak(result)
  })

  it("waits what a 429 on the file asks for, in its Retry-After header or its JSON", async () => {
    const json = () => Response.json({ parameters: { retry_after: 3 } }, { status: 429 })
    for (const busy of [status(429, { "retry-after": "3" }), json]) {
      const { client, delays } = fakeFiles({ file: [busy, () => new Response(BYTES)] })
      expect((await client.downloadFile("voice-1", { maxBytes: 100 })).ok).toBe(true)
      expect(delays).toEqual([3_000])
    }
  })

  it("waits Retry-After on a plain-text 503 on the file, then succeeds", async () => {
    const { client, delays, requests } = fakeFiles({
      file: [status(503, { "Retry-After": "3" }), () => new Response(BYTES)],
    })
    const result = await client.downloadFile("voice-1", { maxBytes: 100 })
    expect(result).toMatchObject({ ok: true, attempts: 2 })
    expect(requests.slice(1)).toEqual([FILE_URL, FILE_URL])
    expect(delays).toEqual([3_000])
  })

  it("makes one attempt with retry: false", async () => {
    const { client, requests } = fakeFiles({
      file: [() => new Response("busy", { status: 500, statusText: `err ${FILE_URL}` })],
    })
    const result = await client.downloadFile("voice-1", { maxBytes: 100, retry: false })
    expect(result).toMatchObject({ ok: false, code: "http_error", status: 500, attempts: 1 })
    expect(requests.length).toBe(2)
    expectNoLeak(result)
  })

  for (
    const [name, file] of [["before the file answers", untilAborted], [
      "while the file streams in",
      stalledBody,
    ]] as const
  ) {
    it(`times out ${name}`, async () => {
      const { client } = fakeFiles({ file: [file] })
      const options = { maxBytes: 100, timeoutMs: 30, retry: false }
      const result = await client.downloadFile("voice-1", options)
      expect(result).toMatchObject({ ok: false, code: "timeout", attempts: 1 })
      expectNoLeak(result)
    })

    it(`ends as aborted when the caller aborts ${name}`, async () => {
      const controller = new AbortController()
      const { client, requests } = fakeFiles({
        file: [(init) => {
          setTimeout(() => controller.abort(new Error(FILE_URL)), 0)
          return file(init)
        }],
      })
      const result = await client.downloadFile("voice-1", {
        maxBytes: 100,
        signal: controller.signal,
      })
      expect(result).toMatchObject({ ok: false, code: "aborted", attempts: 1 })
      expect(requests.length).toBe(2)
      expectNoLeak(result)
    })
  }

  it("gives the file only the time getFile left of the attempt", async () => {
    let now = 0
    const { client } = fakeFiles({
      getFile: [() => {
        now += 9_990
        return Response.json({ ok: true, result: { file_path: PATH } })
      }],
      file: [untilAborted],
    }, { clock: () => now, requestTimeoutMs: 10_000 })
    const result = await client.downloadFile("voice-1", { maxBytes: 100, retry: false })
    expect(result).toMatchObject({
      code: "timeout",
      message: "Telegram request timed out after 10ms",
    })
  })

  it("sends nothing when already aborted", async () => {
    const { client, requests } = fakeFiles()
    const options = { maxBytes: 100, signal: AbortSignal.abort() }
    const result = await client.downloadFile("voice-1", options)
    expect(result).toMatchObject({ ok: false, code: "aborted", attempts: 0 })
    expect(requests).toEqual([])
  })

  it("downloads nothing when aborted between getFile and the file", async () => {
    const controller = new AbortController()
    const { client, requests } = fakeFiles({
      // Aborts once the whole answer is read, so `getFile` itself succeeds.
      getFile: [() => {
        const body = new TextEncoder().encode(
          JSON.stringify({ ok: true, result: { file_path: PATH } }),
        )
        let sent = false
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(stream) {
              if (!sent) stream.enqueue(body)
              else {
                stream.close()
                controller.abort()
              }
              sent = true
            },
          }, { highWaterMark: 0 }),
        )
      }],
    })
    const options = { maxBytes: 100, signal: controller.signal }
    const result = await client.downloadFile("voice-1", options)
    expect(result).toMatchObject({ ok: false, code: "aborted", attempts: 1 })
    expect(requests.length).toBe(1)
  })

  it("keeps the address out of a network error, on getFile and on the file", async () => {
    const fail: Answer = () => {
      throw new TypeError(`error sending request for url (${FILE_URL})`)
    }
    for (const answers of [{ getFile: [fail] }, { file: [fail] }]) {
      const { client } = fakeFiles(answers)
      const result = await client.downloadFile("voice-1", { maxBytes: 100, retry: false })
      expect(result).toMatchObject({ ok: false, code: "network_error", attempts: 1 })
      expectNoLeak(result)
    }
  })

  it("resolves with timeout when getFile exceeds the whole attempt timeout", async () => {
    let now = 0
    const { client } = fakeFiles({
      getFile: [() => {
        now += 15_000
        return Response.json({ ok: true, result: { file_path: PATH } })
      }],
      file: [untilAborted],
    }, { clock: () => now, requestTimeoutMs: 10_000 })
    const result = await client.downloadFile("voice-1", { maxBytes: 100, retry: false })
    expect(result).toMatchObject({ ok: false, code: "timeout", attempts: 1 })
    expectNoLeak(result)
  })

  it("counts the first attempt when aborted during retry wait before a second fetch", async () => {
    const controller = new AbortController()
    const { client, requests } = fakeFiles({
      file: [status(500), () => new Response(BYTES)],
    }, {
      onDelay: () => controller.abort(),
    })
    const result = await client.downloadFile("voice-1", {
      maxBytes: 100,
      signal: controller.signal,
    })
    expect(result).toMatchObject({ ok: false, code: "aborted", attempts: 1 })
    expect(requests.length).toBe(2)
    expectNoLeak(result)
  })

  it("returns a 404 whose body stalls without reading it or retrying", async () => {
    let cancelled = false
    const { client, requests } = fakeFiles({
      file: [(init) => {
        const body = new ReadableStream<Uint8Array>({
          start(stream) {
            untilAborted(init).catch((reason) => stream.error(reason))
          },
          cancel() {
            cancelled = true
          },
        })
        return new Response(body, { status: 404 })
      }],
    })
    const result = await client.downloadFile("voice-1", { maxBytes: 100, timeoutMs: 30 })
    expect(result).toEqual({
      ok: false,
      code: "http_error",
      message: "Telegram answered 404 to the file download",
      status: 404,
      attempts: 1,
    })
    expect(requests.length).toBe(2)
    expect(cancelled).toBe(true)
    expectNoLeak(result)
  })
})
