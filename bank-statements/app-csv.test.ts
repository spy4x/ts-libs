import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import {
  collectHistory,
  pairTransferLegs,
  readAmount,
  readMoney,
  type TransferLeg,
} from "./app-csv.ts"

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

function makeLeg(
  line: number,
  account: string,
  amount: number,
  currency: string,
  key = "2024-03-02",
): TransferLeg {
  return {
    item: { line, date: "2024-03-02", description: "", tags: [] },
    account,
    amount,
    currency,
    key,
  }
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items]
  const out: T[][] = []
  for (let i = 0; i < items.length; i++) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)]
    for (const perm of permutations(rest)) out.push([items[i], ...perm])
  }
  return out
}

describe("pairTransferLegs", () => {
  it("pairs same-currency transfers by amount in all 24 permutations", () => {
    const base: [string, number][] = [["A", -10000], ["B", 10000], ["C", -20000], ["D", 20000]]
    const all = permutations(base)
    expect(all.length).toBe(24)
    for (const order of all) {
      const collector = collectHistory([])
      const legs = order.map(([account, amount], idx) => makeLeg(idx + 2, account, amount, "EUR"))
      pairTransferLegs(legs, collector)
      expect(collector.history.entries).toEqual([])
      expect(
        collector.history.transfers
          .map(({ from, to, amount, currency }) => ({ from, to, amount, currency }))
          .sort((l, r) => l.amount - r.amount),
      ).toEqual([
        { from: "A", to: "B", amount: 10000, currency: "EUR" },
        { from: "C", to: "D", amount: 20000, currency: "EUR" },
      ])
    }
  })

  it("does not pair same-currency legs with different amounts", () => {
    const collector = collectHistory([])
    pairTransferLegs([makeLeg(2, "A", -10000, "EUR"), makeLeg(3, "B", 20000, "EUR")], collector)
    expect(collector.history.transfers).toEqual([])
    expect(collector.history.entries.map(({ account, amount }) => ({ account, amount }))).toEqual([
      { account: "A", amount: -10000 },
      { account: "B", amount: 20000 },
    ])
  })

  it("does not pair a zero-amount leg with a negative leg in the same currency", () => {
    const collector = collectHistory([])
    pairTransferLegs([makeLeg(2, "A", -10000, "EUR"), makeLeg(3, "B", 0, "EUR")], collector)
    expect(collector.history.transfers).toEqual([])
    expect(collector.history.entries.map(({ account, amount }) => ({ account, amount }))).toEqual([
      { account: "A", amount: -10000 },
      { account: "B", amount: 0 },
    ])
  })

  it("pairs different-currency legs with different amounts", () => {
    const collector = collectHistory([])
    pairTransferLegs([makeLeg(2, "A", -10000, "EUR"), makeLeg(3, "B", 10850, "USD")], collector)
    expect(collector.history.entries).toEqual([])
    expect(collector.history.transfers).toEqual([{
      line: 2,
      date: "2024-03-02",
      description: "",
      tags: [],
      from: "A",
      to: "B",
      amount: 10000,
      currency: "EUR",
      foreignAmount: 10850,
      foreignCurrency: "USD",
    }])
  })

  it("does not pair opposite-sign equal-amount legs on the same account", () => {
    const collector = collectHistory([])
    pairTransferLegs([makeLeg(2, "A", -10000, "EUR"), makeLeg(3, "A", 10000, "EUR")], collector)
    expect(collector.history.transfers).toEqual([])
    expect(collector.history.entries.map(({ account, amount }) => ({ account, amount }))).toEqual([
      { account: "A", amount: -10000 },
      { account: "A", amount: 10000 },
    ])
  })
})
