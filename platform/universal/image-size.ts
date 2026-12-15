/**
 * Read a picture's width and height (image dimensions) in pixels from its WebP or PNG header bytes.
 *
 * No file I/O: the caller reads the file (or just its first 30 bytes) through its own adapter and
 * passes the `Uint8Array` here. Supports lossy (`VP8 `), lossless (`VP8L`) and extended (`VP8X`)
 * WebP containers and PNG (`IHDR`), returning `undefined` for any other format or a truncated or
 * malformed header.
 *
 * ```ts
 * import { imageSize } from "@spy4x/platform/universal/image-size"
 *
 * declare const bytes: Uint8Array
 * const size = imageSize(bytes)
 * if (size) console.log(`${size.width}x${size.height}`)
 * ```
 *
 * @module
 */

/** The width and height of an image in pixels. */
export interface ImageSize {
  /** Width in pixels. */
  width: number
  /** Height in pixels. */
  height: number
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const IHDR = [0x49, 0x48, 0x44, 0x52]
const RIFF = [0x52, 0x49, 0x46, 0x46]
const WEBP = [0x57, 0x45, 0x42, 0x50]
const VP8 = [0x56, 0x50, 0x38, 0x20]
const VP8L = [0x56, 0x50, 0x38, 0x4c]
const VP8X = [0x56, 0x50, 0x38, 0x58]
const VP8_START_CODE = [0x9d, 0x01, 0x2a]

const MAX_PNG_DIMENSION = 0x7fff_ffff
const MAX_VP8X_PIXELS = 0xffff_ffff

/** Whether `bytes` starting at `offset` equals every byte in `expected`. */
function matches(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  for (let i = 0; i < expected.length; i++) {
    if (bytes[offset + i] !== expected[i]) return false
  }
  return true
}

/** Reads width and height from a PNG header (signature + IHDR chunk). */
function readPng(bytes: Uint8Array, view: DataView): ImageSize | undefined {
  if (bytes.byteLength < 24) return undefined
  if (view.getUint32(8, false) !== 13 || !matches(bytes, 12, IHDR)) return undefined
  const width = view.getUint32(16, false)
  const height = view.getUint32(20, false)
  if (width === 0 || height === 0 || width > MAX_PNG_DIMENSION || height > MAX_PNG_DIMENSION) {
    return undefined
  }
  return { width, height }
}

/** Reads width and height from a WebP (`VP8 `, `VP8L` or `VP8X`) container header. */
function readWebp(bytes: Uint8Array, view: DataView): ImageSize | undefined {
  if (!matches(bytes, 8, WEBP)) return undefined
  const chunkSize = view.getUint32(16, true)

  if (matches(bytes, 12, VP8)) {
    if (bytes.byteLength < 30 || chunkSize < 10) return undefined
    if ((bytes[20] & 1) !== 0 || !matches(bytes, 23, VP8_START_CODE)) return undefined
    const width = view.getUint16(26, true) & 0x3fff
    const height = view.getUint16(28, true) & 0x3fff
    return width > 0 && height > 0 ? { width, height } : undefined
  }

  if (matches(bytes, 12, VP8L)) {
    if (bytes.byteLength < 25 || chunkSize < 5 || bytes[20] !== 0x2f) return undefined
    const bits = view.getUint32(21, true)
    if ((bits >>> 29) !== 0) return undefined
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }

  if (matches(bytes, 12, VP8X)) {
    if (bytes.byteLength < 30 || chunkSize !== 10) return undefined
    const width = (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)) + 1
    const height = (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) + 1
    return width * height <= MAX_VP8X_PIXELS ? { width, height } : undefined
  }

  return undefined
}

/**
 * Read a picture's width and height in pixels from its header bytes, or `undefined` when the
 * format is not recognised (WebP `VP8 `/`VP8L`/`VP8X` or PNG) or the header is truncated or
 * malformed.
 *
 * Only the first 30 bytes are inspected (24 for PNG, 25 for `VP8L`, 30 for `VP8 ` and `VP8X`), so
 * a caller may pass either the whole file or just a header prefix.
 */
export function imageSize(bytes: Uint8Array): ImageSize | undefined {
  if (bytes.byteLength < 20) return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (matches(bytes, 0, PNG_SIGNATURE)) return readPng(bytes, view)
  if (matches(bytes, 0, RIFF)) return readWebp(bytes, view)
  return undefined
}
