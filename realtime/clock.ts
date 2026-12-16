/**
 * Time and timer ports.
 *
 * Every timing behaviour in this package goes through a {@link TimerClock}, so tests drive a
 * deterministic scheduler instead of sleeping, and no module reads `Date.now` or the timer globals
 * at import time.
 */

import { type Clock as PlatformClock, systemClock } from "@spy4x/platform/universal/time"

/** Opaque handle to a scheduled callback. */
export interface TimerHandle {
  /** Identifier, unique within the clock that issued the handle. */
  readonly id: number
}

/**
 * Time source and timer factory. Implementations: {@link createSystemClock}, `FakeClock`.
 *
 * Extends `Clock` from "@spy4x/platform/universal/time" with the timer methods this
 * package's transport needs on top of the plain instant source.
 *
 * Its timers are not `TimerPort` from "@spy4x/platform/universal/time" because they return
 * `{ id }` handles and add intervals; 2.0 (#1215) replaces them with `TimerPort`.
 */
export interface TimerClock extends PlatformClock {
  /** Calls `callback` every `ms` milliseconds until cleared. */
  setInterval(callback: () => void, ms: number): TimerHandle
  /** Stops an interval; an unknown handle is ignored. */
  clearInterval(handle: TimerHandle): void
  /** Calls `callback` once after `ms` milliseconds unless cleared first. */
  setTimeout(callback: () => void, ms: number): TimerHandle
  /** Cancels a timeout; an unknown or fired handle is ignored. */
  clearTimeout(handle: TimerHandle): void
}

/**
 * The old name of {@link TimerClock}.
 *
 * @deprecated Use `TimerClock`. `Clock` from `@spy4x/platform/universal/time` is the plain
 * instant source this one extends.
 */
export type Clock = TimerClock

/**
 * Clock backed by the platform timers.
 *
 * The globals are read at call time rather than captured at import time, so the module stays safe
 * to import on a server, in a worker and in a test that replaces `globalThis`. `now` delegates to
 * `@spy4x/platform/universal/time`'s `systemClock`, the same `Date.now()` read as before.
 */
export function createSystemClock(): TimerClock {
  return {
    ...systemClock,
    setInterval: (callback, ms) => ({
      id: Number(globalThis.setInterval(callback, ms)),
    }),
    clearInterval: (handle) => globalThis.clearInterval(handle.id),
    setTimeout: (callback, ms) => ({
      id: Number(globalThis.setTimeout(callback, ms)),
    }),
    clearTimeout: (handle) => globalThis.clearTimeout(handle.id),
  }
}
