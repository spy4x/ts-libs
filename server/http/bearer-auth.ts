/**
 * Bearer token verification.
 *
 * The token is caller-supplied (a port). It is never read from the environment at module scope,
 * never read from a query parameter, and the comparison is constant time: a byte-by-byte `===` on a
 * bearer token is a timing oracle.
 *
 * `bearerTokenFromHeaders`, `bearerTokenFromEnv`, `constantTimeEquals`, `createTokenVerifier`,
 * `redactor`, `formatLogLine`, `AUTHORIZATION_HEADER`, `REDACTED_TOKEN`, and the `TokenVerifier`
 * interface.
 *
 * The token is never read from the environment at module scope and never compared with `===`.
 * Both sides of the comparison are SHA-256 digested before
 * `timingSafeEqual`, so neither the presented token's length nor a shared prefix is observable by
 * timing. `redactor`/`formatLogLine` strip every configured secret of 4 characters or more from a
 * log line, so a raw `Authorization` header cannot reach a log by accident.
 *
 * `createTokenVerifier(token)` returns `verify` (async) and `verifySync`. Both refuse an empty
 * token and compare two SHA-256 digests with `timingSafeEqual`; `verifySync` digests the configured
 * token once at construction and the presented one with `@std/crypto`'s synchronous digest. Use
 * `verifySync` when the caller must not yield between a limiter check and the verify — a transport
 * that reserves a rate-limit slot, verifies, and refunds the slot on a correct token. With an `await`
 * in between, parallel requests with the correct token see each other's reservations and get 429.
 *
 * `constantTimeEquals` is `@deprecated`: it is now a thin alias of
 * `constantTimeEqualsText` from `@spy4x/platform/tokens`, the one home for an arbitrary-text
 * constant-time compare. Same signature, same behaviour; new code should import the home directly.
 *
 * @module
 */

import { crypto as stdCrypto } from "@std/crypto/crypto"
import { timingSafeEqual } from "@std/crypto/timing-safe-equal"
import type { EnvReader } from "@spy4x/platform/server/process"
import { constantTimeEqualsText } from "@spy4x/platform/tokens"

/** The canonical redaction marker. Used by every log path that could see a credential. */
export const REDACTED_TOKEN = "<REDACTED:TOKEN>"

/** Verifies a bearer token presented by a client. */
export interface TokenVerifier {
  /** True only for an exact, configured token. Never called with an absent header. */
  verify(token: string): Promise<boolean>
  /**
   * The same check as {@link TokenVerifier.verify}, answered synchronously. Use it when the
   * caller must not yield between a limiter check and the verify — for example a transport
   * that reserves a rate-limit slot, verifies, and refunds the slot on a correct token. With
   * an `await` in between, parallel requests see each other's reservations.
   */
  verifySync(token: string): boolean
}

/** The header a token is read from. No alternative source exists by design. */
export const AUTHORIZATION_HEADER = "authorization"

/**
 * Extract the token from `Authorization`. Accepts `Bearer <token>` and a bare
 * `<token>`. Returns `undefined`
 * for a missing or malformed header. Query parameters are deliberately not consulted:
 * `?api_key=` ends up in proxy and access logs.
 */
export function bearerTokenFromHeaders(headers: Headers): string | undefined {
  const raw = headers.get(AUTHORIZATION_HEADER)
  if (raw === null) return undefined

  const value = raw.trim()
  if (value.length === 0) return undefined

  const match = /^bearer\s+(.+)$/i.exec(value)
  const token = (match ? match[1] : value).trim()
  return token.length === 0 ? undefined : token
}

/**
 * Compare two tokens in constant time. Both sides are SHA-256 digested first, so the
 * comparison runs over two equal-length 32-byte digests regardless of input length —
 * neither the length nor a shared prefix of `presented` can be probed by timing.
 * A missing configured token never verifies.
 *
 * @deprecated Use `constantTimeEqualsText` from `@spy4x/platform/tokens` instead. Same
 *     behaviour, same signature — this is now a thin alias kept for existing callers.
 */
export async function constantTimeEquals(presented: string, expected: string): Promise<boolean> {
  return await constantTimeEqualsText(presented, expected)
}

/**
 * Build a verifier over one configured token. This is the path the HTTP transport
 * authenticates through, and it is the only place a bearer token is compared, so the
 * constant-time property has to hold here rather than in a helper nobody calls.
 *
 * The token is passed in, never read from `Deno.env` — an entry point calls
 * {@link bearerTokenFromEnv} at startup instead, so a module import can never pick up a
 * credential.
 */
export function createTokenVerifier(token: string): TokenVerifier {
  if (token.length === 0) {
    throw new Error("createTokenVerifier requires a non-empty token: refusing to fail open")
  }
  const expectedDigest = sha256Sync(token)
  return {
    /**
     * Both sides are SHA-256 digested on every call and compared with `timingSafeEqual`,
     * so the comparison always runs over two 32-byte digests: neither the length of the
     * presented token nor a shared prefix of it can be probed by timing.
     */
    async verify(presented: string): Promise<boolean> {
      if (presented.length === 0) return false
      return await constantTimeEquals(presented, token)
    },
    /**
     * The configured token is digested once, here at construction; each call digests only
     * the presented token and compares the two 32-byte digests with `timingSafeEqual`. The
     * work per call is one digest whatever the presented length, so timing still reveals
     * neither the length nor a shared prefix of the configured token.
     */
    verifySync(presented: string): boolean {
      if (presented.length === 0) return false
      return timingSafeEqual(sha256Sync(presented), expectedDigest)
    },
  }
}

/** SHA-256 of a string's UTF-8 bytes, computed synchronously by `@std/crypto`. */
function sha256Sync(text: string): Uint8Array {
  return new Uint8Array(stdCrypto.subtle.digestSync("SHA-256", new TextEncoder().encode(text)))
}

/**
 * Read a bearer token from the environment. The environment is passed in explicitly —
 * `processEnv` of `@spy4x/platform/server/process` on any runtime, or `Deno.env`; there is no
 * default — so an entry point has to opt in at startup and no
 * import can pick up a credential as a side effect. Throws on a missing or empty value, and on
 * one shorter than 16 characters, so a misconfigured server fails at
 * startup instead of serving behind a guessable token. The error names the variable, never its
 * value.
 */
export function bearerTokenFromEnv(name: string, env: EnvReader): string {
  const value = env.get(name)
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} is not set: refusing to start an authenticated transport without it`)
  }
  if (value.length < MIN_BEARER_TOKEN_LENGTH) {
    throw new Error(
      `${name} is shorter than ${MIN_BEARER_TOKEN_LENGTH} characters: refusing to start an authenticated transport behind a guessable token`,
    )
  }
  return value
}

/** The shortest token {@link bearerTokenFromEnv} accepts. */
const MIN_BEARER_TOKEN_LENGTH = 16

/**
 * The shortest secret {@link redactor} replaces. A shorter one matches inside ordinary words, so
 * replacing it would garble every log line and show the secret by the pattern of replacements.
 */
const MIN_REDACTED_LENGTH = 4

/**
 * Redact every occurrence of `secrets` in one log line. Returns a replacement function
 * suitable for `String.prototype.replace` and for `formatLogLine`, so no log path can
 * emit a credential by forgetting to call it.
 *
 * A secret of 1 to 3 characters is skipped and stays readable in the log: replacing it would
 * garble every line, a one-letter password every such letter. Such a secret is only realistic in a
 * test. A secret of 4 characters or more, such as a short real password, is always replaced.
 * Matches are found in the original line. Each group of overlapping matches gets one marker,
 * and adjacent groups get separate markers.
 */
export function redactor(
  secrets: ReadonlyArray<string | undefined>,
): (input: string) => string {
  const known = secrets.filter((secret): secret is string =>
    typeof secret === "string" && secret.length >= MIN_REDACTED_LENGTH
  )
  return (input: string): string => {
    // Matches that start together are covered by the one that ends farthest to the right.
    const matchEnds = new Map<number, number>()
    for (const secret of known) {
      let start = input.indexOf(secret)
      while (start !== -1) {
        matchEnds.set(start, Math.max(matchEnds.get(start) ?? 0, start + secret.length))
        start = input.indexOf(secret, start + 1)
      }
    }
    if (matchEnds.size === 0) return input

    const parts: string[] = []
    let end = 0
    for (const [start, matchEnd] of [...matchEnds].sort(([a], [b]) => a - b)) {
      if (start >= end) parts.push(input.slice(end, start), REDACTED_TOKEN)
      end = Math.max(end, matchEnd)
    }
    parts.push(input.slice(end))
    return parts.join("")
  }
}

/**
 * Format a log line with every argument redacted. The transport logs through this, so a
 * raw `Authorization` header cannot be interpolated into a log by accident.
 */
export function formatLogLine(
  level: string,
  message: string,
  secrets: ReadonlyArray<string | undefined>,
): string {
  const redact = redactor(secrets)
  return `[${level.toUpperCase()}] ${redact(message)}`
}
