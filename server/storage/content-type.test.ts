import { assertEquals } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import { matchesContentType, SNIFF_BYTES, SNIFFABLE_CONTENT_TYPES } from "./content-type.ts"

const bytes = (...parts: (string | number[])[]) =>
  new Uint8Array(
    parts.flatMap((part) =>
      typeof part === "string" ? Array.from(part, (char) => char.charCodeAt(0)) : part
    ),
  )

/** The first bytes of one real file of each type. */
const SAMPLES: Record<string, Uint8Array> = {
  "image/png": bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d], "IHDR"),
  "image/jpeg": bytes([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10], "JFIF"),
  "image/gif": bytes("GIF89a", [1, 0, 1, 0]),
  "image/webp": bytes("RIFF", [0x24, 0, 0, 0], "WEBPVP8 "),
  // An iPhone photo's first box: size, `ftyp`, major brand, minor version, compatible brands.
  "image/heic": bytes([0, 0, 0, 0x18], "ftypheic", [0, 0, 0, 0], "mif1heic"),
  // A camera or ffmpeg MP4's first box: size, `ftyp`, major brand `isom`, compatible brands.
  "video/mp4": bytes([0, 0, 0, 0x20], "ftypisom", [0, 0, 2, 0], "isomiso2avc1mp41"),
  // An EBML header: magic, size, then version fields and the DocType element `42 82 84 webm`.
  "video/webm": bytes(
    [0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01],
    [0x42, 0xf2, 0x81, 0x04, 0x42, 0xf3, 0x81, 0x08, 0x42, 0x82, 0x84],
    "webm",
    [0x42, 0x87, 0x81, 0x04, 0x42, 0x85, 0x81, 0x02],
  ),
  "text/vtt": bytes("WEBVTT\n\n00:00.000 --> 00:02.000\nHello\n"),
  "application/pdf": bytes("%PDF-1.7\n"),
  "application/zip": bytes([0x50, 0x4b, 0x03, 0x04, 0x14, 0]),
  "text/plain": new TextEncoder().encode("Привет, world\n"),
  "text/csv": bytes("id,name\n1,Ann\n"),
  "application/json": bytes(`{"a":1}`),
}

describe("matchesContentType", () => {
  it("accepts the first bytes of a real file of every type it knows", () => {
    for (const type of SNIFFABLE_CONTENT_TYPES) {
      assertEquals(matchesContentType(SAMPLES[type], type), true, type)
    }
  })

  it("refuses a PNG's bytes under every other type", () => {
    for (const type of SNIFFABLE_CONTENT_TYPES.filter((type) => type !== "image/png")) {
      assertEquals(matchesContentType(SAMPLES["image/png"], type), false, type)
    }
  })

  it("refuses an HTML page that claims to be a PNG", () => {
    assertEquals(matchesContentType(bytes("<html><script>alert(1)</script>"), "image/png"), false)
  })

  it("refuses a RIFF file that is not WebP, such as a WAV", () => {
    assertEquals(
      matchesContentType(bytes("RIFF", [0x24, 0, 0, 0], "WAVEfmt "), "image/webp"),
      false,
    )
  })

  it("accepts a HEIC whose major brand is heix or mif1", () => {
    assertEquals(matchesContentType(bytes([0, 0, 0, 0x18], "ftypheix"), "image/heic"), true)
    assertEquals(matchesContentType(bytes([0, 0, 0, 0x1c], "ftypmif1"), "image/heic"), true)
  })

  it("refuses an AVIF, an MP4 and a QuickTime movie sent as HEIC", () => {
    const avif = bytes([0, 0, 0, 0x1c], "ftypavif", [0, 0, 0, 0], "avifmif1miaf")
    assertEquals(matchesContentType(avif, "image/heic"), false)
    assertEquals(matchesContentType(bytes([0, 0, 0, 0x18], "ftypisom"), "image/heic"), false)
    assertEquals(matchesContentType(bytes([0, 0, 0, 0x14], "ftypqt  "), "image/heic"), false)
  })

  it("accepts an MP4 whose major brand is mp42 or M4V", () => {
    assertEquals(matchesContentType(bytes([0, 0, 0, 0x18], "ftypmp42"), "video/mp4"), true)
    assertEquals(matchesContentType(bytes([0, 0, 0, 0x18], "ftypM4V "), "video/mp4"), true)
  })

  it("refuses a HEIC, an AVIF and a QuickTime movie sent as MP4", () => {
    const avif = bytes([0, 0, 0, 0x1c], "ftypavif", [0, 0, 0, 0], "avifmif1miaf")
    assertEquals(matchesContentType(SAMPLES["image/heic"], "video/mp4"), false)
    assertEquals(matchesContentType(bytes([0, 0, 0, 0x18], "ftypmif1"), "video/mp4"), false)
    assertEquals(matchesContentType(avif, "video/mp4"), false)
    assertEquals(matchesContentType(bytes([0, 0, 0, 0x14], "ftypqt  "), "video/mp4"), false)
  })

  it("refuses an MP4 sent as HEIC", () => {
    assertEquals(matchesContentType(SAMPLES["video/mp4"], "image/heic"), false)
  })

  it("refuses a Matroska file and a bare EBML header sent as WebM", () => {
    const matroska = bytes([0x1a, 0x45, 0xdf, 0xa3, 0x93, 0x42, 0x82, 0x88], "matroska")
    assertEquals(matchesContentType(matroska, "video/webm"), false)
    assertEquals(matchesContentType(bytes([0x1a, 0x45, 0xdf, 0xa3, 0x80]), "video/webm"), false)
    // The doc type alone, without the EBML magic in front, is not a WebM file.
    assertEquals(matchesContentType(bytes("xxxx", [0x42, 0x82, 0x84], "webm"), "video/webm"), false)
  })

  it("accepts WebVTT with a byte order mark, with a header text, or with nothing after it", () => {
    assertEquals(matchesContentType(bytes([0xef, 0xbb, 0xbf], "WEBVTT\n"), "text/vtt"), true)
    assertEquals(matchesContentType(bytes("WEBVTT - captions\r\n"), "text/vtt"), true)
    assertEquals(matchesContentType(bytes("WEBVTT\tx\n"), "text/vtt"), true)
    assertEquals(matchesContentType(bytes("WEBVTT"), "text/vtt"), true)
  })

  it("refuses WEBVTTX, plain text and WebVTT with a NUL byte sent as WebVTT", () => {
    assertEquals(matchesContentType(bytes("WEBVTTX\n"), "text/vtt"), false)
    assertEquals(matchesContentType(SAMPLES["text/plain"], "text/vtt"), false)
    assertEquals(matchesContentType(bytes(" WEBVTT\n"), "text/vtt"), false)
    assertEquals(matchesContentType(bytes("WEBVTT\n", [0]), "text/vtt"), false)
  })

  it("accepts a GIF87a and an empty ZIP archive", () => {
    assertEquals(matchesContentType(bytes("GIF87a"), "image/gif"), true)
    assertEquals(matchesContentType(bytes([0x50, 0x4b, 0x05, 0x06]), "application/zip"), true)
  })

  it("refuses text with a NUL byte or invalid UTF-8", () => {
    assertEquals(matchesContentType(bytes("a", [0], "b"), "text/plain"), false)
    assertEquals(matchesContentType(bytes([0xff, 0xfe, 0x41]), "text/plain"), false)
  })

  it("accepts text whose head stops in the middle of a character", () => {
    const text = new TextEncoder().encode("ok é")
    assertEquals(matchesContentType(text.subarray(0, text.length - 1), "text/plain"), true)
  })

  it("looks only at the first SNIFF_BYTES bytes", () => {
    const long = new Uint8Array(SNIFF_BYTES + 1).fill(0x61)
    long[SNIFF_BYTES] = 0
    assertEquals(matchesContentType(long, "text/plain"), true)
  })

  it("ignores parameters and case in the type", () => {
    assertEquals(matchesContentType(SAMPLES["text/csv"], "Text/CSV; charset=utf-8"), true)
  })

  it("refuses an empty file and a type it does not know", () => {
    assertEquals(matchesContentType(new Uint8Array(0), "text/plain"), false)
    assertEquals(matchesContentType(SAMPLES["text/plain"], "text/html"), false)
    assertEquals(matchesContentType(SAMPLES["image/png"], "image/svg+xml"), false)
    assertEquals(matchesContentType(SAMPLES["image/png"], "constructor"), false)
    assertEquals(matchesContentType(SAMPLES["image/png"], "__proto__"), false)
    assertEquals(matchesContentType(bytes([0xff, 0xd8, 0x00]), "image/jpeg"), false)
  })
})
