/**
 * YouTube: sign the channel owner in once through Google, keep the access token fresh, read which
 * channel signed in, upload a video that survives a crash, upload captions, set a video thumbnail,
 * read videos by id, and read video analytics.
 *
 * The flow is Google's OAuth 2.0 for web server apps
 * (https://developers.google.com/identity/protocols/oauth2/web-server). The default scopes already
 * cover uploads, captions and thumbnails, so the owner signs in once.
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
 * - **`startYoutubeUpload({ accessToken, video, size, mimeType, … })`** sends a video's title,
 *   description and privacy and answers `{ uploadUrl }`, the address of a new upload session. No
 *   byte is sent and no video exists yet: store the address, as a secret, before going on.
 * - **`resumeYoutubeUpload({ accessToken, uploadUrl, size, read, partSize?, … })`** asks YouTube
 *   how much of the file it has and sends the rest, one part at a time. The same call
 *   starts an upload, continues one after a crash and finds a finished one, so one session makes
 *   one video. A failure carries `code`: `"expired"` when the session is gone and a new one is
 *   needed, `"unauthorized"` when the access token needs a refresh before the same call continues,
 *   and `"failed"` otherwise.
 * - **`readYoutubeVideos({ accessToken, ids, … })`** reads up to 50 videos: title, privacy,
 *   `publishAt`, and the upload, failure and rejection status. A missing id is left out.
 * - **`uploadYoutubeCaptions({ accessToken, videoId, language, name, … })`** uploads a caption
 *   track as `multipart/related`. Sent once, and again only after a `429`: retrying after a `5xx`
 *   or lost answer could create a duplicate track. A failure carries `code`: `"unauthorized"` when
 *   the access token needs a refresh, and `"failed"` otherwise.
 * - **`setYoutubeThumbnail({ accessToken, videoId, body, mimeType, … })`** sets a video's custom
 *   thumbnail image (`image/jpeg`, `image/png`, or `application/octet-stream`). It overwrites the
 *   previous thumbnail, so a `429`, a `5xx`, a timeout and a dropped connection are retried. A
 *   failure carries `code`: `"unauthorized"` when the access token needs a refresh, and `"failed"`
 *   otherwise.
 * - **`readYoutubeVideoAnalytics({ accessToken, videoId, startDate, endDate, … })`** reads a
 *   video's views, estimated minutes watched, average view duration, subscribers gained and traffic
 *   sources for a date range. A failure carries `code`: `"unauthorized"` when the access token
 *   needs a refresh, and `"failed"` otherwise.
 * - **"Testing" apps.** Google gives an app whose consent screen is external and still in
 *   "Testing" a refresh token that expires in 7 days; publish the app to keep it longer. A token
 *   unused for six months, or whose access the owner removed, also ends in `invalid_grant`.
 * - **Retries.** The code exchange is sent once, and again only after a `429`: a code works a
 *   single time. A refresh, a read and opening an upload session make nothing public, so a `429`, a
 *   `5xx`, a timeout and a dropped connection are retried. `Retry-After` is waited exactly, up to
 *   30 s; three attempts at most. An upload under way never sends a part again blindly: it asks
 *   YouTube how much arrived, and gives up after three failed tries in a row without a new byte.
 * - **Secrets stay secret.** The access token goes only in the `Authorization` header; the client
 *   secret, the code and the refresh token only in the token request's form body. A redirect is
 *   refused, transport errors carry only the error class, and Google's text has the client secret,
 *   the code, both tokens and the upload address replaced by `<REDACTED:TOKEN>`. The upload address
 *   lets its holder send bytes, so only one on YouTube's own upload endpoint is accepted.
 * - **Answers are checked.** Bodies are read under a cap (256 KiB for each video, 64 KiB for the
 *   rest) and validated with arktype. The network calls never throw.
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
 * @example
 * ```ts
 * declare const accessToken: string, file: Blob
 * declare const store: (uploadUrl: string) => Promise<void>
 *
 * const started = await startYoutubeUpload({
 *   accessToken,
 *   video: {
 *     title: "A tour of the app",
 *     description: "",
 *     privacyStatus: "private",
 *     selfDeclaredMadeForKids: false,
 *     containsSyntheticMedia: false,
 *   },
 *   size: file.size,
 *   mimeType: "video/mp4",
 * })
 * if (started.success) {
 *   const { uploadUrl } = started.output
 *   await store(uploadUrl)
 *   // After a crash, this call alone continues the upload.
 *   const sent = await resumeYoutubeUpload({
 *     accessToken,
 *     uploadUrl,
 *     size: file.size,
 *     read: async (start, end) => new Uint8Array(await file.slice(start, end + 1).arrayBuffer()),
 *   })
 *   console.log(sent.success ? sent.output.url : sent.code)
 * }
 * ```
 *
 * @module
 */

import { type } from "arktype"
import { readBoundedJson } from "@spy4x/net/bounded-body"
import { dateSchema } from "@spy4x/platform/model"
import { isCalendarDate } from "./_json-get.ts"
import {
  createJsonTransport,
  describeHttpFailure,
  failure,
  type JsonClientOptions,
  type JsonOutcome,
  sendJson,
  TOKEN_SHAPE,
  webUrl,
} from "./_json-request.ts"
import { authorizeUrl, checkString } from "./_oauth.ts"
import type { PostTransport } from "./_post.ts"
import { isRedirect } from "./_redirect.ts"
import {
  type Clock,
  describeTransportError,
  isRequestTimeout,
  parseRetryAfterMs,
  releaseResponseBody,
} from "./retry.ts"

// The same endpoints as `@spy4x/server/auth/oauth-google`, kept here so this package does not
// depend on the server package for two constants.
const AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth"
const TOKEN = "https://oauth2.googleapis.com/token"
const CHANNELS = "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true"
const VIDEOS = "https://www.googleapis.com/youtube/v3/videos"
const ANALYTICS_REPORTS = "https://youtubeanalytics.googleapis.com/v2/reports"
const UPLOAD_ORIGIN = "https://www.googleapis.com"
const UPLOAD_PATH = "/upload/youtube/v3/videos"
const CAPTIONS_UPLOAD =
  `${UPLOAD_ORIGIN}/upload/youtube/v3/captions?uploadType=multipart&part=snippet`
const THUMBNAIL_UPLOAD = `${UPLOAD_ORIGIN}/upload/youtube/v3/thumbnails/set`

/** Upload videos, manage captions and read the own channel, and read the channel's analytics. */
export const YOUTUBE_DEFAULT_SCOPES: readonly string[] = [
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube.force-ssl",
  "https://www.googleapis.com/auth/yt-analytics.readonly",
]

const MAX_BYTES = 64 * 1024
// A video's answer holds its description twice, so 64 KiB could refuse a finished upload.
const MAX_VIDEO_BYTES = 256 * 1024
const MAX_VIDEOS = 50
const PART_UNIT = 256 * 1024
const DEFAULT_PART_SIZE = 8 * 1024 * 1024
const PART_TIMEOUT_MS = 5 * 60_000
const MAX_FAILED_TRIES = 3
const MAX_CAPTION_BYTES = 20 * 1024 * 1024
const MAX_CAPTION_NAME_BYTES = 150
const MIN_THUMBNAIL_BYTES = 4
const MAX_THUMBNAIL_BYTES = 50 * 1024 * 1024
/** The statuses after which an upload asks YouTube how much arrived and goes on. */
const RESUMABLE = new Set([429, 500, 502, 503, 504])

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

/** What a new video says about itself. */
export interface YoutubeVideoDetails {
  /** 1 to 100 characters, without `<` or `>`. */
  title: string
  /** Up to 5,000 characters, without `<` or `>`; may be empty. */
  description: string
  /** Search keywords. */
  tags?: string[]
  /** Who can watch it. */
  privacyStatus: "private" | "unlisted" | "public"
  /** When YouTube makes a `private` video public, ISO 8601; a time needs `Z` or an offset. */
  publishAt?: string
  /** The owner's answer to YouTube's "made for kids" question. */
  selfDeclaredMadeForKids: boolean
  /** Whether it shows realistic content that was altered or generated. */
  containsSyntheticMedia: boolean
}

/** Options for {@link startYoutubeUpload}. */
export interface StartYoutubeUploadOptions extends JsonClientOptions {
  /** The owner's access token. Never logged. */
  accessToken: string
  /** Title, description, privacy and the answers YouTube asks for. */
  video: YoutubeVideoDetails
  /** The file's exact size in bytes. */
  size: number
  /** `video/mp4` or another `video/*` type, or `application/octet-stream`. */
  mimeType: string
}

/** Options for {@link resumeYoutubeUpload}. */
export interface ResumeYoutubeUploadOptions extends JsonClientOptions {
  /** The owner's access token. Never logged. */
  accessToken: string
  /** The address {@link startYoutubeUpload} answered. Never logged. */
  uploadUrl: string
  /** The file's exact size in bytes, the same as when the upload started. */
  size: number
  /**
   * Answers the file's bytes `start` to `end`, inclusive; asked again for the same bytes after a
   * break. No time limit applies to it here, so it needs its own.
   */
  read: (start: number, end: number) => Uint8Array | Promise<Uint8Array>
  /**
   * Bytes read and sent at a time: a multiple of 256 KiB, 8 MiB by default. Memory holds a part
   * twice while it is sent.
   */
  partSize?: number
  /** Limit for each request, a part's bytes included; 5 minutes by default. */
  requestTimeoutMs?: number
}

/** Options for {@link readYoutubeVideos}. */
export interface ReadYoutubeVideosOptions extends JsonClientOptions {
  /** The owner's access token. Never logged. */
  accessToken: string
  /** 1 to 50 video ids. */
  ids: readonly string[]
}

/** A video on YouTube. The optional fields are there when YouTube sent them. */
export interface YoutubeVideo {
  /** The video id. */
  id: string
  /** `https://www.youtube.com/watch?v=<id>`. */
  url: string
  /** The video's title. */
  title?: string
  /** `private`, `unlisted` or `public`. */
  privacyStatus?: string
  /** When a private video becomes public. */
  publishAt?: string
  /** `uploaded`, `processed`, `failed`, `rejected` or `deleted`. */
  uploadStatus?: string
  /** Why processing failed, such as `codec` or `invalidFile`. */
  failureReason?: string
  /** Why YouTube rejected it, such as `duplicate` or `copyright`. */
  rejectionReason?: string
}

/**
 * Why an upload stopped: `"expired"` when the session is gone, so a new one must be started;
 * `"unauthorized"` when the access token must be refreshed, after which the same call continues;
 * `"failed"` for anything else.
 */
export type YoutubeUploadErrorCode = "expired" | "unauthorized" | "failed"

/** Outcome of {@link startYoutubeUpload}. */
export type YoutubeUploadStartResult =
  | { success: true; output: { uploadUrl: string }; error: "" }
  | { success: false; output: null; error: string }

/** Outcome of {@link resumeYoutubeUpload}. */
export type YoutubeUploadResult =
  | { success: true; output: YoutubeVideo; error: "" }
  | { success: false; output: null; error: string; code: YoutubeUploadErrorCode }

/** Outcome of {@link readYoutubeVideos}. */
export type YoutubeVideosResult =
  | { success: true; output: YoutubeVideo[]; error: "" }
  | { success: false; output: null; error: string }

/** Options for {@link uploadYoutubeCaptions}. */
export interface UploadYoutubeCaptionsOptions extends JsonClientOptions {
  /** The owner's access token. Never logged. */
  accessToken: string
  /** The video id to attach the caption track to. */
  videoId: string
  /**
   * BCP-47 language tag, such as `en` or `pt-BR`. Only its characters and length are checked here:
   * 1 to 35 ASCII letters, digits or hyphens.
   */
  language: string
  /** Track name, up to 150 UTF-8 bytes; may be empty. */
  name: string
  /** Whether to upload the caption track as a draft. */
  isDraft?: boolean
  /** Caption file bytes, 1 byte to 20 MiB. */
  body: Uint8Array
  /** Caption MIME type, such as `text/vtt`, `text/xml` or `application/octet-stream`. */
  mimeType: string
}

/** A caption track created on YouTube. Optional fields are present when YouTube returned them. */
export interface YoutubeCaption {
  /** The caption track id. */
  id: string
  /** The video id the caption track belongs to. */
  videoId?: string
  /** The track's BCP-47 language tag. */
  language?: string
  /** The track's name. */
  name?: string
  /** Whether the track is a draft. */
  isDraft?: boolean
}

/**
 * Why uploading captions failed: `"unauthorized"` when the access token must be refreshed before
 * trying again; `"failed"` for anything else.
 */
export type YoutubeCaptionErrorCode = "unauthorized" | "failed"

/** Outcome of {@link uploadYoutubeCaptions}. */
export type YoutubeCaptionResult =
  | { success: true; output: YoutubeCaption; error: "" }
  | { success: false; output: null; error: string; code: YoutubeCaptionErrorCode }

/** Options for {@link setYoutubeThumbnail}. */
export interface SetYoutubeThumbnailOptions extends JsonClientOptions {
  /** The owner's access token. Never logged. */
  accessToken: string
  /** The video id to set the thumbnail on. */
  videoId: string
  /** Image bytes, 4 bytes to 50 MiB. */
  body: Uint8Array
  /** Image MIME type: `image/jpeg`, `image/png` or `application/octet-stream`. */
  mimeType: "image/jpeg" | "image/png" | "application/octet-stream"
}

/** One thumbnail image URL and its optional dimensions. */
export interface YoutubeThumbnail {
  /** `http` or `https` URL of the thumbnail image. */
  url: string
  /** Width in pixels, when YouTube returned it. */
  width?: number
  /** Height in pixels, when YouTube returned it. */
  height?: number
}

/** The thumbnail sizes YouTube returned after setting a video's thumbnail. */
export interface YoutubeThumbnails {
  /** Smallest thumbnail size (120×90). */
  default?: YoutubeThumbnail
  /** Medium thumbnail size (320×180). */
  medium?: YoutubeThumbnail
  /** High thumbnail size (480×360). */
  high?: YoutubeThumbnail
  /** Standard thumbnail size (640×480). */
  standard?: YoutubeThumbnail
  /** Highest-resolution thumbnail size (1280×720). */
  maxres?: YoutubeThumbnail
}

/**
 * Why setting a thumbnail failed: `"unauthorized"` when the access token must be refreshed before
 * trying again; `"failed"` for anything else.
 */
export type YoutubeThumbnailErrorCode = "unauthorized" | "failed"

/** Outcome of {@link setYoutubeThumbnail}. */
export type YoutubeThumbnailResult =
  | { success: true; output: YoutubeThumbnails; error: "" }
  | { success: false; output: null; error: string; code: YoutubeThumbnailErrorCode }

/** Options for {@link readYoutubeVideoAnalytics}. */
export interface ReadYoutubeVideoAnalyticsOptions extends JsonClientOptions {
  /** The owner's access token. Never logged. */
  accessToken: string
  /** The video id to read analytics for. */
  videoId: string
  /** First day included, as a real `YYYY-MM-DD` calendar date, on or before `endDate`. */
  startDate: string
  /** Last day included, as a real `YYYY-MM-DD` calendar date, on or after `startDate`. */
  endDate: string
}

/** Views attributed to one YouTube traffic source. */
export interface YoutubeTrafficSource {
  /** YouTube's `insightTrafficSourceType` value, such as `YT_SEARCH`. */
  source: string
  /** Views from this traffic source in the requested date range. */
  views: number
}

/** Analytics totals and traffic sources for one YouTube video over a date range. */
export interface YoutubeVideoAnalytics {
  /** Total views in the requested date range. */
  views: number
  /** Estimated minutes watched in the requested date range. */
  estimatedMinutesWatched: number
  /** Average view duration in seconds in the requested date range. */
  averageViewDurationSeconds: number
  /** Subscribers gained in the requested date range. */
  subscribersGained: number
  /** Views grouped by traffic source, in the order YouTube returned (`sort=-views`). */
  trafficSources: YoutubeTrafficSource[]
}

/**
 * Why reading video analytics failed: `"unauthorized"` when the access token must be refreshed
 * before trying again; `"failed"` for anything else.
 */
export type YoutubeAnalyticsErrorCode = "unauthorized" | "failed"

/** Outcome of {@link readYoutubeVideoAnalytics}. */
export type YoutubeVideoAnalyticsResult =
  | { success: true; output: YoutubeVideoAnalytics; error: "" }
  | { success: false; output: null; error: string; code: YoutubeAnalyticsErrorCode }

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

// Google documents no length for a video id, so only its characters are checked.
const VIDEO_ID = /^[A-Za-z0-9_-]{1,64}$/
const MIME_TYPE = /^(?:video\/[a-z0-9!#$&^_.+*-]+|application\/octet-stream)$/i
const LANGUAGE_TAG = /^[A-Za-z0-9-]{1,35}$/
const CAPTION_MIME_TYPE = /^(?:text|application)\/[a-z0-9!#$&^_.+*-]+$/i
const THUMBNAIL_MIME_TYPES = new Set(["image/jpeg", "image/png", "application/octet-stream"])
const THUMBNAIL_SIZES = ["default", "medium", "high", "standard", "maxres"] as const
const RECEIVED = /^(?:bytes=)?0-(\d+)$/
const textEncoder = new TextEncoder()

const VideoDetails = type({
  title: "string",
  description: "string",
  "tags?": "string[] | undefined",
  privacyStatus: "'private' | 'unlisted' | 'public'",
  "publishAt?": "string | undefined",
  selfDeclaredMadeForKids: "boolean",
  containsSyntheticMedia: "boolean",
})

const VideoAnswer = type({ id: VIDEO_ID, "snippet?": "unknown", "status?": "unknown" })
const VideoList = type({ "items?": VideoAnswer.array() })
const CaptionAnswer = type({ id: "string > 0", "snippet?": "unknown" })
const ThumbnailList = type({ "items?": type("unknown").array() })
const AnalyticsReport = type({
  columnHeaders: type({ name: "string" }).array(),
  "rows?": type("unknown[]").array(),
})

const isNonNegativeNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0

const columnIndex = (headers: readonly { name: string }[], name: string): number =>
  headers.findIndex((header) => header.name === name)

/** `{ [key]: part[key] }` when that is a string, else nothing: a video needs only its id. */
const pickText = <Key extends string>(part: unknown, key: Key): { [K in Key]?: string } => {
  const value = (part as Record<string, unknown> | null | undefined)?.[key]
  return typeof value === "string" ? { [key]: value } as { [K in Key]?: string } : {}
}

const toVideo = ({ id, snippet, status }: typeof VideoAnswer.infer): YoutubeVideo => ({
  id,
  url: `https://www.youtube.com/watch?v=${id}`,
  ...pickText(snippet, "title"),
  ...pickText(status, "privacyStatus"),
  ...pickText(status, "publishAt"),
  ...pickText(status, "uploadStatus"),
  ...pickText(status, "failureReason"),
  ...pickText(status, "rejectionReason"),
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
export const youtubeAuthorizeUrl = (options: YoutubeAuthorizeUrlOptions): string =>
  authorizeUrl(options, AUTHORIZE, YOUTUBE_DEFAULT_SCOPES, SCOPE, {
    access_type: "offline",
    prompt: "consent",
  })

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

const checkSize = (size: unknown): string | undefined =>
  Number.isSafeInteger(size) && (size as number) > 0
    ? undefined
    : "invalid options: size must be a positive whole number of bytes"

/** Whether `input` is an address on YouTube's upload endpoint, the only one that gets bytes. */
const isUploadUrl = (input: unknown): input is string => {
  if (typeof input !== "string" || !TOKEN_SHAPE.test(input)) return false
  const url = webUrl(input)
  return url?.origin === UPLOAD_ORIGIN && url.pathname === UPLOAD_PATH &&
    url.username === "" && url.password === ""
}

/** The `videos.insert` metadata for `input`, or why YouTube would refuse it. */
const videoMetadata = (input: unknown): Record<string, unknown> | string => {
  const video = VideoDetails(input)
  if (video instanceof type.errors) return `invalid video: ${video.summary}`
  const { title, description, tags, privacyStatus } = video
  if (title.trim() === "" || [...title].length > 100) {
    return "invalid video: title must have 1 to 100 characters"
  }
  if ([...description].length > 5_000) {
    return "invalid video: description must have at most 5,000 characters"
  }
  if (/[<>]/.test(title + description)) {
    return "invalid video: title and description must not contain < or >"
  }
  let publishAt: string | undefined
  if (video.publishAt !== undefined) {
    if (privacyStatus !== "private") return "invalid video: publishAt needs privacyStatus private"
    const time = dateSchema(video.publishAt)
    if (time instanceof type.errors) return `invalid video: publishAt ${time.summary}`
    publishAt = time.toISOString()
  }
  const { selfDeclaredMadeForKids, containsSyntheticMedia } = video
  return {
    snippet: { title, description, tags },
    status: { privacyStatus, publishAt, selfDeclaredMadeForKids, containsSyntheticMedia },
  }
}

/**
 * Opens an upload session for a new video and answers its address. Never throws.
 *
 * No byte is sent, so no video exists yet: it is retried on `429`, `5xx`, a timeout and a dropped
 * connection. Store the address before calling {@link resumeYoutubeUpload}, so a crash cannot lead
 * to a second video. The address lets its holder send bytes: keep it as a secret.
 */
export const startYoutubeUpload = async (
  options: StartYoutubeUploadOptions,
): Promise<YoutubeUploadStartResult> => {
  if (typeof options !== "object" || options === null) {
    return failure("invalid options: expected an options object")
  }
  const { accessToken, size, mimeType } = options
  const problem = checkString(accessToken, "accessToken") ?? checkSize(size) ??
    (typeof mimeType === "string" && MIME_TYPE.test(mimeType)
      ? undefined
      : "invalid options: mimeType must be video/* or application/octet-stream")
  if (problem !== undefined) return failure(problem)
  const metadata = videoMetadata(options.video)
  if (typeof metadata === "string") return failure(metadata)
  const transport = createJsonTransport(options)
  if (typeof transport === "string") return failure(transport)

  const outcome = await sendJson(transport, {
    service: "youtube",
    method: "POST",
    url: `${UPLOAD_ORIGIN}${UPLOAD_PATH}?uploadType=resumable&part=snippet,status`,
    headers: new Headers({
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Length": String(size),
      "X-Upload-Content-Type": mimeType,
    }),
    body: JSON.stringify(metadata),
    maxBytes: MAX_BYTES,
    idempotent: true,
    readBody: false,
    secrets: [accessToken],
    detail: googleDetail,
  })
  if (!outcome.ok) return failure(outcome.message)
  const uploadUrl = outcome.headers.get("Location")
  return isUploadUrl(uploadUrl)
    ? { success: true, output: { uploadUrl }, error: "" }
    : failure("youtube answered without a usable upload address")
}

/** What YouTube answered to a status question or a part. */
type UploadAnswer =
  | { kind: "done"; video: YoutubeVideo }
  | { kind: "received"; bytes: number }
  | { kind: "retry"; message: string; retryAfterMs?: number }
  | { kind: "stop"; message: string; code: YoutubeUploadErrorCode }

/** How many bytes a `308` says YouTube has, or `undefined` when its `Range` makes no sense. */
const receivedBytes = (range: string | null, size: number): number | undefined => {
  if (range === null) return 0
  const last = Number(RECEIVED.exec(range)?.[1] ?? NaN)
  return last < size ? last + 1 : undefined
}

/**
 * Sends one `PUT` to the session: a part, or an empty body that asks for the status. Never throws
 * and never sends a part twice. `sendJson` cannot do it: it refuses the `308` YouTube answers with.
 */
const putPart = async (
  transport: PostTransport,
  { accessToken, uploadUrl, size }: ResumeYoutubeUploadOptions,
  range: string,
  body: Uint8Array | undefined,
): Promise<UploadAnswer> => {
  const stop = (message: string, code: YoutubeUploadErrorCode = "failed"): UploadAnswer => ({
    kind: "stop",
    message,
    code,
  })
  try {
    const response = await transport.fetcher(uploadUrl, {
      method: "PUT",
      headers: new Headers({
        Authorization: `Bearer ${accessToken}`,
        "Content-Range": `bytes ${range}/${size}`,
      }),
      // Deno's `fetch` sends plain bytes again by itself when a reused connection drops, and cannot
      // do so with a `Blob`: how much arrived must be asked first.
      body: body && new Blob([body as Uint8Array<ArrayBuffer>]),
      // Following a redirect would carry the token and the file to wherever `Location` points.
      redirect: "manual",
      signal: AbortSignal.timeout(transport.requestTimeoutMs),
    })
    const { status, headers } = response
    if (isRedirect(response)) {
      await releaseResponseBody(response).catch(() => undefined)
      if (status !== 308 || headers.has("Location")) {
        return stop(`youtube answered with a redirect (${status})`)
      }
      const bytes = receivedBytes(headers.get("Range"), size)
      return bytes === undefined
        ? stop("youtube answered with a malformed Range")
        : { kind: "received", bytes }
    }
    if (response.ok) {
      const video = VideoAnswer(
        await readBoundedJson(response, { maxBytes: MAX_VIDEO_BYTES }).catch(() => undefined),
      )
      return video instanceof type.errors
        ? { kind: "retry", message: "youtube answered with an unreadable video" }
        : { kind: "done", video: toVideo(video) }
    }
    const message = await describeHttpFailure(response, {
      service: "youtube",
      // Each `upload_id` both as it stands in the address and decoded.
      secrets: [
        uploadUrl,
        ...[...uploadUrl.matchAll(/[?&]upload_id=([^&#]+)/g)].map((match) => match[1]),
        ...new URL(uploadUrl).searchParams.getAll("upload_id"),
        accessToken,
      ],
      detail: googleDetail,
    })
    if (status === 401) {
      return stop(`${message}; refresh the access token and call again`, "unauthorized")
    }
    if (status === 404) {
      return stop(`${message}; the upload session has expired, start a new one`, "expired")
    }
    return RESUMABLE.has(status)
      ? { kind: "retry", message, retryAfterMs: parseRetryAfterMs(headers.get("Retry-After")) }
      : stop(message)
  } catch (cause) {
    // Only the error class: `fetch` puts the whole address in its error text.
    return {
      kind: "retry",
      message: isRequestTimeout(cause)
        ? `youtube request timed out after ${transport.requestTimeoutMs} ms`
        : `youtube request failed (${describeTransportError(cause)})`,
    }
  }
}

/** The file's bytes `start` to `end`, inclusive, or why they cannot be sent. */
const readPart = async (
  read: ResumeYoutubeUploadOptions["read"],
  start: number,
  end: number,
): Promise<Uint8Array | string> => {
  try {
    const bytes = await read(start, end)
    if (!(bytes instanceof Uint8Array)) return "read did not answer a Uint8Array"
    const asked = end - start + 1
    return bytes.length === asked ? bytes : `read answered ${bytes.length} bytes, not ${asked}`
  } catch (cause) {
    // Only the class: a store's error text can hold a signed address.
    return `read failed (${cause instanceof Error ? cause.constructor.name : typeof cause})`
  }
}

/**
 * Sends a file to an upload session, from the byte YouTube asks for, and answers the video. Never
 * throws.
 *
 * It always asks for the session's status first, so the same call starts an upload, continues one
 * after a crash or a refreshed token, and finds a finished one without reading the file. After a
 * `429`, `500`, `502`, `503` or `504`, a timeout or a lost connection it waits and asks again; it
 * gives up after three failed tries in a row without a new byte.
 *
 * Success means YouTube has the file, not that the video plays: `uploadStatus` can still become
 * `failed` or `rejected`, which {@link readYoutubeVideos} shows. Run one call per session at a
 * time.
 */
export const resumeYoutubeUpload = async (
  options: ResumeYoutubeUploadOptions,
): Promise<YoutubeUploadResult> => {
  const failed = (error: string, code: YoutubeUploadErrorCode = "failed") => ({
    ...failure(error),
    code,
  })
  if (typeof options !== "object" || options === null) {
    return failed("invalid options: expected an options object")
  }
  const { size, read, partSize = DEFAULT_PART_SIZE } = options
  const problem = checkString(options.accessToken, "accessToken") ??
    (isUploadUrl(options.uploadUrl)
      ? undefined
      : "invalid options: uploadUrl must be the address startYoutubeUpload answered") ??
    checkSize(size) ??
    (typeof read === "function" ? undefined : "invalid options: read must be a function") ??
    (Number.isSafeInteger(partSize) && partSize > 0 && partSize % PART_UNIT === 0
      ? undefined
      : "invalid options: partSize must be a multiple of 262144 bytes")
  if (problem !== undefined) return failed(problem)
  const transport = createJsonTransport({
    ...options,
    requestTimeoutMs: options.requestTimeoutMs ?? PART_TIMEOUT_MS,
  })
  if (typeof transport === "string") return failed(transport)

  /** The most bytes YouTube has reported. */
  let most = 0
  let failedTries = 0
  /** The byte to send from, or `undefined` to ask for the status. */
  let from: number | undefined
  // Every part either raises `most` or uses up a try, so the loop ends.
  while (true) {
    let range = "*"
    let part: Uint8Array | undefined
    if (from !== undefined) {
      const end = Math.min(from + partSize, size) - 1
      const bytes = await readPart(read, from, end)
      if (typeof bytes === "string") return failed(bytes)
      range = `${from}-${end}`
      part = bytes
    }
    const answer = await putPart(transport, options, range, part)
    if (answer.kind === "done") return { success: true, output: answer.video, error: "" }
    if (answer.kind === "stop") return failed(answer.message, answer.code)
    if (answer.kind === "received") {
      const grew = answer.bytes > most
      if (grew) {
        most = answer.bytes
        failedTries = 0
      }
      if (answer.bytes < size && (grew || from === undefined)) {
        from = answer.bytes
        continue
      }
    }
    const { message, retryAfterMs } = answer.kind === "retry"
      ? answer
      : { message: "youtube did not finish the upload", retryAfterMs: undefined }
    failedTries++
    if (failedTries === MAX_FAILED_TRIES) {
      return failed(`${message}; gave up after ${MAX_FAILED_TRIES} tries without new bytes`)
    }
    try {
      await transport.sleep(transport.backoff(failedTries, retryAfterMs))
    } catch {
      return failed(message)
    }
    from = undefined
  }
}

/**
 * Reads up to 50 videos by id. Never throws. An id YouTube does not know, or does not show this
 * account, is left out of the answer. Retried on `429`, `5xx`, a timeout and a dropped connection.
 */
export const readYoutubeVideos = async (
  options: ReadYoutubeVideosOptions,
): Promise<YoutubeVideosResult> => {
  if (typeof options !== "object" || options === null) {
    return failure("invalid options: expected an options object")
  }
  const { accessToken, ids } = options
  const problem = checkString(accessToken, "accessToken")
  if (problem !== undefined) return failure(problem)
  if (
    !Array.isArray(ids) || ids.length < 1 || ids.length > MAX_VIDEOS ||
    !ids.every((id) => typeof id === "string" && VIDEO_ID.test(id))
  ) {
    return failure("invalid options: ids must be a list of 1 to 50 video ids")
  }
  const transport = createJsonTransport(options)
  if (typeof transport === "string") return failure(transport)

  const outcome = await sendJson(transport, {
    service: "youtube",
    method: "GET",
    url: `${VIDEOS}?part=snippet,status&id=${ids.join(",")}`,
    headers: new Headers({
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    }),
    maxBytes: MAX_VIDEOS * MAX_VIDEO_BYTES,
    idempotent: true,
    readBody: true,
    secrets: [accessToken],
    detail: googleDetail,
  })
  if (!outcome.ok) return failure(outcome.message)
  const list = VideoList(outcome.body)
  return list instanceof type.errors
    ? failure("youtube video answer is malformed")
    : { success: true, output: (list.items ?? []).map(toVideo), error: "" }
}

const fetchAnalyticsReport = async (
  transport: PostTransport,
  accessToken: string,
  params: Record<string, string>,
): Promise<typeof AnalyticsReport.infer | { error: string; code: YoutubeAnalyticsErrorCode }> => {
  const outcome = await sendJson(transport, {
    service: "youtube",
    method: "GET",
    url: `${ANALYTICS_REPORTS}?${new URLSearchParams(params).toString()}`,
    headers: new Headers({
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    }),
    maxBytes: MAX_BYTES,
    idempotent: true,
    readBody: true,
    secrets: [accessToken],
    detail: googleDetail,
  })
  if (!outcome.ok) {
    return {
      error: outcome.message,
      code: outcome.status === 401 ? "unauthorized" : "failed",
    }
  }
  const report = AnalyticsReport(outcome.body)
  return report instanceof type.errors
    ? { error: "youtube analytics answer is malformed", code: "failed" }
    : report
}

/**
 * Reads a video's analytics totals and traffic sources for a calendar-date range. Never throws.
 *
 * Runs the totals query first and skips the traffic-source query when no rows come back. Retried
 * on `429`, `5xx`, a timeout and a dropped connection; `code` is `"unauthorized"` on HTTP `401`.
 */
export const readYoutubeVideoAnalytics = async (
  options: ReadYoutubeVideoAnalyticsOptions,
): Promise<YoutubeVideoAnalyticsResult> => {
  const failed = (error: string, code: YoutubeAnalyticsErrorCode = "failed") => ({
    ...failure(error),
    code,
  })
  if (typeof options !== "object" || options === null) {
    return failed("invalid options: expected an options object")
  }
  const { accessToken, videoId, startDate, endDate } = options
  const problem = checkString(accessToken, "accessToken") ??
    (typeof videoId === "string" && VIDEO_ID.test(videoId)
      ? undefined
      : "invalid options: videoId must be a video id") ??
    (isCalendarDate(startDate)
      ? undefined
      : "invalid options: startDate must be a YYYY-MM-DD calendar date") ??
    (isCalendarDate(endDate)
      ? undefined
      : "invalid options: endDate must be a YYYY-MM-DD calendar date") ??
    (startDate > endDate ? "invalid options: startDate must be on or before endDate" : undefined)
  if (problem !== undefined) return failed(problem)
  const transport = createJsonTransport(options)
  if (typeof transport === "string") return failed(transport)

  const baseParams = {
    ids: "channel==MINE",
    startDate,
    endDate,
    filters: `video==${videoId}`,
  }
  const totals = await fetchAnalyticsReport(transport, accessToken, {
    ...baseParams,
    metrics: "views,estimatedMinutesWatched,averageViewDuration,subscribersGained",
  })
  if ("error" in totals) return failed(totals.error, totals.code)
  if (!totals.rows || totals.rows.length === 0) {
    return {
      success: true,
      output: {
        views: 0,
        estimatedMinutesWatched: 0,
        averageViewDurationSeconds: 0,
        subscribersGained: 0,
        trafficSources: [],
      },
      error: "",
    }
  }
  const viewsIdx = columnIndex(totals.columnHeaders, "views")
  const minutesIdx = columnIndex(totals.columnHeaders, "estimatedMinutesWatched")
  const durationIdx = columnIndex(totals.columnHeaders, "averageViewDuration")
  const subscribersIdx = columnIndex(totals.columnHeaders, "subscribersGained")
  if (viewsIdx < 0 || minutesIdx < 0 || durationIdx < 0 || subscribersIdx < 0) {
    return failed("youtube analytics answer is malformed")
  }
  const row = totals.rows[0]
  const views = row[viewsIdx]
  const estimatedMinutesWatched = row[minutesIdx]
  const averageViewDurationSeconds = row[durationIdx]
  const subscribersGained = row[subscribersIdx]
  if (
    !isNonNegativeNumber(views) ||
    !isNonNegativeNumber(estimatedMinutesWatched) ||
    !isNonNegativeNumber(averageViewDurationSeconds) ||
    !isNonNegativeNumber(subscribersGained)
  ) {
    return failed("youtube analytics answer is malformed")
  }

  const sources = await fetchAnalyticsReport(transport, accessToken, {
    ...baseParams,
    metrics: "views",
    dimensions: "insightTrafficSourceType",
    sort: "-views",
  })
  if ("error" in sources) return failed(sources.error, sources.code)
  const trafficSources: YoutubeTrafficSource[] = []
  if (sources.rows && sources.rows.length > 0) {
    const sourceIdx = columnIndex(sources.columnHeaders, "insightTrafficSourceType")
    const sourceViewsIdx = columnIndex(sources.columnHeaders, "views")
    if (sourceIdx < 0 || sourceViewsIdx < 0) {
      return failed("youtube analytics answer is malformed")
    }
    for (const sourceRow of sources.rows) {
      const source = sourceRow[sourceIdx]
      const sourceViews = sourceRow[sourceViewsIdx]
      if (typeof source !== "string" || source === "" || !isNonNegativeNumber(sourceViews)) {
        return failed("youtube analytics answer is malformed")
      }
      trafficSources.push({ source, views: sourceViews })
    }
  }
  return {
    success: true,
    output: {
      views,
      estimatedMinutesWatched,
      averageViewDurationSeconds,
      subscribersGained,
      trafficSources,
    },
    error: "",
  }
}

const containsBytes = (haystack: Uint8Array, needle: Uint8Array): boolean => {
  if (needle.length === 0 || needle.length > haystack.length) return false
  const first = needle[0]
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    if (haystack[i] !== first) continue
    for (let j = 1; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer
    }
    return true
  }
  return false
}

const randomBoundary = (avoid: readonly Uint8Array[]): string => {
  const bytes = new Uint8Array(18)
  while (true) {
    crypto.getRandomValues(bytes)
    let hex = ""
    for (const byte of bytes) hex += byte.toString(16).padStart(2, "0")
    const candidate = `----seed-${hex}`
    const encoded = textEncoder.encode(candidate)
    if (!avoid.some((part) => containsBytes(part, encoded))) return candidate
  }
}

const buildMultipartRelated = (
  metadataJson: string,
  mimeType: string,
  body: Uint8Array,
): { boundary: string; payload: Uint8Array<ArrayBuffer> } => {
  const metaBytes = textEncoder.encode(metadataJson)
  const boundary = randomBoundary([metaBytes, body])
  const head = textEncoder.encode(
    `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n`,
  )
  const mid = textEncoder.encode(
    `\r\n--${boundary}\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`,
  )
  const tail = textEncoder.encode(`\r\n--${boundary}--\r\n`)
  const buffer = new ArrayBuffer(
    head.byteLength + metaBytes.byteLength + mid.byteLength + body.byteLength + tail.byteLength,
  )
  const payload = new Uint8Array(buffer)
  let offset = 0
  for (const chunk of [head, metaBytes, mid, body, tail]) {
    payload.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { boundary, payload }
}

const copyBytes = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  const buffer = new ArrayBuffer(bytes.byteLength)
  const copy = new Uint8Array(buffer)
  copy.set(bytes)
  return copy
}

const parseThumbnail = (value: unknown): YoutubeThumbnail | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (webUrl(record.url) === undefined) return undefined
  const thumbnail: YoutubeThumbnail = { url: record.url as string }
  if (record.width !== undefined) {
    if (typeof record.width !== "number" || !Number.isInteger(record.width) || record.width < 0) {
      return undefined
    }
    thumbnail.width = record.width
  }
  if (record.height !== undefined) {
    if (
      typeof record.height !== "number" || !Number.isInteger(record.height) || record.height < 0
    ) {
      return undefined
    }
    thumbnail.height = record.height
  }
  return thumbnail
}

const parseThumbnails = (body: unknown): YoutubeThumbnails | undefined => {
  const parsed = ThumbnailList(body)
  if (parsed instanceof type.errors || !parsed.items || parsed.items.length === 0) {
    return undefined
  }
  const first = parsed.items[0]
  if (typeof first !== "object" || first === null || Array.isArray(first)) return undefined
  const record = first as Record<string, unknown>
  const thumbnails: YoutubeThumbnails = {}
  for (const key of THUMBNAIL_SIZES) {
    if (record[key] === undefined) continue
    const thumbnail = parseThumbnail(record[key])
    if (thumbnail === undefined) return undefined
    thumbnails[key] = thumbnail
  }
  return thumbnails
}

/**
 * Uploads a caption track to a YouTube video as `multipart/related`. Never throws.
 *
 * Sent once, retried only on `429`: `captions.insert` can create duplicate tracks if retried after
 * a `5xx` or lost answer. `code` is `"unauthorized"` on HTTP `401`.
 */
export const uploadYoutubeCaptions = async (
  options: UploadYoutubeCaptionsOptions,
): Promise<YoutubeCaptionResult> => {
  const failed = (error: string, code: YoutubeCaptionErrorCode = "failed") => ({
    ...failure(error),
    code,
  })
  if (typeof options !== "object" || options === null) {
    return failed("invalid options: expected an options object")
  }
  const { accessToken, videoId, language, name, isDraft, body, mimeType } = options
  const problem = checkString(accessToken, "accessToken") ??
    (typeof videoId === "string" && VIDEO_ID.test(videoId)
      ? undefined
      : "invalid options: videoId must be a video id") ??
    (typeof language === "string" && LANGUAGE_TAG.test(language)
      ? undefined
      : "invalid options: language must be a BCP-47 language tag") ??
    (typeof name === "string" && textEncoder.encode(name).byteLength <= MAX_CAPTION_NAME_BYTES
      ? undefined
      : "invalid options: name must be at most 150 UTF-8 bytes") ??
    (isDraft === undefined || typeof isDraft === "boolean"
      ? undefined
      : "invalid options: isDraft must be a boolean") ??
    (body instanceof Uint8Array && body.byteLength >= 1 && body.byteLength <= MAX_CAPTION_BYTES
      ? undefined
      : "invalid options: body must be a Uint8Array between 1 byte and 20 MiB") ??
    (typeof mimeType === "string" && CAPTION_MIME_TYPE.test(mimeType)
      ? undefined
      : "invalid options: mimeType must be a text/* or application/* type")
  if (problem !== undefined) return failed(problem)
  const transport = createJsonTransport(options)
  if (typeof transport === "string") return failed(transport)

  const snippet = {
    videoId,
    language,
    name,
    ...(isDraft !== undefined ? { isDraft } : {}),
  }
  const { boundary, payload } = buildMultipartRelated(JSON.stringify({ snippet }), mimeType, body)
  const outcome = await sendJson(transport, {
    service: "youtube",
    method: "POST",
    url: CAPTIONS_UPLOAD,
    headers: new Headers({
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      "Content-Type": `multipart/related; boundary=${boundary}`,
    }),
    body: payload,
    maxBytes: MAX_BYTES,
    idempotent: false,
    readBody: true,
    secrets: [accessToken],
    detail: googleDetail,
  })
  if (!outcome.ok) {
    return failed(outcome.message, outcome.status === 401 ? "unauthorized" : "failed")
  }
  const answer = CaptionAnswer(outcome.body)
  if (answer instanceof type.errors) return failed("youtube caption answer is malformed")
  const draft = (answer.snippet as Record<string, unknown> | null | undefined)?.isDraft
  return {
    success: true,
    output: {
      id: answer.id,
      ...pickText(answer.snippet, "videoId"),
      ...pickText(answer.snippet, "language"),
      ...pickText(answer.snippet, "name"),
      ...(typeof draft === "boolean" ? { isDraft: draft } : {}),
    },
    error: "",
  }
}

/**
 * Sets a custom thumbnail image on a YouTube video. Never throws.
 *
 * Overwrites any existing custom thumbnail, so `429`, `5xx`, a timeout and a dropped connection are
 * retried. `code` is `"unauthorized"` on HTTP `401`.
 */
export const setYoutubeThumbnail = async (
  options: SetYoutubeThumbnailOptions,
): Promise<YoutubeThumbnailResult> => {
  const failed = (error: string, code: YoutubeThumbnailErrorCode = "failed") => ({
    ...failure(error),
    code,
  })
  if (typeof options !== "object" || options === null) {
    return failed("invalid options: expected an options object")
  }
  const { accessToken, videoId, body, mimeType } = options
  const normalizedMime = typeof mimeType === "string" ? mimeType.toLowerCase() : ""
  const problem = checkString(accessToken, "accessToken") ??
    (typeof videoId === "string" && VIDEO_ID.test(videoId)
      ? undefined
      : "invalid options: videoId must be a video id") ??
    (body instanceof Uint8Array && body.byteLength >= MIN_THUMBNAIL_BYTES &&
        body.byteLength <= MAX_THUMBNAIL_BYTES
      ? undefined
      : "invalid options: body must be a Uint8Array between 4 bytes and 50 MiB") ??
    (THUMBNAIL_MIME_TYPES.has(normalizedMime)
      ? undefined
      : "invalid options: mimeType must be image/jpeg, image/png or application/octet-stream")
  if (problem !== undefined) return failed(problem)
  const transport = createJsonTransport(options)
  if (typeof transport === "string") return failed(transport)

  const url = `${THUMBNAIL_UPLOAD}?uploadType=media&videoId=${encodeURIComponent(videoId)}`
  const outcome = await sendJson(transport, {
    service: "youtube",
    method: "POST",
    url,
    headers: new Headers({
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      "Content-Type": normalizedMime,
    }),
    body: copyBytes(body),
    maxBytes: MAX_BYTES,
    idempotent: true,
    readBody: true,
    secrets: [accessToken],
    detail: googleDetail,
  })
  if (!outcome.ok) {
    return failed(outcome.message, outcome.status === 401 ? "unauthorized" : "failed")
  }
  const thumbnails = parseThumbnails(outcome.body)
  if (thumbnails === undefined) return failed("youtube thumbnail answer is malformed")
  return { success: true, output: thumbnails, error: "" }
}
