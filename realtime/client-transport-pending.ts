/**
 * Internal helpers of the client transport: deferred promises and pending-request shapes.
 *
 * @module
 */

import type { TimerHandle } from "./clock.ts"
import type { ClientMessage, ServerMessage } from "./codec.ts"

export function isRequestFrame(message: ClientMessage): boolean {
  return message.kind === "client.command" || message.kind === "client.query"
}

export interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(error: Error): void
}

export interface PendingCall {
  readonly deferred: Deferred<unknown>
  readonly timer: TimerHandle
}

export interface PendingRequest {
  readonly id: string
  readonly frame: ClientMessage & { id: string }
  readonly deferred: Deferred<ServerMessage>
  readonly timeoutMs: number
  readonly maxAttempts: number
  attempts: number
  timer: TimerHandle | null
}

/** A promise whose settlement is controlled from outside. */
export function createDeferred<T>(): Deferred<T> {
  let resolveFn: ((value: T) => void) | null = null
  let rejectFn: ((error: Error) => void) | null = null
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve
    rejectFn = reject
  })
  return {
    promise,
    resolve: (value) => resolveFn?.(value),
    reject: (error) => rejectFn?.(error),
  }
}

/** Normalize an unknown thrown value. */
export function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}
