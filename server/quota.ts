/**
 * Usage quota metering — a countable budget per principal over a long window,
 * decremented by units of business work (one analysis, one export, one
 * document). It is what a UI renders as "37 of 50 free requests used".
 *
 * ## This is not a rate limiter
 *
 * The distinction is the whole point of the module, so it is a contract, not a
 * comment. `server/quota.ts` never contains a token bucket, a sliding window, a
 * requests-per-second rule, a per-IP key, middleware, or an `X-RateLimit-*` /
 * `Retry-After` header. Rate limiting is `@spy4x/platform/rate-limit`.
 *
 * - **Measured unit**: a quota counts *business work* (an analysis, a billable
 *   provider call, a document); a rate limiter counts *requests*. One HTTP
 *   request may spend three units, and a request that spends nothing still
 *   arrives.
 * - **Window length**: a quota window is long (a lifetime, a day, a month — 50
 *   free analyses ever); a rate limit window is seconds, and its job is smooth
 *   throughput, not entitlement.
 * - **Who is keyed**: a quota is keyed by a *principal* — an authenticated
 *   user, falling back to a browser session ({@link QuotaPrincipal}). A rate
 *   limiter is keyed by whatever can be counted cheaply and is not
 *   attacker-controlled: an IP, a route, a token. A session id is chosen by the
 *   caller, so anonymous principals are bounded together by one shared pool
 *   ({@link QuotaPolicy.sessions}) as well as one counter each.
 * - **Where it is enforced**: a quota is spent at the point of a *costly
 *   business action*, after authentication — taken before the work with
 *   {@link QuotaMeter.reserve} and given back with {@link QuotaMeter.release}
 *   when the work did not happen. A rate limiter is middleware, before routing.
 * - **What it counts**: a quota counts successful units of work, so it can be
 *   incremented late, can overshoot its limit, and is billed to a principal. A
 *   rate limiter counts arrivals, so every request counts whether or not it
 *   succeeded.
 * - **What it emits**: a quota emits a *state* for the UI (`used`, `limit`,
 *   `remaining`) and a decision that maps to `200` / `429` / `503`
 *   ({@link quotaStatusCode}). A rate limiter emits headers and a bodyless
 *   rejection.
 *
 * Consequences that follow from the above, and are deliberate: `429` here means
 * "this principal has spent their budget", never "you are going too fast", and
 * the `503` in {@link QuotaDecision.Unavailable} is a service condition, not an
 * exhausted budget.
 *
 * ## Rules
 *
 * The store and the clock are injected, so the module carries no driver, no KV
 * client and no `Date.now()`.
 *
 * 1. **The gate is one atomic step.** {@link QuotaMeter.reserve} takes the units
 *    before the work in a single store operation, so parallel callers cannot all
 *    be told they have the last unit, and {@link QuotaMeter.release} gives them
 *    back when the work failed. {@link QuotaMeter.check} is a display-only read.
 * 2. **Recording comes after the work** and may overshoot the limit; the result
 *    is the full state, `Exhausted` once the budget is spent.
 * 3. **An unavailable service spends nothing.** {@link QuotaMeter.record} does
 *    not count work when the metered resource is not configured.
 * 4. **A caller's own key (BYOK) bypasses metering**, by default
 *    (`bypassWithOwnKey`); an installation that wants every request metered can
 *    turn that off. {@link QuotaMeter.get} has no way to know about a BYOK key,
 *    so it reports the metered budget and the caller marks BYOK separately.
 * 5. **Disabled versus unavailable.** No configured metered resource is
 *    {@link QuotaDecision.Unavailable} (`503`, a service condition), driven by
 *    `meteredResourceAvailable`. `limit: 0` is a correctly configured, disabled
 *    budget: `Exhausted` (`429`, a spent budget). The two never share a value.
 * 6. **The limit is configuration.** There is no module-level limit constant:
 *    {@link QuotaPolicy} sets it, so a user and a session principal differ only
 *    when the caller says so, and a reviewer reads the number at the wiring site.
 * 7. **A user wins over a session**, and neither present is
 *    {@link QuotaErrorCode.NoPrincipal}.
 * 8. **Anonymous principals share one pool.** A session id is caller-chosen, so
 *    a per-session counter bounds nothing on its own: rotating the id would give
 *    a fresh budget every request. {@link QuotaPolicy.sessions} is the one place
 *    that allows session principals at all, and it carries the budget all of
 *    them share.
 *
 * ## Validation and dependencies
 *
 * The *input shapes* this module parses — {@link QuotaPolicy}, `reserve`/
 * `release`'s `count`, and `record`'s `count` — go through `arktype`, the repo's
 * only validator: {@link policySchema}, {@link countSchema}, and
 * {@link recordCountSchema}. An arktype failure is mapped to
 * one of the constant {@link QuotaError} messages and never re-surfaced: an
 * arktype summary echoes the offending value (`must be non-negative (was -1)`),
 * and a constant message keeps a config value out of a log line.
 *
 * The wiring guards stay hand-written — `typeof options.meteredResourceAvailable
 * !== "boolean"` and the store port's four `typeof … === "function"` checks are
 * not input parsing but a check that a DI container was filled in.
 *
 * `arktype` is the only import: no framework, no logging, no headers. `429`/`503`
 * are values a caller maps onto its own response.
 *
 * `createQuotaMeter`, `quotaKey`, `sessionPoolKey`, `quotaStatusCode`, `resolveQuotaPrincipal`,
 * `SESSION_POOL_PRINCIPAL`, `QuotaError`, `QuotaErrorCode`, `QuotaDecision`, `QuotaPrincipalKind`,
 * `QuotaPolicy`, `QuotaPrincipal`, `QuotaState`, `QuotaStore`, `QuotaReservation`, `QuotaKey`,
 * `QuotaMeter`, `QuotaMeterOptions`.
 *
 * A countable budget per principal, decremented by units of _business work_: `reserve` (before the
 * work, the only gate), `release` (a refund when the work did not happen), `record` (after the work,
 * may overshoot), `check` and `get` (read-only). `QuotaDecision` maps to 200/429/503 through
 * `quotaStatusCode`; `Unavailable` is the service condition (the metered resource is not configured)
 * and is deliberately not a `limit === 0` sentinel, because 0 is also a legitimate disabled
 * budget. State lives in the injected `QuotaStore`, so two processes share one budget and a restart
 * cannot reset usage. The policy and the recorded count parse through arktype; the failures map to
 * constant messages, because an arktype summary echoes the value.
 *
 * **`check` is for display only.** It reads a counter and returns; between that answer and the work,
 * any number of other requests spend the same budget. With a limit of one and ten parallel callers,
 * all ten are told they may proceed. `reserve` is the gate, because the decision and the spend are one
 * store operation:
 *
 * ```ts
 * import {
 *   QuotaDecision,
 *   type QuotaMeter,
 *   type QuotaPrincipal,
 *   type QuotaState,
 *   quotaStatusCode,
 * } from "@spy4x/server/quota"
 *
 * declare const meter: QuotaMeter, principal: QuotaPrincipal, callerKey: string | undefined
 * declare function respond(status: number, state: QuotaState): Response
 * declare function doTheWork(): Promise<Response>
 *
 * export async function handle(): Promise<Response> {
 *   // The same options on both calls: a request that brought its own key reserved
 *   // nothing, and refunding it would hand out a unit that was never taken.
 *   const metering = { hasOwnKey: callerKey !== undefined }
 *
 *   const state = await meter.reserve(principal, 1, metering)
 *   if (state.decision !== QuotaDecision.Allowed) {
 *     return respond(quotaStatusCode(state.decision), state)
 *   }
 *   try {
 *     return await doTheWork()
 *   } catch (error) {
 *     // `reservedAt` keys the refund by the window the reservation was taken
 *     // from, not whatever window the clock is in when the refund runs.
 *     await meter.release(principal, 1, { ...metering, reservedAt: state.reservedAt })
 *     throw error
 *   }
 * }
 * ```
 *
 * **A refund is not idempotent, and a `release` that threw must not be retried for a session
 * principal, or for any principal when `reservedAt` is given.** Releasing the same reservation twice
 * gives the units back twice; only a counter already at zero absorbs the second one, because a store
 * never goes below zero. For a session principal a release is two store calls — the principal's own
 * counter first, then the shared pool — so after one of them has failed the other has already been
 * refunded, and a retry gives that refund a second time. The caller cannot tell which of the two calls
 * failed, so it cannot tell which counter a retry would double-refund: if the own-counter call failed
 * nothing was refunded and a retry is exact; if the pool call failed the own counter was already
 * refunded and a retry refunds it again, over-crediting the caller's own counter (absorbed at zero once
 * it gets there). With `reservedAt`, `release` makes a third store call — a read of the current
 * window's state — after both refunds have landed; if that read throws, both counters were already
 * refunded, and a retry refunds both again, the pool included. The own counter is refunded first so
 * that a failure part-way through the refund pair leaves the pool holding a unit that nothing holds any
 * more: short rather than over-credited, and cleared when the window rolls — that ordering says nothing
 * about the third call, which runs after both refunds regardless of `reservedAt`.
 *
 * A `release` keys by the window the clock is in when it runs, unless the caller passes `reservedAt` —
 * the clock reading `reserve` used, carried on the `QuotaState` `reserve` returned — in which case it
 * keys the refund by that reading instead. Without `reservedAt`, work that outlives a window boundary
 * is refunded against the new window, and the old one keeps the unit until it rolls: the unit moves
 * between windows and the total across the two is unchanged. Pass `reservedAt` through (the documented
 * pattern above does), keep a unit of work shorter than the window, or use a lifetime window, to avoid
 * this. A `reservedAt` that is not a non-negative integer throws `InvalidReservedAt`; one later than
 * `release`'s own clock reading is clamped to that reading rather than refused, because a wall clock
 * can step backward between the two calls (an NTP correction, a second host) and a value that only
 * looks like it is from the future is still a real reservation.
 *
 * **A real store makes `reserve` one statement.** The in-memory store in the tests is atomic because
 * nothing is awaited between its read and its write; a SQL store buys the same property with a
 * conditional update, and anything that reads, awaits and then writes is not a correct implementation:
 *
 * ```sql
 * -- reserve(key, count, limit)
 * UPDATE quota SET used = used + $count
 *  WHERE principal = $principal AND window = $window AND used + $count <= $limit
 *  RETURNING used;                      -- a row means granted; no row means refused
 * -- refused: report the counter as it stands
 * SELECT used FROM quota WHERE principal = $principal AND window = $window;
 * -- release(key, count) — never below zero, or a refund would hand out budget
 * UPDATE quota SET used = GREATEST(used - $count, 0)
 *  WHERE principal = $principal AND window = $window
 *  RETURNING used;
 * ```
 *
 * An upsert-shaped store writes the same reservation as
 * `INSERT … ON CONFLICT (principal, window) DO UPDATE SET used = quota.used + $count WHERE quota.used + $count <= $limit`.
 * `@spy4x/server/quota/postgres` is that store for Postgres, ready to use.
 *
 * **Anonymous callers share one pool.** A session id is chosen by the caller, so a per-session counter
 * bounds nothing on its own — rotating the id gives a fresh budget every request.
 * `QuotaPolicy.sessions` is the one place that allows session principals at all, and it carries the
 * budget all of them share:
 *
 * ```ts
 * import { createQuotaMeter, type QuotaStore } from "@spy4x/server/quota"
 *
 * declare const store: QuotaStore
 *
 * createQuotaMeter({
 *   policy: { limit: 3, sessions: { poolLimit: 200 } }, // omit `sessions` to refuse anonymous callers
 *   store,
 *   meteredResourceAvailable: true,
 * })
 * ```
 *
 * A session principal spends the pool first and then its own counter; the pool unit is given back both
 * when the own counter refuses and when the store throws instead of answering. The two counters are
 * not one atomic step, so for the length of one store round trip the pool can hold a unit no work
 * spent, which can refuse another session that would just have fit. Nothing can over-_spend_ in either
 * order, and the refund closes that window. What the refund cannot close is a process that dies
 * between the two calls: the pool then keeps the unit until the window rolls, and a lifetime window
 * never rolls. A budget that has to survive that needs reservations stored with an expiry, which this
 * port deliberately does not have. A session id must still be issued and verified by the server — a
 * signed cookie, a server-side session record. The pool bounds what an unverified id can cost; it does
 * not make the id trustworthy.
 *
 * **This is not a rate limiter.** A quota counts business work in a long window, keyed by principal,
 * enforced at the costly action _after_ authentication; a rate limiter counts requests per second,
 * keyed by whatever is cheap and not attacker-controlled, and runs as middleware before routing. `429`
 * here means "this principal has spent their budget", never "you are going too fast". Request
 * smoothing is `platform/rate-limit`, which does not live here.
 *
 * @module
 */

export {
  QuotaDecision,
  QuotaError,
  QuotaErrorCode,
  type QuotaKey,
  type QuotaMeter,
  type QuotaMeterOptions,
  type QuotaPolicy,
  type QuotaPrincipal,
  QuotaPrincipalKind,
  type QuotaReservation,
  type QuotaState,
  type QuotaStore,
} from "./quota-types.ts"
export {
  quotaKey,
  quotaStatusCode,
  resolveQuotaPrincipal,
  SESSION_POOL_PRINCIPAL,
  sessionPoolKey,
} from "./quota-keys.ts"

import {
  QuotaDecision,
  QuotaError,
  QuotaErrorCode,
  type QuotaKey,
  type QuotaMeter,
  type QuotaMeterOptions,
  type QuotaPrincipal,
  QuotaPrincipalKind,
  type QuotaReservation,
  type QuotaState,
} from "./quota-types.ts"
import { quotaKey, sessionPoolKey } from "./quota-keys.ts"
import {
  assertQuotaConfig,
  countSchema,
  INVALID_COUNT_MESSAGE,
  INVALID_RECORD_COUNT_MESSAGE,
  INVALID_RESERVED_AT_MESSAGE,
  recordCountSchema,
  SESSION_PRINCIPAL_MESSAGE,
} from "./quota-checks.ts"

/**
 * Build a {@link QuotaMeter} over an injected policy, store and clock.
 *
 * The returned meter holds no mutable state: every number lives in the store,
 * so two processes share one budget, and a restart cannot reset usage.
 *
 * @throws {QuotaError} `InvalidPolicyLimit` when the policy or the store port is
 * unusable — fail at wiring time, not mid-request.
 */
export function createQuotaMeter(options: QuotaMeterOptions): QuotaMeter {
  assertQuotaConfig(options?.policy, options?.store)

  const { policy, store, meteredResourceAvailable } = options
  const bypassWithOwnKey = policy.bypassWithOwnKey !== false
  const windowSeconds = policy.windowSeconds ?? 0
  const limit = policy.limit
  const clock = options.now ?? Date.now
  // `!== undefined`, not a truthiness test: `sessions` is the whole decision to
  // meter anonymous callers, and an absent one can only mean "refuse".
  const sessions = policy.sessions
  const sessionPoolLimit = sessions?.poolLimit ?? 0

  // Every method reads the clock once, into `nowMs`, and derives both keys from
  // that one reading. Two readings inside one call can fall on either side of a
  // window boundary, and a session reservation would then take the pool unit in
  // one window and its own unit in the next — leaving a pool unit behind that
  // the matching release, keyed by the later window, could not give back.
  const keyFor = (principal: QuotaPrincipal, nowMs: number): QuotaKey =>
    quotaKey(principal, policy, nowMs)

  const poolKeyAt = (nowMs: number): QuotaKey => sessionPoolKey(policy, nowMs)

  const isSession = (principal: QuotaPrincipal): boolean =>
    principal.kind === QuotaPrincipalKind.Session

  /**
   * A session principal is only meterable when the policy said so. Checked
   * before anything else on every method, so a meter wired for authenticated
   * users cannot silently start counting caller-chosen identities.
   */
  const assertPrincipalAllowed = (principal: QuotaPrincipal): void => {
    if (isSession(principal) && sessions === undefined) {
      throw new QuotaError(QuotaErrorCode.SessionPrincipalNotAllowed, SESSION_PRINCIPAL_MESSAGE)
    }
  }

  const stateOf = (decision: QuotaDecision, used: number, metered: boolean): QuotaState => ({
    decision,
    used,
    limit,
    remaining: Math.max(0, limit - used),
    windowSeconds,
    metered,
  })

  /** The service cannot serve at all — a 503, and no counter is read or written. */
  const unavailable = (): QuotaState => ({
    decision: QuotaDecision.Unavailable,
    used: 0,
    limit: 0,
    remaining: 0,
    windowSeconds,
    metered: false,
  })

  /**
   * The caller's own key is not our spend: nothing is read, nothing is written,
   * and the UI reports the metered budget as inactive rather than as "50
   * remaining".
   *
   * `limit`, not the counter: a BYOK request spends nothing, so the budget is
   * reported whole. With `limit: 0` (a disabled budget) the result is `Allowed`
   * with `remaining: 0` — the caller's own key is still usable, and
   * `metered: false` is what tells the UI not to render a counter.
   */
  const ownKeyState = (): QuotaState => ({
    decision: QuotaDecision.Allowed,
    used: 0,
    limit,
    remaining: limit,
    windowSeconds,
    metered: false,
  })

  const assertCount = (count: number): void => {
    if (!countSchema.allows(count)) {
      throw new QuotaError(QuotaErrorCode.InvalidCount, INVALID_COUNT_MESSAGE)
    }
  }

  const assertRecordCount = (count: number): void => {
    if (!recordCountSchema.allows(count)) {
      throw new QuotaError(QuotaErrorCode.InvalidCount, INVALID_RECORD_COUNT_MESSAGE)
    }
  }

  /**
   * `reservedAt` must be a value `reserve` could actually have handed out: a non-negative
   * integer. `Number.isInteger` alone excludes `NaN` and `Infinity`/`-Infinity`, so the
   * remaining check is "not negative". Deliberately *not* checked here: whether it is later
   * than the current clock reading — see {@link clampReservedAt}, which handles that by
   * clamping rather than throwing.
   */
  const assertReservedAt = (reservedAt: number): void => {
    if (!Number.isInteger(reservedAt) || reservedAt < 0) {
      throw new QuotaError(QuotaErrorCode.InvalidReservedAt, INVALID_RESERVED_AT_MESSAGE)
    }
  }

  /**
   * A `reservedAt` later than `actualNow` is clamped to `actualNow`, not refused. A wall
   * clock can step backward between the `reserve` call that produced `reservedAt` and this
   * `release` call — an NTP correction, or the two calls landing on different hosts whose
   * clocks disagree — and a `reservedAt` that only *looks* like it is from the future is
   * still a real reservation's clock reading. Refusing it would leave the unit refunded
   * nowhere until a caller notices `InvalidReservedAt` and retries by hand; clamping treats
   * it as the current window, which is where `release` would have keyed the refund anyway
   * had the caller omitted `reservedAt`.
   */
  const clampReservedAt = (reservedAt: number, actualNow: number): number =>
    Math.min(reservedAt, actualNow)

  const decisionFor = (used: number): QuotaDecision =>
    used < limit ? QuotaDecision.Allowed : QuotaDecision.Exhausted

  /**
   * The state a read reports. A session principal is inside its budget only
   * while the shared pool is too, so the pool is read as well and the stricter
   * of the two answers wins. `used`/`remaining` stay the principal's own
   * numbers — the pool is a ceiling on the whole anonymous population and is
   * not a counter any single visitor can be shown as theirs.
   */
  const readState = async (principal: QuotaPrincipal, nowMs: number): Promise<QuotaState> => {
    const used = await store.read(keyFor(principal, nowMs))
    let decision = decisionFor(used)
    if (decision === QuotaDecision.Allowed && isSession(principal)) {
      const pooled = await store.read(poolKeyAt(nowMs))
      if (pooled >= sessionPoolLimit) decision = QuotaDecision.Exhausted
    }
    return stateOf(decision, used, true)
  }

  /**
   * Give a pool unit back after the reservation it belonged to could not be
   * completed, without replacing the failure the caller has to see.
   *
   * A refund that throws is swallowed on purpose: the store that just rejected
   * the metered reservation is quite likely to reject this too, and the caller
   * needs the original failure, not a second one about the cleanup. What is
   * left behind in that case is one pool unit until the window rolls, which is
   * the same cost as a process that dies between the two calls.
   */
  const releasePoolQuietly = async (nowMs: number, count: number): Promise<void> => {
    try {
      await store.release(poolKeyAt(nowMs), count)
    } catch {
      return
    }
  }

  return {
    async check(principal, checkOptions) {
      assertPrincipalAllowed(principal)
      if (!meteredResourceAvailable) return unavailable()
      if (checkOptions?.hasOwnKey && bypassWithOwnKey) return ownKeyState()
      return await readState(principal, clock())
    },

    async reserve(principal, count = 1, reserveOptions) {
      assertPrincipalAllowed(principal)
      // Count first, then the service condition: a caller bug is not masked by
      // an outage, and no reason to touch the store has existed yet.
      assertCount(count)
      if (!meteredResourceAvailable) return unavailable()
      if (reserveOptions?.hasOwnKey && bypassWithOwnKey) return ownKeyState()

      const nowMs = clock()
      const pooled = isSession(principal)
      if (pooled) {
        // Pool first. Taking the shared budget before the private one means the
        // worst case is a unit held in the pool for the length of one store
        // round trip and then refunded; the reverse order would let a rotating
        // session id spend its own fresh counter before the pool ever saw it.
        const pool = await store.reserve(poolKeyAt(nowMs), count, sessionPoolLimit)
        if (!pool.granted) {
          // `reservedAt` is set here too, not only below on the own-counter branch: every
          // path returns the one clock reading this call read, whether or not anything was
          // actually taken. A caller that releases against an `Exhausted` state's
          // `reservedAt` spends nothing (nothing was reserved), so carrying it costs nothing
          // and keeps the field's presence independent of which branch refused.
          return {
            ...stateOf(QuotaDecision.Exhausted, await store.read(keyFor(principal, nowMs)), true),
            reservedAt: nowMs,
          }
        }
      }

      let own: QuotaReservation
      try {
        own = await store.reserve(keyFor(principal, nowMs), count, limit)
      } catch (error) {
        // The pool unit is already taken at this point, and nothing else will
        // ever give it back: the caller sees a failure, so it has nothing to
        // release. A store that goes down would otherwise close the anonymous
        // tier one unit at a time.
        if (pooled) await releasePoolQuietly(nowMs, count)
        throw error
      }

      if (!own.granted && pooled) await releasePoolQuietly(nowMs, count)
      return {
        ...stateOf(
          own.granted ? QuotaDecision.Allowed : QuotaDecision.Exhausted,
          own.used,
          true,
        ),
        reservedAt: nowMs,
      }
    },

    async release(principal, count = 1, releaseOptions) {
      assertPrincipalAllowed(principal)
      assertCount(count)
      if (!meteredResourceAvailable) return unavailable()
      // The mirror of `reserve`: a bypassed request took nothing, so there is
      // nothing to give back. Without this, the documented reserve-work-release
      // pattern refunds a metered unit for a request that never spent one.
      if (releaseOptions?.hasOwnKey && bypassWithOwnKey) return ownKeyState()

      // `actualNow` is the clock reading this call itself takes — used to validate and
      // clamp `reservedAt` and, when `reservedAt` is given, to read the *current* window's
      // state to return (see below).
      const actualNow = clock()
      const reservedAt = releaseOptions?.reservedAt
      if (reservedAt !== undefined) assertReservedAt(reservedAt)
      // `reservedAt`, when the caller passes the reading `reserve` used, keys the refund by
      // the window the reservation was taken from instead of whatever window the clock is
      // in when the refund runs — clamped to `actualNow` when it names a later moment (see
      // `clampReservedAt`). The test is `=== undefined`, not truthiness: `0` is a real clock
      // reading (a reservation taken at the epoch), not an absent one, and a truthiness test
      // would silently substitute `actualNow` for it.
      const refundAt = reservedAt === undefined ? actualNow : clampReservedAt(reservedAt, actualNow)
      // The reverse of `reserve`, and the order is the whole point: the private
      // counter is refunded first, so a store that fails between the two calls
      // leaves the shared pool holding a unit nothing holds any more. That is
      // the failing-closed direction — the pool refuses a caller it could have
      // served — where refunding the pool first would hand a unit to whoever
      // asks next.
      const used = await store.release(keyFor(principal, refundAt), count)
      if (isSession(principal)) await store.release(poolKeyAt(refundAt), count)

      // When `reservedAt` named a different window than the one the clock is in right now,
      // the refund above landed in that older window, and its `used` count is not what a
      // caller checking their budget right after this call would see — `check`/`get` would
      // answer for the *current* window, which the refund may not have touched at all (it
      // could already be independently exhausted). One extra store read, only paid when
      // `reservedAt` is given, keeps this call's answer consistent with what `check` says
      // immediately afterwards.
      if (reservedAt !== undefined) return await readState(principal, actualNow)
      return stateOf(decisionFor(used), used, true)
    },

    async record(principal, count = 1) {
      assertPrincipalAllowed(principal)
      assertRecordCount(count)
      // A service that cannot serve does not spend the principal's budget (rule 3).
      if (!meteredResourceAvailable) return unavailable()
      const nowMs = clock()
      if (isSession(principal)) await store.increment(poolKeyAt(nowMs), count)
      const used = await store.increment(keyFor(principal, nowMs), count)
      // Above the limit on purpose: the work already happened, so it is
      // recorded and reported, never clamped.
      return stateOf(decisionFor(used), used, true)
    },

    async get(principal) {
      assertPrincipalAllowed(principal)
      if (!meteredResourceAvailable) return unavailable()
      return await readState(principal, clock())
    },
  }
}
