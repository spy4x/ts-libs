/**
 * Whether a file's first bytes match the type it claims. A browser upload names its own
 * `Content-Type`, and a signed URL only holds it to that name; the bytes are what the file is.
 * Read the first {@link SNIFF_BYTES} bytes of an upload (`S3Storage.getRange`) and check them
 * here before trusting it. It knows images, PDF, ZIP, MP4 and WebM video, WebVTT captions and
 * plain text formats ({@link SNIFFABLE_CONTENT_TYPES}).
 *
 * @module
 */

/** How many leading bytes {@link matchesContentType} looks at; more are ignored. */
export const SNIFF_BYTES = 512

const ascii = (text: string) => Array.from(text, (char) => char.charCodeAt(0))

/** Byte prefixes, each a list of `[offset, bytes]` that must all match. */
const SIGNATURES: Record<string, readonly (readonly [number, readonly number[]])[][]> = {
  "image/png": [[[0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]]]],
  "image/jpeg": [[[0, [0xff, 0xd8, 0xff]]]],
  "image/gif": [[[0, ascii(`GIF87a`)]], [[0, ascii(`GIF89a`)]]],
  "image/webp": [[[0, ascii(`RIFF`)], [8, ascii(`WEBP`)]]],
  // An ISO media file whose major brand is a HEIC one; an AVIF's major brand is `avif`.
  "image/heic": ["heic", "heix", "mif1"].map((brand): [number, number[]][] => [
    [4, ascii(`ftyp`)],
    [8, ascii(brand)],
  ]),
  // An ISO media file whose major brand is an MP4 one, so a HEIC or an AVIF never passes.
  "video/mp4": [
    "isom",
    "iso2",
    "iso3",
    "iso4",
    "iso5",
    "iso6",
    "mp41",
    "mp42",
    "avc1",
    "dash",
    "M4V ",
  ]
    .map((brand): [number, number[]][] => [[4, ascii(`ftyp`)], [8, ascii(brand)]]),
  "application/pdf": [[[0, ascii(`%PDF-`)]]],
  // A local file header, or the end record alone: an archive with no entries.
  "application/zip": [[[0, [0x50, 0x4b, 0x03, 0x04]]], [[0, [0x50, 0x4b, 0x05, 0x06]]]],
}

/** Whether `needle` starts in `head` at an offset from `from` to `to`, both inclusive. */
function includesAt(
  head: Uint8Array,
  needle: readonly number[],
  from: number,
  to = head.length - needle.length,
): boolean {
  for (let start = from; start <= to && start + needle.length <= head.length; start++) {
    if (needle.every((byte, index) => head[start + index] === byte)) return true
  }
  return false
}

const EBML_MAGIC = [0x1a, 0x45, 0xdf, 0xa3]
/** The EBML DocType element holding `webm`: ID `42 82`, size `84` (four bytes), the value. */
const WEBM_DOC_TYPE = [0x42, 0x82, 0x84, ...ascii(`webm`)]
const UTF8_BOM = [0xef, 0xbb, 0xbf]
const WEBVTT = ascii(`WEBVTT`)
/** What may follow `WEBVTT` on a WebVTT file's first line: a space, a tab or a line break. */
const WEBVTT_ENDS = new Set([0x20, 0x09, 0x0a, 0x0d])

/** Types whose signature is not a set of fixed-offset prefixes. */
const CHECKS: Record<string, (head: Uint8Array) => boolean> = {
  // EBML magic, then the `webm` doc type, so a Matroska file (doc type `matroska`) never passes.
  "video/webm": (head) => includesAt(head, EBML_MAGIC, 0, 0) && includesAt(head, WEBM_DOC_TYPE, 4),
  "text/vtt": (head) => {
    const start = includesAt(head, UTF8_BOM, 0, 0) ? UTF8_BOM.length : 0
    if (!includesAt(head, WEBVTT, start, start)) return false
    const next = start + WEBVTT.length
    return (next === head.length || WEBVTT_ENDS.has(head[next])) && isText(head)
  },
}

/** Types with no signature: their bytes must be UTF-8 text with no NUL byte. */
const TEXT_TYPES = new Set([`text/plain`, `text/csv`, `application/json`])

/** Every type {@link matchesContentType} can confirm. Any other type never matches. */
export const SNIFFABLE_CONTENT_TYPES: readonly string[] = [
  ...Object.keys(SIGNATURES),
  ...Object.keys(CHECKS),
  ...TEXT_TYPES,
]

/** The bare type of a `Content-Type` value, lower case, without parameters such as `charset`. */
function bareType(contentType: string): string {
  return contentType.split(`;`)[0].trim().toLowerCase()
}

/** UTF-8 that may stop in the middle of a character, since `bytes` is often a file's head. */
function isText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false
  try {
    new TextDecoder(`utf-8`, { fatal: true }).decode(bytes, { stream: true })
    return true
  } catch {
    return false
  }
}

/**
 * Whether `bytes`, the start of a file, are what `contentType` says. Images (PNG, JPEG, GIF,
 * WebP, HEIC by its major brand), MP4 video (by its major brand, never a HEIC or AVIF), WebM
 * video (by its `webm` doc type, never another Matroska file), PDF and ZIP are checked by their
 * signature; WebVTT captions by the `WEBVTT` line that opens them and by being UTF-8 without a
 * NUL byte; plain text, CSV and JSON by being UTF-8 without a NUL byte. Parameters
 * (`; charset=utf-8`) and case are ignored. An empty file, and a type not in
 * {@link SNIFFABLE_CONTENT_TYPES}, never match: a check that cannot tell must refuse.
 */
export function matchesContentType(bytes: Uint8Array, contentType: string): boolean {
  const head = bytes.subarray(0, SNIFF_BYTES)
  if (head.length === 0) return false
  const type = bareType(contentType)
  if (TEXT_TYPES.has(type)) return isText(head)
  if (Object.hasOwn(CHECKS, type)) return CHECKS[type](head)
  // Own keys only: `constructor` and `__proto__` are inherited, not signatures.
  if (!Object.hasOwn(SIGNATURES, type)) return false
  const signatures = SIGNATURES[type]
  return signatures.some((parts) =>
    parts.every(([offset, expected]) =>
      expected.every((byte, index) => head[offset + index] === byte)
    )
  )
}
