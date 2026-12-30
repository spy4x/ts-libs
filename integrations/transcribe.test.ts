import { assert, assertEquals, assertThrows } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import {
  createTranscriptionClient,
  transcribe,
  TRANSCRIPTION_PRESETS,
  type TranscriptionClientOptions,
} from "./transcribe.ts"

const KEY = "sk-REALKEYISH-0123456789"
const BASE = "https://stt.internal.example/v1"
const TRANSCRIPT = "my secret dictated sentence"

interface Call {
  url: string
  init: RequestInit
}

/** A fetch stub that records every call and answers each with `respond()`. */
const stub = (respond: () => Response | Promise<Response>) => {
  const calls: Call[] = []
  const fetcher = ((input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init })
    return Promise.resolve().then(respond)
  }) as typeof fetch
  return { calls, fetcher }
}

const clientWith = (
  respond: () => Response | Promise<Response>,
  options: Partial<TranscriptionClientOptions> = {},
) => {
  const { calls, fetcher } = stub(respond)
  const client = createTranscriptionClient({
    baseUrl: BASE,
    apiKey: KEY,
    model: "whisper-large-v3-turbo",
    fetch: fetcher,
    ...options,
  })
  return { calls, client }
}

const clip = (type = "audio/webm", size = 10) => new Blob([new Uint8Array(size)], { type })
const ok = () => Response.json({ text: "hi", usage: { seconds: 3 } })

describe("transcribe", () => {
  it("returns the text and sends one multipart request with the documented fields", async () => {
    const { calls, client } = clientWith(ok)
    const result = await transcribe(client, { audio: clip(), language: "en", prompt: "Issuemill" })
    assertEquals(result, { success: true, output: { text: "hi" }, error: null })
    assertEquals(calls.length, 1)
    assertEquals(calls[0].url, `${BASE}/audio/transcriptions`)
    assertEquals(calls[0].init.method, "POST")
    assertEquals(
      (calls[0].init.headers as Record<string, string>).Authorization,
      `Bearer ${KEY}`,
    )
    const form = calls[0].init.body as FormData
    assertEquals(form.get("model"), "whisper-large-v3-turbo")
    assertEquals(form.get("language"), "en")
    assertEquals(form.get("prompt"), "Issuemill")
    assertEquals(form.get("response_format"), "json")
    const file = form.get("file") as File
    assertEquals(file.name, "audio.webm")
    assertEquals(file.size, 10)
  })

  it("omits language and prompt when the caller gives none", async () => {
    const { calls, client } = clientWith(ok)
    await transcribe(client, { audio: clip() })
    const form = calls[0].init.body as FormData
    assertEquals(form.has("language"), false)
    assertEquals(form.has("prompt"), false)
  })

  it("returns an empty text as a success", async () => {
    const { client } = clientWith(() => Response.json({ text: "" }))
    assertEquals(await transcribe(client, { audio: clip() }), {
      success: true,
      output: { text: "" },
      error: null,
    })
  })

  it("accepts MediaRecorder's webm with codecs and names the file audio.webm", async () => {
    const { calls, client } = clientWith(ok)
    const result = await transcribe(client, { audio: clip("audio/webm;codecs=opus") })
    assert(result.success)
    assertEquals(((calls[0].init.body as FormData).get("file") as File).name, "audio.webm")
  })

  for (
    const [mime, ext] of [
      ["audio/flac", "flac"],
      ["audio/mpeg", "mp3"],
      ["audio/mp4", "mp4"],
      ["audio/x-m4a", "m4a"],
      ["audio/ogg", "ogg"],
      ["audio/wav", "wav"],
      ["audio/x-wav", "wav"],
      ["audio/webm", "webm"],
    ]
  ) {
    it(`accepts ${mime} and names the file audio.${ext}`, async () => {
      const { calls, client } = clientWith(ok)
      assert((await transcribe(client, { audio: clip(mime) })).success)
      assertEquals(((calls[0].init.body as FormData).get("file") as File).name, `audio.${ext}`)
    })
  }

  for (const mime of ["", "text/plain"]) {
    it(`refuses the MIME type "${mime}" as invalid-input without a request`, async () => {
      const { calls, client } = clientWith(ok)
      const result = await transcribe(client, { audio: clip(mime) })
      assertEquals(result.error?.code, "invalid-input")
      assertEquals(calls.length, 0)
    })
  }

  it("refuses audio that is not a Blob as invalid-input without a request", async () => {
    const { calls, client } = clientWith(ok)
    const audio = "not a clip" as never
    const result = await transcribe(client, { audio })
    assertEquals(result.success, false)
    assertEquals(result.error?.code, "invalid-input")
    assertEquals(calls.length, 0)
  })

  it("never follows a redirect, so the key stays with the configured host", async () => {
    const { calls, client } = clientWith(() =>
      new Response(null, { status: 302, headers: { Location: "https://elsewhere.example/" } })
    )
    const result = await transcribe(client, { audio: clip() })
    assertEquals(calls[0].init.redirect, "manual")
    assertEquals(result.error?.code, "provider")
    assertEquals(result.error?.status, 302)
    assertEquals(calls.length, 1)
  })

  it("refuses an empty clip as invalid-input without a request", async () => {
    const { calls, client } = clientWith(ok)
    const result = await transcribe(client, { audio: clip("audio/webm", 0) })
    assertEquals(result.error?.code, "invalid-input")
    assertEquals(calls.length, 0)
  })

  it("refuses a clip over maxAudioBytes without a request, and takes one at it", async () => {
    const { calls, client } = clientWith(ok, { maxAudioBytes: 10 })
    const over = await transcribe(client, { audio: clip("audio/webm", 11) })
    assertEquals(over.error?.code, "too-large")
    assertEquals(calls.length, 0)
    assert((await transcribe(client, { audio: clip("audio/webm", 10) })).success)
    assertEquals(calls.length, 1)
  })

  it("caps a clip at 25 MB by default", async () => {
    const { calls, client } = clientWith(ok)
    const over = await transcribe(client, { audio: clip("audio/webm", 25 * 1024 * 1024 + 1) })
    assertEquals(over.error?.code, "too-large")
    assertEquals(calls.length, 0)
  })

  for (
    const [name, respond] of [
      ["malformed JSON", () => new Response("{nope")],
      ["a reply without text", () => Response.json({ transcript: "x" })],
      ["a text that is not a string", () => Response.json({ text: 3 })],
      [
        "a body over the reply cap",
        () => Response.json({ text: "x".repeat(2 * 1024 * 1024) }),
      ],
    ] as const
  ) {
    it(`reports ${name} as invalid-reply`, async () => {
      const { client } = clientWith(respond)
      const result = await transcribe(client, { audio: clip() })
      assertEquals(result.error?.code, "invalid-reply")
    })
  }

  for (
    const [status, code] of [
      [401, "unauthorized"],
      [403, "unauthorized"],
      [413, "too-large"],
      [429, "rate-limited"],
      [400, "provider"],
      [500, "provider"],
      [503, "provider"],
    ] as const
  ) {
    it(`maps HTTP ${status} to ${code} and keeps the status`, async () => {
      const { calls, client } = clientWith(() => new Response("nope", { status }))
      const result = await transcribe(client, { audio: clip() })
      assertEquals(result.error?.code, code)
      assertEquals(result.error?.status, status)
      assertEquals(calls.length, 1)
    })
  }

  it("reports a fetch timeout as timeout", async () => {
    const { client } = clientWith(() => {
      throw new DOMException("The signal has been aborted", "TimeoutError")
    })
    assertEquals((await transcribe(client, { audio: clip() })).error?.code, "timeout")
  })

  it("reports a fetch TypeError as network", async () => {
    const { client } = clientWith(() => {
      throw new TypeError(`failed to connect to ${BASE} with ${KEY}`)
    })
    assertEquals((await transcribe(client, { audio: clip() })).error?.code, "network")
  })

  it("never puts the key, the URL or the transcript in an error message", async () => {
    const failures: Array<() => Response | Promise<Response>> = [
      () => new Response(`${KEY} ${BASE} ${TRANSCRIPT}`, { status: 401 }),
      () => new Response(`${KEY} ${BASE} ${TRANSCRIPT}`, { status: 500 }),
      () => new Response(`{"text": 1, "echo": "${KEY} ${BASE} ${TRANSCRIPT}"}`),
      () => {
        throw new TypeError(`${KEY} ${BASE} ${TRANSCRIPT}`)
      },
    ]
    for (const respond of failures) {
      const { client } = clientWith(respond)
      const result = await transcribe(client, { audio: clip() })
      assertEquals(result.success, false)
      const message = result.error?.message ?? ""
      for (const secret of [KEY, BASE, "stt.internal", TRANSCRIPT]) {
        assert(!message.includes(secret), message)
      }
    }
  })

  it("does not print the key or the URL when the client is logged", () => {
    const { client } = clientWith(ok)
    const printed = JSON.stringify(client) + Deno.inspect(client)
    assert(!printed.includes(KEY) && !printed.includes("stt.internal"))
  })

  it("refuses a client it did not make", async () => {
    const result = await transcribe({ model: "x" }, { audio: clip() })
    assertEquals(result.error?.code, "invalid-input")
  })
})

describe("createTranscriptionClient", () => {
  const options = { baseUrl: BASE, apiKey: KEY, model: "m" }

  it("throws on a key with a space or a newline", () => {
    assertThrows(() => createTranscriptionClient({ ...options, apiKey: "a b" }), TypeError)
    assertThrows(() => createTranscriptionClient({ ...options, apiKey: "a\nb" }), TypeError)
  })

  it("throws on a missing key and on an empty model", () => {
    assertThrows(() => createTranscriptionClient({ baseUrl: BASE, model: "m" }), TypeError)
    assertThrows(() => createTranscriptionClient({ ...options, model: " " }), TypeError)
  })

  it("throws on a key sent over http to another host, and accepts loopback", () => {
    const error = assertThrows(
      () => createTranscriptionClient({ ...options, baseUrl: "http://stt.example/v1" }),
      TypeError,
    )
    assertEquals(
      error.message,
      "createTranscriptionClient: an apiKey is sent only over https or to localhost",
    )
    createTranscriptionClient({ ...options, baseUrl: "http://127.0.0.1:9/v1" })
  })

  it("sends a key over http only to this machine", () => {
    for (const host of ["localhost", "app.localhost", "127.0.0.2", "[::1]"]) {
      createTranscriptionClient({ ...options, baseUrl: `http://${host}:9/v1` })
    }
    for (const host of ["0.0.0.0", "[::ffff:127.0.0.1]"]) {
      assertThrows(
        () => createTranscriptionClient({ ...options, baseUrl: `http://${host}:9/v1` }),
        TypeError,
      )
    }
  })

  it("throws on a URL with credentials, a query or a bad maxAudioBytes", () => {
    for (const baseUrl of ["https://u:p@x.example/v1", "https://x.example/v1?a=b", "nope"]) {
      assertThrows(() => createTranscriptionClient({ ...options, baseUrl }), TypeError)
    }
    assertThrows(() => createTranscriptionClient({ ...options, maxAudioBytes: 0 }), TypeError)
  })

  it("offers the Groq and OpenAI presets, which need a key", () => {
    assertEquals(TRANSCRIPTION_PRESETS.groq.baseUrl, "https://api.groq.com/openai/v1")
    assertEquals(TRANSCRIPTION_PRESETS.openai.baseUrl, "https://api.openai.com/v1")
    createTranscriptionClient({ baseUrl: TRANSCRIPTION_PRESETS.groq, apiKey: KEY, model: "m" })
    assertThrows(
      () => createTranscriptionClient({ baseUrl: TRANSCRIPTION_PRESETS.groq, model: "m" }),
      TypeError,
    )
  })
})
