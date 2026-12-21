import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import type { ParsedStatement } from "./statement.ts"
import { verifyStatement } from "./verify.ts"

/** A statement of rows given as `[date, amount, balance]`, in file order, in minor units of EUR. */
function statement(...rows: [string, number, number][]): ParsedStatement {
  return {
    format: "csv",
    rowErrors: [],
    rows: rows.map(([date, amount, balance], index) => ({
      line: index + 2,
      date,
      amount,
      balance,
      currency: "EUR",
    })),
  }
}

describe("verifyStatement row order", () => {
  it("verifies rows dated oldest first in the order given", () => {
    expect(verifyStatement(statement(
      ["2026-01-01", 1000, 1000],
      ["2026-01-02", -300, 700],
      ["2026-01-03", 50, 750],
    ))).toEqual({ status: "verified" })
  })

  it("verifies rows dated newest first by reading them in reverse", () => {
    expect(verifyStatement(statement(
      ["2026-01-03", 50, 750],
      ["2026-01-02", -300, 700],
      ["2026-01-01", 1000, 1000],
    ))).toEqual({ status: "verified" })
  })

  it("fails rows dated oldest first whose equal amounts all have the wrong sign", () => {
    expect(verifyStatement(statement(
      ["2026-01-01", 999, -999],
      ["2026-01-02", 999, -1998],
      ["2026-01-03", 999, -2997],
    ))).toEqual({
      status: "failed",
      failures: [
        { type: "running", line: 3, expected: 0, found: -1998 },
        { type: "running", line: 4, expected: -999, found: -2997 },
      ],
    })
  })

  it("fails rows dated newest first whose equal amounts all have the wrong sign", () => {
    expect(verifyStatement(statement(
      ["2026-01-03", 999, -2997],
      ["2026-01-02", 999, -1998],
      ["2026-01-01", 999, -999],
    ))).toEqual({
      status: "failed",
      failures: [
        { type: "running", line: 3, expected: 0, found: -1998 },
        { type: "running", line: 2, expected: -999, found: -2997 },
      ],
    })
  })

  it("keeps the order with fewer failures when every row has the same date", () => {
    expect(verifyStatement(statement(
      ["2026-01-01", 999, -999],
      ["2026-01-01", 999, -1998],
      ["2026-01-01", 999, -2997],
    ))).toEqual({ status: "verified" })
  })
})
