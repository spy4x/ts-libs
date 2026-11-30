/** Errors the client transport rejects with or reports. @module */

/**
 * No answer to a command or query arrived in time.
 *
 * Distinct from a server answer with code `timeout` ({@link RealtimeRequestError}), which says the
 * server gave up. Either way the outcome is unknown: a command may have run. Retry with the same
 * idempotency key.
 */
export class RequestTimeoutError extends Error {
  readonly requestId: string
  readonly timeoutMs: number

  constructor(requestId: string, timeoutMs: number) {
    super(`no answer to request ${requestId} within ${timeoutMs} ms`)
    this.name = "RequestTimeoutError"
    this.requestId = requestId
    this.timeoutMs = timeoutMs
  }
}

/** Timed out waiting for an acknowledgement. */
export class AckTimeoutError extends Error {
  readonly frameId: string
  readonly attempts: number
  readonly timeoutMs: number

  constructor(frameId: string, attempts: number, timeoutMs: number) {
    super(
      `no acknowledgement for frame "${frameId}" after ${attempts} attempt(s)`,
    )
    this.name = "AckTimeoutError"
    this.frameId = frameId
    this.attempts = attempts
    this.timeoutMs = timeoutMs
  }
}

/** The socket closed while a request was outstanding, or a send was attempted while closed. */
export class ConnectionLostError extends Error {
  constructor(detail: string) {
    super(`connection is not usable: ${detail}`)
    this.name = "ConnectionLostError"
  }
}

/** The peer stopped answering pings. */
export class PongTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`no pong within ${timeoutMs}ms; closing the socket`)
    this.name = "PongTimeoutError"
  }
}

/** A socket did not open inside the connect-attempt timeout. */
export class ConnectTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`socket did not open within ${timeoutMs}ms`)
    this.name = "ConnectTimeoutError"
  }
}

/** A `pull` did not settle inside `pullTimeoutMs`. Its signal was aborted and its cursor kept. */
export class PullTimeoutError extends Error {
  readonly groupId: string
  readonly timeoutMs: number

  constructor(groupId: string, timeoutMs: number) {
    super(`pull for group "${groupId}" did not settle within ${timeoutMs}ms`)
    this.name = "PullTimeoutError"
    this.groupId = groupId
    this.timeoutMs = timeoutMs
  }
}

/** The reconnect gate refused. Reconnecting stops until `connect()` is called again. */
export class AuthGateError extends Error {
  constructor(reason: string) {
    super(`reconnect refused by the auth gate: ${reason}`)
    this.name = "AuthGateError"
  }
}
