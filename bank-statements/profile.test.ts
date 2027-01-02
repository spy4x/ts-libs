import { type } from "arktype"
import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { csvRecords, parseWithProfile, type StatementProfile, statementProfile } from "./profile.ts"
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

describe("parseWithProfile direction column and inverted signs", () => {
  const baseProfile: StatementProfile = {
    id: "019a6000-0000-7000-8000-000000000099",
    name: "Direction test",
    encoding: "utf-8",
    delimiter: ",",
    headerLine: 1,
    date: { column: 0, pattern: "YYYY-MM-DD" },
    amount: { column: 2 },
    numberFormat: { decimal: ".", group: "" },
    negatives: ["minus", "parentheses"],
    currency: { code: "EUR" },
    description: 1,
    fingerprint: {
      headers: ["date", "description", "amount", "direction"],
      columns: 4,
      delimiter: ",",
    },
  }

  const withDirection: StatementProfile = {
    ...baseProfile,
    direction: { column: 3, debit: ["Debit"], credit: ["Credit"] },
  }

  it("reads debit words case- and space-insensitively, forces negative, and avoids -0", () => {
    const source = [
      "Date,Description,Amount,Direction",
      "2026-01-01,Coffee,4.50,Debit",
      "2026-01-02,Tea,4.50, debit ",
      "2026-01-03,Cookie,-4.50,Debit",
      "2026-01-04,Free,0.00,Debit",
    ].join("\n")
    const result = parseWithProfile(source, withDirection)
    expect(result.rowErrors).toEqual([])
    expect(result.rows.map((row) => row.amount)).toEqual([-450, -450, -450, 0])
    expect(Object.is(result.rows[3].amount, 0)).toBe(true)
    expect(Object.is(result.rows[3].amount, -0)).toBe(false)
  })

  it("reads credit words keeping their sign so a negative credit stays negative", () => {
    const source = [
      "Date,Description,Amount,Direction",
      "2026-01-01,Salary,4.50,Credit",
      "2026-01-02,Reversal,-4.50,Credit",
    ].join("\n")
    const result = parseWithProfile(source, withDirection)
    expect(result.rowErrors).toEqual([])
    expect(result.rows.map((row) => row.amount)).toEqual([450, -450])
  })

  it("reports row errors for unknown, empty, or missing direction cells", () => {
    const source = [
      "Date,Description,Amount,Direction",
      "2026-01-01,Coffee,4.50,Pending",
      "2026-01-02,Tea,4.50,",
      "2026-01-03,Cake,4.50",
    ].join("\n")
    const result = parseWithProfile(source, withDirection)
    expect(result.rows).toEqual([])
    expect(result.rowErrors).toEqual([
      { line: 2, reason: `unknown direction "Pending"` },
      { line: 3, reason: `unknown direction ""` },
      { line: 4, reason: `unknown direction ""` },
    ])
  })

  it("treats non-empty non-debit words as credit when credit list is omitted", () => {
    const profile: StatementProfile = {
      ...baseProfile,
      direction: { column: 3, debit: ["DR", "Debit"] },
    }
    const source = [
      "Date,Description,Amount,Direction",
      "2026-01-01,Coffee,4.50,DR",
      "2026-01-02,Salary,4.50,CR",
      "2026-01-03,Unknown,4.50,",
    ].join("\n")
    const result = parseWithProfile(source, profile)
    expect(result.rows.map((row) => row.amount)).toEqual([-450, 450])
    expect(result.rowErrors).toEqual([{ line: 4, reason: `unknown direction ""` }])
  })

  it("inverts single-column signs including parens and avoids -0", () => {
    const profile: StatementProfile = {
      ...baseProfile,
      invertSign: true,
      fingerprint: { headers: ["date", "description", "amount"], columns: 3, delimiter: "," },
    }
    const source = [
      "Date,Description,Amount",
      "2026-01-01,Purchase,45.00",
      "2026-01-02,Repayment,-100.00",
      "2026-01-03,Credit,(25.00)",
      "2026-01-04,Zero,0.00",
    ].join("\n")
    const result = parseWithProfile(source, profile)
    expect(result.rowErrors).toEqual([])
    expect(result.rows.map((row) => row.amount)).toEqual([-4500, 10000, 2500, 0])
    expect(Object.is(result.rows[3].amount, 0)).toBe(true)
    expect(Object.is(result.rows[3].amount, -0)).toBe(false)
  })

  it("leaves sign unchanged when invertSign is false or omitted", () => {
    const source = "Date,Description,Amount\n2026-01-01,Purchase,45.00\n2026-01-02,Pay,-10.00\n"
    const fingerprint = {
      headers: ["date", "description", "amount"],
      columns: 3,
      delimiter: "," as const,
    }
    const omitted = parseWithProfile(source, { ...baseProfile, fingerprint })
    const disabled = parseWithProfile(source, { ...baseProfile, fingerprint, invertSign: false })
    expect(omitted.rows.map((row) => row.amount)).toEqual([4500, -1000])
    expect(disabled.rows.map((row) => row.amount)).toEqual([4500, -1000])
  })

  it("does not negate balance or originalAmount with direction or invertSign", () => {
    const source = [
      "Date,Description,Amount,Direction,Balance,OriginalAmount,OriginalCurrency",
      "2026-01-01,Coffee,4.50,Debit,100.00,5.00,USD",
    ].join("\n")
    const directionProfile: StatementProfile = {
      ...withDirection,
      balance: 4,
      originalAmount: 5,
      originalCurrency: 6,
      fingerprint: {
        headers: [
          "date",
          "description",
          "amount",
          "direction",
          "balance",
          "originalamount",
          "originalcurrency",
        ],
        columns: 7,
        delimiter: ",",
      },
    }
    const dirRow = parseWithProfile(source, directionProfile).rows[0]
    expect(dirRow.amount).toBe(-450)
    expect(dirRow.balance).toBe(10000)
    expect(dirRow.originalAmount).toBe(500)

    const { direction: _direction, ...withoutDir } = directionProfile
    const invRow = parseWithProfile(source, { ...withoutDir, invertSign: true }).rows[0]
    expect(invRow.amount).toBe(-450)
    expect(invRow.balance).toBe(10000)
    expect(invRow.originalAmount).toBe(500)
  })

  it("handles the largest accepted direction word lists without backtracking", () => {
    const words = Array.from({ length: 32 }, (_, i) => `d${i}`.padEnd(100, "x"))
    const creditWords = Array.from({ length: 32 }, (_, i) => `c${i}`.padEnd(100, "y"))
    const profile: StatementProfile = {
      ...baseProfile,
      direction: { column: 3, debit: words, credit: creditWords },
    }
    expect(statementProfile(profile) instanceof type.errors).toBe(false)
    const source = [
      "Date,Description,Amount,Direction",
      `2026-01-01,Coffee,4.50,${words[31]}`,
      `2026-01-02,Salary,10.00,${creditWords[31]}`,
    ].join("\n")
    const result = parseWithProfile(source, profile)
    expect(result.rowErrors).toEqual([])
    expect(result.rows.map((row) => row.amount)).toEqual([-450, 1000])
  })
})

describe("statementProfile direction and invertSign validation", () => {
  const signed = builtInProfiles[0]
  const debitCredit = builtInProfiles[1]

  it("accepts all built-in profiles and profiles without new fields", () => {
    for (const profile of builtInProfiles) {
      expect(statementProfile(profile) instanceof type.errors).toBe(false)
    }
  })

  it("rejects invalid direction and invertSign combinations", () => {
    const badProfiles: unknown[] = [
      // direction with debit/credit pair
      { ...debitCredit, direction: { column: 3, debit: ["Debit"] } },
      // invertSign true with debit/credit pair
      { ...debitCredit, invertSign: true },
      // direction and invertSign true together
      { ...signed, direction: { column: 3, debit: ["Debit"] }, invertSign: true },
      // empty debit list
      { ...signed, direction: { column: 3, debit: [] } },
      // empty credit list
      { ...signed, direction: { column: 3, debit: ["Debit"], credit: [] } },
      // blank word in debit
      { ...signed, direction: { column: 3, debit: ["   "] } },
      // blank word in credit
      { ...signed, direction: { column: 3, debit: ["Debit"], credit: ["\t "] } },
      // overlapping debit and credit words (case-insensitive)
      { ...signed, direction: { column: 3, debit: ["Debit"], credit: [" debit "] } },
      // more than 32 words
      { ...signed, direction: { column: 3, debit: Array.from({ length: 33 }, (_, i) => `d${i}`) } },
      // word longer than 100 chars
      { ...signed, direction: { column: 3, debit: ["a".repeat(101)] } },
      // unknown field in direction
      { ...signed, direction: { column: 3, debit: ["Debit"], extra: true } },
      // direction.column out of PDF columns range
      {
        ...signed,
        date: { column: 0, pattern: "YYYY-MM-DD" },
        amount: { column: 1 },
        balance: 2,
        direction: { column: 3, debit: ["Debit"] },
        pdf: {
          columns: [
            { from: 0, to: 10 },
            { from: 10, to: 20 },
            { from: 20, to: 30 },
          ],
        },
      },
    ]
    for (const bad of badProfiles) {
      expect(statementProfile(bad) instanceof type.errors).toBe(true)
    }
  })
})
