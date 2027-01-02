import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { CSV_DEFAULT_LIMITS, decodeTextFile, parseCsv, readCsvStream, sniffCsv } from "./csv.ts"

const RUSSIAN = "Дата;Сумма;Описание\n01.02.2026;-1 234,56;Ёлка\n"

const encode = (text: string) => new TextEncoder().encode(text)

async function* bytes(input: Uint8Array) {
  for (const byte of input) yield Uint8Array.of(byte)
}

describe("readCsvStream", () => {
  it("skips whitespace before a header across split CRLF and keeps quoted data", async () => {
    const input = bytes(encode('  \r\n\t\t\r\nA\tB\r\n" "\t""\r\n" a\r\n \r\nb"\t c \r\n '))
    const rows = readCsvStream(input, { delimiter: "\t", skipWhitespaceRecords: true })
    expect(await Array.fromAsync(rows)).toEqual([
      { ok: true, value: { line: 3, fields: ["A", "B"] } },
      { ok: true, value: { line: 4, fields: [" ", ""] } },
      { ok: true, value: { line: 5, fields: [" a\n \nb", " c "] } },
    ])
  })

  it("keeps spaces and tab separators by default and when skipping is disabled", async () => {
    for (const options of [{}, { skipWhitespaceRecords: false }]) {
      const rows = readCsvStream(bytes(encode("  \n\t")), { delimiter: "\t", ...options })
      expect(await Array.fromAsync(rows)).toEqual([
        { ok: true, value: { line: 1, fields: ["  "] } },
        { ok: true, value: { line: 2, fields: ["", ""] } },
      ])
    }
  })

  it("charges skipped whitespace against limits and reports malformed data", async () => {
    for (
      const [suffix, limits, type] of [
        ["x", { maxRows: 1 }, "too-many-rows"],
        ["  ", { maxFieldLength: 1 }, "field-too-long"],
        ["\t", { maxColumns: 1 }, "too-many-columns"],
        ['a"b', {}, "malformed"],
      ] as const
    ) {
      const rows = readCsvStream(bytes(encode(" \n" + suffix)), {
        delimiter: "\t",
        skipWhitespaceRecords: true,
        ...limits,
      })
      expect(await Array.fromAsync(rows)).toMatchObject([{ ok: false, error: { type, line: 2 } }])
    }
  })

  it("drops only the file BOM and keeps later BOM characters as field data", async () => {
    const input = bytes(encode("\uFEFFa\n\uFEFFdata,b\n\uFEFF\n"))
    expect(await Array.fromAsync(readCsvStream(input))).toEqual([
      { ok: true, value: { line: 1, fields: ["a"] } },
      { ok: true, value: { line: 2, fields: ["\uFEFFdata", "b"] } },
      { ok: true, value: { line: 3, fields: ["\uFEFF"] } },
    ])
  })

  it("decodes split characters and quotes and tracks lines through the last row", async () => {
    const text = '\uFEFF\r\na;"b""c\r\nd";\r\n\n🍋;""'
    for (const encoding of ["utf-8", "utf-16le", "utf-16be"] as const) {
      const input = encoding === "utf-8"
        ? encode(text)
        : utf16(text.slice(1), encoding === "utf-16le")
      expect(await Array.fromAsync(readCsvStream(bytes(input), { encoding, delimiter: ";" })))
        .toEqual([
          { ok: true, value: { line: 2, fields: ["a", 'b"c\nd', ""] } },
          { ok: true, value: { line: 5, fields: ["🍋", ""] } },
        ])
    }
  })

  it("reads legacy single-byte text and CR records", async () => {
    const input = bytes(windows1251("Ёлка\rДата\r"))
    expect(await Array.fromAsync(readCsvStream(input, { encoding: "windows-1251" }))).toEqual([
      { ok: true, value: { line: 1, fields: ["Ёлка"] } },
      { ok: true, value: { line: 2, fields: ["Дата"] } },
    ])
  })

  it("reads beyond the buffered reader's row ceiling without prefetching", async () => {
    let closed = false
    async function* source() {
      try {
        yield encode("a\n".repeat(100_001))
        throw new Error("read beyond demand")
      } finally {
        closed = true
      }
    }
    let rows = 0
    for await (const result of readCsvStream(source())) {
      if (!result.ok) throw new Error(result.error.type)
      if (++rows === 100_001) break
    }
    expect(rows).toBe(100_001)
    expect(closed).toBe(true)
  })

  it("stops at field and column limits before consuming the next chunk", async () => {
    for (
      const [suffix, error] of [
        ['"x\ny', { type: "field-too-long", line: 3, maxFieldLength: 2 }],
        ["a,b,", { type: "too-many-columns", line: 3, maxColumns: 2 }],
      ] as const
    ) {
      const source = async function* () {
        yield encode("\n\n" + suffix)
        throw new Error("read past the limit")
      }
      expect(await Array.fromAsync(readCsvStream(source(), { maxFieldLength: 2, maxColumns: 2 })))
        .toEqual([{ ok: false, error }])
    }
  })

  it("reports the source line of a terminal syntax or row limit error", async () => {
    for (
      const [suffix, type] of [
        ['"x\ny', "unclosed-quote"],
        ['a"b\nc', "malformed"],
        ["b\nc", "too-many-rows"],
      ] as const
    ) {
      const rows = readCsvStream(bytes(encode("a\n\n" + suffix)), {
        maxRows: type === "too-many-rows" ? 1 : undefined,
      })
      expect(await Array.fromAsync(rows)).toMatchObject([
        { ok: true, value: { line: 1, fields: ["a"] } },
        { ok: false, error: { type, line: 3 } },
      ])
    }
  })

  it("rejects truncated UTF-8 instead of silently replacing text", async () => {
    await expect(Array.fromAsync(readCsvStream(bytes(Uint8Array.of(0xc3))))).rejects.toThrow(
      TypeError,
    )
  })
})

/** `text` in Windows-1251: ASCII as is, `А`–`я` from 0xC0, `Ё` 0xA8, `ё` 0xB8. */
function windows1251(text: string): Uint8Array {
  return Uint8Array.from(text, (char) => {
    const code = char.charCodeAt(0)
    if (code < 0x80) return code
    if (char === "Ё") return 0xa8
    if (char === "ё") return 0xb8
    if (code >= 0x410 && code <= 0x44f) return 0xc0 + code - 0x410
    throw new Error(`no Windows-1251 byte for ${char}`)
  })
}

/** `text` in UTF-16 with its byte-order mark, little- or big-endian. */
function utf16(text: string, littleEndian: boolean): Uint8Array {
  const bytes = new Uint8Array(2 + text.length * 2)
  const view = new DataView(bytes.buffer)
  view.setUint16(0, 0xfeff, littleEndian)
  for (let index = 0; index < text.length; index++) {
    view.setUint16(2 + index * 2, text.charCodeAt(index), littleEndian)
  }
  return bytes
}

describe("decodeTextFile", () => {
  it("reads a Windows-1251 file, a UTF-16 file with its mark and a UTF-8 file without one as the same text", () => {
    const cp1251 = decodeTextFile(windows1251(RUSSIAN), { fallback: "windows-1251" })
    const utf16le = decodeTextFile(utf16(RUSSIAN, true))
    const utf8 = decodeTextFile(new TextEncoder().encode(RUSSIAN))
    expect([cp1251.text, utf16le.text, utf8.text]).toEqual([RUSSIAN, RUSSIAN, RUSSIAN])
    expect([cp1251.encoding, utf16le.encoding, utf8.encoding])
      .toEqual(["windows-1251", "utf-16le", "utf-8"])
  })

  it("reads big-endian UTF-16 by its mark", () => {
    expect(decodeTextFile(utf16(RUSSIAN, false))).toEqual({
      text: RUSSIAN,
      encoding: "utf-16be",
      candidates: [],
    })
  })

  it("drops a UTF-8 byte-order mark", () => {
    const bytes = new TextEncoder().encode("\uFEFFa,b\n")
    expect(decodeTextFile(bytes)).toEqual({ text: "a,b\n", encoding: "utf-8", candidates: [] })
  })

  it("falls back to windows-1252 for bytes that are not UTF-8 and lists the other encodings", () => {
    const decoded = decodeTextFile(windows1251(RUSSIAN))
    expect(decoded.encoding).toBe("windows-1252")
    expect(decoded.text).not.toBe(RUSSIAN)
    expect(decoded.candidates).toContain("windows-1251")
    expect(decoded.candidates).not.toContain("windows-1252")
  })
})

describe("sniffCsv", () => {
  it("finds the semicolon and the header in a German sample whose amounts read 1.234,56", () => {
    const sample = [
      "Buchungstag;Empfänger;Verwendungszweck;Betrag",
      "01.02.2026;Stadtwerke;Abschlag Februar;-1.234,56",
      "03.02.2026;Arbeitgeber GmbH;Gehalt;3.100,00",
      "05.02.2026;Bäckerei;Brötchen, Kaffee;-7,40",
    ].join("\n")
    expect(sniffCsv(sample)).toEqual({ delimiter: ";", delimiters: [";"], header: true })
  })

  it("finds the comma and no header when the first row already holds data", () => {
    const sample = "2026-02-01,Coffee,-3.50\n2026-02-02,Salary,3100.00\n"
    expect(sniffCsv(sample)).toEqual({ delimiter: ",", delimiters: [","], header: false })
  })

  it("counts a delimiter inside quotes as part of its field", () => {
    const sample = 'Date;Payee;Amount\n2026-02-01;"Smith; John";-3.50\n2026-02-02;"A; B; C";10\n'
    expect(sniffCsv(sample).delimiters).toEqual([";"])
  })

  it("finds a tab", () => {
    expect(sniffCsv("Date\tAmount\n2026-02-01\t12.00\n").delimiter).toBe("\t")
  })

  it("lists every delimiter that splits the lines evenly, best first", () => {
    expect(sniffCsv("a;b|c;d\n1;2|3;4\n5;6|7;8\n").delimiters).toEqual([";", "|"])
  })

  it("falls back to a comma for a file with a single column", () => {
    expect(sniffCsv("Amount\n12.00\n13.00\n")).toEqual({
      delimiter: ",",
      delimiters: [","],
      header: true,
    })
  })

  it("picks the delimiter from the records before an endless quoted field", () => {
    expect(sniffCsv(`a;b\nc;d\n"${"x".repeat(1_000_000)}`).delimiter).toBe(";")
  })
})

describe("parseCsv", () => {
  it("parses quoted fields, CRLF line ends and blank lines with the given delimiter", () => {
    const text = '\uFEFFDate;Payee\r\n2026-02-01;"Smith; ""Jr"""\r\n\r\n2026-02-02;"two\nlines"\r\n'
    expect(parseCsv(text, { delimiter: ";" })).toEqual({
      ok: true,
      value: [["Date", "Payee"], ["2026-02-01", 'Smith; "Jr"'], ["2026-02-02", "two\nlines"]],
    })
  })

  it("counts a CRLF as one line break in the line it reports", () => {
    expect(parseCsv('a\r\nb\r\n"c')).toEqual({
      ok: false,
      error: { type: "unclosed-quote", line: 3 },
    })
    expect(parseCsv(`a\r\n\r\nb,${"x".repeat(9)}\r\n`, { maxFieldLength: 8 })).toEqual({
      ok: false,
      error: { type: "field-too-long", line: 3, maxFieldLength: 8 },
    })
  })

  it("reads a file whose lines end in CR alone, as old Mac exports write them", () => {
    expect(parseCsv("a,b\rc,d\r")).toEqual({ ok: true, value: [["a", "b"], ["c", "d"]] })
    expect(parseCsv('h\r"x\r', { maxRows: 5 })).toEqual({
      ok: false,
      error: { type: "unclosed-quote", line: 2 },
    })
    expect(sniffCsv("Date;Amount\r01.02.2026;1,5\r02.02.2026;2,5\r").header).toBe(true)
  })

  it("keeps a CR inside a quoted field of a file whose lines end in LF", () => {
    expect(parseCsv('a,"x\ry"\r\n')).toEqual({ ok: true, value: [["a", "x\ry"]] })
  })

  it("drops a leading byte-order mark before it checks the limits", () => {
    expect(parseCsv('\uFEFF"a,b"\n', { maxColumns: 1 })).toEqual({ ok: true, value: [["a,b"]] })
  })

  it("refuses a file past maxRows with the line where the extra row starts", () => {
    expect(parseCsv("h\n\na\nb\nc\n", { maxRows: 3 })).toEqual({
      ok: false,
      error: { type: "too-many-rows", line: 5, maxRows: 3 },
    })
    expect(parseCsv("h\na\nb\n", { maxRows: 3 }).ok).toBe(true)
  })

  it("refuses a field past maxFieldLength with the line where the field starts", () => {
    expect(parseCsv(`a,b\nc,"x\n${"y".repeat(10)}"\n`, { maxFieldLength: 8 })).toEqual({
      ok: false,
      error: { type: "field-too-long", line: 2, maxFieldLength: 8 },
    })
    expect(parseCsv(`a,"${"y".repeat(8)}"\n`, { maxFieldLength: 8 }).ok).toBe(true)
  })

  it("refuses a record past maxColumns with its line", () => {
    expect(parseCsv("a,b\nc,d,e\n", { maxColumns: 2 })).toEqual({
      ok: false,
      error: { type: "too-many-columns", line: 2, maxColumns: 2 },
    })
  })

  it("refuses an unclosed quote with the line where it opened", () => {
    expect(parseCsv('a,b\nc,"d\ne\nf\n')).toEqual({
      ok: false,
      error: { type: "unclosed-quote", line: 2 },
    })
  })

  it("reads a file of only quotes without throwing", () => {
    expect(parseCsv('"""""')).toEqual({ ok: false, error: { type: "unclosed-quote", line: 1 } })
    expect(parseCsv('""""')).toEqual({ ok: true, value: [['"']] })
    expect(parseCsv('"'.repeat(1_000_001)).ok).toBe(false)
  })

  it("refuses a stray quote as malformed, with the line of its record", () => {
    const result = parseCsv('a,b\nc,d"e\n')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toMatchObject({ type: "malformed", line: 2 })
  })

  it("applies every limit by default", () => {
    expect(CSV_DEFAULT_LIMITS).toEqual({
      maxRows: 100_000,
      maxFieldLength: 10_000,
      maxColumns: 1_000,
    })
    expect(parseCsv("a\n".repeat(1_000_000))).toEqual({
      ok: false,
      error: { type: "too-many-rows", line: 100_001, maxRows: 100_000 },
    })
    expect(parseCsv(`a,${"x".repeat(10_001)}\n`)).toEqual({
      ok: false,
      error: { type: "field-too-long", line: 1, maxFieldLength: 10_000 },
    })
    expect(parseCsv(",".repeat(1_000))).toEqual({
      ok: false,
      error: { type: "too-many-columns", line: 1, maxColumns: 1_000 },
    })
  })

  it("takes a limit the caller raises", () => {
    const result = parseCsv("a\n".repeat(100_001), { maxRows: 200_000 })
    expect(result.ok && result.value.length).toBe(100_001)
  })

  it("throws for a delimiter or a limit a caller cannot mean", () => {
    expect(() => parseCsv("a", { delimiter: "" })).toThrow(RangeError)
    expect(() => parseCsv("a", { delimiter: '"' })).toThrow(RangeError)
    expect(() => parseCsv("a😀b", { delimiter: "😀" })).toThrow(RangeError)
    expect(() => parseCsv("a", { maxRows: 0 })).toThrow(RangeError)
    expect(() => parseCsv("a", { maxFieldLength: 1.5 })).toThrow(RangeError)
  })
})
