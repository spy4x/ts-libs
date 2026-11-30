import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"
import { escapeLogText } from "./escape.ts"

/** The visible escape the log writes for a character above U+00FF: a backslash, `u`, 4 hex digits. */
function escapedU(code: number): string {
  return "\\" + "u" + code.toString(16).padStart(4, "0")
}

const DIRECTION_CONTROLS = [
  0x200e,
  0x200f,
  0x202a,
  0x202b,
  0x202c,
  0x202d,
  0x202e,
  0x2066,
  0x2067,
  0x2068,
  0x2069,
]

describe("escapeLogText", () => {
  it("writes a space as \\x20", () => {
    expect(escapeLogText("a b")).toBe(String.raw`a\x20b`)
  })

  it("writes a backslash as \\\\", () => {
    expect(escapeLogText("a\\b")).toBe(String.raw`a\\b`)
  })

  it("writes a backslash and n differently from a line break", () => {
    expect(escapeLogText("a\\n")).toBe(String.raw`a\\n`)
    expect(escapeLogText("a\n")).toBe(String.raw`a\n`)
  })

  it("still writes a line break as \\n", () => {
    expect(escapeLogText("\n")).toBe(String.raw`\n`)
  })

  for (const code of DIRECTION_CONTROLS) {
    const name = `U+${code.toString(16).toUpperCase()}`
    it(`writes the direction control ${name} as its \\u escape`, () => {
      expect(escapeLogText(`a${String.fromCharCode(code)}b`)).toBe(`a${escapedU(code)}b`)
    })
  }

  it("still writes the line separator U+2028 as its \\u escape", () => {
    expect(escapeLogText(String.fromCharCode(0x2028))).toBe(escapedU(0x2028))
  })

  it("keeps letters, slashes, percent signs and other Unicode as they are", () => {
    expect(escapeLogText("/users/é/ü%41-日本")).toBe("/users/é/ü%41-日本")
  })

  it("never throws, a lone surrogate included", () => {
    expect(escapeLogText("\ud800")).toBe("\ud800")
    expect(escapeLogText("")).toBe("")
  })
})
