/**
 * Umami short links: {@link createUmamiLink}, {@link checkUmami} and {@link umamiLinkUrl}. Private
 * to the package: import `./umami.ts`, which re-exports all of it.
 * @module
 */

import { readRedirectFailure } from "./_redirect.ts"
import { releaseResponseBody } from "./retry.ts"
import {
  apiBase,
  checkConnection,
  describeApiFailure,
  describeThrown,
  readJson,
  type UmamiConnection,
  UUID_PATTERN,
} from "./_umami-shared.ts"

/** Umami's limits for a link: a name of 100 characters, a url of 500, a slug of 8 to 100. */
export const UMAMI_LINK_NAME_MAX = 100
/** The longest destination URL Umami accepts for a short link: 500 characters. */
export const UMAMI_LINK_URL_MAX = 500
/** A slug this client sends: 8 to 100 letters, digits, `-` and `_`, so it is safe in a path. */
export const UMAMI_SLUG_PATTERN = /^[A-Za-z0-9_-]{8,100}$/

/** A link as Umami stores it. */
export interface UmamiLink {
  /** The link's id, a UUID. */
  id: string
  /** What Umami's Links list shows. */
  name: string
  /** Where a visit goes after Umami counts it. */
  url: string
  /** The link's address part, after `/q/`. */
  slug: string
}

/** Options for {@link createUmamiLink}. */
export interface UmamiLinkCreateOptions extends UmamiConnection {
  /** A Bearer token of an Umami user who may create links. Never logged. */
  token: string
  /** The link's id, a UUID. Give one to make the create idempotent; Umami makes one otherwise. */
  id?: string
  /** What Umami's Links list shows, at most {@link UMAMI_LINK_NAME_MAX} characters. */
  name: string
  /** Where a visit goes after Umami counts it: an `http`/`https` URL, at most 500 characters. */
  url: string
  /** The link's address part, matching {@link UMAMI_SLUG_PATTERN}. Unique in the instance. */
  slug: string
  /** The Umami team that owns the link; the token's user owns it otherwise. */
  teamId?: string
}

/** Outcome of {@link createUmamiLink}: the link on success, why not on failure. */
export type UmamiLinkResult =
  | { success: true; output: UmamiLink; error: "" }
  | { success: false; output: null; error: string }

/** Outcome of {@link checkUmami}: `output` says what was seen on success, `error` on failure. */
export interface UmamiCheckResult {
  /** `true` when the heartbeat answered `ok`. */
  success: boolean
  /** What was seen on success; empty on failure. */
  output: string
  /** Why the check failed; empty on success. */
  error: string
}

const linkFailure = (error: string): UmamiLinkResult => ({ success: false, output: null, error })

const isWebUrl = (value: string): boolean => {
  try {
    const url = new URL(value)
    return url.protocol === "http:" || url.protocol === "https:"
  } catch {
    return false
  }
}

/**
 * The public address of a link: `<baseUrl>/q/<slug>`, which counts the visit and redirects. An
 * instance that sets `LINKS_URL` serves its links on that host as well; this address works either
 * way. Throws on a `baseUrl` that is no `http`/`https` URL or a slug outside
 * {@link UMAMI_SLUG_PATTERN}, both programming errors.
 */
export const umamiLinkUrl = (baseUrl: string, slug: string): string => {
  const base = apiBase(baseUrl)
  if (base === undefined) throw new TypeError("baseUrl must be an http or https URL")
  if (!UMAMI_SLUG_PATTERN.test(slug)) throw new TypeError("slug must match UMAMI_SLUG_PATTERN")
  return `${base}/q/${slug}`
}

/** The link in an Umami answer, or `undefined` when the answer is not one. */
const parseLink = (body: unknown): UmamiLink | undefined => {
  const { id, name, url, slug } = (body ?? {}) as Record<string, unknown>
  return typeof id === "string" && typeof name === "string" && typeof url === "string" &&
      typeof slug === "string"
    ? { id, name, url, slug }
    : undefined
}

/**
 * Creates an Umami link and returns it. Never throws.
 *
 * With an `id`, a failed create that left a link with that id, slug and url behind (a retry after
 * a lost answer, a second request at once) is a success: Umami refuses the second create, and the
 * link is read back by its id.
 *
 * @example
 * ```ts
 * declare const token: string, linkId: string
 *
 * const result = await createUmamiLink({
 *   baseUrl: "https://stats.example.com",
 *   token,
 *   id: linkId,
 *   name: "Linen shirt · Zalo group A",
 *   url: "https://shop.example/shirts/linen?utm_source=zalo-a",
 *   slug: "k3Jx9_Pq2a",
 * })
 * if (!result.success) console.warn(result.error)
 * ```
 */
export const createUmamiLink = async (
  options: UmamiLinkCreateOptions,
): Promise<UmamiLinkResult> => {
  if (typeof options !== "object" || options === null) {
    return linkFailure("invalid options: expected an options object")
  }
  const connection = checkConnection(options)
  if (typeof connection === "string") return linkFailure(connection)
  const { base, doFetch, requestTimeoutMs } = connection
  const { token, id, name, url, slug, teamId } = options

  if (typeof token !== "string" || token.trim() === "") {
    return linkFailure("invalid options: token is empty")
  }
  if (id !== undefined && (typeof id !== "string" || !UUID_PATTERN.test(id))) {
    return linkFailure("invalid options: id must be a UUID")
  }
  if (typeof name !== "string" || name.trim() === "" || name.length > UMAMI_LINK_NAME_MAX) {
    return linkFailure(`invalid options: name must be 1 to ${UMAMI_LINK_NAME_MAX} characters`)
  }
  if (typeof url !== "string" || url.length > UMAMI_LINK_URL_MAX || !isWebUrl(url)) {
    return linkFailure(
      `invalid options: url must be an http or https URL of at most ${UMAMI_LINK_URL_MAX} characters`,
    )
  }
  if (typeof slug !== "string" || !UMAMI_SLUG_PATTERN.test(slug)) {
    return linkFailure("invalid options: slug must be 8 to 100 letters, digits, - and _")
  }
  if (teamId !== undefined && (typeof teamId !== "string" || teamId.trim() === "")) {
    return linkFailure("invalid options: teamId is empty")
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    "Content-Type": "application/json",
  }
  try {
    const response = await doFetch(`${base}/api/links`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        ...(id === undefined ? {} : { id }),
        name,
        url,
        slug,
        ...(teamId === undefined ? {} : { teamId }),
      }),
      // Following a redirect would drop the POST body or carry the bearer token elsewhere.
      redirect: "manual",
      signal: AbortSignal.timeout(requestTimeoutMs),
    })
    const redirected = await readRedirectFailure(response)
    if (redirected !== undefined) return linkFailure(`create failed (${redirected})`)
    const body = await readJson(response)
    if (response.ok) {
      const link = parseLink(body)
      return link === undefined
        ? linkFailure(`create failed (HTTP ${response.status}: the answer is not a link)`)
        : { success: true, output: link, error: "" }
    }
    const why = describeApiFailure(body, response.status, token)
    // A refused token cannot read the link either, so only another failure is worth a read-back.
    if (id === undefined || response.status === 401 || response.status === 403) {
      return linkFailure(`create failed (${why})`)
    }

    // Umami refuses an id it already has. Read it: the same link means an earlier create landed.
    const existing = await doFetch(`${base}/api/links/${id}`, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(requestTimeoutMs),
    })
    const existingRedirect = await readRedirectFailure(existing)
    if (existingRedirect !== undefined) return linkFailure(`create failed (${existingRedirect})`)
    if (!existing.ok) {
      await releaseResponseBody(existing).catch(() => undefined)
      return linkFailure(`create failed (${why})`)
    }
    // An administrator's read of an unknown id answers `200 null`: no link, so nothing conflicts.
    const link = parseLink(await readJson(existing))
    if (link === undefined || link.id !== id) return linkFailure(`create failed (${why})`)
    if (link.slug === slug && link.url === url) return { success: true, output: link, error: "" }
    return linkFailure(`create failed (${why}); link ${id} exists with another slug or url`)
  } catch (cause) {
    return linkFailure(`request failed (${describeThrown(cause, requestTimeoutMs)})`)
  }
}

/**
 * Asks Umami's `GET /api/heartbeat` whether the instance answers. Needs no token; never throws.
 * A product calls it before sending a visitor through a link, and sends them straight on when it
 * fails.
 */
export const checkUmami = async (options: UmamiConnection): Promise<UmamiCheckResult> => {
  if (typeof options !== "object" || options === null) {
    return { success: false, output: "", error: "invalid options: expected an options object" }
  }
  const connection = checkConnection(options)
  if (typeof connection === "string") return { success: false, output: "", error: connection }
  const { base, doFetch, requestTimeoutMs } = connection
  try {
    const response = await doFetch(`${base}/api/heartbeat`, {
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(requestTimeoutMs),
    })
    const redirected = await readRedirectFailure(response)
    if (redirected !== undefined) {
      return { success: false, output: "", error: `heartbeat failed (${redirected})` }
    }
    const body = await readJson(response)
    if (response.ok && (body as { ok?: unknown } | undefined)?.ok === true) {
      return { success: true, output: "Umami answers", error: "" }
    }
    return { success: false, output: "", error: `heartbeat failed (HTTP ${response.status})` }
  } catch (cause) {
    return {
      success: false,
      output: "",
      error: `request failed (${describeThrown(cause, requestTimeoutMs)})`,
    }
  }
}
