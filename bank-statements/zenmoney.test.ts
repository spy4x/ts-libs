import { assertEquals, assertThrows } from "@std/assert"
import { parseZenmoney } from "./app-exports.ts"
import { StatementError } from "./statement.ts"

/** Zenmoney's export header, as importers of the file read it. */
const HEADER =
  "date;categoryName;payee;comment;outcomeAccountName;outcome;outcomeCurrencyShortTitle;" +
  "incomeAccountName;income;incomeCurrencyShortTitle;createdDate;changedDate;qrCode"

function exportOf(...rows: string[]): string {
  return [HEADER, ...rows].join("\n") + "\n"
}

Deno.test("an outcome and an income become signed entries, with accounts and categories", () => {
  const history = parseZenmoney(exportOf(
    "2024-03-01;Food / Cafe;Cafe;with the team;Card;12,34;EUR;Card;0;EUR;2024-03-01 12:00:00;;",
    "2024-03-25;Salary;Employer;;;;;Bank;2500;EUR;;;",
  ))
  assertEquals(history.rowErrors, [])
  assertEquals(history.entries, [
    {
      line: 2,
      date: "2024-03-01",
      description: "Cafe",
      notes: "with the team",
      tags: [],
      category: "Food / Cafe",
      account: "Card",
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
    { name: "Card", kind: "asset", currency: "EUR" },
    { name: "Bank", kind: "asset", currency: "EUR" },
  ])
  assertEquals(history.categories, [{ name: "Food / Cafe" }, { name: "Salary" }])
})

Deno.test("a row with an outcome and an income on two accounts in two currencies is one transfer", () => {
  const history = parseZenmoney(exportOf(
    "2024-03-02;;;exchange;Bank;100;EUR;Dollars;108.5;USD;;;",
  ))
  assertEquals(history.rowErrors, [])
  assertEquals(history.entries, [])
  assertEquals(history.categories, [])
  assertEquals(history.transfers, [{
    line: 2,
    date: "2024-03-02",
    description: "exchange",
    notes: "exchange",
    tags: [],
    from: "Bank",
    to: "Dollars",
    amount: 10000,
    currency: "EUR",
    foreignAmount: 10850,
    foreignCurrency: "USD",
  }])
  assertEquals(history.accounts.map(({ name, currency }) => ({ name, currency })), [
    { name: "Bank", currency: "EUR" },
    { name: "Dollars", currency: "USD" },
  ])
})

Deno.test("a transfer that lost a fee keeps the received amount, in the same currency", () => {
  const history = parseZenmoney(exportOf(
    "2024-03-02;;;;Card;1010;RUB;Savings;1000;RUB;;;",
    "2024-03-03;;;;Card;500;RUB;Savings;500;RUB;;;",
  ))
  assertEquals(history.rowErrors, [])
  assertEquals(
    history.transfers.map(({ amount, currency, foreignAmount, foreignCurrency }) => ({
      amount,
      currency,
      foreignAmount,
      foreignCurrency,
    })),
    [
      { amount: 101000, currency: "RUB", foreignAmount: 100000, foreignCurrency: "RUB" },
      { amount: 50000, currency: "RUB", foreignAmount: undefined, foreignCurrency: undefined },
    ],
  )
})

Deno.test("a same-account two-currency row becomes two entries", () => {
  const history = parseZenmoney(exportOf(
    "2024-03-02;Exchange;Bank;swap;Card;100;USD;Card;9000;RUB;;;",
  ))
  assertEquals(history.rowErrors, [])
  assertEquals(history.transfers, [])
  assertEquals(history.categories, [{ name: "Exchange" }])
  assertEquals(history.entries, [
    {
      line: 2,
      date: "2024-03-02",
      description: "Bank",
      notes: "swap",
      tags: [],
      category: "Exchange",
      account: "Card",
      amount: -10000,
      currency: "USD",
      payee: "Bank",
    },
    {
      line: 2,
      date: "2024-03-02",
      description: "Bank",
      notes: "swap",
      tags: [],
      category: "Exchange",
      account: "Card",
      amount: 900000,
      currency: "RUB",
      payee: "Bank",
    },
  ])
  assertEquals(history.accounts, [{ name: "Card", kind: "asset" }])
})

Deno.test("a same-account one-currency row nets into one entry", () => {
  const history = parseZenmoney(exportOf(
    "2024-03-02;Food;Shop;net;Card;100;EUR;Card;25;EUR;;;",
  ))
  assertEquals(history.rowErrors, [])
  assertEquals(history.transfers, [])
  assertEquals(
    history.entries.map(({ account, amount, currency }) => ({ account, amount, currency })),
    [
      { account: "Card", amount: -7500, currency: "EUR" },
    ],
  )
})

Deno.test("a same-account two-currency row with one zero keeps the other", () => {
  const history = parseZenmoney(exportOf(
    "2024-03-02;Food;Shop;;Card;50;USD;Card;0;RUB;;;",
  ))
  assertEquals(history.rowErrors, [])
  assertEquals(history.transfers, [])
  assertEquals(
    history.entries.map(({ account, amount, currency }) => ({ account, amount, currency })),
    [
      { account: "Card", amount: -5000, currency: "USD" },
    ],
  )
})

Deno.test("a comma-separated export reads the same", () => {
  const history = parseZenmoney([
    HEADER.replaceAll(";", ","),
    `2024-03-01,Food,Cafe,,Card,"12,34",EUR,,,,,,`,
  ].join("\n"))
  assertEquals(history.rowErrors, [])
  assertEquals(history.entries.map(({ amount }) => amount), [-1234])
})

Deno.test("a header that is not Zenmoney's is refused, naming what is missing", () => {
  const error = assertThrows(
    () => parseZenmoney("date;payee;comment;outcome;income\n"),
    StatementError,
  )
  assertEquals(error.code, "malformed")
  assertEquals(
    error.message,
    "not a Zenmoney export: no categoryname, outcomeaccountname, outcomecurrencyshorttitle, " +
      "incomeaccountname, incomecurrencyshorttitle",
  )
})

Deno.test("an amount without its account, a bad date or a bad amount is a row error", () => {
  const history = parseZenmoney(exportOf(
    "2024-03-01;Food;;;;5;EUR;;;;;;",
    "2024-13-01;Food;;;Card;5;EUR;;;;;;",
    "2024-03-01;Food;;;Card;five;EUR;;;;;;",
    "2024-03-01;Food;;;;;;;;;;;",
  ))
  assertEquals(history.rowErrors, [
    { line: 2, reason: "outcome without an account" },
    { line: 3, reason: `date "2024-13-01" does not read` },
    { line: 4, reason: `outcome "five" is not an amount` },
    { line: 5, reason: "no account" },
  ])
})
