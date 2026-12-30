/**
 * The `Range` request header (RFC 9110, section 14) and the stream that sends the requested bytes,
 * for a handler that answers part of a file with `206 Partial Content`, such as a video a browser
 * seeks in.
 *
 * @module
 */

/** A byte range of a file, both ends included. */
export interface ByteRange {
  /** The first byte, counted from 0. */
  start: number
  /** The last byte, included in the range. */
  end: number
}

/**
 * The one range a `Range` header asks of a file of `size` bytes:
 *
 * - a {@link ByteRange}, its end clamped to the last byte: `bytes=4-7`, `bytes=3-` (to the end),
 *   `bytes=-4` (the last four bytes);
 * - `"unsatisfiable"` for a range that starts past the end, a zero-length suffix, or any range of
 *   an empty file, answered `416` with `Content-Range: bytes *\/<size>`;
 * - `undefined` for a header to ignore, answered with the whole file: absent, malformed, not in
 *   bytes, reversed, or asking for several ranges.
 *
 * @example
 * ```ts
 * import { parseRange } from "@spy4x/server/http/range"
 *
 * parseRange("bytes=0-99", 1000) // { start: 0, end: 99 }
 * parseRange("bytes=2000-", 1000) // "unsatisfiable"
 * ```
 */
export function parseRange(
  header: string | null,
  size: number,
): ByteRange | "unsatisfiable" | undefined {
  const match = header?.trim().match(/^bytes=(\d*)-(\d*)$/)
  if (!match) return undefined
  const [, first, last] = match
  if (first === "" && last === "") return undefined
  if (first === "") {
    const suffix = Number(last)
    if (suffix === 0 || size === 0) return "unsatisfiable"
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(first)
  const end = last === "" ? Infinity : Number(last)
  if (end < start) return undefined
  if (start >= size) return "unsatisfiable"
  return { start, end: Math.min(end, size - 1) }
}

/**
 * Skip `skip` bytes of an unlocked body and stream up to `length` more. Both counts are
 * nonnegative integers. Skipping reads and discards bytes, so pass zero after seeking.
 * Read or cancel the returned stream to release the handle. It calls `close` once when
 * the window ends, the source ends, the client cancels or a read fails.
 */
export function windowStream(
  handle: { body: ReadableStream<Uint8Array>; close: () => void },
  skip: number,
  length: number,
): ReadableStream<Uint8Array> {
  const reader = handle.body.getReader()
  let toSkip = skip
  let left = length
  let closed = false
  const closeOnce = () => {
    if (closed) return
    closed = true
    handle.close()
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (left > 0) {
          const { done, value } = await reader.read()
          if (done) break
          let chunk = value
          if (toSkip > 0) {
            const dropped = Math.min(toSkip, chunk.byteLength)
            toSkip -= dropped
            chunk = chunk.subarray(dropped)
          }
          if (chunk.byteLength === 0) continue
          if (chunk.byteLength > left) chunk = chunk.subarray(0, left)
          left -= chunk.byteLength
          controller.enqueue(chunk)
          if (left > 0) return
        }
        closeOnce()
        controller.close()
        await reader.cancel().catch(() => {})
      } catch (error) {
        closeOnce()
        controller.error(error)
      }
    },
    cancel(reason) {
      closeOnce()
      return reader.cancel(reason)
    },
  })
}
