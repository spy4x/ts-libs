/**
 * Bounded body reading — a hard byte cap, a stall budget and an optional total deadline.
 *
 * It caps both a `Response` body and a `Request` body, pre-checks a declared
 * `Content-Length`, and cancels a reader whose body stalls or runs past its deadline.
 *
 * Zero dependencies: `ReadableStream`, `TextDecoder` and `setTimeout` are all
 * platform APIs. Bodies are decoded incrementally so a huge payload never lands
 * in memory as one string, and a failed `readBounded*` call always cancels the
 * body.
 *
 * `readBoundedText`, `readBoundedJson` and `readBoundedBody` take a `Request` or a
 * `Response` and enforce up to three independent limits:
 *
 * - **a hard byte cap** (`maxBytes`, default 5 MiB), checked against both the
 *   declared `Content-Length` and the running total, so a missing or lying header
 *   cannot get past it. A `maxBytes` that is not a positive finite number (`0`,
 *   a negative value, or `NaN` and `Infinity`, the shape of a misparsed env var)
 *   is rejected with a `RangeError` before the reader is taken, instead of
 *   silently disabling the cap;
 * - **a stall budget** (`timeoutMs`, default 10s), the maximum wait for the _next_
 *   chunk — so a slow-but-live transfer is allowed to finish while a hung one
 *   fails fast with `BodyReadTimeoutError`. `timeoutMs: 0` turns it off, which is
 *   a thing to ask for deliberately rather than by saying nothing. A negative or
 *   non-finite `timeoutMs` is rejected with a `RangeError`;
 * - **a total deadline** (`deadlineMs`, off by default), the maximum time for the
 *   _whole_ read, measured from the call. The stall budget alone lets a server
 *   that drips one byte just inside it keep a read alive forever; the deadline
 *   ends it with `BodyReadTimeoutError` whose `kind` is
 *   `BodyReadTimeoutKind.Deadline`. A `deadlineMs` of `0` or less means the
 *   deadline has already passed, never "off", so a caller can pass
 *   `deadline - Date.now()` as it is. `NaN` and `±Infinity` are rejected with a
 *   `RangeError`.
 *
 * Failures are typed: `RangeError` for a bad option, `PayloadTooLargeError`,
 * `BodyReadTimeoutError`, and the platform `SyntaxError` for malformed JSON. Every
 * failure cancels the body, including a refusal on the declared `Content-Length`
 * before a byte is read, so a refused response does not keep its connection open.
 * A reader, once taken, is unlocked on every exit path.
 *
 * A server that answers `PayloadTooLargeError` with a 413 sets `connection: close`
 * on that response itself. Cancelling the request body is what makes `Deno.serve`
 * (checked on 2.9.7) leave that header out: without it, the client is not told
 * that the rest of its upload will not be read on that connection.
 *
 * `parseBoundedFormData(request, options)` reads a `multipart/form-data` or
 * url-encoded request under the same limits, then parses it, so an over-cap
 * upload is rejected at `maxBytes` rather than buffered in full the way
 * `request.formData()` would. It needs a `content-type` header (the multipart
 * boundary lives there) and, without one, cancels the body and throws a `TypeError`.
 * `@spy4x/server/http/bounded-body` re-exports this same function.
 *
 * @module
 */

/** Finite failure kinds a bounded read can raise. */
export enum BodyReadErrorCode {
  PayloadTooLarge = "payload_too_large",
  BodyReadTimeout = "body_read_timeout",
}

/**
 * Body exceeded the byte cap.
 *
 * A server that answers it with a 413 should set `connection: close` on that response itself. The
 * read cancels the request body, and once the body is cancelled `Deno.serve` (checked on 2.9.7)
 * no longer adds `connection: close` to the response, so the client is not told that the rest of
 * its upload will not be read on that connection.
 */
export class PayloadTooLargeError extends Error {
  /** Discriminant matching {@link BodyReadErrorCode.PayloadTooLarge}. */
  readonly code: BodyReadErrorCode.PayloadTooLarge = BodyReadErrorCode.PayloadTooLarge
  /**
   * Builds the error for the cap that was exceeded.
   * @param maxBytes The byte cap that was exceeded.
   */
  constructor(public readonly maxBytes: number) {
    super(`Payload exceeds ${maxBytes} bytes`)
    this.name = "PayloadTooLargeError"
  }
}

/** Which time limit ended a bounded read: see {@link BodyReadTimeoutError.kind}. */
export enum BodyReadTimeoutKind {
  /** No chunk arrived within the stall budget (`timeoutMs`). */
  Stall = "stall",
  /** The whole read ran past its total deadline (`deadlineMs`). */
  Deadline = "deadline",
}

/**
 * A body read ran out of time: no chunk arrived within the stall budget, or the
 * whole read ran past its total deadline. `kind` says which.
 *
 * A stall covers both a body that never produced a first chunk and one that went
 * quiet midway. Either way the read is abandoned — a stalled or dripping stream
 * cannot be drained, so the body is cancelled instead.
 */
export class BodyReadTimeoutError extends Error {
  /** Discriminant matching {@link BodyReadErrorCode.BodyReadTimeout}. */
  readonly code: BodyReadErrorCode.BodyReadTimeout = BodyReadErrorCode.BodyReadTimeout
  /**
   * Builds the error for the time limit that was exceeded.
   * @param timeoutMs The budget that was exceeded: the stall budget, or the
   * deadline when `kind` is {@link BodyReadTimeoutKind.Deadline}.
   * @param kind Which limit fired; defaults to {@link BodyReadTimeoutKind.Stall}.
   */
  constructor(
    public readonly timeoutMs: number,
    public readonly kind: BodyReadTimeoutKind = BodyReadTimeoutKind.Stall,
  ) {
    super(
      kind === BodyReadTimeoutKind.Deadline
        ? `Body read exceeded its ${timeoutMs}ms deadline`
        : `Body read stalled for ${timeoutMs}ms`,
    )
    this.name = "BodyReadTimeoutError"
  }
}

/** Default ceiling for a body read: 5 MiB. */
export const DEFAULT_MAX_BYTES: number = 5 * 1024 * 1024

/**
 * Default stall budget: 10s without a chunk.
 *
 * This is the value a read uses when the caller passes no `timeoutMs`. A caller
 * who wants no stall budget at all asks for it with `timeoutMs: 0`; a default of
 * "wait forever" is not something anybody would choose deliberately, and a
 * response that stops mid-body is exactly what a hostile server sends.
 */
export const DEFAULT_BODY_TIMEOUT_MS: number = 10_000

/**
 * The read surface shared by `Request` and `Response`.
 *
 * Structural on purpose: both platform types carry these two members, so one
 * reader serves an inbound request body and an outbound response body. Only the
 * members this module touches are named, which keeps `Headers` out of the
 * module's public surface.
 */
export interface BodySource {
  /** Header reader, used to pre-check a declared `Content-Length`. */
  readonly headers: { get(name: string): string | null }
  /** The body stream, or `null` when the source carries none. */
  readonly body: ReadableStream<Uint8Array> | null
}

/** Per-call overrides for a bounded body read. */
export interface BodyReadOptions {
  /**
   * Stall budget in ms: the maximum time to wait for the next chunk. Defaults
   * to `DEFAULT_BODY_TIMEOUT_MS` (10s). `0` turns the budget off and leaves the
   * byte cap alone governing, which means a body that goes quiet is waited on
   * for as long as the connection lives. A negative or non-finite value (`NaN`,
   * `Infinity`) is rejected with a `RangeError`.
   */
  timeoutMs?: number
  /**
   * Total deadline in ms for the whole read, measured from the call. Unset means
   * no total deadline. Unlike the stall budget, which restarts with every chunk
   * and so lets a body that drips one byte at a time run forever, the deadline
   * never restarts: whichever of the two runs out first ends the read with
   * `BodyReadTimeoutError`, whose `kind` says which. Set it for any body from an
   * address an untrusted party chose. `0` or less means the deadline has already
   * passed (so `deadline - Date.now()` can be passed as it is); `NaN` and
   * `±Infinity` are rejected with a `RangeError`.
   */
  deadlineMs?: number
  /**
   * Byte cap for this read. Defaults to `DEFAULT_MAX_BYTES`. Must be a
   * positive finite number: `NaN` and `Infinity` both compare false against
   * a running total, which switches the cap off instead of raising it, so
   * they, `0` and negative values are rejected with a `RangeError` before the
   * reader is taken.
   */
  maxBytes?: number
}

/**
 * Read the declared `Content-Length`, if the sender provided a usable one.
 *
 * The value must be bare decimal digits. `Number()` alone also accepts `1e3`,
 * `0x10`, `+5` and `" 5"`, none of which are legal field values (RFC 9110
 * §8.6) — and a pre-check that reads a bogus header as a number is a pre-check
 * that can be talked out of doing its job.
 *
 * @returns The declared length, or `null` when the header is absent, not a
 * non-negative integer, or malformed. A malformed length is treated as
 * "unknown" rather than as zero, so it never becomes an accidental allowance.
 */
export function readContentLength(headers: { get(name: string): string | null }): number | null {
  const raw = headers.get("content-length")
  if (!raw || !/^\d+$/.test(raw)) return null
  const n = Number(raw)
  if (!Number.isSafeInteger(n)) return null
  return n
}

/**
 * Read a body into chunks, enforcing the hard cap and the stall budget.
 *
 * The cap is checked against the declared `Content-Length` before a single byte
 * is read, and again against the running total while streaming, so a lying or
 * absent header cannot get past it. The stall budget covers waiting for the
 * *next* chunk, so a slow-but-live transfer may take as long as it needs while
 * a hung one fails fast. Both limits apply whether or not the caller asked for
 * them: the defaults are 5 MiB and 10s. The optional total deadline is one timer
 * armed once for the whole read; whichever of it and the stall timer fires first
 * ends the read.
 *
 * The body is cancelled on every failure, and the reader, once taken, is
 * unlocked on every exit path — a failed bounded read must not leave the socket
 * open. A refusal that comes before the first read (a bad option, an oversized
 * declared length or an already expired deadline) cancels the body without
 * taking a reader.
 *
 * @throws `RangeError` when `maxBytes` is not a positive finite number,
 * `timeoutMs` is negative or not finite, or `deadlineMs` is not finite, before
 * the reader is taken.
 * @throws `PayloadTooLargeError` when the body exceeds `maxBytes`.
 * @throws `BodyReadTimeoutError` when no chunk arrives within `timeoutMs`, or the
 * read is not done within `deadlineMs`.
 */
async function* readBoundedChunks(
  source: BodySource,
  options: BodyReadOptions,
): AsyncGenerator<Uint8Array> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  const timeoutMs = options.timeoutMs ?? DEFAULT_BODY_TIMEOUT_MS
  const deadlineMs = options.deadlineMs

  let refusal: Error | undefined
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    refusal = new RangeError(`maxBytes must be a positive finite number, got ${maxBytes}`)
  } else if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    refusal = new RangeError(`timeoutMs must be 0 or a positive finite number, got ${timeoutMs}`)
  } else if (deadlineMs !== undefined && !Number.isFinite(deadlineMs)) {
    refusal = new RangeError(`deadlineMs must be a finite number, got ${deadlineMs}`)
  } else {
    const declaredLength = readContentLength(source.headers)
    if (declaredLength !== null && declaredLength > maxBytes) {
      refusal = new PayloadTooLargeError(maxBytes)
    } else if (deadlineMs !== undefined && deadlineMs <= 0) {
      // A remaining time computed by the caller can reach zero: that is an
      // expired deadline, never a switched-off one.
      refusal = new BodyReadTimeoutError(deadlineMs, BodyReadTimeoutKind.Deadline)
    }
  }
  if (refusal) {
    // Refused before the reader is taken: cancel the stream itself so the
    // connection is released now, not whenever the response is collected. A
    // body that is already locked or errored rejects the cancel; that is fine.
    await source.body?.cancel().catch(() => {})
    throw refusal
  }

  if (!source.body) return

  const reader = source.body.getReader()
  let total = 0
  // `ReturnType<typeof setTimeout>`, not `number`: the id is a `number` under
  // Deno's typings and a `Timeout` object under Node's, and one import of a
  // `node:` builtin is enough to pull the latter into the same compilation.
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined
  let deadline: Promise<never> | undefined

  /**
   * `Promise.race` against a per-chunk stall timer, which covers one read only,
   * and the deadline, which covers the whole read.
   */
  const readNext = (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    const read = deadline ? Promise.race([reader.read(), deadline]) : reader.read()
    if (timeoutMs <= 0) return read
    let timer: ReturnType<typeof setTimeout> | undefined
    return Promise.race([
      read,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new BodyReadTimeoutError(timeoutMs)), timeoutMs)
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer)
    })
  }

  try {
    if (deadlineMs !== undefined) {
      deadline = new Promise<never>((_resolve, reject) => {
        deadlineTimer = setTimeout(
          () => reject(new BodyReadTimeoutError(deadlineMs, BodyReadTimeoutKind.Deadline)),
          deadlineMs,
        )
      })
      // Expiry while the consumer holds a chunk is seen by the next read; until
      // then the rejection is handled here, not reported as unhandled.
      deadline.catch(() => {})
    }

    while (true) {
      const { done, value } = await readNext()
      if (done) return
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) throw new PayloadTooLargeError(maxBytes)
      yield value
    }
  } catch (error) {
    // An abandoned read must not keep the socket alive: start the cancel, then
    // rethrow without waiting, so a source whose cancel hangs cannot stretch the
    // deadline. `cancelQuietly` swallows its own failure.
    void cancelQuietly(reader)
    throw error
  } finally {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer)
    // `releaseLock` throws while a read is still pending, which is exactly the
    // stalled case, so it stays best-effort.
    try {
      reader.releaseLock()
    } catch {
      // Pending read on an abandoned stream.
    }
  }
}

/**
 * Read a body into bytes under the hard cap and stall budget.
 *
 * @throws `RangeError` when `maxBytes`, `timeoutMs` or `deadlineMs` is out of range.
 * @throws `PayloadTooLargeError` when the body exceeds `maxBytes`.
 * @throws `BodyReadTimeoutError` when no chunk arrives within `timeoutMs`
 * (`kind` stall), or the read is not done within `deadlineMs` (`kind` deadline).
 */
export async function readBoundedBody(
  source: BodySource,
  options: BodyReadOptions = {},
): Promise<Uint8Array> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  let body = new Uint8Array()
  let total = 0
  for await (const chunk of readBoundedChunks(source, options)) {
    // Copy before the next read so small views cannot retain large backing stores.
    const needed = total + chunk.byteLength
    if (needed > body.length) {
      const capacity = Math.min(maxBytes, Math.max(needed, body.length * 2))
      const grown = new Uint8Array(capacity)
      grown.set(body)
      body = grown
    }
    body.set(chunk, total)
    total = needed
  }
  return total === body.length ? body : body.slice(0, total)
}

/**
 * Read a body as text, decoding incrementally so the cap is enforced before the
 * whole payload is materialised as one string.
 *
 * @throws `RangeError` when `maxBytes`, `timeoutMs` or `deadlineMs` is out of range.
 * @throws `PayloadTooLargeError` when the body exceeds `maxBytes`.
 * @throws `BodyReadTimeoutError` when no chunk arrives within `timeoutMs`
 * (`kind` stall), or the read is not done within `deadlineMs` (`kind` deadline).
 */
export async function readBoundedText(
  source: BodySource,
  options: BodyReadOptions = {},
): Promise<string> {
  const decoder = new TextDecoder("utf-8", { fatal: false })
  let text = ""
  for await (const chunk of readBoundedChunks(source, options)) {
    text += decoder.decode(chunk, { stream: true })
  }
  return text + decoder.decode()
}

/**
 * Read a body as JSON under the same cap and stall budget as
 * `readBoundedText`.
 *
 * Lets the platform `SyntaxError` from `JSON.parse` escape on malformed JSON,
 * so callers do not need a third error type to branch on.
 *
 * @throws `RangeError`, `PayloadTooLargeError` and `BodyReadTimeoutError` (stall
 * or deadline) as `readBoundedText` does.
 * @throws `SyntaxError` when the body is not valid JSON.
 */
export async function readBoundedJson<T = unknown>(
  source: BodySource,
  options: BodyReadOptions = {},
): Promise<T> {
  return JSON.parse(await readBoundedText(source, options)) as T
}

/**
 * Parse a `multipart/form-data` (or url-encoded) request body under the same cap
 * and stall budget as `readBoundedBody`.
 *
 * Unlike `request.formData()`, the bounded read happens first, so a large upload
 * is rejected at `maxBytes` instead of being buffered in full.
 *
 * The bytes go to `Response` as a view, never as `body.buffer`: `Response` reads
 * `byteOffset..byteLength` of what it is handed, so the whole backing buffer
 * would append unrelated bytes if the reader ever returned a window onto a larger
 * allocation. The one cast is on the view only: `readBoundedBody` declares
 * `Uint8Array<ArrayBufferLike>` while `BodyInit` demands `Uint8Array<ArrayBuffer>`.
 *
 * Moved here from `@spy4x/server/http/bounded-body`, which still
 * re-exports this same function, so a caller that only needs a form cap does not
 * depend on the whole server package.
 *
 * @throws `RangeError` when `maxBytes`, `timeoutMs` or `deadlineMs` is out of range.
 * @throws `PayloadTooLargeError` under the same conditions as `readBoundedBody`.
 * @throws `BodyReadTimeoutError` when no chunk arrives within `timeoutMs`
 * (`kind` stall), or the read is not done within `deadlineMs` (`kind` deadline).
 * @throws `TypeError` when the request carries no `content-type`; without it the
 * multipart boundary is unknown and the parse could only return an empty body.
 * The body is cancelled first, as on every other refusal.
 */
export async function parseBoundedFormData(
  request: Request,
  options: BodyReadOptions = {},
): Promise<FormData> {
  const contentType = request.headers.get("content-type")
  if (!contentType) {
    // Refused before a read, like every other refusal here: release the body first.
    await request.body?.cancel().catch(() => {})
    throw new TypeError("parseBoundedFormData requires a content-type header")
  }
  const body = await readBoundedBody(request, options)

  return await new Response(body as Uint8Array<ArrayBuffer>, {
    headers: { "content-type": contentType },
  }).formData()
}

async function cancelQuietly(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<void> {
  try {
    await reader.cancel()
  } catch {
    // Already errored or cancelled; nothing to clean up.
  }
}
