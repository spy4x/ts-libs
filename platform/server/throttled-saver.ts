/**
 * Throttled atomic JSON saver.
 *
 * A long-running job marks state dirty on every item; the saver coalesces those marks so
 * `markDirty()` writes the whole document at most once per `flushIntervalMs` window (including
 * after a failed attempt), while explicit `flush()` writes immediately and a mark arriving during a
 * succeeding write runs one follow-up. So a 10k-item run performs tens of writes instead of
 * thousands. Every write is atomic (temp + rename) and every flush reports whether it actually
 * wrote, which is what makes the throttling assertable against a fake clock.
 *
 * Clock and timers are injected because a real `setTimeout` would make the tests depend on wall
 * time.
 *
 * @module
 */

import { atomicWriteJson, type TempPathOptions } from "./atomic-json.ts"
import { DEFAULT_FLUSH_INTERVAL_MS } from "../universal/constants.ts"
import type { FileSystemPort } from "./ports.ts"
import { processId } from "./process.ts"
import {
  type Clock,
  systemTimerPort as universalSystemTimerPort,
  type TimerPort as UniversalTimerPort,
} from "../universal/time.ts"

/**
 * Scheduling primitives a {@link ThrottledJsonSaver} needs.
 *
 * @deprecated Import `TimerPort` from `@spy4x/platform/universal/time`; this alias goes in 2.0
 * (#1215). Its handle is `ReturnType<typeof setTimeout>`, which is `number` under Deno's types, so
 * the shape a Deno caller sees is unchanged.
 */
export type TimerPort = UniversalTimerPort

/**
 * Real timers.
 *
 * @deprecated Import `systemTimerPort` from `@spy4x/platform/universal/time`; this is the same
 * object and goes in 2.0 (#1215).
 */
export const systemTimerPort: TimerPort = universalSystemTimerPort

/** Options for {@link ThrottledJsonSaver}. */
export interface ThrottledJsonSaverOptions {
  /** The file system the document is written to. */
  fs: FileSystemPort
  /** Document path. */
  path: string
  /** Renders the current state. Called on rotation, never per mark. */
  serialize: () => unknown
  /** Sequence source for temp paths. Defaults to a monotonic counter. */
  nextSequence?: () => number
  /**
   * Process id for temp paths. Defaults to {@link processId}, or `0` on a runtime without one.
   */
  pid?: number
  /** Gives "now" for the write interval. Defaults to the real clock. */
  clock?: Clock
  /** Schedules the delayed write. Defaults to the host's timers. */
  timers?: UniversalTimerPort
  /**
   * Minimum milliseconds between write attempts triggered by `markDirty()` (including after a
   * failed attempt). Explicit `flush()` writes immediately, and a mark arriving during a succeeding
   * write runs one follow-up. Defaults to 2000.
   */
  flushIntervalMs?: number
  /**
   * @deprecated Kept for 1.x compatibility; `markDirty()` writes are now gated solely by
   * `flushIntervalMs` (explicit `flush()` writes immediately, and a mark arriving during a
   * succeeding write runs one follow-up). Removed in 2.0.
   */
  flushBatchSize?: number
  /** Indentation for `JSON.stringify`. */
  space?: number
  /**
   * Called when a timer-driven flush rejects, so it cannot become an unhandled rejection. An error
   * this handler throws is rethrown as an uncaught error. Defaults to `console.error`, so a save
   * that failed with nobody waiting on it still leaves a trace.
   */
  onFlushError?: (error: unknown) => void
}

/**
 * Coalescing writer for one JSON document.
 *
 * {@link markDirty} never throws and never returns a promise: when at least `flushIntervalMs` has
 * passed since the last write attempt it writes inline, otherwise it arms a timer for the end of
 * the window. {@link flush} is the deterministic exit point — a caller finishing a run must
 * `await saver.flush()` so the last marks are not lost.
 */
export class ThrottledJsonSaver {
  readonly #fs: FileSystemPort
  readonly #path: string
  readonly #serialize: () => unknown
  readonly #clock: Clock
  readonly #timers: UniversalTimerPort
  readonly #onFlushError: (error: unknown) => void
  readonly #pid: number
  readonly #nextSequence: (() => number) | null
  readonly #space: number
  readonly #flushIntervalMs: number

  /** Bumped by every mark. The state is dirty until a write of the newest mark has landed. */
  #marked = 0
  /** The mark count captured by the newest write that reached disk. */
  #saved = 0
  #lastAttemptAt = 0
  #timer: ReturnType<UniversalTimerPort["set"]> | null = null
  #writes = 0
  #sequence = 0
  /**
   * Settles when the write currently in flight has finished, whether it came from a mark, the timer
   * or `flush`. Only one write runs at a time: two concurrent writes could land in either order and
   * leave the older snapshot on disk.
   */
  #inFlight: Promise<void> | null = null
  /** A write was due while another was in flight; run one more when it finishes. */
  #followUp = false

  /** Creates a saver; nothing is written until the first {@link markDirty}. */
  constructor(options: ThrottledJsonSaverOptions) {
    this.#fs = options.fs
    this.#path = options.path
    this.#serialize = options.serialize
    this.#clock = options.clock ?? { now: () => Date.now() }
    this.#timers = options.timers ?? universalSystemTimerPort
    this.#onFlushError = options.onFlushError ??
      ((error) => console.error("ThrottledJsonSaver: a timer-driven save failed", error))
    this.#pid = options.pid ?? processId() ?? 0
    this.#nextSequence = options.nextSequence ?? null
    this.#space = options.space ?? 2
    this.#flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS
    // No write has happened yet, so the window opens at construction rather than at epoch 0 —
    // otherwise the first mark would always look overdue.
    this.#lastAttemptAt = this.#clock.now()
  }

  /** Number of completed writes. The throttling assertion hook. */
  get writes(): number {
    return this.#writes
  }

  /** Whether a change has been marked that is not yet on disk. Stays true while its write runs. */
  get dirty(): boolean {
    return this.#marked !== this.#saved
  }

  /**
   * Record a change. Writes inline once `flushIntervalMs` has passed since the last write attempt;
   * otherwise arms a timer for the remainder of the window. When a write is already in flight, one
   * follow-up write of the newest state runs once it succeeds, or waits for the next window if it
   * fails.
   */
  markDirty(): void {
    this.#marked++
    const now = this.#clock.now()
    if (now - this.#lastAttemptAt >= this.#flushIntervalMs) {
      this.#writeDetached()
      return
    }
    this.#armTimer(now)
  }

  /**
   * Write now when anything is pending, and cancel any timer.
   *
   * A detached write, and the follow-up it schedules, may already be in flight; `flush` waits for
   * them only until the marks made before the call are on disk, so its postcondition is "whatever
   * was marked before this call is on disk" rather than "a write was started". A caller finishing
   * a run can therefore `await saver.flush()` exactly once.
   *
   * A timer-driven failure is reported through `onFlushError` — there is no caller to reject. An
   * explicit `flush()` rejects, because the caller is waiting and must know the state was not
   * saved.
   *
   * @returns whether a write happened during this call.
   */
  async flush(): Promise<boolean> {
    this.#cancelTimer()
    // Only the marks made before this call count. Waiting for later ones too would never end while
    // a producer keeps marking during slow writes.
    const target = this.#marked
    // Loop: a finished write may have started a follow-up, and another `flush` may have started its
    // own write while this one waited. A failure of an earlier write has already been reported;
    // this call reports on its own work.
    while (this.#inFlight && this.#saved < target) await this.#inFlight
    if (this.#saved >= target) return false
    // A failing in-flight write may have armed a retry timer while this call waited.
    this.#cancelTimer()
    const write = this.#write()
    this.#track(write)
    return await write
  }

  /** Cancel a pending timer and any follow-up write without writing. Marks stay dirty. */
  dispose(): void {
    this.#cancelTimer()
    this.#followUp = false
  }

  #armTimer(now: number): void {
    if (this.#timer !== null) return
    const delay = Math.max(0, this.#flushIntervalMs - (now - this.#lastAttemptAt))
    this.#timer = this.#timers.set(() => {
      this.#timer = null
      if (!this.dirty) return
      this.#writeDetached()
    }, delay)
  }

  #cancelTimer(): void {
    if (this.#timer === null) return
    this.#timers.clear(this.#timer)
    this.#timer = null
  }

  #writeDetached(): void {
    this.#cancelTimer()
    if (this.#inFlight) {
      this.#followUp = true
      return
    }
    this.#track(
      this.#write().then(
        () => true,
        (error) => {
          this.#reportFlushError(error)
          return false
        },
      ),
    )
  }

  /**
   * Hand a detached write's failure to `onFlushError`. A handler that throws is rethrown outside
   * the write chain, so it surfaces as an uncaught error instead of disappearing into it.
   */
  #reportFlushError(error: unknown): void {
    try {
      this.#onFlushError(error)
    } catch (handlerError) {
      queueMicrotask(() => {
        throw handlerError
      })
    }
  }

  /**
   * Record `write` as the one in flight. If a mark asked for a follow-up while it ran, start it
   * immediately on success or wait for the next window after a failure.
   */
  #track(write: Promise<boolean>): void {
    const settled: Promise<void> = write.then(
      (ok) => ok,
      () => false,
    ).then((ok) => {
      if (this.#inFlight !== settled) return
      this.#inFlight = null
      if (!this.#followUp) return
      this.#followUp = false
      if (!this.dirty) return
      if (ok) this.#writeDetached()
      else this.#armTimer(this.#clock.now())
    })
    this.#inFlight = settled
  }

  async #write(): Promise<boolean> {
    const options: TempPathOptions = {
      pid: this.#pid,
      sequence: this.#nextSequence ? this.#nextSequence() : this.#sequence++,
    }
    // Capture the mark count with the snapshot: a mark landing while the write is in flight is
    // newer than this snapshot, so it keeps the saver dirty after the write lands.
    const covers = this.#marked
    try {
      const snapshot = this.#serialize()
      await atomicWriteJson(this.#fs, this.#path, snapshot, options, this.#space)
    } finally {
      // Record both successful and failed attempts so a failing disk or serializer is retried at
      // most once per window instead of on every subsequent mark.
      this.#lastAttemptAt = this.#clock.now()
    }
    this.#saved = covers
    this.#writes++
    return true
  }
}
