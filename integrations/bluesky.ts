/**
 * Bluesky (AT Protocol): sign in with an app password, post a link with its card or a video, find
 * that post again, and read back how it did.
 *
 * - **`createBlueskySession({ service?, identifier, appPassword, … })`** calls
 *   `com.atproto.server.createSession` on `service` (`https://bsky.social` by default) and answers
 *   `{ service, did, handle, accessJwt, pds? }`. The access token lasts about two hours and is not
 *   refreshed here: sign in once per run. `pds` is the account's own server, when the answer names
 *   it: a `bsky.social` account lives on another host, and a video upload must name that host.
 * - **`uploadBlueskyBlob({ session, data, mimeType, … })`** uploads a card image
 *   (`com.atproto.repo.uploadBlob`, an image of at most 1,000,000 bytes) and answers the blob to
 *   pass as `link.thumbBlob`.
 * - **`postBlueskyLink({ session, text, link: { uri, title, description, thumbBlob? }, langs?,
 *   createdAt?, … })`** creates an `app.bsky.feed.post` record (`com.atproto.repo.createRecord`)
 *   with an `app.bsky.embed.external` card. When `link.uri` appears in `text`, its first whole
 *   occurrence (not part of a longer URL) gets a link facet, with the UTF-8 byte offsets the
 *   protocol counts in. Text over 300 graphemes or 3,000 UTF-8 bytes is refused, as the post
 *   lexicon limits it. Answers `{ uri, cid, url }`: the `at://` address, the record's content id
 *   and the `https://bsky.app/profile/<did>/post/<rkey>` page.
 * - **`uploadBlueskyVideo({ session, data, uploadTimeoutMs?, processingTimeoutMs?, … })`** asks for
 *   the account's daily limits, uploads an MP4 of at most {@link BLUESKY_MAX_VIDEO_BYTES} bytes to
 *   Bluesky's video service ({@link BLUESKY_VIDEO_SERVICE}), waits for the processing job and
 *   answers the blob to pass as `video.blob`. Uploading the same file again is safe: the service
 *   answers the video it already has.
 * - **`postBlueskyVideo({ session, text, video: { blob, alt?, aspectRatio? }, link?, langs?,
 *   createdAt?, … })`** posts `text` with that video (`app.bsky.embed.video`). `link` gets the same
 *   facet as in `postBlueskyLink`. A video post has no card, so `findBlueskyPostByLink` finds it
 *   only when `link` stands in `text`.
 * - **`findBlueskyPostByLink({ actor, uri, maxPages?, … })`** reads the author's feed
 *   (`app.bsky.feed.getAuthorFeed`, 100 posts a page, {@link BLUESKY_FEED_PAGES} pages by default)
 *   and answers the author's own post whose card or link facet points at `uri`, or `null`.
 *   `actor` is a DID or handle; pass `session.did`.
 * - **`readBlueskyPostResults({ uri, … })`** reads `app.bsky.feed.getPosts` and answers
 *   `{ views: null, reactions: likes, comments: replies, score: null, reposts, quotes }`. `uri`
 *   names the author by DID (`at://did:plc:…/app.bsky.feed.post/<rkey>`) or by handle
 *   (`at://name.bsky.social/app.bsky.feed.post/<rkey>`, the form a `bsky.app` link gives); a
 *   handle is resolved to its DID first.
 * - **`resolveBlueskyHandle({ handle, … })`** calls `com.atproto.identity.resolveHandle` and
 *   answers the account's DID. Handles are case-insensitive, so it asks in lower case.
 * - **Look up before posting.** Creating a record is not idempotent: only `429` is retried, and
 *   after a `5xx`, a timeout or a dropped connection the error says the post may exist. The
 *   lookup only sees posts the AppView has indexed, which takes a few seconds after a post.
 * - **Reading needs no token.** The lookup, the handle and the results go to the public AppView
 *   (`https://public.api.bsky.app` by default), with no `Authorization` header.
 * - **Secrets stay secret.** The app password goes only into the sign-in body and the access
 *   token only into its header, on the account's host: the video service gets short-lived service
 *   tokens instead, each for one method. A redirect is refused rather than followed, transport
 *   errors carry only the error class, and the server's error text is cleaned, capped at 200
 *   characters and has every one of them replaced by `<REDACTED:TOKEN>`.
 * - **Answers are checked.** Bodies are read under a byte cap and validated with arktype; every
 *   host setting must be a bare `https` origin.
 * - **Hosts must be public.** Without a caller's `fetch`, every function first checks that its
 *   host (`service`, `session.service` or `appView`) resolves only to public addresses, so a
 *   host setting that a user typed, or one that names a private host, cannot reach a private
 *   network. A caller that passes `fetch` owns that check.
 * - **The check does not stop DNS rebinding.** The request that follows hands the host name to
 *   `fetch`, which looks it up again, and the platform `fetch` cannot be pinned to the address
 *   that was checked. A host whose DNS answers a public address first and a private one second
 *   passes the check. An app that takes a host setting from its users runs with Deno's
 *   `--deny-net` list (`denyNetFlag()` from `@spy4x/net/url-policy`; "The second lookup, and
 *   how to close it" in `@spy4x/net/safe-fetch`) or sends these requests through an egress proxy.
 * - `429` is waited out with `Retry-After`, up to 30 s; reads, sign-in and uploads also retry
 *   `5xx` and timeouts. Three attempts at most. Every function answers `{ success, output, error }`
 *   and never throws.
 *
 * @example
 * ```ts
 * declare const appPassword: string, postUrl: string, title: string, description: string
 *
 * const signedIn = await createBlueskySession({ identifier: "seed.example.com", appPassword })
 * if (!signedIn.success) throw new Error(signedIn.error)
 * const session = signedIn.output
 * const found = await findBlueskyPostByLink({ actor: session.did, uri: postUrl })
 * if (found.success && found.output === null) {
 *   await postBlueskyLink({
 *     session,
 *     text: `New post: ${postUrl}`,
 *     link: { uri: postUrl, title, description },
 *   })
 * }
 * ```
 *
 * @module
 */

import { uuidV7 } from "@spy4x/platform/universal/uuid"
import { type } from "arktype"
import {
  cleanText,
  createJsonTransport,
  failure,
  httpsOrigin,
  type JsonClientOptions,
  type JsonOutcome,
  type JsonRequest,
  sendJson,
  TOKEN_SHAPE,
  webUrl,
} from "./_json-request.ts"
import type { PostTransport } from "./_post.ts"
import { checkPublicOrigin } from "./_public-host.ts"
import type { ShareResults } from "./share-results.ts"

const SERVICE = "bluesky"

/** Where an account signs in when no `service` is given. */
export const BLUESKY_DEFAULT_SERVICE = "https://bsky.social"

/** The public AppView, which answers reads without a token. */
export const BLUESKY_PUBLIC_APPVIEW = "https://public.api.bsky.app"

/** The post lexicon's limit on `text`, in graphemes. */
export const BLUESKY_MAX_GRAPHEMES = 300

/** The post lexicon's limit on `text`, in UTF-8 bytes. */
export const BLUESKY_MAX_TEXT_BYTES = 3000

/** The largest image an external card's `thumb` takes. */
export const BLUESKY_MAX_THUMB_BYTES = 1_000_000

/** The largest video a post takes. */
export const BLUESKY_MAX_VIDEO_BYTES = 300_000_000

/** The host that takes and processes every account's videos. */
export const BLUESKY_VIDEO_SERVICE = "https://video.bsky.app"

/** Feed pages {@link findBlueskyPostByLink} reads by default: the latest 1,000 posts. */
export const BLUESKY_FEED_PAGES = 10

const FEED_PAGE_SIZE = 100
const MAX_PAGES_LIMIT = 100
const MAX_SMALL_BYTES = 256 * 1024
const MAX_PAGE_BYTES = 8 * 1024 * 1024
const VIDEO_TIMEOUT_MS = 300_000
const VIDEO_POLL_MS = 2_000
const UPLOAD_TOKEN_SECONDS = 30 * 60

/** A signed-in account. `accessJwt` is a credential: never log or store it. */
export interface BlueskySession {
  /** The host the session was made on; writes go there. */
  service: string
  /** The account's permanent id, `did:plc:…`. */
  did: string
  /** The account's handle, such as `name.bsky.social`. */
  handle: string
  /** The bearer token for this session's writes. */
  accessJwt: string
  /** The `https` origin of the account's own server, when the sign-in answer names it. */
  pds?: string
}

/** An uploaded blob, as the protocol references it from a record. */
export interface BlueskyBlob {
  /** Always `blob`. */
  $type: "blob"
  /** The blob's content id. */
  ref: { $link: string }
  /** The blob's media type, such as `image/png`. */
  mimeType: string
  /** The blob's size in bytes. */
  size: number
}

/** The link card. */
export interface BlueskyLinkCard {
  /** The address the card opens, `http` or `https`. */
  uri: string
  /** The card's headline. */
  title: string
  /** The card's text under the headline. */
  description: string
  /** The card image, from {@link uploadBlueskyBlob}. */
  thumbBlob?: BlueskyBlob
}

/** The video of a post. */
export interface BlueskyVideo {
  /** The uploaded video, from {@link uploadBlueskyVideo}. */
  blob: BlueskyBlob
  /** What the video shows, for people who cannot see it. */
  alt?: string
  /** The video's shape, such as `{ width: 9, height: 16 }`; whole numbers from 1. */
  aspectRatio?: { width: number; height: number }
}

/** A post: its `at://` address, content id and public page. */
export interface BlueskyPostRef {
  /** The post's `at://` address. */
  uri: string
  /** The content id of the post's current version. */
  cid: string
  /** The post's page on bsky.app. */
  url: string
}

/** {@link ShareResults} with Bluesky's own counts: likes are `reactions`, replies `comments`. */
export interface BlueskyPostResults extends ShareResults {
  /** Bluesky does not count views. */
  views: null
  /** Bluesky has no score. */
  score: null
  /** Reposts, or `null` when the answer had no count. */
  reposts: number | null
  /** Quote posts, or `null` when the answer had no count. */
  quotes: number | null
}

/** Options for {@link createBlueskySession}. */
export interface CreateBlueskySessionOptions extends JsonClientOptions {
  /** The account's host, a bare `https` origin; {@link BLUESKY_DEFAULT_SERVICE} by default. */
  service?: string
  /** Handle, DID or email. */
  identifier: string
  /** An app password from Settings → App passwords, never the account password. Never logged. */
  appPassword: string
}

/** Options for {@link uploadBlueskyBlob}. */
export interface UploadBlueskyBlobOptions extends JsonClientOptions {
  /** The signed-in account, from {@link createBlueskySession}. */
  session: BlueskySession
  /** The file's bytes. */
  data: Uint8Array<ArrayBuffer>
  /** An image type, such as `image/png`. */
  mimeType: string
}

/** Options for {@link postBlueskyLink}. */
export interface PostBlueskyLinkOptions extends JsonClientOptions {
  /** The signed-in account, from {@link createBlueskySession}. */
  session: BlueskySession
  /** The post's text. */
  text: string
  /** The card the post shows for its link. */
  link: BlueskyLinkCard
  /** Up to three language tags, such as `en` or `pt-BR`. */
  langs?: readonly string[]
  /** An ISO 8601 timestamp; now when left out. */
  createdAt?: string
}

/** Options for {@link uploadBlueskyVideo}. */
export interface UploadBlueskyVideoOptions extends JsonClientOptions {
  /** The signed-in account, from {@link createBlueskySession}. */
  session: BlueskySession
  /** The MP4 file's bytes. */
  data: Uint8Array<ArrayBuffer>
  /** Limit for sending the video, retries included; 5 minutes by default. */
  uploadTimeoutMs?: number
  /** Limit for waiting until the video is processed; 5 minutes by default. */
  processingTimeoutMs?: number
}

/** Options for {@link postBlueskyVideo}. */
export interface PostBlueskyVideoOptions extends JsonClientOptions {
  /** The signed-in account, from {@link createBlueskySession}. */
  session: BlueskySession
  /** The post's text. */
  text: string
  /** The video the post shows. */
  video: BlueskyVideo
  /** An `http` or `https` address that becomes a link where it stands in `text`. */
  link?: string
  /** Up to three language tags, such as `en` or `pt-BR`. */
  langs?: readonly string[]
  /** An ISO 8601 timestamp; now when left out. */
  createdAt?: string
}

/** Options for {@link findBlueskyPostByLink}. */
export interface FindBlueskyPostByLinkOptions extends JsonClientOptions {
  /** The author: a DID or a handle. */
  actor: string
  /** The address the post links to. */
  uri: string
  /** Feed pages to read, 100 posts each; {@link BLUESKY_FEED_PAGES} by default, 100 at most. */
  maxPages?: number
  /** A bare `https` origin; {@link BLUESKY_PUBLIC_APPVIEW} by default. */
  appView?: string
}

/** Options for {@link readBlueskyPostResults}. */
export interface ReadBlueskyPostResultsOptions extends JsonClientOptions {
  /**
   * The post's `at://` address, with the author's DID or handle:
   * `at://did:plc:…/app.bsky.feed.post/<rkey>` or `at://name.bsky.social/app.bsky.feed.post/<rkey>`.
   * A handle costs one more request, to resolve it.
   */
  uri: string
  /** A bare `https` origin; {@link BLUESKY_PUBLIC_APPVIEW} by default. */
  appView?: string
}

/** Options for {@link resolveBlueskyHandle}. */
export interface ResolveBlueskyHandleOptions extends JsonClientOptions {
  /** A handle such as `name.bsky.social`, in any case. */
  handle: string
  /** A bare `https` origin; {@link BLUESKY_PUBLIC_APPVIEW} by default. */
  appView?: string
}

/** Outcome of {@link createBlueskySession}. */
export type BlueskySessionResult =
  | { success: true; output: BlueskySession; error: "" }
  | { success: false; output: null; error: string }

/** Outcome of {@link uploadBlueskyBlob} and {@link uploadBlueskyVideo}. */
export type BlueskyBlobResult =
  | { success: true; output: BlueskyBlob; error: "" }
  | { success: false; output: null; error: string }

/** Outcome of {@link postBlueskyLink} and {@link postBlueskyVideo}. */
export type BlueskyPostResult =
  | { success: true; output: BlueskyPostRef; error: "" }
  | { success: false; output: null; error: string }

/** Outcome of {@link findBlueskyPostByLink}: `null` when none of the pages read has the link. */
export type BlueskyFindResult =
  | { success: true; output: BlueskyPostRef | null; error: "" }
  | { success: false; output: null; error: string }

/** Outcome of {@link resolveBlueskyHandle}: the account's DID. */
export type BlueskyHandleResult =
  | { success: true; output: string; error: "" }
  | { success: false; output: null; error: string }

/** Outcome of {@link readBlueskyPostResults}. */
export type BlueskyResultsResult =
  | { success: true; output: BlueskyPostResults; error: "" }
  | { success: false; output: null; error: string }

const RKEY = "([A-Za-z0-9._:~-]{1,512})"
const POST_URI = new RegExp(
  `^at://(did:[a-z]+:[A-Za-z0-9._:%-]+)/app\\.bsky\\.feed\\.post/${RKEY}$`,
)
/** A post address whose authority is a DID or a handle, checked against both below. */
const POST_ADDRESS = new RegExp(`^at://([^/]+)/app\\.bsky\\.feed\\.post/${RKEY}$`)
const DID = /^did:[a-z]+:[A-Za-z0-9._:%-]+$/
const HANDLE = /^[A-Za-z0-9.-]{1,253}$/
const LANG = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/

const Blob = type({
  $type: "'blob'",
  ref: { $link: "string > 0" },
  mimeType: "string > 0",
  size: "number.integer >= 0",
})

/**
 * `blob` with its documented fields only: it goes into a public post, and a server chose what else
 * it holds. Not arktype's `"+": "delete"`, which keeps a `constructor` field and overflows the
 * stack on a deeply nested one.
 */
const bareBlob = ({ $type, ref, mimeType, size }: BlueskyBlob): BlueskyBlob => ({
  $type,
  ref: { $link: ref.$link },
  mimeType,
  size,
})

const Session = type({
  did: DID,
  handle: "string > 0",
  accessJwt: TOKEN_SHAPE,
  "didDoc?": "unknown",
})
const DidDoc = type({ service: type({ id: "string", serviceEndpoint: "unknown" }).array() })
const SessionInput = type({
  service: "string",
  did: DID,
  handle: "string",
  accessJwt: TOKEN_SHAPE,
})

const LinkInput = type({
  uri: "string",
  title: "string",
  description: "string",
  "thumbBlob?": Blob,
})

const Side = "number.integer >= 1"
const VideoBlob = Blob.and({ mimeType: "'video/mp4'" })
const VideoInput = type({
  blob: VideoBlob,
  "alt?": "string | undefined",
  "aspectRatio?": type({ width: Side, height: Side }).or("undefined"),
})

const ServiceToken = type({ token: TOKEN_SHAPE })
const VideoLimits = type({
  canUpload: "boolean",
  "remainingDailyVideos?": "number",
  "remainingDailyBytes?": "number",
  "message?": "string",
  "error?": "string",
})
const VideoJob = type({
  "jobId?": "string",
  "state?": "string",
  "blob?": VideoBlob,
  "message?": "string",
  "error?": "string",
  "failureCode?": "string",
})

const Created = type({ uri: POST_URI, cid: "string > 0" })

const LinkFeature = type({ $type: "string", "uri?": "unknown" })
const PostRecord = type({
  "embed?": type({ $type: "string", "external?": { uri: "unknown" } }),
  "facets?": type({ features: LinkFeature.array() }).array(),
})
const FeedPage = type({
  "cursor?": "string",
  feed: type({
    post: {
      uri: "string",
      cid: "string",
      author: { did: "string", handle: "string" },
      record: "unknown",
    },
  }).array(),
})

const Resolved = type({ did: DID })

const Count = "number.integer >= 0"
const Posts = type({
  posts: type({
    uri: "string",
    "likeCount?": Count,
    "replyCount?": Count,
    "repostCount?": Count,
    "quoteCount?": Count,
  }).array(),
})

/** The `https://bsky.app` page of an `at://` post address. */
const toRef = (uri: string, cid: string): BlueskyPostRef | undefined => {
  const match = POST_URI.exec(uri)
  if (match === null) return undefined
  return { uri, cid, url: `https://bsky.app/profile/${match[1]}/post/${match[2]}` }
}

/** Graphemes as people count them: one emoji or accented letter is one. */
const graphemeCount = (text: string): number => {
  let count = 0
  for (const _ of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)) count++
  return count
}

const utf8 = (text: string): number => new TextEncoder().encode(text).byteLength

/**
 * What may follow a whole URL: closing punctuation, if any, then the end, a space, `<`, `>`, `…`
 * or an emoji.
 */
const URL_END = /^[.,;:!?)\]}'"]*(?:$|\s|[<>…]|\p{Extended_Pictographic})/u

/**
 * What may come before a whole URL: the start or a space, then opening punctuation, if any. A `(`
 * may also follow a word (`見て(`, `docs:(`), as long as that word holds no `://`, so a link glued
 * into a longer URL (`…?to=(…`) still does not count.
 */
const URL_START = /(?:^|\s)(?:(?:(?!:\/\/)\S)*\()?[(\[{'"<]*$/u

/**
 * A link facet over the first whole occurrence of `uri` in `text`, or `undefined`. An occurrence
 * inside a longer URL (`…/hello-world`, `…?to=…/hello` or `…?to=(…/hello` for `…/hello`) is
 * skipped.
 */
const linkFacet = (text: string, uri: string) => {
  let at = text.indexOf(uri)
  const whole = (index: number) =>
    URL_START.test(text.slice(0, index)) && URL_END.test(text.slice(index + uri.length))
  while (at !== -1 && !whole(at)) at = text.indexOf(uri, at + 1)
  if (at === -1) return undefined
  const byteStart = utf8(text.slice(0, at))
  return {
    index: { byteStart, byteEnd: byteStart + utf8(uri) },
    features: [{ $type: "app.bsky.richtext.facet#link", uri }],
  }
}

const transportOf = (options: JsonClientOptions): PostTransport | string =>
  typeof options !== "object" || options === null
    ? "invalid options: expected an options object"
    : createJsonTransport(options)

/** Checks a session passed in; returns its write host, or why it is invalid. */
const checkSession = (session: unknown) => {
  const parsed = SessionInput(session)
  if (parsed instanceof type.errors) return "invalid options: session is not a Bluesky session"
  const service = httpsOrigin(parsed.service)
  if (service === undefined) return "invalid options: session.service must be an https origin"
  return { service, did: parsed.did, accessJwt: parsed.accessJwt }
}

/**
 * Without a caller's `fetch`, refuses a host that is not a public address, so a host setting taken
 * from a user cannot reach a private network. The DNS lookup gets the request timeout. A caller
 * that passes `fetch` owns this check. It does not stop DNS rebinding: see the module doc. Returns
 * why it failed, or `undefined`.
 */
const checkPublicHost = (
  origin: string,
  field: string,
  options: JsonClientOptions,
): Promise<string | undefined> =>
  options.fetch !== undefined
    ? Promise.resolve(undefined)
    : checkPublicOrigin(origin, field, options.requestTimeoutMs ?? 30_000)

const authorized = (accessJwt: string): Headers =>
  new Headers({ Accept: "application/json", Authorization: `Bearer ${accessJwt}` })

/** The `https` origin of the account's own server in its DID document, or `undefined`. */
const pdsOf = (didDoc: unknown, did: string): string | undefined => {
  const parsed = DidDoc(didDoc)
  if (parsed instanceof type.errors) return undefined
  const entry = parsed.service.find(({ id }) =>
    id === "#atproto_pds" || id === `${did}#atproto_pds`
  )
  return httpsOrigin(entry?.serviceEndpoint)
}

/** Signs in with an app password. Never throws. */
export const createBlueskySession = async (
  options: CreateBlueskySessionOptions,
): Promise<BlueskySessionResult> => {
  const transport = transportOf(options)
  if (typeof transport === "string") return failure(transport)
  const service = httpsOrigin(options.service ?? BLUESKY_DEFAULT_SERVICE)
  if (service === undefined) return failure("invalid options: service must be an https origin")
  if (typeof options.identifier !== "string" || options.identifier.trim() === "") {
    return failure("invalid options: identifier must be a non-empty string")
  }
  if (typeof options.appPassword !== "string" || options.appPassword === "") {
    return failure("invalid options: appPassword must be a non-empty string")
  }
  const notPublic = await checkPublicHost(service, "service", options)
  if (notPublic !== undefined) return failure(notPublic)
  const outcome = await sendJson(transport, {
    service: SERVICE,
    method: "POST",
    url: `${service}/xrpc/com.atproto.server.createSession`,
    headers: new Headers({ Accept: "application/json", "Content-Type": "application/json" }),
    body: JSON.stringify({ identifier: options.identifier, password: options.appPassword }),
    maxBytes: MAX_SMALL_BYTES,
    // A second session is harmless, so a lost answer may be asked again.
    idempotent: true,
    secrets: [options.appPassword],
  })
  if (!outcome.ok) return failure(outcome.message)
  const parsed = Session(outcome.body)
  if (parsed instanceof type.errors) return failure("bluesky sign-in answer has no did and token")
  const pds = pdsOf(parsed.didDoc, parsed.did)
  return {
    success: true,
    output: {
      service,
      did: parsed.did,
      handle: parsed.handle,
      accessJwt: parsed.accessJwt,
      ...(pds === undefined ? {} : { pds }),
    },
    error: "",
  }
}

/** Uploads an image for a link card. Never throws. */
export const uploadBlueskyBlob = async (
  options: UploadBlueskyBlobOptions,
): Promise<BlueskyBlobResult> => {
  const transport = transportOf(options)
  if (typeof transport === "string") return failure(transport)
  const session = checkSession(options.session)
  if (typeof session === "string") return failure(session)
  if (!(options.data instanceof Uint8Array) || options.data.byteLength === 0) {
    return failure("invalid options: data must be a non-empty Uint8Array")
  }
  if (options.data.byteLength > BLUESKY_MAX_THUMB_BYTES) {
    return failure(`invalid options: data is over ${BLUESKY_MAX_THUMB_BYTES} bytes`)
  }
  if (typeof options.mimeType !== "string" || !/^image\/[a-z0-9.+-]+$/.test(options.mimeType)) {
    return failure("invalid options: mimeType must be an image type")
  }
  const notPublic = await checkPublicHost(session.service, "session.service", options)
  if (notPublic !== undefined) return failure(notPublic)
  const headers = authorized(session.accessJwt)
  headers.set("Content-Type", options.mimeType)
  const outcome = await sendJson(transport, {
    service: SERVICE,
    method: "POST",
    url: `${session.service}/xrpc/com.atproto.repo.uploadBlob`,
    headers,
    body: options.data,
    maxBytes: MAX_SMALL_BYTES,
    // Blobs are addressed by their content: the same bytes twice are one blob.
    idempotent: true,
    secrets: [session.accessJwt],
  })
  if (!outcome.ok) return failure(outcome.message)
  const parsed = type({ blob: Blob })(outcome.body)
  if (parsed instanceof type.errors) return failure("bluesky upload answer has no blob")
  return { success: true, output: bareBlob(parsed.blob), error: "" }
}

/** `transport` with `totalBudgetMs` for one call and all its retries. */
const withBudget = (transport: PostTransport, totalBudgetMs: number): PostTransport => ({
  ...transport,
  policy: { ...transport.policy, totalBudgetMs },
})

/**
 * A job status, which the video service answers flat or under `jobStatus`. One that holds a secret
 * where it would reach a URL or a post reads as none.
 */
const readJob = (
  body: unknown,
  secrets: readonly string[],
): typeof VideoJob.infer | undefined => {
  const nested = (body as { jobStatus?: unknown } | null)?.jobStatus
  const parsed = VideoJob(nested ?? body)
  if (parsed instanceof type.errors) return undefined
  const used = [parsed.jobId, parsed.blob?.ref.$link, parsed.blob?.mimeType]
  return secrets.some((secret) => used.some((value) => value?.includes(secret)))
    ? undefined
    : parsed
}

const jobReason = (job: typeof VideoJob.infer | undefined, secrets: readonly string[]): string =>
  cleanText(job?.message ?? "", secrets) || cleanText(job?.error ?? "", secrets) ||
  cleanText(job?.failureCode ?? "", secrets)

/** What a job status settles: the blob, a failure, or `undefined` while the job runs. */
const settleJob = (
  job: typeof VideoJob.infer,
  secrets: readonly string[],
): BlueskyBlobResult | undefined => {
  if (job.blob !== undefined) return { success: true, output: bareBlob(job.blob), error: "" }
  if (job.state === "JOB_STATE_FAILED") {
    const reason = jobReason(job, secrets) || "no reason given"
    return failure(`bluesky could not process the video: ${reason}`)
  }
  if (job.state === "JOB_STATE_COMPLETED") {
    return failure("bluesky processed the video but answered no blob")
  }
  return undefined
}

/** Whether an upload answer says the service already has this video, under a job to ask for it. */
const alreadyExists = (job: typeof VideoJob.infer): boolean =>
  (job.error === "already_exists" || job.message === "already_exists") && !!job.jobId

/**
 * Uploads an MP4 for {@link postBlueskyVideo} and waits until Bluesky has processed it. Uploading
 * the same file again is safe. Never throws.
 */
export const uploadBlueskyVideo = async (
  options: UploadBlueskyVideoOptions,
): Promise<BlueskyBlobResult> => {
  const transport = transportOf(options)
  if (typeof transport === "string") return failure(transport)
  const session = checkSession(options.session)
  if (typeof session === "string") return failure(session)
  const pds = httpsOrigin(options.session.pds ?? session.service)
  if (pds === undefined) return failure("invalid options: session.pds must be an https origin")
  if (!(options.data instanceof Uint8Array) || options.data.byteLength === 0) {
    return failure("invalid options: data must be a non-empty Uint8Array")
  }
  const size = options.data.byteLength
  if (size > BLUESKY_MAX_VIDEO_BYTES) {
    return failure(`invalid options: data is over ${BLUESKY_MAX_VIDEO_BYTES} bytes`)
  }
  const { uploadTimeoutMs = VIDEO_TIMEOUT_MS, processingTimeoutMs = VIDEO_TIMEOUT_MS } = options
  for (const [name, ms] of Object.entries({ uploadTimeoutMs, processingTimeoutMs })) {
    if (!Number.isFinite(ms) || ms <= 0) {
      return failure(`invalid options: ${name} must be a positive number`)
    }
  }
  const notPublic = await checkPublicHost(session.service, "session.service", options)
  if (notPublic !== undefined) return failure(notPublic)

  const secrets = [session.accessJwt]
  const uploadToken = await authorizeVideoUpload(transport, session, pds, secrets)
  if (!uploadToken.success) return uploadToken

  const headers = authorized(uploadToken.output)
  headers.set("Content-Type", "video/mp4")
  const query = new URLSearchParams({ did: session.did, name: `${uuidV7()}.mp4` })
  const { answer, job } = await sendVideoJob(
    { ...withBudget(transport, uploadTimeoutMs), requestTimeoutMs: uploadTimeoutMs },
    {
      service: SERVICE,
      method: "POST",
      url: `${BLUESKY_VIDEO_SERVICE}/xrpc/app.bsky.video.uploadVideo?${query}`,
      headers,
      body: options.data,
      maxBytes: MAX_SMALL_BYTES,
      // The service answers the video it already has when the same bytes come twice.
      idempotent: true,
      secrets,
    },
  )
  if (job === undefined && !answer.ok) return failure(answer.message)
  if (job !== undefined && (job.blob !== undefined || !alreadyExists(job))) {
    const settled = settleJob(job, secrets)
    if (settled !== undefined) return settled
  }
  if (!job?.jobId) {
    const reason = jobReason(job, secrets)
    return failure(`bluesky answer has no video job${reason === "" ? "" : `: ${reason}`}`)
  }
  return pollVideoJob(transport, job.jobId, secrets, processingTimeoutMs)
}

const videoRead = {
  service: SERVICE,
  method: "GET",
  maxBytes: MAX_SMALL_BYTES,
  idempotent: true,
} as const

/** Checks upload limits and records both service tokens for redaction. */
const authorizeVideoUpload = async (
  transport: PostTransport,
  session: Pick<BlueskySession, "service" | "accessJwt">,
  pds: string,
  secrets: string[],
) => {
  /** Asks the account's host for a token that allows `lxm` on `aud`. */
  const serviceToken = async (query: Record<string, string>) => {
    const outcome = await sendJson(transport, {
      ...videoRead,
      url: `${session.service}/xrpc/com.atproto.server.getServiceAuth?${new URLSearchParams(
        query,
      )}`,
      headers: authorized(session.accessJwt),
      secrets,
    })
    if (!outcome.ok) return failure(outcome.message)
    const parsed = ServiceToken(outcome.body)
    if (parsed instanceof type.errors) return failure("bluesky answer has no service token")
    secrets.push(parsed.token)
    return { success: true as const, output: parsed.token }
  }

  const limitsToken = await serviceToken({
    aud: `did:web:${new URL(BLUESKY_VIDEO_SERVICE).hostname}`,
    lxm: "app.bsky.video.getUploadLimits",
  })
  if (!limitsToken.success) return limitsToken
  const limitsAnswer = await sendJson(transport, {
    ...videoRead,
    url: `${BLUESKY_VIDEO_SERVICE}/xrpc/app.bsky.video.getUploadLimits`,
    headers: authorized(limitsToken.output),
    secrets,
  })
  if (!limitsAnswer.ok) return failure(limitsAnswer.message)
  const limits = VideoLimits(limitsAnswer.body)
  if (limits instanceof type.errors) return failure("bluesky answer has no upload limits")
  // Only the upload can tell whether this file already exists and needs no daily allowance.
  if (!limits.canUpload) {
    const reason = cleanText(limits.message ?? "", secrets) ||
      cleanText(limits.error ?? "", secrets)
    return failure(
      `bluesky refuses video uploads for this account${reason === "" ? "" : `: ${reason}`}`,
    )
  }

  return serviceToken({
    aud: `did:web:${new URL(pds).hostname}`,
    lxm: "com.atproto.repo.uploadBlob",
    exp: String(Math.floor(Date.now() / 1000) + UPLOAD_TOKEN_SECONDS),
  })
}

/** Keep a usable job from an error across retries of this request only. */
const sendVideoJob = async (transport: PostTransport, request: JsonRequest) => {
  const { secrets } = request
  let known: typeof VideoJob.infer | undefined
  const detail = (body: unknown) => {
    const job = readJob(body, secrets)
    if (job !== undefined && (job.blob !== undefined || alreadyExists(job))) known = job
    return jobReason(job, secrets)
  }
  const answer = await sendJson(transport, { ...request, detail })
  return { answer, job: answer.ok ? readJob(answer.body, secrets) : known }
}

/** Poll until the job settles or the processing budget runs out. */
const pollVideoJob = async (
  transport: PostTransport,
  jobId: string,
  secrets: readonly string[],
  processingTimeoutMs: number,
): Promise<BlueskyBlobResult> => {
  const deadline = Date.now() + processingTimeoutMs
  const polls = Math.ceil(processingTimeoutMs / VIDEO_POLL_MS)
  for (let poll = 1; poll <= polls && Date.now() < deadline; poll++) {
    const left = Math.min(deadline - Date.now(), transport.policy.totalBudgetMs)
    const { answer, job: status } = await sendVideoJob(withBudget(transport, left), {
      ...videoRead,
      url: `${BLUESKY_VIDEO_SERVICE}/xrpc/app.bsky.video.getJobStatus?${new URLSearchParams({
        jobId,
      })}`,
      headers: new Headers({ Accept: "application/json" }),
      secrets,
    })
    if (answer.ok && status === undefined) return failure("bluesky answer has no video job")
    const done = status && settleJob(status, secrets)
    if (done !== undefined) return done
    if (!answer.ok) {
      // No answer because the time ran out is the same as no blob by then.
      if (answer.status === undefined && Date.now() >= deadline) break
      return failure(answer.message)
    }
    if (status?.error && !status.state) {
      const reason = cleanText(status.message ?? "", secrets) || cleanText(status.error, secrets)
      return failure(`bluesky could not process the video: ${reason}`)
    }
    if (poll < polls) {
      try {
        await transport.sleep(VIDEO_POLL_MS)
      } catch {
        return failure("bluesky video wait failed")
      }
    }
  }
  return failure(`bluesky was still processing the video after ${processingTimeoutMs} ms`)
}

/**
 * Checks and creates a post. `readEmbed` checks what the post shows and answers its embed, with the
 * link that gets a facet, or why it is invalid; it runs after the text check.
 */
const createPost = async (
  options:
    & JsonClientOptions
    & Pick<PostBlueskyLinkOptions, "session" | "text" | "langs" | "createdAt">,
  readEmbed: () => { embed: object; link?: string } | string,
): Promise<BlueskyPostResult> => {
  const transport = transportOf(options)
  if (typeof transport === "string") return failure(transport)
  const session = checkSession(options.session)
  if (typeof session === "string") return failure(session)
  const { text } = options
  if (typeof text !== "string" || text.trim() === "") {
    return failure("invalid post: text must be a non-empty string")
  }
  if (graphemeCount(text) > BLUESKY_MAX_GRAPHEMES || utf8(text) > BLUESKY_MAX_TEXT_BYTES) {
    return failure(
      `invalid post: text is over ${BLUESKY_MAX_GRAPHEMES} graphemes or ${BLUESKY_MAX_TEXT_BYTES} bytes`,
    )
  }
  const shown = readEmbed()
  if (typeof shown === "string") return failure(shown)
  const langs = options.langs ?? []
  if (!Array.isArray(langs) || langs.length > 3 || !langs.every((l) => LANG.test(l))) {
    return failure("invalid post: langs must be at most three language tags")
  }
  const createdAt = options.createdAt ?? new Date().toISOString()
  if (typeof createdAt !== "string" || Number.isNaN(Date.parse(createdAt))) {
    return failure("invalid post: createdAt must be an ISO 8601 timestamp")
  }

  const notPublic = await checkPublicHost(session.service, "session.service", options)
  if (notPublic !== undefined) return failure(notPublic)

  const facet = shown.link === undefined ? undefined : linkFacet(text, shown.link)
  const record = {
    $type: "app.bsky.feed.post",
    text,
    createdAt,
    ...(langs.length === 0 ? {} : { langs }),
    ...(facet === undefined ? {} : { facets: [facet] }),
    embed: shown.embed,
  }
  const headers = authorized(session.accessJwt)
  headers.set("Content-Type", "application/json")
  const outcome = await sendJson(transport, {
    service: SERVICE,
    method: "POST",
    url: `${session.service}/xrpc/com.atproto.repo.createRecord`,
    headers,
    body: JSON.stringify({ repo: session.did, collection: "app.bsky.feed.post", record }),
    maxBytes: MAX_SMALL_BYTES,
    idempotent: false,
    secrets: [session.accessJwt],
  })
  if (!outcome.ok) {
    return failure(
      outcome.uncertain
        ? `${outcome.message}; the post may exist, look it up before posting again`
        : outcome.message,
    )
  }
  const parsed = Created(outcome.body)
  const ref = parsed instanceof type.errors ? undefined : toRef(parsed.uri, parsed.cid)
  if (ref === undefined) {
    return failure("bluesky answer has no post uri and cid; the post may exist, look it up")
  }
  return { success: true, output: ref, error: "" }
}

/** Posts `text` with a link card. Not idempotent: look the link up first. Never throws. */
export const postBlueskyLink = (options: PostBlueskyLinkOptions): Promise<BlueskyPostResult> =>
  createPost(options, () => {
    const link = LinkInput(options.link)
    if (link instanceof type.errors) return `invalid link: ${link.summary}`
    if (webUrl(link.uri) === undefined) return "invalid link: uri must be an http or https URL"
    return {
      link: link.uri,
      embed: {
        $type: "app.bsky.embed.external",
        external: {
          uri: link.uri,
          title: link.title,
          description: link.description,
          ...(link.thumbBlob === undefined ? {} : { thumb: bareBlob(link.thumbBlob) }),
        },
      },
    }
  })

/**
 * Posts `text` with a video from {@link uploadBlueskyVideo}. Not idempotent: look the link up
 * first. Never throws.
 *
 * @example
 * ```ts
 * declare const session: BlueskySession, mp4: Uint8Array<ArrayBuffer>, postUrl: string
 *
 * const uploaded = await uploadBlueskyVideo({ session, data: mp4 })
 * if (!uploaded.success) throw new Error(uploaded.error)
 * await postBlueskyVideo({
 *   session,
 *   text: `Watch the demo: ${postUrl}`,
 *   link: postUrl,
 *   video: { blob: uploaded.output, alt: "The demo", aspectRatio: { width: 9, height: 16 } },
 * })
 * ```
 */
export const postBlueskyVideo = (options: PostBlueskyVideoOptions): Promise<BlueskyPostResult> =>
  createPost(options, () => {
    const video = VideoInput(options.video)
    if (video instanceof type.errors) return `invalid video: ${video.summary}`
    if (options.link !== undefined && webUrl(options.link) === undefined) {
      return "invalid post: link must be an http or https URL"
    }
    return {
      link: options.link,
      embed: {
        $type: "app.bsky.embed.video",
        video: bareBlob(video.blob),
        // Left out of the JSON when `undefined`.
        alt: video.alt,
        aspectRatio: video.aspectRatio,
      },
    }
  })

/** Whether a feed record's card or one of its link facets points at `wanted`. */
const linksTo = (record: unknown, wanted: string): boolean => {
  const parsed = PostRecord(record)
  if (parsed instanceof type.errors) return false
  const same = (uri: unknown) => webUrl(uri)?.href === wanted
  if (parsed.embed?.$type === "app.bsky.embed.external" && same(parsed.embed.external?.uri)) {
    return true
  }
  return (parsed.facets ?? []).some((facet) =>
    facet.features.some((f) => f.$type === "app.bsky.richtext.facet#link" && same(f.uri))
  )
}

const readFrom = (transport: PostTransport, url: string): Promise<JsonOutcome> =>
  sendJson(transport, {
    service: SERVICE,
    method: "GET",
    url,
    headers: new Headers({ Accept: "application/json" }),
    maxBytes: MAX_PAGE_BYTES,
    idempotent: true,
    secrets: [],
  })

/**
 * Finds the author's own post that links to `uri`, among the latest `maxPages` pages of their
 * feed. Reposts of other people's posts are skipped. A malformed page fails the lookup rather
 * than reading as "not found", so a caller never posts twice because of an answer it could not
 * read. Never throws.
 */
export const findBlueskyPostByLink = async (
  options: FindBlueskyPostByLinkOptions,
): Promise<BlueskyFindResult> => {
  const transport = transportOf(options)
  if (typeof transport === "string") return failure(transport)
  const appView = httpsOrigin(options.appView ?? BLUESKY_PUBLIC_APPVIEW)
  if (appView === undefined) return failure("invalid options: appView must be an https origin")
  const actor = options.actor
  if (typeof actor !== "string" || !(DID.test(actor) || HANDLE.test(actor))) {
    return failure("invalid options: actor must be a DID or a handle")
  }
  const wanted = webUrl(options.uri)?.href
  if (wanted === undefined) return failure("invalid options: uri must be an http or https URL")
  const maxPages = options.maxPages ?? BLUESKY_FEED_PAGES
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_PAGES_LIMIT) {
    return failure(`invalid options: maxPages must be an integer from 1 to ${MAX_PAGES_LIMIT}`)
  }
  const notPublic = await checkPublicHost(appView, "appView", options)
  if (notPublic !== undefined) return failure(notPublic)

  const isAuthor = (author: { did: string; handle: string }) =>
    author.did === actor || author.handle.toLowerCase() === actor.toLowerCase()
  let cursor: string | undefined
  for (let page = 1; page <= maxPages; page++) {
    const query = new URLSearchParams({ actor, limit: String(FEED_PAGE_SIZE) })
    if (cursor !== undefined) query.set("cursor", cursor)
    const outcome = await readFrom(
      transport,
      `${appView}/xrpc/app.bsky.feed.getAuthorFeed?${query}`,
    )
    if (!outcome.ok) return failure(outcome.message)
    const parsed = FeedPage(outcome.body)
    if (parsed instanceof type.errors) return failure(`bluesky feed page ${page} is malformed`)
    const match = parsed.feed.find(({ post }) =>
      isAuthor(post.author) && linksTo(post.record, wanted)
    )
    if (match !== undefined) {
      const ref = toRef(match.post.uri, match.post.cid)
      if (ref === undefined) return failure("bluesky feed has a post with an invalid uri")
      return { success: true, output: ref, error: "" }
    }
    if (!parsed.cursor) break
    cursor = parsed.cursor
  }
  return { success: true, output: null, error: "" }
}

/** Resolves a lower-cased handle to its DID; answers the DID or why it failed. */
const resolveHandle = async (
  transport: PostTransport,
  appView: string,
  handle: string,
): Promise<{ did: string } | { error: string }> => {
  const query = new URLSearchParams({ handle })
  const outcome = await readFrom(
    transport,
    `${appView}/xrpc/com.atproto.identity.resolveHandle?${query}`,
  )
  if (!outcome.ok) return { error: `bluesky handle ${handle} did not resolve: ${outcome.message}` }
  const parsed = Resolved(outcome.body)
  if (parsed instanceof type.errors) return { error: `bluesky answer for ${handle} has no did` }
  return { did: parsed.did }
}

/** Resolves a handle, such as `name.bsky.social`, to the account's DID. Never throws. */
export const resolveBlueskyHandle = async (
  options: ResolveBlueskyHandleOptions,
): Promise<BlueskyHandleResult> => {
  const transport = transportOf(options)
  if (typeof transport === "string") return failure(transport)
  const appView = httpsOrigin(options.appView ?? BLUESKY_PUBLIC_APPVIEW)
  if (appView === undefined) return failure("invalid options: appView must be an https origin")
  if (typeof options.handle !== "string" || !HANDLE.test(options.handle)) {
    return failure("invalid options: handle must be a handle such as name.bsky.social")
  }
  const notPublic = await checkPublicHost(appView, "appView", options)
  if (notPublic !== undefined) return failure(notPublic)
  const resolved = await resolveHandle(transport, appView, options.handle.toLowerCase())
  if ("error" in resolved) return failure(resolved.error)
  return { success: true, output: resolved.did, error: "" }
}

/**
 * Reads a post's likes, replies, reposts and quotes from the public AppView. A handle in the
 * address is resolved to its DID first. Never throws.
 */
export const readBlueskyPostResults = async (
  options: ReadBlueskyPostResultsOptions,
): Promise<BlueskyResultsResult> => {
  const transport = transportOf(options)
  if (typeof transport === "string") return failure(transport)
  const appView = httpsOrigin(options.appView ?? BLUESKY_PUBLIC_APPVIEW)
  if (appView === undefined) return failure("invalid options: appView must be an https origin")
  const address = typeof options.uri === "string" ? POST_ADDRESS.exec(options.uri) : null
  const [, authority = "", rkey = ""] = address ?? []
  if (!DID.test(authority) && !HANDLE.test(authority)) {
    return failure("invalid options: uri must be an at:// post address")
  }
  const notPublic = await checkPublicHost(appView, "appView", options)
  if (notPublic !== undefined) return failure(notPublic)
  let did = authority
  if (!DID.test(authority)) {
    const resolved = await resolveHandle(transport, appView, authority.toLowerCase())
    if ("error" in resolved) return failure(resolved.error)
    did = resolved.did
  }
  const uri = `at://${did}/app.bsky.feed.post/${rkey}`
  const query = new URLSearchParams({ uris: uri })
  const outcome = await readFrom(transport, `${appView}/xrpc/app.bsky.feed.getPosts?${query}`)
  if (!outcome.ok) return failure(outcome.message)
  const parsed = Posts(outcome.body)
  if (parsed instanceof type.errors) return failure("bluesky answer is not a list of posts")
  const post = parsed.posts.find((entry) => entry.uri === uri)
  if (post === undefined) return failure("bluesky post not found; it may have been deleted")
  return {
    success: true,
    output: {
      views: null,
      reactions: post.likeCount ?? null,
      comments: post.replyCount ?? null,
      score: null,
      reposts: post.repostCount ?? null,
      quotes: post.quoteCount ?? null,
    },
    error: "",
  }
}
