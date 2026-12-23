/**
 * Transport retry policy, shared by every client in this package.
 *
 * Everything a test needs is injectable: the delay function (`backoff`), the
 * waiter (`sleep`), the elapsed-time source (`clock`) and, inside `backoff`'s
 * jitter, the random source. Production defaults are real; a test supplies a
 * recording timer, a manual clock and a fixed random sequence, so no test ever
 * sleeps, asserts against wall-clock time, or has to tolerate a flake from real
 * randomness.
 */

import {
  backoffDelay,
  type RandomSource as PlatformRandomSource,
} from "@spy4x/platform/universal/async"
import type { NowFn } from "@spy4x/platform/universal/time"

/**
 * Computes a delay. `attempt` is 1-based; `retryAfterMs` is set when the
 * provider sent a parseable `Retry-After` header, which wins over backoff.
 */
export type BackoffFn = (attempt: number, retryAfterMs?: number) => number

/**
 * A source of numbers in `[0, 1)`, the shape `Math.random` has.
 *
 * @deprecated Use `RandomSource` from "@spy4x/platform/universal/async".
 */
export type RandomSource = PlatformRandomSource

/** How often and how long to retry a failed call: attempts, backoff delays and jitter. */
export interface RetryPolicy {
  /** Total attempts, including the first. 1 or fewer disables retrying. */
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

/**
 * Millisecond time source.
 *
 * @deprecated The same type as `NowFn` from `@spy4x/platform/universal/time`, which is
 * now the home for this shape. Use that instead in new code. Kept as its own declaration, not a
 * `= NowFn` alias, so its published signature stays as it was; the two are interchangeable.
 */
export type Clock = () => number

/**
 * Consumes whatever a `Sleeper` returned.
 *
 * A test's recording timer is synchronous and returns `undefined`, which would
 * otherwise leave `await` on a non-promise and trip type-checking in callers.
 */
export const settle = async (result: void | Promise<void>): Promise<void> => {
  await result
}

/**
 * Bounds a single outgoing request, used by every client in this package
 * unless a caller overrides it.
 *
 * Before this constant existed, no client attached a timeout to `fetch` at
 * all: `totalBudgetMs` only stopped new *retries* from being scheduled, so a
 * server that accepted a connection and never answered blocked the caller
 * forever. 10s comfortably covers a slow but healthy endpoint without leaving
 * a caller blocked for anywhere near as long as a typical `totalBudgetMs`.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000

/**
 * True when `cause` is the `TimeoutError` an `AbortSignal.timeout()` firing
 * produces.
 *
 * Safe to use as "this attempt timed out": no client in this package accepts
 * a caller-supplied `AbortSignal`, so the only abort a client's own `fetch`
 * can ever reject with is its own timeout firing, never an unrelated
 * cancellation.
 */
export const isRequestTimeout = (cause: unknown): boolean =>
  cause instanceof Error && cause.name === "TimeoutError"

/**
 * Releases a response's body without reading it.
 *
 * Every client here reports only the status line — `httpStatus`,
 * `statusText` — and never the body, so nothing ever calls `.text()` or
 * `.json()` on a response. Left alone, an unconsumed body keeps its
 * connection open until the runtime's garbage collector gets around to it,
 * which a loop that can make ten attempts should not depend on. `cancel()`
 * releases it immediately; a `null` body (already empty) needs nothing.
 */
export const releaseResponseBody = async (response: Response): Promise<void> => {
  if (response.body !== null) {
    await response.body.cancel()
  }
}

/**
 * Parses a `Retry-After` header.
 *
 * Only the delay-seconds form is honoured; the HTTP-date form is ignored
 * because it needs a wall clock, and a skewed client clock would turn a
 * provider hint into a multi-hour stall.
 *
 * A missing header, a blank header (`""`, `" "`) and a negative or non-numeric
 * value all return `undefined`, meaning "no hint" — the caller's backoff
 * applies. Returning `0` for a blank header would delete all backoff, because
 * `0` is a valid delay; the trim is what separates "absent" from "zero".
 */
export const parseRetryAfterMs = (value: string | null): number | undefined => {
  if (value === null) {
    return undefined
  }
  const trimmed = value.trim()
  if (trimmed === "") {
    return undefined
  }
  const seconds = Number(trimmed)
  if (!Number.isFinite(seconds) || seconds < 0) {
    return undefined
  }
  return Math.round(seconds * 1000)
}

/**
 * Exponential backoff, clamped and optionally jittered.
 *
 * `Retry-After` short-circuits the computation and gets no jitter, so a client
 * never retries sooner than the server asked. The `maxDelayMs` clamp still
 * applies, so a hostile or buggy provider cannot pin a process for a week.
 *
 * Jitter is **real randomness**, drawn from `random` (`Math.random` unless a
 * caller injects another source), not a value derived from `attempt` and
 * `retryAfterMs`. A per-attempt formula is a deterministic function of inputs
 * every process shares, so every process computed the exact same "jittered"
 * delay — the opposite of what jitter exists for, which is to de-synchronise
 * callers that started together. `random` follows `Math.random`'s contract
 * (`[0, 1)`), so a test can inject a fixed sequence and still exercise this
 * exact code path deterministically.
 *
 * The capping and jittering is `@spy4x/platform/universal/async`'s
 * `backoffDelay`: this function owns the exponential growth formula and the
 * `Retry-After` override.
 *
 * @deprecated Thin wrapper over `backoffDelay` from "@spy4x/platform/universal/async",
 * kept for this module's existing 1-based-attempt, `Retry-After`-aware call shape. New code
 * should call `backoffDelay` directly.
 */
export const createExponentialBackoff = (
  policy: Pick<RetryPolicy, "baseDelayMs" | "maxDelayMs" | "jitterRatio">,
  random: RandomSource = Math.random,
): BackoffFn =>
(attempt, retryAfterMs) => {
  if (retryAfterMs !== undefined) {
    // The server named the earliest retry, so jitter must never shorten it.
    return Math.min(Math.max(retryAfterMs, 0), policy.maxDelayMs)
  }
  return backoffDelay({
    rawMs: policy.baseDelayMs * 2 ** (attempt - 1),
    maxMs: policy.maxDelayMs,
    jitterRatio: policy.jitterRatio,
    mode: "symmetric",
    minFloorMs: policy.baseDelayMs > 0 ? 1 : 0,
    random,
  })
}

/** Statuses worth another attempt: rate limiting and upstream faults. */
export const isTransientStatus = (status: number): boolean => status === 429 || status >= 500

/**
 * Statuses that will never succeed on a retry: the request itself is wrong.
 *
 * @deprecated No client in this package uses it; compare `status >= 400 && status < 500` in
 * place. Removed in 2.0.
 */
export const isPermanentStatus = (status: number): boolean => status >= 400 && status < 500

/**
 * Describes a transport failure **without** the request URL.
 *
 * A webhook URL and a healthchecks ping URL both carry their credential in the
 * path, and `fetch` puts the whole thing in its error text
 * (`Invalid URL: 'https://hooks.slack.example.invalid/services/T/B/token'`).
 * Returning `cause.message` therefore returned the secret. The error's own
 * `name` and a fixed description are enough to diagnose a transport failure;
 * the URL belongs in the caller's debugger, not in a value that gets logged,
 * rendered into a UI or pasted into an issue.
 *
 * Only a `name` that is a string at runtime is interpolated. `Error.name` is a
 * writable property, so a caller controls the value as well as the text: a
 * non-string falls back to the plain description instead of becoming
 * `"null: …"` or `"42: …"`, and a `Symbol` cannot throw out of the template
 * literal. See `readErrorName`.
 *
 * Even a string `name` is caller text, and a writable one can carry a token, so
 * only a name in {@link TRANSPORT_ERROR_NAMES} (platform and runtime error
 * classes) is interpolated; any other falls back to the plain description.
 */
export const describeTransportError = (cause: unknown): string => {
  const name = readErrorName(cause)
  if (name !== undefined && TRANSPORT_ERROR_NAMES.has(name)) {
    return `${name}: transport failure (url withheld)`
  }
  return "transport failure (url withheld)"
}

/**
 * Error names `describeTransportError` may print: the platform's (`fetch`,
 * `AbortSignal`, `DOMException`) and Deno's network errors. Fixed code, never
 * caller text.
 */
const TRANSPORT_ERROR_NAMES: ReadonlySet<string> = new Set([
  "TypeError",
  "SyntaxError",
  "RangeError",
  "AbortError",
  "TimeoutError",
  "NetworkError",
  "ConnectionRefused",
  "ConnectionReset",
  "ConnectionAborted",
  "NotConnected",
  "TimedOut",
  "Http",
  "Interrupted",
])

/**
 * Reads `cause.name`, or `undefined` unless that read yields a string.
 *
 * Both halves are load-bearing. The **read** is guarded because `name` is not a
 * data property: a hostile `Error` subclass can define it as a throwing getter,
 * and an ordinary property read would then propagate that throw out of a
 * function whose whole contract is to *return* a description. The notifiers that
 * call it promise a result and never a rejection, so an unguarded read here is
 * the difference between a failure result and an exception on the caller's
 * stack.
 *
 * The **value** is type-checked because `Error.name`'s `string` is a
 * declaration, not a runtime invariant — the property is writable, so whatever
 * the caller stored arrives here. A `Symbol` is the sharpest case: `${name}`
 * throws `TypeError: Cannot convert a Symbol value to a string`, which
 * re-opened the rejection the guard above exists to close. A
 * non-string-but-stringifiable value (`null`, `42`, an object) is refused too
 * rather than coerced: `name` is caller text and the field it feeds is a
 * returned, loggable string, so "not a string" means the plain
 * `transport failure (url withheld)` wording rather than
 * `"null: transport failure (url withheld)"` or `"42: …"`. The only name the
 * caller interpolates is one that was a string to begin with.
 */
const readErrorName = (cause: unknown): string | undefined => {
  try {
    if (!(cause instanceof Error)) {
      return undefined
    }
    // Annotated `unknown`: the declared type would make the check below a
    // compile-time no-op instead of a runtime one.
    const name: unknown = cause.name
    return typeof name === "string" ? name : undefined
  } catch {
    return undefined
  }
}

/** What `runWithRetry` returns: the last attempt's result, the attempt count and the time waited. */
export interface RetryRunResult<R> {
  /** Attempts performed, including the first. */
  attempts: number
  /** Sum of the delays actually waited before retrying. */
  waitedMs: number
  /** Whatever the final `attempt` call returned. */
  result: R
}

/** What `runWithRetry` takes: the retry policy and the attempt to run. */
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
  /** Waits between attempts; a test passes one that returns at once. */
  sleep: Sleeper
  /** The current time in milliseconds, for the budget. */
  clock: NowFn
  /** The delay before the next attempt. */
  backoff: BackoffFn
}

/**
 * Runs `attempt` under `policy`.
 *
 * Stops on the first non-failed attempt, when attempts are exhausted, or when
 * the next delay cannot fit in `totalBudgetMs` measured from the injected
 * clock. If `sleep` throws or rejects, the last failure is returned. `onDelay`
 * sees every requested delay, but `waitedMs` counts only completed waits.
 *
 * `maxAttempts <= 0` is treated as **one** attempt, not zero: a policy that
 * performs no attempt at all would have no result to report, and the two
 * copies of this module previously disagreed about that.
 */
export const runWithRetry = async <R>(options: RetryRunOptions<R>): Promise<RetryRunResult<R>> => {
  const { policy, attempt, sleep, clock, backoff } = options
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
      await settle(sleep(delayMs))
    } catch {
      break
    }
    waitedMs += delayMs
  }

  return { attempts, waitedMs, result: lastValue as R }
}
