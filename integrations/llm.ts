/**
 * A JSON chat client for any OpenAI-compatible model API: OpenAI, DeepSeek, Google Gemini, Ollama,
 * or any other server that speaks `POST /chat/completions`.
 *
 * Behaviour:
 *
 *  - {@link chatJson} never throws and returns `{ success, output, error }`. The reply's content
 *    is parsed as JSON and checked with the caller's arktype schema; a reply that fails is an
 *    error, never data.
 *  - **One request per call, never a retry.** A request that timed out after it was sent may
 *    already be billed, so only the caller decides whether to send it again.
 *  - **Spend guard.** An optional {@link SpendGuard} is asked before anything is sent; when it
 *    refuses, no request leaves the host. Every reply that carries token counts is reported to it,
 *    the ones that then fail the schema included, because the provider billed them.
 *  - **Nothing secret in an error.** No error carries the key, the URL, any message text or any
 *    part of the reply: transport failures are reported by a fixed description, prefixed with the
 *    error's name only when it is a known platform error name (`describeTransportError`),
 *    HTTP failures by status alone (a provider's error text can echo the request), and schema
 *    failures by a fixed sentence. A redirect is refused, so the key never travels to another host.
 *  - The request is bounded by `AbortSignal.timeout`, and the reply is read under a byte cap
 *    (`readBoundedJson`).
 *
 * Endpoints checked against each provider's own docs on 2026-11-04 (see the table below).
 *
 * Sends a conversation to any server that speaks OpenAI's `POST /chat/completions` and returns the
 * reply's JSON, checked with an arktype schema. A thin `fetch` wrapper, no SDK.
 *
 * ```ts
 * import { chatJson, createChatClient, LLM_PRESETS } from "@spy4x/integrations/llm"
 * import { type } from "arktype"
 *
 * declare const apiKey: string, guard: SpendGuard
 *
 * const client = createChatClient({ baseUrl: LLM_PRESETS.deepseek, apiKey, model: `deepseek-flash` })
 * const result = await chatJson(client, {
 *   messages: [{ role: `user`, content: `Reply in json, like {"amount": 450}: …` }],
 *   schema: type({ amount: `number.integer` }),
 *   maxTokens: 500,
 *   guard, // optional SpendGuard, below
 * })
 * if (result.success) result.output.value.amount // result.output.usage holds the token counts
 * else result.error.code // "truncated", "insufficient-balance", …
 * ```
 *
 * **Presets.** `LLM_PRESETS` is data: each entry is the API root `/chat/completions` is appended to,
 * whether a key is needed, and which field caps the reply's tokens. `baseUrl` also takes any other
 * URL (a key is then required), or a preset spread over another host, such as
 * `{ ...LLM_PRESETS.ollama, baseUrl: "http://ollama:11434/v1" }`. Checked on 2026-11-04:
 *
 * | Preset     | `baseUrl`                                                 | Key | Token cap field         | Source                                                                      |
 * | ---------- | --------------------------------------------------------- | --- | ----------------------- | --------------------------------------------------------------------------- |
 * | `openai`   | `https://api.openai.com/v1`                               | yes | `max_completion_tokens` | [API reference](https://platform.openai.com/docs/api-reference/chat/create) |
 * | `deepseek` | `https://api.deepseek.com`                                | yes | `max_tokens`            | [API docs](https://api-docs.deepseek.com/api/create-chat-completion)        |
 * | `gemini`   | `https://generativelanguage.googleapis.com/v1beta/openai` | yes | `max_tokens`            | [OpenAI compatibility](https://aistudio.google.com/docs/openai)             |
 * | `ollama`   | `http://localhost:11434/v1`                               | no  | `max_tokens`            | [OpenAI compatibility](https://docs.ollama.com/api/openai-compatibility)    |
 *
 * OpenAI marks `max_tokens` deprecated and its reasoning models refuse it; DeepSeek documents only
 * `max_tokens`. Gemini's [compatibility page](https://ai.google.dev/gemini-api/docs/openai)
 * documents structured output only with a schema, never `response_format: { type: "json_object" }`,
 * so JSON mode on Gemini is untested. No preset names a default model: names change every few
 * months, so the app sets one.
 *
 * **Images.** A `user` message takes `images`: `image/jpeg`, `image/png` or `image/webp` Blobs,
 * sent as base64 data URLs after the text, at most 10 MiB of image bytes across all messages.
 * Anything else is `invalid-request` before the guard is asked or anything is sent. Choose a model
 * that reads images: one that cannot fails as any refused request does. A guard must count
 * `imageBytes`, which `promptCharacters` leaves out. An image's token cost follows the model and
 * the picture's pixels, not its bytes: one 40 KB JPEG cost 14,217 prompt tokens on `gpt-4o-mini`
 * and about 300 on `gpt-5.4-mini`. So reserve a flat amount for a call with images, taken from the
 * model's own price page.
 *
 * - **One request, never a retry.** A request that timed out may already be billed; only the caller
 *   decides to send it again. `timeoutMs` (default 120 s) covers the request and the reply.
 * - **The reply is checked.** Content that is blank (DeepSeek can send spaces with
 *   `finish_reason: "stop"`) is `empty-reply`; a reply cut at `maxTokens` is `truncated`; content that
 *   is not JSON or fails `schema` is `invalid-reply`, never data. `maxTokens` has no default, because
 *   DeepSeek's own is 8K. JSON mode needs the word "json" in a message, so a request without it is
 *   refused before it is sent.
 * - **Errors.** `401` is `bad-key`, `402` `insufficient-balance`, `429` `rate-limited`, `500`, `502`,
 *   `503` and `504` `unavailable`, `400` and `422` `invalid-request`, a redirect `redirected` (never
 *   followed), and a timeout `timeout`. No message carries the key, the URL, the prompt or the reply:
 *   HTTP failures give the status alone, because a provider's error text can echo the request.
 * - **The key.** It is sent only in `Authorization: Bearer`, only over `https` or to this
 *   machine, and the client object holds neither the key nor the URL, so logging it prints only the
 *   model.
 * - **Spend guard.** `SpendGuard { reserve(request), record(usage), release?() }` is a port the app
 *   implements, and one guard object serves one request. `reserve({ model, maxTokens,
 *   promptCharacters, imageBytes })` runs before anything is sent; `false` is `over-budget`, a
 *   throw `guard-failed`, and either way no request leaves the host. `record` receives every
 *   reply's `{ promptTokens, completionTokens, cacheHitTokens, cacheMissTokens }`, a reply that
 *   then fails the schema included, because it was billed. `release` runs instead when the server
 *   answered an error status or a redirect, which nobody bills. Over `@spy4x/server/quota`,
 *   counting tokens:
 *
 * ```ts
 * import { QuotaDecision, type QuotaMeter, type QuotaPrincipal } from "@spy4x/server/quota"
 * import { type ChatClient, chatJson, type SpendGuard } from "@spy4x/integrations/llm"
 * import { type } from "arktype"
 *
 * // The most one call with images costs your model in prompt tokens: read its price page.
 * declare const IMAGE_TOKENS: number
 *
 * // Makes a fresh guard per request, so concurrent calls never share a reservation.
 * const tokenGuard = (meter: QuotaMeter, principal: QuotaPrincipal): SpendGuard => {
 *   let reserved = 0
 *   let reservedAt: number | undefined
 *   return {
 *     async reserve({ maxTokens, promptCharacters, imageBytes }) {
 *       reserved = maxTokens + Math.ceil(promptCharacters / 2) // a generous token estimate
 *       if (imageBytes !== undefined) reserved += IMAGE_TOKENS // not free, whatever the text says
 *       const state = await meter.reserve(principal, reserved)
 *       reservedAt = state.reservedAt
 *       return state.decision === QuotaDecision.Allowed
 *     },
 *     async record({ promptTokens, completionTokens }) {
 *       const spent = promptTokens + completionTokens
 *       if (spent < reserved) await meter.release(principal, reserved - spent, { reservedAt })
 *       if (spent > reserved) await meter.record(principal, spent - reserved)
 *     },
 *     async release() {
 *       await meter.release(principal, reserved, { reservedAt })
 *     },
 *   }
 * }
 *
 * declare const meter: QuotaMeter, principal: QuotaPrincipal, client: ChatClient
 * await chatJson(client, {
 *   messages: [{ role: `user`, content: `Reply in json: …` }],
 *   schema: type({ amount: `number` }),
 *   maxTokens: 500,
 *   guard: tokenGuard(meter, principal), // a new guard for every call
 * })
 * ```
 *
 * **Where DeepSeek keeps the data.** Ask a person's consent before you send DeepSeek anything about
 * them. Its [privacy policy](https://cdn.deepseek.com/policies/en-US/deepseek-privacy-policy.html)
 * (updated 2026-02-10) says DeepSeek will "directly collect, process and store your Personal Data in
 * People's Republic of China". It may use inputs to train its models, with an opt-out by request to
 * `privacy@deepseek.com`, and keeps them as long as the account exists. Its
 * [Open Platform terms](https://cdn.deepseek.com/policies/en-US/deepseek-open-platform-terms-of-service.html)
 * (effective 2026-04-29) are governed by the law of mainland China. DeepSeek's balance is prepaid, so
 * a `402` stops spending at zero; for OpenAI, set a project budget limit before use. A self-hosted
 * Ollama keeps everything on your own machine.
 *
 * @module
 */

import { type Type, type } from "arktype"
import { encodeBase64 } from "@std/encoding"
import { BodyReadTimeoutError, readBoundedJson } from "@spy4x/net/bounded-body"
import { modelApiKey, modelEndpoint, modelTimeout } from "./_model-client.ts"
import { isRedirect } from "./_redirect.ts"
import { describeTransportError, isRequestTimeout, releaseResponseBody } from "./retry.ts"

/** Where a provider's OpenAI-compatible API lives and how it differs from OpenAI's. */
export interface LlmEndpoint {
  /** The API root; `/chat/completions` is appended to it. */
  baseUrl: string
  /** False when the server needs no key, as a local Ollama. A plain URL needs one. */
  keyRequired: boolean
  /** The request field that caps the reply's tokens. OpenAI deprecated `max_tokens`. */
  maxTokensField: "max_tokens" | "max_completion_tokens"
}

/**
 * The OpenAI-compatible endpoints of OpenAI, DeepSeek, Google Gemini and a local Ollama. Data, not code:
 * pass one as `baseUrl` to {@link createChatClient}, or spread it to change the host, such as
 * `{ ...LLM_PRESETS.ollama, baseUrl: "http://ollama:11434/v1" }` for Ollama in another container.
 */
export const LLM_PRESETS: Readonly<
  Record<"openai" | "deepseek" | "gemini" | "ollama", LlmEndpoint>
> = Object.freeze({
  openai: Object.freeze(
    {
      baseUrl: "https://api.openai.com/v1",
      keyRequired: true,
      maxTokensField: "max_completion_tokens",
    } as const,
  ),
  deepseek: Object.freeze(
    {
      baseUrl: "https://api.deepseek.com",
      keyRequired: true,
      maxTokensField: "max_tokens",
    } as const,
  ),
  gemini: Object.freeze(
    {
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      keyRequired: true,
      maxTokensField: "max_tokens",
    } as const,
  ),
  ollama: Object.freeze(
    {
      baseUrl: "http://localhost:11434/v1",
      keyRequired: false,
      maxTokensField: "max_tokens",
    } as const,
  ),
})

/** How long one call may take by default: a model can think for a while before it answers. */
export const LLM_DEFAULT_TIMEOUT_MS = 120_000

/** The largest reply body read, in bytes. */
const MAX_REPLY_BYTES = 8 * 1024 * 1024

/** Options for {@link createChatClient}. */
export interface ChatClientOptions {
  /** A preset from {@link LLM_PRESETS}, a variation of one, or the API root of any compatible server. */
  baseUrl: string | LlmEndpoint
  /** Sent as `Authorization: Bearer`. Required unless the endpoint says `keyRequired: false`. */
  apiKey?: string
  /** The model name, such as `deepseek-flash`. */
  model: string
  /** Defaults to `globalThis.fetch`. */
  fetch?: typeof fetch
  /** Limit for one call, request and reply together. {@link LLM_DEFAULT_TIMEOUT_MS} by default. */
  timeoutMs?: number
}

/** A configured client. Holds no key or address a log line could print: they live inside the module. */
export interface ChatClient {
  /** The model this client asks. */
  readonly model: string
}

/** One message of a conversation. */
export interface ChatMessage {
  /** Who speaks: the instructions, the person, or the model's earlier reply. */
  role: "system" | "user" | "assistant"
  /** The message's text. */
  content: string
  /**
   * Images sent after the text, in this order, on `user` messages only: `image/jpeg`, `image/png`
   * or `image/webp`, at most 10 MiB across all messages together. The model must read images.
   */
  images?: readonly Blob[]
}

/** What a {@link SpendGuard} is asked to allow before a request is sent. */
export interface SpendRequest {
  /** The model the request goes to. */
  model: string
  /** The cap on the reply's tokens. */
  maxTokens: number
  /** The length of every message's text together, for estimating the prompt's tokens. */
  promptCharacters: number
  /**
   * The raw bytes of every message's images together, absent without images. `promptCharacters`
   * does not count them.
   */
  imageBytes?: number
}

/** Token counts of one reply, as the provider billed them. */
export interface LlmUsage {
  /** Tokens of the prompt. */
  promptTokens: number
  /** Tokens of the reply. */
  completionTokens: number
  /** Prompt tokens served from the provider's cache; 0 when the provider does not say. */
  cacheHitTokens: number
  /** Prompt tokens not served from the cache. */
  cacheMissTokens: number
}

/**
 * The port an app implements to cap what it spends, for example over `@spy4x/server/quota`'s
 * `QuotaMeter`. A guard object serves one request: `reserve` answers whether it may be sent,
 * `record` receives what the reply cost, and `release` hands back a reservation nobody billed. A
 * timeout or a dropped connection after sending calls none of them again: the reservation stays,
 * because the provider may have billed it.
 */
export interface SpendGuard {
  /** Answers whether `request` may be sent, and reserves its cost when it may. */
  reserve(request: SpendRequest): Promise<boolean>
  /** Receives what a reply cost, also when the reply then fails as `invalid-reply`. */
  record(usage: LlmUsage): Promise<void>
  /**
   * Called once instead of `record` when the request was not billed: the server answered an error
   * status or a redirect. Hand back the whole reservation. A failure here, like one in `record`,
   * is swallowed so the caller still gets the result.
   */
  release?(): Promise<void>
}

/** Options for {@link chatJson}. */
export interface ChatJsonRequest<S extends Type> {
  /** At least one message, and one must contain the word "json", as JSON mode requires. */
  messages: readonly ChatMessage[]
  /** The arktype schema the reply's JSON must satisfy. */
  schema: S
  /** The cap on the reply's tokens. Required: DeepSeek's own default is 8K. */
  maxTokens: number
  /** 0 to 2. Omitted, the provider's default applies. */
  temperature?: number
  /** Asked before sending and told the cost after. */
  guard?: SpendGuard
}

/** Why a call failed. Branch on it, never on `message`. */
export type LlmErrorCode =
  | "invalid-request"
  | "over-budget"
  | "guard-failed"
  | "bad-key"
  | "insufficient-balance"
  | "rate-limited"
  | "unavailable"
  | "http-error"
  | "redirected"
  | "timeout"
  | "network-error"
  | "content-filtered"
  | "truncated"
  | "empty-reply"
  | "invalid-reply"

/** A failed call. `message` never holds the key, the URL, the prompt or the reply. */
export interface LlmError {
  /** What kind of failure it was. */
  code: LlmErrorCode
  /** What went wrong, for a log. */
  message: string
  /** The HTTP status, when the server answered with one. */
  status?: number
}

/** Outcome of {@link chatJson}. */
export type ChatJsonResult<T> =
  | { success: true; output: { value: T; usage: LlmUsage }; error: null }
  | { success: false; output: null; error: LlmError }

interface ClientConfig {
  url: string
  apiKey?: string
  model: string
  maxTokensField: LlmEndpoint["maxTokensField"]
  fetch: typeof fetch
  timeoutMs: number
}

const configs = new WeakMap<ChatClient, ClientConfig>()

/**
 * Builds a client. Throws a `TypeError` on a missing or malformed option, so a wrong setup fails
 * at start-up rather than on the first call. The messages name the option, never its value.
 *
 * A key is sent only over `https`, or over `http` to this machine (`localhost` or a name under
 * `.localhost`, an address in `127.0.0.0/8`, or `[::1]`), so it never crosses a network in clear
 * text.
 *
 * @example
 * ```ts
 * const client = createChatClient({
 *   baseUrl: LLM_PRESETS.deepseek,
 *   apiKey: "<REDACTED:API_KEY>",
 *   model: "deepseek-flash",
 * })
 * ```
 */
export const createChatClient = (options: ChatClientOptions): ChatClient => {
  const name = "createChatClient"
  const { endpoint, url } = modelEndpoint<LlmEndpoint>(
    name,
    options,
    "LLM_PRESETS",
    (baseUrl) => ({ baseUrl, keyRequired: true, maxTokensField: "max_tokens" }),
  )
  if (
    endpoint.maxTokensField !== "max_tokens" && endpoint.maxTokensField !== "max_completion_tokens"
  ) {
    throw new TypeError(
      "createChatClient: maxTokensField must be max_tokens or max_completion_tokens",
    )
  }
  const apiKey = modelApiKey(name, options, endpoint, url)
  const timeoutMs = modelTimeout(name, options.timeoutMs ?? LLM_DEFAULT_TIMEOUT_MS)

  const client: ChatClient = Object.freeze({ model: options.model })
  configs.set(client, {
    url: `${url.href.replace(/\/+$/, "")}/chat/completions`,
    apiKey,
    model: options.model,
    maxTokensField: endpoint.maxTokensField,
    fetch: options.fetch ?? globalThis.fetch,
    timeoutMs,
  })
  return client
}

const ChatRequestShape = type({
  messages: type({
    role: "'system' | 'user' | 'assistant'",
    content: "string",
    "images?": "unknown",
  }).array().atLeastLength(1),
  maxTokens: "number.integer > 0",
  "temperature?": "0 <= number <= 2",
})

const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"]

/** The most image bytes one request may carry, across all messages. */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024

const imageType = (image: Blob): string => image.type.split(";")[0].trim().toLowerCase()

/** The bytes of all images, or why they may not be sent. Reads no blob's content. */
const measureImages = (
  messages: readonly { role: string; images?: unknown }[],
): number | string => {
  let bytes = 0
  for (const { role, images } of messages) {
    if (images === undefined) continue
    if (!Array.isArray(images)) return "images must be a list of Blobs"
    if (images.length > 0 && role !== "user") return "only a user message may carry images"
    for (const image of images) {
      if (!(image instanceof Blob)) return "images must be a list of Blobs"
      if (image.size === 0) return "an image is empty"
      if (!IMAGE_TYPES.includes(imageType(image))) return "an image is not JPEG, PNG or WebP"
      bytes += image.size
    }
  }
  return bytes > MAX_IMAGE_BYTES ? "the images are over 10 MiB together" : bytes
}

const toImagePart = async (image: Blob) => ({
  type: "image_url",
  image_url: {
    url: `data:${imageType(image)};base64,${encodeBase64(await image.arrayBuffer())}`,
  },
})

/** A message as the API takes it: one with images becomes a list of parts. */
const toWireMessage = async (message: { content: string; images?: unknown }) => {
  if (message.images === undefined) return message
  const { images, ...rest } = message
  const parts = await Promise.all((images as Blob[]).map(toImagePart))
  return parts.length === 0
    ? rest
    : { ...rest, content: [{ type: "text", text: rest.content }, ...parts] }
}

const tokenCount = type("number.integer >= 0")

const ReplyShape = type({
  choices: type({
    message: { "content?": "string | null" },
    "finish_reason?": "string | null",
  }).array(),
  usage: {
    prompt_tokens: tokenCount,
    completion_tokens: tokenCount,
    "prompt_cache_hit_tokens?": tokenCount,
    "prompt_cache_miss_tokens?": tokenCount,
    "prompt_tokens_details?": type({ "cached_tokens?": tokenCount }).or("null"),
  },
})

/** What each HTTP status means to a caller. */
const STATUS_CODES: Record<number, LlmErrorCode> = {
  400: "invalid-request",
  401: "bad-key",
  402: "insufficient-balance",
  422: "invalid-request",
  429: "rate-limited",
  500: "unavailable",
  502: "unavailable",
  503: "unavailable",
  504: "unavailable",
}

const fail = (code: LlmErrorCode, message: string, status?: number): ChatJsonResult<never> => ({
  success: false,
  output: null,
  error: status === undefined ? { code, message } : { code, message, status },
})

const toUsage = (usage: typeof ReplyShape.infer.usage): LlmUsage => {
  const hit = usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0
  return {
    promptTokens: usage.prompt_tokens,
    completionTokens: usage.completion_tokens,
    cacheHitTokens: hit,
    cacheMissTokens: usage.prompt_cache_miss_tokens ?? Math.max(0, usage.prompt_tokens - hit),
  }
}

/**
 * Asks the model for JSON and checks it with `schema`. Sends at most one request and never throws.
 *
 * The request asks for `response_format: { type: "json_object" }`. A reply is an error when it
 * stopped at the token cap (`"truncated"`), was blocked (`"content-filtered"`), is blank
 * (`"empty-reply"`, which DeepSeek can send with `finish_reason: "stop"`), or is not JSON the
 * schema accepts (`"invalid-reply"`).
 *
 * @example
 * ```ts
 * import { type } from "arktype"
 *
 * declare const client: ChatClient
 *
 * const result = await chatJson(client, {
 *   messages: [{ role: "user", content: `Answer in json: {"ok": true}` }],
 *   schema: type({ ok: "boolean" }),
 *   maxTokens: 100,
 * })
 * if (result.success) console.log(result.output.value.ok)
 * ```
 */
export const chatJson = async <S extends Type>(
  client: ChatClient,
  request: ChatJsonRequest<S>,
): Promise<ChatJsonResult<S["infer"]>> => {
  const config = configs.get(client)
  if (config === undefined) {
    return fail("invalid-request", "client was not made by createChatClient")
  }
  if (typeof request !== "object" || request === null) {
    return fail("invalid-request", "expected a request object")
  }
  const shape = ChatRequestShape({
    messages: request.messages,
    maxTokens: request.maxTokens,
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
  })
  if (shape instanceof type.errors) {
    // `summary` would quote a message's text back; name only what is wrong.
    return fail(
      "invalid-request",
      "messages must be a non-empty list of { role, content }, maxTokens a positive integer " +
        "and temperature between 0 and 2",
    )
  }
  if (!shape.messages.some((message) => /json/i.test(message.content))) {
    return fail("invalid-request", `a message must contain the word "json", as JSON mode requires`)
  }
  if (typeof request.schema !== "function") {
    return fail("invalid-request", "schema must be an arktype type")
  }

  const imageBytes = measureImages(shape.messages)
  if (typeof imageBytes === "string") return fail("invalid-request", imageBytes)
  // Encoded before the guard is asked, so an unreadable blob reserves nothing.
  let messages: unknown[]
  try {
    messages = await Promise.all(shape.messages.map(toWireMessage))
  } catch {
    return fail("invalid-request", "an image could not be read")
  }

  const { guard } = request
  if (guard !== undefined) {
    let allowed: boolean
    try {
      allowed = await guard.reserve({
        model: config.model,
        maxTokens: shape.maxTokens,
        promptCharacters: shape.messages.reduce((sum, message) => sum + message.content.length, 0),
        ...(imageBytes === 0 ? {} : { imageBytes }),
      })
    } catch {
      // The guard's error can carry its store's address or a principal; report none of it.
      return fail("guard-failed", "the spend guard threw")
    }
    if (allowed !== true) return fail("over-budget", "the spend guard refused the request")
  }
  // A guard that fails after the request must not cost the caller the answer, so a sync throw and a
  // rejection are both swallowed: `then` turns the first into the second.
  const tellGuard = (call: (guard: SpendGuard) => Promise<void> | undefined): Promise<void> =>
    guard === undefined
      ? Promise.resolve()
      : Promise.resolve(guard).then(call).then(() => {}, () => {})

  const headers: Record<string, string> = { "Content-Type": "application/json" }
  if (config.apiKey !== undefined) headers.Authorization = `Bearer ${config.apiKey}`
  const signal = AbortSignal.timeout(config.timeoutMs)
  const timedOut = (): ChatJsonResult<never> =>
    fail("timeout", `no reply within ${config.timeoutMs} ms; the request may have been billed`)

  let response: Response
  try {
    response = await config.fetch(config.url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: config.model,
        messages,
        [config.maxTokensField]: shape.maxTokens,
        ...(shape.temperature === undefined ? {} : { temperature: shape.temperature }),
        response_format: { type: "json_object" },
      }),
      redirect: "manual",
      signal,
    })
  } catch (cause) {
    if (isRequestTimeout(cause)) return timedOut()
    return fail("network-error", `request failed (${describeTransportError(cause)})`)
  }

  if (isRedirect(response)) {
    await releaseResponseBody(response).catch(() => {})
    await tellGuard((guard) => guard.release?.())
    return fail("redirected", "the server answered with a redirect, which is not followed")
  }
  if (!response.ok) {
    await releaseResponseBody(response).catch(() => {})
    await tellGuard((guard) => guard.release?.())
    const code = STATUS_CODES[response.status] ?? "http-error"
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
  if (reply instanceof type.errors) {
    return fail("invalid-reply", "the reply is not a chat completion with token usage")
  }
  const usage = toUsage(reply.usage)
  // The reply is paid for, with or without a choice in it.
  await tellGuard((guard) => guard.record(usage))

  const [choice] = reply.choices
  if (choice === undefined) return fail("invalid-reply", "the reply holds no choice")
  switch (choice.finish_reason) {
    case "stop":
    case null:
    case undefined:
      break
    case "length":
      return fail("truncated", "the reply stopped at maxTokens; raise it or ask for less")
    case "content_filter":
      return fail("content-filtered", "the provider's content filter blocked the reply")
    case "insufficient_system_resource":
      return fail("unavailable", "the provider ran out of capacity before the reply was finished")
    default:
      return fail("invalid-reply", "the reply did not finish normally")
  }
  const content = choice.message.content ?? ""
  if (content.trim() === "") return fail("empty-reply", "the model sent a blank reply")

  let json: unknown
  try {
    json = JSON.parse(content)
  } catch {
    return fail("invalid-reply", "the reply's content is not JSON")
  }
  const value = request.schema(json)
  if (value instanceof type.errors) {
    // `summary` would quote the reply, which can hold the prompt's personal data.
    return fail("invalid-reply", "the reply's JSON does not match the schema")
  }
  return { success: true, output: { value: value as S["infer"], usage }, error: null }
}
