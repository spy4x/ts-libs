/**
 * The reader of YNAB's "Export Plan" (once "Export budget"): the zip, or the register inside it
 * (`<Budget> as of <date> - Register.csv`, or `Register.tsv`, separated by tabs, for a currency
 * written with a decimal comma). Written from the file's shape; no YNAB code is used.
 *
 * @module
 */

import { decodeTextFile, parseCsv, readCsvStream } from "@spy4x/platform/universal/csv"
import { isCurrencyCode } from "@spy4x/platform/universal/money-core"
import {
  type AppRow,
  type DateOrder,
  dateOrderDetector,
  detectDateOrder,
  headerDelimiter,
  readDate,
  readMoney,
} from "./app-csv.ts"
import type {
  HistoryAccount,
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
  DEFAULT_MAX_BYTES,
  quote,
  StatementError,
  type StatementLimits,
} from "./statement.ts"
import { isZip, listZipEntries, readZipEntry } from "./zip.ts"

export type { DateOrder }

/** Settings for reading a replayable UTF-8 register with {@link parseYnabBatches}. */
export interface ParseYnabBatchesOptions extends Pick<ParseYnabOptions, "currency" | "dateOrder"> {
  /** Positive number of source rows or final transfers per batch. */
  batchSize: number
  /** Empty per-import storage. Missing keys return undefined. Discard after use, even on error. */
  scratch: {
    get(key: string): Promise<string | undefined>
    set(key: string, value: string): Promise<void>
  }
  /** Stop between chunks, records and batches. Pass to the source to interrupt blocked reads. */
  signal?: AbortSignal
}

/**
 * Read a delimited UTF-8 register. Each open must replay identical bytes. The header probe closes
 * early. Inferred dates require a full pass before the output pass. ZIP input belongs to parseYnab.
 * CSV limits apply per record (1,000 columns, 10,000 characters per field), without a file cap.
 *
 * Concatenate each list independently. A source batch covers at most batchSize rows, so it may
 * introduce twice that many accounts and can be empty. Ordered transfer batches follow at EOF.
 * Stage output until normal completion. Discard it on a throw, abort or early return.
 *
 * Memory holds a chunk, a bounded record, one split and one batch. Use disk-backed scratch for
 * large files. It grows with distinct names and transfer legs, with constant lookups per row.
 */
export async function* parseYnabBatches(
  open: () => AsyncIterable<Uint8Array>,
  options: ParseYnabBatchesOptions,
): AsyncGenerator<ParsedHistory> {
  const { batchSize, currency, scratch, signal } = options
  checkCurrency(currency)
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new RangeError("batchSize must be a positive safe integer")
  }

  async function* chunks() {
    signal?.throwIfAborted()
    for await (const chunk of open()) {
      signal?.throwIfAborted()
      yield chunk
    }
    signal?.throwIfAborted()
  }

  const delimiter = await registerDelimiter(chunks())
  async function* rows() {
    let columns: Map<string, number> | undefined
    for await (const result of readCsvStream(chunks(), { delimiter })) {
      signal?.throwIfAborted()
      if (!result.ok) {
        const { type, line } = result.error
        const malformed = type === "malformed" || type === "unclosed-quote"
        throw new StatementError(
          malformed ? "malformed" : "too-large",
          `csv: ${type} at line ${line}`,
        )
      }
      const { fields, line } = result.value
      if (
        (fields.length === 1 || (!columns && delimiter === "\t")) && fields.every((s) => !s.trim())
      ) {
        continue
      }
      if (!columns) columns = registerColumns(fields)
      else yield registerCells(columns, fields, line)
    }
    if (!columns) throw new StatementError("malformed", "the file has no header")
  }

  let order = options.dateOrder
  if (!order) {
    const dates = dateOrderDetector()
    for await (const row of rows()) dates.add(row.cell("date"))
    order = dates.order()
  }
  const mapRow = registerMapper(order, currency)
  let history = emptyHistory()
  let count = 0
  let transfers = 0

  async function first(key: string) {
    if (await scratch.get(key) !== undefined) return false
    await scratch.set(key, "1")
    return true
  }

  for await (const source of rows()) {
    const row = mapRow(source)
    if ("reason" in row) history.rowErrors.push(row)
    else {
      for (const name of [row.account, row.target]) {
        if (name && await first("account:" + name)) {
          history.accounts.push({ name, kind: "asset", currency })
        }
      }
      const name = row.item.category
      if (name && await first("category:" + name)) history.categories.push({ name })
      if (row.target === undefined) history.entries.push(entryOf(row, currency))
      else if (await stageTransfer(scratch, row, row.target, transfers, currency)) transfers++
    }
    signal?.throwIfAborted()
    if (++count === batchSize) {
      yield history
      signal?.throwIfAborted()
      history = emptyHistory()
      count = 0
    }
  }
  if (count) yield history
  signal?.throwIfAborted()
  history = emptyHistory()
  for (let index = 0; index < transfers; index++) {
    const value = await scratch.get("transfer:" + index)
    signal?.throwIfAborted()
    if (value === undefined) throw new Error("missing staged transfer")
    history.transfers.push(JSON.parse(value))
    if (history.transfers.length === batchSize) {
      yield history
      signal?.throwIfAborted()
      history = emptyHistory()
    }
  }
  if (history.transfers.length) yield history
  signal?.throwIfAborted()
}

/** Count ASCII delimiters on the first nonblank line without accumulating an untrusted header. */
async function registerDelimiter(chunks: AsyncIterable<Uint8Array>): Promise<string> {
  let lead = 0
  let started = false
  const decoder = new TextDecoder()
  for await (const chunk of chunks) {
    for (let offset = 0; offset < chunk.length; offset += 65536) {
      const text = decoder.decode(chunk.subarray(offset, offset + 65536), { stream: true })
      for (const char of text) {
        if (char === "\n" || char === "\r") {
          if (started) return lead > 0 ? "\t" : ","
          lead = 0
        } else {
          if (char.trim()) started = true
          if (char === "\t") lead++
          if (char === ",") lead--
        }
      }
    }
  }
  return lead > 0 ? "\t" : ","
}

/**
 * Give a first leg an output slot and enqueue it by signed amount and direction. A partner takes
 * the oldest waiting slot and overwrites it. Return true only when allocating a new slot.
 */
async function stageTransfer(
  scratch: ParseYnabBatchesOptions["scratch"],
  row: RegisterRow,
  target: string,
  index: number,
  currency: string,
): Promise<boolean> {
  const { account, amount, item } = row
  const opposite = JSON.stringify([item.date, target, account, -amount])
  const head = Number(await scratch.get("head:" + opposite) ?? 0)
  const waiting = await scratch.get(`${head}:${opposite}`)
  if (waiting !== undefined) {
    const other: { row: RegisterRow; index: number } = JSON.parse(waiting)
    await scratch.set("head:" + opposite, String(head + 1))
    await scratch.set(
      "transfer:" + other.index,
      JSON.stringify(pairedTransfer(other.row, row, currency)),
    )
    return false
  }
  const key = JSON.stringify([item.date, account, target, amount])
  const tail = Number(await scratch.get("tail:" + key) ?? 0)
  await scratch.set(`${tail}:${key}`, JSON.stringify({ row, index }))
  await scratch.set("tail:" + key, String(tail + 1))
  const [from, to] = amount < 0 ? [account, target] : [target, account]
  await scratch.set("transfer:" + index, JSON.stringify(transferOf(row, from, to, currency)))
  return true
}

function emptyHistory(): ParsedHistory {
  return { accounts: [], categories: [], entries: [], transfers: [], rowErrors: [] }
}

/** Options for {@link parseYnab}. */
export interface ParseYnabOptions extends StatementLimits {
  /** The budget's ISO 4217 currency. The export does not name it. */
  currency: string
  /**
   * The order of the parts of each date, as the budget's date format writes it. Without it the
   * file decides: a first part of four digits is `"ymd"`, a first part over 12 `"dmy"`, a second
   * part over 12 `"mdy"`; a file where no date tells is refused.
   */
  dateOrder?: DateOrder
}

/** The columns a register must have; without any of them it is refused whole. */
const REQUIRED_COLUMNS = ["account", "date", "payee", "outflow", "inflow"] as const

/** How YNAB writes the payee of a transfer: `Transfer : Savings`. */
const TRANSFER_PREFIX = "Transfer : "

/** The payee of the row that sets an account's first balance. */
const STARTING_BALANCE = "Starting Balance"

/** One register row, read. */
interface RegisterRow {
  item: HistoryItem
  account: string
  amount: number
  /** The other account, when the row is a transfer. */
  target?: string
  payee?: string
  kind?: HistoryEntryKind
  split?: { part: number; parts: number }
}

/**
 * Read YNAB's "Export Plan": the zip (only its register is read; the plan is not), or the
 * register alone, as text or bytes, separated by commas or tabs, whichever its header holds more
 * of. Every row becomes an entry on its account with `inflow - outflow` as its amount, except
 * transfers.
 *
 * - Accounts: every account the register names, transfer targets too, of kind `"asset"` with
 *   `options.currency`, since the register names no kinds: a credit card is an asset here.
 * - Transfers: a row whose payee is `Transfer : <account>`. YNAB writes each transfer twice, once
 *   on each account; the two rows (same date, opposite amounts, each naming the other account)
 *   become one transfer, read from the row the money left. A row whose other half is missing (a
 *   closed or deleted account) is still a transfer, from or to the account it names.
 * - Categories: `Group: Category`, as YNAB shows it. The inflow category (`Inflow: Ready to
 *   Assign`) is not a category, so such rows have none.
 * - Splits: YNAB writes each part as a row with the memo `Split (2/3) <memo>`. Each part is its own
 *   entry or transfer with the prefix gone from its notes; the parts of one split (consecutive rows
 *   on one account and date, counting 1 to the last) share a `groupId` made up here, `split:<line>`.
 * - `description` is the payee, else the memo; `notes` the memo; `tags` the flag, as `flag:red`.
 *   A `Starting Balance` row is an entry without a payee and with `kind: "opening-balance"`. The
 *   `Cleared` column is not read.
 *
 * Throws a {@link StatementError}: `"too-large"` over `maxBytes` (the zip, or its register before
 * and while it inflates) or `maxRows`, `"malformed"` for a broken or unsupported zip, a zip without
 * a register, a register without a required column, or dates whose order no row tells. Throws a
 * `RangeError` when `options.currency` is not an ISO 4217 code. A row that does not read (a bad
 * date or amount, no account) becomes a row error with its line.
 */
export async function parseYnab(
  input: Uint8Array | string,
  options: ParseYnabOptions,
): Promise<ParsedHistory> {
  checkCurrency(options.currency)
  let text: string
  if (typeof input === "string") {
    checkTextSize(input, options.maxBytes)
    // A byte-order mark goes with the first header cell's `trim()`.
    text = input
  } else text = await registerText(input, options.maxBytes ?? DEFAULT_MAX_BYTES)
  return readRegister(text, options)
}

/** The register's text from the bytes of a zip or of the register itself. */
async function registerText(bytes: Uint8Array, maxBytes: number): Promise<string> {
  if (bytes.length > maxBytes) {
    throw new StatementError("too-large", `file is over ${maxBytes} bytes`)
  }
  if (!isZip(bytes)) return decodeTextFile(bytes).text
  const entry = listZipEntries(bytes).find((entry) => /register\.[ct]sv$/i.test(entry.name))
  if (!entry) {
    throw new StatementError("malformed", "the zip holds no register (… Register.csv or .tsv)")
  }
  return decodeTextFile(await readZipEntry(bytes, entry, maxBytes)).text
}

function readRegister(text: string, options: ParseYnabOptions): ParsedHistory {
  const delimiter = headerDelimiter(text, [",", "\t"])
  const records = csvRecords(text, 1, delimiter)
  if (records.length === 0) throw new StatementError("malformed", "the file has no header")
  checkRowCount(records.length - 1, options.maxRows)

  const header = parseCsv(records[0].text, { delimiter })
  if (!header.ok) {
    throw new StatementError("malformed", `the header does not read: ${header.error.type}`)
  }
  const columns = registerColumns(header.value[0] ?? [])

  const history = emptyHistory()
  const rows: AppRow[] = []
  for (const record of records.slice(1)) {
    const parsed = parseCsv(record.text, { delimiter })
    if (!parsed.ok) {
      history.rowErrors.push({ line: record.line, reason: `csv: ${parsed.error.type}` })
      continue
    }
    const fields = parsed.value[0] ?? []
    rows.push(registerCells(columns, fields, record.line))
  }
  const order = options.dateOrder ?? detectDateOrder(rows.map((row) => row.cell("date")))

  const accounts = new Set<string>()
  const noteAccount = (name: string) => {
    if (accounts.has(name)) return
    accounts.add(name)
    const account: HistoryAccount = { name, kind: "asset", currency: options.currency }
    history.accounts.push(account)
  }
  const categories = new Set<string>()
  // Transfer rows still waiting for their other half, by date, accounts and signed amount, first
  // in first out. Each holds the index of the transfer it was written to, so the pair replaces it
  // in place. A key holds only rows that pair with the same partner, so a lookup never scans.
  const waiting = new Map<string, { rows: { row: RegisterRow; index: number }[]; next: number }>()
  const mapRow = registerMapper(order, options.currency)

  for (const source of rows) {
    const row = mapRow(source)
    if ("reason" in row) {
      history.rowErrors.push(row)
      continue
    }
    const { item } = row
    noteAccount(row.account)
    if (item.category && !categories.has(item.category)) {
      categories.add(item.category)
      history.categories.push({ name: item.category })
    }

    if (row.target === undefined) {
      history.entries.push(entryOf(row, options.currency))
      continue
    }

    noteAccount(row.target)
    // JSON keeps the parts apart whatever an account name holds, line breaks included.
    const partner = waiting.get(JSON.stringify([item.date, row.target, row.account, -row.amount]))
    if (partner && partner.next < partner.rows.length) {
      const other = partner.rows[partner.next++]
      history.transfers[other.index] = pairedTransfer(other.row, row, options.currency)
      continue
    }
    const [from, to] = row.amount < 0 ? [row.account, row.target] : [row.target, row.account]
    const key = JSON.stringify([item.date, row.account, row.target, row.amount])
    const own = waiting.get(key) ?? { rows: [], next: 0 }
    own.rows.push({ row, index: history.transfers.length })
    waiting.set(key, own)
    history.transfers.push(transferOf(row, from, to, options.currency))
  }
  return history
}

function checkCurrency(currency: string): void {
  if (!isCurrencyCode(currency)) {
    throw new RangeError(
      `currency must be an ISO 4217 code, got ${quote(String(currency))}`,
    )
  }
}

function registerColumns(fields: string[]): Map<string, number> {
  const columns = new Map<string, number>()
  fields.forEach((name, index) => {
    const key = name.trim().toLowerCase()
    if (!columns.has(key)) columns.set(key, index)
  })
  const missing = REQUIRED_COLUMNS.filter((name) => !columns.has(name))
  if (missing.length > 0) {
    throw new StatementError("malformed", `not a YNAB register: no ${missing.join(", ")}`)
  }
  return columns
}

function registerCells(columns: Map<string, number>, fields: string[], line: number): AppRow {
  return {
    line,
    cell: (name) => {
      const index = columns.get(name)
      return index === undefined ? "" : (fields[index] ?? "").trim()
    },
  }
}

/** Keep only the current split, advancing it on successfully mapped rows. */
function registerMapper(order: DateOrder, currency: string) {
  let split: { account: string; date: string; parts: number; next: number; id: string } | undefined

  return ({ line, cell }: AppRow) => {
    const row = readRow(cell, line, order, currency)
    if ("reason" in row) return row
    const { item } = row
    if (!row.split) split = undefined
    else {
      const { part, parts } = row.split
      if (
        !split || split.account !== row.account || split.date !== item.date ||
        split.parts !== parts || split.next !== part
      ) {
        split = part === 1
          ? { account: row.account, date: item.date, parts, next: 1, id: `split:${line}` }
          : undefined
      }
      if (split) {
        item.groupId = split.id
        split.next++
        if (split.next > split.parts) split = undefined
      }
    }
    return row
  }
}

function entryOf(row: RegisterRow, currency: string): HistoryEntry {
  const entry: HistoryEntry = {
    ...row.item,
    account: row.account,
    amount: row.amount,
    currency,
  }
  if (row.payee) entry.payee = row.payee
  if (row.kind) entry.kind = row.kind
  return entry
}

/** Use the outgoing leg unless only the receiving leg belongs to a split. */
function pairedTransfer(first: RegisterRow, row: RegisterRow, currency: string): HistoryTransfer {
  const [out, into] = first.amount <= row.amount ? [first, row] : [row, first]
  const transfer = transferOf(out, out.account, into.account, currency)
  // Only the receiving row is a split part: the pair joins its group, with its memo.
  if (!transfer.groupId && into.item.groupId) {
    transfer.groupId = into.item.groupId
    if (into.item.notes) transfer.notes = into.item.notes
  }
  return transfer
}

function transferOf(row: RegisterRow, from: string, to: string, currency: string): HistoryTransfer {
  return { ...row.item, from, to, amount: Math.abs(row.amount), currency }
}

/** One row read, or the row error that says why it does not read. */
function readRow(
  cell: (name: string) => string,
  line: number,
  order: DateOrder,
  currency: string,
): RegisterRow | { line: number; reason: string } {
  const fail = (reason: string) => ({ line, reason })
  const account = cell("account")
  if (!account) return fail("no account")
  const date = readDate(cell("date"), order)
  if (!date) return fail(`date ${quote(cell("date"))} is not ${order} order`)
  const outflow = readMoney(cell("outflow"), currency)
  if (!outflow.ok) return fail(`outflow ${outflow.error}`)
  const inflow = readMoney(cell("inflow"), currency)
  if (!inflow.ok) return fail(`inflow ${inflow.error}`)

  let notes = cell("memo")
  const split = splitPart(notes)
  if (split) notes = split.memo
  const payee = cell("payee")
  let category = cell("category group/category")
  if (!category) {
    const group = cell("category group")
    category = group && cell("category") ? `${group}: ${cell("category")}` : cell("category")
  }
  const flag = cell("flag").toLowerCase()
  const item: HistoryItem = {
    line,
    date,
    description: payee || notes,
    tags: flag ? [`flag:${flag}`] : [],
  }
  if (category && !category.toLowerCase().startsWith("inflow:")) item.category = category
  if (notes) item.notes = notes

  const amount = inflow.value - outflow.value
  if (!Number.isSafeInteger(amount)) {
    return fail("inflow minus outflow is outside the safe amount range")
  }
  const row: RegisterRow = { item, account, amount }
  if (split) row.split = { part: split.part, parts: split.parts }
  const target = payee.startsWith(TRANSFER_PREFIX) ? payee.slice(TRANSFER_PREFIX.length).trim() : ""
  if (target) row.target = target
  else if (payee === STARTING_BALANCE) row.kind = "opening-balance"
  else if (payee) row.payee = payee
  return row
}

/** `Split (2/3) Lunch` as part 2 of 3 with the memo `Lunch`, or `null` for any other memo. */
function splitPart(memo: string): { part: number; parts: number; memo: string } | null {
  if (!memo.startsWith("Split (")) return null
  const close = memo.indexOf(")", 7)
  if (close === -1) return null
  const numbers = memo.slice(7, close).split("/")
  if (numbers.length !== 2 || !numbers.every((number) => /^\d{1,4}$/.test(number))) return null
  const [part, parts] = numbers.map(Number)
  if (part < 1 || part > parts) return null
  return { part, parts, memo: memo.slice(close + 1).trim() }
}
