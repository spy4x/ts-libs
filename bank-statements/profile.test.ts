import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { parseWithProfile } from "./profile.ts"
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
