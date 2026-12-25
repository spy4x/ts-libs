import { assertEquals, assertThrows } from "@std/assert"
import { parseSpendee } from "./app-exports.ts"
import { StatementError } from "./statement.ts"

/** Spendee's transactions header, as its export writes it. */
const HEADER = `Date,Wallet,Type,Category name,Amount,Currency,Note,Labels,Author`

function exportOf(...rows: string[]): string {
  return [HEADER, ...rows].join("\n") + "\n"
}

Deno.test("an expense and an income become signed entries, with wallets, categories and labels", () => {
  const history = parseSpendee(exportOf(
    `2024-03-01T12:00:00+00:00,Cash,Expense,Food & Drink,-12.34,EUR,Lunch,"#work, #lunch",Ann`,
    `2024-03-25T08:00:00+00:00,Bank,Income,Salary,2500,EUR,,,Ann`,
  ))
  assertEquals(history.rowErrors, [])
  assertEquals(history.entries, [
    {
      line: 2,
      date: "2024-03-01",
      description: "Lunch",
      notes: "Lunch",
      tags: ["work", "lunch"],
      category: "Food & Drink",
      account: "Cash",
      amount: -1234,
      currency: "EUR",
    },
    {
      line: 3,
      date: "2024-03-25",
      description: "",
      tags: [],
      category: "Salary",
      account: "Bank",
      amount: 250000,
      currency: "EUR",
    },
  ])
  assertEquals(history.accounts, [
    { name: "Cash", kind: "asset", currency: "EUR" },
    { name: "Bank", kind: "asset", currency: "EUR" },
  ])
  assertEquals(history.categories, [{ name: "Food & Drink" }, { name: "Salary" }])
})

Deno.test("an outgoing and an incoming transfer between currencies become one transfer", () => {
  const history = parseSpendee(exportOf(
    `2024-03-02T10:00:00+00:00,Dollars,Incoming Transfer,Transfer,108.50,USD,,,Ann`,
    `2024-03-02T10:00:00+00:00,Bank,Outgoing Transfer,Transfer,-100,EUR,,,Ann`,
  ))
  assertEquals(history.rowErrors, [])
  assertEquals(history.entries, [])
  assertEquals(history.categories, [])
  assertEquals(history.transfers, [{
    line: 3,
    date: "2024-03-02",
    description: "",
    tags: [],
    from: "Bank",
    to: "Dollars",
    amount: 10000,
    currency: "EUR",
    foreignAmount: 10850,
    foreignCurrency: "USD",
  }])
})

Deno.test("a transfer half whose wallet is in another file is an entry on its wallet", () => {
  const history = parseSpendee(exportOf(
    `2024-03-02T10:00:00+00:00,Bank,Outgoing Transfer,Transfer,-100,EUR,,,Ann`,
  ))
  assertEquals(history.transfers, [])
  assertEquals(history.entries.map(({ account, amount }) => ({ account, amount })), [
    { account: "Bank", amount: -10000 },
  ])
})

Deno.test("same-currency transfer halves with the same Date cell pair by matching amount", () => {
  const history = parseSpendee(exportOf(
    `2024-03-02,A,Outgoing Transfer,Transfer,-100,EUR,,,Ann`,
    `2024-03-02,C,Outgoing Transfer,Transfer,-200,EUR,,,Ann`,
    `2024-03-02,D,Incoming Transfer,Transfer,200,EUR,,,Ann`,
    `2024-03-02,B,Incoming Transfer,Transfer,100,EUR,,,Ann`,
  ))
  assertEquals(history.entries, [])
  assertEquals(
    history.transfers.map(({ from, to, amount, currency }) => ({ from, to, amount, currency })),
    [
      { from: "A", to: "B", amount: 10000, currency: "EUR" },
      { from: "C", to: "D", amount: 20000, currency: "EUR" },
    ],
  )
})

Deno.test("a header that is not Spendee's is refused, naming what is missing", () => {
  const error = assertThrows(
    () => parseSpendee("account;category;currency;amount;type;date;transfer\n"),
    StatementError,
  )
  assertEquals(error.code, "malformed")
  assertEquals(error.message, "not a Spendee export: no wallet, category name")
})

Deno.test("an unknown type, a bad amount or a row without a wallet is a row error", () => {
  const history = parseSpendee(exportOf(
    `2024-03-01T12:00:00+00:00,Cash,Refund,Food,1,EUR,,,`,
    `2024-03-01T12:00:00+00:00,Cash,Expense,Food,lots,EUR,,,`,
    `2024-03-01T12:00:00+00:00,,Expense,Food,1,EUR,,,`,
  ))
  assertEquals(history.rowErrors, [
    { line: 2, reason: `unknown type "Refund"` },
    { line: 3, reason: `"lots" is not an amount` },
    { line: 4, reason: "no wallet" },
  ])
})
