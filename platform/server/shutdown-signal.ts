/**
 * Turn operating-system signals (`SIGINT`, `SIGTERM`) into one `AbortSignal`, so a worker loop
 * that already takes a signal stops cleanly on Ctrl+C or a container stop.
 *
 * Windows: the default list works with Deno 2.7.6 or later, where `SIGTERM` fires on logoff and
 * system shutdown.
 *
 * `server/shutdown-signal` turns `SIGINT` and `SIGTERM` into one `AbortSignal` for a worker loop.
 * It aborts once, on the first signal, with a `ShutdownSignalError` whose `signal` names it,
 * and removes every listener it added, so a second Ctrl+C ends the process the default way. A parent
 * `signal` option lets a caller that stops for another reason remove the listeners too. The listener
 * pair is injectable, so the tests fire fake signals. A listener whose removal throws does not stop
 * the others from being removed or the signal from aborting; the error goes to an `onError` option
 * (default `console.error`), because a throw from inside a signal callback would end the process
 * before the worker's cleanup finishes. The default list works on Windows with Deno 2.7.6 or later,
 * where `SIGTERM` fires on logoff and system shutdown.
 *
 * @module
 */

import { currentHost, signalListenersOver } from "./_runtime-host.ts"
import type { OsSignal } from "./process.ts"

/** The reason a {@link shutdownSignal} carries when an operating-system signal aborted it. */
export class ShutdownSignalError extends Error {
  /** The signal that fired first. */
  readonly signal: OsSignal

  /**
   * Builds the error for the signal that stopped the process.
   *
   * @param signal The signal that fired first.
   */
  constructor(signal: OsSignal) {
    super(`Received ${signal}`)
    this.name = "ShutdownSignalError"
    this.signal = signal
  }
}

/** Options for {@link shutdownSignal}. */
export interface ShutdownSignalOptions {
  /** The signals to listen for. Defaults to `["SIGINT", "SIGTERM"]`. */
  signals?: readonly OsSignal[]
  /**
   * A parent signal. When it aborts first, every listener is removed and the returned signal
   * aborts with the parent's reason, so a caller that stops for another reason leaks nothing.
   */
  signal?: AbortSignal
  /**
   * Registers a listener. Defaults to `Deno.addSignalListener` on Deno and `process.on` on Node and
   * Bun; injected by tests.
   */
  addSignalListener?: (signal: OsSignal, handler: () => void) => void
  /**
   * Removes a listener. Defaults to `Deno.removeSignalListener` on Deno and `process.off` on Node
   * and Bun; injected by tests.
   */
  removeSignalListener?: (signal: OsSignal, handler: () => void) => void
  /**
   * Receives an error thrown while removing a listener. Removal runs inside a signal or abort
   * callback, where a thrown error would end the process before the caller's cleanup finishes,
   * so it is reported here instead. Defaults to `console.error`.
   */
  onError?: (error: unknown) => void
}

/**
 * Return an `AbortSignal` that aborts on the first of `options.signals` (default `SIGINT` and
 * `SIGTERM`). It aborts exactly once, with a {@link ShutdownSignalError} naming the signal, and
 * on that first signal removes every listener it added, so a second Ctrl+C falls back to the runtime's
 * default behaviour and ends the process.
 *
 * If registering one of the signals throws, the listeners already added are removed before that
 * error is rethrown. If removing a listener throws, every other listener is still removed, the
 * signal still aborts, and the error goes to `options.onError` (default `console.error`) instead of
 * being thrown out of a callback nobody can catch.
 *
 * @example
 * ```ts
 * declare const processor: { run(signal: AbortSignal): Promise<void> } // a queue worker
 * const signal = shutdownSignal()
 * await processor.run(signal)
 * ```
 */
export function shutdownSignal(options: ShutdownSignalOptions = {}): AbortSignal {
  const signals = options.signals ?? ["SIGINT", "SIGTERM"]
  // The runtime is looked up only when a listener is not injected, so a test needs no runtime.
  const runtime = options.addSignalListener && options.removeSignalListener
    ? undefined
    : signalListenersOver(currentHost())
  const add = options.addSignalListener ?? runtime!.add
  const remove = options.removeSignalListener ?? runtime!.remove
  const parent = options.signal
  const onError = options.onError ?? console.error
  const controller = new AbortController()

  if (parent?.aborted) {
    controller.abort(parent.reason)
    return controller.signal
  }

  const handlers = new Map<OsSignal, () => void>()

  /** Remove every listener, trying each one and reporting every removal error to `onError`. */
  const detach = () => {
    for (const [signal, handler] of handlers) {
      try {
        remove(signal, handler)
      } catch (error) {
        onError(error)
      }
    }
    handlers.clear()
    parent?.removeEventListener("abort", onParentAbort)
  }

  // Removing every listener before aborting is what makes a later signal a no-op; `abort` itself
  // ignores a second call, so no separate guard is needed.
  const stop = (reason: unknown) => {
    detach()
    controller.abort(reason)
  }
  const onParentAbort = () => stop(parent?.reason)

  try {
    for (const signal of new Set(signals)) {
      const handler = () => stop(new ShutdownSignalError(signal))
      add(signal, handler)
      handlers.set(signal, handler)
    }
  } catch (error) {
    // Removal errors go to `onError`; the registration error is the one thrown.
    detach()
    throw error
  }

  parent?.addEventListener("abort", onParentAbort, { once: true })
  return controller.signal
}
