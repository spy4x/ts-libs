/**
 * The reader of Wallet by BudgetBakers' records export (web app, Records, Export, CSV). Written from
 * the file's shape; no Wallet code is used.
 *
 * BudgetBakers publishes no column reference. The columns are the header that open-source
 * importers of this file read, `account;category;currency;amount;ref_currency_amount;type;
 * payment_type;note;date;transfer;payee;labels`, quoted in
 * https://github.com/letehaha/moneymatter (packages/shared/src/types/import-export/budget-bakers-wallet-import.ts),
 * https://github.com/nsapundzhiev/budgetbakers-currency-migration (README) and
 * https://github.com/Haizzz/wallet-to-actual (README).
 *
 * @module
 */

import {
  type AppExportOptions,
  collectHistory,
  pairTransferLegs,
  readAmount,
  readAppCsv,
  readDates,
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
const REQUIRED_COLUMNS = ["account", "category", "currency", "amount", "type", "date", "transfer"]

/** The category Wallet puts on both rows of a transfer. It is no category of the household's. */
const TRANSFER_CATEGORY = "transfer, withdraw"

/**
 * Read Wallet by BudgetBakers' records export, separated by `;` (or `,`, when the header holds
 * more commas). Every account is an asset account in the currency of its rows.
 *
 * - `amount` is read as a size; the sign comes from `type`: `Expense` or `Expenses` is money out,
 *   `Income` money in. Another type is a row error. `ref_currency_amount`, the amount in the
 *   user's reference currency, is not read: its currency is not in the file.
 * - Transfers: Wallet writes each transfer twice, `transfer` `true`, once on each account, both
 *   at the same time. Two such rows with the same `date` cell, opposite signs, different accounts
 *   and (when in the same currency) equal amounts become one transfer from the account the money
 *   left, with the received amount as `foreignAmount` when the accounts' currencies differ. A
 *   transfer row without its other half (an account left out of the export) is an entry on its
 *   account.
 * - `description` is the payee, else the note; `notes` the note; `payee` the payee; `tags` the
 *   comma-separated `labels`. The category `Transfer, withdraw` is no category.
 * - Dates may carry a time (`2024-03-01T10:00:00.000Z`, `01/03/2024 10:00`); the date is kept as
 *   written. Short dates are read in `options.dateOrder`, or the order the file's dates tell.
 *
 * Throws a {@link StatementError}: `"too-large"` over `maxBytes` or `maxRows`, `"malformed"` when
 * the header lacks a required column or no date tells day from month. A row that does not read (an
 * unknown type, a bad date, amount or currency, no account) becomes a row error with its line.
 */
export function parseBudgetBakersWallet(
  text: string,
  options: AppExportOptions = {},
): ParsedHistory {
  const csv = readAppCsv(text, format, options)
  const dates = readDates(csv.rows, "date", options.dateOrder)
  const collector = collectHistory(csv.rowErrors)
  const legs: TransferLeg[] = []
  csv.rows.forEach((row, index) => addRow(row, dates[index], collector, legs))
  pairTransferLegs(legs, collector)
  return collector.history
}

/** Read Wallet by BudgetBakers in batches of up to 128 source rows. See {@link TransferScratch}. */
export function readBudgetBakersWalletBatches(
  open: () => AsyncIterable<Uint8Array>,
  scratch: TransferScratch,
  options: AppCsvStreamOptions = {},
): AsyncGenerator<ParsedHistory> {
  return readTransferBatches(open, scratch, options, format, addRow)
}

const format = { app: "Wallet by BudgetBakers", required: REQUIRED_COLUMNS }

const addRow: MapTransferRow = ({ line, cell }, date, collector, legs) => {
  const fail = (reason: string) => collector.history.rowErrors.push({ line, reason })
  const account = cell("account")
  if (!account) return fail("no account")
  if (!date) return fail(`date ${quote(cell("date"))} does not read`)
  const type = cell("type").toLowerCase()
  const sign = type === "income" ? 1 : type === "expense" || type === "expenses" ? -1 : 0
  if (sign === 0) return fail(`unknown type ${quote(cell("type"))}`)
  const currency = cell("currency")
  const read = readAmount(cell("amount"), currency)
  if (!read.ok) return fail(read.error)
  const amount = sign * Math.abs(read.value) || 0

  const payee = cell("payee")
  const note = cell("note")
  const item: HistoryItem = {
    line,
    date,
    description: payee || note,
    tags: tagList(cell("labels")),
  }
  if (note) item.notes = note
  collector.account(account, currency)
  const category = cell("category")
  const transfer = cell("transfer").toLowerCase() === "true"
  if (category && !(transfer && category.toLowerCase() === TRANSFER_CATEGORY)) {
    item.category = category
    collector.category(category)
  }
  if (transfer) {
    legs.push({ item, account, amount, currency, key: cell("date") })
    return
  }
  const entry = { ...item, account, amount, currency }
  collector.history.entries.push(payee ? { ...entry, payee } : entry)
}
