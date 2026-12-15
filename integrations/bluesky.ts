/**
 * Bluesky (AT Protocol): sign in with an app password, post a link with its card, find that post
 * again, and read back how it did.
 *
 * - **`createBlueskySession({ service?, identifier, appPassword, … })`** calls
 *   `com.atproto.server.createSession` on `service` (`https://bsky.social` by default) and answers
 *   `{ service, did, handle, accessJwt }`. The access token lasts about two hours and is not
 *   refreshed here: sign in once per run.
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
 *   token only into its header; a redirect is refused rather than followed, transport errors carry
 *   only the error class, and the server's error text is cleaned, capped at 200 characters and has
 *   both replaced by `<REDACTED:TOKEN>`.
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

import { type } from "arktype"
import {
  createJsonTransport,
  failure,
  httpsOrigin,
  type JsonClientOptions,
  type JsonOutcome,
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

/** Feed pages {@link findBlueskyPostByLink} reads by default: the latest 1,000 posts. */
export const BLUESKY_FEED_PAGES = 10

const FEED_PAGE_SIZE = 100
const MAX_PAGES_LIMIT = 100
const MAX_SMALL_BYTES = 256 * 1024
const MAX_PAGE_BYTES = 8 * 1024 * 1024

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

/** Outcome of {@link uploadBlueskyBlob}. */
export type BlueskyBlobResult =
  | { success: true; output: BlueskyBlob; error: "" }
  | { success: false; output: null; error: string }

/** Outcome of {@link postBlueskyLink}. */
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

const Session = type({ did: DID, handle: "string > 0", accessJwt: TOKEN_SHAPE })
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
  return {
    success: true,
    output: { service, did: parsed.did, handle: parsed.handle, accessJwt: parsed.accessJwt },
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
  return { success: true, output: parsed.blob, error: "" }
}

/** Posts `text` with a link card. Not idempotent: look the link up first. Never throws. */
export const postBlueskyLink = async (
  options: PostBlueskyLinkOptions,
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
  const link = LinkInput(options.link)
  if (link instanceof type.errors) return failure(`invalid link: ${link.summary}`)
  if (webUrl(link.uri) === undefined) {
    return failure("invalid link: uri must be an http or https URL")
  }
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

  const facet = linkFacet(text, link.uri)
  const record = {
    $type: "app.bsky.feed.post",
    text,
    createdAt,
    ...(langs.length === 0 ? {} : { langs }),
    ...(facet === undefined ? {} : { facets: [facet] }),
    embed: {
      $type: "app.bsky.embed.external",
      external: {
        uri: link.uri,
        title: link.title,
        description: link.description,
        ...(link.thumbBlob === undefined ? {} : { thumb: link.thumbBlob }),
      },
    },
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
    if (parsed.cursor === undefined || parsed.feed.length === 0) break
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
