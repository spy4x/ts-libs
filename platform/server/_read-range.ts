// Shared option validation and byte-range reading for every `FileSystemPort` implementation.
// Not exported from the package.

import type { MakeTempFileOptions, OpenReadOptions, ReadBytesOptions } from "./ports.ts"

/** `options` with defaults filled in, or a `RangeError` for separators or null bytes. */
export function checkTempFileOptions(
  options: MakeTempFileOptions = {},
): { prefix: string; suffix: string } {
  const { prefix = "", suffix = "" } = options
  for (const [name, value] of [["prefix", prefix], ["suffix", suffix]] as const) {
    if (value.includes("/") || value.includes("\\") || value.includes("\0")) {
      throw new RangeError(`makeTempFile: ${name} must not contain path separators or null bytes`)
    }
  }
  return { prefix, suffix }
}

/** `options.offset` (default `0`), or a `RangeError` when not a non-negative safe integer. */
export function checkOffset(options: OpenReadOptions = {}): number {
  const { offset = 0 } = options
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new RangeError(`openRead: offset must be a non-negative integer, got ${offset}`)
  }
  return offset
}

/** `options` with defaults filled in, or a throw on a negative or fractional value. */
export function checkRange(
  options: ReadBytesOptions = {},
): { offset: number; length: number } {
  const { offset = 0, length = Infinity } = options
  for (const [name, value] of [["offset", offset], ["length", length]] as const) {
    if (!(value >= 0) || (value !== Infinity && !Number.isInteger(value))) {
      throw new RangeError(`readBytes: ${name} must be a non-negative integer, got ${value}`)
    }
  }
  return { offset, length }
}

/**
 * Up to `length` bytes from `read`, which fills the start of the buffer it is given and resolves
 * to how many bytes it wrote, `0` at the end of the file.
 */
export async function readUpTo(
  read: (buffer: Uint8Array) => Promise<number>,
  length: number,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let total = 0
  while (total < length) {
    const buffer = new Uint8Array(Math.min(64 * 1024, length - total))
    const count = await read(buffer)
    if (count === 0) break
    chunks.push(buffer.subarray(0, count))
    total += count
  }
  const joined = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    joined.set(chunk, at)
    at += chunk.byteLength
  }
  return joined
}
