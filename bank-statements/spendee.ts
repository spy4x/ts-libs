/**
 * The reader of Spendee's transactions export (mobile app, Settings, Export, CSV), one file per
 * wallet or one for all of them. Written from the file's shape; no Spendee code is used.
 *
 * Spendee's help page (https://medium.com/spendee/export-your-data-from-spendee-76b32804e8f1)
 * names the export but not its columns. The header, `Date,Wallet,Type,Category name,Amount,
 * Currency,Note,Labels,Author`, and the types `Expense`, `Income`, `Outgoing Transfer` and
 * `Incoming Transfer` are the ones https://github.com/wendyliga/firefly-iii-spendee-import
 * (compose.py) reads.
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
const REQUIRED_COLUMNS = ["date", "wallet", "type", "category name", "amount", "currency"]

/** Each type by the sign it gives the amount, and whether the row is half of a transfer. */
const TYPES: Record<string, { sign: 1 | -1; transfer: boolean }> = {
  "expense": { sign: -1, transfer: false },
  "income": { sign: 1, transfer: false },
  "outgoing transfer": { sign: -1, transfer: true },
  "incoming transfer": { sign: 1, transfer: true },
}

/**
 * Read Spendee's transactions export. Every wallet is an asset account in the currency of its rows.
 *
 * - `Amount` is read as a size; the sign comes from `Type`: `Expense` and `Outgoing Transfer` are
 *   money out, `Income` and `Incoming Transfer` money in. Another type is a row error.
 * - Transfers: an `Outgoing Transfer` and an `Incoming Transfer` with the same `Date` cell (Spendee
 *   writes one time for both halves) on different wallets, and equal amounts when in the same
 *   currency, become one transfer from the outgoing wallet, with the received amount as
 *   `foreignAmount` when the currencies differ. A half without the other (its wallet exported to
 *   another file) is an entry on its wallet.
 * - `description` and `notes` are the note; `tags` the comma-separated labels without a leading
 *   `#`; `Category name` the category, except on a transfer's halves: moving money is no spending.
 *   `Author` is not read.
 * - The date of `Date` is kept as written, never shifted by its offset.
 *
 * Throws a {@link StatementError}: `"too-large"` over `maxBytes` or `maxRows`, `"malformed"` when
 * the header lacks a required column or no date tells day from month. A row that does not read (an
 * unknown type, a bad date, amount or currency, no wallet) becomes a row error with its line.
 */
export function parseSpendee(text: string, options: AppExportOptions = {}): ParsedHistory {
  const csv = readAppCsv(text, format, options)
  const dates = readDates(csv.rows, "date", options.dateOrder)
  const collector = collectHistory(csv.rowErrors)
  const legs: TransferLeg[] = []
  csv.rows.forEach((row, index) => addRow(row, dates[index], collector, legs))
  pairTransferLegs(legs, collector)
  return collector.history
}

/** Read a replayable Spendee export in batches of 128 source rows. See {@link TransferScratch}. */
export function readSpendeeBatches(
  open: () => AsyncIterable<Uint8Array>,
  scratch: TransferScratch,
  options: AppCsvStreamOptions = {},
): AsyncGenerator<ParsedHistory> {
  return readTransferBatches(open, scratch, options, format, addRow)
}

const format = { app: "Spendee", required: REQUIRED_COLUMNS }

const addRow: MapTransferRow = ({ line, cell }, date, collector, legs) => {
  const fail = (reason: string) => collector.history.rowErrors.push({ line, reason })
  const account = cell("wallet")
  if (!account) return fail("no wallet")
  if (!date) return fail(`date ${quote(cell("date"))} does not read`)
  const typeName = cell("type").toLowerCase()
  if (!Object.hasOwn(TYPES, typeName)) return fail(`unknown type ${quote(cell("type"))}`)
  const type = TYPES[typeName]
  const currency = cell("currency")
  const read = readAmount(cell("amount"), currency)
  if (!read.ok) return fail(read.error)
  const amount = type.sign * Math.abs(read.value) || 0

  const note = cell("note")
  const tags = cell("labels").split(",")
    .map((label) => label.trim().replace(/^#/, ""))
    .filter((label) => label !== "")
  const item: HistoryItem = { line, date, description: note, tags }
  if (note) item.notes = note
  const category = cell("category name")
  if (category && !type.transfer) {
    item.category = category
    collector.category(category)
  }
  collector.account(account, currency)
  if (type.transfer) legs.push({ item, account, amount, currency, key: cell("date") })
  else collector.history.entries.push({ ...item, account, amount, currency })
}
