/** Principal resolution, budget keys and HTTP status of quota decisions. @module */

import {
  QuotaDecision,
  QuotaError,
  QuotaErrorCode,
  type QuotaKey,
  type QuotaPolicy,
  type QuotaPrincipal,
  QuotaPrincipalKind,
} from "./quota-types.ts"
import { NO_PRINCIPAL_MESSAGE } from "./quota-checks.ts"

/** A `HashMap`-like lookup never returns `undefined` for an enum member. */
const HTTP_STATUS_BY_DECISION: Record<QuotaDecision, 200 | 429 | 503> = {
  [QuotaDecision.Allowed]: 200,
  [QuotaDecision.Exhausted]: 429,
  [QuotaDecision.Unavailable]: 503,
}

/**
 * 200 for Allowed, 429 for Exhausted, 503 for Unavailable — the status a caller
 * answers with, as a value. Nothing here writes a response, a header or a body.
 * The caller decides what a status code means in its transport.
 */
export function quotaStatusCode(decision: QuotaDecision): 200 | 429 | 503 {
  return HTTP_STATUS_BY_DECISION[decision]
}

/**
 * Resolve the principal a counter is billed to.
 *
 * User wins over session: an
 * authenticated request is metered against the user even when it also carries a
 * session id, so signing in cannot reset a budget by rotating a session.
 * Blank/whitespace ids count as absent; neither present throws
 * `QuotaError(NoPrincipal)`, which a route answers with `400`.
 *
 * Both fields are typed `unknown` on purpose. This function's whole job is to
 * read identity out of *untrusted* request input — a session cookie, a decoded
 * JWT claim — where a number, an object or an array can arrive despite
 * any static type. A value that is not a string is therefore treated as absent
 * rather than trimmed, so the outcome is always either a real principal or the
 * typed `NoPrincipal`; a raw `TypeError` from `.trim()` would be an untyped
 * failure escaping a function whose entire contract is typed errors. In
 * particular `{ userId: 12345, sessionId: "s-1" }` resolves to the *session*:
 * a non-string user id does not shadow a usable session id, and it does not
 * become a counter key of `"12345"` either.
 *
 * @throws {QuotaError} `NoPrincipal` when neither input is a non-blank string.
 */
export function resolveQuotaPrincipal(
  input: { userId?: unknown; sessionId?: unknown },
): QuotaPrincipal {
  // `typeof` before `trim`, then a truthiness test on the trimmed value: a
  // non-string and an empty/whitespace string are both "absent", so a header
  // that is present but empty (or wrong-typed) never becomes a principal whose
  // counter every anonymous request shares.
  const userId = typeof input.userId === "string" ? input.userId.trim() : ""
  if (userId) return { kind: QuotaPrincipalKind.User, id: userId }
  const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : ""
  if (sessionId) return { kind: QuotaPrincipalKind.Session, id: sessionId }
  throw new QuotaError(QuotaErrorCode.NoPrincipal, NO_PRINCIPAL_MESSAGE)
}

/**
 * Build the `window` half of a {@link QuotaKey}: `"all"` for a lifetime policy
 * or `w<index>` for a fixed window, prefixed with `<name>:` when
 * {@link QuotaPolicy.name} is a non-blank string.
 */
function windowKey(policy: QuotaPolicy, nowMs: number): string {
  const windowSeconds = policy.windowSeconds ?? 0
  const bucket = windowSeconds > 0 ? `w${Math.floor(nowMs / (windowSeconds * 1000))}` : "all"
  const name = typeof policy.name === "string" ? policy.name.trim() : ""
  return name ? `${name}:${bucket}` : bucket
}

/**
 * Derive the counter identity for a principal inside the window containing
 * `nowMs`.
 *
 * The window is `"all"` for a lifetime policy (a fixed bucket index would reset
 * the budget on a calendar boundary, which is not what "50 free requests ever"
 * means), or `w<index>` where `index = floor(nowMs / (windowSeconds * 1000))`.
 * When `policy.name` is set, the window is prefixed with `<name>:` so two
 * quotas sharing one store table or namespace count separately while unnamed
 * counters keep their legacy keys.
 *
 * A fixed window is deliberately the crudest scheme: it is the only one a
 * KV/SQL store can implement with **one atomic increment on one key**, and it
 * needs no stored per-request timestamp, so it stays cheap and auditable at any
 * scale. It is also coarse — a principal can spend `2 * limit` across a
 * boundary, and a burst straddling it is not smoothed. Smoothing is explicitly
 * out of scope: a *sliding* window is a rate limiter concern (`platform/rate-limit`), and buying it here would trade a quota's auditability for it.
 */
export function quotaKey(principal: QuotaPrincipal, policy: QuotaPolicy, nowMs: number): QuotaKey {
  const kind = principal.kind === QuotaPrincipalKind.User ? "user" : "session"
  return { principal: `${kind}:${principal.id}`, window: windowKey(policy, nowMs) }
}

/**
 * The principal half of the counter every session principal shares.
 *
 * It cannot collide with a real principal: {@link quotaKey} always writes
 * `<kind>:<id>` with a non-empty id, and this value has no colon.
 */
export const SESSION_POOL_PRINCIPAL = "session-pool"

/**
 * The key of the shared session pool inside the window containing `nowMs`.
 *
 * Exported so a store's own tests, a dashboard or a migration can address the
 * same counter the meter spends from. The window is derived exactly as
 * {@link quotaKey} derives it (including any `policy.name` prefix), so the pool
 * resets on the same boundary and stays namespaced with the per-session
 * counters it bounds.
 */
export function sessionPoolKey(policy: QuotaPolicy, nowMs: number): QuotaKey {
  return { principal: SESSION_POOL_PRINCIPAL, window: windowKey(policy, nowMs) }
}
