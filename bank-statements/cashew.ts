/**
 * The reader of Cashew's transactions export (Settings, Export CSV). Written from the file's shape;
 * no Cashew code is used.
 *
 * Cashew is open source, and its source is the reference: the columns and how each is written are
 * in https://github.com/jameskokoska/Cashew/blob/main/budget/lib/widgets/exportCSV.dart, and how a
 * transfer is written in `transferBalance` of
 * https://github.com/jameskokoska/Cashew/blob/main/budget/lib/pages/addWalletPage.dart.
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
const REQUIRED_COLUMNS = ["account", "amount", "currency", "title", "note", "date", "category name"]

/**
 * Read Cashew's transactions export. Every account is an asset account in its currency.
 *
 * - `amount` is signed: negative is money out. Cashew stores amounts as floating-point numbers and
 *   writes them as Dart prints a double (`-12.5`, `100.0`, `33.333333333333336`), so an amount is
 *   rounded half away from zero to the currency's decimals, on its digits.
 * - Transfers: Cashew writes a transfer as two balance corrections, one on each account, a second
 *   apart, both with the note `Transferred Balance` and a line `From → To` (`←` when reversed),
 *   in the app's language. Rows whose note holds that arrow line pair when they have the same note,
 *   the same date, opposite signs, different accounts and (when in the same currency) equal
 *   amounts: one transfer from the account the money left, with the received amount as
 *   `foreignAmount` when the currencies differ. Such a row without its other half is an entry on
 *   its account, without a category.
 * - The category is `category name`, or `category name: subcategory name` with a subcategory.
 *   `description` is `title`; `notes` is `note`. `income` repeats the sign; `type` (upcoming,
 *   subscription, repetitive, lent, borrowed), `budget`, `objective` and the category's colour,
 *   icon and emoji are not read.
 * - `date` is Dart's `2024-03-01 14:05:00.000`, the device's local time; the date is kept as
 *   written.
 *
 * Throws a {@link StatementError}: `"too-large"` over `maxBytes` or `maxRows`, `"malformed"` when
 * the header lacks a required column or no date tells day from month. A row that does not read (a
 * bad date, amount or currency, no account) becomes a row error with its line.
 */
export function parseCashew(text: string, options: AppExportOptions = {}): ParsedHistory {
  const csv = readAppCsv(text, format, options)
  const dates = readDates(csv.rows, "date", options.dateOrder)
  const collector = collectHistory(csv.rowErrors)
  const legs: TransferLeg[] = []
  csv.rows.forEach((row, index) => addRow(row, dates[index], collector, legs))
  pairTransferLegs(legs, collector)
  return collector.history
}

/** Read a replayable Cashew export in batches of 128 source rows. See {@link TransferScratch}. */
export function readCashewBatches(
  open: () => AsyncIterable<Uint8Array>,
  scratch: TransferScratch,
  options: AppCsvStreamOptions = {},
): AsyncGenerator<ParsedHistory> {
  return readTransferBatches(open, scratch, options, format, addRow)
}

const format = { app: "Cashew", required: REQUIRED_COLUMNS, delimiter: "," }

const addRow: MapTransferRow = ({ line, cell }, date, collector, legs) => {
  const fail = (reason: string) => collector.history.rowErrors.push({ line, reason })
  const account = cell("account")
  if (!account) return fail("no account")
  if (!date) return fail(`date ${quote(cell("date"))} does not read`)
  const currency = cell("currency")
  const amount = readAmount(cell("amount"), currency)
  if (!amount.ok) return fail(amount.error)

  const note = cell("note")
  const item: HistoryItem = { line, date, description: cell("title"), tags: [] }
  if (note) item.notes = note
  collector.account(account, currency)
  if (isTransferNote(note)) {
    legs.push({ item, account, amount: amount.value, currency, key: `${date}\n${note}` })
    return
  }
  const parent = cell("category name")
  const sub = cell("subcategory name")
  const category = parent && sub ? `${parent}: ${sub}` : parent
  if (category) {
    item.category = category
    collector.category(category)
  }
  collector.history.entries.push({ ...item, account, amount: amount.value, currency })
}

/** Whether a note is Cashew's transfer note: a first line, then `From → To` or `From ← To`. */
function isTransferNote(note: string): boolean {
  const lines = note.split(/\r?\n/)
  return lines.length === 2 && (lines[1].includes(" → ") || lines[1].includes(" ← "))
}
