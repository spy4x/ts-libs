/**
 * A speech-to-text client for any OpenAI-compatible provider: Groq, OpenAI, or any other server that
 * speaks `POST /audio/transcriptions`.
 *
 * Sends one short audio clip and returns its text. A thin `fetch` wrapper, no SDK, no local model.
 *
 * ```ts
 * import {
 *   createTranscriptionClient,
 *   transcribe,
 *   TRANSCRIPTION_PRESETS,
 * } from "@spy4x/integrations/transcribe"
 *
 * declare const apiKey: string, recording: Blob // for example a MediaRecorder's blob
 *
 * const client = createTranscriptionClient({
 *   baseUrl: TRANSCRIPTION_PRESETS.groq,
 *   apiKey,
 *   model: `whisper-large-v3-turbo`,
 * })
 * const result = await transcribe(client, { audio: recording, language: `en` })
 * if (result.success) result.output.text
 * else result.error.code // "too-large", "rate-limited", …
 * ```
 *
 * - **One request per call, never a retry.** A request that timed out may already be billed, so
 *   only the caller decides whether to send it again. `timeoutMs` (default 60 s) covers the request
 *   and the reply. Spend limits are the caller's job.
 * - **The clip is bounded.** An empty clip, one over `maxAudioBytes` (default 25 MB, Groq's
 *   free-tier limit) and one whose MIME type is not flac, mp3, mp4, m4a, ogg, wav or webm are
 *   refused before any request leaves the host. The reply is read under a byte cap and checked with
 *   arktype.
 * - **Errors.** `401` and `403` are `unauthorized`, `413` `too-large`, `429` `rate-limited`, any
 *   other status `provider`, a timeout `timeout`, a dropped connection `network`, and a reply that
 *   is not `{ text }` `invalid-reply`. No message carries the key, the URL, the audio or the
 *   transcript: HTTP failures give the status alone, because a provider's error text can echo the
 *   request.
 * - **The key.** It is sent only in `Authorization: Bearer`, only over `https` or to `localhost`, and
 *   the client object holds neither the key nor the URL, so logging it prints only the model.
 *
 * @module
 */

import { type } from "arktype"
import { BodyReadTimeoutError, readBoundedJson } from "@spy4x/net/bounded-body"
import { describeTransportError, isRequestTimeout, releaseResponseBody } from "./retry.ts"

/** Where a provider's OpenAI-compatible API lives. */
export interface TranscriptionEndpoint {
  /** The API root; `/audio/transcriptions` is appended to it. */
  baseUrl: string
  /** False when the server needs no key, as a local one. A plain URL needs one. */
  keyRequired: boolean
}

/**
 * The OpenAI-compatible transcription endpoints of Groq and OpenAI. Data, not code: pass one as
 * `baseUrl` to {@link createTranscriptionClient}. Groq's 25 MB file limit is the default
 * `maxAudioBytes`; OpenAI's page does not state its limit.
 */
export const TRANSCRIPTION_PRESETS: Readonly<
  Record<"groq" | "openai", TranscriptionEndpoint>
> = Object.freeze({
  groq: Object.freeze({ baseUrl: "https://api.groq.com/openai/v1", keyRequired: true }),
  openai: Object.freeze({ baseUrl: "https://api.openai.com/v1", keyRequired: true }),
})

/** The largest clip sent by default, in bytes: Groq's free-tier limit. */
const DEFAULT_MAX_AUDIO_BYTES = 25 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 60_000
/** The largest reply body read, in bytes. */
const MAX_REPLY_BYTES = 1024 * 1024

/** Options for {@link createTranscriptionClient}. */
export interface TranscriptionClientOptions {
  /** A preset from {@link TRANSCRIPTION_PRESETS}, or the API root of any compatible server. */
  baseUrl: string | TranscriptionEndpoint
  /** Sent as `Authorization: Bearer`. Required unless the endpoint says `keyRequired: false`. */
  apiKey?: string
  /** The model name, such as `whisper-large-v3-turbo`. */
  model: string
  /** The largest clip accepted, in bytes. 25 MB by default. */
  maxAudioBytes?: number
  /** Defaults to `globalThis.fetch`. */
  fetch?: typeof fetch
  /** Limit for one call, request and reply together. 60 s by default. */
  timeoutMs?: number
}

/** A configured client. Holds no key or address a log line could print: they live inside the module. */
export interface TranscriptionClient {
  /** The model this client asks. */
  readonly model: string
}

/** Options for {@link transcribe}. */
export interface TranscribeRequest {
  /** The clip. Its MIME type picks the file name's extension; `audio/webm;codecs=opus` is fine. */
  audio: Blob
  /** The spoken language as an ISO-639-1 code, such as `en`. Omitted, the provider detects it. */
  language?: string
  /** Words to spell right or a style to follow; the provider reads at most 224 tokens of it. */
  prompt?: string
}

/** Why a call failed. Branch on it, never on `message`. */
export type TranscriptionErrorCode =
  | "invalid-input"
  | "too-large"
  | "unauthorized"
  | "rate-limited"
  | "provider"
  | "timeout"
  | "network"
  | "invalid-reply"

/** A failed call. `message` never holds the key, the URL, the audio or the transcript. */
export interface TranscriptionError {
  /** What kind of failure it was. */
  code: TranscriptionErrorCode
  /** What went wrong, for a log. */
  message: string
  /** The HTTP status, when the server answered with one. */
  status?: number
}

/** Outcome of {@link transcribe}. */
export type TranscribeResult =
  | { success: true; output: { text: string }; error: null }
  | { success: false; output: null; error: TranscriptionError }

interface ClientConfig {
  url: string
  apiKey?: string
  model: string
  maxAudioBytes: number
  fetch: typeof fetch
  timeoutMs: number
}

const configs = new WeakMap<TranscriptionClient, ClientConfig>()

/** Printable ASCII without spaces, so `Headers` cannot throw on it. */
const KEY_SHAPE = /^[\x21-\x7E]+$/
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"])

/** The file extension of each MIME type the providers accept. */
const EXTENSIONS: Record<string, string> = {
  "audio/flac": "flac",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "mp4",
  "audio/x-m4a": "m4a",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/webm": "webm",
}

/**
 * Builds a client. Throws a `TypeError` on a missing or malformed option, so a wrong setup fails
 * at start-up rather than on the first call. The messages name the option, never its value.
 *
 * A key is sent only over `https`, or over `http` to this machine (`localhost`, `127.0.0.1`,
 * `[::1]`), so it never crosses a network in clear text.
 *
 * @example
 * ```ts
 * const client = createTranscriptionClient({
 *   baseUrl: TRANSCRIPTION_PRESETS.groq,
 *   apiKey: "<REDACTED:API_KEY>",
 *   model: "whisper-large-v3-turbo",
 * })
 * ```
 */
export const createTranscriptionClient = (
  options: TranscriptionClientOptions,
): TranscriptionClient => {
  if (typeof options !== "object" || options === null) {
    throw new TypeError("createTranscriptionClient: expected an options object")
  }
  const endpoint: TranscriptionEndpoint = typeof options.baseUrl === "string"
    ? { baseUrl: options.baseUrl, keyRequired: true }
    : options.baseUrl
  if (typeof endpoint !== "object" || endpoint === null || typeof endpoint.baseUrl !== "string") {
    throw new TypeError(
      "createTranscriptionClient: baseUrl must be a URL or an endpoint from TRANSCRIPTION_PRESETS",
    )
  }
  let url: URL
  try {
    url = new URL(endpoint.baseUrl)
  } catch {
    throw new TypeError("createTranscriptionClient: baseUrl is not a valid URL")
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new TypeError("createTranscriptionClient: baseUrl must be http or https")
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new TypeError(
      "createTranscriptionClient: baseUrl must not carry credentials, a query or a hash",
    )
  }
  const { apiKey } = options
  if (apiKey !== undefined && (typeof apiKey !== "string" || !KEY_SHAPE.test(apiKey))) {
    throw new TypeError("createTranscriptionClient: apiKey must be printable ASCII without spaces")
  }
  if (apiKey === undefined && endpoint.keyRequired !== false) {
    throw new TypeError("createTranscriptionClient: apiKey is required for this endpoint")
  }
  if (apiKey !== undefined && url.protocol === "http:" && !LOOPBACK.has(url.hostname)) {
    throw new TypeError(
      "createTranscriptionClient: an apiKey is sent only over https or to localhost",
    )
  }
  if (typeof options.model !== "string" || options.model.trim() === "") {
    throw new TypeError("createTranscriptionClient: model is required")
  }
  const maxAudioBytes = options.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES
  if (!Number.isSafeInteger(maxAudioBytes) || maxAudioBytes <= 0) {
    throw new TypeError("createTranscriptionClient: maxAudioBytes must be a positive integer")
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("createTranscriptionClient: timeoutMs must be a positive number")
  }

  const client: TranscriptionClient = Object.freeze({ model: options.model })
  configs.set(client, {
    url: `${url.href.replace(/\/+$/, "")}/audio/transcriptions`,
    apiKey,
    model: options.model,
    maxAudioBytes,
    fetch: options.fetch ?? globalThis.fetch,
    timeoutMs,
  })
  return client
}

const ReplyShape = type({ text: "string" })

/** What each HTTP status means to a caller; any other failure is `provider`. */
const STATUS_CODES: Record<number, TranscriptionErrorCode> = {
  401: "unauthorized",
  403: "unauthorized",
  413: "too-large",
  429: "rate-limited",
}

const fail = (
  code: TranscriptionErrorCode,
  message: string,
  status?: number,
): TranscribeResult => ({
  success: false,
  output: null,
  error: status === undefined ? { code, message } : { code, message, status },
})

/**
 * Turns a short audio clip into text. Sends at most one request and never throws.
 *
 * An empty clip, one over the client's `maxAudioBytes` and one with an unsupported MIME type are
 * refused before anything is sent. An empty transcript is a success: the caller decides what
 * silence means.
 *
 * @example
 * ```ts
 * declare const client: TranscriptionClient, recording: Blob
 *
 * const result = await transcribe(client, { audio: recording, language: "en" })
 * if (result.success) console.log(result.output.text)
 * ```
 */
export const transcribe = async (
  client: TranscriptionClient,
  request: TranscribeRequest,
): Promise<TranscribeResult> => {
  const config = configs.get(client)
  if (config === undefined) {
    return fail("invalid-input", "client was not made by createTranscriptionClient")
  }
  const { audio, language, prompt } = request ?? {}
  if (!(audio instanceof Blob)) return fail("invalid-input", "audio must be a Blob")
  if (audio.size === 0) return fail("invalid-input", "the audio clip is empty")
  if (audio.size > config.maxAudioBytes) {
    return fail("too-large", `the audio clip is over ${config.maxAudioBytes} bytes`)
  }
  const extension = EXTENSIONS[audio.type.split(";")[0].trim().toLowerCase()]
  if (extension === undefined) {
    return fail("invalid-input", "the audio MIME type is not flac, mp3, mp4, m4a, ogg, wav or webm")
  }

  const form = new FormData()
  form.set("file", audio, `audio.${extension}`)
  form.set("model", config.model)
  form.set("response_format", "json")
  if (language !== undefined) form.set("language", language)
  if (prompt !== undefined) form.set("prompt", prompt)
  const headers: Record<string, string> = {}
  if (config.apiKey !== undefined) headers.Authorization = `Bearer ${config.apiKey}`
  const signal = AbortSignal.timeout(config.timeoutMs)
  const timedOut = () =>
    fail("timeout", `no reply within ${config.timeoutMs} ms; the request may have been billed`)

  let response: Response
  try {
    response = await config.fetch(config.url, {
      method: "POST",
      headers,
      body: form,
      redirect: "manual",
      signal,
    })
  } catch (cause) {
    if (isRequestTimeout(cause)) return timedOut()
    return fail("network", `request failed (${describeTransportError(cause)})`)
  }

  if (!response.ok) {
    await releaseResponseBody(response).catch(() => {})
    const code = STATUS_CODES[response.status] ?? "provider"
    return fail(code, `the server answered HTTP ${response.status}`, response.status)
  }

  let body: unknown
  try {
    body = await readBoundedJson(response, {
      maxBytes: MAX_REPLY_BYTES,
      timeoutMs: config.timeoutMs,
    })
  } catch (cause) {
    if (isRequestTimeout(cause) || cause instanceof BodyReadTimeoutError || signal.aborted) {
      return timedOut()
    }
    if (cause instanceof SyntaxError) return fail("invalid-reply", "the reply is not JSON")
    return fail("invalid-reply", `the reply could not be read (${describeTransportError(cause)})`)
  }
  const reply = ReplyShape(body)
  if (reply instanceof type.errors) return fail("invalid-reply", "the reply holds no text")
  return { success: true, output: { text: reply.text }, error: null }
}
