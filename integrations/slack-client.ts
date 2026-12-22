/**
 * Slack Web API client for an app installed with OAuth v2: the install address, the code
 * exchange, and the bot token's calls. Built on `_json-request.ts`, so it shares the package's
 * redirect refusal, byte caps, secret redaction, `429` handling and the rule that a call which is
 * not idempotent is never sent again after a `5xx` or a lost answer.
 *
 * @module
 */

import { type } from "arktype"
import {
  cleanText,
  createJsonTransport,
  type JsonClientOptions,
  type JsonOutcome,
  sendJson,
  TOKEN_SHAPE,
  webUrl,
} from "./_json-request.ts"
import type { PostTransport } from "./_post.ts"
import type { Clock } from "./retry.ts"

/** Where every Web API method lives: `https://slack.com/api/<method>`. */
export const SLACK_API_BASE_URL = "https://slack.com/api"

const AUTHORIZE = "https://slack.com/oauth/v2/authorize"
const MAX_BYTES = 5 * 1024 * 1024
const SCOPE = /^[A-Za-z0-9_:.-]+$/
const METHOD = /^[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z][A-Za-z0-9]*)+$/

/** Options for {@link slackInstallUrl}. */
export interface SlackInstallUrlOptions {
  /** The app's Client ID, from "Basic Information". */
  clientId: string
  /** Bot scopes, such as `chat:write`. */
  scopes: readonly string[]
  /** One of the app's Redirect URLs; Slack requires `https`. */
  redirectUri: string
  /** A hard-to-guess value the app keeps and compares with the callback's `state`. */
  state: string
  /** User scopes, for a user token next to the bot token. */
  userScopes?: readonly string[]
}

/** Transport overrides for {@link SlackClient}; every field has a real default. */
export interface SlackClientOptions extends JsonClientOptions {
  /** Millisecond time source for the retry budget; `Date.now` by default. */
  clock?: Clock
}

/** Options for {@link SlackClient.oauthV2Access}. */
export interface SlackOAuthV2AccessOptions extends SlackClientOptions {
  /** The app's Client ID. */
  clientId: string
  /** The app's Client Secret. Never appears in a result. */
  clientSecret: string
  /** The `code` from the callback; it works once. Never appears in a result. */
  code: string
  /** The same `redirectUri` the install address used. */
  redirectUri: string
}

/** The bot token to act as, for {@link SlackClient}. */
export interface SlackClientConfig {
  /** A bot token, `xoxb-…`. Never appears in a result. */
  token: string
}

/** Slack accepted the call. */
export interface SlackSuccess<T> {
  /** Always `true`. */
  ok: true
  /** Slack's answer as sent, its `ok: true` included. */
  result: T
}

/**
 * The call failed. `code` is Slack's own `error` (`invalid_auth`, `channel_not_found`, …) when it
 * answered `ok: false`; otherwise `http_error` (a non-2xx status or a redirect), `request_failed`
 * (no answer, a timeout, or an answer that could not be read), `invalid_response` (an answer
 * without the fields the method promises) or `invalid_options` (nothing was sent).
 */
export interface SlackFailure {
  /** Always `false`. */
  ok: false
  /** Why the call failed. */
  code: string
  /** What went wrong, for a log; never a token, secret or code. */
  message: string
  /** HTTP status, when Slack answered. */
  status?: number
}

/** What every {@link SlackClient} call resolves with. It never rejects. */
export type SlackResult<T> = SlackSuccess<T> | SlackFailure

/** `oauth.v2.access` for a bot install. */
export interface SlackOAuthV2Access {
  /** Always `true`. */
  ok: true
  /** The bot token, `xoxb-…`. Store it encrypted. */
  access_token: string
  /** Always `bot`. */
  token_type: "bot"
  /** Granted bot scopes, comma-separated. */
  scope: string
  /** The bot user's id. */
  bot_user_id: string
  /** The app's id. */
  app_id: string
  /** The workspace; `null` for an install on a whole Enterprise Grid organization. */
  team: { id: string; name?: string } | null
  /** The Enterprise Grid organization, when there is one. */
  enterprise?: { id: string; name?: string } | null
  /** Whether the app was installed on a whole organization. */
  is_enterprise_install?: boolean
  /** With token rotation on: seconds until `access_token` expires. */
  expires_in?: number
  /** With token rotation on: trades for a new `access_token`. Store it encrypted. */
  refresh_token?: string
  /** The installing person, and their token when `userScopes` were asked for. */
  authed_user?: { id: string; scope?: string; access_token?: string; token_type?: string }
}

/** Parameters of `chat.postMessage`, named as in Slack's docs. */
export interface SlackPostMessage {
  /** Channel id, such as `C123ABC456`. */
  channel: string
  /** The message, or the fallback text for notifications when `blocks` are set. */
  text?: string
  /** Block Kit blocks. */
  blocks?: unknown[]
  /** Posts as a reply in this thread. */
  thread_ts?: string
  /** Any other documented parameter. */
  [parameter: string]: unknown
}

/** `chat.postMessage`'s answer. */
export interface SlackPostedMessage {
  /** Always `true`. */
  ok: true
  /** Where it was posted. */
  channel: string
  /** The message's id within the channel: `chat.update` takes it. */
  ts: string
  /** The message as Slack stored it. */
  message?: Record<string, unknown>
}

/** Parameters of `chat.update`, named as in Slack's docs. */
export interface SlackUpdateMessage {
  /** The channel holding the message. */
  channel: string
  /** The message's `ts`. */
  ts: string
  /** The new text. */
  text?: string
  /** The new Block Kit blocks. */
  blocks?: unknown[]
  /** Any other documented parameter. */
  [parameter: string]: unknown
}

/** `chat.update`'s answer. */
export interface SlackUpdatedMessage {
  /** Always `true`. */
  ok: true
  /** The channel holding the message. */
  channel: string
  /** The message's `ts`. */
  ts: string
  /** The new text. */
  text?: string
}

/** Parameters of `conversations.list`, named as in Slack's docs. */
export interface SlackConversationsListParams {
  /** `response_metadata.next_cursor` of the previous page. */
  cursor?: string
  /** Page size; Slack suggests at most 200. */
  limit?: number
  /** Comma-separated: `public_channel`, `private_channel`, `mpim`, `im`. */
  types?: string
  /** Leaves archived channels out. */
  exclude_archived?: boolean
  /** The workspace, for an org-wide token. */
  team_id?: string
}

/** One conversation, with the fields a channel picker needs. */
export interface SlackConversation {
  /** Channel id. */
  id: string
  /** Channel name, without `#`. */
  name?: string
  /** Whether it is private. */
  is_private?: boolean
  /** Whether it is archived. */
  is_archived?: boolean
  /** Whether the bot is in it. */
  is_member?: boolean
  /** Everything else Slack sent. */
  [field: string]: unknown
}

/** `conversations.list`'s answer. */
export interface SlackConversationsList {
  /** Always `true`. */
  ok: true
  /** This page. */
  channels: SlackConversation[]
  /** `next_cursor` is the next page's cursor, or `""` after the last page. */
  response_metadata?: { next_cursor?: string }
}

/** `auth.revoke`'s answer. */
export interface SlackRevoked {
  /** Always `true`. */
  ok: true
  /** Whether the token was revoked; `false` in test mode. */
  revoked: boolean
}

/** `auth.test`'s answer. */
export interface SlackAuthTest {
  /** Always `true`. */
  ok: true
  /** The workspace's address. */
  url: string
  /** The workspace's name. */
  team: string
  /** The bot user's name. */
  user: string
  /** The workspace's id. */
  team_id: string
  /** The bot user's id. */
  user_id: string
  /** The bot's id. */
  bot_id?: string
  /** The Enterprise Grid organization's id, when there is one. */
  enterprise_id?: string
}

/** How one call is sent. */
interface Send {
  service: string
  method: string
  headers: Headers
  body: string
  idempotent: boolean
  secrets: readonly string[]
  /** Checks a success answer's fields; an unchecked call passes `null`. */
  check: ((body: unknown) => boolean) | null
  /** Appended to the message of a failure after which the call may have taken effect. */
  uncertain?: string
}

const Envelope = type({ ok: "boolean", "error?": "string" })
const Named = type({ id: "string > 0", "name?": "string" })
const OAuthAnswer = type({
  access_token: "string > 0",
  token_type: "'bot'",
  scope: "string",
  bot_user_id: "string > 0",
  app_id: "string > 0",
  team: Named.or("null"),
})
const PostedAnswer = type({ channel: "string > 0", ts: "string > 0" })
const ListAnswer = type({ channels: type({ id: "string > 0" }).array() })
const RevokedAnswer = type({ revoked: "boolean" })
const AuthTestAnswer = type({ team_id: "string > 0", user_id: "string > 0" })

const accepts = (checker: (body: unknown) => unknown) => (body: unknown) =>
  !(checker(body) instanceof type.errors)

const invalidOptions = (message: string): SlackFailure => ({
  ok: false,
  code: "invalid_options",
  message: `invalid options: ${message}`,
})

/**
 * Slack's form encoding: strings as they are, objects as JSON text, `undefined` and `null` left
 * out.
 */
const formBody = (params: Record<string, unknown>): string => {
  const form = new URLSearchParams()
  for (const [name, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue
    form.set(name, typeof value === "object" ? JSON.stringify(value) : String(value))
  }
  return form.toString()
}

const toFailure = (outcome: Extract<JsonOutcome, { ok: false }>, send: Send): SlackFailure => {
  const message = outcome.uncertain && send.uncertain !== undefined
    ? `${outcome.message}; ${send.uncertain}`
    : outcome.message
  return {
    ok: false,
    code: outcome.status === undefined ? "request_failed" : "http_error",
    message,
    ...(outcome.status === undefined ? {} : { status: outcome.status }),
  }
}

/** Sends one call and reads Slack's `{ ok, error }` envelope. Never throws. */
const send = async <T>(transport: PostTransport, call: Send): Promise<SlackResult<T>> => {
  const outcome = await sendJson(transport, {
    service: call.service,
    method: "POST",
    url: `${SLACK_API_BASE_URL}/${call.method}`,
    headers: call.headers,
    body: call.body,
    maxBytes: MAX_BYTES,
    idempotent: call.idempotent,
    secrets: call.secrets,
  })
  if (!outcome.ok) return toFailure(outcome, call)
  const invalid = (detail: string): SlackFailure => ({
    ok: false,
    code: "invalid_response",
    message: `slack ${call.method} answer ${detail}`,
    status: outcome.status,
  })
  const envelope = Envelope(outcome.body)
  if (envelope instanceof type.errors) return invalid("is not a Slack envelope")
  if (!envelope.ok) {
    // Slack answers most failures with HTTP 200 and `ok: false`.
    const code = cleanText(envelope.error ?? "", call.secrets)
    if (code === "") return invalid("has ok:false and no error")
    return {
      ok: false,
      code,
      message: `slack ${call.method} failed: ${code}`,
      status: outcome.status,
    }
  }
  if (call.check !== null && !call.check(outcome.body)) {
    return invalid("misses fields the method promises")
  }
  return { ok: true, result: outcome.body as T }
}

const checkString = (value: unknown, name: string): string | undefined =>
  typeof value === "string" && TOKEN_SHAPE.test(value)
    ? undefined
    : `${name} must be a non-empty string without spaces`

const checkScopes = (scopes: unknown, name: string): string | undefined =>
  Array.isArray(scopes) && scopes.length > 0 &&
    scopes.every((scope) => typeof scope === "string" && SCOPE.test(scope))
    ? undefined
    : `${name} must be a non-empty list of scope names`

const checkRedirect = (value: unknown): string | undefined =>
  webUrl(value)?.protocol === "https:" ? undefined : "redirectUri must be an https URL"

/**
 * Builds the "Add to Slack" address that asks a workspace to install the app with `scopes`.
 * Throws a `TypeError` on an unusable argument, since a wrong install address is a programming
 * error.
 *
 * @example
 * ```ts
 * declare const state: string
 *
 * const href = slackInstallUrl({
 *   clientId: "2141029472.691202649728",
 *   scopes: ["chat:write", "channels:read"],
 *   redirectUri: "https://app.example.com/slack/oauth",
 *   state,
 * })
 * ```
 */
export const slackInstallUrl = (options: SlackInstallUrlOptions): string => {
  const problem = checkString(options?.clientId, "clientId") ??
    checkString(options?.state, "state") ??
    checkRedirect(options?.redirectUri) ??
    checkScopes(options?.scopes, "scopes") ??
    (options.userScopes === undefined ? undefined : checkScopes(options.userScopes, "userScopes"))
  if (problem !== undefined) throw new TypeError(`invalid options: ${problem}`)
  const params = new URLSearchParams({
    client_id: options.clientId,
    scope: options.scopes.join(","),
  })
  if (options.userScopes !== undefined) params.set("user_scope", options.userScopes.join(","))
  params.set("redirect_uri", options.redirectUri)
  params.set("state", options.state)
  return `${AUTHORIZE}?${params}`
}

/**
 * Slack Web API client acting as one bot. Every call is a `POST` with the token in an
 * `Authorization: Bearer` header, resolves with a {@link SlackResult} and never rejects.
 */
export class SlackClient {
  readonly #token: string
  readonly #transport: PostTransport | string

  /**
   * Makes a client for one bot token. A bad timeout or clock is reported by every call as
   * `invalid_options` rather than thrown here.
   *
   * @throws {TypeError} When `token` is not printable ASCII without spaces.
   */
  constructor(config: SlackClientConfig, options: SlackClientOptions = {}) {
    if (typeof config?.token !== "string" || !TOKEN_SHAPE.test(config.token)) {
      throw new TypeError("Slack bot token is malformed")
    }
    this.#token = config.token
    // A bad timeout or clock becomes an `invalid_options` failure on every call.
    this.#transport = createJsonTransport(options)
  }

  /**
   * Trades the install callback's `code` for the bot token (`oauth.v2.access`). The client id
   * and secret go in an HTTP Basic header, as Slack recommends. Sent once, retried only on
   * `429`: a code works a single time. An answer without a bot token (an install that asked for
   * user scopes only) is `invalid_response`.
   */
  static oauthV2Access(
    options: SlackOAuthV2AccessOptions,
  ): Promise<SlackResult<SlackOAuthV2Access>> {
    if (typeof options !== "object" || options === null) {
      return Promise.resolve(invalidOptions("expected an options object"))
    }
    const problem = checkString(options.clientId, "clientId") ??
      checkString(options.clientSecret, "clientSecret") ??
      checkString(options.code, "code") ??
      checkRedirect(options.redirectUri)
    if (problem !== undefined) return Promise.resolve(invalidOptions(problem))
    const transport = createJsonTransport(options)
    if (typeof transport === "string") {
      return Promise.resolve(invalidOptions(transport.replace(/^.*?: /, "")))
    }
    // RFC 6749 §2.3.1: each part is form-encoded before the Basic encoding.
    const encode = (part: string) => new URLSearchParams({ s: part }).toString().slice(2)
    const basic = btoa(`${encode(options.clientId)}:${encode(options.clientSecret)}`)
    return send<SlackOAuthV2Access>(transport, {
      service: "slack",
      method: "oauth.v2.access",
      headers: new Headers({
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
      }),
      body: formBody({ code: options.code, redirect_uri: options.redirectUri }),
      idempotent: false,
      secrets: [options.clientSecret, options.code, basic],
      check: (body) => {
        const answer = OAuthAnswer(body)
        return !(answer instanceof type.errors) && TOKEN_SHAPE.test(answer.access_token)
      },
    })
  }

  /**
   * Calls any Web API method, form-encoded: strings as they are, objects and arrays as JSON
   * text, `undefined` and `null` left out. `result` is not checked beyond `ok`: it is typed as
   * `T` on the caller's word. Treated as not idempotent: never sent again after a `5xx` or a lost
   * answer.
   */
  call<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<SlackResult<T>> {
    return this.#send<T>(method, formBody(params), { json: false, idempotent: false, check: null })
  }

  /**
   * Posts a message (`chat.postMessage`), sent as JSON. Not idempotent: after a `5xx`, a timeout
   * or a dropped connection it is not sent again, and the failure says it may have been posted.
   */
  chatPostMessage(params: SlackPostMessage): Promise<SlackResult<SlackPostedMessage>> {
    return this.#send("chat.postMessage", JSON.stringify(params), {
      json: true,
      idempotent: false,
      check: accepts(PostedAnswer),
      uncertain: "the message may have been posted, so it was not sent again",
    })
  }

  /** Replaces a message's text or blocks (`chat.update`), sent as JSON. Safe to repeat. */
  chatUpdate(params: SlackUpdateMessage): Promise<SlackResult<SlackUpdatedMessage>> {
    return this.#send("chat.update", JSON.stringify(params), {
      json: true,
      idempotent: true,
      check: accepts(PostedAnswer),
    })
  }

  /**
   * Lists one page of conversations (`conversations.list`), form-encoded as the method requires.
   * Pass `response_metadata.next_cursor` as `cursor` for the next page; `""` means the last.
   */
  conversationsList(
    params: SlackConversationsListParams = {},
  ): Promise<SlackResult<SlackConversationsList>> {
    return this.#send("conversations.list", formBody({ ...params }), {
      json: false,
      idempotent: true,
      check: accepts(ListAnswer),
    })
  }

  /**
   * Revokes this client's token (`auth.revoke`), form-encoded as the method requires. `test:
   * true` checks without revoking. Not sent again after a lost answer, since a second attempt
   * would fail on the revoked token.
   */
  authRevoke(params: { test?: boolean } = {}): Promise<SlackResult<SlackRevoked>> {
    return this.#send("auth.revoke", formBody({ ...params }), {
      json: false,
      idempotent: false,
      check: accepts(RevokedAnswer),
    })
  }

  /** Reads who the token belongs to (`auth.test`). */
  authTest(): Promise<SlackResult<SlackAuthTest>> {
    return this.#send("auth.test", "", {
      json: false,
      idempotent: true,
      check: accepts(AuthTestAnswer),
    })
  }

  #send<T>(
    method: string,
    body: string,
    how: Pick<Send, "idempotent" | "check" | "uncertain"> & { json: boolean },
  ): Promise<SlackResult<T>> {
    if (typeof this.#transport === "string") {
      return Promise.resolve(invalidOptions(this.#transport.replace(/^.*?: /, "")))
    }
    if (typeof method !== "string" || !METHOD.test(method)) {
      return Promise.resolve(invalidOptions("method must be a Slack method name like chat.update"))
    }
    return send<T>(this.#transport, {
      service: "slack",
      method,
      headers: new Headers({
        Authorization: `Bearer ${this.#token}`,
        "Content-Type": how.json
          ? "application/json; charset=utf-8"
          : "application/x-www-form-urlencoded",
      }),
      body,
      idempotent: how.idempotent,
      secrets: [this.#token],
      check: how.check,
      ...(how.uncertain === undefined ? {} : { uncertain: how.uncertain }),
    })
  }
}
