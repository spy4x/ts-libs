import { assertEquals, assertThrows } from "@std/assert"
import { parseToshl } from "./app-exports.ts"
import { StatementError } from "./statement.ts"

/** Toshl's entries header, as importers of its export read it. */
const HEADER =
  `"Date","Account","Category","Tags","Expense amount","Income amount","Currency","In main currency","Main currency","Description"`

function exportOf(...rows: string[]): string {
  return [HEADER, ...rows].join("\n") + "\n"
}

Deno.test("an expense and an income become signed entries, in the user's number and date format", () => {
  const history = parseToshl(exportOf(
    `"25.03.2024","Bank","Salary","","0,00","2.500,00","EUR","2.500,00","EUR","March pay"`,
    `"01.03.2024","Cash","Food","work, lunch","12,34","0,00","EUR","12,34","EUR","Lunch"`,
  ))
  assertEquals(history.rowErrors, [])
  assertEquals(history.entries, [
    {
      line: 2,
      date: "2024-03-25",
      description: "March pay",
      notes: "March pay",
      tags: [],
      category: "Salary",
      account: "Bank",
      amount: 250000,
      currency: "EUR",
    },
    {
      line: 3,
      date: "2024-03-01",
      description: "Lunch",
      notes: "Lunch",
      tags: ["work", "lunch"],
      category: "Food",
      account: "Cash",
      amount: -1234,
      currency: "EUR",
    },
  ])
  assertEquals(history.accounts, [
    { name: "Bank", kind: "asset", currency: "EUR" },
    { name: "Cash", kind: "asset", currency: "EUR" },
  ])
  assertEquals(history.categories, [{ name: "Salary" }, { name: "Food" }])
})

Deno.test("a transfer's expense and income between currencies become one transfer", () => {
  const history = parseToshl(exportOf(
    `"03/02/2024","Bank","Transfer","","100.00","0.00","EUR","100.00","EUR",""`,
    `"03/02/2024","Dollars","Transfer","","0.00","108.50","USD","100.00","EUR",""`,
    `"03/15/2024","Cash","Food","","1.00","0.00","EUR","1.00","EUR",""`,
  ))
  assertEquals(history.rowErrors, [])
  assertEquals(history.transfers, [{
    line: 2,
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
  assertEquals(history.categories, [{ name: "Food" }])
})

Deno.test("transfer rows pair only when they are worth the same in the main currency", () => {
  const history = parseToshl(exportOf(
    `"2024-03-02","Bank","Transfer","","100.00","0.00","EUR","100.00","EUR",""`,
    `"2024-03-02","Cash","Transfer","","0.00","90.00","EUR","90.00","EUR",""`,
  ))
  assertEquals(history.transfers, [])
  assertEquals(
    history.entries.map(({ account, amount, category }) => ({ account, amount, category })),
    [
      { account: "Bank", amount: -10000, category: undefined },
      { account: "Cash", amount: 9000, category: undefined },
    ],
  )
})

Deno.test("same-currency transfers pair by amount when main currency is empty", () => {
  const history = parseToshl(exportOf(
    `"2024-03-02","A","Transfer","","100.00","0.00","EUR","","",""`,
    `"2024-03-02","C","Transfer","","200.00","0.00","EUR","","",""`,
    `"2024-03-02","D","Transfer","","0.00","200.00","EUR","","",""`,
    `"2024-03-02","B","Transfer","","0.00","100.00","EUR","","",""`,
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

Deno.test("the short column names Expense and Income read too", () => {
  const history = parseToshl([
    `Date,Account,Category,Tags,Expense,Income,Currency,In Main Currency,Main Currency,Description`,
    `2024-03-01,Cash,Food,,5,0,JPY,5,JPY,Tea`,
  ].join("\n"))
  assertEquals(history.entries.map(({ amount, currency }) => ({ amount, currency })), [
    { amount: -5, currency: "JPY" },
  ])
})

Deno.test("a negative income, such as a refund taken back, takes money out", () => {
  const history = parseToshl(exportOf(
    `"2024-03-01","Bank","Salary","","0.00","-10.00","EUR","-10.00","EUR","Reversed"`,
    `"2024-03-02","Cash","Food","","-10.00","0.00","EUR","10.00","EUR","Lunch"`,
  ))
  assertEquals(history.rowErrors, [])
  assertEquals(history.entries.map((entry) => entry.amount), [-1000, -1000])
})

Deno.test("a header that is not Toshl's is refused, naming what is missing", () => {
  const error = assertThrows(() => parseToshl("Date,Wallet,Type,Amount,Currency\n"), StatementError)
  assertEquals(error.code, "malformed")
  assertEquals(
    error.message,
    "not a Toshl export: no account, category, expense amount, income amount, description",
  )
})

Deno.test("dates that never tell day from month are refused unless dateOrder is passed", () => {
  const file = exportOf(`"03/02/2024","Cash","Food","","1.00","0.00","EUR","1.00","EUR",""`)
  assertEquals(assertThrows(() => parseToshl(file), StatementError).code, "malformed")
  assertEquals(parseToshl(file, { dateOrder: "dmy" }).entries[0].date, "2024-02-03")
})

Deno.test("a bad currency or amount is a row error with its line", () => {
  const history = parseToshl(exportOf(
    `"2024-03-01","Cash","Food","","1.00","0.00","Euro","1.00","EUR",""`,
    `"2024-03-01","Cash","Food","","one","0.00","EUR","1.00","EUR",""`,
  ))
  assertEquals(history.rowErrors, [
    { line: 2, reason: `unknown currency "Euro"` },
    { line: 3, reason: `expense "one" is not an amount` },
  ])
})
