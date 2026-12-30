/**
 * The reader of Zenmoney's transactions export (web app, Export, CSV). Written from the file's
 * shape; no Zenmoney code is used.
 *
 * Zenmoney publishes no column reference. The header, `date;categoryName;payee;comment;
 * outcomeAccountName;outcome;outcomeCurrencyShortTitle;incomeAccountName;income;
 * incomeCurrencyShortTitle;createdDate;changedDate;qrCode`, and the reading of a row with both an
 * outcome and an income on two accounts as a transfer, are the ones
 * https://github.com/DEADover/DzenAnalytics (src/lib/csv.ts), https://github.com/fagci/dsp
 * (help/data.md) and https://interblitz.github.io/BudgetBlitz-Manual/en/build/html/import.html
 * describe.
 *
 * @module
 */

import {
  type AppExportOptions,
  type AppRow,
  collectHistory,
  type HistoryCollector,
  readAmount,
  readAppCsv,
  readDates,
} from "./app-csv.ts"
import { type AppCsvStreamOptions, readAppCsvStream } from "./app-csv-stream.ts"
import type { HistoryItem, HistoryTransfer, ParsedHistory } from "./history.ts"
import { quote } from "./statement.ts"

/** The columns a file must have; without any of them it is refused whole. */
const REQUIRED_COLUMNS = [
  "date",
  "categoryname",
  "payee",
  "comment",
  "outcomeaccountname",
  "outcome",
  "outcomecurrencyshorttitle",
  "incomeaccountname",
  "income",
  "incomecurrencyshorttitle",
]

const format = { app: "Zenmoney", required: REQUIRED_COLUMNS }

/**
 * Read Zenmoney's transactions export, separated by `;` (or `,`, when the header holds more
 * commas). Every account is an asset account in the currency of its rows. A currency short title
 * is read as an ISO 4217 code, as Zenmoney writes them (`RUB`, `USD`).
 *
 * - One row is one operation, and every amount is a size. An outcome alone is money out of the
 *   outcome account, an income alone money into the income account.
 * - A row with an outcome and an income on two different accounts is a transfer: the outcome
 *   leaves `outcomeAccountName` in its currency, the income reaches `incomeAccountName`, kept as
 *   `foreignAmount` when it differs in currency, or in amount, usually because of a lost fee.
 *   On one account in two currencies, both non-zero, it becomes two entries on that account (one
 *   negative outcome, one positive income). On one account in one currency, it is an entry of
 *   income minus outcome. A row with neither is an entry of 0.
 * - `categoryName` is the category as written (`Food / Cafe` for a subcategory), not on a
 *   transfer. `description` is the payee, else the comment; `notes` the comment; `payee` the payee.
 *   `createdDate`, `changedDate` and `qrCode` are not read.
 * - Dates are `YYYY-MM-DD`; short dates are read in `options.dateOrder`, or the order the file's
 *   dates tell.
 *
 * Throws a {@link StatementError}: `"too-large"` over `maxBytes` or `maxRows`, `"malformed"` when
 * the header lacks a required column or no date tells day from month. A row that does not read (a
 * bad date, amount or currency, an amount without its account) becomes a row error with its line.
 */
export function parseZenmoney(text: string, options: AppExportOptions = {}): ParsedHistory {
  const csv = readAppCsv(text, format, options)
  const dates = readDates(csv.rows, "date", options.dateOrder)
  const collector = collectHistory(csv.rowErrors)
  csv.rows.forEach((row, index) => addRow(row, dates[index], collector))
  collector.history.rowErrors.sort((left, right) => left.line - right.line)
  return collector.history
}

/**
 * Read a UTF-8 Zenmoney export in batches of at most 128 source rows (up to 256 entries).
 * Each call to `open` must return the same bytes from the start, in bounded chunks. The reader
 * probes the delimiter, scans dates unless given `dateOrder`, then reopens for mapping.
 * There is no total file or row cap. Each field is limited to 10,000 characters and each
 * record to 1,000 columns. CSV, encoding and source failures and cancellation throw.
 * A single nonempty whitespace-only field counts as a blank line even if quoted.
 * Pass the same signal to the source to interrupt pending reads.
 *
 * Stage each batch and commit only after normal exhaustion. Discard on failure or early exit.
 * Accounts and categories are local to each batch. Merge each by name in first-seen order,
 * clearing an account's currency permanently if absent or different in any batch.
 */
export async function* readZenmoneyBatches(
  open: () => AsyncIterable<Uint8Array>,
  options: AppCsvStreamOptions = {},
): AsyncGenerator<ParsedHistory> {
  let collector = collectHistory([])
  let count = 0
  for await (const { row, date } of readAppCsvStream(open, format, "date", options)) {
    addRow(row, date, collector)
    if (++count === 128) {
      yield collector.history
      options.signal?.throwIfAborted()
      collector = collectHistory([])
      count = 0
    }
  }
  options.signal?.throwIfAborted()
  if (count) yield collector.history
  options.signal?.throwIfAborted()
}

/** Map one operation without splitting a currency conversion between batches. */
function addRow({ line, cell }: AppRow, date: string | null, collector: HistoryCollector) {
  const { history } = collector
  const fail = (reason: string) => history.rowErrors.push({ line, reason })
  if (!date) return fail(`date ${quote(cell("date"))} does not read`)
  const side = (name: "outcome" | "income") => {
    const account = cell(`${name}accountname`)
    const currency = cell(`${name}currencyshorttitle`)
    const text = cell(name)
    if (!account) {
      return text === "" || /^[0.,]+$/.test(text) ? null : `${name} without an account`
    }
    const read = readAmount(text, currency)
    return read.ok ? { account, currency, amount: Math.abs(read.value) } : `${name} ${read.error}`
  }
  const outcome = side("outcome")
  if (typeof outcome === "string") return fail(outcome)
  const income = side("income")
  if (typeof income === "string") return fail(income)
  if (!outcome && !income) return fail("no account")

  const payee = cell("payee")
  const comment = cell("comment")
  const item: HistoryItem = { line, date, description: payee || comment, tags: [] }
  if (comment) item.notes = comment
  if (outcome) collector.account(outcome.account, outcome.currency)
  if (income) collector.account(income.account, income.currency)

  if (outcome?.amount && income?.amount && outcome.account !== income.account) {
    const transfer: HistoryTransfer = {
      ...item,
      from: outcome.account,
      to: income.account,
      amount: outcome.amount,
      currency: outcome.currency,
    }
    if (income.currency !== outcome.currency || income.amount !== outcome.amount) {
      transfer.foreignAmount = income.amount
      transfer.foreignCurrency = income.currency
    }
    history.transfers.push(transfer)
    return
  }
  const category = cell("categoryname")
  if (category) {
    item.category = category
    collector.category(category)
  }
  if (outcome?.amount && income?.amount && outcome.currency !== income.currency) {
    for (
      const [account, amount, currency] of [
        [outcome.account, -outcome.amount, outcome.currency],
        [income.account, income.amount, income.currency],
      ] as const
    ) {
      const entry = { ...item, tags: [], account, amount, currency }
      history.entries.push(payee ? { ...entry, payee } : entry)
    }
    return
  }
  // An income on the row's only account wins; else the outcome side holds the account.
  const own = income?.amount ? income : outcome ?? income
  if (!own) return
  const amount = (income?.account === own.account ? income.amount : 0) -
    (outcome?.account === own.account ? outcome.amount : 0)
  const entry = { ...item, account: own.account, amount: amount || 0, currency: own.currency }
  history.entries.push(payee ? { ...entry, payee } : entry)
}
