/**
 * YouTube: sign the channel owner in once through Google, keep the access token fresh and read
 * which channel signed in.
 *
 * The flow is Google's OAuth 2.0 for web server apps
 * (https://developers.google.com/identity/protocols/oauth2/web-server). Uploads, captions,
 * thumbnails and analytics are not here yet; the default scopes already cover them, so the owner
 * signs in once.
 *
 * - **`youtubeAuthorizeUrl({ clientId, redirectUri, state, scopes? })`** builds Google's consent
 *   address with `access_type=offline` and `prompt=consent`, so Google sends a refresh token every
 *   time. {@link YOUTUBE_DEFAULT_SCOPES} by default. It is pure and throws a `TypeError` on a bad
 *   argument.
 * - **`exchangeYoutubeCode({ clientId, clientSecret, redirectUri, code, … })`** trades the code
 *   Google sends back for `{ refreshToken, accessToken, expiresAt }`, the time as an ISO string.
 *   Check the `state` the callback carries before calling it. An answer without a refresh token
 *   fails: the error says to remove the app's access in the Google account and sign in again.
 * - **`refreshYoutubeAccessToken({ clientId, clientSecret, refreshToken, … })`** answers a new
 *   `{ accessToken, expiresAt }`. A failure carries `code`: `"invalid_grant"` when Google no longer
 *   accepts the refresh token, so the owner must sign in again, and `"failed"` otherwise.
 * - **`readYoutubeChannel({ accessToken, … })`** reads the signed-in owner's channel and answers
 *   `{ id, title, url }`. A Google account without a channel is a failure.
 * - **"Testing" apps.** Google gives an app whose consent screen is external and still in
 *   "Testing" a refresh token that expires in 7 days; publish the app to keep it longer. A token
 *   unused for six months, or whose access the owner removed, also ends in `invalid_grant`.
 * - **Retries.** The code exchange is sent once, and again only after a `429`: a code works a
 *   single time. A refresh and a channel read change nothing, so a `429`, a `5xx`, a timeout and a
 *   dropped connection are retried. `Retry-After` is waited exactly, up to 30 s; three attempts at
 *   most.
 * - **Secrets stay secret.** The access token goes only in the `Authorization` header; the client
 *   secret, the code and the refresh token only in the token request's form body. A redirect is
 *   refused, transport errors carry only the error class, and Google's text has the client secret,
 *   the code and both tokens replaced by `<REDACTED:TOKEN>`.
 * - **Answers are checked.** Bodies are read under a 64 KiB cap and validated with arktype. The
 *   network calls never throw.
 *
 * @example
 * ```ts
 * declare const clientId: string, clientSecret: string, refreshToken: string
 *
 * const fresh = await refreshYoutubeAccessToken({ clientId, clientSecret, refreshToken })
 * if (!fresh.success) {
 *   console.warn(fresh.code === "invalid_grant" ? "Sign in to YouTube again" : fresh.error)
 * } else {
 *   const channel = await readYoutubeChannel({ accessToken: fresh.output.accessToken })
 *   if (channel.success) console.log(channel.output.url)
 * }
 * ```
 *
 * @module
 */

import { type } from "arktype"
import {
  createJsonTransport,
  failure,
  type JsonClientOptions,
  type JsonOutcome,
  sendJson,
  TOKEN_SHAPE,
  webUrl,
} from "./_json-request.ts"
import type { PostTransport } from "./_post.ts"
import type { Clock } from "./retry.ts"

// The same endpoints as `@spy4x/server/auth/oauth-google`, kept here so this package does not
// depend on the server package for two constants.
const AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth"
const TOKEN = "https://oauth2.googleapis.com/token"
const CHANNELS = "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true"

/** Upload videos, manage captions and read the own channel, and read the channel's analytics. */
export const YOUTUBE_DEFAULT_SCOPES: readonly string[] = [
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube.force-ssl",
  "https://www.googleapis.com/auth/yt-analytics.readonly",
]

const MAX_BYTES = 64 * 1024

/** Options for {@link youtubeAuthorizeUrl}. */
export interface YoutubeAuthorizeUrlOptions {
  /** The OAuth client id, from the Google Cloud console. */
  clientId: string
  /** One of the client's authorized redirect URIs, `http` or `https`. */
  redirectUri: string
  /** A hard-to-guess value the app keeps and compares with the callback's `state`. */
  state: string
  /** {@link YOUTUBE_DEFAULT_SCOPES} by default. */
  scopes?: readonly string[]
}

/** The OAuth client the token calls send. */
export interface YoutubeClientOptions extends JsonClientOptions {
  /** The OAuth client id, from the Google Cloud console. */
  clientId: string
  /** Never logged. */
  clientSecret: string
  /** Turns `expires_in` into `expiresAt`; `Date.now` by default. */
  clock?: Clock
}

/** Options for {@link exchangeYoutubeCode}. */
export interface ExchangeYoutubeCodeOptions extends YoutubeClientOptions {
  /** The same `redirectUri` the consent address used. */
  redirectUri: string
  /** The `code` from the callback; it works once. Never logged. */
  code: string
}

/** Options for {@link refreshYoutubeAccessToken}. */
export interface RefreshYoutubeAccessTokenOptions extends YoutubeClientOptions {
  /** The refresh token {@link exchangeYoutubeCode} returned. Never logged. */
  refreshToken: string
}

/** A fresh access token. The time is ISO 8601. */
export interface YoutubeAccessToken {
  /** The token the owner's calls send. Never logged. */
  accessToken: string
  /** When the access token stops working, about an hour on. */
  expiresAt: string
}

/** The owner's tokens after signing in. */
export interface YoutubeTokens extends YoutubeAccessToken {
  /** Keeps working until revoked, unused for six months, or 7 days on for a "Testing" app. */
  refreshToken: string
}

/** Options for {@link readYoutubeChannel}. */
export interface ReadYoutubeChannelOptions extends JsonClientOptions {
  /** The owner's access token. Never logged. */
  accessToken: string
}

/** The signed-in owner's channel. */
export interface YoutubeChannel {
  /** The channel id, `UC` and 22 more characters. */
  id: string
  /** The channel's name. */
  title: string
  /** `https://www.youtube.com/channel/<id>`. */
  url: string
}

/**
 * Why a refresh failed: `"invalid_grant"` when Google no longer accepts the refresh token, so the
 * owner must sign in again; `"failed"` for anything else, which a later attempt may get past.
 */
export type YoutubeRefreshErrorCode = "invalid_grant" | "failed"

/** Outcome of {@link exchangeYoutubeCode}. */
export type YoutubeTokensResult =
  | { success: true; output: YoutubeTokens; error: "" }
  | { success: false; output: null; error: string }

/** Outcome of {@link refreshYoutubeAccessToken}. */
export type YoutubeRefreshResult =
  | { success: true; output: YoutubeAccessToken; error: "" }
  | { success: false; output: null; error: string; code: YoutubeRefreshErrorCode }

/** Outcome of {@link readYoutubeChannel}. */
export type YoutubeChannelResult =
  | { success: true; output: YoutubeChannel; error: "" }
  | { success: false; output: null; error: string }

const SCOPE = /^[A-Za-z0-9_:./-]+$/
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/

const TokenAnswer = type({
  access_token: "string > 0",
  expires_in: "number.integer > 0",
  "refresh_token?": "string > 0",
})

const ChannelList = type({
  "items?": type({ id: "string", snippet: { title: "string" } }).array(),
})

/**
 * Google's OAuth errors carry `error` and `error_description`; its API errors carry
 * `{ error: { message } }`.
 */
const googleDetail = (body: unknown): string | undefined => {
  if (typeof body !== "object" || body === null) return undefined
  const { error, error_description } = body as Record<string, unknown>
  if (typeof error === "string") {
    return typeof error_description === "string" ? `${error}: ${error_description}` : error
  }
  if (typeof error === "object" && error !== null) {
    const { message } = error as Record<string, unknown>
    if (typeof message === "string") return message
  }
  return undefined
}

const checkString = (value: unknown, name: string): string | undefined =>
  typeof value === "string" && TOKEN_SHAPE.test(value)
    ? undefined
    : `invalid options: ${name} must be a non-empty string without spaces`

const checkClient = (options: YoutubeClientOptions): string | undefined =>
  checkString(options.clientId, "clientId") ?? checkString(options.clientSecret, "clientSecret")

/** The token answer, or why it is unusable. */
const readTokens = (body: unknown) => {
  const answer = TokenAnswer(body)
  if (answer instanceof type.errors || !TOKEN_SHAPE.test(answer.access_token)) return undefined
  if (answer.refresh_token !== undefined && !TOKEN_SHAPE.test(answer.refresh_token)) {
    return undefined
  }
  return answer
}

const expiry = (now: number, seconds: number) => new Date(now + seconds * 1000).toISOString()

/**
 * Sends one form POST to Google's token endpoint. `onError` sees Google's `error` field of each
 * failed answer, so a caller can tell `invalid_grant` apart.
 */
const postToken = (
  transport: PostTransport,
  options: YoutubeClientOptions,
  form: Record<string, string>,
  secrets: readonly string[],
  idempotent: boolean,
  onError?: (error: unknown) => void,
): Promise<JsonOutcome> =>
  sendJson(transport, {
    service: "google",
    method: "POST",
    url: TOKEN,
    headers: new Headers({
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    }),
    body: new URLSearchParams({
      ...form,
      client_id: options.clientId,
      client_secret: options.clientSecret,
    }).toString(),
    maxBytes: MAX_BYTES,
    idempotent,
    readBody: true,
    secrets: [options.clientSecret, ...secrets],
    detail: (body) => {
      onError?.((body as { error?: unknown } | null)?.error)
      return googleDetail(body)
    },
  })

/**
 * Builds Google's consent address, asking for offline access so the answer carries a refresh
 * token. Throws a `TypeError` when an argument is unusable, since a wrong address is a programming
 * error.
 */
export const youtubeAuthorizeUrl = (options: YoutubeAuthorizeUrlOptions): string => {
  const problem = checkString(options?.clientId, "clientId") ??
    checkString(options?.state, "state") ??
    (webUrl(options?.redirectUri) === undefined
      ? "invalid options: redirectUri must be an http or https URL"
      : undefined)
  if (problem !== undefined) throw new TypeError(problem)
  const scopes = options.scopes ?? YOUTUBE_DEFAULT_SCOPES
  if (scopes.length === 0 || !scopes.every((scope) => SCOPE.test(scope))) {
    throw new TypeError("invalid options: scopes must be a non-empty list of scope names")
  }
  const url = new URL(AUTHORIZE)
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    state: options.state,
    scope: scopes.join(" "),
    access_type: "offline",
    prompt: "consent",
  }).toString()
  return url.href
}

/**
 * Trades the callback's `code` for the owner's tokens. Never throws.
 *
 * Sent once, retried only on `429`: a code works a single time, so after a `5xx` or a lost answer
 * the owner signs in again.
 */
export const exchangeYoutubeCode = async (
  options: ExchangeYoutubeCodeOptions,
): Promise<YoutubeTokensResult> => {
  if (typeof options !== "object" || options === null) {
    return failure("invalid options: expected an options object")
  }
  const problem = checkClient(options) ??
    checkString(options.code, "code") ??
    (webUrl(options.redirectUri) === undefined
      ? "invalid options: redirectUri must be an http or https URL"
      : undefined)
  if (problem !== undefined) return failure(problem)
  const transport = createJsonTransport(options)
  if (typeof transport === "string") return failure(transport)

  const outcome = await postToken(
    transport,
    options,
    { grant_type: "authorization_code", code: options.code, redirect_uri: options.redirectUri },
    [options.code],
    false,
  )
  if (!outcome.ok) return failure(outcome.message)
  const answer = readTokens(outcome.body)
  if (answer === undefined) return failure("google token answer is malformed")
  if (answer.refresh_token === undefined) {
    return failure(
      "google answered with no refresh token; remove the app's access at " +
        "https://myaccount.google.com/permissions and sign in again",
    )
  }
  return {
    success: true,
    output: {
      refreshToken: answer.refresh_token,
      accessToken: answer.access_token,
      expiresAt: expiry(transport.clock(), answer.expires_in),
    },
    error: "",
  }
}

/**
 * Trades the refresh token for a new access token. Never throws. Retried on `429`, `5xx`, a
 * timeout and a dropped connection; `code` is `"invalid_grant"` when the owner must sign in again.
 */
export const refreshYoutubeAccessToken = async (
  options: RefreshYoutubeAccessTokenOptions,
): Promise<YoutubeRefreshResult> => {
  const failed = (error: string, code: YoutubeRefreshErrorCode = "failed") => ({
    ...failure(error),
    code,
  })
  if (typeof options !== "object" || options === null) {
    return failed("invalid options: expected an options object")
  }
  const problem = checkClient(options) ?? checkString(options.refreshToken, "refreshToken")
  if (problem !== undefined) return failed(problem)
  const transport = createJsonTransport(options)
  if (typeof transport === "string") return failed(transport)

  let googleError: unknown
  const outcome = await postToken(
    transport,
    options,
    { grant_type: "refresh_token", refresh_token: options.refreshToken },
    [options.refreshToken],
    true,
    (error) => googleError = error,
  )
  if (!outcome.ok) {
    return outcome.status === 400 && googleError === "invalid_grant"
      ? failed(
        `${outcome.message}; the refresh token no longer works, sign in again`,
        "invalid_grant",
      )
      : failed(outcome.message)
  }
  // A refreshed answer may carry a refresh token too; the caller keeps the one it has.
  const answer = readTokens(outcome.body)
  if (answer === undefined) return failed("google token answer is malformed")
  return {
    success: true,
    output: {
      accessToken: answer.access_token,
      expiresAt: expiry(transport.clock(), answer.expires_in),
    },
    error: "",
  }
}

/** Reads the signed-in owner's channel. Never throws. */
export const readYoutubeChannel = async (
  options: ReadYoutubeChannelOptions,
): Promise<YoutubeChannelResult> => {
  if (typeof options !== "object" || options === null) {
    return failure("invalid options: expected an options object")
  }
  const problem = checkString(options.accessToken, "accessToken")
  if (problem !== undefined) return failure(problem)
  const transport = createJsonTransport(options)
  if (typeof transport === "string") return failure(transport)

  const outcome = await sendJson(transport, {
    service: "youtube",
    method: "GET",
    url: CHANNELS,
    headers: new Headers({
      Authorization: `Bearer ${options.accessToken}`,
      Accept: "application/json",
    }),
    maxBytes: MAX_BYTES,
    idempotent: true,
    readBody: true,
    secrets: [options.accessToken],
    detail: googleDetail,
  })
  if (!outcome.ok) {
    return failure(
      outcome.status === 401
        ? `${outcome.message}; the access token is invalid or expired, sign in again`
        : outcome.message,
    )
  }
  const list = ChannelList(outcome.body)
  if (list instanceof type.errors) return failure("youtube channel answer is malformed")
  const channel = list.items?.[0]
  if (channel === undefined) return failure("this Google account has no YouTube channel")
  if (!CHANNEL_ID.test(channel.id)) return failure("youtube channel id is malformed")
  return {
    success: true,
    output: {
      id: channel.id,
      title: channel.snippet.title,
      url: `https://www.youtube.com/channel/${channel.id}`,
    },
    error: "",
  }
}
