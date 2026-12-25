import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { readAmount, readMoney } from "./app-csv.ts"

describe("readAmount", () => {
  it("reads a comma and three digits as thousands in a two-decimal currency", () => {
    expect(readAmount("-1,234", "USD")).toEqual({ ok: true, value: -123400 })
  })

  it("reads a comma and three digits as decimals in a three-decimal currency", () => {
    expect(readAmount("1,234", "BHD")).toEqual({ ok: true, value: 1234 })
  })

  it("still reads plain numbers as decimals", () => {
    expect(readAmount("12,34", "EUR")).toEqual({ ok: true, value: 1234 })
    expect(readAmount("100.0", "EUR")).toEqual({ ok: true, value: 10000 })
    expect(readAmount("-12.340000000000002", "EUR")).toEqual({ ok: true, value: -1234 })
  })

  it("reads a Unicode minus sign as negative", () => {
    expect(readAmount("\u22125.00", "EUR")).toEqual({ ok: true, value: -500 })
    expect(readAmount("\u221212.340000000000002", "EUR")).toEqual({ ok: true, value: -1234 })
  })

  it("refuses scientific notation", () => {
    expect(readAmount("1.5E7", "EUR").ok).toBe(false)
    expect(readAmount("1.5e-7", "EUR").ok).toBe(false)
    expect(readAmount("1.5E\u22127", "EUR").ok).toBe(false)
  })
})

describe("readMoney", () => {
  it("reads a leading or trailing Unicode minus sign as negative", () => {
    expect(readMoney("\u22125.00", "EUR")).toEqual({ ok: true, value: -500 })
    expect(readMoney("\u2212$5.00", "USD")).toEqual({ ok: true, value: -500 })
    expect(readMoney("\u22125,00 kr", "EUR")).toEqual({ ok: true, value: -500 })
    expect(readMoney("5,00\u2212", "EUR")).toEqual({ ok: true, value: -500 })
    expect(readMoney("5,00 kr\u2212", "EUR")).toEqual({ ok: true, value: -500 })
  })

  it("refuses scientific notation", () => {
    for (
      const value of ["1.5E7", "1.5e7", "1E7", "1.5E+7", "1.5e-7", "1.5E\u22127", "-1.5e2", "1,5E7"]
    ) {
      expect(readMoney(value, "EUR").ok).toBe(false)
    }
  })

  it("still reads amounts beside currency codes containing E", () => {
    expect(readMoney("5.00 EUR", "EUR")).toEqual({ ok: true, value: 500 })
    expect(readMoney("EUR 5.00", "EUR")).toEqual({ ok: true, value: 500 })
    expect(readMoney("5EUR", "EUR")).toEqual({ ok: true, value: 500 })
  })

  it("keeps empty string as zero and refuses a bare Unicode minus", () => {
    expect(readMoney("", "EUR")).toEqual({ ok: true, value: 0 })
    expect(readMoney("\u2212", "EUR").ok).toBe(false)
  })
})
