/**
 * The resource-server half: the protected resource metadata document (RFC 9728) and a Hono guard
 * that answers `401` with a `WWW-Authenticate: Bearer resource_metadata="…"` challenge and accepts
 * only access tokens issued for this exact resource.
 * @module
 */

import type { Handler, MiddlewareHandler } from "hono"
import { sha256Hex } from "@spy4x/platform/tokens"
import { type Clock, systemClock } from "@spy4x/platform/universal/time"
import { bearerTokenFromHeaders } from "../http/bearer-auth.ts"
import type { OAuthStore } from "./model.ts"
import { isLoopbackRedirect } from "./redirect-uri.ts"

/** The well-known path prefix of a protected resource metadata document. */
export const PROTECTED_RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource"

/** Longest access token the verifier will look up. Ours are 43 characters. */
const MAX_TOKEN_LENGTH = 512

/** The content type Hono's `c.text` sets, so the guard's response stays as it was. */
const TEXT_PLAIN = "text/plain; charset=UTF-8"

/**
 * The canonical form of a resource URL (RFC 8707, as the MCP spec uses it): parsed by `URL`, so
 * scheme and host are lower case and a default port is dropped, and without the trailing `/` of a
 * bare origin. `https:` is required, except `http:` on a loopback host or a name under `.localhost`
 * (RFC 6761 keeps those on the machine), for local development. Redirect URIs do not get the second
 * exception. Returns `undefined` for anything else, and for a URL with a fragment or user info.
 */
export function canonicalResource(value: string): string | undefined {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  const scheme = url.protocol === "https:" || isLoopbackRedirect(url) ||
    (url.protocol === "http:" && url.hostname.endsWith(".localhost"))
  if (!scheme || url.hash !== "" || value.includes("#")) return undefined
  if (url.username !== "" || url.password !== "") return undefined
  return url.pathname === "/" && url.search === "" ? url.origin : url.href
}

/** One scope token as RFC 6749 section 3.3 defines it: printable ASCII but space, `"` and `\`. */
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/

/**
 * Check a configured scope list at startup.
 *
 * @throws {TypeError} Naming the first entry that is not a valid scope token.
 */
export function assertScopes(scopes: readonly string[]): void {
  for (const scope of scopes) {
    if (!SCOPE_TOKEN.test(scope)) throw new TypeError(`invalid scope ${JSON.stringify(scope)}`)
  }
}

/** What a valid access token grants. */
export interface VerifiedAccessToken {
  /** The `client_id` the token was issued to. */
  clientId: string
  /** The canonical resource the token is bound to. */
  resource: string
  /** Granted scopes, space separated; empty when none were asked for. */
  scope: string
  /** Epoch milliseconds when the token stops working. */
  expiresAt: number
  /**
   * The grant the token was minted from, the id `listGrants` and `revokeGrant` use. Always set by
   * {@link createAccessTokenVerifier}; optional only so a verifier written before it still fits.
   */
  grantId?: string
  /**
   * Whose grant it is: the subject the app's `approveSubject` returned at approval. Unset when the
   * app sets no `approveSubject`, as a single-user server does.
   */
  subject?: string
}

/** Looks up an access token. */
export interface AccessTokenVerifier {
  /** The grant behind an unexpired token, or `undefined`. Does not check the audience. */
  verify(token: string): Promise<VerifiedAccessToken | undefined>
}

/**
 * Build an {@link AccessTokenVerifier} over the authorization server's store. Use it in a resource
 * server that runs apart from the authorization server but shares its store.
 */
export function createAccessTokenVerifier(
  store: OAuthStore,
  clock: Clock = systemClock,
): AccessTokenVerifier {
  return {
    async verify(token) {
      if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) return undefined
      const record = await store.findAccessToken(await sha256Hex(token))
      if (record === undefined || record.expiresAt <= clock.now()) return undefined
      return {
        clientId: record.clientId,
        resource: record.resource,
        scope: record.scope,
        expiresAt: record.expiresAt,
        grantId: record.grantId,
        ...(record.subject === undefined ? {} : { subject: record.subject }),
      }
    },
  }
}

/** Options for {@link createResourceServer}. */
export interface ResourceServerOptions {
  /** This MCP server's URL exactly as the user enters it in Claude, path included. */
  resource: string
  /** The issuer of the authorization server, listed as the one entry of `authorization_servers`. */
  issuer: string
  /** Checks presented tokens: the authorization server's `verifier`, or one over its store. */
  verifier: AccessTokenVerifier
  /** `scopes_supported`, and the `scope` of the `401` challenge. Omitted when empty. */
  scopes?: readonly string[]
}

/** The protected resource metadata document (RFC 9728). */
export interface ProtectedResourceMetadata {
  /** The canonical resource URL. */
  resource: string
  /** The issuer URLs of the authorization servers whose tokens it accepts. */
  authorization_servers: string[]
  /** `["header"]`: the token goes in the `Authorization` header. */
  bearer_methods_supported: string[]
  /** The scopes the resource understands, when it names them. */
  scopes_supported?: string[]
}

/** Hono variables the guard sets. */
export interface ResourceGuardEnv {
  /** The variables `c.get` reads. */
  Variables: {
    /** The grant behind the request's access token. */
    oauth: VerifiedAccessToken
  }
}

/** What {@link createResourceServer} returns. */
export interface ResourceServer {
  /** The canonical resource URL. */
  resource: string
  /** The path to serve {@link ResourceServer.metadataHandler} at, on the resource's origin. */
  metadataPath: string
  /** The absolute URL the `401` challenge points to. */
  metadataUrl: string
  /** The document itself. */
  metadata: ProtectedResourceMetadata
  /** Serves the document as JSON. */
  metadataHandler: Handler
  /**
   * The guard's check for a server that is not Hono: takes a standard `Request` and returns the
   * grant behind its token, or the `401` response to send, with the same status, challenge and
   * body as {@link ResourceServer.guard}. The guard is built on it, so both share one rule. It
   * rejects when the token verifier throws, so the caller answers that as a server error.
   *
   * ```ts
   * declare const rs: ResourceServer // from createResourceServer
   * // The app's MCP handler, given the grant.
   * declare function handleMcp(request: Request, token: VerifiedAccessToken): Promise<Response>
   *
   * const handler = async (request: Request) => {
   *   if (new URL(request.url).pathname === rs.metadataPath) return Response.json(rs.metadata)
   *   const result = await rs.authenticate(request)
   *   if ("response" in result) return result.response
   *   return handleMcp(request, result.token)
   * }
   * ```
   */
  authenticate(request: Request): Promise<{ token: VerifiedAccessToken } | { response: Response }>
  /** Refuses a request without a valid token for this resource; sets `c.var.oauth` otherwise. */
  guard: MiddlewareHandler<ResourceGuardEnv>
}

/**
 * Build the metadata document and the guard for one MCP server. Mount the handler at
 * `metadataPath` and the guard in front of the MCP endpoint:
 *
 * ```ts
 * import { Hono } from "hono"
 *
 * // The issuer's URL, and `verifier` from its authorization server (or createAccessTokenVerifier).
 * declare const issuer: string, verifier: AccessTokenVerifier
 *
 * // Typed with ResourceGuardEnv, so handlers behind the guard read the grant as `c.var.oauth`.
 * const app = new Hono<ResourceGuardEnv>()
 * const rs = createResourceServer({ resource: "https://mcp.example.com/mcp", issuer, verifier })
 * app.get(rs.metadataPath, rs.metadataHandler)
 * app.use("/mcp", rs.guard)
 * app.post("/mcp", (c) => c.json({ client: c.var.oauth.clientId }))
 * ```
 *
 * A request with no token gets `401` and `WWW-Authenticate: Bearer resource_metadata="…"`; one
 * with an unknown, expired or other-resource token gets the same plus `error="invalid_token"`.
 * The token is read from the `Authorization` header only, never from the query string. A server
 * that is not Hono makes the same check with {@link ResourceServer.authenticate}.
 *
 * @throws {TypeError} When `resource` or `issuer` is not a valid resource URL.
 */
export function createResourceServer(options: ResourceServerOptions): ResourceServer {
  const resource = canonicalResource(options.resource)
  if (resource === undefined) throw new TypeError(`invalid resource URL ${options.resource}`)
  const issuer = canonicalResource(options.issuer)
  if (issuer === undefined) throw new TypeError(`invalid issuer URL ${options.issuer}`)
  const url = new URL(resource)
  const metadataPath = PROTECTED_RESOURCE_METADATA_PATH + (url.pathname === "/" ? "" : url.pathname)
  const metadataUrl = url.origin + metadataPath
  const scopes = options.scopes ?? []
  assertScopes(scopes)
  const metadata: ProtectedResourceMetadata = {
    resource,
    authorization_servers: [issuer],
    bearer_methods_supported: ["header"],
    ...(scopes.length > 0 ? { scopes_supported: [...scopes] } : {}),
  }
  const scopeParam = scopes.length > 0 ? `, scope="${scopes.join(" ")}"` : ""
  const challenge = (error?: string) =>
    "Bearer " + (error ? `error="${error}", ` : "") + `resource_metadata="${metadataUrl}"` +
    scopeParam

  const authenticate = async (
    request: Request,
  ): Promise<{ token: VerifiedAccessToken } | { response: Response }> => {
    const token = bearerTokenFromHeaders(request.headers)
    if (token === undefined) {
      // RFC 6750 section 3.1: a request that carries no credentials gets no error code.
      const headers = { "WWW-Authenticate": challenge(), "Content-Type": TEXT_PLAIN }
      return { response: new Response("Authentication required", { status: 401, headers }) }
    }
    const verified = await options.verifier.verify(token)
    if (verified === undefined || verified.resource !== resource) {
      const body = { error: "invalid_token", error_description: "Token invalid or expired" }
      const headers = { "WWW-Authenticate": challenge("invalid_token") }
      return { response: Response.json(body, { status: 401, headers }) }
    }
    return { token: verified }
  }

  const guard: MiddlewareHandler<ResourceGuardEnv> = async (c, next) => {
    const result = await authenticate(c.req.raw)
    // Through `newResponse`, so headers earlier middleware set with `c.header` still apply.
    if ("response" in result) return c.newResponse(result.response.body, result.response)
    c.set("oauth", result.token)
    await next()
  }

  return {
    resource,
    metadataPath,
    metadataUrl,
    metadata,
    metadataHandler: (c) => c.json(metadata),
    authenticate,
    guard,
  }
}
