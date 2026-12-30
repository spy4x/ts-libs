/**
 * An OAuth 2.1 authorization server for remote MCP connectors (claude.ai, the Claude apps and
 * Claude Code), single-user unless the app sets `approveSubject`. Public clients, identified by
 * Client ID Metadata Documents, and with `confidentialClients` also clients the app made with a
 * secret; S256 PKCE only; tokens bound to one resource; codes single-use; a public client's refresh
 * tokens rotated, and a reused one revokes its whole grant. The app decides who the owner
 * is through `confirmOwner`, an owner password asked on the consent page (`ownerPassword`), or
 * both, and with `approveSubject` whose grant an approval is.
 * @module
 */

import { Hono } from "hono"
import type { Context } from "hono"
import { escapeHtml } from "@spy4x/email/html"
import { parseBoundedFormData } from "@spy4x/net/bounded-body"
import { constantTimeEqualsText, randomBase64Url, sha256Hex } from "@spy4x/platform/tokens"
import { type Clock, systemClock } from "@spy4x/platform/universal/time"
import { pkceChallenge } from "../auth/oauth.ts"
import { createSameOriginCheck } from "../http/same-origin.ts"
import type { PasswordHasher } from "../sign-in/password.ts"
import { APPROVAL_CODE_SHAPE } from "./approval-code.ts"
import { type ClientMetadataSource, createClientMetadataFetcher } from "./client-metadata.ts"
import {
  type ApprovalCodeRecord,
  type CodeRecord,
  type OAuthStore,
  OAuthStoreContentionError,
  type PendingAuthorization,
  type RefreshTokenRecord,
} from "./model.ts"
import {
  assertRedirectAllowlist,
  DEFAULT_REDIRECT_URIS,
  isLoopbackRedirect,
  isSafeRedirectUri,
  redirectUriMatches,
} from "./redirect-uri.ts"
import {
  type AccessTokenVerifier,
  assertScopes,
  canonicalResource,
  createAccessTokenVerifier,
} from "./resource-server.ts"

/** Path of the authorization server metadata document (RFC 8414). */
export const AUTHORIZATION_SERVER_METADATA_PATH = "/.well-known/oauth-authorization-server"
/** Path of the authorization endpoint. */
export const AUTHORIZE_PATH = "/authorize"
/** Path of the token endpoint. */
export const TOKEN_PATH = "/token"
/** Path of the token revocation endpoint (RFC 7009). */
export const REVOKE_PATH = "/revoke"

/** Name of the password input the consent page sends when `ownerPassword` is set. */
export const OWNER_PASSWORD_FIELD = "owner_password"

/**
 * The scope some clients ask for to get a refresh token. Accepted when asked for, but not listed in
 * `scopes_supported`: refresh tokens are always issued, so asking for it changes nothing.
 */
export const OFFLINE_ACCESS_SCOPE = "offline_access"

const SECRET_BYTES = 32
/**
 * Starts every consent id, code and token of a client with a secret. Base64url has no `.`, so a
 * public client's never start with it. The holder cannot strip it to pass for a public client: the
 * store knows only the digest of the whole string, so an altered one is unknown.
 */
const CONFIDENTIAL_MARK = "cs."
const MAX_PARAM_LENGTH = 4096
const MAX_TOKEN_BODY_BYTES = 16 * 1024
const MAX_CONSENT_BODY_BYTES = 4 * 1024
/** S256 output: 32 bytes as unpadded base64url. */
const CODE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/
/** An HTTP authentication scheme name: one RFC 9110 token. */
const AUTH_SCHEME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,32}$/
/** RFC 7636 section 4.1. */
const CODE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/
const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded"

/** What the consent page shows and submits. Everything here is escaped by the default page. */
export interface ConsentDetails {
  /** Goes back in the hidden `consent_id` field. Single-use, expires with the consent page. */
  consentId: string
  /** The form's `action`: {@link AUTHORIZE_PATH}. Submit `decision=approve` or `decision=deny`. */
  action: string
  /** The client's `client_id`: a URL, or any text for a client with a secret. */
  clientId: string
  /**
   * Show this as who is asking, not `clientName`: the host of `clientId`, or, for a client with a
   * secret, whose id proves no host, `redirectHost`.
   */
  clientHost: string
  /** The client's self-asserted name. */
  clientName: string
  /** Where the code will be sent. */
  redirectUri: string
  /** The host of `redirectUri`; the MCP spec requires the page to show it. */
  redirectHost: string
  /** True when the code goes to a loopback address, which any local program can listen on. */
  loopbackRedirect: boolean
  /** The MCP server the tokens will work for. */
  resource: string
  /** Scopes asked for. */
  scopes: string[]
  /**
   * Set when the server asks for the owner password ({@link AuthorizationServerOptions.ownerPassword}):
   * the name of the password input the form must send with an approval,
   * {@link OWNER_PASSWORD_FIELD}.
   */
  passwordField?: string
  /** Set when the page is shown again after a missing or wrong password: why, to show the owner. */
  passwordError?: string
}

/**
 * Why `/authorize` shows an error page. The codes are stable, so an app can translate them; a later
 * release may add one, so keep {@link AuthorizeError.message} as the fallback.
 *
 * - `wrong_host`: the request reached a host other than the issuer's.
 * - `not_owner`: `confirmOwner` returned `false` or an empty string, or a different account than
 *   the one that opened the consent.
 * - `malformed_request`: a parameter is repeated or too long.
 * - `unknown_client`: `client_id` is missing or unknown.
 * - `redirect_not_allowed`: `redirect_uri` is missing or not one this client may use.
 * - `cross_site`: another site submitted the consent form.
 * - `malformed_consent`: the submitted form has no consent id or no decision.
 * - `expired_request`: the consent was already used or waited too long.
 * - `locked_out`: too many wrong owner passwords; `Retry-After` says how long to wait.
 */
export type AuthorizeErrorCode =
  | "wrong_host"
  | "not_owner"
  | "malformed_request"
  | "unknown_client"
  | "redirect_not_allowed"
  | "cross_site"
  | "malformed_consent"
  | "expired_request"
  | "locked_out"

/** What {@link AuthorizationServerOptions.renderError} draws. Holds nothing from the request. */
export interface AuthorizeError {
  /** The reason, for the app's own text. */
  code: AuthorizeErrorCode
  /** The default text, in English. */
  message: string
  /** The HTTP status the page is sent with. */
  status: 400 | 403 | 429
}

/** The owner password the consent page asks for. */
export interface OwnerPassword {
  /** The password's hash, as `hasher.hash` made it (for example with the `password-hash` CLI). */
  hash: string
  /** Checks a typed password against `hash`, e.g. `createPasswordHasher({ pepper })`. */
  hasher: PasswordHasher
  /**
   * Wrong passwords allowed from one client address (see `clientAddress`) within `windowMs` before
   * that address's approvals are refused with `429` until the window ends. Counted in the store, so
   * a restart does not reset it. Defaults to 10.
   */
  maxFailures?: number
  /** The window `maxFailures` counts over, in milliseconds. Defaults to 15 minutes. */
  windowMs?: number
  /**
   * Wrong passwords allowed from all addresses together within `totalWindowMs` before every
   * approval is refused with `429`: the ceiling against guessing spread over many addresses. Must
   * be more than `maxFailures`, so one locked address never locks the owner out. Defaults to ten
   * times `maxFailures`.
   *
   * About ten addresses reach the default ceiling in a minute and keep every approval refused for
   * the rest of `totalWindowMs`, 24 hours by default. The owner's way back in is a one-time code
   * from `createApprovalCode`, typed in place of the password: the lockout does not apply to
   * it. The module doc (`mod.ts`), "Approving while the limit is reached", has the details.
   */
  maxTotalFailures?: number
  /** The window `maxTotalFailures` counts over, in milliseconds. Defaults to 24 hours. */
  totalWindowMs?: number
  /**
   * The address wrong passwords are counted per, such as the client IP the app's rate limiter
   * uses, read through the same trusted proxies. Without it, or when it returns `undefined`, every
   * request shares one address, so one guesser locks the owner out too.
   */
  clientAddress?(c: Context): string | undefined
}

/** Options for {@link createAuthorizationServer}. */
export interface AuthorizationServerOptions {
  /** The issuer: a bare origin such as `https://auth.example.com`, with no path. */
  issuer: string
  /** The MCP server URLs (audiences) tokens may be issued for, exactly as entered in Claude. */
  resources: readonly string[]
  /** Where codes, tokens and pending consents live. */
  store: OAuthStore
  /**
   * True only when the request comes from the owner, e.g. when the `Remote-User` header that
   * Authelia's forward-auth sets names the owner, or, in a multi-user app, the signed-in account's
   * non-empty id string. Called on both the consent page and its submission; `false` or an empty
   * string answers `403` and does nothing. A non-empty string ties the consent opened on `GET` to
   * that account id, so a `POST` answered by any other account (or by `true`) answers `403` and
   * keeps the opener's consent usable. A `Response` is sent as it is, without the consent page's
   * headers, and does nothing else — for instance, a redirect to the app's sign-in page (back to
   * the full `/authorize` URL on `GET`, and to the app's own page on `POST`, whose URL has no
   * query). Any page returned here must set `Content-Security-Policy` with `frame-ancestors 'none'`
   * itself. Optional when `ownerPassword` is set; with both set, a request must pass this check
   * and an approval must also carry the password.
   *
   * A header such as `Remote-User` proves nothing by itself: anyone can send it. Trust it only when
   * every route into this app passes forward-auth, which strips a forged one. So serve `app` on its
   * own host (the issuer's), entirely behind forward-auth, and never mount it on the public MCP
   * host. `/authorize` answers `403` to any request whose host is not the issuer's. A check of the
   * app's own session cookie has no such limit: the module doc (`mod.ts`), "Many people, one
   * host", says when one host may serve both.
   */
  confirmOwner?(c: Context): boolean | string | Response | Promise<boolean | string | Response>
  /**
   * Names whose grant an approval is, for an app with many people. Called on an approval only,
   * after every other check passed (host, same origin, `confirmOwner`, an unused and unexpired
   * consent, the owner password), never on a denial. `form` holds the approval's fields, the app's
   * own inputs from `renderConsent` included, without the owner password; each field appears once,
   * as a form repeating one is refused. The request body is read already, so read fields here, not
   * from `c`.
   *
   * A non-empty string is the subject: an opaque value of the app's, such as the id of a row it
   * just wrote holding the person, their group and what they may do. It is stored with the code,
   * every token and the grant record, kept through refresh rotation, and returned as
   * `VerifiedAccessToken.subject`. A `Response` is sent as it is, without the consent page's
   * headers, issues no code and keeps the consent usable, so the app can show its page again with
   * an error. It also keeps an unexpired one-time approval code usable with its original expiry.
   * Any page returned here must set `Content-Security-Policy` with
   * `frame-ancestors 'none'` itself so another site cannot frame the approval button. A throw, or
   * an empty string, issues no code and spends the consent, and the request fails as a server
   * error.
   */
  approveSubject?(
    c: Context,
    consent: ConsentDetails,
    form: URLSearchParams,
  ): string | Response | Promise<string | Response>
  /**
   * Ask for the owner's password on the consent page, for an app with no forward-auth in front of
   * `/authorize`. The default page then shows a password input; an approval must carry the right
   * password, and a denial needs none. A missing or wrong password shows the page again with an
   * error, and the same consent can still be approved. After `maxFailures` wrong passwords from one
   * address within `windowMs` (10 in 15 minutes by default), that address's approvals answer `429`
   * with `Retry-After` until the window ends, without running the hasher; other addresses still
   * approve. After `maxTotalFailures` from all addresses within `totalWindowMs` (100 in 24 hours by
   * default), every approval does. Denials and issued tokens are unaffected. When the store gives up
   * counting under a burst, the approval answers `429` too. The trade-off: anyone who can reach
   * `/authorize` can keep sending wrong passwords and so keep every approval refused for as long as
   * they keep it up, across restarts with a persistent store. The module doc (`mod.ts`) says how to lift it. A
   * one-time code from `createApprovalCode`, typed in place of the password, approves anyway.
   */
  ownerPassword?: OwnerPassword
  /**
   * Redirect URIs any public client may use; the client's own document must list the URI too. A
   * client with a secret needs only its own list. Loopback entries match on any port. Defaults to
   * {@link DEFAULT_REDIRECT_URIS}.
   */
  redirectUris?: readonly string[]
  /** Scopes the server knows, for `scopes_supported`. Defaults to none. */
  scopes?: readonly string[]
  /** Resolves a `client_id`. Defaults to {@link createClientMetadataFetcher} with defaults. */
  clients?: ClientMetadataSource
  /**
   * Accept clients that `clients` returns with a `secretHash`, and advertise `client_secret_post`.
   * Such a client sends its secret to `/token` and `/revoke`, and keeps one refresh token until its
   * grant ends. The module doc (`mod.ts`), "Clients with a secret", has the details. Defaults to
   * `false`: a client with a secret is refused.
   */
  confidentialClients?: boolean
  /**
   * Renders the consent page as HTML. Defaults to a plain built-in page. It gets the request, for
   * example to read the app's session and offer the person their own choices, and may be async. A
   * throw answers 500; the pending consent, saved before the render, stays saved.
   */
  renderConsent?: (details: ConsentDetails, c: Context) => string | Promise<string>
  /**
   * Renders, as HTML, the page a person gets when `/authorize` cannot go on and cannot send them
   * back to the client. Defaults to `message` as plain text. The page is sent with the consent
   * page's headers and the status in `error`; it never redirects. Anyone can reach some of these
   * pages, so do not assume the owner is signed in, and escape whatever you take from the request.
   */
  renderError?: (error: AuthorizeError, c: Context) => string | Promise<string>
  /**
   * Let the pages `renderConsent` and `renderError` draw load fonts and images from the server's
   * own origin (`font-src 'self'; img-src 'self'`). Scripts, stylesheet files and other origins
   * stay blocked. Defaults to `false`: the pages load nothing.
   */
  ownOriginAssets?: boolean
  /** Access token lifetime in milliseconds. Defaults to 15 minutes. */
  accessTokenTtlMs?: number
  /**
   * Refresh token lifetime in milliseconds, renewed on every rotation up to the grant's end.
   * Defaults to 30 days. A client with a secret keeps one refresh token until the grant's end.
   */
  refreshTokenTtlMs?: number
  /**
   * How long one approval lasts, in milliseconds, from the click: no token minted for it, by the
   * code or by any later refresh, outlives it, so the owner approves each client again at least
   * this often. Defaults to 90 days.
   */
  grantTtlMs?: number
  /** Authorization code lifetime in milliseconds. Defaults to 60 seconds. */
  codeTtlMs?: number
  /** How long the consent page can be approved, in milliseconds. Defaults to 10 minutes. */
  consentTtlMs?: number
  /** Defaults to the system clock. */
  clock?: Clock
}

/** The authorization server metadata document (RFC 8414). */
export interface AuthorizationServerMetadata {
  /** The server's issuer URL. */
  issuer: string
  /** Where the client sends the browser to authorize. */
  authorization_endpoint: string
  /** Where the client exchanges a code or refresh token for tokens. */
  token_endpoint: string
  /** The RFC 7009 revocation endpoint, {@link REVOKE_PATH}. */
  revocation_endpoint: string
  /** `["none"]` for public clients, and `client_secret_post` with `confidentialClients`. */
  revocation_endpoint_auth_methods_supported: string[]
  /** `["code"]`. */
  response_types_supported: string[]
  /** `authorization_code` and `refresh_token`. */
  grant_types_supported: string[]
  /** `["S256"]`: PKCE with SHA-256 only. */
  code_challenge_methods_supported: string[]
  /** `["none"]` for public clients, and `client_secret_post` with `confidentialClients`. */
  token_endpoint_auth_methods_supported: string[]
  /** `true`: a client id may be the URL of its metadata document. */
  client_id_metadata_document_supported: boolean
  /** `true`: the authorization response carries `iss` (RFC 9207). */
  authorization_response_iss_parameter_supported: boolean
  /** The scopes a client may ask for, when the server names them. */
  scopes_supported?: string[]
}

/** What {@link createAuthorizationServer} returns. */
export interface AuthorizationServer {
  /**
   * Routes for the metadata document, `GET`/`POST /authorize`, `POST /token` and `POST /revoke`.
   * Mount at `/`.
   */
  app: Hono
  /** The metadata document. */
  metadata: AuthorizationServerMetadata
  /** Checks access tokens this server issued; pass it to `createResourceServer`. */
  verifier: AccessTokenVerifier
}

type Params = Map<string, string>

/**
 * Read form or query parameters. A parameter sent with an empty value counts as absent (RFC 6749
 * section 3.1). Returns `undefined` when a parameter repeats, is not text, or is too long.
 */
function readParams(entries: Iterable<[string, FormDataEntryValue]>): Params | undefined {
  const params: Params = new Map()
  for (const [name, value] of entries) {
    if (typeof value !== "string" || value.length > MAX_PARAM_LENGTH) return undefined
    if (value === "") continue
    if (params.has(name)) return undefined
    params.set(name, value)
  }
  return params
}

function hostOf(url: string): string {
  return new URL(url).host
}

/** A new random credential, marked when it is for a client with a secret. */
function newCredential(confidential: boolean): string {
  return (confidential ? CONFIDENTIAL_MARK : "") + randomBase64Url(SECRET_BYTES)
}

/** Was this credential made for a client with a secret? */
function isConfidential(credential: string): boolean {
  return credential.startsWith(CONFIDENTIAL_MARK)
}

/** Each error page of `/authorize`: its status and its default text. */
const AUTHORIZE_ERRORS: Record<
  AuthorizeErrorCode,
  readonly [status: AuthorizeError["status"], message: string]
> = {
  wrong_host: [403, "Approve access on the authorization server's host."],
  not_owner: [403, "Only the owner can approve access."],
  malformed_request: [400, "Malformed authorization request."],
  unknown_client: [400, "Unknown client."],
  redirect_not_allowed: [400, "This redirect URI is not allowed."],
  cross_site: [403, "Cross-site request refused."],
  malformed_consent: [400, "Malformed consent."],
  expired_request: [400, "This request has expired. Start again from the app."],
  locked_out: [429, "Too many wrong passwords. Try again later."],
}

/** The built-in consent page: what asks, where the code goes, and two buttons. */
export function defaultConsentPage(details: ConsentDetails): string {
  const e = escapeHtml
  const scopes = details.scopes.length > 0 ? details.scopes.join(" ") : "(none)"
  const loopback = details.loopbackRedirect
    ? `The code goes to a program on this computer (${e(details.redirectHost)}). `
    : ""
  const warning =
    `<p><strong>${loopback}Approve only if you just started this sign-in yourself.</strong></p>`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Allow access?</title>
<style>body{font-family:system-ui,sans-serif;max-width:36rem;margin:2rem auto;padding:0 1rem;line-height:1.5}dt{font-weight:600}button{font:inherit;padding:.5rem 1rem;margin-right:.5rem}</style>
</head>
<body>
<h1>Allow ${e(details.clientHost)} to use ${e(hostOf(details.resource))}?</h1>
<dl>
<dt>Client</dt><dd>${e(details.clientName)} (${e(details.clientId)})</dd>
<dt>Sends the code to</dt><dd>${e(details.redirectHost)} (${e(details.redirectUri)})</dd>
<dt>Server</dt><dd>${e(details.resource)}</dd>
<dt>Scopes</dt><dd>${e(scopes)}</dd>
</dl>
${warning}
<form method="post" action="${e(details.action)}">
<input type="hidden" name="consent_id" value="${e(details.consentId)}">
${passwordInput(details)}<button type="submit" name="decision" value="approve">Allow</button>
<button type="submit" name="decision" value="deny">Deny</button>
</form>
</body>
</html>`
}

/** The default page's password input and its error, or nothing when no password is asked for. */
function passwordInput(details: ConsentDetails): string {
  if (details.passwordField === undefined) return ""
  const e = escapeHtml
  const error = details.passwordError === undefined
    ? ""
    : `<p id="owner-password-error" role="alert">${e(details.passwordError)}</p>\n`
  const invalid = details.passwordError === undefined
    ? ""
    : ` aria-invalid="true" aria-describedby="owner-password-error" autofocus`
  return `<p><label for="owner-password">Owner password</label>
<input id="owner-password" type="password" name="${e(details.passwordField)}" ` +
    `autocomplete="current-password"${invalid}></p>
${error}`
}

function positive(value: number | undefined, fallback: number, name: string): number {
  const result = value ?? fallback
  if (!Number.isFinite(result) || result <= 0) throw new TypeError(`${name} must be positive`)
  return result
}

/**
 * Build the authorization server. Mount `app` at the root of the issuer's origin, put the owner's
 * sign-in (Authelia forward-auth) in front of `/authorize` or set `ownerPassword`, and keep `/token`
 * and the metadata document public: the client calls them without a browser.
 *
 * The flow: `GET /authorize` checks the owner, the client's metadata document, the redirect URI
 * (allowlist and document both, or a client with a secret's own list), S256 PKCE, the resource and
 * the scopes, then shows the consent page. Until the redirect URI is known to be good, a refusal is
 * a plain `400` page; after that it is a redirect with an `error`. `POST /authorize` takes the
 * owner's decision and redirects with a single-use code. `POST /token` redeems a code or a refresh
 * token, which it rotates for a public client.
 *
 * @throws {TypeError} When `issuer`, a resource, a redirect URI, a scope or a lifetime is invalid,
 *     when neither `confirmOwner` nor `ownerPassword` is set, or when `ownerPassword.hash` is empty.
 */
export function createAuthorizationServer(
  options: AuthorizationServerOptions,
): AuthorizationServer {
  const canonicalIssuer = canonicalResource(options.issuer)
  if (canonicalIssuer === undefined || canonicalIssuer !== new URL(canonicalIssuer).origin) {
    throw new TypeError(`issuer ${options.issuer} must be a bare https origin`)
  }
  const issuer: string = canonicalIssuer
  const ownerPassword = options.ownerPassword
  if (options.confirmOwner === undefined && ownerPassword === undefined) {
    throw new TypeError("set confirmOwner, ownerPassword or both")
  }
  if (
    ownerPassword !== undefined &&
    (typeof ownerPassword.hash !== "string" || ownerPassword.hash === "")
  ) {
    throw new TypeError("ownerPassword.hash must be a password hash")
  }
  const maxFailures = ownerPassword?.maxFailures ?? 10
  if (!Number.isSafeInteger(maxFailures) || maxFailures < 1) {
    throw new TypeError("ownerPassword.maxFailures must be a positive integer")
  }
  const failureWindow = positive(ownerPassword?.windowMs, 15 * 60_000, "ownerPassword.windowMs")
  const maxTotalFailures = ownerPassword?.maxTotalFailures ?? maxFailures * 10
  if (!Number.isSafeInteger(maxTotalFailures) || maxTotalFailures <= maxFailures) {
    throw new TypeError("ownerPassword.maxTotalFailures must be an integer above maxFailures")
  }
  const totalWindow = positive(
    ownerPassword?.totalWindowMs,
    24 * 60 * 60_000,
    "ownerPassword.totalWindowMs",
  )
  const confirmOwner = options.confirmOwner ?? (() => true)
  if (options.resources.length === 0) throw new TypeError("resources must list at least one URL")
  const resources = new Set<string>()
  for (const raw of options.resources) {
    const resource = canonicalResource(raw)
    if (resource === undefined) throw new TypeError(`invalid resource URL ${raw}`)
    resources.add(resource)
  }
  const redirectUris = options.redirectUris ?? DEFAULT_REDIRECT_URIS
  assertRedirectAllowlist(redirectUris)
  const scopes = options.scopes ?? []
  assertScopes(scopes)
  const knownScopes = new Set([...scopes, OFFLINE_ACCESS_SCOPE])
  const accessTtl = positive(options.accessTokenTtlMs, 15 * 60_000, "accessTokenTtlMs")
  const refreshTtl = positive(options.refreshTokenTtlMs, 30 * 24 * 60 * 60_000, "refreshTokenTtlMs")
  const grantTtl = positive(options.grantTtlMs, 90 * 24 * 60 * 60_000, "grantTtlMs")
  const codeTtl = positive(options.codeTtlMs, 60_000, "codeTtlMs")
  const consentTtl = positive(options.consentTtlMs, 10 * 60_000, "consentTtlMs")
  const clock = options.clock ?? systemClock
  /** How long a revoked grant refuses new tokens: past the life of any token it could still get. */
  const revokeTtl = Math.max(accessTtl, refreshTtl, grantTtl)
  const issuerHost = new URL(issuer).host
  const store = options.store
  const clients = options.clients ?? createClientMetadataFetcher({ clock })
  const confidentialClients = options.confidentialClients ?? false
  const authMethods = confidentialClients ? ["none", "client_secret_post"] : ["none"]
  const renderConsent = options.renderConsent ?? defaultConsentPage
  const sameOrigin = createSameOriginCheck({ expectedOrigin: issuer, requireSessionCookie: false })

  const metadata: AuthorizationServerMetadata = {
    issuer,
    authorization_endpoint: issuer + AUTHORIZE_PATH,
    token_endpoint: issuer + TOKEN_PATH,
    revocation_endpoint: issuer + REVOKE_PATH,
    revocation_endpoint_auth_methods_supported: authMethods,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: [...authMethods],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    ...(scopes.length > 0 ? { scopes_supported: [...scopes] } : {}),
  }

  /** Space-separated, deduplicated scopes, or `undefined` when one is unknown. */
  function grantedScope(requested: string | undefined, allowed: ReadonlySet<string>) {
    if (requested === undefined) return ""
    const asked = [...new Set(requested.split(" ").filter((s) => s !== ""))]
    return asked.every((s) => allowed.has(s)) ? asked.join(" ") : undefined
  }

  /** The headers of every HTML page `/authorize` draws: not cached, not framed, no scripts. */
  function setPageHeaders(c: Context): void {
    c.header("Cache-Control", "no-store")
    c.header("Referrer-Policy", "no-referrer")
    c.header("X-Frame-Options", "DENY")
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'" +
        (options.ownOriginAssets ? "; font-src 'self'; img-src 'self'" : ""),
    )
  }

  async function errorPage(c: Context, code: AuthorizeErrorCode): Promise<Response> {
    const [status, message] = AUTHORIZE_ERRORS[code]
    if (options.renderError === undefined) {
      c.header("Cache-Control", "no-store")
      return c.text(message, status)
    }
    setPageHeaders(c)
    return c.html(await options.renderError({ code, message, status }, c), status)
  }

  function redirect(c: Context, redirectUri: string, values: Record<string, string | undefined>) {
    const url = new URL(redirectUri)
    for (const [name, value] of Object.entries(values)) {
      if (value !== undefined) url.searchParams.set(name, value)
    }
    url.searchParams.set("iss", issuer)
    c.header("Cache-Control", "no-store")
    c.header("Referrer-Policy", "no-referrer")
    return c.redirect(url.href, 302)
  }

  function tokenError(c: Context, error: string, description: string, status: 400 | 401 = 400) {
    c.header("Cache-Control", "no-store")
    c.header("Pragma", "no-cache")
    return c.json({ error, error_description: description }, status)
  }

  /**
   * Mint an access and a refresh token for a grant, neither outliving the grant's end. A redeemed
   * code (`newGrant`) saves the grant record first, and so does the first refresh of a grant issued
   * before grants had an end, which gets one `grantTtl` from now.
   *
   * `redeemed` is the code or refresh token that was sent. A refresh for a client with a secret
   * answers with that same refresh token, which lasts until the grant ends, and saves nothing for
   * it: `saveAccessToken` refuses a grant revoked meanwhile.
   */
  async function issueTokens(
    c: Context,
    grant: CodeRecord | RefreshTokenRecord,
    scope: string,
    newGrant: boolean,
    redeemed: string,
  ): Promise<Response> {
    const confidential = isConfidential(redeemed)
    const keepsRefresh = confidential && !newGrant
    const now = clock.now()
    const grantExpiresAt = grant.grantExpiresAt ?? now + grantTtl
    const fields = {
      grantId: grant.grantId,
      clientId: grant.clientId,
      resource: grant.resource,
      scope,
      ...(grant.subject === undefined ? {} : { subject: grant.subject }),
    }
    const hasRecord = !newGrant && grant.grantExpiresAt !== undefined
    const savedGrant = hasRecord ||
      await store.saveGrant({ ...fields, createdAt: now, expiresAt: grantExpiresAt })
    const accessToken = newCredential(confidential)
    const refreshToken = keepsRefresh ? redeemed : newCredential(confidential)
    const accessExpiresAt = Math.min(now + accessTtl, grantExpiresAt)
    const savedRefresh = savedGrant && (keepsRefresh ||
      await store.saveRefreshToken(await sha256Hex(refreshToken), {
        ...fields,
        expiresAt: confidential ? grantExpiresAt : Math.min(now + refreshTtl, grantExpiresAt),
        grantExpiresAt,
      }))
    const savedAccess = savedRefresh && await store.saveAccessToken(await sha256Hex(accessToken), {
      ...fields,
      expiresAt: accessExpiresAt,
    })
    if (!savedAccess) return tokenError(c, "invalid_grant", "the grant was revoked")
    c.header("Cache-Control", "no-store")
    c.header("Pragma", "no-cache")
    return c.json({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: Math.floor((accessExpiresAt - now) / 1000),
      refresh_token: refreshToken,
      ...(scope !== "" ? { scope } : {}),
    })
  }

  /** What the consent page for `pending` shows, with `passwordError` after a refused password. */
  function consentDetails(
    consentId: string,
    pending: PendingAuthorization,
    passwordError?: string,
  ): ConsentDetails {
    return {
      consentId,
      action: AUTHORIZE_PATH,
      clientId: pending.clientId,
      clientHost: hostOf(isConfidential(consentId) ? pending.redirectUri : pending.clientId),
      clientName: pending.clientName,
      redirectUri: pending.redirectUri,
      redirectHost: hostOf(pending.redirectUri),
      loopbackRedirect: isLoopbackRedirect(new URL(pending.redirectUri)),
      resource: pending.resource,
      scopes: pending.scope === "" ? [] : pending.scope.split(" "),
      ...(ownerPassword === undefined ? {} : { passwordField: OWNER_PASSWORD_FIELD }),
      ...(passwordError === undefined ? {} : { passwordError }),
    }
  }

  /** The consent page for `pending`, with `passwordError` when it is shown again after one. */
  async function consentPage(
    c: Context,
    consentId: string,
    pending: PendingAuthorization,
    passwordError?: { status: 400 | 403; message: string },
  ): Promise<Response> {
    setPageHeaders(c)
    const html = await renderConsent(consentDetails(consentId, pending, passwordError?.message), c)
    return c.html(html, passwordError?.status ?? 200)
  }

  /**
   * The response that stops a request `confirmOwner` refuses, or the account id it named
   * (`undefined` when it returned `true`). An empty string is refused like `false`.
   */
  async function checkOwner(
    c: Context,
  ): Promise<{ refusal: Response } | { owner: string | undefined }> {
    const confirmed = await confirmOwner(c)
    if (confirmed instanceof Response) return { refusal: confirmed }
    if (!confirmed) return { refusal: await errorPage(c, "not_owner") }
    return { owner: typeof confirmed === "string" ? confirmed : undefined }
  }

  /** Store key for the server-wide count of password attempts. */
  const TOTAL_ATTEMPTS = "total"
  /** How long an approval waits when the store gave up counting its attempt. */
  const STORE_BUSY_MS = 1_000

  /** Answers an approval while passwords are locked out. */
  function lockedOut(c: Context, ms: number): Promise<Response> {
    c.header("Retry-After", String(Math.ceil(ms / 1000)))
    return errorPage(c, "locked_out")
  }

  /** A one-time approval code taken from the store, kept so a refusal response can restore it. */
  interface TakenApprovalCode {
    key: string
    record: ApprovalCodeRecord
  }

  /**
   * Why an approval's password is refused, or the taken approval code when one was accepted (an
   * empty object when no password is needed or the owner password matched). A number is how many
   * milliseconds passwords stay locked out; the hasher did not run.
   *
   * An attempt is counted, for its address and for the server, before the hasher runs, and
   * uncounted when the password is right. The store counts atomically, so parallel guesses cannot
   * run the hasher more than `maxFailures` times per address between them.
   */
  async function passwordRefusal(
    c: Context,
    password: string | undefined,
  ): Promise<
    | { refusal: { status: 400 | 403; message: string } | number }
    | { approvalCode?: TakenApprovalCode }
  > {
    if (ownerPassword === undefined) return {}
    if (password === undefined) {
      return { refusal: { status: 400, message: "Enter the owner password." } }
    }
    const approvalCode = await takeApprovalCode(password)
    if (approvalCode !== undefined) return { approvalCode }
    const at = clock.now()
    const address = await sha256Hex(`address ${ownerPassword.clientAddress?.(c) ?? ""}`)
    let addressTaken = false
    try {
      const addressLocked = await store.takeAttempt(address, at, maxFailures, failureWindow)
      if (addressLocked > 0) return { refusal: addressLocked }
      addressTaken = true
      const totalLocked = await store.takeAttempt(
        TOTAL_ATTEMPTS,
        at,
        maxTotalFailures,
        totalWindow,
      )
      if (totalLocked > 0) {
        await releaseAttempt(address, at)
        return { refusal: totalLocked }
      }
    } catch (error) {
      // The store gave up, as `KvOAuthStore` does when a burst of guesses keeps rewriting the
      // server-wide count. Refuse without running the hasher, as a lockout does, and uncount.
      // Any other error is a failure, so it surfaces.
      if (!(error instanceof OAuthStoreContentionError)) throw error
      if (addressTaken) await releaseAttempt(address, at)
      return { refusal: STORE_BUSY_MS }
    }
    const check = await ownerPassword.hasher.verify(password, ownerPassword.hash)
    if (!check.valid) return { refusal: { status: 403, message: "Wrong password. Try again." } }
    await releaseAttempt(address, at)
    await releaseAttempt(TOTAL_ATTEMPTS, at)
    return {}
  }

  /**
   * Spends a one-time approval code (`createApprovalCode`) typed in place of the password. Returns
   * its digest key and record when it was valid and unexpired, so a `Response` from
   * `approveSubject` can put it back with its original expiry. Only a value shaped like a code
   * reaches the store, so a fast digest of the owner password never does. The store keys codes by
   * their digest, so the lookup compares digests, never the code, and its timing tells a guesser
   * nothing about a code.
   */
  async function takeApprovalCode(typed: string): Promise<TakenApprovalCode | undefined> {
    if (!APPROVAL_CODE_SHAPE.test(typed)) return undefined
    const key = await sha256Hex(typed)
    const record = await store.takeApprovalCode(key)
    return record !== undefined && record.expiresAt > clock.now() ? { key, record } : undefined
  }

  /**
   * Uncounts an attempt, ignoring a store that gives up under contention: the count then lasts
   * only until its window ends, which is better than failing the request.
   */
  async function releaseAttempt(key: string, at: number): Promise<void> {
    try {
      await store.releaseAttempt(key, at)
    } catch (error) {
      if (!(error instanceof OAuthStoreContentionError)) throw error
    }
  }

  const app = new Hono()

  app.get(AUTHORIZATION_SERVER_METADATA_PATH, (c) => c.json(metadata))

  /** Is the request addressed to the issuer's host? Only that host is behind forward-auth. */
  const onIssuerHost = (c: Context) => new URL(c.req.url).host === issuerHost

  app.get(AUTHORIZE_PATH, async (c) => {
    if (!onIssuerHost(c)) return errorPage(c, "wrong_host")
    const ownerCheck = await checkOwner(c)
    if ("refusal" in ownerCheck) return ownerCheck.refusal
    const params = readParams(new URL(c.req.url).searchParams)
    if (params === undefined) return errorPage(c, "malformed_request")

    const clientId = params.get("client_id")
    const client = clientId === undefined ? undefined : await clients.load(clientId)
    if (clientId === undefined || client === undefined) return errorPage(c, "unknown_client")
    const confidential = client.secretHash !== undefined
    if (confidential && !confidentialClients) return errorPage(c, "unknown_client")

    const redirectUri = params.get("redirect_uri")
    // The server's list guards clients that describe themselves. The app made a client with a
    // secret, so that client's own list is enough, but nothing checked its entries before now.
    const redirectAllowed = redirectUri !== undefined &&
      (confidential
        ? isSafeRedirectUri(redirectUri)
        : redirectUris.some((known) => redirectUriMatches(redirectUri, known))) &&
      client.redirectUris.some((known) => redirectUriMatches(redirectUri, known))
    if (!redirectAllowed) return errorPage(c, "redirect_not_allowed")

    const state = params.get("state")
    const fail = (error: string, description: string) =>
      redirect(c, redirectUri, { error, error_description: description, state })

    if (params.get("response_type") !== "code") {
      return fail("unsupported_response_type", "response_type must be code")
    }
    const codeChallenge = params.get("code_challenge")
    if (params.get("code_challenge_method") !== "S256") {
      return fail("invalid_request", "code_challenge_method must be S256")
    }
    if (codeChallenge === undefined || !CODE_CHALLENGE.test(codeChallenge)) {
      return fail("invalid_request", "code_challenge must be an S256 challenge")
    }
    const rawResource = params.get("resource") ??
      (resources.size === 1 ? [...resources][0] : undefined)
    if (rawResource === undefined) return fail("invalid_target", "resource is required")
    const resource = canonicalResource(rawResource)
    if (resource === undefined || !resources.has(resource)) {
      return fail("invalid_target", "unknown resource")
    }
    const scope = grantedScope(params.get("scope"), knownScopes)
    if (scope === undefined) return fail("invalid_scope", "unknown scope")

    const consentId = newCredential(confidential)
    const pending: PendingAuthorization = {
      clientId,
      clientName: client.clientName,
      redirectUri,
      codeChallenge,
      resource,
      scope,
      state,
      expiresAt: clock.now() + consentTtl,
      ...(ownerCheck.owner === undefined ? {} : { owner: ownerCheck.owner }),
    }
    await store.savePending(await sha256Hex(consentId), pending)
    return consentPage(c, consentId, pending)
  })

  app.post(AUTHORIZE_PATH, async (c) => {
    if (!onIssuerHost(c)) return errorPage(c, "wrong_host")
    if (sameOrigin(c.req.raw) !== undefined) return errorPage(c, "cross_site")
    const ownerCheck = await checkOwner(c)
    if ("refusal" in ownerCheck) return ownerCheck.refusal
    let params: Params | undefined
    try {
      params = readParams(
        await parseBoundedFormData(c.req.raw, { maxBytes: MAX_CONSENT_BODY_BYTES }),
      )
    } catch {
      params = undefined
    }
    const consentId = params?.get("consent_id")
    const decision = params?.get("decision")
    if (
      params === undefined || consentId === undefined ||
      (decision !== "approve" && decision !== "deny")
    ) {
      return errorPage(c, "malformed_consent")
    }
    const pendingKey = await sha256Hex(consentId)
    const pending = await store.takePending(pendingKey)
    if (pending === undefined || pending.expiresAt <= clock.now()) {
      return errorPage(c, "expired_request")
    }
    if (pending.owner !== undefined && pending.owner !== ownerCheck.owner) {
      // Another account presenting a leaked consent id must not burn the opener's consent.
      await store.savePending(pendingKey, pending)
      return errorPage(c, "not_owner")
    }
    let approvalCode: TakenApprovalCode | undefined
    if (decision === "approve") {
      // Taking the consent first keeps it single-use while the password is checked, and gives the
      // page its details to show again. A refused password puts it back, so the owner can retry.
      const check = await passwordRefusal(c, params.get(OWNER_PASSWORD_FIELD))
      if ("refusal" in check) {
        await store.savePending(pendingKey, pending)
        if (typeof check.refusal === "number") return lockedOut(c, check.refusal)
        return consentPage(c, consentId, pending, check.refusal)
      }
      approvalCode = check.approvalCode
    }
    let subject: string | undefined
    if (decision === "approve" && options.approveSubject !== undefined) {
      const form = new URLSearchParams(
        [...params].filter(([name]) => name !== OWNER_PASSWORD_FIELD),
      )
      const answer = await options.approveSubject(c, consentDetails(consentId, pending), form)
      if (answer instanceof Response) {
        // The app refused this approval, perhaps for a field it asks for: like a refused password,
        // the consent goes back, so the same page can be submitted again. An unexpired approval
        // code goes back too, with its original expiry.
        await store.savePending(pendingKey, pending)
        if (approvalCode !== undefined && approvalCode.record.expiresAt > clock.now()) {
          await store.saveApprovalCode(approvalCode.key, approvalCode.record)
        }
        return answer
      }
      if (typeof answer !== "string" || answer === "") {
        throw new TypeError("approveSubject must return a non-empty string or a Response")
      }
      subject = answer
    }
    if (decision === "deny") {
      return redirect(c, pending.redirectUri, {
        error: "access_denied",
        error_description: "The owner denied access",
        state: pending.state,
      })
    }
    const code = newCredential(isConfidential(consentId))
    const now = clock.now()
    await store.saveCode(await sha256Hex(code), {
      grantId: randomBase64Url(SECRET_BYTES),
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      resource: pending.resource,
      scope: pending.scope,
      expiresAt: now + codeTtl,
      grantExpiresAt: now + grantTtl,
      ...(subject === undefined ? {} : { subject }),
    })
    return redirect(c, pending.redirectUri, { code, state: pending.state })
  })

  /**
   * The form parameters of a `/token` or `/revoke` request, or the error response that refuses it:
   * an `Authorization` header (a client's secret goes in the body), another content type, or a
   * malformed body.
   */
  async function clientRequestParams(c: Context): Promise<Params | Response> {
    const authorization = c.req.header("authorization")
    if (authorization !== undefined) {
      // RFC 6749 section 5.2: a 401 names the scheme the client tried. Echo it only when it is a
      // plain token, so the header cannot carry anything the client chose beyond that.
      const scheme = authorization.split(" ")[0]
      c.header("WWW-Authenticate", `${AUTH_SCHEME.test(scheme) ? scheme : "Basic"} realm="token"`)
      return tokenError(c, "invalid_client", "HTTP authentication is not supported", 401)
    }
    const contentType = c.req.header("content-type")?.split(";")[0].trim().toLowerCase()
    if (contentType !== FORM_CONTENT_TYPE) {
      return tokenError(c, "invalid_request", `body must be ${FORM_CONTENT_TYPE}`)
    }
    let params: Params | undefined
    try {
      params = readParams(await parseBoundedFormData(c.req.raw, { maxBytes: MAX_TOKEN_BODY_BYTES }))
    } catch {
      params = undefined
    }
    return params ?? tokenError(c, "invalid_request", "malformed request")
  }

  /**
   * The `401` for a request that sends a code or token made for a client with a secret without that
   * client's `client_id` and `client_secret`, or `undefined` when it may go on. Call it before the
   * store sees the credential. What decides is the credential, not the client the request names, so
   * naming a public client does not avoid the secret. A public client's credential needs none: a
   * `client_secret` beside it is ignored, and the client is not looked up.
   */
  async function clientRefusal(
    c: Context,
    params: Params,
    credential: string,
  ): Promise<Response | undefined> {
    if (!isConfidential(credential)) return undefined
    const clientId = params.get("client_id")
    const secret = params.get("client_secret")
    if (confidentialClients && clientId !== undefined && secret !== undefined) {
      const known = (await clients.load(clientId))?.secretHash
      if (known !== undefined && await constantTimeEqualsText(await sha256Hex(secret), known)) {
        return undefined
      }
    }
    return tokenError(c, "invalid_client", "client authentication failed", 401)
  }

  /** Exchange a single-use authorization code for tokens and revoke its grant on replay. */
  async function exchangeAuthorizationCode(
    c: Context,
    params: Params,
    clientId: string,
    resource: string | undefined,
  ): Promise<Response> {
    const code = params.get("code")
    const verifier = params.get("code_verifier")
    const redirectUri = params.get("redirect_uri")
    if (code === undefined || redirectUri === undefined) {
      return tokenError(c, "invalid_request", "code and redirect_uri are required")
    }
    if (verifier === undefined || !CODE_VERIFIER.test(verifier)) {
      return tokenError(c, "invalid_request", "a valid code_verifier is required")
    }
    const refused = await clientRefusal(c, params, code)
    if (refused !== undefined) return refused
    const key = await sha256Hex(code)
    // Another client presenting the code must neither spend it nor revoke its grant.
    const current = await store.findCode?.(key)
    if (current !== undefined && current.clientId !== clientId) {
      return tokenError(c, "invalid_grant", "code was issued to another client or redirect")
    }
    const record = await store.consumeCode(key)
    if (record === undefined) return tokenError(c, "invalid_grant", "unknown code")
    if (record.usedAt !== undefined) {
      await store.revokeGrant(record.grantId, clock.now() + revokeTtl)
      return tokenError(c, "invalid_grant", "code already used")
    }
    if (record.expiresAt <= clock.now()) return tokenError(c, "invalid_grant", "code expired")
    if (record.clientId !== clientId || record.redirectUri !== redirectUri) {
      return tokenError(c, "invalid_grant", "code was issued to another client or redirect")
    }
    if (resource !== undefined && resource !== record.resource) {
      return tokenError(c, "invalid_target", "code was issued for another resource")
    }
    if (!(await constantTimeEqualsText(await pkceChallenge(verifier), record.codeChallenge))) {
      return tokenError(c, "invalid_grant", "code_verifier does not match")
    }
    return await issueTokens(c, record, record.scope, true, code)
  }

  /** Rotate public clients' refresh tokens and retain confidential clients' tokens. */
  async function exchangeRefreshToken(
    c: Context,
    params: Params,
    clientId: string,
    resource: string | undefined,
  ): Promise<Response> {
    /** The scope a refresh asks for, within the grant's; `undefined` when it asks for more. */
    const scopeFor = (grant: { scope: string }) => {
      const granted = new Set(grant.scope === "" ? [] : grant.scope.split(" "))
      return params.has("scope") ? grantedScope(params.get("scope"), granted) : grant.scope
    }
    const refreshToken = params.get("refresh_token")
    if (refreshToken === undefined) {
      return tokenError(c, "invalid_request", "refresh_token is required")
    }
    const refused = await clientRefusal(c, params, refreshToken)
    if (refused !== undefined) return refused
    const key = await sha256Hex(refreshToken)
    const current = await store.findRefreshToken(key)
    if (current === undefined) return tokenError(c, "invalid_grant", "unknown refresh token")
    const confidential = isConfidential(refreshToken)
    if (confidential && current.clientId !== clientId) {
      return tokenError(c, "invalid_grant", "refresh token was issued to another client")
    }
    // A wrong resource or scope is a client mistake, not a theft signal: refuse it before the
    // token is spent, so the next correct request is not taken for reuse.
    if (current.usedAt === undefined) {
      if (resource !== undefined && resource !== current.resource) {
        return tokenError(c, "invalid_target", "refresh token was issued for another resource")
      }
      if (scopeFor(current) === undefined) {
        return tokenError(c, "invalid_scope", "scope exceeds the grant")
      }
    }
    // A client with a secret keeps its refresh token: the token is useless without the secret.
    const record = confidential ? current : await store.consumeRefreshToken(key)
    if (record === undefined) return tokenError(c, "invalid_grant", "unknown refresh token")
    if (record.usedAt !== undefined) {
      await store.revokeGrant(record.grantId, clock.now() + revokeTtl)
      return tokenError(c, "invalid_grant", "refresh token already used")
    }
    if (record.expiresAt <= clock.now()) {
      return tokenError(c, "invalid_grant", "refresh token expired")
    }
    if (record.clientId !== clientId) {
      return tokenError(c, "invalid_grant", "refresh token was issued to another client")
    }
    if (resource !== undefined && resource !== record.resource) {
      return tokenError(c, "invalid_target", "refresh token was issued for another resource")
    }
    const scope = scopeFor(record)
    if (scope === undefined) return tokenError(c, "invalid_scope", "scope exceeds the grant")
    return await issueTokens(c, record, scope, false, refreshToken)
  }

  app.post(TOKEN_PATH, async (c) => {
    const params = await clientRequestParams(c)
    if (params instanceof Response) return params
    const clientId = params.get("client_id")
    if (clientId === undefined) return tokenError(c, "invalid_request", "client_id is required")
    const rawResource = params.get("resource")
    const resource = rawResource === undefined ? undefined : canonicalResource(rawResource)
    if (rawResource !== undefined && resource === undefined) {
      return tokenError(c, "invalid_target", "invalid resource")
    }

    const grantType = params.get("grant_type")
    if (grantType === "authorization_code") {
      return await exchangeAuthorizationCode(c, params, clientId, resource)
    }
    if (grantType === "refresh_token") {
      return await exchangeRefreshToken(c, params, clientId, resource)
    }
    return tokenError(c, "unsupported_grant_type", "grant_type is not supported")
  })

  // RFC 7009. A public client's token is itself the credential: whoever holds it could use it, so
  // whoever holds it may end it. A token of a client with a secret needs that client's secret, and
  // one of another client's is answered like an unknown one. `token_type_hint` is ignored, as
  // section 2.1 allows: both kinds are looked up. An unknown, expired or already revoked token
  // answers 200 like a live one, so the endpoint cannot tell a caller whether a token exists.
  app.post(REVOKE_PATH, async (c) => {
    const params = await clientRequestParams(c)
    if (params instanceof Response) return params
    const token = params.get("token")
    if (token === undefined) return tokenError(c, "invalid_request", "token is required")
    const refused = await clientRefusal(c, params, token)
    if (refused !== undefined) return refused
    const key = await sha256Hex(token)
    // Either kind of token ends the whole grant, as a reused refresh token does (RFC 7009 section
    // 2.1 allows it): ending only the token sent would leave the grant's other token working, and
    // a client that revokes the token it holds means to sign out.
    const record = (await store.findRefreshToken(key)) ?? (await store.findAccessToken(key))
    const mayEnd = !isConfidential(token) || record?.clientId === params.get("client_id")
    if (record !== undefined && mayEnd) {
      await store.revokeGrant(record.grantId, clock.now() + revokeTtl)
    }
    c.header("Cache-Control", "no-store")
    c.header("Pragma", "no-cache")
    return c.body(null, 200)
  })

  return { app, metadata, verifier: createAccessTokenVerifier(store, clock) }
}
