import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { csvRecords, parseWithProfile, type StatementProfile } from "./profile.ts"
import { StatementError } from "./statement.ts"
import { builtInProfiles } from "./profiles.ts"

/** The built-in profile with a debit (`Soll`) and a credit (`Haben`) column, German numbers. */
const debitCredit = builtInProfiles[1]

/** The amount of a one-row file whose debit and credit cells are `debit` and `credit`. */
function amountOf(debit: string, credit: string): number | undefined {
  const source = "Buchungstag;Empfänger;Verwendungszweck;Soll;Haben;Saldo\n" +
    `17.01.2026;Example;Example;${debit};${credit};\n`
  const { rows, rowErrors } = parseWithProfile(source, debitCredit)
  expect(rowErrors).toEqual([])
  return rows[0]?.amount
}

describe("parseWithProfile debit and credit columns", () => {
  it("reads a negative credit, such as a reversal, as money out", () => {
    expect(amountOf("", "-1.000,00")).toBe(-100000)
  })

  it("reads a positive credit as money in", () => {
    expect(amountOf("", "1.000,00")).toBe(100000)
  })

  it("reads a debit as money out whether the bank writes it negative or positive", () => {
    expect([amountOf("-35,50", ""), amountOf("35,50", "")]).toEqual([-3550, -3550])
  })
})

describe("parseWithProfile header check", () => {
  const { description: _description, balance: _balance, ...signed } = builtInProfiles[0]
  const simple: StatementProfile = {
    ...signed,
    date: { column: 0, pattern: "YYYY-MM-DD" },
    amount: { column: 1 },
    currency: { code: "EUR" },
    headerLine: 1,
    fingerprint: { headers: ["date", "amount"], columns: 2, delimiter: "," },
  }
  const refusal = (source: string, profile: StatementProfile) => {
    try {
      parseWithProfile(source, profile)
    } catch (error) {
      expect(error).toBeInstanceOf(StatementError)
      return error as StatementError
    }
    throw new Error("expected parseWithProfile to throw")
  }

  it("refuses a header line past the end of the file", () => {
    const error = refusal("date,amount\n2024-01-01,1.00\n", { ...simple, headerLine: 9 })
    expect(error.code).toBe("malformed")
    expect(error.message).toContain("line 9")
  })

  it("refuses a file with CR-only line endings", () => {
    const error = refusal("date,amount\r2024-01-01,1.00\r", simple)
    expect(error.code).toBe("malformed")
  })

  it("refuses a header whose columns are reordered and names the first one", () => {
    const error = refusal("amount,date\n1.00,2024-01-01\n", simple)
    expect(error.code).toBe("malformed")
    expect(error.message).toContain(`column 1`)
    expect(error.message).toContain(`"date"`)
    expect(error.message).toContain(`"amount"`)
  })

  it("refuses a header that does not parse", () => {
    expect(refusal(`"date,amount\n2024-01-01,1.00\n`, simple).code).toBe("malformed")
  })

  it("reads a header that differs only in case and spacing", () => {
    const { rows } = parseWithProfile(" Date ,AMOUNT\n2024-01-01,1.00\n", simple)
    expect(rows.map((row) => row.amount)).toEqual([100])
  })

  it("reads a file with the right header and no data rows as an empty statement", () => {
    expect(parseWithProfile("date,amount\n", simple)).toEqual({
      format: "csv",
      rows: [],
      rowErrors: [],
    })
  })

  it("reads a profile with no header names when the column count is right", () => {
    const pdfLike = { ...simple, fingerprint: { headers: [], columns: 2, delimiter: "," as const } }
    expect(parseWithProfile("x,y\n2024-01-01,1.00\n", pdfLike).rows).toHaveLength(1)
  })
})

describe("csvRecords quoting", () => {
  it("does not treat a quote inside an unquoted field as opening a quote", () => {
    const source = `Date,Description,Amount\n2026-01-01,Monitor 27" LG,-100.00\n` +
      `2026-01-02,Coffee,-5.00\n`
    expect(csvRecords(source)).toEqual([
      { line: 1, text: "Date,Description,Amount" },
      { line: 2, text: `2026-01-01,Monitor 27" LG,-100.00` },
      { line: 3, text: "2026-01-02,Coffee,-5.00" },
    ])
  })

  it("keeps quoted multiline fields and escaped quotes for comma and semicolon", () => {
    const comma = `Date,Description,Amount\n2026-01-01,"line 1\nline 2 ""27"" LG",-100.00\n` +
      `2026-01-02,Coffee,-5.00\n`
    expect(csvRecords(comma, 1, ",")).toEqual([
      { line: 1, text: "Date,Description,Amount" },
      { line: 2, text: `2026-01-01,"line 1\nline 2 ""27"" LG",-100.00` },
      { line: 4, text: "2026-01-02,Coffee,-5.00" },
    ])

    const semicolon = `Date;Description;Amount\n2026-01-01;"line 1\nline 2 ""27"" LG";-100.00\n` +
      `2026-01-02;Coffee;-5.00\n`
    expect(csvRecords(semicolon, 1, ";")).toEqual([
      { line: 1, text: "Date;Description;Amount" },
      { line: 2, text: `2026-01-01;"line 1\nline 2 ""27"" LG";-100.00` },
      { line: 4, text: "2026-01-02;Coffee;-5.00" },
    ])
  })

  it("still emits a trailing record with an unclosed quote so callers report it", () => {
    const source = `Date,Description\n2026-01-01,"unclosed`
    expect(csvRecords(source)).toEqual([
      { line: 1, text: "Date,Description" },
      { line: 2, text: `2026-01-01,"unclosed` },
    ])
  })

  it("closes a quoted field ending with an escaped quote before the next record", () => {
    const source = `Date,Description\n2026-01-01,"a"""\n2026-01-02,Coffee\n`
    expect(csvRecords(source)).toEqual([
      { line: 1, text: "Date,Description" },
      { line: 2, text: `2026-01-01,"a"""` },
      { line: 3, text: "2026-01-02,Coffee" },
    ])
  })

  it("closes an empty quoted field before the next record", () => {
    const source = `Date,Description\n2026-01-01,""\n2026-01-02,Coffee\n`
    expect(csvRecords(source)).toEqual([
      { line: 1, text: "Date,Description" },
      { line: 2, text: `2026-01-01,""` },
      { line: 3, text: "2026-01-02,Coffee" },
    ])
  })

  it("keeps CRLF inside quoted multiline fields and increments line numbers", () => {
    const source = `Date,Description,Amount\r\n2026-01-01,"line 1\r\nline 2",-100.00\r\n` +
      `2026-01-02,Coffee,-5.00\r\n`
    expect(csvRecords(source, 1, ",")).toEqual([
      { line: 1, text: "Date,Description,Amount" },
      { line: 2, text: `2026-01-01,"line 1\r\nline 2",-100.00` },
      { line: 4, text: "2026-01-02,Coffee,-5.00" },
    ])
  })
})
