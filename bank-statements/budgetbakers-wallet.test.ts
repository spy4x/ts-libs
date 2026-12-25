import { assertEquals, assertThrows } from "@std/assert"
import { parseBudgetBakersWallet } from "./app-exports.ts"
import { StatementError } from "./statement.ts"

/** Wallet's records header, as importers of the export quote it. */
const HEADER =
  "account;category;currency;amount;ref_currency_amount;type;payment_type;note;date;transfer;payee;labels"

/** A synthetic export: the header, then the rows, separated by `;`. */
function exportOf(...rows: string[]): string {
  return [HEADER, ...rows].join("\n") + "\n"
}

Deno.test("an expense and an income become signed entries, with accounts and categories", () => {
  const history = parseBudgetBakersWallet(exportOf(
    "Cash;Food;EUR;12.34;12.34;Expenses;CASH;Lunch;2024-03-01T12:00:00.000Z;false;Cafe;work, lunch",
    "Bank;Salary;EUR;2500;2500;Income;TRANSFER;;2024-03-25T08:00:00.000Z;false;Employer;",
  ))
  assertEquals(history.rowErrors, [])
  assertEquals(history.entries, [
    {
      line: 2,
      date: "2024-03-01",
      description: "Cafe",
      notes: "Lunch",
      tags: ["work", "lunch"],
      category: "Food",
      account: "Cash",
      amount: -1234,
      currency: "EUR",
      payee: "Cafe",
    },
    {
      line: 3,
      date: "2024-03-25",
      description: "Employer",
      tags: [],
      category: "Salary",
      account: "Bank",
      amount: 250000,
      currency: "EUR",
      payee: "Employer",
    },
  ])
  assertEquals(history.accounts, [
    { name: "Cash", kind: "asset", currency: "EUR" },
    { name: "Bank", kind: "asset", currency: "EUR" },
  ])
  assertEquals(history.categories, [{ name: "Food" }, { name: "Salary" }])
  assertEquals(history.transfers, [])
})

Deno.test("the sign comes from the type, whatever the amount's own sign", () => {
  const history = parseBudgetBakersWallet(exportOf(
    "Cash;Food;EUR;-5.00;-5.00;Expense;CASH;;2024-03-01;false;;",
    "Cash;Gift;EUR;-7.00;-7.00;Income;CASH;;2024-03-01;false;;",
  ))
  assertEquals(history.entries.map(({ amount }) => amount), [-500, 700])
})

Deno.test("the two rows of a transfer between currencies become one transfer, the received amount foreign", () => {
  const history = parseBudgetBakersWallet(exportOf(
    "Bank;Transfer, withdraw;EUR;100.00;100.00;Expenses;TRANSFER;Savings;2024-03-02T10:00:00.000Z;true;;",
    "Dollars;Transfer, withdraw;USD;108.50;100.00;Income;TRANSFER;Savings;2024-03-02T10:00:00.000Z;true;;",
  ))
  assertEquals(history.rowErrors, [])
  assertEquals(history.entries, [])
  assertEquals(history.categories, [])
  assertEquals(history.transfers, [{
    line: 2,
    date: "2024-03-02",
    description: "Savings",
    notes: "Savings",
    tags: [],
    from: "Bank",
    to: "Dollars",
    amount: 10000,
    currency: "EUR",
    foreignAmount: 10850,
    foreignCurrency: "USD",
  }])
})

Deno.test("transfer rows pair only at the same time, and a lone one is an entry", () => {
  const history = parseBudgetBakersWallet(exportOf(
    "Bank;Transfer, withdraw;EUR;50;50;Expenses;TRANSFER;;2024-03-02T10:00:00.000Z;true;;",
    "Cash;Transfer, withdraw;EUR;50;50;Income;TRANSFER;;2024-03-02T11:00:00.000Z;true;;",
  ))
  assertEquals(history.transfers, [])
  assertEquals(history.entries.map(({ account, amount }) => ({ account, amount })), [
    { account: "Bank", amount: -5000 },
    { account: "Cash", amount: 5000 },
  ])
})

Deno.test("same-currency transfer rows at the same date pair by matching amount", () => {
  const history = parseBudgetBakersWallet(exportOf(
    "A;Transfer, withdraw;EUR;100;100;Expenses;TRANSFER;;2024-03-02;true;;",
    "C;Transfer, withdraw;EUR;200;200;Expenses;TRANSFER;;2024-03-02;true;;",
    "D;Transfer, withdraw;EUR;200;200;Income;TRANSFER;;2024-03-02;true;;",
    "B;Transfer, withdraw;EUR;100;100;Income;TRANSFER;;2024-03-02;true;;",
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

Deno.test("same-currency transfer halves with different amounts stay entries", () => {
  const history = parseBudgetBakersWallet(exportOf(
    "A;Transfer, withdraw;EUR;100;100;Expenses;TRANSFER;;2024-03-02;true;;",
    "B;Transfer, withdraw;EUR;200;200;Income;TRANSFER;;2024-03-02;true;;",
  ))
  assertEquals(history.transfers, [])
  assertEquals(history.entries.map(({ account, amount }) => ({ account, amount })), [
    { account: "A", amount: -10000 },
    { account: "B", amount: 20000 },
  ])
})

Deno.test("a header that is not Wallet's is refused, naming what is missing", () => {
  const error = assertThrows(
    () => parseBudgetBakersWallet("Date,Wallet,Type,Category name,Amount,Currency\n"),
    StatementError,
  )
  assertEquals(error.code, "malformed")
  assertEquals(
    error.message,
    "not a Wallet by BudgetBakers export: no account, category, transfer",
  )
})

Deno.test("a bad row becomes a row error with its line, and the other rows still read", () => {
  const history = parseBudgetBakersWallet(exportOf(
    "Cash;Food;EUR;1;1;Refund;CASH;;2024-03-01;false;;",
    "Cash;Food;XXX1;1;1;Expenses;CASH;;2024-03-01;false;;",
    ";Food;EUR;1;1;Expenses;CASH;;2024-03-01;false;;",
    "Cash;Food;EUR;1;1;Expenses;CASH;;2024-02-30;false;;",
    "Cash;Food;EUR;1;1;Expenses;CASH;;2024-03-01;false;;",
  ))
  assertEquals(history.rowErrors, [
    { line: 2, reason: `unknown type "Refund"` },
    { line: 3, reason: `unknown currency "XXX1"` },
    { line: 4, reason: "no account" },
    { line: 5, reason: `date "2024-02-30" does not read` },
  ])
  assertEquals(history.entries.map(({ line }) => line), [6])
})

Deno.test("short day-first dates are read in the order the file tells", () => {
  const history = parseBudgetBakersWallet(exportOf(
    "Cash;Food;EUR;1;1;Expenses;CASH;;25/03/2024 10:00;false;;",
    "Cash;Food;EUR;1;1;Expenses;CASH;;01/04/2024 10:00;false;;",
  ))
  assertEquals(history.entries.map(({ date }) => date), ["2024-03-25", "2024-04-01"])
})

Deno.test("a cell over 10,000 characters is a row error", () => {
  const note = "x".repeat(10_001)
  const history = parseBudgetBakersWallet(
    exportOf(`Cash;Food;EUR;1;1;Expenses;CASH;${note};2024-03-01;false;;`),
  )
  assertEquals(history.entries, [])
  assertEquals(history.rowErrors.length, 1)
  assertEquals(history.rowErrors[0].line, 2)
})

Deno.test("a file over maxBytes or maxRows is refused whole", () => {
  const file = exportOf("Cash;Food;EUR;1;1;Expenses;CASH;;2024-03-01;false;;")
  const big = assertThrows(() => parseBudgetBakersWallet(file, { maxBytes: 100 }), StatementError)
  assertEquals(big.code, "too-large")
  const many = assertThrows(
    () => parseBudgetBakersWallet(exportOf("a", "b", "c"), { maxRows: 2 }),
    StatementError,
  )
  assertEquals(many.code, "too-large")
})
