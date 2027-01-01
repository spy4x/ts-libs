/**
 * Telegram Bot API client: typed calls for what a bot needs every day, and the arktype check that
 * turns an untrusted JSON value into a {@link TelegramUpdate}.
 *
 * It follows this package's other
 * clients: a per-request timeout, retries with backoff under a {@link RetryPolicy}, no redirect
 * following, never a thrown error, and never the bot token in a result.
 *
 * A call goes as JSON, or as a `multipart/form-data` upload when a parameter is a `Blob` or a
 * `File`, which lets a bot send a file of up to 50 MB instead of a URL Telegram fetches only up to
 * 20 MB; {@link TelegramClient.call} has an example. {@link TelegramClient.downloadFile} fetches a
 * file a person sent the bot.
 *
 * It does not reuse `_post.ts` because Telegram differs where that helper is fixed: every answer,
 * an error included, is a JSON envelope whose `description` is the only useful error text, and
 * long polling needs a caller's `AbortSignal`.
 *
 * @module
 */

import { type Type, type } from "arktype"
import { createPostTransport, type PostClientOptions, type PostTransport } from "./_post.ts"
import { isRedirect } from "./_redirect.ts"
import { runWithRetry } from "@spy4x/platform/universal/async"
import {
  describeTransportError,
  isRequestTimeout,
  isTransientStatus,
  parseRetryAfterMs,
  releaseResponseBody,
  type RetryPolicy,
  type Sleeper,
} from "./retry.ts"
import { PayloadTooLargeError, readBoundedBody, readBoundedJson } from "@spy4x/net/bounded-body"

/** Where the Bot API lives unless a config names a local Bot API server. */
export const TELEGRAM_API_BASE_URL = `https://api.telegram.org`

/**
 * Default retry policy: 3 attempts, 1s doubling, at most 30s per wait (Telegram's `retry_after`
 * on a 429 is honoured up to that), 60s for the whole call, +/-20% jitter.
 *
 * A retry after a timeout can deliver a message twice, because Telegram has no idempotency key:
 * the first request may have arrived. Pass `retry: { maxAttempts: 1 }` where a duplicate is worse
 * than a lost message.
 */
export const TELEGRAM_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 3,
  baseDelayMs: 1_000,
  maxDelayMs: 30_000,
  totalBudgetMs: 60_000,
  jitterRatio: 0.2,
}

/** The bot to act as, for {@link TelegramClient}. */
export interface TelegramClientConfig {
  /** Bot token from BotFather, `<digits>:<letters>`. Never appears in a result or an error. */
  token: string
  /** A local Bot API server's base URL. Defaults to {@link TELEGRAM_API_BASE_URL}. */
  apiBaseUrl?: string
}

/** Transport overrides for {@link TelegramClient}; every field has a real default. */
export type TelegramClientOptions = PostClientOptions

/** Per-call overrides for {@link TelegramClient.call}. */
export interface TelegramCallOptions {
  /** Cancels the call, also while it waits to retry. An aborted call resolves with code `aborted`. */
  signal?: AbortSignal
  /** Timeout of each attempt, replacing the client's `requestTimeoutMs`. */
  timeoutMs?: number
  /** `false` sends one attempt only. */
  retry?: boolean
}

/** What {@link TelegramClient.downloadFile} accepts. */
export interface TelegramDownloadOptions extends TelegramCallOptions {
  /** Largest file accepted, in bytes. A positive finite number. */
  maxBytes: number
  /** MIME type of the returned `Blob`, which has none when this is left out. */
  type?: string
}

/** Why a call failed. Only {@link TelegramClient.downloadFile} fails with `too_large`. */
export type TelegramErrorCode =
  | "http_error"
  | "network_error"
  | "timeout"
  | "redirected"
  | "invalid_response"
  | "aborted"
  | "too_large"

/** Telegram accepted the call. */
export interface TelegramSuccess<T> {
  /** Always `true`. */
  ok: true
  /** The envelope's `result`, as Telegram sent it. */
  result: T
  /** Attempts it took, including the first. */
  attempts: number
}

/**
 * The call failed; `message` is Telegram's `description` when it sent one. A failed file download
 * gives only its status.
 */
export interface TelegramFailure {
  /** Always `false`. */
  ok: false
  /** Why the call failed. */
  code: TelegramErrorCode
  /** What went wrong, for a log. */
  message: string
  /** HTTP status of the answer that failed the call, when there was one. */
  status?: number
  /** Attempts it took, including the first. */
  attempts: number
}

/** What a {@link TelegramClient} call resolves with. It never rejects. */
export type TelegramResult<T> = TelegramSuccess<T> | TelegramFailure

/** A Telegram user or bot. */
export interface TelegramUser {
  /** The user's numeric id. */
  id: number
  /** Whether this is a bot. */
  is_bot: boolean
  /** The user's first name. */
  first_name: string
  /** The user's last name, when set. */
  last_name?: string
  /** The user's `@username`, without the `@`, when set. */
  username?: string
  /** The language of the user's app, such as `en`, when Telegram sends it. */
  language_code?: string
}

/** The chat a message belongs to. */
export interface TelegramChat {
  /** The chat's numeric id: `chat_id` for an answer. */
  id: number
  /** `private`, `group`, `supergroup` or `channel`. */
  type: string
  /** The name of a group or channel. */
  title?: string
  /** The chat's `@username`, without the `@`, when it has one. */
  username?: string
}

/** A voice note. `duration` and `mime_type` are the sender's word, so neither is a limit. */
export interface TelegramVoice {
  /** The id to pass to {@link TelegramClient.downloadFile}. */
  file_id: string
  /** The same for every bot and over time, but useless for a download. */
  file_unique_id: string
  /** Length in seconds. */
  duration: number
  /** MIME type, such as `audio/ogg`. */
  mime_type?: string
  /** Size in bytes. */
  file_size?: number
}

/** One size of a photo. */
export interface TelegramPhotoSize {
  /** The id to pass to {@link TelegramClient.downloadFile}. */
  file_id: string
  /** The same for every bot and over time, but useless for a download. */
  file_unique_id: string
  /** Width in pixels. */
  width: number
  /** Height in pixels. */
  height: number
  /** Size in bytes. */
  file_size?: number
}

/** A message, with the fields a bot routes on. */
export interface TelegramMessage {
  /** The message's id within its chat. */
  message_id: number
  /** When it was sent, in Unix seconds. */
  date: number
  /** The chat it was sent in. */
  chat: TelegramChat
  /** Who sent it; absent for a message in a channel. */
  from?: TelegramUser
  /** The message's text, when it has some. */
  text?: string
  /** The voice note, when the message is one. */
  voice?: TelegramVoice
  /** The photo in every size Telegram offers, when the message is one. */
  photo?: TelegramPhotoSize[]
  /** The text under a photo or another file. */
  caption?: string
  /** Shared by the messages of one album, which arrives as one message per photo. */
  media_group_id?: string
}

/** A press on an inline keyboard button. */
export interface TelegramCallbackQuery {
  /** The id to pass to `answerCallbackQuery`. */
  id: string
  /** Who pressed the button. */
  from: TelegramUser
  /** The message the button was on. Absent for a button on an inline-mode message. */
  message?: TelegramMessage
  /** The button's `callback_data`. */
  data?: string
}

/**
 * One update. Only the kinds a bot routes are typed; the rest of the object is kept as Telegram
 * sent it, so a caller can still read a kind this type does not name.
 */
export interface TelegramUpdate {
  /** The update's id, increasing; long polling asks for the ids after the last one. */
  update_id: number
  /** A new message. */
  message?: TelegramMessage
  /** A new version of a message the bot saw before. */
  edited_message?: TelegramMessage
  /** A press on an inline keyboard button. */
  callback_query?: TelegramCallbackQuery
}

/** One inline keyboard button: it sends `callback_data` back to the bot, or opens `url`. */
export interface TelegramInlineButton {
  /** The button's label. */
  text: string
  /** At most 64 bytes. */
  callback_data?: string
  /** The address the button opens. */
  url?: string
}

/** Buttons under a message, as rows. */
export interface TelegramInlineKeyboard {
  /** The rows of buttons, top to bottom. */
  inline_keyboard: TelegramInlineButton[][]
}

/** Parameters of `sendMessage`, named as in the Bot API. */
export interface TelegramSendMessage {
  /** The chat's id, or a channel's `@username`. */
  chat_id: number | string
  /** The message's text. */
  text: string
  /** How `text` is formatted; plain text when left out. */
  parse_mode?: `HTML` | `MarkdownV2`
  /** Buttons under the message. */
  reply_markup?: TelegramInlineKeyboard
  /** `true` delivers the message without a sound. */
  disable_notification?: boolean
  /** `is_disabled: true` shows no preview of a link in the text. */
  link_preview_options?: { is_disabled?: boolean }
}

/** Parameters of `editMessageText`, named as in the Bot API. */
export interface TelegramEditMessageText {
  /** The chat's id, or a channel's `@username`. */
  chat_id: number | string
  /** The message to change. */
  message_id: number
  /** The message's new text. */
  text: string
  /** How `text` is formatted; plain text when left out. */
  parse_mode?: `HTML` | `MarkdownV2`
  /** The message's new buttons. */
  reply_markup?: TelegramInlineKeyboard
}

/** Parameters of `answerCallbackQuery`, named as in the Bot API. */
export interface TelegramAnswerCallbackQuery {
  /** The press's `id`. */
  callback_query_id: string
  /** A toast for the person who pressed the button, at most 200 characters. */
  text?: string
  /** `true` shows `text` as an alert the person dismisses, not a toast. */
  show_alert?: boolean
}

/** Parameters of `setWebhook`, named as in the Bot API. */
export interface TelegramSetWebhook {
  /** The `https` address Telegram posts updates to. */
  url: string
  /** Sent back in `X-Telegram-Bot-Api-Secret-Token`; 1-256 of `A-Z a-z 0-9 _ -`. */
  secret_token?: string
  /** The update kinds to receive, such as `message`; Telegram's default when left out. */
  allowed_updates?: string[]
  /** `true` drops the updates waiting to be delivered. */
  drop_pending_updates?: boolean
}

/** One entry of the command menu. */
export interface TelegramBotCommand {
  /** 1-32 lower-case letters, digits and underscores, without the slash. */
  command: string
  /** What the command does, shown beside it in the menu. */
  description: string
}

const user = type({
  id: `number.integer`,
  is_bot: `boolean`,
  first_name: `string`,
  "last_name?": `string`,
  "username?": `string`,
  "language_code?": `string`,
})
const photoSize = type({
  file_id: `string`,
  file_unique_id: `string`,
  width: `number.integer`,
  height: `number.integer`,
  "file_size?": `number.integer`,
})
const message = type({
  message_id: `number.integer`,
  date: `number.integer`,
  chat: { id: `number.integer`, type: `string`, "title?": `string`, "username?": `string` },
  "from?": user,
  "text?": `string`,
  "voice?": {
    file_id: `string`,
    file_unique_id: `string`,
    duration: `number.integer`,
    "mime_type?": `string`,
    "file_size?": `number.integer`,
  },
  "photo?": photoSize.array(),
  "caption?": `string`,
  "media_group_id?": `string`,
})
const updateSchema: Type<TelegramUpdate> = type({
  update_id: `number.integer`,
  "message?": message,
  "edited_message?": message,
  "callback_query?": { id: `string`, from: user, "message?": message, "data?": `string` },
})

/**
 * Checks an untrusted value against {@link TelegramUpdate}.
 *
 * @returns The update, or `null` when the value is not one.
 */
export function parseTelegramUpdate(value: unknown): TelegramUpdate | null {
  const result = updateSchema(value)
  return result instanceof type.errors ? null : result
}

/** What `getFile` answers; both fields are optional in the Bot API. */
const fileAnswer = type({ "file_size?": `number.integer >= 0`, "file_path?": `string` })

const TOKEN_SHAPE = /^\d+:[A-Za-z0-9_-]+$/
const METHOD_SHAPE = /^[A-Za-z]+$/
/** A `getUpdates` answer holds at most 100 updates; this bounds a broken or hostile server. */
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024

type Attempt<T> =
  | TelegramSuccess<T>
  | (Omit<TelegramFailure, "attempts"> & {
    retryable: boolean
    retryAfterMs?: number
    /** Set when the call was aborted before this attempt sent anything: it is not counted. */
    unsent?: true
  })

/**
 * Calls the Telegram Bot API as one bot.
 *
 * ```ts
 * declare const token: string // the bot's token from BotFather
 * declare function report(code: TelegramErrorCode, message: string): void
 *
 * const telegram = new TelegramClient({ token })
 * const sent = await telegram.sendMessage({ chat_id: 42, text: `Hello` })
 * if (!sent.ok) report(sent.code, sent.message)
 * ```
 */
export class TelegramClient {
  readonly #baseUrl: string
  readonly #fileUrl: string
  readonly #tokenPattern: RegExp
  readonly #transport: PostTransport
  /** The caller's `sleep`, kept apart so a retry wait can still end early on an abort. */
  readonly #injectedSleep: Sleeper | undefined

  /**
   * Makes a client for the bot `config.token` names.
   *
   * @throws {TypeError} When the token or the base URL is malformed. The token is never quoted.
   */
  constructor(config: TelegramClientConfig, options: TelegramClientOptions = {}) {
    if (!TOKEN_SHAPE.test(config.token)) {
      throw new TypeError(`Telegram bot token is malformed; expected <digits>:<letters>`)
    }
    const apiBaseUrl = (config.apiBaseUrl ?? TELEGRAM_API_BASE_URL).replace(/\/+$/, ``)
    if (!URL.canParse(apiBaseUrl)) {
      throw new TypeError(`Telegram apiBaseUrl is not a URL`)
    }
    const [tokenId, tokenSecret] = config.token.split(`:`)
    this.#tokenPattern = new RegExp(`${tokenId}(?::|%3[Aa]|%253[Aa])${tokenSecret}`, `g`)
    this.#baseUrl = `${apiBaseUrl}/bot${config.token}`
    this.#fileUrl = `${apiBaseUrl}/file/bot${config.token}`
    this.#transport = createPostTransport(TELEGRAM_RETRY_POLICY, options)
    this.#injectedSleep = options.sleep
  }

  /**
   * Calls any Bot API method. The typed methods below cover the daily ones; this is for the rest.
   * `result` is not validated: it is typed as `T` on the caller's word.
   *
   * `params` goes as JSON, unless a top-level value is a `Blob` (a `File` included): then the call
   * uploads it as `multipart/form-data`. Each `Blob` becomes a file part, a string goes as it is, a
   * number or boolean as its text, an object or array as JSON, and an `undefined` or `null` value
   * is left out. A retry sends the whole file again. A `Blob` nested inside an object is not
   * supported. Telegram takes an uploaded file up to 50 MB (10 MB for a photo), but fetches a file
   * given by URL only up to 20 MB.
   *
   * ```ts
   * declare const telegram: TelegramClient
   * declare const short: Uint8Array<ArrayBuffer> // the video's bytes
   *
   * await telegram.call(`sendVideo`, {
   *   chat_id: `@channel`,
   *   video: new File([short], `short.mp4`, { type: `video/mp4` }),
   *   caption: `New Short`,
   * }, { timeoutMs: 120_000 }) // the default attempt timeout is too short for a large file
   * ```
   */
  async call<T>(
    method: string,
    params: object = {},
    options: TelegramCallOptions = {},
  ): Promise<TelegramResult<T>> {
    if (!METHOD_SHAPE.test(method)) {
      return {
        ok: false,
        code: `invalid_response`,
        message: `${JSON.stringify(method.slice(0, 64))} is not a Bot API method name`,
        attempts: 0,
      }
    }
    let body: string | FormData
    try {
      body = requestBody(params)
    } catch {
      return {
        ok: false,
        code: "invalid_response",
        message: "Telegram call parameters could not be serialized",
        attempts: 0,
      }
    }
    return await this.#withRetry(
      options,
      (timeoutMs) => this.#callOnce<T>(method, body, timeoutMs, options.signal),
    )
  }

  /**
   * Downloads a file a person sent the bot, such as a voice note or one size of a photo: `getFile`
   * for its path, then the file itself. Like {@link TelegramClient.call}, it never rejects.
   *
   * ```ts
   * declare const telegram: TelegramClient
   * declare const voice: TelegramVoice // `ctx.update.message.voice`
   *
   * const file = await telegram.downloadFile(voice.file_id, {
   *   maxBytes: 5_000_000,
   *   type: `audio/ogg`,
   *   timeoutMs: 30_000, // the default attempt timeout is short for a large file
   * })
   * if (file.ok) file.result // a Blob
   * ```
   *
   * - **Size.** `too_large` when the size `getFile` declares is over `maxBytes`, and nothing is
   *   downloaded; also when more than `maxBytes` arrive, because the declared size is optional. It
   *   is not retried. The file is held in memory; while it is read and copied, that takes up to
   *   about twice `maxBytes`. Telegram itself lets a bot download up to 20 MB and refuses a larger
   *   file as `http_error`.
   * - **Attempts.** One attempt is both requests, within one `timeoutMs`. A retry keeps the path
   *   `getFile` gave and repeats only the download. One retry policy covers both requests, so no
   *   attempt starts after its total budget.
   * - **Errors.** A bad `maxBytes` or `timeoutMs` is `invalid_response` with 0 attempts, and
   *   nothing is sent. A `getFile` answer without a path that is safe to add to the address is
   *   `invalid_response` too, and nothing is downloaded. The file's address holds the token, so a
   *   failed download gives its status and never the server's words.
   * - **Local mode.** A Bot API server started with `--local` answers with a path on its own disk,
   *   which is refused: that mode is not supported.
   */
  async downloadFile(
    fileId: string,
    options: TelegramDownloadOptions,
  ): Promise<TelegramResult<Blob>> {
    const { maxBytes, signal } = options
    if (!(maxBytes > 0 && maxBytes < Infinity)) {
      return {
        ok: false,
        code: `invalid_response`,
        message: `maxBytes must be a positive finite number`,
        attempts: 0,
      }
    }
    const clock = this.#transport.clock
    const body = requestBody({ file_id: fileId })
    let path: string | undefined
    return await this.#withRetry<Blob>(options, async (attemptMs) => {
      const startedAt = clock()
      const asks = path === undefined
      if (path === undefined) {
        const answer = await this.#callOnce<unknown>(`getFile`, body, attemptMs, signal)
        if (!answer.ok) return answer
        const file = readFilePath(answer.result, maxBytes)
        if (typeof file !== `string`) return file
        path = file
      }
      const download = await this.#once(
        `${this.#fileUrl}/${path}`,
        {},
        Math.max(attemptMs - (clock() - startedAt), 0),
        signal,
        (response) => readFile(response, maxBytes, options.type),
      )
      // An abort before the download still leaves an attempt that sent `getFile`.
      return asks && !download.ok ? { ...download, unsent: undefined } : download
    })
  }

  /** Runs `attempt` under the retry policy, handing it the time one attempt may take. */
  async #withRetry<T>(
    options: TelegramCallOptions,
    attempt: (timeoutMs: number) => Promise<Attempt<T>>,
  ): Promise<TelegramResult<T>> {
    const transport = this.#transport
    // `AbortSignal.timeout` throws on a timeout outside this range.
    const chosenTimeout = options.timeoutMs ?? transport.requestTimeoutMs
    if (!(chosenTimeout >= 0 && chosenTimeout < 2 ** 53)) {
      const option = options.timeoutMs !== undefined ? "timeoutMs" : "requestTimeoutMs"
      return {
        ok: false,
        code: `invalid_response`,
        message: `${option} must be between 0 and ${2 ** 53 - 1}`,
        attempts: 0,
      }
    }
    const policy = options.retry === false
      ? { ...transport.policy, maxAttempts: 1 }
      : transport.policy
    const signal = options.signal
    const run = await runWithRetry<Attempt<T>>({
      policy,
      // An abort cuts the wait; the next attempt then sees it and ends the call as `aborted`.
      sleep: signal ? (ms) => abortableSleep(ms, signal, this.#injectedSleep) : transport.sleep,
      clock: transport.clock,
      backoff: transport.backoff,
      attempt: async (_attempt, remainingBudgetMs) => {
        const timeoutMs = options.timeoutMs ??
          Math.max(Math.min(transport.requestTimeoutMs, remainingBudgetMs), 0)
        const value = await attempt(timeoutMs)
        return {
          failed: !value.ok && value.retryable,
          retryAfterMs: value.ok ? undefined : value.retryAfterMs,
          value,
        }
      },
    })
    if (run.result.ok) {
      return { ...run.result, attempts: run.attempts }
    }
    const { code, message, status, unsent } = run.result
    return {
      ok: false,
      code,
      message: message.replace(this.#tokenPattern, `[redacted]`),
      status,
      attempts: run.attempts - (unsent ? 1 : 0),
    }
  }

  /** The bot itself; a cheap way to check the token works. */
  getMe(): Promise<TelegramResult<TelegramUser>> {
    return this.call(`getMe`)
  }

  /** Sends a text message. */
  sendMessage(params: TelegramSendMessage): Promise<TelegramResult<TelegramMessage>> {
    return this.call(`sendMessage`, params)
  }

  /** Replaces a message's text and, optionally, its buttons. */
  editMessageText(params: TelegramEditMessageText): Promise<TelegramResult<TelegramMessage>> {
    return this.call(`editMessageText`, params)
  }

  /** Deletes a message. */
  deleteMessage(
    params: { chat_id: number | string; message_id: number },
  ): Promise<TelegramResult<true>> {
    return this.call<true>(`deleteMessage`, params)
  }

  /** Stops the button's spinner, with an optional toast. Telegram expects it for every press. */
  answerCallbackQuery(params: TelegramAnswerCallbackQuery): Promise<TelegramResult<true>> {
    return this.call(`answerCallbackQuery`, params)
  }

  /** Points Telegram at a webhook URL. */
  setWebhook(params: TelegramSetWebhook): Promise<TelegramResult<true>> {
    return this.call(`setWebhook`, params)
  }

  /** Removes the webhook, which long polling needs first. */
  deleteWebhook(params: { drop_pending_updates?: boolean } = {}): Promise<TelegramResult<true>> {
    return this.call(`deleteWebhook`, params)
  }

  /** Sets the command menu people see next to the message field. */
  setMyCommands(params: { commands: TelegramBotCommand[] }): Promise<TelegramResult<true>> {
    return this.call(`setMyCommands`, params)
  }

  /** One request to a Bot API method. */
  #callOnce<T>(
    method: string,
    body: string | FormData,
    timeoutMs: number,
    callerSignal: AbortSignal | undefined,
  ): Promise<Attempt<T>> {
    const init: RequestInit = {
      method: `POST`,
      // A form gets its multipart content type, with the boundary, from `fetch` itself.
      headers: typeof body === `string` ? { "content-type": `application/json` } : undefined,
      body,
    }
    return this.#once(`${this.#baseUrl}/${method}`, init, timeoutMs, callerSignal, readEnvelope<T>)
  }

  /** One HTTP request, whose answer `read` turns into a result. */
  async #once<T>(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    callerSignal: AbortSignal | undefined,
    read: (response: Response) => Promise<Attempt<T>>,
  ): Promise<Attempt<T>> {
    if (callerSignal?.aborted) {
      return { ok: false, code: `aborted`, message: `call aborted`, retryable: false, unsent: true }
    }
    const timeout = AbortSignal.timeout(timeoutMs)
    try {
      const response = await this.#transport.fetcher(url, {
        ...init,
        // A redirect would carry the token in the path to wherever `Location` points.
        redirect: `manual`,
        signal: callerSignal ? AbortSignal.any([timeout, callerSignal]) : timeout,
      })
      if (isRedirect(response)) {
        await releaseResponseBody(response).catch(() => undefined)
        return {
          ok: false,
          code: `redirected`,
          message: `Telegram answered with a redirect (${response.status})`,
          status: response.status,
          retryable: false,
        }
      }
      return await read(response)
    } catch (cause) {
      if (callerSignal?.aborted) {
        return { ok: false, code: `aborted`, message: `call aborted`, retryable: false }
      }
      if (isRequestTimeout(cause)) {
        return {
          ok: false,
          code: `timeout`,
          message: `Telegram request timed out after ${timeoutMs}ms`,
          retryable: true,
        }
      }
      // `fetch` puts the URL, and so the token, in its error text.
      return {
        ok: false,
        code: `network_error`,
        message: describeTransportError(cause),
        retryable: true,
      }
    }
  }
}

/**
 * Waits `ms`, or less when `signal` aborts first, and leaves no timer or listener behind.
 * An injected wait that fails before abort rejects so the retry loop keeps the last response.
 * Shared with the bot's polling loop, and not exported from the package.
 */
export function abortableSleep(ms: number, signal: AbortSignal, wait?: Sleeper): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve()
    const cleanup = () => {
      clearTimeout(timer)
      signal.removeEventListener(`abort`, done)
    }
    const done = () => {
      cleanup()
      resolve()
    }
    signal.addEventListener(`abort`, done, { once: true })
    const timer = wait ? undefined : setTimeout(done, ms)
    if (wait) {
      Promise.resolve().then(() => wait(ms)).then(done, (error) => {
        cleanup()
        reject(error)
      })
    }
  })
}

/**
 * The body of a call: JSON, or a form when a top-level value is a `Blob`, which only a form can
 * carry. A `FormData` body can be sent again, so a retry resends the whole file.
 */
function requestBody(params: object): string | FormData {
  const entries = Object.entries(params)
  if (!entries.some(([, value]) => value instanceof Blob)) return JSON.stringify(params)
  const form = new FormData()
  for (const [key, value] of entries) {
    if (value === undefined || value === null) continue
    if (value instanceof Blob) form.append(key, value)
    else if (typeof value === `object`) form.append(key, JSON.stringify(value))
    else form.append(key, String(value))
  }
  return form
}

const tooLarge = (maxBytes: number): Attempt<never> => ({
  ok: false,
  code: `too_large`,
  message: `the file is over ${maxBytes} bytes`,
  retryable: false,
})

/**
 * The path in a `getFile` answer, or why it cannot be downloaded. The path goes into an address
 * that holds the token, so anything that could lead that address elsewhere is refused: an empty,
 * `.` or `..` segment (so an absolute path too), and a character a URL gives a meaning to or drops.
 */
function readFilePath(value: unknown, maxBytes: number): string | Attempt<never> {
  const file = fileAnswer(value)
  if (!(file instanceof type.errors)) {
    if (file.file_size !== undefined && file.file_size > maxBytes) return tooLarge(maxBytes)
    const path = file.file_path ?? ``
    const safe = !/[\\:?#%\s\p{Cc}]/u.test(path) &&
      path.split(`/`).every((segment) => ![``, `.`, `..`].includes(segment))
    if (safe) return path
  }
  return {
    ok: false,
    code: `invalid_response`,
    message: `Telegram's getFile answer has no usable file path`,
    retryable: false,
  }
}

/** Reads a file under `maxBytes`. The server's words can hold the address, so none are kept. */
async function readFile(
  response: Response,
  maxBytes: number,
  mimeType: string | undefined,
): Promise<Attempt<Blob>> {
  if (!response.ok) {
    const message = `Telegram answered ${response.status} to the file download`
    if (!isTransientStatus(response.status)) {
      await releaseResponseBody(response).catch(() => undefined)
      return { ok: false, code: `http_error`, message, status: response.status, retryable: false }
    }
    const envelope = await readEnvelope<Blob>(response)
    return envelope.ok
      ? { ok: false, code: `http_error`, message, status: response.status, retryable: true }
      : { ...envelope, message }
  }
  try {
    // No stall limit: the request's own timeout covers the body too.
    const bytes = await readBoundedBody(response, { maxBytes, timeoutMs: 0 })
    const result = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mimeType })
    return { ok: true, result, attempts: 0 }
  } catch (cause) {
    if (cause instanceof PayloadTooLargeError) return tooLarge(maxBytes)
    throw cause
  }
}

/** Reads Telegram's `{ ok, result }` or `{ ok, error_code, description, parameters }` envelope. */
async function readEnvelope<T>(response: Response): Promise<Attempt<T>> {
  const retryable = isTransientStatus(response.status)
  let payload: unknown
  try {
    payload = await readBoundedJson(response, { maxBytes: MAX_RESPONSE_BYTES })
  } catch (cause) {
    // A timeout or an abort while the body streams in is the attempt's, not a bad answer.
    if (cause instanceof Error && (cause.name === `TimeoutError` || cause.name === `AbortError`)) {
      throw cause
    }
    await releaseResponseBody(response).catch(() => undefined)
    return {
      ok: false,
      code: response.ok ? `invalid_response` : `http_error`,
      message: `${response.status} ${response.statusText}`.trim(),
      status: response.status,
      retryable,
      retryAfterMs: parseRetryAfterMs(response.headers.get(`Retry-After`)),
    }
  }
  const envelope = (typeof payload === `object` && payload !== null ? payload : {}) as {
    ok?: unknown
    result?: unknown
    description?: unknown
    parameters?: { retry_after?: unknown }
  }
  if (response.ok && envelope.ok === true && `result` in envelope) {
    return { ok: true, result: envelope.result as T, attempts: 0 }
  }
  const retryAfter = envelope.parameters?.retry_after
  return {
    ok: false,
    code: response.ok ? `invalid_response` : `http_error`,
    message: typeof envelope.description === `string`
      ? envelope.description
      : `${response.status} ${response.statusText}`.trim(),
    status: response.status,
    retryable,
    retryAfterMs: typeof retryAfter === `number` && Number.isFinite(retryAfter * 1000) &&
        retryAfter >= 0
      ? retryAfter * 1000
      : parseRetryAfterMs(response.headers.get(`Retry-After`)),
  }
}
