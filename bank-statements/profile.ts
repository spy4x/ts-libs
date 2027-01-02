/**
 * A statement profile: one bank's CSV or PDF format, described as data so a household's own
 * mapping, a built-in bank and an AI proposal all go through the same tested parser.
 *
 * @module
 */

import { type Type, type } from "arktype"
import {
  CSV_DELIMITERS,
  type CsvDelimiter,
  parseCsv,
  SINGLE_BYTE_ENCODINGS,
  type TextFileEncoding,
} from "@spy4x/platform/universal/csv"
import {
  currencyCode,
  isCurrencyCode,
  NEGATIVE_STYLES,
  type NegativeStyle,
  type NumberFormatGuess,
  parseAmount,
} from "@spy4x/platform/universal/money"
import { DATE_PATTERNS, type DatePattern, parseDateWithPattern } from "@spy4x/time/date"
import {
  checkRowCount,
  checkTextSize,
  definedOnly,
  type ParsedStatement,
  quote,
  type RowError,
  StatementError,
  type StatementLimits,
  type StatementRow,
} from "./statement.ts"

/** A 0-based column index. */
type Column = number

/** The x range of one column on a PDF page, in PDF points from the left edge. */
export interface PdfColumnRange {
  /** Where the column starts. A word belongs to the column its left edge falls in. */
  from: number
  /** Where the column ends, exclusive. */
  to: number
}

/**
 * One step of a PDF line pattern. Typed tokens instead of a regular expression, because a profile
 * can come from an AI reply and a crafted expression could hang the server.
 *
 * - `{ type: "date" }`: one to three words that read with the profile's date pattern.
 * - `{ type: "amount" }`: one to three words that read as an amount in the profile's format.
 * - `{ type: "text" }`: one or more words, up to the first word the next token accepts.
 * - `{ literal: "EUR" }`: these words exactly, which fill no column.
 */
export type PdfToken =
  | { type: "date" | "amount" | "text" }
  | { literal: string }

/** Settings both kinds of {@link StatementPdfLayout} take, each off when left out. */
export interface PdfLayoutOptions {
  /**
   * Read a description the bank wraps onto the lines below its row. A line that does not start
   * like a row joins the memo of the row above, after one space, when it is on the same page,
   * follows that row or its last joined line directly, and every word of it, left and right edge,
   * lies inside the row's description: the description column's range with `columns`, and with a
   * `pattern` from the description's first word to the word after it. Any other line ends the
   * description, so a footer, the lines after it and the next page's heading stay out. A word that
   * crosses the column's edge ends it too, so with `columns` the description's range must be as
   * wide as the longest word the bank wraps. Needs `description`.
   */
  wrappedDescriptions?: boolean
  /**
   * The words that state the balance before the first row, such as `"Opening balance"`. They
   * must start the line or fill the entire description cell of a dated row. A longer memo such
   * as `"Opening balance fee"` stays a transaction. Balance lines are excluded from the rows.
   * The last words of the first such line give the opening amount or, if unreadable, a row error.
   */
  openingBalanceLabel?: string
  /** Like `openingBalanceLabel`, for the balance after the last row; the last line counts. */
  closingBalanceLabel?: string
}

/**
 * How a PDF statement's lines become the columns the rest of the profile names.
 *
 * - `columns`: `columns[i]` is the x range of column `i`.
 * - `pattern`: each token but a literal fills the next column, in order.
 */
export type StatementPdfLayout =
  & ({ columns: PdfColumnRange[] } | { pattern: PdfToken[] })
  & PdfLayoutOptions

/**
 * A direction column that gives a single unsigned amount column its sign, such as `"Debit"` and
 * `"Credit"`. Words are compared trimmed and case-insensitively through {@link foldHeader}.
 */
export interface AmountDirection {
  /** The 0-based column holding the direction word. */
  column: number
  /** Words meaning money out. */
  debit: string[]
  /**
   * Words meaning money in. When set, any cell matching neither `debit` nor `credit` is a row
   * error; when omitted, any non-empty cell not in `debit` is money in, and an empty cell is still
   * a row error.
   */
  credit?: string[]
}

/**
 * One bank's CSV export format. Columns are 0-based indexes into a row, so a file with two columns
 * of the same name stays unambiguous. A profile with a `pdf` layout reads the bank's PDF
 * statements too: the layout turns each PDF line into the same columns.
 */
export interface StatementProfile {
  /** A stable id the app stores with the file's account. */
  id: string
  /** A name a person recognises: `"Example Bank, current account"`. */
  name: string
  /** The encoding the bank writes when the file is not UTF-8. */
  encoding: TextFileEncoding
  /** The character between fields. */
  delimiter: CsvDelimiter
  /** The 1-based line of the header. Lines above it are preamble and skipped. */
  headerLine: number
  /** The 0-based column of the booking date, and how the bank writes it. */
  date: { column: number; pattern: DatePattern }
  /** One signed column, or a debit and a credit column of which one is filled per row. */
  amount: { column: number } | { debit: number; credit: number }
  /** Direction column giving sign to a single `amount.column`. Cannot combine with `invertSign`. */
  direction?: AmountDirection
  /** Invert the sign of a single `amount.column` (for statements with positive purchases). */
  invertSign?: boolean
  /** How amounts and balances are written. */
  numberFormat: NumberFormatGuess
  /** Which ways of writing a negative amount to accept. Default `["minus"]`. */
  negatives?: NegativeStyle[]
  /** A column holding each row's ISO 4217 code, or one fixed code. */
  currency: { column: number } | { code: string }
  /** The column read into each row's `payee`. */
  payee?: number
  /** Read into each row's `memo`. */
  description?: number
  /** The column read into each row's `reference`. */
  reference?: number
  /** The balance after each row, which lets {@link verifyStatement} check every row. */
  balance?: number
  /** The column of the amount in the currency it was spent in, before conversion. */
  originalAmount?: number
  /** The column of `originalAmount`'s ISO 4217 code. */
  originalCurrency?: number
  /** What {@link matchProfile} compares a file against. */
  fingerprint: {
    /** The header names, compared after {@link foldHeader}. */
    headers: string[]
    /** How many columns the header has. */
    columns: number
    /** The character between the header's fields. */
    delimiter: CsvDelimiter
  }
  /** How the bank's PDF statement lays out its rows, read by `parsePdfStatement`. */
  pdf?: StatementPdfLayout
}

const column = "0 <= number.integer < 1000"

/** Most columns or tokens a PDF layout may have, so a profile cannot drive unbounded work. */
const MAX_PDF_LAYOUT = 64

/** Words joined by single spaces, at most 100 characters. Linear: a space ends every `\S+`. */
const literalWords = type("string <= 100").and(/^\S+( \S+)*$/)

const pdfToken = type({ "+": "reject", type: "'date' | 'amount' | 'text'" })
  .or({ "+": "reject", literal: literalWords })

const pdfLayoutOptions = {
  "wrappedDescriptions?": "boolean",
  "openingBalanceLabel?": literalWords,
  "closingBalanceLabel?": literalWords,
} as const

const pdfLayout = type({
  "+": "reject",
  columns: type({ "+": "reject", from: "number >= 0", to: "number >= 0" })
    .narrow((range, ctx) => range.from < range.to || ctx.mustBe("a range whose from is below to"))
    .array()
    .moreThanLength(0)
    .atMostLength(MAX_PDF_LAYOUT),
  ...pdfLayoutOptions,
}).or({
  "+": "reject",
  pattern: pdfToken.array().moreThanLength(0).atMostLength(MAX_PDF_LAYOUT),
  ...pdfLayoutOptions,
})

/** Most words a direction list may hold, so a profile cannot drive unbounded work. */
const MAX_DIRECTION_WORDS = 32

const directionWord = type("string <= 100").narrow((word, ctx) =>
  word.trim().length > 0 || ctx.mustBe("a non-blank direction word")
)

const directionWords = directionWord.array().moreThanLength(0).atMostLength(MAX_DIRECTION_WORDS)

const amountDirection = type({
  "+": "reject",
  column,
  debit: directionWords,
  "credit?": directionWords,
}).narrow((direction, ctx) => {
  if (!direction.credit) return true
  const debitWords = new Set(direction.debit.map(foldHeader))
  return direction.credit.every((word) => !debitWords.has(foldHeader(word))) ||
    ctx.mustBe("a direction whose debit and credit words do not overlap")
})

/** The arktype schema of {@link StatementProfile}, for a profile read from storage or an AI. */
export const statementProfile: Type<StatementProfile> = type({
  id: "string > 0",
  name: "string > 0",
  encoding: type.enumerated(
    "utf-8",
    "utf-16le",
    "utf-16be",
    ...SINGLE_BYTE_ENCODINGS,
  ),
  delimiter: type.enumerated(...CSV_DELIMITERS),
  headerLine: "number.integer >= 1",
  date: { column, pattern: type.enumerated(...DATE_PATTERNS) },
  amount: type({ column }).or({ debit: column, credit: column }),
  "direction?": amountDirection,
  "invertSign?": "boolean",
  numberFormat: {
    decimal: "'.' | ','",
    group: "'' | ',' | '.' | ' ' | \"'\"",
  },
  "negatives?": type.enumerated(...NEGATIVE_STYLES).array(),
  currency: type({ column }).or({ code: currencyCode }),
  "payee?": column,
  "description?": column,
  "reference?": column,
  "balance?": column,
  "originalAmount?": column,
  "originalCurrency?": column,
  fingerprint: {
    headers: "string[]",
    columns: "number.integer >= 1",
    delimiter: type.enumerated(...CSV_DELIMITERS),
  },
  "pdf?": pdfLayout,
}).narrow((profile, ctx) => {
  if (profile.direction !== undefined && !("column" in profile.amount)) {
    return ctx.mustBe("a profile with a single amount column when direction is set")
  }
  if (profile.invertSign === true && !("column" in profile.amount)) {
    return ctx.mustBe("a profile with a single amount column when invertSign is true")
  }
  if (profile.direction !== undefined && profile.invertSign === true) {
    return ctx.mustBe("a profile that sets direction or invertSign, not both")
  }
  if (profile.pdf?.wrappedDescriptions && profile.description === undefined) {
    return ctx.mustBe("a profile with a description column when its pdf wraps descriptions")
  }
  // A PDF row has one cell per column range, so a column past them reads as empty on every row.
  if (!profile.pdf || !("columns" in profile.pdf)) return true
  const ranges = profile.pdf.columns.length
  const used = [
    profile.date.column,
    ...("column" in profile.amount
      ? [profile.amount.column]
      : [profile.amount.debit, profile.amount.credit]),
    ...(profile.direction === undefined ? [] : [profile.direction.column]),
    ...(profile.balance === undefined ? [] : [profile.balance]),
  ]
  return used.every((index) => index < ranges) ||
    ctx.mustBe(
      `a profile whose date, amount, direction and balance columns are below its ${ranges} pdf ` +
        `columns`,
    )
}) as Type<StatementProfile>

/** A header name as profiles compare it: Unicode-normalised, trimmed, lower case, one space. */
export function foldHeader(name: string): string {
  return name.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ")
}

/**
 * Read CSV text with a profile. The profile is checked against {@link statementProfile} first,
 * and a bad one throws a `TypeError`. Each row that does not read (a bad date, an amount that is
 * not a number in the profile's format, a broken quote) becomes a row error with its line; the
 * other rows still read. A file whose header does not match the profile's fingerprint (missing,
 * another number of columns, or other names) is refused with a `StatementError`.
 */
export function parseWithProfile(
  text: string,
  profile: StatementProfile,
  limits: StatementLimits = {},
): ParsedStatement {
  checkProfile(profile)
  checkTextSize(text, limits.maxBytes)
  const [header, ...records] = csvRecords(text, profile.headerLine, profile.delimiter)
  checkHeader(header, profile)
  checkRowCount(records.length, limits.maxRows)

  const rows: StatementRow[] = []
  const rowErrors: RowError[] = []
  for (const record of records) {
    const parsed = parseCsv(record.text, { delimiter: profile.delimiter })
    if (!parsed.ok) {
      rowErrors.push({
        line: record.line,
        reason: `csv: ${parsed.error.type}`,
      })
      continue
    }
    const row = readRow(parsed.value[0] ?? [], record.line, profile)
    if (typeof row === "string") {
      rowErrors.push({ line: record.line, reason: row })
    } else rows.push(row)
  }
  return { format: "csv", rows, rowErrors }
}

/** Validate a supplied profile before reading the file. */
export function checkProfile(profile: StatementProfile): void {
  const checked = statementProfile(profile)
  if (checked instanceof type.errors) {
    throw new TypeError(`bad profile: ${checked.summary}`)
  }
}

/** Throws a `malformed` {@link StatementError} unless `header` is what the fingerprint expects. */
export function checkHeader(
  header: { line: number; text: string } | { line: number; fields: string[] } | undefined,
  { headerLine, delimiter, fingerprint }: StatementProfile,
): void {
  if (header === undefined) {
    throw new StatementError("malformed", `the file has no header on line ${headerLine}`)
  }
  let cells: string[]
  if ("text" in header) {
    const parsed = parseCsv(header.text, { delimiter })
    // A file with CR-only line endings parses as several records in one "line".
    cells = parsed.ok && parsed.value.length === 1 ? parsed.value[0] : []
  } else cells = header.fields
  if (cells.length !== fingerprint.columns) {
    throw new StatementError(
      "malformed",
      `the header on line ${header.line} does not read as ${fingerprint.columns} columns`,
    )
  }
  const differs = fingerprint.headers.findIndex((name, at) =>
    foldHeader(name) !== foldHeader(cells[at] ?? "")
  )
  if (differs !== -1) {
    throw new StatementError(
      "malformed",
      `column ${differs + 1} of the header is ${quote(cells[differs] ?? "")}, the profile expects ${
        quote(fingerprint.headers[differs])
      }`,
    )
  }
}

/** One row read with `profile` from its cells, or the reason it does not read. */
export function readRow(
  fields: string[],
  line: number,
  profile: StatementProfile,
): StatementRow | string {
  const cell = (index: Column | undefined) =>
    index === undefined ? "" : (fields[index] ?? "").trim()
  const currency = "code" in profile.currency
    ? profile.currency.code
    : cell(profile.currency.column)
  if (!isCurrencyCode(currency)) return `unknown currency ${quote(currency)}`
  const amountOf = (text: string, code = currency) =>
    parseAmount(text, code, profile.numberFormat, {
      negatives: profile.negatives,
    })

  const dateText = cell(profile.date.column)
  const date = parseDateWithPattern(dateText, profile.date.pattern)
  if (!date) return `date ${quote(dateText)} is not ${profile.date.pattern}`

  let amount: number
  if ("column" in profile.amount) {
    const read = amountOf(cell(profile.amount.column))
    if (!read.ok) {
      return `amount ${quote(cell(profile.amount.column))} is not a number`
    }
    if (profile.direction) {
      const directionText = cell(profile.direction.column)
      const folded = foldHeader(directionText)
      const matches = (words: string[]) =>
        folded !== "" && words.some((word) => foldHeader(word) === folded)
      if (matches(profile.direction.debit)) {
        amount = read.value === 0 ? 0 : -Math.abs(read.value)
      } else if (profile.direction.credit) {
        if (matches(profile.direction.credit)) amount = read.value
        else return `unknown direction ${quote(directionText)}`
      } else if (folded === "") {
        return `unknown direction ${quote(directionText)}`
      } else {
        amount = read.value
      }
    } else if (profile.invertSign) {
      amount = read.value === 0 ? 0 : -read.value
    } else {
      amount = read.value
    }
  } else {
    const debitText = cell(profile.amount.debit)
    const creditText = cell(profile.amount.credit)
    const debit = debitText ? amountOf(debitText) : { ok: true as const, value: 0 }
    const credit = creditText ? amountOf(creditText) : { ok: true as const, value: 0 }
    if (!debit.ok) return `debit ${quote(debitText)} is not a number`
    if (!credit.ok) return `credit ${quote(creditText)} is not a number`
    if (!debitText && !creditText) return "no debit and no credit"
    if (debit.value !== 0 && credit.value !== 0) {
      return "both a debit and a credit"
    }
    // Some banks write a debit as negative, some as positive: either way it takes money out. A
    // credit keeps its sign, so a reversal written as a negative credit takes money out too.
    amount = credit.value - Math.abs(debit.value)
  }

  const row: StatementRow = definedOnly({
    line,
    date,
    amount,
    currency,
    payee: cell(profile.payee),
    memo: cell(profile.description),
    reference: cell(profile.reference),
  })
  const balanceText = cell(profile.balance)
  if (balanceText) {
    const balance = amountOf(balanceText)
    if (!balance.ok) return `balance ${quote(balanceText)} is not a number`
    row.balance = balance.value
  }
  const originalText = cell(profile.originalAmount)
  if (originalText) {
    const originalCurrency = cell(profile.originalCurrency)
    if (!isCurrencyCode(originalCurrency)) {
      return `unknown original currency ${quote(originalCurrency)}`
    }
    const original = amountOf(originalText, originalCurrency)
    if (!original.ok) {
      return `original amount ${quote(originalText)} is not a number`
    }
    row.originalAmount = original.value
    row.originalCurrency = originalCurrency
  }
  return row
}

/**
 * The CSV records of `text` from line `fromLine` on, each with its 1-based first line. A record
 * runs on past a line break only while a quote opened at the start of a field (split on
 * `delimiter`) is still open, with `""` as an escaped quote; blank lines are skipped. One pass.
 * When supplied, `maxRows` stops the scan as soon as the records after the header exceed it.
 */
export function csvRecords(
  text: string,
  fromLine = 1,
  delimiter = ",",
  maxRows?: number,
): { line: number; text: string }[] {
  let line = 1
  let start = 0
  while (line < fromLine && start < text.length) {
    const next = text.indexOf("\n", start)
    if (next === -1) return []
    start = next + 1
    line++
  }
  const records: { line: number; text: string }[] = []
  const delimiterCode = delimiter.charCodeAt(0)
  let recordLine = line
  let open = false
  let fieldStart = true
  for (let at = start; at <= text.length; at++) {
    const char = text.charCodeAt(at)
    if (open && at < text.length) {
      if (char === 34) {
        if (text.charCodeAt(at + 1) === 34) at++
        else open = false
      } else if (char === 10) line++
      continue
    }
    if (char === 10 || at === text.length) {
      const body = text.slice(start, at).replace(/\r$/, "")
      if (body.trim() !== "") {
        records.push({ line: recordLine, text: body })
        if (maxRows !== undefined) checkRowCount(records.length - 1, maxRows)
      }
      start = at + 1
      recordLine = line + 1
      fieldStart = true
      if (char === 10) line++
    } else if (char === delimiterCode) {
      fieldStart = true
    } else if (char === 34 && fieldStart) {
      open = true
      fieldStart = false
    } else {
      fieldStart = false
    }
  }
  return records
}
