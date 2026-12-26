import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import {
  collectHistory,
  pairTransferLegs,
  readAmount,
  readAppCsv,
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
    expect(readAmount("1.e7", "EUR").ok).toBe(false)
    expect(readAmount("1,e7", "EUR").ok).toBe(false)
    expect(readAmount("1.E+7", "EUR").ok).toBe(false)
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
      const value of [
        "1.5E7",
        "1.5e7",
        "1E7",
        "1.5E+7",
        "1.5e-7",
        "1.5E\u22127",
        "-1.5e2",
        "1,5E7",
        "1.e7",
        "1,e7",
        "1.E+7",
        "1.e-7",
        "1.E\u22127",
        "-1.e7",
        "1,E+7",
        "1,e-7",
      ]
    ) {
      expect(readMoney(value, "EUR").ok).toBe(false)
    }
  })

  it("still reads amounts beside currency codes containing E", () => {
    expect(readMoney("5.00 EUR", "EUR")).toEqual({ ok: true, value: 500 })
    expect(readMoney("5.EUR", "EUR")).toEqual({ ok: true, value: 500 })
    expect(readMoney("EUR 5.00", "EUR")).toEqual({ ok: true, value: 500 })
    expect(readMoney("5EUR", "EUR")).toEqual({ ok: true, value: 500 })
  })

  it("keeps empty string as zero and refuses a bare Unicode minus", () => {
    expect(readMoney("", "EUR")).toEqual({ ok: true, value: 0 })
    expect(readMoney("\u2212", "EUR").ok).toBe(false)
  })
})

describe("readAppCsv", () => {
  const format = { app: "test", required: ["date", "amount"] }

  it("reports a stray quote in a semicolon-delimited row and still reads the next row", () => {
    const source = `Date;Description;Amount\n2026-01-01;Monitor 27" LG;-100.00\n` +
      `2026-01-02;Coffee;-5.00\n`
    const csv = readAppCsv(source, format, {})
    expect(csv.rowErrors).toEqual([{ line: 2, reason: "csv: malformed" }])
    expect(csv.rows).toHaveLength(1)
    expect(csv.rows[0].line).toBe(3)
    expect(csv.rows[0].cell("description")).toBe("Coffee")
    expect(csv.rows[0].cell("amount")).toBe("-5.00")
  })

  it("detects semicolon after leading blank lines and preserves line numbers", () => {
    const source = "\n\nDate;Amount\n2026-01-01;-5.00\n"
    const csv = readAppCsv(source, format, {})
    expect(csv.rowErrors).toEqual([])
    expect(csv.rows).toHaveLength(1)
    expect(csv.rows[0].line).toBe(4)
    expect(csv.rows[0].cell("date")).toBe("2026-01-01")
    expect(csv.rows[0].cell("amount")).toBe("-5.00")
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

  it("prefers same-currency exact-amount pairs across currencies in all 24 permutations", () => {
    const base: [string, number, string][] = [
      ["C", -5000, "USD"],
      ["A", -10000, "EUR"],
      ["B", 10000, "EUR"],
      ["D", 5000, "USD"],
    ]
    const all = permutations(base)
    expect(all.length).toBe(24)
    for (const order of all) {
      const collector = collectHistory([])
      const legs = order.map(([account, amount, currency], idx) =>
        makeLeg(idx + 2, account, amount, currency)
      )
      pairTransferLegs(legs, collector)
      expect(collector.history.entries).toEqual([])
      expect(
        collector.history.transfers
          .map(({ from, to, amount, currency, foreignAmount, foreignCurrency }) => ({
            from,
            to,
            amount,
            currency,
            foreignAmount,
            foreignCurrency,
          }))
          .sort((l, r) => l.amount - r.amount),
      ).toEqual([
        {
          from: "C",
          to: "D",
          amount: 5000,
          currency: "USD",
          foreignAmount: undefined,
          foreignCurrency: undefined,
        },
        {
          from: "A",
          to: "B",
          amount: 10000,
          currency: "EUR",
          foreignAmount: undefined,
          foreignCurrency: undefined,
        },
      ])
    }
  })

  it("pairs same-currency exact match before leaving an unmatched other-currency leg", () => {
    const cases: [string, number, string][][] = [
      [["C", -5000, "USD"], ["A", -10000, "EUR"], ["B", 10000, "EUR"]],
      [["A", -10000, "EUR"], ["C", -5000, "USD"], ["B", 10000, "EUR"]],
    ]
    for (const order of cases) {
      const collector = collectHistory([])
      const legs = order.map(([account, amount, currency], idx) =>
        makeLeg(idx + 2, account, amount, currency)
      )
      pairTransferLegs(legs, collector)
      expect(
        collector.history.transfers.map((
          { from, to, amount, currency, foreignAmount, foreignCurrency },
        ) => ({ from, to, amount, currency, foreignAmount, foreignCurrency })),
      ).toEqual([{
        from: "A",
        to: "B",
        amount: 10000,
        currency: "EUR",
        foreignAmount: undefined,
        foreignCurrency: undefined,
      }])
      expect(
        collector.history.entries.map(({ account, amount, currency }) => ({
          account,
          amount,
          currency,
        })),
      ).toEqual([{ account: "C", amount: -5000, currency: "USD" }])
    }
  })

  it("pairs same-currency exact match and falls back to cross-currency for remaining legs", () => {
    const collector = collectHistory([])
    pairTransferLegs([
      makeLeg(2, "C", -5000, "USD"),
      makeLeg(3, "B", 10000, "EUR"),
      makeLeg(4, "E", 4500, "GBP"),
      makeLeg(5, "A", -10000, "EUR"),
    ], collector)
    expect(collector.history.entries).toEqual([])
    expect(
      collector.history.transfers
        .map(({ from, to, amount, currency, foreignAmount, foreignCurrency }) => ({
          from,
          to,
          amount,
          currency,
          foreignAmount,
          foreignCurrency,
        }))
        .sort((l, r) => l.amount - r.amount),
    ).toEqual([
      {
        from: "C",
        to: "E",
        amount: 5000,
        currency: "USD",
        foreignAmount: 4500,
        foreignCurrency: "GBP",
      },
      {
        from: "A",
        to: "B",
        amount: 10000,
        currency: "EUR",
        foreignAmount: undefined,
        foreignCurrency: undefined,
      },
    ])
  })

  it("pairs a cross-currency transfer when the receiving leg arrives first", () => {
    const collector = collectHistory([])
    pairTransferLegs([makeLeg(2, "B", 10850, "USD"), makeLeg(3, "A", -10000, "EUR")], collector)
    expect(collector.history.entries).toEqual([])
    expect(collector.history.transfers).toEqual([{
      line: 3,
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

  it("does not pair opposite-sign different-currency legs on the same account", () => {
    const collector = collectHistory([])
    pairTransferLegs([makeLeg(2, "A", -10000, "EUR"), makeLeg(3, "A", 10850, "USD")], collector)
    expect(collector.history.transfers).toEqual([])
    expect(
      collector.history.entries.map(({ account, amount, currency }) => ({
        account,
        amount,
        currency,
      })),
    ).toEqual([
      { account: "A", amount: -10000, currency: "EUR" },
      { account: "A", amount: 10850, currency: "USD" },
    ])
  })

  it("pairs two cross-currency transfers on one key first in first out", () => {
    const collector = collectHistory([])
    pairTransferLegs([
      makeLeg(2, "A", -10000, "EUR"),
      makeLeg(3, "C", -20000, "EUR"),
      makeLeg(4, "B", 10850, "USD"),
      makeLeg(5, "D", 21700, "USD"),
    ], collector)
    expect(collector.history.entries).toEqual([])
    expect(
      collector.history.transfers.map((
        { line, from, to, amount, currency, foreignAmount, foreignCurrency },
      ) => ({ line, from, to, amount, currency, foreignAmount, foreignCurrency })),
    ).toEqual([
      {
        line: 2,
        from: "A",
        to: "B",
        amount: 10000,
        currency: "EUR",
        foreignAmount: 10850,
        foreignCurrency: "USD",
      },
      {
        line: 3,
        from: "C",
        to: "D",
        amount: 20000,
        currency: "EUR",
        foreignAmount: 21700,
        foreignCurrency: "USD",
      },
    ])
  })

  it("pairs 65 same-currency legs of one amount reversed past 64 same-account legs", () => {
    const legs: TransferLeg[] = []
    for (let i = 0; i < 64; i++) legs.push(makeLeg(i + 2, "A", -10000, "EUR"))
    legs.push(makeLeg(66, "B", -10000, "EUR"))
    legs.push(makeLeg(67, "A", 10000, "EUR"))
    for (let i = 0; i < 64; i++) legs.push(makeLeg(i + 68, "C", 10000, "EUR"))

    const collector = collectHistory([])
    pairTransferLegs(legs, collector)

    expect(collector.history.transfers).toHaveLength(65)
    expect(collector.history.entries).toHaveLength(0)
    expect(collector.history.transfers.filter((t) => t.from === "B" && t.to === "A")).toHaveLength(
      1,
    )
    expect(collector.history.transfers.filter((t) => t.from === "A" && t.to === "C")).toHaveLength(
      64,
    )
  })

  it("pairs a same-currency match after 64 unmatched legs of one amount on one account", () => {
    const legs: TransferLeg[] = []
    for (let i = 0; i < 64; i++) legs.push(makeLeg(i + 2, "A", -10000, "EUR"))
    legs.push(makeLeg(66, "B", -10000, "EUR"))
    legs.push(makeLeg(67, "A", 10000, "EUR"))

    const collector = collectHistory([])
    pairTransferLegs(legs, collector)

    expect(collector.history.transfers.map(({ line, from, to, amount, currency }) => ({
      line,
      from,
      to,
      amount,
      currency,
    }))).toEqual([{ line: 66, from: "B", to: "A", amount: 10000, currency: "EUR" }])
    expect(collector.history.entries).toHaveLength(64)
  })

  it("pairs 65 same-currency legs of distinct amounts reversed and after 64 unmatched legs", () => {
    const reversed: TransferLeg[] = []
    for (let i = 0; i < 65; i++) reversed.push(makeLeg(i + 2, "A", -(1000 + i), "EUR"))
    for (let i = 64; i >= 0; i--) reversed.push(makeLeg(132 - i, `B${i}`, 1000 + i, "EUR"))

    const reversedCollector = collectHistory([])
    pairTransferLegs(reversed, reversedCollector)
    expect(reversedCollector.history.transfers).toHaveLength(65)
    expect(reversedCollector.history.entries).toHaveLength(0)
    expect(reversedCollector.history.transfers.every((t) => t.to === `B${t.amount - 1000}`)).toBe(
      true,
    )

    const afterUnmatched: TransferLeg[] = []
    for (let i = 0; i < 64; i++) afterUnmatched.push(makeLeg(i + 2, "A", -(1000 + i), "EUR"))
    afterUnmatched.push(makeLeg(66, "B", -50000, "EUR"))
    afterUnmatched.push(makeLeg(67, "A", 50000, "EUR"))

    const unmatchedCollector = collectHistory([])
    pairTransferLegs(afterUnmatched, unmatchedCollector)
    expect(unmatchedCollector.history.transfers.map(({ line, from, to, amount }) => ({
      line,
      from,
      to,
      amount,
    }))).toEqual([{ line: 66, from: "B", to: "A", amount: 50000 }])
    expect(unmatchedCollector.history.entries).toHaveLength(64)
  })

  it("pairs multiple matches past 64 same-account legs in FIFO order", () => {
    const legs: TransferLeg[] = []
    for (let i = 0; i < 64; i++) legs.push(makeLeg(i + 2, "A", -10000, "EUR"))
    legs.push(makeLeg(66, "B", -10000, "EUR"))
    legs.push(makeLeg(67, "C", -10000, "EUR"))
    legs.push(makeLeg(68, "A", 10000, "EUR"))
    legs.push(makeLeg(69, "A", 10000, "EUR"))
    legs.push(makeLeg(70, "A", 10000, "EUR"))

    const collector = collectHistory([])
    pairTransferLegs(legs, collector)

    expect(collector.history.transfers.map(({ line, from, to }) => ({ line, from, to }))).toEqual([
      { line: 66, from: "B", to: "A" },
      { line: 67, from: "C", to: "A" },
    ])
    expect(collector.history.entries).toHaveLength(65)
    expect(collector.history.entries.at(-1)).toMatchObject({
      line: 70,
      account: "A",
      amount: 10000,
    })
  })

  it("preserves FIFO order across interleaved head and other-account pops", () => {
    const collector = collectHistory([])
    pairTransferLegs([
      makeLeg(2, "A", -10000, "EUR"),
      makeLeg(3, "A", -10000, "EUR"),
      makeLeg(4, "B", -10000, "EUR"),
      makeLeg(5, "C", -10000, "EUR"),
      // `A` pops `B` via the `other` cursor (between the two `A`s and `C`).
      makeLeg(6, "A", 10000, "EUR"),
      // `D` pops the two `A` heads, advancing `next` past the cleared `B` slot to `other`.
      makeLeg(7, "D", 10000, "EUR"),
      makeLeg(8, "D", 10000, "EUR"),
      // A later `E` arrives and a final `A` pops `C`, then `D` pops `E`.
      makeLeg(9, "E", -10000, "EUR"),
      makeLeg(10, "A", 10000, "EUR"),
      makeLeg(11, "D", 10000, "EUR"),
    ], collector)

    expect(collector.history.entries).toEqual([])
    expect(collector.history.transfers.map(({ line, from, to }) => ({ line, from, to }))).toEqual([
      { line: 2, from: "A", to: "D" },
      { line: 3, from: "A", to: "D" },
      { line: 4, from: "B", to: "A" },
      { line: 5, from: "C", to: "A" },
      { line: 9, from: "E", to: "D" },
    ])
  })
})
