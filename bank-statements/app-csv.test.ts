import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { readAmount } from "./app-csv.ts"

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
})
