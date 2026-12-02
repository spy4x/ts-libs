import { assertEquals, assertThrows } from "@std/assert"
import { parseCashew } from "./app-exports.ts"
import { StatementError } from "./statement.ts"

/** Cashew's export header, in the order `exportCSV.dart` writes it. */
const HEADER =
  "account,amount,currency,title,note,date,income,type,category name,subcategory name,color,icon,emoji,budget,objective"

function exportOf(...rows: string[]): string {
  return [HEADER, ...rows].join("\r\n") + "\r\n"
}

Deno.test("an expense and an income become signed entries, with subcategories in the category", () => {
  const history = parseCashew(exportOf(
    "Cash,-12.34,EUR,Lunch,with the team,2024-03-01 12:30:00.000,false,null,Dining,Cafe,0xff,cafe.png,,,",
    "Bank,2500.0,EUR,Salary,,2024-03-25 08:00:00.000,true,null,Income,,0xff,money.png,,,",
  ))
  assertEquals(history.rowErrors, [])
  assertEquals(history.entries, [
    {
      line: 2,
      date: "2024-03-01",
      description: "Lunch",
      notes: "with the team",
      tags: [],
      category: "Dining: Cafe",
      account: "Cash",
      amount: -1234,
      currency: "EUR",
    },
    {
      line: 3,
      date: "2024-03-25",
      description: "Salary",
      tags: [],
      category: "Income",
      account: "Bank",
      amount: 250000,
      currency: "EUR",
    },
  ])
  assertEquals(history.accounts, [
    { name: "Cash", kind: "asset", currency: "EUR" },
    { name: "Bank", kind: "asset", currency: "EUR" },
  ])
  assertEquals(history.categories, [{ name: "Dining: Cafe" }, { name: "Income" }])
})

Deno.test("an amount with a double's noise is rounded half away from zero to the currency's decimals", () => {
  const history = parseCashew(exportOf(
    "Cash,-12.340000000000002,EUR,A,,2024-03-01 12:00:00.000,false,null,Food,,,,,,",
    "Cash,33.335,EUR,B,,2024-03-01 12:00:00.000,true,null,Food,,,,,,",
    "Cash,-0.005,EUR,C,,2024-03-01 12:00:00.000,false,null,Food,,,,,,",
    "Yen,1500.0,JPY,D,,2024-03-01 12:00:00.000,true,null,Food,,,,,,",
  ))
  assertEquals(history.entries.map(({ amount }) => amount), [-1234, 3334, -1, 1500])
})

Deno.test("the two balance corrections of a transfer between currencies become one transfer", () => {
  const note = `"Transferred Balance\nBank → Dollars"`
  const history = parseCashew(exportOf(
    `Bank,-100.0,EUR,Bank Transfer Out,${note},2024-03-02 10:00:00.000,false,null,Balance Correction,,,,,,`,
    `Dollars,108.5,USD,Dollars Transfer In,${note},2024-03-02 10:00:01.000,true,null,Balance Correction,,,,,,`,
  ))
  assertEquals(history.rowErrors, [])
  assertEquals(history.entries, [])
  assertEquals(history.categories, [])
  assertEquals(history.transfers, [{
    line: 2,
    date: "2024-03-02",
    description: "Bank Transfer Out",
    notes: "Transferred Balance\nBank → Dollars",
    tags: [],
    from: "Bank",
    to: "Dollars",
    amount: 10000,
    currency: "EUR",
    foreignAmount: 10850,
    foreignCurrency: "USD",
  }])
})

Deno.test("a balance correction that is no transfer stays an entry", () => {
  const history = parseCashew(exportOf(
    `Bank,25.0,EUR,Balance correction,"Updated Total Balance\nBank",2024-03-02 10:00:00.000,true,null,Balance Correction,,,,,,`,
  ))
  assertEquals(history.transfers, [])
  assertEquals(history.entries.map(({ amount, category }) => ({ amount, category })), [
    { amount: 2500, category: "Balance Correction" },
  ])
})

Deno.test("a header that is not Cashew's is refused, naming what is missing", () => {
  const error = assertThrows(
    () => parseCashew("Date,Wallet,Type,Category name,Amount,Currency,Note\n"),
    StatementError,
  )
  assertEquals(error.code, "malformed")
  assertEquals(error.message, "not a Cashew export: no account, title")
})

Deno.test("an amount in exponent form or an unknown currency is a row error", () => {
  const history = parseCashew(exportOf(
    "Cash,1e-7,EUR,A,,2024-03-01 12:00:00.000,true,null,Food,,,,,,",
    "Cash,1.0,ZZZZ,B,,2024-03-01 12:00:00.000,true,null,Food,,,,,,",
  ))
  assertEquals(history.rowErrors, [
    { line: 2, reason: `"1e-7" is not an amount` },
    { line: 3, reason: `unknown currency "ZZZZ"` },
  ])
})
