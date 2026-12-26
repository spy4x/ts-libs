/**
 * Configuration checks of quota metering: schemas, error messages and the store port check.
 *
 * @module
 */

import { type } from "arktype"
import { QuotaError, QuotaErrorCode, type QuotaPolicy, type QuotaStore } from "./quota-types.ts"

const LIMIT_SHAPE = "0 <= number.integer <= 9007199254740991"

/**
 * `sessions`, as configuration writes it.
 *
 * `undefined` is one of the accepted values, not only an absent key: a caller
 * building a policy from its own config writes `sessions: config.anonymous ?
 * { poolLimit: n } : undefined`, which TypeScript accepts for an optional field,
 * and failing that at construction would be a trap rather than a guard. Both
 * spellings mean the same thing — session principals are not metered here.
 */
export const SESSIONS_SHAPE = ["undefined", "|", { poolLimit: LIMIT_SHAPE }] as const

/**
 * `name`, as configuration writes it: omitted/`undefined`, or a non-empty
 * trimmed single-line string.
 */
export const NAME_SHAPE = ["undefined", "|", /^\S(?:[^\r\n]*\S)?$/] as const

/**
 * The shape of {@link QuotaPolicy} as accepted from configuration.
 *
 * `windowSeconds` is optional and, *when present*, strictly positive: an
 * explicit `windowSeconds: 0` is refused rather than folded into the lifetime
 * window an omitted field produces, because "a window of zero seconds" is a
 * configuration typo worth failing on, not a lifetime budget. `limit: 0` stays
 * legal — a disabled budget (see rule 5 in the module doc).
 *
 * Undeclared keys are ignored, matching the hand-written check this replaced: a
 * policy object carrying extra wiring fields is not a shape error.
 */
export const policySchema = type({
  "name?": NAME_SHAPE,
  limit: LIMIT_SHAPE,
  "windowSeconds?": "1 <= number.integer <= 9007199254740991",
  "bypassWithOwnKey?": "boolean",
  "sessions?": SESSIONS_SHAPE,
})

/**
 * Just the `limit` half of {@link policySchema}.
 *
 * A shape failure inside a whole-object message is only `"limit must be …"` or
 * `"windowSeconds must be …"`, and one arktype check cannot report which field
 * it disliked without its value-echoing text being surfaced. So the field is
 * identified by re-checking the `limit` alone, which is one boolean, and the
 * constant message then names the field the caller must fix. Kept separate and
 * module-level so the schema is parsed once, not per `createQuotaMeter` call.
 */
export const limitOnlySchema = type({ limit: LIMIT_SHAPE })

/**
 * Just the `sessions` half of {@link policySchema}, re-checked for the same
 * reason {@link limitOnlySchema} exists: so the constant message names the field
 * the caller has to fix without any arktype text — and its value — being
 * surfaced.
 */
export const sessionsOnlySchema = type({ "sessions?": SESSIONS_SHAPE })

/**
 * Just the `name` field of {@link policySchema}, re-checked so the constant
 * message names the field without echoing any offending value.
 */
export const nameOnlySchema = type({ "name?": NAME_SHAPE })

/**
 * The shape of one `reserve` or `release` unit-of-work count: an integer inside
 * a bounded range.
 *
 * A fractional or negative count would corrupt a counter that every later read
 * divides into `remaining`, so it is refused at the boundary. So is an absurd
 * *large* one: one reserved or released unit of work is one billable action or
 * one batch of them, and a call taking a million units at once is a caller bug
 * — a swapped argument, or an unbounded batch size — that would otherwise
 * silently drain a principal's whole budget in a single request. The ceiling is
 * set far above any real batch on purpose, so it rejects bugs and never rejects
 * real work; `1e9` is not a batch, it is a budget.
 *
 * `record` uses {@link recordCountSchema} instead because it counts work that
 * already happened and must not drop overspend.
 *
 * `allows` is used rather than a parsed result because the count is consumed as
 * the caller's own value, never as a copy.
 */
export const countSchema = type("1 <= number.integer <= 1000000")

/**
 * The shape of one `record` unit-of-work count: a positive safe integer.
 *
 * `9007199254740991` is `Number.MAX_SAFE_INTEGER`, because arktype's
 * `number.integer` alone admits unsafe integers such as
 * `Number.MAX_SAFE_INTEGER + 1`. `record` counts work that already happened and
 * must not silently drop overspend above `1_000_000`, while still rejecting
 * non-positive, fractional, `NaN`, `Infinity`, and unsafe integers.
 */
export const recordCountSchema = type("1 <= number.integer <= 9007199254740991")

/** A `limit` that is not a counter at all, refused at construction. */
export const POLICY_LIMIT_MESSAGE = "QuotaPolicy.limit must be a non-negative safe integer"
/** A `name` that is not a non-empty trimmed single-line string, refused at construction. */
export const POLICY_NAME_MESSAGE = "QuotaPolicy.name must be a non-empty trimmed string when set"
/** An explicit `windowSeconds` must be a positive safe integer. */
export const POLICY_WINDOW_MESSAGE =
  "QuotaPolicy.windowSeconds must be a positive safe integer when set"
/** A `sessions.poolLimit` that is not a counter, refused at construction. */
export const POLICY_SESSION_POOL_MESSAGE =
  "QuotaPolicy.sessions.poolLimit must be a non-negative safe integer"
/** A principal that cannot be keyed — refused rather than billed to `""`. */
export const NO_PRINCIPAL_MESSAGE = "A userId or a sessionId is required"
/**
 * A `reserve` or `release` `count` that is not a quantity of work — refused
 * rather than corrupting a counter or draining a budget in one call. The
 * ceiling is named so a caller knows what to split; the offending value is
 * deliberately not echoed.
 */
export const INVALID_COUNT_MESSAGE = "count must be an integer between 1 and 1000000"
/**
 * A `record` `count` that is not a positive safe integer — refused rather than
 * corrupting a counter. The offending value is deliberately not echoed.
 */
export const INVALID_RECORD_COUNT_MESSAGE = "count must be a positive safe integer"
/** The injected persistence port is missing or half-wired. */
export const STORE_PORT_MESSAGE =
  "QuotaStore must provide read, increment, reserve and release functions"
/** A session principal arrived at a meter whose policy does not allow one. */
export const SESSION_PRINCIPAL_MESSAGE =
  "QuotaPolicy.sessions must be set to meter a session principal"
/**
 * A `reservedAt` that could not have come from a real `reserve` call — not a non-negative
 * integer. A `reservedAt` later than the current clock reading is not this: it is clamped
 * rather than refused, so it does not need a message. The offending value is deliberately not
 * echoed, matching every other constant message here.
 */
export const INVALID_RESERVED_AT_MESSAGE = "options.reservedAt must be a non-negative integer"

/** Narrow an `unknown` to the injected store port, so a wiring mistake fails at construction. */
export function isStorePort(value: unknown): value is QuotaStore {
  if (typeof value !== "object" || value === null) return false
  const port = value as {
    read?: unknown
    increment?: unknown
    reserve?: unknown
    release?: unknown
  }
  return typeof port.read === "function" && typeof port.increment === "function" &&
    typeof port.reserve === "function" && typeof port.release === "function"
}

/**
 * Validate the policy and the store port once, at construction, rather than on
 * every request: a bad `limit` would otherwise surface as a wrong number in the
 * UI rather than a failed boot.
 *
 * `limit: 0` is accepted on purpose — a disabled budget is a valid
 * configuration, and it keeps a feature flag writable as `limit: 0` instead of
 * a second code path.
 *
 * `windowSeconds: 0` is rejected when it is *written out*, even though an
 * omitted `windowSeconds` means the lifetime window (which behaves identically
 * at runtime, via `policy.windowSeconds ?? 0`). The two are not
 * interchangeable on the page: `windowSeconds: 0` reads as "a window of zero
 * seconds", which is the shape of a rate limiter's mistake, and a config that
 * says it should be corrected to either "omit it" or a real period rather than
 * silently accepted as a lifetime budget.
 *
 * A policy that does not satisfy `arktype`'s {@link policySchema} is refused,
 * with the `limit` field checked separately (via {@link limitOnlySchema}) so the
 * constant message names the field to fix. A policy whose `windowSeconds` is bad
 * *only* reports the window string; when both fields are bad the window message
 * wins, which is acceptable because both constants name a real defect and
 * neither echoes a value.
 *
 * A `sessions` block, when present, must carry a non-negative safe integer
 * `poolLimit`, re-checked through {@link sessionsOnlySchema} so its own constant
 * message names it. A `name`, when present, must be a non-empty trimmed
 * single-line string, re-checked through {@link nameOnlySchema}.
 *
 * @throws {QuotaError} `InvalidPolicyLimit` for a `limit` that is not a
 * non-negative safe integer, a `windowSeconds` that is set (present and not
 * `undefined`) but not a positive safe integer, a malformed `sessions` block, a
 * malformed `name`, or a store port missing `read`, `increment`, `reserve` or
 * `release`.
 */
export function assertQuotaConfig(policy: QuotaPolicy, store: unknown): void {
  // arktype, not a hand-rolled walk. The failure's own text is discarded on
  // purpose — it echoes the offending value — so the constant messages survive
  // while an undeclared extra key stays tolerated (a policy object carrying
  // wiring fields is not a shape error).
  if (!policySchema.allows(policy)) {
    if (!limitOnlySchema.allows(policy)) {
      throw new QuotaError(QuotaErrorCode.InvalidPolicyLimit, POLICY_LIMIT_MESSAGE)
    }
    if (!sessionsOnlySchema.allows(policy)) {
      throw new QuotaError(QuotaErrorCode.InvalidPolicyLimit, POLICY_SESSION_POOL_MESSAGE)
    }
    if (!nameOnlySchema.allows(policy)) {
      throw new QuotaError(QuotaErrorCode.InvalidPolicyLimit, POLICY_NAME_MESSAGE)
    }
    throw new QuotaError(QuotaErrorCode.InvalidPolicyLimit, POLICY_WINDOW_MESSAGE)
  }
  if (!isStorePort(store)) {
    throw new QuotaError(QuotaErrorCode.InvalidPolicyLimit, STORE_PORT_MESSAGE)
  }
}
