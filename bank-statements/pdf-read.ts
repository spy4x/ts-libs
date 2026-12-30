/**
 * The PDF path without pdf.js itself: lines from a document's text items, and statement rows from
 * lines. `pdf.ts` binds it to unpdf, so the tests can hand in a fake document and see the options.
 *
 * @module
 */

import { type } from "arktype"
import { parseAmount } from "@spy4x/platform/universal/money"
import { err, ok, type Result } from "@spy4x/platform/universal/result"
import { parseDateWithPattern } from "@spy4x/time/date"
import {
  type PdfColumnRange,
  type PdfToken,
  readRow,
  type StatementPdfLayout,
  type StatementProfile,
  statementProfile,
} from "./profile.ts"
import {
  checkRowCount,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_ROWS,
  type ParsedStatement,
  quote,
  type RowError,
  StatementError,
  type StatementLimits,
  type StatementRow,
} from "./statement.ts"

/** A word on a PDF line. */
export interface PdfWord {
  /** The word's text. */
  text: string
  /** Its left edge, in PDF points from the left of the page. */
  x: number
  /** Its width, in PDF points. */
  width: number
}

/** The words of one PDF line, left to right. */
export interface PdfLine {
  /**
   * The 1-based number of the line in the whole document, top to bottom and page after page. A
   * row read from it, and a row error or a balance failure, carries this number as its `line`.
   */
  line: number
  /** The 1-based page it is on. */
  page: number
  /** Its baseline, in PDF points from the bottom of the page. */
  y: number
  /** The line's words, left to right. */
  words: PdfWord[]
  /** The words joined by single spaces. */
  text: string
}

/** One page's lines, top to bottom. */
export interface PdfPage {
  /** The 1-based page number. */
  page: number
  /** The page's lines, top to bottom. */
  lines: PdfLine[]
}

/** Limits for {@link extractPdfLines}, each on by default. */
export interface ExtractPdfLinesOptions {
  /** Most bytes the file may have. Default {@link DEFAULT_MAX_BYTES}, 10 MiB. */
  maxBytes?: number
  /**
   * Most characters of text the file may hold, counted as each page streams in, so a compressed
   * page that inflates past it stops part-way. Never more than `maxBytes`. Default
   * {@link DEFAULT_MAX_CHARACTERS}, 1,000,000.
   */
  maxCharacters?: number
  /** Most pages, checked before any page is read. Default {@link DEFAULT_MAX_PAGES}, 50. */
  maxPages?: number
  /** Most lines in the whole document. Default {@link DEFAULT_MAX_ROWS}, 100,000. */
  maxLines?: number
  /**
   * Most milliseconds the read may take, from opening the file to its last page. Past it the read
   * stops and the file is refused as `"too-large"`. A finite number from 1 to 2^31 - 1, else the
   * read rejects with a `RangeError`. Default {@link DEFAULT_TIMEOUT_MS}, 10 seconds.
   */
  timeoutMs?: number
  /**
   * The URL of a module worker script that is, or imports, `@spy4x/bank-statements/pdf-worker`.
   * The read runs there and stops at `timeoutMs`, CPU work included. Give it when the app is
   * bundled; run from source, `extractPdfLines` finds the entry by itself.
   */
  worker?: URL
}

/** Why {@link extractPdfLines} refused a file. */
export type PdfRefusalCode =
  /** Over `maxBytes`, `maxCharacters`, `maxPages` or `maxLines`, or slower than `timeoutMs`. */
  | "too-large"
  /** Protected by a password. */
  | "encrypted"
  /** No page has any text: a scan. */
  | "no-text-layer"
  /** Not a PDF pdf.js can open. */
  | "malformed"

/** A refused file, with a message a person can act on. */
export interface PdfRefusal {
  /** Why the file was refused. */
  code: PdfRefusalCode
  /** What happened and what to do, for the person who uploaded the file. */
  message: string
}

/** The default `maxPages`. */
export const DEFAULT_MAX_PAGES = 50

/**
 * The default `maxCharacters`: over three times the text of 50 dense pages of 6,000 characters,
 * and a tenth of the 10 MiB a file may have.
 */
export const DEFAULT_MAX_CHARACTERS = 1_000_000

/**
 * The default `timeoutMs`: a dense 50-page statement of 260,000 characters reads in about 0.3
 * seconds, so this leaves it over 30 times the room, and still frees a job queue within seconds.
 */
export const DEFAULT_TIMEOUT_MS = 10_000

// pdf.js can build the whole page before yielding any text for maxCharacters to count.
const MAX_INFLATED_BYTES = 4 * 1024 * 1024

/**
 * Count direct Flate streams before opening the file. This is a preflight, not a second PDF
 * parser: indirect filters and other encodings still rely on the extraction limits. Latin-1
 * keeps string offsets equal to byte offsets. Scan disjoint ranges even on broken input.
 */
async function oversizedStreams(
  bytes: Uint8Array<ArrayBuffer>,
  deadline: number,
): Promise<boolean> {
  const source = new TextDecoder("latin1").decode(bytes)
  const header = />>\s*stream[ \t]*(?:\r\n?|\n)/g
  let total = 0
  let previous = 0
  while (header.exec(source)) {
    if (performance.now() >= deadline) break
    const start = header.lastIndex
    const marker = source.indexOf("endstream", start)
    if (marker < 0) break
    const objects = source.slice(previous, start)
    const dictionary = objects.slice(objects.lastIndexOf("endobj") + 1)
    previous = header.lastIndex = marker + "endstream".length
    if (!/\/Filter\s*(?:\[\s*)?\/(?:FlateDecode|Fl)\b/.test(dictionary)) continue
    if (/\/Subtype\s*\/Image\b/.test(dictionary)) continue

    // A checksum can itself end in CR or LF. Only trust Length beside the marker.
    const declared = start + Number(/\/Length\s+(\d+)/.exec(dictionary)?.[1])
    let end = marker
    if (source[end - 1] === "\n") end--
    if (source[end - 1] === "\r") end--
    if (declared >= end && declared <= marker) end = declared

    // One compressed KiB can expand to about a MiB before the runtime yields any output.
    let offset = start
    const input = new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull(controller) {
        if (offset >= end) return controller.close()
        controller.enqueue(bytes.subarray(offset, Math.min(offset + 1024, end)))
        offset += 1024
      },
    }, { highWaterMark: 0 })
    try {
      for await (const chunk of input.pipeThrough(new DecompressionStream("deflate"))) {
        total += chunk.length
        if (total > MAX_INFLATED_BYTES) return true
        if (performance.now() >= deadline) return false
      }
    } catch {
      // Let pdf.js diagnose encrypted or malformed data.
    }
  }
  return false
}

/** What a `"no-text-layer"` refusal says. */
export const NO_TEXT_LAYER_MESSAGE =
  "This PDF is a scanned image. Download a CSV or a text PDF from your bank."

/** How far apart two baselines may be, in PDF points, and still be one line. */
const BASELINE_TOLERANCE = 2

/** The options every pdf.js load gets. pdf.js runs no code from the file, and nothing renders. */
export const PDFJS_OPTIONS: Readonly<PdfLoadOptions> = Object.freeze({
  // Closes the path behind CVE-2024-4367 in builds that still have it. The bundled 6.x build
  // has no eval path left, so this guards a build swapped in through `definePDFJSModule`.
  isEvalSupported: false,
  // Text only: no font loading and no system fonts read.
  disableFontFace: true,
  useSystemFonts: false,
  // Errors only: a stranger's file must not fill the server's log with pdf.js warnings.
  verbosity: 0,
})

/** What {@link PDFJS_OPTIONS} sets. */
export interface PdfLoadOptions {
  isEvalSupported: false
  disableFontFace: true
  useSystemFonts: false
  verbosity: 0
}

/** The part of a pdf.js text item this package reads. */
interface PdfTextItem {
  str?: string
  /** `[a, b, c, d, x, y]`. */
  transform?: number[]
  width?: number
}

/** The part of a pdf.js document this package uses. */
export interface PdfDocument {
  numPages: number
  getPage(page: number): Promise<{
    streamTextContent(): ReadableStream<{ items: PdfTextItem[] }>
  }>
  loadingTask: { destroy(): Promise<void> }
}

/** Opens a PDF with pdf.js. A wrong or missing password rejects with a `PasswordException`. */
export type OpenPdf = (data: Uint8Array, options: PdfLoadOptions) => Promise<PdfDocument>

const refuse = (code: PdfRefusalCode, message: string): Result<never, PdfRefusal> =>
  err({ code, message })

/** The refusal of a file pdf.js cannot read. */
export const refuseMalformed = (): Result<never, PdfRefusal> =>
  refuse("malformed", "This file is not a PDF that can be read.")

/**
 * The lines of every page of a PDF, opened with `open`. Size and page count are checked before
 * any page's text is read; the text read is counted as it streams in, so a page that inflates
 * past `maxCharacters` stops there. Opening, each page and each chunk of text are raced against
 * `timeoutMs`; past it the reader is cancelled and the document destroyed without waiting. pdf.js
 * parses a page without yielding to a timer, so this stops a slow page only once it ends;
 * `extractPdfLines` runs the read in a worker to stop one mid-page.
 */
export async function readPdfLines(
  bytes: Uint8Array,
  options: ExtractPdfLinesOptions,
  open: OpenPdf,
  deadline = performance.now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
): Promise<Result<PdfPage[], PdfRefusal>> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  const maxCharacters = Math.min(options.maxCharacters ?? DEFAULT_MAX_CHARACTERS, maxBytes)
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES
  const maxLines = options.maxLines ?? DEFAULT_MAX_ROWS
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (bytes.length > maxBytes) {
    return refuse("too-large", `The file is over ${maxBytes} bytes.`)
  }
  const remaining = deadline - performance.now()
  if (remaining <= 0) return tooSlow(timeoutMs)
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<typeof LATE>((resolve) => {
    timer = setTimeout(() => resolve(LATE), Math.ceil(remaining))
  })
  /**
   * `work`, or {@link LATE} once the deadline passes first. The clock is read too: a page that
   * held the thread past the deadline settles before the timer can fire.
   */
  const inTime = async <T>(work: Promise<T>) => {
    const settled = await Promise.race([work, late])
    return performance.now() > deadline ? LATE : settled
  }
  // Always start cleanup, but never let it replace the result or hold it past the deadline.
  const cleanUp = async (run: () => Promise<void>) => {
    try {
      const done = run().catch(() => {})
      if (performance.now() < deadline) await Promise.race([done, late])
    } catch {
      // pdf.js may also throw synchronously.
    }
  }
  let document: PdfDocument | typeof LATE
  let opening: Promise<PdfDocument>
  try {
    // pdf.js takes ownership of this copy. Check the same bytes that it will read.
    const data = bytes.slice()
    const oversized = await inTime(oversizedStreams(data, deadline))
    if (oversized === LATE || oversized) {
      clearTimeout(timer)
      return oversized === LATE
        ? tooSlow(timeoutMs)
        : refuse("too-large", `The PDF streams expand past ${MAX_INFLATED_BYTES} bytes.`)
    }
    opening = open(data, PDFJS_OPTIONS)
    document = await inTime(opening)
  } catch (error) {
    clearTimeout(timer)
    return (error as Error)?.name === "PasswordException"
      ? refuse("encrypted", "This PDF is protected by a password. Remove it and upload again.")
      : refuseMalformed()
  }
  if (document === LATE) {
    clearTimeout(timer)
    // A document that opens after all is freed then.
    opening.then((late) => late.loadingTask.destroy()).catch(() => {})
    return tooSlow(timeoutMs)
  }
  try {
    if (document.numPages > maxPages) {
      return refuse(
        "too-large",
        `The PDF has ${document.numPages} pages, over the limit of ${maxPages}.`,
      )
    }
    const pages: PdfPage[] = []
    let characters = 0
    let lineCount = 0
    for (let page = 1; page <= document.numPages; page++) {
      const words: (PdfWord & { y: number })[] = []
      const pdfPage = await inTime(document.getPage(page))
      if (pdfPage === LATE) return tooSlow(timeoutMs)
      const reader = pdfPage.streamTextContent().getReader()
      while (true) {
        const chunk = await inTime(reader.read())
        if (chunk === LATE) {
          // Not awaited: the deadline holds even when pdf.js is slow to stop. An Error reason, as
          // pdf.js needs (see the maxCharacters cancel below).
          reader.cancel(new Error("too slow")).catch(() => {})
          return tooSlow(timeoutMs)
        }
        if (chunk.done) break
        for (const item of chunk.value.items) {
          characters += item.str?.length ?? 0
          if (characters > maxCharacters) {
            // pdf.js rejects a cancel without an Error reason, and then its `destroy` may never
            // settle, answer with a wrong code or crash its stream controller.
            await cleanUp(() => reader.cancel(new Error("too large")))
            return refuse("too-large", `The PDF holds over ${maxCharacters} characters of text.`)
          }
          // A loop, not a spread: an item of a million words would overflow the call stack.
          for (const word of itemWords(item)) words.push(word)
        }
      }
      const lines = groupLines(words, page, lineCount)
      lineCount += lines.length
      if (lineCount > maxLines) {
        return refuse("too-large", `The PDF has over ${maxLines} lines, the limit.`)
      }
      pages.push({ page, lines })
    }
    if (lineCount === 0) return refuse("no-text-layer", NO_TEXT_LAYER_MESSAGE)
    return ok(pages)
  } catch {
    return refuseMalformed()
  } finally {
    await cleanUp(() => document.loadingTask.destroy())
    clearTimeout(timer)
  }
}

/** What a read that passed its deadline settles to. */
const LATE = Symbol("late")

/** The refusal of a read that took longer than `timeoutMs`. */
export const tooSlow = (timeoutMs: number): Result<never, PdfRefusal> =>
  refuse("too-large", `The PDF takes too long to read: over ${timeoutMs} ms.`)

/**
 * The words of one text item, each with its x. pdf.js gives no position inside an item, so a
 * word's x is the item's x plus its share of the item's width.
 */
function itemWords(item: PdfTextItem): (PdfWord & { y: number })[] {
  const text = item.str ?? ""
  const [, , , , x = 0, y = 0] = item.transform ?? []
  const width = item.width ?? 0
  const words: (PdfWord & { y: number })[] = []
  for (const match of text.matchAll(/\S+/g)) {
    const at = (match.index / text.length) * width
    words.push({ text: match[0], x: x + at, width: (match[0].length / text.length) * width, y })
  }
  return words
}

/** `words` grouped into lines by baseline, top to bottom, each line left to right. */
function groupLines(words: (PdfWord & { y: number })[], page: number, before: number): PdfLine[] {
  words.sort((a, b) => b.y - a.y || a.x - b.x)
  const lines: PdfLine[] = []
  let current: (PdfWord & { y: number })[] = []
  const close = () => {
    if (current.length === 0) return
    current.sort((a, b) => a.x - b.x)
    const lineWords = current.map(({ text, x, width }) => ({ text, x, width }))
    lines.push({
      line: before + lines.length + 1,
      page,
      y: current[0].y,
      words: lineWords,
      text: lineWords.map((word) => word.text).join(" "),
    })
    current = []
  }
  for (const word of words) {
    if (current.length > 0 && current[0].y - word.y > BASELINE_TOLERANCE) close()
    current.push(word)
  }
  close()
  return lines
}

/** Most words one date or amount token may take: `14.01.2026 09:30`, `1 234,56`. */
const MAX_TOKEN_WORDS = 3

/**
 * Most words a line may have for a pattern to match it. A statement row holds far fewer; the
 * limit keeps a crafted line of millions of words from holding the reader for seconds.
 */
const MAX_PATTERN_LINE_WORDS = 500

/**
 * Most words of one file that patterns are matched against, over twice a dense 50-page
 * statement. Only lines that start like a row count. Lines past it become row errors that name
 * the budget, so a crafted file of many long lines of numbers costs well under a second of
 * matching.
 */
const MAX_PATTERN_FILE_WORDS = 50_000

const MAX_CONTINUATIONS = 1024

/**
 * Read the lines of a PDF statement with a profile that has a `pdf` layout. Each line becomes
 * the profile's columns, and those go through the same row reader as a CSV row, so the result
 * is the {@link ParsedStatement} that `verifyStatement` checks.
 *
 * A line is a row when it starts like one: with `columns`, when its date column reads as a date;
 * with a `pattern`, when the first token accepts its first word. Other lines (headings, page
 * footers) are skipped. A row that then does not read becomes a row error with its line.
 *
 * With `wrappedDescriptions`, the lines a description wraps onto join its row's memo; with
 * `openingBalanceLabel` and `closingBalanceLabel`, the lines that state the balances become the
 * statement's `openingBalance` and `closingBalance`, so `verifyStatement` checks the first and
 * last rows too (`PdfLayoutOptions`). A balance is read in the profile's fixed currency,
 * or else in the first row's. More than 1,024 continuation lines on one row throws a
 * `"too-large"` {@link StatementError}.
 *
 * The profile is checked against {@link statementProfile} first; a bad one, or one without a
 * `pdf` layout, throws a `TypeError`.
 */
export function parsePdfStatement(
  pages: readonly PdfPage[],
  profile: StatementProfile,
  limits: Pick<StatementLimits, "maxRows"> = {},
): ParsedStatement {
  const checked = statementProfile(profile)
  if (checked instanceof type.errors) {
    throw new TypeError(`bad profile: ${checked.summary}`)
  }
  if (!profile.pdf) throw new TypeError("bad profile: it has no pdf layout")
  const layout = profile.pdf
  const accepts = tokenTest(profile)
  const wrapColumn = layout.wrappedDescriptions ? profile.description : undefined
  // Each line that starts like a row, with its cells or the reason it has none.
  const candidates: { line: PdfLine; cells: string[] | string; parts?: string[] }[] = []
  let opening: PdfLine | undefined
  let closing: PdfLine | undefined
  // Where the words of a line that continues the last row's description must start; null when
  // the next line cannot continue one.
  let wrap: PdfColumnRange | null = null
  /** Collect continuations so each memo is joined only once. */
  const joinWrapped = (line: PdfLine) => {
    const last = candidates.at(-1)
    if (!wrap || wrapColumn === undefined || !last || typeof last.cells === "string") return false
    const { from, to } = wrap
    // Whole words: a right-aligned total wider than the row's amount starts inside the range.
    if (!line.words.every(({ x, width }) => x >= from && x + width <= to)) return false
    const parts = last.parts ??= [last.cells[wrapColumn] ?? ""]
    if (parts.length > MAX_CONTINUATIONS) {
      throw new StatementError("too-large", `over ${MAX_CONTINUATIONS} continuation lines`)
    }
    parts.push(line.text)
    return true
  }
  /** A dated balance fills the entire description, even when the bank also prints fees. */
  const readDatedBalance = (line: PdfLine, cells: string[]) => {
    if (profile.description === undefined) return false
    const memo = cells[profile.description]
    if (!memo || (memo !== layout.openingBalanceLabel && memo !== layout.closingBalanceLabel)) {
      return false
    }
    // A pattern may capture the date as free text. Columns have already checked it.
    if ("pattern" in layout && !accepts("date", cells[profile.date.column] ?? "")) return false
    if (memo === layout.openingBalanceLabel) opening ??= line
    else closing = line
    wrap = null
    return true
  }
  let budget = MAX_PATTERN_FILE_WORDS
  for (const { lines } of pages) {
    // A page break ends a description.
    wrap = null
    for (const line of lines) {
      if (layout.openingBalanceLabel && statesBalance(line, layout.openingBalanceLabel)) {
        opening ??= line
        wrap = null
        continue
      }
      if (layout.closingBalanceLabel && statesBalance(line, layout.closingBalanceLabel)) {
        closing = line
        wrap = null
        continue
      }
      if ("columns" in layout) {
        const cells = columnCells(line.words, layout)
        if (accepts("date", cells[profile.date.column] ?? "")) {
          if (readDatedBalance(line, cells)) continue
          candidates.push({ line, cells })
          wrap = wrapColumn === undefined ? null : layout.columns[wrapColumn] ?? null
        } else if (!joinWrapped(line)) wrap = null
        continue
      }
      if (!startsPattern(line.words, layout.pattern[0], accepts)) {
        if (!joinWrapped(line)) wrap = null
        continue
      }
      budget -= line.words.length
      const overBudget = budget < 0
      const match = overBudget ? null : patternCells(line.words, layout.pattern, accepts)
      if (match && readDatedBalance(line, match.cells)) continue
      const why = overBudget
        ? `is past the file's ${MAX_PATTERN_FILE_WORDS}-word pattern budget`
        : "does not match the pattern"
      candidates.push({ line, cells: match?.cells ?? `line ${quote(line.text)} ${why}` })
      wrap = wrapColumn === undefined ? null : match?.ranges[wrapColumn] ?? null
    }
  }
  checkRowCount(candidates.length, limits.maxRows)
  const rows: StatementRow[] = []
  const rowErrors: RowError[] = []
  for (const { line, cells, parts } of candidates) {
    if (parts && wrapColumn !== undefined && typeof cells !== "string") {
      cells[wrapColumn] = parts.join(" ").trim()
    }
    const row = typeof cells === "string" ? cells : readRow(cells, line.line, profile)
    if (typeof row === "string") rowErrors.push({ line: line.line, reason: row })
    else rows.push(row)
  }
  const statement: ParsedStatement = { format: "pdf", rows, rowErrors }
  const currency = "code" in profile.currency ? profile.currency.code : rows[0]?.currency
  const stated = [["opening", opening], ["closing", closing]] as const
  for (const [which, line] of stated) {
    if (!line || currency === undefined) continue
    const amount = lastAmount(line.words, currency, profile)
    if (amount === null) {
      rowErrors.push({
        line: line.line,
        reason: `${which} balance line ${quote(line.text)} has no amount`,
      })
    } else statement[`${which}Balance`] = { amount, line: line.line }
  }
  return statement
}

/** Whether the label's words start the line, before looking for a dated row. */
function statesBalance(line: PdfLine, label: string): boolean {
  return `${line.text} `.startsWith(`${label} `)
}

/** The amount the last one to three words of `words` write, longest first; null when none. */
function lastAmount(
  words: readonly PdfWord[],
  currency: string,
  profile: StatementProfile,
): number | null {
  for (let length = Math.min(MAX_TOKEN_WORDS, words.length); length > 0; length--) {
    const text = joined(words, words.length - length, words.length)
    const read = parseAmount(text, currency, profile.numberFormat, {
      negatives: profile.negatives,
    })
    if (read.ok) return read.value
  }
  return null
}

/** Whether a piece of text reads as a date or an amount in the profile's formats. */
type TokenTest = (kind: "date" | "amount", text: string) => boolean

function tokenTest(profile: StatementProfile): TokenTest {
  // Only the shape is tested here; the row reader reads the amount in the row's own currency.
  const currency = "code" in profile.currency ? profile.currency.code : "EUR"
  return (kind, text) =>
    text !== "" &&
    (kind === "date"
      ? parseDateWithPattern(text, profile.date.pattern) !== null
      : parseAmount(text, currency, profile.numberFormat, { negatives: profile.negatives }).ok)
}

/** Each column's words, joined by single spaces. A word outside every range is dropped. */
function columnCells(
  words: readonly PdfWord[],
  layout: Extract<StatementPdfLayout, { columns: unknown }>,
): string[] {
  const cells: string[][] = layout.columns.map(() => [])
  for (const word of words) {
    const index = layout.columns.findIndex(({ from, to }) => word.x >= from && word.x < to)
    if (index !== -1) cells[index].push(word.text)
  }
  return cells.map((cell) => cell.join(" "))
}

/** Whether `token` accepts the first words of `words`. */
function startsPattern(words: readonly PdfWord[], token: PdfToken, accepts: TokenTest): boolean {
  return tokenLengths(words, 0, token, accepts).length > 0
}

/**
 * How many words from `at` on `token` may take, in the order to try them; empty when it does not
 * match there. A `text` token tries the shortest run first, so the tokens after it get the
 * numbers in a description's tail; a date or amount tries the longest run first, so `1 234,56` is
 * one amount and not `1`.
 */
function tokenLengths(
  words: readonly PdfWord[],
  at: number,
  token: PdfToken,
  accepts: TokenTest,
): number[] {
  if ("literal" in token) {
    const expected = token.literal.split(" ")
    return expected.every((word, index) => words[at + index]?.text === word)
      ? [expected.length]
      : []
  }
  const left = words.length - at
  if (token.type === "text") return Array.from({ length: left }, (_, index) => index + 1)
  const lengths: number[] = []
  for (let length = Math.min(MAX_TOKEN_WORDS, left); length > 0; length--) {
    if (accepts(token.type, joined(words, at, at + length))) lengths.push(length)
  }
  return lengths
}

/**
 * The cells a pattern fills from `words`, or `null` when the line does not match it whole. A
 * `text` token tries the shortest run first and a date or amount the longest first, and a token
 * takes the first run after which the rest of the pattern still matches, so `Invoice 2024 paid`
 * stays one description although `2024` reads as an amount. Whether the rest matches comes from a
 * table filled from the end of the line, so the work is tokens times words times
 * {@link MAX_TOKEN_WORDS}, and each run of each distinct token is tested once. A line longer than
 * {@link MAX_PATTERN_LINE_WORDS} does not match.
 *
 * Each cell comes with its range: from its first word's x to the next word's, or on to the end
 * of the page for the last cell.
 */
function patternCells(
  words: readonly PdfWord[],
  pattern: readonly PdfToken[],
  accepts: TokenTest,
): { cells: string[]; ranges: PdfColumnRange[] } | null {
  if (words.length > MAX_PATTERN_LINE_WORDS) return null
  const width = words.length + 1
  // reaches[index * width + at]: tokens from `index` on match the words from `at` to the end.
  const reaches = new Uint8Array((pattern.length + 1) * width)
  reaches[pattern.length * width + words.length] = 1
  // The runs each date, amount or literal token may take from a position, worked out once per
  // distinct token and position; `null` for a text token, which may take any run.
  const runs = new Map<string, number[][]>()
  const options = pattern.map((token) => {
    if (!("literal" in token) && token.type === "text") return null
    const key = "literal" in token ? `literal ${token.literal}` : token.type
    const byPosition = runs.get(key) ?? []
    runs.set(key, byPosition)
    const longest = "literal" in token ? token.literal.split(" ").length : MAX_TOKEN_WORDS
    const at = (from: number) => byPosition[from] ??= tokenLengths(words, from, token, accepts)
    return { longest, at }
  })
  const fits = (index: number, at: number, length: number) =>
    reaches[(index + 1) * width + at + length] === 1
  for (let index = pattern.length - 1; index >= 0; index--) {
    const option = options[index]
    // The nearest position after `at` from which the next token reaches the end of the line.
    let nearest = Infinity
    for (let at = words.length; at >= 0; at--) {
      if (at < words.length && reaches[(index + 1) * width + at + 1]) nearest = at + 1
      // A run is parsed only when it could end where the next token can go on.
      const reached = option
        ? nearest - at <= option.longest &&
          option.at(at).some((length) => fits(index, at, length))
        : nearest !== Infinity
      reaches[index * width + at] = reached ? 1 : 0
    }
  }
  if (!reaches[0]) return null
  const cells: string[] = []
  const ranges: PdfColumnRange[] = []
  let at = 0
  for (let index = 0; index < pattern.length; index++) {
    const option = options[index]
    let length = 1
    if (!option) { while (!fits(index, at, length)) length++ }
    else length = option.at(at).find((run) => fits(index, at, run)) ?? 0
    if (!("literal" in pattern[index])) {
      cells.push(joined(words, at, at + length))
      ranges.push({ from: words[at].x, to: words[at + length]?.x ?? Infinity })
    }
    at += length
  }
  return { cells, ranges }
}

const joined = (words: readonly PdfWord[], from: number, to: number) =>
  words.slice(from, to).map((word) => word.text).join(" ")
