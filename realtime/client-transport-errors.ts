/** Errors the client transport rejects with or reports. @module */

/**
 * No answer to a command or query arrived in time.
 *
 * Distinct from a server answer with code `timeout` ({@link RealtimeRequestError}), which says the
 * server gave up. Either way the outcome is unknown: a command may have run. Retry with the same
 * idempotency key.
 */
export class RequestTimeoutError extends Error {
  /** The id of the request that got no answer. */
  readonly requestId: string
  /** How long the transport waited, in milliseconds. */
  readonly timeoutMs: number

  /** Names the request and how long the transport waited for it. */
  constructor(requestId: string, timeoutMs: number) {
    super(`no answer to request ${requestId} within ${timeoutMs} ms`)
    this.name = "RequestTimeoutError"
    this.requestId = requestId
    this.timeoutMs = timeoutMs
  }
}

/** Timed out waiting for an acknowledgement. */
export class AckTimeoutError extends Error {
  /** The id of the frame that was never acknowledged. */
  readonly frameId: string
  /** How many times the frame was sent. */
  readonly attempts: number
  /** How long the transport waited for each acknowledgement, in milliseconds. */
  readonly timeoutMs: number

  /** Names the frame, how often it was sent and how long each wait lasted. */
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
  /** `detail` says why the connection is not usable; it ends the message. */
  constructor(detail: string) {
    super(`connection is not usable: ${detail}`)
    this.name = "ConnectionLostError"
  }
}

/** The peer stopped answering pings. */
export class PongTimeoutError extends Error {
  /** `timeoutMs` is how long the transport waited for a pong. */
  constructor(timeoutMs: number) {
    super(`no pong within ${timeoutMs}ms; closing the socket`)
    this.name = "PongTimeoutError"
  }
}

/** A socket did not open inside the connect-attempt timeout. */
export class ConnectTimeoutError extends Error {
  /** `timeoutMs` is how long the transport waited for the socket to open. */
  constructor(timeoutMs: number) {
    super(`socket did not open within ${timeoutMs}ms`)
    this.name = "ConnectTimeoutError"
  }
}

/** A `pull` did not settle inside `pullTimeoutMs`. Its signal was aborted and its cursor kept. */
export class PullTimeoutError extends Error {
  /** The group whose pull timed out. */
  readonly groupId: string
  /** How long the transport waited for the pull, in milliseconds. */
  readonly timeoutMs: number

  /** Names the group and how long the transport waited for its pull. */
  constructor(groupId: string, timeoutMs: number) {
    super(`pull for group "${groupId}" did not settle within ${timeoutMs}ms`)
    this.name = "PullTimeoutError"
    this.groupId = groupId
    this.timeoutMs = timeoutMs
  }
}

/** The reconnect gate did not settle inside `gateTimeoutMs`. */
export class GateTimeoutError extends Error {
  /** How long the transport waited for the gate, in milliseconds. */
  readonly timeoutMs: number

  /** Names how long the transport waited for the reconnect gate. */
  constructor(timeoutMs: number) {
    super(`reconnect gate did not settle within ${timeoutMs}ms`)
    this.name = "GateTimeoutError"
    this.timeoutMs = timeoutMs
  }
}

/** The reconnect gate refused. Reconnecting stops until `connect()` is called again. */
export class AuthGateError extends Error {
  /** `reason` is the gate's own reason for refusing; it ends the message. */
  constructor(reason: string) {
    super(`reconnect refused by the auth gate: ${reason}`)
    this.name = "AuthGateError"
  }
}
