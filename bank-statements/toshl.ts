/**
 * The reader of Toshl Finance's entries export (Export, Comma Separated Values). Written from the
 * file's shape; no Toshl code is used.
 *
 * Toshl's help pages (https://toshl.com/blog/financial-data-exports-web-app/,
 * https://toshl.com/blog/frequently-asked-questions-faq/) name the export and say a transfer shows
 * in both the expense and the income list, but list no columns. The header, `Date, Account,
 * Category, Tags, Expense amount, Income amount, Currency, In main currency, Main currency,
 * Description`, is the one https://github.com/Jumpi96/piggy (scripts/toshl_import.py) and
 * https://github.com/otherworld-dev/Budget (ToshlPreset.php, which spells the amounts `Expense`
 * and `Income`) read.
 *
 * @module
 */

import { isCurrencyCode } from "@spy4x/platform/universal/money-core"
import {
  type AppExportOptions,
  collectHistory,
  pairTransferLegs,
  readAppCsv,
  readDates,
  readMoney,
  tagList,
  type TransferLeg,
} from "./app-csv.ts"
import type { AppCsvStreamOptions } from "./app-csv-stream.ts"
import {
  type MapTransferRow,
  readTransferBatches,
  type TransferScratch,
} from "./transfer-batches.ts"
import type { HistoryItem, ParsedHistory } from "./history.ts"
import { quote } from "./statement.ts"

/** The columns a file must have; without any of them it is refused whole. */
const REQUIRED_COLUMNS = [
  "date",
  "account",
  "category",
  "expense amount",
  "income amount",
  "currency",
  "description",
]

/** The other spellings of Toshl's columns. */
const ALIASES = { "expense": "expense amount", "income": "income amount" }

/** The categories Toshl files a transfer's two rows under, lower case. */
const TRANSFER_CATEGORIES = new Set(["transfer", "transaction"])

/**
 * Read Toshl Finance's entries export. Every account is an asset account in the currency of its
 * rows.
 *
 * - The amount is `Income amount` minus `Expense amount`, in `Currency`. Amounts are written in the
 *   user's number format (`1,234.56`, `1.234,56`) and read as YNAB's are: the last mark is the
 *   decimal one when no more digits follow it than the currency has.
 * - Transfers: Toshl writes a transfer as an expense on one account and an income on the other,
 *   under the category `Transfer` (or `Transaction`). Two such rows with the same date, the same
 *   amount in the main currency (and equal amounts when in the same currency), opposite signs and
 *   different accounts become one transfer from the account the money left, with the received
 *   amount as `foreignAmount` when the currencies differ. A row without its other half is an entry
 *   on its account, without a category.
 * - `description` and `notes` are `Description`; `tags` the comma-separated `Tags`.
 * - Dates are in the user's date format; they are read in `options.dateOrder`, or the order the
 *   file's dates tell.
 *
 * Throws a {@link StatementError}: `"too-large"` over `maxBytes` or `maxRows`, `"malformed"` when
 * the header lacks a required column or no date tells day from month. A row that does not read (a
 * bad date, amount or currency, no account) becomes a row error with its line.
 */
export function parseToshl(text: string, options: AppExportOptions = {}): ParsedHistory {
  const csv = readAppCsv(text, format, options)
  const dates = readDates(csv.rows, "date", options.dateOrder)
  const collector = collectHistory(csv.rowErrors)
  const legs: TransferLeg[] = []
  csv.rows.forEach((row, index) => addRow(row, dates[index], collector, legs))
  pairTransferLegs(legs, collector)
  return collector.history
}

/** Read a replayable Toshl export in batches of 128 source rows. See {@link TransferScratch}. */
export function readToshlBatches(
  open: () => AsyncIterable<Uint8Array>,
  scratch: TransferScratch,
  options: AppCsvStreamOptions = {},
): AsyncGenerator<ParsedHistory> {
  return readTransferBatches(open, scratch, options, format, addRow)
}

const format = { app: "Toshl", required: REQUIRED_COLUMNS, aliases: ALIASES, delimiter: "," }

const addRow: MapTransferRow = ({ line, cell }, date, collector, legs) => {
  const fail = (reason: string) => collector.history.rowErrors.push({ line, reason })
  const account = cell("account")
  if (!account) return fail("no account")
  if (!date) return fail(`date ${quote(cell("date"))} does not read`)
  const currency = cell("currency")
  if (!isCurrencyCode(currency)) return fail(`unknown currency ${quote(currency)}`)
  const expense = readMoney(cell("expense amount"), currency)
  if (!expense.ok) return fail(`expense ${expense.error}`)
  const income = readMoney(cell("income amount"), currency)
  if (!income.ok) return fail(`income ${income.error}`)
  // An expense takes money out whatever its sign; an income keeps its own, so a negative one
  // takes money out too.
  const amount = income.value - Math.abs(expense.value)

  const description = cell("description")
  const item: HistoryItem = { line, date, description, tags: tagList(cell("tags")) }
  if (description) item.notes = description
  collector.account(account, currency)
  const category = cell("category")
  if (TRANSFER_CATEGORIES.has(category.toLowerCase())) {
    // Both rows of a transfer are worth the same in the main currency, whatever each one's is.
    const mainCurrency = cell("main currency")
    const main = isCurrencyCode(mainCurrency)
      ? readMoney(cell("in main currency"), mainCurrency)
      : undefined
    const worth = main?.ok ? `${Math.abs(main.value)} ${mainCurrency}` : ""
    legs.push({ item, account, amount, currency, key: `${date}\n${worth}` })
    return
  }
  if (category) {
    item.category = category
    collector.category(category)
  }
  collector.history.entries.push({ ...item, account, amount, currency })
}
