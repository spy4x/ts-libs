/**
 * Types of quota metering: decisions, errors, principals, policies, the store port and the meter.
 *
 * @module
 */

/** What a caller should do with a check: proceed, stop, or turn the feature off. */
export enum QuotaDecision {
  /** The principal is inside the budget; the work may proceed. */
  Allowed = 1,
  /**
   * The budget is spent. Maps to `429` — an exhausted entitlement, not a flood.
   */
  Exhausted = 2,
  /**
   * The metered provider key is not configured, so there is nothing to meter.
   * Maps to `503`. Retrying later may work, and it is emphatically not
   * {@link Exhausted}.
   */
  Unavailable = 3,
}

/** Who owns a counter. Sessions are the anonymous fallback. */
export enum QuotaPrincipalKind {
  /** An authenticated principal; has priority over a session id. */
  User = 1,
  /** An anonymous principal identified by a session id. */
  Session = 2,
}

/**
 * Why a quota operation was refused. Typed so callers branch on a code, never on
 * an error message.
 */
export enum QuotaErrorCode {
  /** Neither a user nor a session id was supplied — a caller error (`400`). */
  NoPrincipal = 1,
  /** `count` was not a bounded positive integer — refusing beats a corrupt or drained counter. */
  InvalidCount = 2,
  /**
   * The policy has an invalid `limit`, `sessions`, `name`, `windowSeconds` or
   * `bypassWithOwnKey`, or the store port is incomplete.
   */
  InvalidPolicyLimit = 3,
  /**
   * A session principal was metered under a policy with no `sessions` budget — a
   * wiring error (`400` for the caller, or a refusal to serve anonymously).
   */
  SessionPrincipalNotAllowed = 4,
  /**
   * `release`'s `options.reservedAt` was not a non-negative integer — refusing beats
   * keying a refund by a value corrupted in transit. A `reservedAt` later than the
   * current clock reading does *not* throw this: it is clamped instead, because a wall
   * clock can step backward between `reserve` and `release` (time sync, a second host)
   * and a value that only looks like it is from the future is still a real reservation.
   */
  InvalidReservedAt = 5,
}

/**
 * The only error a caller has to catch to answer a misconfigured or
 * ill-formed metering call.
 *
 * Messages are constants and never echo the offending value: a `count`, a
 * `limit` and a principal id are not secret, but an error string is the last
 * place an id should travel, and a constant message keeps
 * {@link QuotaErrorCode} the only classification surface.
 */
export class QuotaError extends Error {
  /** Machine-readable reason; branch on this, never on `message`. */
  readonly code: QuotaErrorCode

  /** `options.cause` keeps the error that led here, as `Error` does. */
  constructor(code: QuotaErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "QuotaError"
    this.code = code
  }
}

/** The identity a counter is billed to. */
export interface QuotaPrincipal {
  /** Whether {@link QuotaPrincipal.id} names a user or a session. */
  kind: QuotaPrincipalKind
  /** The user id or the session id, already trimmed and non-empty. */
  id: string
}

/** The metered budget as the UI needs to render it. */
export interface QuotaState {
  /** Whether the principal may spend now, and if not, why. */
  decision: QuotaDecision
  /** Units spent in the current window. */
  used: number
  /** Units the window allows. */
  limit: number
  /** Always `max(0, limit - used)`; `0` once the budget is spent, never negative. */
  remaining: number
  /** 0 means one single lifetime window. */
  windowSeconds: number
  /**
   * false when a caller-supplied (BYOK) key bypassed the metered budget, or when no metered key
   * exists.
   */
  metered: boolean
  /**
   * The clock reading {@link QuotaMeter.reserve} used to key the units it took,
   * present only on the state `reserve` itself returns. Pass it straight through
   * to the matching {@link QuotaMeter.release} so a refund lands in the window
   * the reservation was taken from rather than whatever window the clock is in
   * when the refund runs.
   */
  reservedAt?: number
}

/** The budget a principal is entitled to. */
export interface QuotaPolicy {
  /**
   * Optional namespace for this quota's counters inside a shared
   * {@link QuotaStore} table or KV namespace.
   *
   * When set, {@link quotaKey} and {@link sessionPoolKey} prefix `window` with
   * `<name>:` so two named quotas (and their shared session pools) sharing one
   * store count separately. Omitted (or `undefined`), `window` stays `"all"` or
   * `w<index>` so existing counters stay valid.
   *
   * When passed to `createQuotaMeter`, must be a non-empty trimmed single-line
   * string.
   */
  name?: string
  /**
   * Units of business work allowed inside one window. `0` is legitimate and
   * means the budget is disabled — *not* "no key configured" (see rule 5 in the
   * module doc).
   *
   * The value is configuration with no module-level constant behind it (rule 6).
   */
  limit: number
  /**
   * Omitted → one lifetime window. > 0 → a fixed window of that many seconds,
   * keyed by wall-clock bucket (see {@link quotaKey}). Long by definition: a
   * period-shaped entitlement, not a throughput control.
   *
   * An *explicit* `0` is refused by the policy schema rather than read as
   * "lifetime" — omit the field instead. Note that {@link quotaKey} still
   * treats a `0` it is handed (a hand-built policy, never one this factory
   * validated) as the lifetime window, because that is the only sane reading of
   * "no window length".
   */
  windowSeconds?: number
  /** Default true: a BYOK request bypasses metering entirely. */
  bypassWithOwnKey?: boolean
  /**
   * Anonymous (session) principals, and the budget they all share.
   *
   * Omitted, every session principal is refused with
   * {@link QuotaErrorCode.SessionPrincipalNotAllowed}: only an authenticated
   * user can be metered. Present, `poolLimit` is one counter that *every*
   * session principal spends from, on top of that principal's own `limit`.
   *
   * The pool exists because a session id is chosen by the caller. A per-session
   * counter alone bounds nothing — a client that mints a new id per request
   * starts every request with a fresh budget — so the pool is what actually caps
   * what anonymous traffic can spend. Size it as "what this installation is
   * willing to give away in one window", not as a per-visitor number.
   *
   * The nesting is the contract: allowing session principals and naming their
   * shared budget is one decision, so the type makes it impossible to do the
   * first without the second.
   *
   * A session id must still be **issued and verified by the server** (a signed
   * cookie, a server-side session record). An unverified id from a header is an
   * identity the caller wrote for itself: the pool bounds the damage, it does
   * not make the id trustworthy.
   */
  sessions?: { poolLimit: number }
}

/**
 * The identity of a counter: one principal inside one window. `window` is
 * `"all"` or `w<index>`, prefixed with `<name>:` when {@link QuotaPolicy.name}
 * is set. Unnamed quotas with the same principal, store and window length
 * share a counter. Give them distinct names to count separately.
 *
 * Both halves are opaque to {@link QuotaStore} — it stores an opaque composite
 * key, which is what lets one SQL table or one KV namespace hold every quota in
 * an installation.
 */
export interface QuotaKey {
  /** The principal's half of the key. */
  principal: string
  /** The window's half: `"all"` or `w<index>`, prefixed with `<name>:` when named. */
  window: string
}

/** What {@link QuotaStore.reserve} answers: whether the units were taken, and the counter after. */
export interface QuotaReservation {
  /** True when the store took `count` units; false when the limit would have been passed. */
  granted: boolean
  /** The counter after the attempt — unchanged when `granted` is false. */
  used: number
}

/**
 * The injected persistence port — no DB driver, no KV client, no clock.
 *
 * Every method must be **one atomic operation** on the counter. This module
 * never reads a counter and writes it back, precisely so a store can satisfy the
 * port with a single statement; a read-modify-write store loses an increment
 * under concurrency and is not a correct implementation.
 *
 * `reserve` is the only method that may gate work, because deciding and
 * spending have to be the same step. In SQL that is one conditional update:
 *
 * ```sql
 * UPDATE quota SET used = used + $count
 *  WHERE principal = $principal AND window = $window AND used + $count <= $limit
 *  RETURNING used
 * ```
 *
 * A returned row is `{ granted: true, used }`; no row means the limit would have
 * been passed, and the store answers `{ granted: false, used }` with a plain
 * read (`0` when the row does not exist yet). An upsert-shaped store does the
 * same with `INSERT … ON CONFLICT DO UPDATE SET used = quota.used + $count
 * WHERE quota.used + $count <= $limit`.
 */
export interface QuotaStore {
  /** Returns the counter for `key`, `0` when it does not exist yet. */
  read(key: QuotaKey): Promise<number>
  /**
   * Adds `count` and returns the new total, whatever the limit says. This is the
   * after-the-fact path used by {@link QuotaMeter.record}; it cannot gate work.
   */
  increment(key: QuotaKey, count: number): Promise<number>
  /**
   * Adds `count` **only if** the result stays within `limit`, in one atomic
   * step, and reports whether it did.
   */
  reserve(key: QuotaKey, count: number, limit: number): Promise<QuotaReservation>
  /**
   * Gives `count` units back and returns the new total. Never goes below zero:
   * a store subtracts with `GREATEST(used - $count, 0)`, because a refund that
   * drove a counter negative would hand out free budget.
   */
  release(key: QuotaKey, count: number): Promise<number>
}

/** Construction options for {@link createQuotaMeter}. */
export interface QuotaMeterOptions {
  /** The budget: its limit, its window and who may spend it. */
  policy: QuotaPolicy
  /** Where the counters live. */
  store: QuotaStore
  /**
   * False when the shared resource the budget meters — a provider key, a licence
   * seat, a pool of workers — is not configured. Every call then answers
   * `Unavailable` (503), not `Exhausted` (429), and no counter is touched.
   */
  meteredResourceAvailable: boolean
  /** Milliseconds since the epoch, injected for determinism. Defaults to `Date.now`. */
  now?: () => number
}

/**
 * The metering surface. Every method is `async` even where an implementation
 * happens to be synchronous, so a store can be remote.
 */
export interface QuotaMeter {
  /**
   * Inspect the budget without spending any of it — **for display only**.
   *
   * This is what renders "37 of 50 used". It must not gate work: between the
   * answer and the work, any number of other requests can spend the same
   * budget, so ten parallel callers all read "one left" and all proceed.
   * {@link QuotaMeter.reserve} is the gate, and it is the only method that
   * decides and spends in one step.
   *
   * `hasOwnKey` mirrors the caller having supplied their own provider key: with
   * the default policy the budget is bypassed, `used: 0`, `remaining: limit`,
   * `metered: false`, and the store is not touched. It is a `boolean` because it
   * marks that a key exists; the key itself never reaches the meter.
   */
  check(principal: QuotaPrincipal, options?: { hasOwnKey?: boolean }): Promise<QuotaState>
  /**
   * Take `count` (default 1) units of the budget **before** the work, and report
   * whether they were taken. This is the only safe gate: the decision and the
   * spend are one atomic store operation, so parallel callers cannot all be told
   * they have the last unit.
   *
   * `Allowed` means the units are now charged to the principal and the work may
   * proceed. `Exhausted` means nothing was charged and the work must not run.
   * When the work then fails for a reason the principal should not pay for, give
   * the units back with {@link QuotaMeter.release}.
   *
   * A session principal spends twice: first from the pool every session shares
   * ({@link QuotaPolicy.sessions}), then from its own counter. Reserving two
   * counters is not one atomic step, so the order matters and is fixed — pool
   * first, own counter second, and the pool unit is given back both when the own
   * counter refuses and when the store throws instead of answering. In the window
   * between the two calls the pool counts a unit that was never spent, which can
   * refuse another session that would just have fit; the refund closes that
   * window, and no over-*spend* is possible in either order.
   *
   * One case the refund cannot close: a process that dies between the two calls
   * leaves a pool unit taken until the window rolls, and a lifetime window never
   * rolls. A budget that must survive that needs reservations stored with an
   * expiry, which this port deliberately does not have.
   *
   * The returned {@link QuotaState} carries `reservedAt`, the clock reading this
   * call used to key the units it took. Pass it to the matching
   * {@link QuotaMeter.release} so the refund lands in the same window.
   *
   * @throws {QuotaError} `InvalidCount` when `count` is not an integer between 1
   * and 1_000_000, `SessionPrincipalNotAllowed` when the policy has no
   * `sessions` budget and the principal is a session.
   */
  reserve(
    principal: QuotaPrincipal,
    count?: number,
    options?: { hasOwnKey?: boolean },
  ): Promise<QuotaState>
  /**
   * Give `count` (default 1) reserved units back after work that did not happen
   * — the provider call failed, the upload was rejected, the job was cancelled.
   * Returns the state after the refund.
   *
   * Only for units {@link QuotaMeter.reserve} took.
   *
   * **A refund is not idempotent, and a `release` that threw must not be
   * retried for a session principal, or for any principal when `reservedAt`
   * is given.** Releasing the same reservation twice gives the units back
   * twice; only a counter already at zero absorbs the second one, because a
   * store never goes below zero. For a session principal a release is two
   * store calls — the principal's own counter first, then the shared pool —
   * so after one of them has failed the other has already been refunded, and
   * a retry gives that refund a second time. The caller cannot tell which of
   * the two calls failed, so it cannot tell which counter a retry would
   * double-refund: if the own-counter call failed nothing was refunded and a
   * retry is exact; if the pool call failed the own counter was already
   * refunded and a retry refunds it again, over-crediting the caller's own
   * counter (absorbed at zero once it gets there). With `reservedAt`,
   * `release` makes a third store call — a read of the current window's
   * state — after both refunds have landed; if that read throws, both
   * counters were already refunded, and a retry refunds both again, the pool
   * included. The own counter is refunded first so that a failure part-way
   * through the *refund* pair leaves the pool holding a unit that nothing
   * holds any more: short rather than over-credited, and cleared when the
   * window rolls. That ordering says nothing about the third call, which
   * runs after both refunds regardless of `reservedAt`.
   *
   * `options` mirrors {@link QuotaMeter.reserve}'s, and a caller passes the same
   * value to both: a request that brought its own key reserved nothing, so its
   * release must spend nothing either. Passing `hasOwnKey` on the reserve and
   * not on the release refunds a metered unit that was never taken.
   *
   * `options.reservedAt`, when passed, is the clock reading `reserve` used
   * (`QuotaState.reservedAt` on the state `reserve` returned) — pass it straight
   * through and the refund keys both the principal's own counter and the shared
   * pool by that reading instead of the current clock. Omitted, `release` keys
   * by the window the clock is in **now**, exactly as before: a reservation that
   * outlives a window boundary is then refunded against the new window, and the
   * old one keeps the unit until it rolls. The unit moves between windows and
   * the total across the two is unchanged either way; keep a unit of work
   * shorter than the window, use a lifetime window, or pass `reservedAt` to make
   * this impossible. A `reservedAt` that is not a non-negative integer throws
   * `InvalidReservedAt` rather than being used. A `reservedAt` later than
   * `release`'s own clock reading is **clamped** to that reading instead of
   * refused — a wall clock can step backward between the `reserve` call that
   * produced it and this call (an NTP correction, or the two calls landing on
   * different hosts), and a value that only looks like it is from the future
   * is still a real reservation; clamping treats it as the current window,
   * which is where the refund would have been keyed had `reservedAt` been
   * omitted.
   *
   * **The returned state is always the *current* window's, not the refunded
   * window's, when `reservedAt` is given.** A refund that landed in an older
   * window is not what `check`/`get` would answer right now — the current window
   * may already be independently exhausted, or have room the old one did not —
   * so `release` reads it fresh (one extra store call) rather than report the
   * refunded window's `used` under a state the caller would reasonably read as
   * "my situation right now". Without `reservedAt`, the refunded window *is* the
   * current one, so this costs nothing extra. **This third store call is why a
   * `release` called with `reservedAt` must not be retried after it throws**,
   * exactly like a session principal's release: both refunds may already have
   * landed, and a retry would refund them again.
   *
   * @throws {QuotaError} `InvalidCount`, `SessionPrincipalNotAllowed` — as
   * {@link QuotaMeter.reserve} — and `InvalidReservedAt` when `options.reservedAt`
   * is given and is not a non-negative integer.
   */
  release(
    principal: QuotaPrincipal,
    count?: number,
    options?: { hasOwnKey?: boolean; reservedAt?: number },
  ): Promise<QuotaState>
  /**
   * Add `count` (default 1) units of completed business work and return the
   * resulting state. Call it
   * *after* the work: the result may be `Exhausted` with `used > limit`, and
   * that overshoot is reported, never clamped away.
   *
   * This is accounting, not a gate: it records work that already happened and it
   * cannot refuse anything. Use it where overshoot is acceptable and the
   * `check`-then-`record` pair is *not* how concurrent work is bounded — that is
   * {@link QuotaMeter.reserve}.
   *
   * There is deliberately no BYOK parameter here. A BYOK request never reaches
   * this method: the caller records only on the path where {@link check}
   * returned `Allowed`, and `check` is where the own-key bypass lives. This
   * meter cannot tell on its own whether the work it is being told about was
   * paid for by the caller's key or by the metered one, so a call site that records
   * unconditionally charges the metered budget for BYOK work. That is the caller's invariant to keep, and
   * this contract is stated rather than silently assumed.
   *
   * @throws {QuotaError} `InvalidCount` when `count` is not a positive safe
   * integer.
   */
  record(principal: QuotaPrincipal, count?: number): Promise<QuotaState>
  /**
   * Read the current budget without incrementing.
   *
   * `hasOwnKey` is unknown on a read, so this reports the metered budget
   * (`metered: meteredResourceAvailable`); the caller marks BYOK separately.
   */
  get(principal: QuotaPrincipal): Promise<QuotaState>
}
