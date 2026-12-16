import { assertEquals } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import { imageSize } from "./image-size.ts"

const encoder = new TextEncoder()

/** Writes ASCII bytes at `offset` in `target`. */
function putAscii(target: Uint8Array, offset: number, text: string): void {
  target.set(encoder.encode(text), offset)
}

/** Builds a PNG header (first 24 bytes: signature + IHDR length, type, width, height). */
function makePng(
  width: number,
  height: number,
  options: { ihdrLength?: number; chunkType?: string } = {},
): Uint8Array {
  const bytes = new Uint8Array(24)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  const view = new DataView(bytes.buffer)
  view.setUint32(8, options.ihdrLength ?? 13, false)
  putAscii(bytes, 12, options.chunkType ?? "IHDR")
  view.setUint32(16, width, false)
  view.setUint32(20, height, false)
  return bytes
}

/** Builds a 30-byte lossy WebP (`VP8 `) header. */
function makeWebpVp8(
  width: number,
  height: number,
  options: {
    chunkSize?: number
    frameTag?: number
    startCode?: [number, number, number]
    hScale?: number
    vScale?: number
  } = {},
): Uint8Array {
  const bytes = new Uint8Array(30)
  putAscii(bytes, 0, "RIFF")
  const view = new DataView(bytes.buffer)
  view.setUint32(4, 22, true)
  putAscii(bytes, 8, "WEBP")
  putAscii(bytes, 12, "VP8 ")
  view.setUint32(16, options.chunkSize ?? 10, true)
  const tag = options.frameTag ?? 0
  bytes[20] = tag & 0xff
  bytes[21] = (tag >>> 8) & 0xff
  bytes[22] = (tag >>> 16) & 0xff
  bytes.set(options.startCode ?? [0x9d, 0x01, 0x2a], 23)
  view.setUint16(26, (width & 0x3fff) | (((options.hScale ?? 0) & 0x3) << 14), true)
  view.setUint16(28, (height & 0x3fff) | (((options.vScale ?? 0) & 0x3) << 14), true)
  return bytes
}

/** Builds a 25-byte lossless WebP (`VP8L`) header. */
function makeWebpVp8l(
  width: number,
  height: number,
  options: { chunkSize?: number; signature?: number; alpha?: boolean; version?: number } = {},
): Uint8Array {
  const bytes = new Uint8Array(25)
  putAscii(bytes, 0, "RIFF")
  const view = new DataView(bytes.buffer)
  view.setUint32(4, 17, true)
  putAscii(bytes, 8, "WEBP")
  putAscii(bytes, 12, "VP8L")
  view.setUint32(16, options.chunkSize ?? 5, true)
  bytes[20] = options.signature ?? 0x2f
  const bits = (((width - 1) & 0x3fff) |
    (((height - 1) & 0x3fff) << 14) |
    ((options.alpha ? 1 : 0) << 28) |
    (((options.version ?? 0) & 0x7) << 29)) >>> 0
  view.setUint32(21, bits, true)
  return bytes
}

/** Builds a 30-byte extended WebP (`VP8X`) header. */
function makeWebpVp8x(
  width: number,
  height: number,
  options: { chunkSize?: number; flags?: number } = {},
): Uint8Array {
  const bytes = new Uint8Array(30)
  putAscii(bytes, 0, "RIFF")
  const view = new DataView(bytes.buffer)
  view.setUint32(4, 22, true)
  putAscii(bytes, 8, "WEBP")
  putAscii(bytes, 12, "VP8X")
  view.setUint32(16, options.chunkSize ?? 10, true)
  view.setUint32(20, options.flags ?? 0, true)
  const w = width - 1
  const h = height - 1
  bytes[24] = w & 0xff
  bytes[25] = (w >>> 8) & 0xff
  bytes[26] = (w >>> 16) & 0xff
  bytes[27] = h & 0xff
  bytes[28] = (h >>> 8) & 0xff
  bytes[29] = (h >>> 16) & 0xff
  return bytes
}

describe("imageSize", () => {
  describe("WebP VP8 (lossy)", () => {
    it("reads width and height from a real 800x605 lossy WebP header", () => {
      // First 30 bytes of an 800x605 lossy WebP screenshot.
      const header = new Uint8Array([
        0x52,
        0x49,
        0x46,
        0x46,
        0xd4,
        0x2e,
        0x00,
        0x00,
        0x57,
        0x45,
        0x42,
        0x50,
        0x56,
        0x50,
        0x38,
        0x20,
        0xc8,
        0x2e,
        0x00,
        0x00,
        0xf0,
        0x16,
        0x01,
        0x9d,
        0x01,
        0x2a,
        0x20,
        0x03,
        0x5d,
        0x02,
      ])
      assertEquals(imageSize(header), { width: 800, height: 605 })
    })

    it("masks off the 2-bit horizontal and vertical scale fields", () => {
      const bytes = makeWebpVp8(16383, 1234, { hScale: 3, vScale: 2 })
      assertEquals(imageSize(bytes), { width: 16383, height: 1234 })
    })

    it("returns undefined for an interframe, bad start code, zero size or short chunk", () => {
      assertEquals(imageSize(makeWebpVp8(800, 600, { frameTag: 1 })), undefined)
      assertEquals(imageSize(makeWebpVp8(800, 600, { startCode: [0x9d, 0x01, 0x2b] })), undefined)
      assertEquals(imageSize(makeWebpVp8(0, 600)), undefined)
      assertEquals(imageSize(makeWebpVp8(800, 0)), undefined)
      assertEquals(imageSize(makeWebpVp8(800, 600, { chunkSize: 9 })), undefined)
    })

    it("returns undefined when the VP8 header is truncated", () => {
      const full = makeWebpVp8(800, 605)
      for (const length of [0, 12, 19, 20, 29]) {
        assertEquals(imageSize(full.subarray(0, length)), undefined)
      }
    })
  })

  describe("WebP VP8L (lossless)", () => {
    it("reads width and height across all 14-bit bitfield boundaries", () => {
      assertEquals(imageSize(makeWebpVp8l(1, 1)), { width: 1, height: 1 })
      assertEquals(imageSize(makeWebpVp8l(800, 605)), { width: 800, height: 605 })
      assertEquals(imageSize(makeWebpVp8l(16384, 12348)), { width: 16384, height: 12348 })
    })

    it("accepts lossless WebP with the alpha flag set", () => {
      assertEquals(imageSize(makeWebpVp8l(640, 480, { alpha: true })), { width: 640, height: 480 })
    })

    it("returns undefined for a bad signature, non-zero version or short chunk", () => {
      assertEquals(imageSize(makeWebpVp8l(100, 100, { signature: 0x2e })), undefined)
      assertEquals(imageSize(makeWebpVp8l(100, 100, { version: 1 })), undefined)
      assertEquals(imageSize(makeWebpVp8l(100, 100, { version: 4 })), undefined)
      assertEquals(imageSize(makeWebpVp8l(100, 100, { chunkSize: 4 })), undefined)
    })

    it("returns undefined when the VP8L header is truncated", () => {
      const full = makeWebpVp8l(800, 605)
      for (const length of [20, 21, 24]) {
        assertEquals(imageSize(full.subarray(0, length)), undefined)
      }
    })
  })

  describe("WebP VP8X (extended)", () => {
    it("reads 24-bit canvas width and height", () => {
      assertEquals(imageSize(makeWebpVp8x(1, 1)), { width: 1, height: 1 })
      assertEquals(imageSize(makeWebpVp8x(1920, 1080)), { width: 1920, height: 1080 })
      assertEquals(imageSize(makeWebpVp8x(70000, 60000)), { width: 70000, height: 60000 })
      assertEquals(imageSize(makeWebpVp8x(16_777_216, 1)), { width: 16_777_216, height: 1 })
      assertEquals(imageSize(makeWebpVp8x(1, 16_777_216)), { width: 1, height: 16_777_216 })
    })

    it("accepts any VP8X feature flags", () => {
      assertEquals(imageSize(makeWebpVp8x(800, 600, { flags: 0x3e })), { width: 800, height: 600 })
    })

    it("returns undefined when chunk size is not 10 or pixel count exceeds 2^32 - 1", () => {
      assertEquals(imageSize(makeWebpVp8x(800, 600, { chunkSize: 9 })), undefined)
      assertEquals(imageSize(makeWebpVp8x(800, 600, { chunkSize: 11 })), undefined)
      assertEquals(imageSize(makeWebpVp8x(16_777_216, 16_777_216)), undefined)
    })

    it("returns undefined when the VP8X header is truncated", () => {
      const full = makeWebpVp8x(1920, 1080)
      for (const length of [20, 26, 29]) {
        assertEquals(imageSize(full.subarray(0, length)), undefined)
      }
    })
  })

  describe("PNG", () => {
    it("reads width and height from a PNG header and ignores trailing bytes", () => {
      assertEquals(imageSize(makePng(1, 1)), { width: 1, height: 1 })
      assertEquals(imageSize(makePng(1280, 640)), { width: 1280, height: 640 })
      const withTail = new Uint8Array(64)
      withTail.set(makePng(70000, 65536), 0)
      assertEquals(imageSize(withTail), { width: 70000, height: 65536 })
    })

    it("returns undefined for bad signature, chunk type, IHDR length or invalid dimensions", () => {
      const badSig = makePng(100, 100)
      badSig[7] = 0x0b
      assertEquals(imageSize(badSig), undefined)
      assertEquals(imageSize(makePng(100, 100, { chunkType: "IDAT" })), undefined)
      assertEquals(imageSize(makePng(100, 100, { ihdrLength: 12 })), undefined)
      assertEquals(imageSize(makePng(0, 100)), undefined)
      assertEquals(imageSize(makePng(100, 0)), undefined)
      assertEquals(imageSize(makePng(0x8000_0000, 100)), undefined)
      assertEquals(imageSize(makePng(100, 0x8000_0000)), undefined)
    })

    it("returns undefined when the PNG header is truncated", () => {
      const full = makePng(1280, 640)
      for (let length = 0; length < 24; length++) {
        assertEquals(imageSize(full.subarray(0, length)), undefined)
      }
    })
  })

  describe("SVG", () => {
    const size = (text: string) => imageSize(encoder.encode(text))
    const root = (attrs: string) => `<svg xmlns="http://www.w3.org/2000/svg" ${attrs}></svg>`

    it("reads width and height from the root element", () => {
      assertEquals(size(root(`width="560" height="396" viewBox="0 0 560 396"`)), {
        width: 560,
        height: 396,
      })
    })

    it("accepts px units on width and height", () => {
      assertEquals(size(root(`width="560px" height="396px" viewBox="0 0 1 1"`)), {
        width: 560,
        height: 396,
      })
    })

    it("falls back to the viewBox when width and height are absent", () => {
      assertEquals(size(root(`viewBox="0 0 360 440"`)), { width: 360, height: 440 })
    })

    it("reads a viewBox with commas, extra whitespace and a negative origin", () => {
      assertEquals(size(root(`viewBox="-10,-10 200 100"`)), { width: 200, height: 100 })
      assertEquals(size(root(`viewBox="  0 ,\n 0,  30   40 "`)), { width: 30, height: 40 })
    })

    it("uses the viewBox when width and height are percentages or other units", () => {
      for (const unit of ["100%", "2em", "10mm", "5in", "1e2"]) {
        assertEquals(size(root(`width="${unit}" height="${unit}" viewBox="0 0 50 60"`)), {
          width: 50,
          height: 60,
        })
      }
    })

    it("uses the viewBox when only one of width and height is valid", () => {
      assertEquals(size(root(`width="100" height="auto" viewBox="0 0 50 60"`)), {
        width: 50,
        height: 60,
      })
      assertEquals(size(root(`height="100" viewBox="0 0 50 60"`)), { width: 50, height: 60 })
    })

    it("rounds fractional sizes to the nearest pixel", () => {
      assertEquals(size(root(`width="10.6" height="20.4"`)), { width: 11, height: 20 })
      assertEquals(size(root(`width=".6px" height="2.5"`)), { width: 1, height: 3 })
    })

    it("rejects zero, negative, non-finite and exponent sizes, using the viewBox", () => {
      for (const bad of ["0", "0.3", "-5", "NaN", "Infinity", "1e3", "9".repeat(400)]) {
        assertEquals(size(root(`width="${bad}" height="${bad}"`)), undefined)
        assertEquals(size(root(`width="${bad}" height="${bad}" viewBox="0 0 7 8"`)), {
          width: 7,
          height: 8,
        })
      }
    })

    it("returns undefined for an unusable viewBox when width and height are not valid", () => {
      for (
        const box of [
          "0 0 0 10",
          "0 0 10 0",
          "0 0 -5 10",
          "0 0 10",
          "0 0 1 2 3",
          "a b c d",
          "",
          "0 0 0.3 9",
        ]
      ) {
        assertEquals(size(root(`viewBox="${box}"`)), undefined)
      }
    })

    it("returns undefined when there is neither size nor viewBox", () => {
      assertEquals(size(root(``)), undefined)
    })

    it("skips a BOM, whitespace, XML declaration, comments and a DOCTYPE before the root", () => {
      const prolog = `﻿ \n<?xml version="1.0"?>\n<!-- a > b <svg width="1" height="1"> -->\n` +
        `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x.dtd" [ <!ENTITY a "b>"> ]>\n`
      assertEquals(size(`${prolog}<svg width="30" height="40"/>`), { width: 30, height: 40 })
      const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...encoder.encode(`<svg viewBox="0 0 3 4"/>`)])
      assertEquals(imageSize(bom), { width: 3, height: 4 })
    })

    it("reads single-quoted attributes, attributes across lines and a self-closing root", () => {
      assertEquals(size(`<svg\n  width = '12'\n  height\n='34'\n/>`), { width: 12, height: 34 })
      assertEquals(size(`<svg viewBox="0 0 1 1"/>`), { width: 1, height: 1 })
    })

    it("ignores attribute names that merely contain width or height", () => {
      assertEquals(
        size(root(`stroke-width="3" data-width="4" data-height="5" viewBox="0 0 9 8"`)),
        {
          width: 9,
          height: 8,
        },
      )
      assertEquals(size(root(`stroke-width="3" data-height="4"`)), undefined)
    })

    it("takes the first of duplicate attributes", () => {
      assertEquals(size(`<svg width="1" width="5" height="2"/>`), { width: 1, height: 2 })
    })

    it("ignores attributes of child elements", () => {
      assertEquals(size(`<svg viewBox="0 0 9 8"><rect width="1" height="2"/></svg>`), {
        width: 9,
        height: 8,
      })
    })

    it("returns undefined when the first element is not svg", () => {
      assertEquals(size(`<html width="1" height="1"/>`), undefined)
      assertEquals(size(`<svgx width="1" height="1"/>`), undefined)
      assertEquals(size(`<g><svg width="1" height="1"/></g>`), undefined)
      assertEquals(size(`just some text width="1" height="1"`), undefined)
      assertEquals(size(``), undefined)
    })

    it("returns undefined for malformed root tags and prologs", () => {
      assertEquals(size(`<svg width=10 height=10/>`), undefined)
      assertEquals(size(`<svg width="10 height="10"/>`), undefined)
      assertEquals(size(`<svg "x"/>`), undefined)
      assertEquals(size(`<!-- never closed <svg width="1" height="1"/>`), undefined)
      assertEquals(size(`<?xml never closed <svg width="1" height="1"/>`), undefined)
      assertEquals(size(`<!DOCTYPE svg [ <svg width="1" height="1"/>`), undefined)
    })

    it("returns undefined when the root tag is not closed (truncated)", () => {
      assertEquals(size(`<svg width="10" height="10"`), undefined)
      assertEquals(size(`<svg width="10" height="10" aria-label="abc`), undefined)
      assertEquals(size(`<svg`), undefined)
    })

    it("reads only the first 4096 bytes", () => {
      const fits = `<svg viewBox="0 0 3 4" data-x="${"a".repeat(4096 - 40)}"/>`
      assertEquals(encoder.encode(fits).byteLength <= 4096, true)
      assertEquals(size(fits), { width: 3, height: 4 })
      const tooLong = `<svg data-x="${"a".repeat(4096)}" viewBox="0 0 3 4"/>`
      assertEquals(size(tooLong), undefined)
      const lateRoot = `<!--${" ".repeat(4096)}--><svg viewBox="0 0 3 4"/>`
      assertEquals(size(lateRoot), undefined)
    })

    it("handles a large hostile input within the prefix without hanging", () => {
      const hostile = encoder.encode(`<svg ${`a='`.repeat(100_000)}`)
      assertEquals(imageSize(hostile), undefined)
    })

    it("still reads PNG and WebP, and honours a subarray byteOffset", () => {
      assertEquals(imageSize(makePng(5, 6)), { width: 5, height: 6 })
      assertEquals(imageSize(makeWebpVp8l(7, 8)), { width: 7, height: 8 })
      const backing = new Uint8Array(100)
      const svg = encoder.encode(`<svg viewBox="0 0 3 4"/>`)
      backing.set(svg, 13)
      assertEquals(imageSize(backing.subarray(13, 13 + svg.byteLength)), { width: 3, height: 4 })
    })
  })

  describe("unknown formats and subarray views", () => {
    it("returns undefined for empty input, unknown formats and non-WebP RIFF files", () => {
      assertEquals(imageSize(new Uint8Array(0)), undefined)
      assertEquals(imageSize(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16])), undefined)
      assertEquals(imageSize(encoder.encode("GIF89a\x01\x00\x01\x00")), undefined)
      const riffWave = makeWebpVp8(100, 100)
      putAscii(riffWave, 8, "WAVE")
      assertEquals(imageSize(riffWave), undefined)
      const badChunk = makeWebpVp8(100, 100)
      putAscii(badChunk, 12, "VP8Z")
      assertEquals(imageSize(badChunk), undefined)
    })

    it("honours a Uint8Array subarray byteOffset", () => {
      const backing = new Uint8Array(100)
      const png = makePng(320, 240)
      backing.set(png, 17)
      assertEquals(imageSize(backing.subarray(17, 17 + png.byteLength)), {
        width: 320,
        height: 240,
      })

      const webp = makeWebpVp8l(400, 300)
      backing.set(webp, 51)
      assertEquals(imageSize(backing.subarray(51, 51 + webp.byteLength)), {
        width: 400,
        height: 300,
      })
    })
  })
})
