/**
 * Finding the profile for a CSV file: the built-in ones, ranking by fingerprint, and a guess built
 * from the file alone, with no network call.
 *
 * @module
 */

import { parseCsv, sniffCsv } from "@spy4x/platform/universal/csv"
import {
  currencyDecimals,
  detectNumberFormat,
  isCurrencyCode,
  isDebitCreditPair,
  NEGATIVE_STYLES,
  parseAmount,
} from "@spy4x/platform/universal/money-core"
import { uuidV7 } from "@spy4x/platform/universal/uuid"
import { type DatePattern, detectDatePatterns } from "@spy4x/time/date"
import { differentReadings } from "./date-readings.ts"
import { HEADER_WORDS } from "./header-words.ts"
import { csvRecords, foldHeader, type StatementProfile } from "./profile.ts"
import { quote } from "./statement.ts"

/**
 * The profiles this package ships, one per CSV shape, each with a synthetic fixture in
 * `fixtures/` and a test that parses and verifies it. A real bank joins once its export has been
 * anonymised.
 */
export const builtInProfiles: readonly StatementProfile[] = Object.freeze(
  [
    {
      id: "019a6000-0000-7000-8000-000000000001",
      name: "Signed amount, comma, ISO dates",
      encoding: "utf-8",
      delimiter: ",",
      headerLine: 1,
      date: { column: 0, pattern: "YYYY-MM-DD" },
      amount: { column: 2 },
      numberFormat: { decimal: ".", group: "" },
      currency: { column: 3 },
      description: 1,
      balance: 4,
      fingerprint: {
        headers: ["date", "description", "amount", "currency", "balance"],
        columns: 5,
        delimiter: ",",
      },
    },
    {
      id: "019a6000-0000-7000-8000-000000000002",
      name: "Debit and credit, semicolon, German numbers",
      encoding: "windows-1252",
      delimiter: ";",
      headerLine: 1,
      date: { column: 0, pattern: "DD.MM.YYYY" },
      amount: { debit: 3, credit: 4 },
      numberFormat: { decimal: ",", group: "." },
      currency: { code: "EUR" },
      payee: 1,
      description: 2,
      balance: 5,
      fingerprint: {
        headers: [
          "buchungstag",
          "empfänger",
          "verwendungszweck",
          "soll",
          "haben",
          "saldo",
        ],
        columns: 6,
        delimiter: ";",
      },
    },
    {
      id: "019a6000-0000-7000-8000-000000000003",
      name: "Preamble rows, US dates, foreign amounts",
      encoding: "utf-8",
      delimiter: ",",
      headerLine: 4,
      date: { column: 0, pattern: "MM/DD/YYYY" },
      amount: { column: 3 },
      numberFormat: { decimal: ".", group: "," },
      negatives: ["minus", "parentheses"],
      currency: { code: "USD" },
      payee: 1,
      reference: 2,
      originalAmount: 4,
      originalCurrency: 5,
      fingerprint: {
        headers: [
          "posted date",
          "payee",
          "reference",
          "amount",
          "original amount",
          "original currency",
        ],
        columns: 6,
        delimiter: ",",
      },
    },
  ] satisfies StatementProfile[],
)

/** A profile and how well a file fits it, from 0 (not at all) to 1 (every header name). */
export interface ProfileMatch {
  /** The profile compared. */
  profile: StatementProfile
  /** How well the file fits it, from 0 to 1. */
  score: number
}

/**
 * Rank `profiles` by how well `sample`, the start of a decoded CSV file, fits their fingerprint:
 * the header line split on the profile's delimiter must have its column count, and the score is
 * the share of header names equal in the same place. Profiles that do not fit at all are left out;
 * the best fit comes first. Pass the built-in list plus the household's own. Only a profile with
 * score 1 reads the file: `parseWithProfile` refuses a header with other names.
 */
export function matchProfile(
  sample: string,
  profiles: readonly StatementProfile[],
): ProfileMatch[] {
  const matches: ProfileMatch[] = []
  for (const profile of profiles) {
    const { headers, columns, delimiter } = profile.fingerprint
    const [header] = csvRecords(sample.slice(0, 65_536), profile.headerLine, delimiter)
    const parsed = header && parseCsv(header.text, { delimiter })
    const names = parsed && parsed.ok ? parsed.value[0] ?? [] : []
    if (names.length !== columns || headers.length === 0) continue
    const equal = headers.filter((name, index) =>
      foldHeader(name) === foldHeader(names[index] ?? "")
    ).length
    if (equal > 0) {
      matches.push({ profile, score: equal / headers.length })
    }
  }
  return matches.sort((a, b) => b.score - a.score)
}

/** How many lines {@link guessProfile} looks at. */
const GUESS_LINES = 60

/** A header that holds an amount word whole, as `Betrag` does and `Umsatzsteuer` does not. */
const WHOLE_AMOUNT_WORD = new RegExp(`(?<!\\p{L})(?:${HEADER_WORDS.amount.source})(?!\\p{L})`, "u")

/** A header that names an original or foreign amount or currency (already folded to lowercase). */
const ORIGINAL_HEADER = /original|foreign|fremd|ursprung|origine|étrangère|исходн|иностранн/

/**
 * Build a candidate profile for a CSV file from the file alone, for a person to confirm: the
 * delimiter, the header line (the first line with as many columns as most lines), the date column
 * and pattern, the amount as a debit and credit pair or one signed column, the number format, and
 * the balance, payee, description and reference columns by their header names. A signed amount
 * column is the first numeric one whose header holds an amount word whole (`Betrag`), else the
 * first whose header contains one (`Umsatzsteuer`), else the first non-original numeric one. A
 * header that names an original or foreign amount or currency (`Originalbetrag`, `Original
 * Currency`, `Fremdwährung`) is never chosen for the account amount or currency; `originalAmount`
 * and `originalCurrency` are set when both columns are present and every row with an original
 * amount also names its currency. The reference and balance columns are never the amount.
 * `currency` is the account's, used when no column holds account currency codes; `encoding` is set
 * to `"utf-8"`, since the text is already decoded. `null` when no header, date column or amount
 * column is found.
 *
 * The date pattern is the first that fits every date. When a file's days are all 12 or lower,
 * several patterns fit and read the dates differently; use {@link guessProfileAndDates} to learn
 * that.
 */
export function guessProfile(text: string, currency: string): StatementProfile | null {
  return guessProfileAndDates(text, currency)?.profile ?? null
}

/** The single ISO 4217 code held by all non-empty cells, or `undefined`. */
export function uniformCurrency(cells: readonly string[]): string | undefined {
  const codes = new Set(cells.filter((cell) => cell !== ""))
  if (codes.size !== 1) return undefined
  const [code] = codes
  return isCurrencyCode(code) ? code : undefined
}

/**
 * {@link guessProfile}, and the date patterns it could not choose between. `datePatterns` is set
 * only when two or more patterns fit every date of the date column but read them differently, as
 * in a file whose days are all 12 or lower (`03/05/2026` is 3 May or 5 March). Like the profile, it
 * is judged from the first 60 lines only. It lists one pattern for each different reading, the
 * profile's own `date.pattern` first. An app asks the person which is right, then sets
 * `profile.date.pattern` to that pattern before reading the file.
 *
 * `unsignedAmounts` is `true` when the guessed profile uses a single amount column and no
 * non-empty sampled amount cell parses as negative (for example, when signs live in a separate
 * direction column or purchases are positive). It is omitted otherwise, including for debit/credit
 * pairs.
 */
export function guessProfileAndDates(
  text: string,
  currency: string,
): { profile: StatementProfile; datePatterns?: DatePattern[]; unsignedAmounts?: boolean } | null {
  if (!isCurrencyCode(currency)) {
    throw new RangeError(`unknown currency ${quote(currency)}`)
  }
  const { delimiter } = sniffCsv(text)
  const lines = csvRecords(text.slice(0, 65_536), 1, delimiter).slice(0, GUESS_LINES).map(
    (record) => {
      const parsed = parseCsv(record.text, { delimiter })
      return {
        line: record.line,
        fields: parsed.ok ? parsed.value[0] ?? [] : [],
      }
    },
  )
  const tally = new Map<number, number>()
  for (const { fields } of lines) {
    tally.set(fields.length, (tally.get(fields.length) ?? 0) + 1)
  }
  const columns = [...tally].filter(([count]) => count >= 2).sort((a, b) => b[1] - a[1])[0]?.[0]
  const headerIndex = lines.findIndex(({ fields }) => fields.length === columns)
  if (columns === undefined || headerIndex === -1) return null
  const header = lines[headerIndex].fields.map(foldHeader)
  const data = lines.slice(headerIndex + 1).filter(({ fields }) => fields.length === columns)
  if (data.length === 0 || detectDatePatterns(header).length > 0) return null
  const cells = (column: number) => data.map(({ fields }) => fields[column].trim())
  const named = (word: RegExp) => {
    const index = header.findIndex((name) => word.test(name))
    return index === -1 ? undefined : index
  }

  const dateColumn = header.findIndex((_, column) => detectDatePatterns(cells(column)).length > 0)
  if (dateColumn === -1) return null
  const balance = named(HEADER_WORDS.balance)
  const reference = named(HEADER_WORDS.reference)
  const numeric = header.map((_, column) => column).filter((column) =>
    column !== dateColumn && column !== balance && column !== reference &&
    cells(column).some((cell) => cell !== "") && detectNumberFormat(cells(column)).length > 0
  )
  const pair = numeric.findIndex((column, index) =>
    numeric[index + 1] === column + 1 &&
    isDebitCreditPair(cells(column), cells(column + 1))
  )
  const namedAmount = numeric.filter((column) =>
    HEADER_WORDS.amount.test(header[column]) && !ORIGINAL_HEADER.test(header[column])
  )
  const amount: StatementProfile["amount"] | undefined = pair !== -1
    ? { debit: numeric[pair], credit: numeric[pair] + 1 }
    : numeric.length > 0
    ? {
      column: namedAmount.find((column) => WHOLE_AMOUNT_WORD.test(header[column])) ??
        namedAmount[0] ??
        numeric.find((column) => !ORIGINAL_HEADER.test(header[column])) ??
        numeric[0],
    }
    : undefined
  if (!amount) return null
  const currencyColumn = header.findIndex((name, column) =>
    !ORIGINAL_HEADER.test(name) && cells(column).every((cell) => isCurrencyCode(cell))
  )
  const decimals = currencyDecimals(
    (currencyColumn !== -1 ? uniformCurrency(cells(currencyColumn)) : undefined) ?? currency,
  )
  const amountColumns = "column" in amount ? [amount.column] : [amount.debit, amount.credit]
  const numberFormat = detectNumberFormat(
    [...amountColumns, ...(balance === undefined ? [] : [balance])].flatMap(
      cells,
    ),
    { decimals },
  )[0]
  if (!numberFormat) return null
  const amountColumnSet = new Set(amountColumns)
  const originalAmountColumn = numeric.find((column) =>
    !amountColumnSet.has(column) &&
    HEADER_WORDS.amount.test(header[column]) &&
    ORIGINAL_HEADER.test(header[column])
  )
  const originalCurrencyColumn = header.findIndex((name, column) =>
    column !== currencyColumn && ORIGINAL_HEADER.test(name) &&
    cells(column).some((cell) => cell !== "") &&
    cells(column).every((cell) => cell === "" || isCurrencyCode(cell))
  )
  const hasOriginalPair = originalAmountColumn !== undefined &&
    originalCurrencyColumn !== -1 &&
    data.every(({ fields }) =>
      fields[originalAmountColumn].trim() === "" ||
      fields[originalCurrencyColumn].trim() !== ""
    )

  const datePatterns = detectDatePatterns(cells(dateColumn))
  const profile: StatementProfile = {
    id: uuidV7(),
    name: "Guessed profile",
    encoding: "utf-8",
    delimiter,
    headerLine: lines[headerIndex].line,
    date: {
      column: dateColumn,
      pattern: datePatterns[0],
    },
    amount,
    numberFormat,
    negatives: [...NEGATIVE_STYLES],
    currency: currencyColumn === -1 ? { code: currency } : { column: currencyColumn },
    payee: named(HEADER_WORDS.payee),
    description: named(HEADER_WORDS.description),
    reference,
    balance,
    originalAmount: hasOriginalPair ? originalAmountColumn : undefined,
    originalCurrency: hasOriginalPair ? originalCurrencyColumn : undefined,
    fingerprint: { headers: header, columns, delimiter },
  }
  for (
    const key of [
      "payee",
      "description",
      "reference",
      "balance",
      "originalAmount",
      "originalCurrency",
    ] as const
  ) {
    if (profile[key] === undefined) delete profile[key]
  }
  const hasNegative = "column" in amount && cells(amount.column).some((cell) => {
    if (cell === "") return false
    const read = parseAmount(cell, "CLF", numberFormat, { negatives: NEGATIVE_STYLES })
    return read.ok && read.value < 0
  })
  const unsignedAmounts = "column" in amount && !hasNegative ? true : undefined
  const rivals = differentReadings(cells(dateColumn), datePatterns)
  return {
    profile,
    ...(rivals.length > 1 ? { datePatterns: rivals } : {}),
    ...(unsignedAmounts ? { unsignedAmounts } : {}),
  }
}
