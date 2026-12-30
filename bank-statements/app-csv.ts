/**
 * What the CSV readers of money-app exports share: reading the header and rows within the limits,
 * dates in a day, month and year order, amounts in minor units, the accounts and categories a file
 * names, and pairing the two rows an app writes for one transfer.
 *
 * @module
 */

import { parseCsv } from "@spy4x/platform/universal/csv"
import { currencyDecimals, isCurrencyCode, parseAmount } from "@spy4x/platform/universal/money-core"
import { err, ok, type Result } from "@spy4x/platform/universal/result"
import { parseDateWithPattern } from "@spy4x/time/date"
import type { HistoryAccount, HistoryEntry, HistoryItem, ParsedHistory } from "./history.ts"
import { csvRecords } from "./profile.ts"
import {
  checkRowCount,
  checkTextSize,
  quote,
  type RowError,
  StatementError,
  type StatementLimits,
} from "./statement.ts"

/** The order of day, month and year in a date: `30.12.2026` is `"dmy"`, `12/30/2026` `"mdy"`. */
export type DateOrder = "dmy" | "mdy" | "ymd"

/** Options for the phone apps' export readers. */
export interface AppExportOptions extends StatementLimits {
  /**
   * The order of the parts of each date. Without it the file decides: a first part of four digits
   * is `"ymd"`, a first part over 12 `"dmy"`, a second part over 12 `"mdy"`; a file of short dates
   * where no date tells is refused.
   */
  dateOrder?: DateOrder
}

/** One data row: its 1-based first line, and its cell under a column, trimmed, `""` when absent. */
export interface AppRow {
  line: number
  cell: (name: string) => string
}

/** The rows of an export, and the rows whose CSV did not read. */
export interface AppCsv {
  rows: AppRow[]
  rowErrors: RowError[]
}

/** How {@link readAppCsv} reads a header. */
export interface AppCsvFormat {
  /** The app's name, for the error that refuses another app's file. */
  app: string
  /** Lower-case column names the header must have; without any of them the file is refused. */
  required: readonly string[]
  /** Other spellings of a column, lower case, by the name the reader asks for. */
  aliases?: Readonly<Record<string, string>>
  /** `";"` or `","`; without it, the one the header holds more of, `,` on a tie. */
  delimiter?: string
}

/**
 * The header and rows of `text`. Column names are trimmed and compared in lower case; the first of
 * two columns with one name wins. Throws a {@link StatementError}: `"too-large"` over `maxBytes`
 * or `maxRows`, `"malformed"` without a header or without a required column.
 */
export function readAppCsv(text: string, format: AppCsvFormat, limits: StatementLimits): AppCsv {
  checkTextSize(text, limits.maxBytes)
  const delimiter = format.delimiter ?? headerDelimiter(text, [",", ";"])
  const records = csvRecords(text, 1, delimiter)
  if (records.length === 0) throw new StatementError("malformed", "the file has no header")
  checkRowCount(records.length - 1, limits.maxRows)

  const header = parseCsv(records[0].text, { delimiter })
  if (!header.ok) {
    throw new StatementError("malformed", `the header does not read: ${header.error.type}`)
  }
  const columns = appColumns(header.value[0] ?? [], format)
  const csv: AppCsv = { rows: [], rowErrors: [] }
  for (const record of records.slice(1)) {
    const parsed = parseCsv(record.text, { delimiter })
    if (!parsed.ok) {
      csv.rowErrors.push({ line: record.line, reason: `csv: ${parsed.error.type}` })
      continue
    }
    csv.rows.push(appRow(record.line, parsed.value[0] ?? [], columns))
  }
  return csv
}

/** Match header names once, keeping the first occurrence of each. */
export function appColumns(names: string[], format: AppCsvFormat): Map<string, number> {
  const columns = new Map<string, number>()
  names.forEach((name, index) => {
    // `trim()` also drops a byte-order mark before the first name.
    let key = name.trim().toLowerCase()
    if (format.aliases && Object.hasOwn(format.aliases, key)) key = format.aliases[key]
    if (!columns.has(key)) columns.set(key, index)
  })
  const missing = format.required.filter((name) => !columns.has(name))
  if (missing.length > 0) {
    throw new StatementError("malformed", `not a ${format.app} export: no ${missing.join(", ")}`)
  }

  return columns
}

export function appRow(line: number, fields: string[], columns: Map<string, number>): AppRow {
  return {
    line,
    cell(name) {
      const index = columns.get(name)
      return index === undefined ? "" : (fields[index] ?? "").trim()
    },
  }
}

/** The first non-blank line of `text`, without a trailing carriage return. */
function firstNonBlankLine(text: string): string {
  let start = 0
  while (start < text.length) {
    const end = text.indexOf("\n", start)
    const line = (end === -1 ? text.slice(start) : text.slice(start, end)).replace(/\r$/, "")
    if (line.trim() !== "") return line
    if (end === -1) break
    start = end + 1
  }
  return ""
}

/** The one of two delimiters the header of `text` holds more of, the first on a tie. */
export function headerDelimiter(text: string, [first, second]: [string, string]): string {
  let lead = 0
  for (const char of firstNonBlankLine(text)) {
    if (char === second) lead++
    else if (char === first) lead--
  }
  return lead > 0 ? second : first
}

/** A history being filled: its accounts and categories are listed once each, first seen first. */
export interface HistoryCollector {
  history: ParsedHistory
  /** Lists an asset account; one seen in two currencies keeps none. */
  account: (name: string, currency: string) => void
  category: (name: string) => void
}

/** An empty {@link HistoryCollector} that starts with `rowErrors`. */
export function collectHistory(rowErrors: RowError[]): HistoryCollector {
  const history: ParsedHistory = {
    accounts: [],
    categories: [],
    entries: [],
    transfers: [],
    rowErrors,
  }
  const accounts = new Map<string, HistoryAccount>()
  const mixed = new Set<string>()
  const categories = new Set<string>()
  return {
    history,
    account(name, currency) {
      const account = accounts.get(name)
      if (!account) {
        const added: HistoryAccount = { name, kind: "asset", currency }
        accounts.set(name, added)
        history.accounts.push(added)
      } else if (!mixed.has(name) && account.currency !== currency) {
        delete account.currency
        mixed.add(name)
      }
    },
    category(name) {
      if (!name || categories.has(name)) return
      categories.add(name)
      history.categories.push({ name })
    },
  }
}

/** One of the two rows an app writes for a transfer, as the account it is on sees it. */
export interface TransferLeg {
  item: HistoryItem
  account: string
  /** Signed minor units: negative on the account the money left. */
  amount: number
  currency: string
  /** What both rows of one transfer share, such as their time; legs pair only on one key. */
  key: string
}

/** How many waiting legs one cross-currency fallback leg looks through for its partner. */
export const PAIR_SCAN = 64

/**
 * Pairs legs of the same key, opposite sign and different accounts in two passes, first in first
 * out within each pass: first exact-amount same-currency pairs, then remaining cross-currency
 * pairs. Each pair is added to `collector` as one transfer from the account the money left, with
 * the received amount as `foreignAmount` when it is in another currency. The item is the leaving
 * row's. A leg left without a partner is an entry on its account, so its balance still adds up.
 * Entries, transfers and row errors end in file order.
 */
export function pairTransferLegs(legs: TransferLeg[], collector: HistoryCollector): void {
  const { history } = collector
  type QueuedLeg = { leg: TransferLeg; index: number }
  type WaitQueue = { items: (QueuedLeg | undefined)[]; next: number }
  // `next` is the earliest defined item; any defined item in `[next, other)` shares
  // `items[next].leg.account`, so Pass 1 runs in amortized O(1) per leg with no scan cap.
  type SameCurrencyQueue = { items: (QueuedLeg | undefined)[]; next: number; other: number }
  const matched = new Uint8Array(legs.length)

  const takeSameCurrencyPartner = (
    waiting: Map<string, SameCurrencyQueue>,
    key: string,
    account: string,
  ): QueuedLeg | undefined => {
    const queue = waiting.get(key)
    if (!queue || queue.next >= queue.items.length) return undefined
    const head = queue.items[queue.next]!
    if (head.leg.account !== account) {
      queue.items[queue.next] = undefined
      while (queue.next < queue.items.length && !queue.items[queue.next]) queue.next++
      return head
    }
    for (let at = Math.max(queue.other, queue.next + 1); at < queue.items.length; at++) {
      const candidate = queue.items[at]
      if (!candidate || candidate.leg.account === account) continue
      queue.items[at] = undefined
      queue.other = at + 1
      return candidate
    }
    queue.other = queue.items.length
    return undefined
  }

  const takePartner = (
    waiting: Map<string, WaitQueue>,
    key: string,
    accept: (candidate: TransferLeg) => boolean,
  ): QueuedLeg | undefined => {
    const queue = waiting.get(key)
    if (!queue) return undefined
    const end = Math.min(queue.items.length, queue.next + PAIR_SCAN)
    for (let at = queue.next; at < end; at++) {
      const candidate = queue.items[at]
      if (!candidate || !accept(candidate.leg)) continue
      queue.items[at] = undefined
      while (queue.next < queue.items.length && !queue.items[queue.next]) queue.next++
      return candidate
    }
    return undefined
  }

  const pushWaiting = (waiting: Map<string, WaitQueue>, key: string, item: QueuedLeg): void => {
    const queue = waiting.get(key) ?? { items: [], next: 0 }
    queue.items.push(item)
    waiting.set(key, queue)
  }

  const sameCurrencyWaiting = new Map<string, SameCurrencyQueue>()
  for (let index = 0; index < legs.length; index++) {
    const leg = legs[index]
    const sign = leg.amount < 0 ? "-" : "+"
    const abs = Math.abs(leg.amount)
    const opposite = sign === "-" ? "+" : "-"
    const partner = takeSameCurrencyPartner(
      sameCurrencyWaiting,
      `${leg.key}\n${leg.currency}\n${abs}\n${opposite}`,
      leg.account,
    )
    if (!partner) {
      const key = `${leg.key}\n${leg.currency}\n${abs}\n${sign}`
      const queue = sameCurrencyWaiting.get(key) ?? { items: [], next: 0, other: 0 }
      queue.items.push({ leg, index })
      sameCurrencyWaiting.set(key, queue)
      continue
    }
    matched[index] = 1
    matched[partner.index] = 1
    const [out, into] = leg.amount < 0 ? [leg, partner.leg] : [partner.leg, leg]
    history.transfers.push({
      ...out.item,
      from: out.account,
      to: into.account,
      amount: Math.abs(out.amount),
      currency: out.currency,
    })
  }

  const crossCurrencyWaiting = new Map<string, WaitQueue>()
  for (let index = 0; index < legs.length; index++) {
    if (matched[index]) continue
    const leg = legs[index]
    const sign = leg.amount < 0 ? "-" : "+"
    const opposite = sign === "-" ? "+" : "-"
    const partner = takePartner(
      crossCurrencyWaiting,
      `${leg.key}\n${opposite}`,
      (candidate) => candidate.account !== leg.account && candidate.currency !== leg.currency,
    )
    if (!partner) {
      pushWaiting(crossCurrencyWaiting, `${leg.key}\n${sign}`, { leg, index })
      continue
    }
    matched[index] = 1
    matched[partner.index] = 1
    const [out, into] = leg.amount < 0 ? [leg, partner.leg] : [partner.leg, leg]
    history.transfers.push({
      ...out.item,
      from: out.account,
      to: into.account,
      amount: Math.abs(out.amount),
      currency: out.currency,
      foreignAmount: Math.abs(into.amount),
      foreignCurrency: into.currency,
    })
  }

  for (let index = 0; index < legs.length; index++) {
    if (matched[index]) continue
    const leg = legs[index]
    const entry: HistoryEntry = {
      ...leg.item,
      account: leg.account,
      amount: leg.amount,
      currency: leg.currency,
    }
    history.entries.push(entry)
  }
  history.entries.sort((left, right) => left.line - right.line)
  history.transfers.sort((left, right) => left.line - right.line)
  history.rowErrors.sort((left, right) => left.line - right.line)
}

/**
 * The dates of `rows`, each read in `order`, or in the order the file's dates tell when it is
 * absent; a `null` is a cell that is no date. Throws the {@link detectDateOrder} error.
 */
export function readDates(rows: AppRow[], column: string, order?: DateOrder): (string | null)[] {
  const texts = rows.map((row) => datePart(row.cell(column)))
  const read = order ?? detectDateOrder(texts)
  return texts.map((text) => readDate(text, read))
}

/** The date of a cell that may carry a time after it: `2024-03-01T10:00:00Z`, `01.03.2024 10:00`. */
export function datePart(text: string): string {
  const space = text.indexOf(" ")
  const time = text.indexOf("T")
  const end = Math.min(space === -1 ? text.length : space, time === -1 ? text.length : time)
  return text.slice(0, end)
}

/** The three digit groups of a date such as `30.12.2026` or `2026-12-30`, or `null`. */
function dateParts(text: string): string[] | null {
  const parts = text.split(/[./-]/)
  return parts.length === 3 && parts.every((part) => /^\d{1,4}$/.test(part)) ? parts : null
}

/** `text` as `YYYY-MM-DD`, its parts in `order`, or `null` when it is no calendar date. */
export function readDate(text: string, order: DateOrder): string | null {
  const parts = dateParts(text)
  if (!parts) return null
  const [year, month, day] = order === "ymd"
    ? parts
    : order === "dmy"
    ? [parts[2], parts[1], parts[0]]
    : [parts[2], parts[0], parts[1]]
  if (year.length !== 4 || month.length > 2 || day.length > 2) return null
  return parseDateWithPattern(
    `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`,
    "YYYY-MM-DD",
  )
}

/** The date order every date in `texts` fits, or a `malformed` error when none or two do. */
export function detectDateOrder(texts: string[]): DateOrder {
  const detector = dateOrderDetector()
  for (const text of texts) detector.add(text)
  return detector.order()
}

/** Collect only the evidence needed to decide the order, even for a long stream. */
export function dateOrderDetector() {
  let dayFirst = false
  let monthFirst = false
  let short = false
  return {
    add(text: string) {
      const parts = dateParts(text)
      if (!parts || parts[0].length === 4) return
      short = true
      if (Number(parts[0]) > 12) dayFirst = true
      else if (Number(parts[1]) > 12) monthFirst = true
    },
    order(): DateOrder {
      if (!short) return "ymd"
      if (dayFirst && monthFirst) {
        throw new StatementError("malformed", "dates are day-first and month-first; pass dateOrder")
      }
      if (dayFirst) return "dmy"
      if (monthFirst) return "mdy"
      throw new StatementError(
        "malformed",
        "no date tells day-first from month-first; pass dateOrder",
      )
    },
  }
}

/**
 * An amount written in a currency format for people (`$1,234.56`, `1.234,56 €`, `kr. 5,00`,
 * `-$5.00`) as minor units of `currency`; an empty cell is 0. Symbols, letters and spaces are
 * dropped. The last `.` or `,` is the decimal mark when the digits after it are no more than the
 * currency has (two for EUR, none for JPY); otherwise it groups thousands.
 */
export function readMoney(text: string, currency: string): Result<number, string> {
  const normalized = text.replaceAll("\u2212", "-")
  // Refuse scientific notation instead of dropping the `E` and merging the exponent into digits.
  if (/\d[.,]?[eE][+-]?\d/.test(normalized)) return err(`${quote(text)} is not an amount`)
  let kept = ""
  for (const char of normalized) if ("0123456789.,-()".includes(char)) kept += char
  // A mark is kept only between digits, so the dot of `kr.` or `Fr.` goes with its symbol.
  let number = ""
  for (let at = 0; at < kept.length; at++) {
    const char = kept[at]
    if (
      (char === "." || char === ",") &&
      !(isDigit(kept[at - 1]) && isDigit(kept[at + 1]))
    ) continue
    number += char
  }
  if (number === "") return text === "" ? ok(0) : err(`${quote(text)} is not an amount`)

  const last = Math.max(number.lastIndexOf("."), number.lastIndexOf(","))
  let decimal: "." | "," = "."
  let group: "." | "," = ","
  if (last !== -1) {
    let digits = 0
    while (isDigit(number[last + 1 + digits])) digits++
    const mark = number[last] as "." | ","
    const other = mark === "." ? "," : "."
    if (digits <= currencyDecimals(currency)) [decimal, group] = [mark, other]
    else [decimal, group] = [other, mark]
  }
  const read = parseAmount(number, currency, { decimal, group }, {
    negatives: ["minus", "parentheses", "trailing-minus"],
  })
  return read.ok ? read : err(`${quote(text)} is not an amount`)
}

/**
 * A plain machine-written number: an optional minus, digits, and a `.` or `,` and digits. A `,`
 * and exactly three digits is left to {@link readMoney}, since `1,234` is a thousand more often
 * than a decimal.
 */
const PLAIN_NUMBER = /^-?\d{1,20}(?:\.\d{1,40}|,(?!\d{3}$)\d{1,40})?$/

/**
 * An amount an app wrote as a plain number (`-12.34`, `12,34`, `100.0`, `-12.340000000000002`) as
 * minor units of `currency`, rounded half away from zero to the currency's decimals, since an app
 * that stores money as a floating-point number writes it with the float's noise. The rounding is
 * done on the digits, never through a float. An empty cell is 0; anything else is read by
 * {@link readMoney}.
 */
export function readAmount(text: string, currency: string): Result<number, string> {
  if (!isCurrencyCode(currency)) return err(`unknown currency ${quote(currency)}`)
  const normalized = text.replaceAll("\u2212", "-")
  if (!PLAIN_NUMBER.test(normalized)) return readMoney(text, currency)
  const negative = normalized.startsWith("-")
  const [whole, fraction = ""] = normalized.slice(negative ? 1 : 0).split(/[.,]/)
  const decimals = currencyDecimals(currency)
  const digits = whole + fraction.slice(0, decimals).padEnd(decimals, "0")
  let units = Number(digits)
  if (fraction.length > decimals && fraction[decimals] >= "5") units++
  if (!Number.isSafeInteger(units)) return err(`amount ${quote(text)} is too large`)
  return ok(negative && units !== 0 ? -units : units)
}

function isDigit(char: string | undefined): boolean {
  return char !== undefined && char >= "0" && char <= "9"
}

/** `text` split on commas into trimmed, non-empty tags. */
export function tagList(text: string): string[] {
  return text.split(",").map((tag) => tag.trim()).filter((tag) => tag !== "")
}
