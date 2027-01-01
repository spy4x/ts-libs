import { assert, assertEquals, assertThrows } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import { type } from "arktype"
import {
  chatJson,
  type ChatJsonRequest,
  createChatClient,
  LLM_PRESETS,
  type LlmUsage,
  type SpendGuard,
  type SpendRequest,
} from "./llm.ts"

const KEY = "sk-REALKEYISH-0123456789"
const PROMPT = "Turn this statement row into json: 2026-11-01 COFFEE HOUSE PERSONALNAME 4.50"

interface Call {
  url: string
  init: RequestInit
  body: Record<string, unknown>
}

/** A fetch stub that records every call and answers each with `respond()`. */
const stub = (respond: () => Response | Promise<Response>) => {
  const calls: Call[] = []
  const fetcher = ((input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init, body: JSON.parse(String(init.body)) })
    return Promise.resolve().then(respond)
  }) as typeof fetch
  return { calls, fetcher }
}

/** A chat completion as DeepSeek answers it, with `content` as the model's text. */
const completion = (content: string | null, finishReason = "stop") =>
  Response.json({
    id: "0195f1e2-7c3a-7000-8000-000000000001",
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finishReason }],
    usage: {
      prompt_tokens: 120,
      completion_tokens: 30,
      total_tokens: 150,
      prompt_cache_hit_tokens: 100,
      prompt_cache_miss_tokens: 20,
    },
  })

const Row = type({ date: "string", amount: "number.integer" })

const request = (overrides: Partial<ChatJsonRequest<typeof Row>> = {}) => ({
  messages: [{ role: "user" as const, content: PROMPT }],
  schema: Row,
  maxTokens: 200,
  ...overrides,
})

const deepseek = (fetcher: typeof fetch) =>
  createChatClient({
    baseUrl: LLM_PRESETS.deepseek,
    apiKey: KEY,
    model: "deepseek-flash",
    fetch: fetcher,
  })

/** A guard that records what it was asked and told, answering `allow`. */
const recordingGuard = (allow: boolean) => {
  const reserved: SpendRequest[] = []
  const recorded: LlmUsage[] = []
  let releases = 0
  const guard: SpendGuard = {
    reserve: (spend) => {
      reserved.push(spend)
      return Promise.resolve(allow)
    },
    record: (usage) => {
      recorded.push(usage)
      return Promise.resolve()
    },
    release: () => {
      releases++
      return Promise.resolve()
    },
  }
  return { guard, reserved, recorded, releases: () => releases }
}

const USAGE = { promptTokens: 120, completionTokens: 30, cacheHitTokens: 100, cacheMissTokens: 20 }

/** A port method that fails each way a guard can: a sync throw and a rejected promise. */
const brokenMethods: Record<string, () => Promise<never>> = {
  "throws synchronously": () => {
    throw new Error("store down at https://api.deepseek.com")
  },
  "rejects": () => Promise.reject(new Error("store down at https://api.deepseek.com")),
}

describe("chatJson", () => {
  it("returns the reply's JSON when it matches the schema", async () => {
    const { calls, fetcher } = stub(() => completion(`{"date":"2026-11-01","amount":450}`))
    const result = await chatJson(deepseek(fetcher), request())
    assertEquals(result, {
      success: true,
      output: {
        value: { date: "2026-11-01", amount: 450 },
        usage: {
          promptTokens: 120,
          completionTokens: 30,
          cacheHitTokens: 100,
          cacheMissTokens: 20,
        },
      },
      error: null,
    })
    assertEquals(calls[0].url, "https://api.deepseek.com/chat/completions")
    assertEquals(new Headers(calls[0].init.headers).get("authorization"), `Bearer ${KEY}`)
    assertEquals(calls[0].init.redirect, "manual")
    assertEquals(calls[0].body, {
      model: "deepseek-flash",
      messages: [{ role: "user", content: PROMPT }],
      max_tokens: 200,
      response_format: { type: "json_object" },
    })
  })

  it("returns an error, never data, for a reply that fails the schema", async () => {
    const { fetcher } = stub(() => completion(`{"date":"2026-11-01","amount":"4.50"}`))
    const result = await chatJson(deepseek(fetcher), request())
    assertEquals(result.success, false)
    assertEquals(result.output, null)
    assertEquals(result.error?.code, "invalid-reply")
  })

  it("returns invalid-reply for content that is not JSON", async () => {
    const { fetcher } = stub(() => completion("Sure! Here is the row."))
    const result = await chatJson(deepseek(fetcher), request())
    assertEquals(result.error?.code, "invalid-reply")
  })

  it("returns empty-reply for a blank reply that DeepSeek marks as stopped", async () => {
    const { fetcher } = stub(() => completion("   \n  ", "stop"))
    const result = await chatJson(deepseek(fetcher), request())
    assertEquals(result.error?.code, "empty-reply")
  })

  it("returns truncated when the reply stopped at the token cap", async () => {
    const { fetcher } = stub(() => completion(`{"date":"2026-`, "length"))
    const result = await chatJson(deepseek(fetcher), request())
    assertEquals(result.error?.code, "truncated")
  })

  it("returns timeout and sends the request exactly once when it times out", async () => {
    const { calls, fetcher } = stub(() => {
      throw new DOMException("The signal has been aborted", "TimeoutError")
    })
    const result = await chatJson(deepseek(fetcher), request())
    assertEquals(result.error?.code, "timeout")
    assertEquals(calls.length, 1)
  })

  it("sends a 5xx once and reports it as unavailable", async () => {
    const { calls, fetcher } = stub(() => new Response("busy", { status: 503 }))
    const result = await chatJson(deepseek(fetcher), request())
    assertEquals(result.error, {
      code: "unavailable",
      message: "the server answered HTTP 503",
      status: 503,
    })
    assertEquals(calls.length, 1)
  })

  it("maps each documented status to its code", async () => {
    const expected: Record<number, string> = {
      400: "invalid-request",
      401: "bad-key",
      402: "insufficient-balance",
      422: "invalid-request",
      429: "rate-limited",
      500: "unavailable",
      502: "unavailable",
      418: "http-error",
    }
    for (const [status, code] of Object.entries(expected)) {
      const { fetcher } = stub(() => new Response(null, { status: Number(status) }))
      const result = await chatJson(deepseek(fetcher), request())
      assertEquals({ status, code: result.error?.code, sent: result.error?.status }, {
        status,
        code,
        sent: Number(status),
      })
    }
  })

  it("refuses a redirect instead of following it", async () => {
    const { fetcher } = stub(() =>
      new Response(null, { status: 307, headers: { location: "https://elsewhere.example" } })
    )
    const result = await chatJson(deepseek(fetcher), request())
    assertEquals(result.error?.code, "redirected")
  })

  it("never calls fetch when the spend guard refuses", async () => {
    const { calls, fetcher } = stub(() => completion(`{"date":"2026-11-01","amount":450}`))
    const { guard, reserved } = recordingGuard(false)
    const result = await chatJson(deepseek(fetcher), request({ guard }))
    assertEquals(result.error?.code, "over-budget")
    assertEquals(calls.length, 0)
    assertEquals(reserved, [
      { model: "deepseek-flash", maxTokens: 200, promptCharacters: PROMPT.length },
    ])
  })

  for (const [how, reserve] of Object.entries(brokenMethods)) {
    const name = `returns guard-failed with a fixed message, never sending, when reserve ${how}`
    it(name, async () => {
      const { calls, fetcher } = stub(() => completion(`{"date":"2026-11-01","amount":450}`))
      const guard: SpendGuard = { reserve, record: () => Promise.resolve() }
      const result = await chatJson(deepseek(fetcher), request({ guard }))
      assertEquals(result.error, { code: "guard-failed", message: "the spend guard threw" })
      assertEquals(calls.length, 0)
    })

    it(`returns the answer when record ${how}`, async () => {
      const { fetcher } = stub(() => completion(`{"date":"2026-11-01","amount":450}`))
      const guard: SpendGuard = { reserve: () => Promise.resolve(true), record: reserve }
      const result = await chatJson(deepseek(fetcher), request({ guard }))
      assertEquals(result.output?.value, { date: "2026-11-01", amount: 450 })
    })

    it(`returns the HTTP error when release ${how}`, async () => {
      const { fetcher } = stub(() => new Response(null, { status: 503 }))
      const guard: SpendGuard = {
        reserve: () => Promise.resolve(true),
        record: () => Promise.resolve(),
        release: reserve,
      }
      const result = await chatJson(deepseek(fetcher), request({ guard }))
      assertEquals(result.error?.code, "unavailable")
    })
  }

  it("releases the reservation once when the server answers an error status", async () => {
    const { fetcher } = stub(() => new Response("busy", { status: 503 }))
    const { guard, recorded, releases } = recordingGuard(true)
    await chatJson(deepseek(fetcher), request({ guard }))
    assertEquals({ releases: releases(), recorded }, { releases: 1, recorded: [] })
  })

  it("releases the reservation once when the server answers a redirect", async () => {
    const { fetcher } = stub(() => new Response(null, { status: 302, headers: { location: "/" } }))
    const { guard, releases } = recordingGuard(true)
    const result = await chatJson(deepseek(fetcher), request({ guard }))
    assertEquals({ code: result.error?.code, releases: releases() }, {
      code: "redirected",
      releases: 1,
    })
  })

  it("keeps the reservation after a timeout, a network error or a billed reply", async () => {
    const outcomes: Record<string, () => Response> = {
      timeout: () => {
        throw new DOMException("The signal has been aborted", "TimeoutError")
      },
      "network error": () => {
        throw new TypeError("connection reset")
      },
      "billed reply": () => completion(`{"date":"2026-11-01","amount":450}`),
    }
    for (const [label, respond] of Object.entries(outcomes)) {
      const { guard, releases } = recordingGuard(true)
      await chatJson(deepseek(stub(respond).fetcher), request({ guard }))
      assertEquals({ label, releases: releases() }, { label, releases: 0 })
    }
  })

  it(`records usage of a billed reply with no choices, then returns invalid-reply`, async () => {
    const { fetcher } = stub(() =>
      Response.json({
        choices: [],
        usage: {
          prompt_tokens: 120,
          completion_tokens: 30,
          prompt_cache_hit_tokens: 100,
          prompt_cache_miss_tokens: 20,
        },
      })
    )
    const { guard, recorded } = recordingGuard(true)
    const result = await chatJson(deepseek(fetcher), request({ guard }))
    assertEquals({ code: result.error?.code, recorded }, {
      code: "invalid-reply",
      recorded: [USAGE],
    })
  })

  it("returns content-filtered when the provider's filter blocked the reply", async () => {
    const { fetcher } = stub(() => completion(null, "content_filter"))
    const result = await chatJson(deepseek(fetcher), request())
    assertEquals(result.error?.code, "content-filtered")
  })

  it("returns unavailable when DeepSeek ran out of capacity mid-reply", async () => {
    const { fetcher } = stub(() => completion(`{"date":`, "insufficient_system_resource"))
    const result = await chatJson(deepseek(fetcher), request())
    assertEquals(result.error?.code, "unavailable")
  })

  it("refuses a temperature outside 0 to 2 without sending it", async () => {
    for (const temperature of [-0.1, 2.1]) {
      const { calls, fetcher } = stub(() => completion(`{"date":"d","amount":1}`))
      const result = await chatJson(deepseek(fetcher), request({ temperature }))
      assertEquals({ temperature, code: result.error?.code, sent: calls.length }, {
        temperature,
        code: "invalid-request",
        sent: 0,
      })
    }
  })

  it("sends a temperature of 0 and of 2", async () => {
    for (const temperature of [0, 2]) {
      const { calls, fetcher } = stub(() => completion(`{"date":"d","amount":1}`))
      const result = await chatJson(deepseek(fetcher), request({ temperature }))
      assertEquals({ success: result.success, sent: calls[0]?.body.temperature }, {
        success: true,
        sent: temperature,
      })
    }
  })

  it("refuses a reply body over 8 MiB, even when it is a valid completion", async () => {
    const encoder = new TextEncoder()
    const head = encoder.encode(
      `{"choices":[{"message":{"content":"{\\"date\\":\\"d\\",\\"amount\\":1}"},` +
        `"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1},"pad":"`,
    )
    const chunk = encoder.encode("x".repeat(64 * 1024))
    const chunks = 8 * 16 + 1 // 8 MiB of padding and one chunk more
    let sent = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent === 0) controller.enqueue(head)
        if (sent === chunks) {
          controller.enqueue(encoder.encode(`"}`))
          controller.close()
          return
        }
        controller.enqueue(chunk)
        sent++
      },
    })
    const { fetcher } = stub(() => new Response(body))
    const result = await chatJson(deepseek(fetcher), request())
    assertEquals(result.error?.code, "invalid-reply")
  })

  it("times out on the client's own deadline and sends the request once", async () => {
    const calls: unknown[] = []
    const fetcher = ((_input: RequestInfo | URL, init: RequestInit = {}) => {
      calls.push(init)
      const signal = init.signal
      if (!signal) return Promise.reject(new Error("no signal was passed"))
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      })
    }) as typeof fetch
    const client = createChatClient({
      baseUrl: LLM_PRESETS.deepseek,
      apiKey: KEY,
      model: "deepseek-flash",
      fetch: fetcher,
      timeoutMs: 20,
    })
    const result = await chatJson(client, request())
    assertEquals({ code: result.error?.code, sent: calls.length }, { code: "timeout", sent: 1 })
  })

  it("records the reply's token counts, a reply that fails the schema included", async () => {
    const { fetcher } = stub(() => completion(`{"wrong":true}`))
    const { guard, recorded } = recordingGuard(true)
    const result = await chatJson(deepseek(fetcher), request({ guard }))
    assertEquals(result.error?.code, "invalid-reply")
    assertEquals(recorded, [
      { promptTokens: 120, completionTokens: 30, cacheHitTokens: 100, cacheMissTokens: 20 },
    ])
  })

  it("reads OpenAI's cached-token count and caps with max_completion_tokens", async () => {
    const { calls, fetcher } = stub(() =>
      Response.json({
        choices: [{ message: { content: `{"date":"d","amount":1}` }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 50,
          completion_tokens: 5,
          prompt_tokens_details: { cached_tokens: 10 },
        },
      })
    )
    const client = createChatClient({
      baseUrl: LLM_PRESETS.openai,
      apiKey: KEY,
      model: "gpt-5-mini",
      fetch: fetcher,
    })
    const result = await chatJson(client, request())
    assertEquals(result.output?.usage, {
      promptTokens: 50,
      completionTokens: 5,
      cacheHitTokens: 10,
      cacheMissTokens: 40,
    })
    assertEquals(calls[0].url, "https://api.openai.com/v1/chat/completions")
    assertEquals(calls[0].body.max_completion_tokens, 200)
    assertEquals("max_tokens" in calls[0].body, false)
  })

  it("refuses a request whose messages never say json, without sending it", async () => {
    const { calls, fetcher } = stub(() => completion(`{}`))
    const result = await chatJson(
      deepseek(fetcher),
      request({ messages: [{ role: "user", content: "hello" }] }),
    )
    assertEquals(result.error?.code, "invalid-request")
    assertEquals(calls.length, 0)
  })

  it("refuses a maxTokens that is not a positive integer, without sending it", async () => {
    const { calls, fetcher } = stub(() => completion(`{}`))
    const result = await chatJson(deepseek(fetcher), request({ maxTokens: 0 }))
    assertEquals(result.error?.code, "invalid-request")
    assertEquals(calls.length, 0)
  })
})

describe("no LLM error carries the key, the prompt or the URL", () => {
  const PROMPT_WORDS = ["Turn this", "COFFEE", "PERSONALNAME", "statement"]

  const assertClean = (label: string, value: unknown): void => {
    const text = JSON.stringify(value)
    const leaks = [KEY, "REALKEYISH", "api.deepseek.com", ...PROMPT_WORDS].filter((part) =>
      text.includes(part)
    )
    assertEquals({ label, leaks }, { label, leaks: [] })
  }

  const failures: Record<string, () => Response | Promise<Response>> = {
    "transport failure quoting the URL and key": () => {
      throw new TypeError(`error sending request for url (https://api.deepseek.com/?k=${KEY})`)
    },
    "provider error text echoing the prompt and key": () =>
      Response.json({ error: { message: `Incorrect API key ${KEY} for: ${PROMPT}` } }, {
        status: 401,
      }),
    "a reply echoing the prompt that is not JSON": () => completion(PROMPT),
    "a reply body that is not a chat completion": () => new Response(`${PROMPT} ${KEY}`),
  }

  for (const [label, respond] of Object.entries(failures)) {
    it(`keeps them out of ${label}`, async () => {
      const { fetcher } = stub(respond)
      const result = await chatJson(deepseek(fetcher), request())
      assertEquals(result.success, false)
      assertClean(label, result)
    })
  }

  it("keeps them out of a reply echoing the prompt that fails the schema", async () => {
    // A literal union makes arktype quote the rejected value in its own message.
    const { fetcher } = stub(() => completion(JSON.stringify({ kind: PROMPT })))
    const result = await chatJson(deepseek(fetcher), {
      ...request(),
      schema: type({ kind: "'debit' | 'credit'" }),
    })
    assertEquals(result.error?.code, "invalid-reply")
    assertClean("schema failure", result)
  })

  it("keeps them out of a request that fails validation", async () => {
    const { fetcher } = stub(() => completion(`{}`))
    const result = await chatJson(
      deepseek(fetcher),
      // The role is checked against a literal union, whose message would quote it.
      request({ messages: [{ role: PROMPT as "user", content: PROMPT }] }),
    )
    assertEquals(result.error?.code, "invalid-request")
    assertClean("invalid request", result)
  })

  it("keeps the key out of the client object a log line would print", () => {
    const client = deepseek(stub(() => completion(`{}`)).fetcher)
    assertClean("client", client)
    assert(!String(Object.values(client)).includes(KEY))
  })
})

describe("createChatClient", () => {
  it("lets a local Ollama run without a key and sends no Authorization header", async () => {
    const { calls, fetcher } = stub(() => completion(`{"date":"d","amount":1}`))
    const client = createChatClient({ baseUrl: LLM_PRESETS.ollama, model: "qwen3", fetch: fetcher })
    const result = await chatJson(client, request())
    assertEquals(result.success, true)
    assertEquals(calls[0].url, "http://localhost:11434/v1/chat/completions")
    assertEquals(new Headers(calls[0].init.headers).has("authorization"), false)
  })

  it("accepts a preset with another host, such as Ollama in a sibling container", async () => {
    const { calls, fetcher } = stub(() => completion(`{"date":"d","amount":1}`))
    const client = createChatClient({
      baseUrl: { ...LLM_PRESETS.ollama, baseUrl: "http://ollama:11434/v1/" },
      model: "qwen3",
      fetch: fetcher,
    })
    await chatJson(client, request())
    assertEquals(calls[0].url, "http://ollama:11434/v1/chat/completions")
  })

  it("requires a key for a plain URL and for every preset but Ollama", () => {
    for (const baseUrl of ["https://llm.example", LLM_PRESETS.deepseek, LLM_PRESETS.gemini]) {
      assertThrows(() => createChatClient({ baseUrl, model: "m" }), TypeError, "apiKey is required")
    }
  })

  it("refuses to send a key over plain http to another host", () => {
    const error = assertThrows(
      () => createChatClient({ baseUrl: "http://llm.example/v1", apiKey: KEY, model: "m" }),
      TypeError,
    )
    assertEquals(
      error.message,
      "createChatClient: an apiKey is sent only over https or to localhost",
    )
  })

  it("refuses a key with a space or a newline", () => {
    for (const apiKey of ["a b", "a\nb"]) {
      assertThrows(
        () => createChatClient({ baseUrl: `https://llm.example`, apiKey, model: "m" }),
        TypeError,
        "printable ASCII",
      )
    }
  })

  it("sends a key over http only to this machine", () => {
    for (const host of ["localhost", "app.localhost", "127.0.0.2", "[::1]"]) {
      createChatClient({ baseUrl: `http://${host}:9/v1`, apiKey: KEY, model: "m" })
    }
    for (const host of ["0.0.0.0", "[::ffff:127.0.0.1]"]) {
      assertThrows(
        () => createChatClient({ baseUrl: `http://${host}:9/v1`, apiKey: KEY, model: "m" }),
        TypeError,
        "only over https",
      )
    }
  })

  it("refuses a base URL that carries credentials, a query or a hash, without echoing it", () => {
    for (
      const baseUrl of [
        `https://user:${KEY}@llm.example`,
        `https://llm.example/?key=${KEY}`,
        `https://llm.example/v1#${KEY}`,
      ]
    ) {
      const error = assertThrows(() => createChatClient({ baseUrl, apiKey: KEY, model: "m" }))
      assert(error instanceof TypeError)
      assertEquals(error.message.includes(KEY), false)
    }
  })

  it("points Gemini at its OpenAI-compatible root", async () => {
    const { calls, fetcher } = stub(() => completion(`{"date":"d","amount":1}`))
    const client = createChatClient({
      baseUrl: LLM_PRESETS.gemini,
      apiKey: KEY,
      model: "gemini-flash",
      fetch: fetcher,
    })
    await chatJson(client, request())
    assertEquals(
      calls[0].url,
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    )
  })
})

describe("chatJson with images", () => {
  const CAP = 10 * 1024 * 1024
  const ok = () => completion(`{"date":"2026-11-01","amount":450}`)
  const jpeg = (bytes: BlobPart = "abc", mime = "image/jpeg") => new Blob([bytes], { type: mime })
  const imagePart = (url: string) => ({ type: "image_url", image_url: { url } })
  const withImages = (images: unknown, role = "user") => ({
    messages: [{ role, content: PROMPT, images }] as ChatJsonRequest<typeof Row>["messages"],
  })
  const send = async (overrides: Partial<ChatJsonRequest<typeof Row>>, respond = ok) => {
    const { calls, fetcher } = stub(respond)
    const recording = recordingGuard(true)
    const result = await chatJson(
      deepseek(fetcher),
      request({ guard: recording.guard, ...overrides }),
    )
    return { result, calls, ...recording }
  }

  it("sends a message with one image as a text part and a data URL part", async () => {
    const { calls } = await send(withImages([jpeg()]))
    assertEquals(
      calls[0].init.body,
      JSON.stringify({
        model: "deepseek-flash",
        messages: [{
          role: "user",
          content: [
            { type: "text", text: PROMPT },
            imagePart("data:image/jpeg;base64,YWJj"),
          ],
        }],
        max_tokens: 200,
        response_format: { type: "json_object" },
      }),
    )
  })

  it("keeps two images in order, with the temperature", async () => {
    const { calls } = await send({
      ...withImages([jpeg("abc", "image/png"), jpeg("def", "image/webp")]),
      temperature: 0,
    })
    assertEquals(calls[0].body.temperature, 0)
    assertEquals((calls[0].body.messages as { content: unknown[] }[])[0].content.slice(1), [
      imagePart("data:image/png;base64,YWJj"),
      imagePart("data:image/webp;base64,ZGVm"),
    ])
  })

  it("sends the same body without images, with an empty list and with undefined", async () => {
    const today = JSON.stringify({
      model: "deepseek-flash",
      messages: [{ role: "user", content: PROMPT }],
      max_tokens: 200,
      response_format: { type: "json_object" },
    })
    for (const overrides of [{}, withImages([]), withImages(undefined)]) {
      const { calls, reserved } = await send(overrides)
      assertEquals(calls[0].init.body, today)
      assertEquals(reserved, [
        { model: "deepseek-flash", maxTokens: 200, promptCharacters: PROMPT.length },
      ])
    }
  })

  it("names the data URL after the checked type, not the blob's own text", async () => {
    const blob = jpeg()
    Object.defineProperty(blob, "type", { value: " IMAGE/JPEG ; name=secret" })
    const { calls } = await send(withImages([blob]))
    const [message] = calls[0].body.messages as { content: unknown[] }[]
    assertEquals(message.content[1], imagePart("data:image/jpeg;base64,YWJj"))
  })

  it("tells the guard the image bytes of all messages", async () => {
    const { reserved } = await send({
      messages: [
        { role: "user", content: "json", images: [jpeg("ab"), jpeg("cde")] },
        { role: "user", content: "more", images: [jpeg("f")] },
      ],
    })
    assertEquals(reserved, [
      { model: "deepseek-flash", maxTokens: 200, promptCharacters: 8, imageBytes: 6 },
    ])
  })

  it("accepts images of exactly 10 MiB", async () => {
    const { result, reserved } = await send(withImages([jpeg(new Uint8Array(CAP))]))
    assertEquals(result.success, true)
    assertEquals(reserved[0].imageBytes, CAP)
  })

  const unreadable = jpeg()
  Object.defineProperty(unreadable, "arrayBuffer", {
    value: () => Promise.reject(new Error("secret path")),
  })
  const refusals: Record<string, Partial<ChatJsonRequest<typeof Row>>> = {
    "an empty image": withImages([jpeg("")]),
    "a GIF": withImages([jpeg("abc", "image/gif")]),
    "an image without a type": withImages([jpeg("abc", "")]),
    "a value that is not a Blob": withImages(["data:image/jpeg;base64,YWJj"]),
    "images that are not a list": withImages(jpeg()),
    "one byte over 10 MiB": withImages([jpeg(new Uint8Array(CAP + 1))]),
    "over 10 MiB across two messages": {
      messages: [
        { role: "user", content: "json", images: [jpeg(new Uint8Array(CAP))] },
        { role: "user", content: "more", images: [jpeg("a")] },
      ],
    },
    "an image on a system message": withImages([jpeg()], "system"),
    "an image on an assistant message": withImages([jpeg()], "assistant"),
    "an image that cannot be read": withImages([unreadable]),
  }

  for (const [label, overrides] of Object.entries(refusals)) {
    it(`refuses ${label} before the guard is asked or anything is sent`, async () => {
      const { result, calls, reserved } = await send(overrides)
      assertEquals(result.error?.code, "invalid-request")
      assertEquals({ sent: calls.length, reserved }, { sent: 0, reserved: [] })
      const text = JSON.stringify(result)
      assertEquals(
        ["YWJj", "image/gif", "secret", PROMPT].filter((part) => text.includes(part)),
        [],
      )
    })
  }

  it("sends nothing when the guard refuses a request with an image", async () => {
    const { calls, fetcher } = stub(ok)
    const { guard } = recordingGuard(false)
    const result = await chatJson(deepseek(fetcher), request({ guard, ...withImages([jpeg()]) }))
    assertEquals(result.error?.code, "over-budget")
    assertEquals(calls.length, 0)
  })

  it("reports a model's 400 for an image without quoting it, and releases", async () => {
    const { result, releases } = await send(
      withImages([jpeg()]),
      () => Response.json({ error: { message: "bad image YWJj" } }, { status: 400 }),
    )
    assertEquals(result.error, {
      code: "invalid-request",
      message: "the server answered HTTP 400",
      status: 400,
    })
    assertEquals(releases(), 1)
  })
})
