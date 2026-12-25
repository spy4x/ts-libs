/**
 * `sleep`, `debounce` (cancelable, unref'd), `backoffDelay` (a capped, jittered backoff delay)
 * and `runWithRetry` (a generic retry loop with policy, budget and injectable timing).
 *
 * @module
 */

import { DEFAULT_DEBOUNCE_DELAY } from "./constants.ts"
import { type NowFn, systemNow } from "./time.ts"

/** Wait `ms` milliseconds. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Trailing-edge debounce.
 *
 * Each call resets the timer; only the last call's arguments reach `fn`. The timer is **unref'd**
 * where the runtime supports it, so a pending debounce never keeps a Deno process alive.
 *
 * `cancel()` drops a pending call, `flush()` runs it now, and `pending()` reports whether one is
 * queued, which is what makes the behaviour assertable without sleeping. Call `flush()` before a
 * page unloads or a process exits, or the last call is lost with the timer.
 */
export interface Debounced<Params extends unknown[]> {
  (...args: Params): void
  /** Drop a queued invocation. */
  cancel(): void
  /** Run a queued invocation now, with its arguments, instead of when the timer fires. */
  flush(): void
  /** Whether an invocation is queued. */
  pending(): boolean
}

/** Wrap `fn` in a trailing-edge debounce. */
export function debounce<Params extends unknown[]>(
  fn: (...args: Params) => unknown,
  delay = DEFAULT_DEBOUNCE_DELAY,
): Debounced<Params> {
  let timer: ReturnType<typeof setTimeout> | null = null
  let queued: Params | null = null

  const run = () => {
    if (timer !== null) clearTimeout(timer)
    timer = null
    const args = queued
    queued = null
    if (args !== null) fn(...args)
  }

  const debounced = (...args: Params) => {
    if (timer !== null) clearTimeout(timer)
    queued = args
    timer = setTimeout(run, delay)
    // Deno and Node expose `unref`; browsers do not.
    const handle = timer as unknown as { unref?: () => void }
    handle.unref?.()
  }

  debounced.cancel = () => {
    if (timer !== null) clearTimeout(timer)
    timer = null
    queued = null
  }
  debounced.flush = run
  debounced.pending = () => timer !== null
  return debounced
}

/**
 * A source of numbers in `[0, 1)`, the shape `Math.random` has.
 *
 * Injectable so a test can supply a fixed sequence instead of the platform's real generator: a
 * jitter computation stays testable without becoming predictable in production.
 */
export type RandomSource = () => number

/** How {@linkcode backoffDelay} spreads a capped delay. */
export type BackoffJitterMode =
  /** `capped +/- capped * jitterRatio`, then re-clamped to `[minFloorMs, maxMs]`. */
  | "symmetric"
  /** `[capped * (1 - jitterRatio), capped]` — never longer than the unjittered delay. */
  | "downward"

/** Options for {@link backoffDelay}. */
export interface BackoffDelayOptions {
  /**
   * The delay before jitter, in milliseconds. Callers compute this from whatever grows per
   * attempt — `baseMs * factor ** attempt`, a provider's `Retry-After` hint, or anything else —
   * so this function owns only the part that was duplicated: capping and jittering.
   */
  rawMs: number
  /** Ceiling no returned delay ever exceeds. */
  maxMs: number
  /**
   * Jitter fraction. `0` or less: `"symmetric"` returns the capped delay unrounded and
   * unchanged; `"downward"` still rounds and still calls `random()`. See {@linkcode backoffDelay}.
   */
  jitterRatio: number
  /** Which side of the capped delay jitter is drawn from. */
  mode: BackoffJitterMode
  /**
   * Floor applied after `"symmetric"` jitter, before the final clamp to `maxMs`. Ignored for
   * `"downward"`, which already never goes below `capped * (1 - jitterRatio)`. Defaults to `0`.
   */
  minFloorMs?: number
  /** Uniform source in `[0, 1)`. Defaults to `Math.random`. */
  random?: RandomSource
}

/**
 * Caps a raw delay and jitters it: the exponential-backoff arithmetic shared by
 * `integrations/retry.ts`'s `createExponentialBackoff` (symmetric jitter around the capped delay)
 * and `realtime/backoff.ts`'s `nextBackoffDelay` (jitter that only ever shortens the wait). Each
 * supplies its own `rawMs` growth formula and jitter mode.
 *
 * `"symmetric"` jitters in both directions: `capped + (random() * 2 - 1) * capped * jitterRatio`,
 * clamped to `[minFloorMs, maxMs]`. It rounds only when `jitterRatio > 0`; at `0` or below it
 * returns the capped value exactly as given — a caller that passes a non-integer `maxMs`
 * (`raw > maxMs`, `jitterRatio: 0`) gets that exact non-integer back, not a rounded one, matching
 * `createExponentialBackoff`'s original, unrounded early return.
 *
 * `"downward"` only ever removes wait: a value drawn uniformly from
 * `[capped * (1 - jitterRatio), capped]`, and unlike `"symmetric"` it always rounds, and always
 * calls `random()`, even when `jitterRatio` is `0` or less — that always-call, always-round shape
 * matches `nextBackoffDelay`'s original, which never special-cased a zero ratio.
 *
 * The two modes exist because they answer different questions — "de-synchronise callers without
 * ever waiting longer than the plain schedule" versus "still center on the plain schedule, so
 * `jitterRatio` reads as a symmetric error band" — and changing either now would change either
 * caller's already-shipped delays, so neither replaces the other.
 */
export function backoffDelay(options: BackoffDelayOptions): number {
  const { rawMs, maxMs, jitterRatio, mode, minFloorMs = 0, random = Math.random } = options
  if (mode === "downward") {
    const capped = Math.min(maxMs, rawMs)
    const floor = capped * (1 - Math.min(Math.max(jitterRatio, 0), 0.999))
    const value = floor + random() * (capped - floor)
    return Math.min(maxMs, Math.max(0, Math.round(value)))
  }
  const capped = Math.min(Math.max(rawMs, 0), maxMs)
  if (jitterRatio <= 0) {
    return capped
  }
  const span = capped * jitterRatio
  const jitter = (random() * 2 - 1) * span
  return Math.round(Math.min(Math.max(capped + jitter, minFloorMs), maxMs))
}

/**
 * Computes a delay in milliseconds. `attempt` is 1-based; `retryAfterMs` is set when the caller
 * received an explicit retry-after hint, which wins over computed backoff.
 */
export type BackoffFn = (attempt: number, retryAfterMs?: number) => number

/** How often and how long to retry a failed call: attempts, backoff delays and jitter. */
export interface RetryPolicy {
  /** Total attempts, including the first. 1 or fewer runs a single attempt without retrying. */
  maxAttempts: number
  /** Delay before the second attempt. */
  baseDelayMs: number
  /** Ceiling for a single delay. */
  maxDelayMs: number
  /** Wall-clock ceiling for the whole operation, measured with `clock`. */
  totalBudgetMs: number
  /** Symmetric jitter fraction applied to a computed backoff, 0 to 1. */
  jitterRatio: number
  /** Receives every requested delay, in order. Defaults to nothing. */
  onDelay?: (delayMs: number, attempt: number) => void
}

/** Waits a duration. Injected so a test can record instead of sleeping. */
export type Sleeper = (ms: number) => Promise<void>

/** What {@link runWithRetry} returns: the last attempt's result, count and time waited. */
export interface RetryRunResult<R> {
  /** Attempts performed, including the first. */
  attempts: number
  /** Sum of the delays actually waited before retrying. */
  waitedMs: number
  /** Whatever the final `attempt` call returned. */
  result: R
}

/** What {@link runWithRetry} takes: the retry policy, attempt callback and optional timing. */
export interface RetryRunOptions<R> {
  /** How many attempts, and the time they may take together. */
  policy: RetryPolicy
  /**
   * Performs one attempt. Return `{ failed: true }` to request a retry.
   *
   * `remainingBudgetMs` is `totalBudgetMs` minus the elapsed time so far,
   * floored at 0. A caller that issues a real request should bound it with
   * `Math.min(itsOwnTimeout, remainingBudgetMs)`: without that, `totalBudgetMs`
   * only ever stopped a *future* retry from being scheduled, so a single
   * attempt with its own generous timeout could still run well past the
   * budget it was supposed to respect.
   */
  attempt: (
    attempt: number,
    remainingBudgetMs: number,
  ) => Promise<{ failed: boolean; retryAfterMs?: number; value: R }>
  /** Waits between attempts. Defaults to {@link sleep}. */
  sleep?: Sleeper
  /** The current time in milliseconds, for the budget. Defaults to {@link systemNow}. */
  clock?: NowFn
  /**
   * Computes the delay before the next attempt. Defaults to symmetric exponential backoff via
   * {@link backoffDelay}, with `retryAfterMs` honoured unjittered and clamped to
   * `[0, policy.maxDelayMs]`.
   */
  backoff?: BackoffFn
}

const defaultBackoff = (policy: RetryPolicy): BackoffFn => (attempt, retryAfterMs) => {
  if (retryAfterMs !== undefined) {
    return Math.min(Math.max(retryAfterMs, 0), policy.maxDelayMs)
  }
  return backoffDelay({
    rawMs: policy.baseDelayMs * 2 ** (attempt - 1),
    maxMs: policy.maxDelayMs,
    jitterRatio: policy.jitterRatio,
    mode: "symmetric",
    minFloorMs: policy.baseDelayMs > 0 ? 1 : 0,
  })
}

/**
 * Runs `attempt` under `policy`.
 *
 * Stops on the first non-failed attempt, when attempts are exhausted, or when
 * the next delay cannot fit in `totalBudgetMs` measured from `clock`. If `sleep`
 * throws or rejects, the last failure is returned. `onDelay` sees every requested
 * delay, but `waitedMs` counts only completed waits.
 *
 * `maxAttempts <= 0` is treated as **one** attempt, not zero: a policy that
 * performs no attempt at all would have no result to report.
 */
export async function runWithRetry<R>(
  options: RetryRunOptions<R>,
): Promise<RetryRunResult<R>> {
  const {
    policy,
    attempt,
    sleep: wait = sleep,
    clock = systemNow,
    backoff = defaultBackoff(policy),
  } = options
  const totalAttempts = Math.max(policy.maxAttempts, 1)
  const startedAt = clock()
  let attempts = 0
  let waitedMs = 0
  let lastValue: R | undefined

  for (let index = 1; index <= totalAttempts; index++) {
    attempts = index
    const remainingBudgetMs = Math.max(policy.totalBudgetMs - (clock() - startedAt), 0)
    const outcome = await attempt(index, remainingBudgetMs)
    lastValue = outcome.value
    if (!outcome.failed || index === totalAttempts) {
      break
    }
    const delayMs = backoff(index, outcome.retryAfterMs)
    if (clock() - startedAt + delayMs > policy.totalBudgetMs) {
      break
    }
    policy.onDelay?.(delayMs, index)
    try {
      await wait(delayMs)
    } catch {
      break
    }
    waitedMs += delayMs
  }

  return { attempts, waitedMs, result: lastValue as R }
}
