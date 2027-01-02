/**
 * The reader of Firefly III's transactions export (`Export data`, `export_transactions.csv`).
 * Written from the file's documented shape; no Firefly III code is used.
 *
 * @module
 */

import { parseCsv, readCsvStream } from "@spy4x/platform/universal/csv"
import type {
  HistoryAccount,
  HistoryAccountKind,
  HistoryEntry,
  HistoryEntryKind,
  HistoryItem,
  HistoryTransfer,
  ParsedHistory,
} from "./history.ts"
import { csvRecords } from "./profile.ts"
import {
  checkRowCount,
  checkTextSize,
  quote,
  readDecimal,
  readIsoDate,
  type RowError,
  StatementError,
  type StatementLimits,
} from "./statement.ts"

/** The columns a file must have; without any of them it is refused whole. */
const REQUIRED_COLUMNS = [
  "type",
  "amount",
  "currency_code",
  "date",
  "source_name",
  "destination_name",
  "description",
] as const

/** Firefly III's account types, by the kind they map to. A type not listed is `"other"`. */
const ACCOUNT_KINDS: Record<string, HistoryAccountKind> = {
  "asset account": "asset",
  "default account": "asset",
  "expense account": "expense",
  "beneficiary account": "expense",
  "revenue account": "revenue",
  "loan": "liability",
  "debt": "liability",
  "mortgage": "liability",
  "credit card": "liability",
}

/** Accounts Firefly III makes to balance its books. They hold no money and are left out. */
const BOOKKEEPING_ACCOUNTS = new Set([
  "initial balance account",
  "reconciliation account",
  "liability credit account",
])

/** Transaction types that set a balance on one account against a bookkeeping account. */
const BALANCE_TYPES = new Set(["opening balance", "reconciliation", "liability credit"])

/** What League CSV's formula escape puts a `'` before: `=`, `-`, `+`, `@`, tab and carriage return. */
const ESCAPED_LEADS = "=-+@\t\r"

/** `cell` without the `'` Firefly III puts before a cell that starts like a spreadsheet formula. */
function unescapeCell(cell: string): string {
  return cell.length > 1 && cell[0] === "'" && ESCAPED_LEADS.includes(cell[1])
    ? cell.slice(1)
    : cell
}

/** The kind a Firefly III account type maps to, or `"other"` when unlisted. */
function accountKind(type: string): HistoryAccountKind {
  return Object.hasOwn(ACCOUNT_KINDS, type) ? ACCOUNT_KINDS[type] : "other"
}

/**
 * Read Firefly III's transactions export. The header may list the columns in any order and may
 * carry extra ones. Withdrawals become entries on their source account, deposits entries on their
 * destination account, transfers become transfers, withdrawals to a liability and deposits from a
 * liability between asset or liability accounts become transfers, and opening balances,
 * reconciliations and liability credits become entries on the real account, signed as that account
 * sees them; opening balances and liability credits carry `kind: "opening-balance"` and
 * reconciliations carry `kind: "adjustment"`. Each split is its own entry; the rows of a split
 * share `groupId`. Dates are the local date as written, never shifted by the offset.
 *
 * Throws a {@link StatementError}: `"too-large"` over `maxBytes` or `maxRows`, `"malformed"` when
 * the header lacks a required column. A row that does not read (an unknown type, a bad date,
 * amount or currency, a missing account) becomes a row error with its line.
 */
export function parseFireflyIii(text: string, limits: StatementLimits = {}): ParsedHistory {
  checkTextSize(text, limits.maxBytes)
  const records = csvRecords(text)
  if (records.length === 0) throw new StatementError("malformed", "the file has no header")
  checkRowCount(records.length - 1, limits.maxRows)

  const header = parseCsv(records[0].text)
  if (!header.ok) {
    throw new StatementError("malformed", `the header does not read: ${header.error.type}`)
  }
  const batch = historyBatch(headerColumns(header.value[0] ?? []))
  for (const record of records.slice(1)) {
    const parsed = parseCsv(record.text)
    if (!parsed.ok) {
      batch.history.rowErrors.push({ line: record.line, reason: `csv: ${parsed.error.type}` })
      continue
    }
    batch.add(parsed.value[0] ?? [], record.line)
  }
  return batch.history
}

const BATCH_ROWS = 64
const BATCH_CHARACTERS = 1024 * 1024

/**
 * Read the transactions export in one pass, yielding up to 64 data rows per batch, including
 * row errors. A batch also ends when its fields reach 1,048,576 UTF-16 code units.
 * A single nonempty whitespace field counts as a blank line, even when quoted.
 * Supply a fresh UTF-8 byte stream on each open. A valid header alone yields nothing.
 * There is no file size or row cap. Bound input chunks and await each write before reading more.
 *
 * Accounts and categories are observations within a batch. Merge categories by name and accounts
 * by kind and name in source order, keeping the first nonempty IBAN. For assets and liabilities,
 * a missing currency or a disagreement means mixed currencies permanently, even if later batches
 * agree. Splits can span batches and retain their group id.
 *
 * Stage writes until iteration completes. Invalid headers, malformed CSV, fields over 10,000
 * characters and records over 1,000 columns throw {@link StatementError}. Source and decoding
 * errors propagate. Aborting rejects on the next iteration step. Pass the same signal to the
 * source to interrupt pending reads.
 */
export async function* readFireflyIiiBatches(
  open: () => AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<ParsedHistory> {
  async function* chunks() {
    signal?.throwIfAborted()
    for await (const chunk of open()) {
      signal?.throwIfAborted()
      yield chunk
      signal?.throwIfAborted()
    }
  }

  let columns: Map<string, number> | undefined
  let batch: ReturnType<typeof historyBatch> | undefined
  let count = 0
  let characters = 0
  for await (const result of readCsvStream(chunks())) {
    signal?.throwIfAborted()
    if (!result.ok) {
      const { line, type } = result.error
      const large = type === "field-too-long" || type === "too-many-columns"
      throw new StatementError(large ? "too-large" : "malformed", `csv at line ${line}: ${type}`)
    }
    const { fields, line } = result.value
    if (fields.length === 1 && fields[0] && !fields[0].trim()) continue
    if (!columns) {
      columns = headerColumns(fields)
      continue
    }
    batch ??= historyBatch(columns)
    batch.add(fields, line)
    // Even small values can be slices that retain the entire decoded record.
    for (const field of fields) characters += field.length
    if (++count === BATCH_ROWS || characters >= BATCH_CHARACTERS) {
      yield batch.history
      signal?.throwIfAborted()
      batch = undefined
      count = 0
      characters = 0
    }
  }
  signal?.throwIfAborted()
  if (!columns) throw new StatementError("malformed", "the file has no header")
  if (batch) {
    yield batch.history
    signal?.throwIfAborted()
  }
}

/** Index the first occurrence of each column and reject incomplete headers. */
function headerColumns(fields: string[]): Map<string, number> {
  const columns = new Map<string, number>()
  fields.forEach((name, index) => {
    const key = unescapeCell(name).trim().toLowerCase()
    if (!columns.has(key)) columns.set(key, index)
  })
  const missing = REQUIRED_COLUMNS.filter((name) => !columns.has(name))
  if (missing.length > 0) {
    throw new StatementError("malformed", `not a Firefly III export: no ${missing.join(", ")}`)
  }

  return columns
}

/** Accumulate rows and deduplicate their metadata for one batch or one buffered file. */
function historyBatch(columns: Map<string, number>) {
  const history: ParsedHistory = {
    accounts: [],
    categories: [],
    entries: [],
    transfers: [],
    rowErrors: [],
  }
  const accounts = new Map<string, HistoryAccount>()
  const mixedCurrency = new Set<string>()
  const categories = new Set<string>()

  const noteAccount = (name: string, type: string, iban: string, currency: string) => {
    const kind = accountKind(type)
    const key = `${kind}\n${name}`
    let account = accounts.get(key)
    if (!account) {
      account = { name, kind }
      accounts.set(key, account)
      history.accounts.push(account)
    }
    if (iban && !account.iban) account.iban = iban
    if (kind !== "asset" && kind !== "liability" || mixedCurrency.has(key)) return
    if (!account.currency) account.currency = currency
    else if (account.currency !== currency) {
      delete account.currency
      mixedCurrency.add(key)
    }
  }

  const add = (fields: string[], line: number) => {
    const cell = (name: string) => {
      const index = columns.get(name)
      return index === undefined ? "" : unescapeCell(fields[index] ?? "").trim()
    }
    const row = readRow(cell, line)
    if ("reason" in row) {
      history.rowErrors.push(row)
      return
    }
    const source = cell("source_type").toLowerCase()
    const destination = cell("destination_type").toLowerCase()
    if (!BOOKKEEPING_ACCOUNTS.has(source)) {
      noteAccount(cell("source_name"), source, cell("source_iban"), row.currency)
    }
    if (!BOOKKEEPING_ACCOUNTS.has(destination)) {
      const currency = "to" in row ? row.foreignCurrency ?? row.currency : row.currency
      noteAccount(cell("destination_name"), destination, cell("destination_iban"), currency)
    }
    if (row.category && !categories.has(row.category)) {
      categories.add(row.category)
      history.categories.push({ name: row.category })
    }
    if ("to" in row) history.transfers.push(row)
    else history.entries.push(row)
  }
  return { history, add }
}

/** One row as an entry or a transfer, or the row error that says why it does not read. */
function readRow(
  cell: (name: string) => string,
  line: number,
): HistoryEntry | HistoryTransfer | RowError {
  const fail = (reason: string): RowError => ({ line, reason })
  const type = cell("type")
  const kind = type.toLowerCase()
  if (
    kind !== "withdrawal" && kind !== "deposit" && kind !== "transfer" && !BALANCE_TYPES.has(kind)
  ) {
    return fail(`unknown type ${quote(type)}`)
  }
  const date = readIsoDate(cell("date"), false)
  if (!date) return fail(`date ${quote(cell("date"))} is not ISO 8601`)
  const source = cell("source_name")
  const destination = cell("destination_name")
  if (!source) return fail("no source account")
  if (!destination) return fail("no destination account")

  const currency = cell("currency_code")
  const amount = readDecimal(cell("amount"), currency)
  if (!amount.ok) return fail(amount.error)
  let foreign: { amount: number; currency: string } | undefined
  if (cell("foreign_amount")) {
    const foreignCurrency = cell("foreign_currency_code")
    const read = readDecimal(cell("foreign_amount"), foreignCurrency)
    if (!read.ok) return fail(`foreign ${read.error}`)
    foreign = { amount: Math.abs(read.value), currency: foreignCurrency }
  }

  const item: HistoryItem = {
    line,
    date,
    description: cell("description"),
    tags: cell("tags").split(",").map((tag) => tag.trim()).filter((tag) => tag !== ""),
  }
  for (
    const [field, column] of [
      ["category", "category"],
      ["notes", "notes"],
      ["sourceId", "journal_id"],
      ["groupId", "group_id"],
    ] as const
  ) {
    if (cell(column)) item[field] = cell(column)
  }
  const sourceKind = accountKind(cell("source_type").toLowerCase())
  const destinationKind = accountKind(cell("destination_type").toLowerCase())
  const isTransfer = kind === "transfer" ||
    (kind === "withdrawal" && destinationKind === "liability" &&
      (sourceKind === "asset" || sourceKind === "liability")) ||
    (kind === "deposit" && sourceKind === "liability" &&
      (destinationKind === "asset" || destinationKind === "liability"))
  if (isTransfer) {
    const transfer: HistoryTransfer = {
      ...item,
      from: source,
      to: destination,
      amount: Math.abs(amount.value),
      currency,
    }
    if (foreign) {
      transfer.foreignAmount = foreign.amount
      transfer.foreignCurrency = foreign.currency
    }
    return transfer
  }

  // Which side holds the money, and so the sign as that account sees it.
  let account = source
  let payee: string | undefined = destination
  let sign = -1
  let entryKind: HistoryEntryKind | undefined
  if (kind === "deposit") {
    account = destination
    payee = source
    sign = 1
  } else if (kind !== "withdrawal") {
    payee = undefined
    entryKind = kind === "reconciliation" ? "adjustment" : "opening-balance"
    if (BOOKKEEPING_ACCOUNTS.has(cell("source_type").toLowerCase())) {
      account = destination
      sign = 1
    } else if (!BOOKKEEPING_ACCOUNTS.has(cell("destination_type").toLowerCase())) {
      return fail(`${type} has no initial balance or reconciliation account`)
    }
  }
  const entry: HistoryEntry = {
    ...item,
    account,
    // `|| 0` keeps a zero withdrawal at 0, not -0.
    amount: sign * Math.abs(amount.value) || 0,
    currency,
  }
  if (payee) entry.payee = payee
  if (entryKind) entry.kind = entryKind
  if (foreign) {
    entry.foreignAmount = sign * foreign.amount || 0
    entry.foreignCurrency = foreign.currency
  }
  return entry
}
