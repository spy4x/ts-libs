/**
 * Calendar arithmetic on plain `YYYY-MM-DD` dates — no zone, no clock, no locale.
 *
 * An ISO date carries no zone, so day, month, quarter and year arithmetic is fixed-step UTC maths
 * that cannot drift across a DST boundary. Which calendar date an instant falls on in a zone is a
 * different question, answered by `isoDateInTz` in `./tz.ts`; everything here starts from a date
 * that question already produced. `addDays` lives in `./tz.ts` too: called without a zone it is the
 * zone-free step this module's functions take.
 *
 * Every function rejects a value the calendar does not have — `2026-02-31`, `2026-13-01` — rather
 * than rolling it into a neighbouring day, and every answer is a real `YYYY-MM-DD` date or a throw.
 *
 * Supported window: the four-digit ISO years 0001–9999. Two escapes are named rather than implied:
 *
 * - Year 0000 is accepted. `Date` keeps it as a four-digit year, so {@link parseIsoDate} and
 *   {@link formatIsoDate} round-trip it, and {@link shiftMonth} answers `0000-12-01` for the month
 *   before `0001-01-01` rather than rejecting it. ISO 8601 calls it 1 BC; `Intl` calls it year 1
 *   of the BC era, so `isoDateInTz` pads an instant in it to `0001-…`. Nothing here detects that.
 * - A step past `9999-12-31` throws: {@link formatIsoDate} refuses the six-digit year `Date` writes
 *   there, and {@link shiftMonth} checks its own answer the same way. `endOfMonth("9999-12-15")`
 *   therefore throws, because it asks for the day before `10000-01-01`.
 *
 * ```ts
 * import { endOfQuarter, startOfQuarter } from "@spy4x/time/date"
 * import { addDays, isoDateInTz } from "@spy4x/time/tz"
 *
 * // "This quarter" for a user in Tokyo, the same on a server as in their browser.
 * const today = isoDateInTz(new Date(), "Asia/Tokyo")
 * const range = { from: startOfQuarter(today), to: endOfQuarter(today) }
 * addDays(today, -6) // the first day of "the last 7 days", no zone needed
 * ```
 *
 * `time/date` does arithmetic on a calendar date and never asks which zone it is in: a `YYYY-MM-DD`
 * string has none, so adding a day or finding the end of a quarter is fixed-step UTC maths that no DST
 * change can move. The only zone-aware step is deciding which date "today" is, and that is
 * `isoDateInTz` in `time/tz`. Every function rejects a date the calendar does not have
 * (`2026-02-31`) instead of rolling it into March, and throws past `9999-12-31` instead of answering a
 * six-digit year.
 *
 * `addDays` is one function with an optional zone rather than two functions. Without a zone it is the
 * `time/date` day step. With a zone it moves the date as that zone's calendar does, which differs only
 * where a zone skipped a whole day: `Pacific/Apia` has no `2011-12-30`, so `addDays("2011-12-29", 1,
 * "Pacific/Apia")` is `2011-12-31`, and `addDays("2011-12-29", 1)` is `2011-12-30`.
 *
 * `@spy4x/platform`'s `normalizeCalendarDate` is not a second copy of `parseIsoDate`: it also accepts
 * `YYYY.MM.DD` and returns the normalised string or `null`, where `parseIsoDate` accepts only
 * `YYYY-MM-DD`, returns midnight UTC in milliseconds and throws.
 *
 * @module
 */

/** Milliseconds in one UTC calendar day. */
const MS_PER_DAY = 86_400_000

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

/** Inclusive calendar range; both ends are `YYYY-MM-DD`. */
export interface DateRange {
  /** First day of the range, inclusive. */
  from: string
  /** Last day of the range, inclusive. */
  to: string
}

function pad2(value: number): string {
  return String(value).padStart(2, "0")
}

/**
 * A year as `Date` writes it into an ISO string: four digits inside `0000…9999`, and six digits
 * with a sign outside it (`+010000`, `-000001`). {@link shiftMonth} builds its answer from this so
 * that a year outside the window fails the same {@link ISO_DATE_PATTERN} test `formatIsoDate`'s
 * output would.
 */
function paddedYear(year: number): string {
  if (year >= 10000) return `+${String(year).padStart(6, "0")}`
  if (year < 0) return `-${String(-year).padStart(6, "0")}`
  return String(year).padStart(4, "0")
}

/**
 * Midnight UTC of a calendar date, in milliseconds.
 *
 * Rejects anything a calendar would reject, so a bad value fails at the boundary instead of
 * producing a plausible wrong day. `Date.parse` alone is not enough: it returns `NaN` for
 * `2026-13-01` but silently rolls `2026-02-31` into March and `2026-02-29` into 1 March of a
 * non-leap year. The round trip through {@link formatIsoDate} is what makes the day real.
 *
 * @throws When `date` is not a `YYYY-MM-DD` date the calendar has.
 */
export function parseIsoDate(date: string): number {
  if (!ISO_DATE_PATTERN.test(date)) {
    throw new Error(`expected a YYYY-MM-DD date, received: ${date}`)
  }
  const ms = Date.parse(`${date}T00:00:00Z`)
  if (Number.isNaN(ms) || formatIsoDate(ms) !== date) {
    throw new Error(`expected a YYYY-MM-DD date, received: ${date}`)
  }
  return ms
}

/**
 * The `YYYY-MM-DD` calendar date of midnight-UTC milliseconds.
 *
 * Throws rather than returning half of a date: `toISOString` switches to a signed six-digit year
 * outside the four-digit window — `+010000-01-01` past 9999, `-000001-06-15` in 1 BC — and a bare
 * `slice(0, 10)` would return `+010000-01`. Adding a day to 9999-12-31 is the ordinary way there.
 *
 * @param ms Milliseconds since the Unix epoch, in UTC.
 * @throws When `ms` is an invalid instant, or `Date` writes its year with a sign.
 */
export function formatIsoDate(ms: number): string {
  const iso = new Date(ms).toISOString()
  if (!/^\d{4}-\d{2}-/.test(iso)) {
    throw new Error(`expected a date in the 0001-9999 window, received: ${iso.slice(0, 10)}`)
  }
  return iso.slice(0, 10)
}

/**
 * The first day of the month `months` away from `date`.
 *
 * Month arithmetic, not day arithmetic: "one month before 31 March" has to land on 1 February,
 * which adding 28, 30 or 31 days cannot guarantee. The answer is checked against the supported
 * window before it is returned, so one month past `9999-12` throws instead of answering
 * `10000-01-01`, a five-digit string that looks like a date and is not one.
 *
 * @param date An existing `YYYY-MM-DD` date.
 * @param months Months to step, negative to go back.
 * @returns The first day of the target month, `YYYY-MM-DD`.
 * @throws On a `date` that is not a `YYYY-MM-DD` date, and on a target month outside the window.
 */
export function shiftMonth(date: string, months: number): string {
  const iso = formatIsoDate(parseIsoDate(date))
  const total = Number(iso.slice(0, 4)) * 12 + (Number(iso.slice(5, 7)) - 1) + months
  const year = Math.floor(total / 12)
  const result = `${paddedYear(year)}-${pad2(total - year * 12 + 1)}-01`
  if (!ISO_DATE_PATTERN.test(result)) {
    throw new Error(`expected a date in the 0001-9999 window, received: ${result.slice(0, 10)}`)
  }
  return result
}

/** First day of the month `date` falls in. */
export function startOfMonth(date: string): string {
  return `${formatIsoDate(parseIsoDate(date)).slice(0, 7)}-01`
}

/** Last day of the month `date` falls in — 28, 29, 30 or 31, leap year included. */
export function endOfMonth(date: string): string {
  return formatIsoDate(parseIsoDate(shiftMonth(date, 1)) - MS_PER_DAY)
}

/** How many days the month `date` falls in has. */
export function daysInMonth(date: string): number {
  return Number(endOfMonth(date).slice(8, 10))
}

/**
 * The same day number in the month `date` falls in, clipped to that month's length.
 *
 * What moving a calendar cursor from 31 January into February needs: February has no 31st, so the
 * nearest day that exists is the 28th or the 29th.
 *
 * @param date Any date in the target month.
 * @param dayNumber The day wanted, 1-based, a whole number. Below 1 clips to the 1st.
 * @returns That day in the target month, clipped to the month's first and last day.
 * @throws When `dayNumber` is not a whole number (`NaN`, `15.5`, `Infinity`), which names no day,
 *   and when `date` is not a `YYYY-MM-DD` date.
 */
export function dayInMonth(date: string, dayNumber: number): string {
  if (!Number.isInteger(dayNumber)) {
    throw new Error(`expected a whole day number, received: ${dayNumber}`)
  }
  const clipped = Math.min(Math.max(dayNumber, 1), daysInMonth(date))
  return `${startOfMonth(date).slice(0, 8)}${pad2(clipped)}`
}

function checkFirstWeekday(firstWeekday: number): void {
  if (!Number.isInteger(firstWeekday) || firstWeekday < 1 || firstWeekday > 7) {
    throw new RangeError(`firstWeekday must be a whole number from 1 to 7, got ${firstWeekday}`)
  }
}

/**
 * Weekday of the first of `date`'s month, counted from the week's own first day.
 *
 * The answer is how many leading cells a weekday-aligned month grid needs before the 1st: `0` when
 * the month opens on the week's first day, `6` when it opens on its last. A weekday computed in UTC
 * is the same weekday in every zone, because a calendar date has no zone.
 *
 * @param date Any date in the month.
 * @param firstWeekday The week's first day, `1` = Monday … `7` = Sunday, as `Intl` numbers them.
 * `localeFirstWeekday` in `./locale.ts` reads it from a locale.
 * @throws {RangeError} When `firstWeekday` is not a whole number from 1 to 7.
 */
export function monthFirstWeekday(date: string, firstWeekday = 1): number {
  checkFirstWeekday(firstWeekday)
  const sundayFirst = new Date(parseIsoDate(startOfMonth(date))).getUTCDay()
  return (sundayFirst - (firstWeekday % 7) + 7) % 7
}

/**
 * First day of the week `date` falls in: the Monday, or whichever day the week opens on.
 *
 * Plain day arithmetic on a zone-free date, so it crosses month, year and leap-day boundaries the
 * way the calendar does: the week of 2026-01-01 opens on 2025-12-29.
 *
 * @param date An existing `YYYY-MM-DD` date.
 * @param firstWeekday The week's first day, `1` = Monday … `7` = Sunday, as `Intl` numbers them.
 * `localeFirstWeekday` in `./locale.ts` reads it from a locale. Default: Monday, the ISO week.
 * @throws When `date` is not a `YYYY-MM-DD` date, and when the week opens before `0000-01-01`. A
 * week that opens in year 0000 is answered with a year-0000 date, as the module header allows.
 * @throws {RangeError} When `firstWeekday` is not a whole number from 1 to 7.
 */
export function startOfWeek(date: string, firstWeekday = 1): string {
  checkFirstWeekday(firstWeekday)
  const ms = parseIsoDate(date)
  const back = (new Date(ms).getUTCDay() - (firstWeekday % 7) + 7) % 7
  return formatIsoDate(ms - back * MS_PER_DAY)
}

/** First day of the calendar quarter `date` falls in. */
export function startOfQuarter(date: string): string {
  const month = Number(formatIsoDate(parseIsoDate(date)).slice(5, 7))
  return shiftMonth(date, -((month - 1) % 3))
}

/** Last day of the calendar quarter `date` falls in. */
export function endOfQuarter(date: string): string {
  return formatIsoDate(parseIsoDate(shiftMonth(startOfQuarter(date), 3)) - MS_PER_DAY)
}

/** First day of the calendar year `date` falls in. */
export function startOfYear(date: string): string {
  return `${formatIsoDate(parseIsoDate(date)).slice(0, 4)}-01-01`
}

/** Last day of the calendar year `date` falls in. */
export function endOfYear(date: string): string {
  return `${formatIsoDate(parseIsoDate(date)).slice(0, 4)}-12-31`
}

/** Whether two values name the same calendar day. Throws on a value that is not a date. */
export function isSameDay(a: string, b: string): boolean {
  return parseIsoDate(a) === parseIsoDate(b)
}

/**
 * Whether a range is two real dates in order.
 *
 * One day is a valid range; a reversed or unparsable one is not. Returns `false` rather than
 * throwing, because a caller uses it to gate a button on half-typed input, or a server uses it to
 * answer 400 on a query string.
 */
export function isValidDateRange(range: DateRange): boolean {
  try {
    return parseIsoDate(range.from) <= parseIsoDate(range.to)
  } catch {
    return false
  }
}

/**
 * The `count` UTC calendar days that end on `now`'s UTC day, oldest first: a chart's x-axis of the
 * last week or month, with today last. `recentIsoDates(3, new Date("2026-03-01T09:00:00Z"))` is
 * `["2026-02-27", "2026-02-28", "2026-03-01"]`.
 *
 * The day is taken in UTC; a chart that should follow a person's own day starts from `isoDateInTz`
 * in `./tz.ts` instead.
 *
 * @param count How many days, a whole number from 0 up. 0 gives an empty list.
 * @param now The instant whose UTC day ends the list.
 * @throws {RangeError} When `count` is not a whole number from 0, or `now` is an invalid date.
 * @throws When a day falls outside the 0001-9999 window (see {@link formatIsoDate}).
 */
export function recentIsoDates(count: number, now: Date): string[] {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new RangeError(`count must be a whole number from 0, received: ${count}`)
  }
  const time = now.getTime()
  if (Number.isNaN(time)) throw new RangeError(`now must be a valid date`)
  // Whole days back from any instant land on the same UTC dates as from its midnight.
  return Array.from(
    { length: count },
    (_, index) => formatIsoDate(time - (count - 1 - index) * MS_PER_DAY),
  )
}

/**
 * Every date layout {@link detectDatePatterns} and {@link parseDateWithPattern} know, in the order
 * `detectDatePatterns` lists them: day-first before month-first, so a select's first option is the
 * reading most of the world uses.
 */
export const DATE_PATTERNS = [
  "YYYY-MM-DD",
  "YYYY/MM/DD",
  "YYYY.MM.DD",
  "DD.MM.YYYY",
  "DD/MM/YYYY",
  "DD-MM-YYYY",
  "MM/DD/YYYY",
  "MM-DD-YYYY",
  "DD.MM.YY",
  "DD/MM/YY",
  "MM/DD/YY",
] as const

/** How a column writes its dates, such as `"DD.MM.YYYY"`: one of {@link DATE_PATTERNS}. */
export type DatePattern = typeof DATE_PATTERNS[number]

/** A time after the date (`14:05`, `T14:05:09`) that {@link parseDateWithPattern} ignores. */
const TRAILING_TIME = String.raw`(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?`

/** `pattern` as a regular expression with named `year`, `month` and `day` groups. */
function datePatternRegExp(pattern: DatePattern): RegExp {
  const source = pattern
    .replace("YYYY", String.raw`(?<year>\d{4})`)
    .replace("YY", String.raw`(?<year>\d{2})`)
    .replace("MM", String.raw`(?<month>\d{1,2})`)
    .replace("DD", String.raw`(?<day>\d{1,2})`)
    .replaceAll(".", String.raw`\.`)
  return new RegExp(`^${source}${TRAILING_TIME}$`)
}

const DATE_PATTERN_REGEXPS = new Map(
  DATE_PATTERNS.map((pattern) => [pattern, datePatternRegExp(pattern)]),
)

/**
 * Read `text` written in `pattern` as a `YYYY-MM-DD` date, or `null` when it does not fit the
 * pattern or names a day the calendar lacks: `parseDateWithPattern("31.02.2026", "DD.MM.YYYY")`
 * is `null`, never 3 March. Surrounding spaces and a time after the date (`03.04.2026 14:05`) are
 * ignored; a day or month may have one digit. A two-digit year `00`–`69` is 2000–2069 and `70`–`99`
 * is 1970–1999, the POSIX `strptime` rule. A four-digit year reads as written, `0000` included, as
 * {@link parseIsoDate} reads it; a caller that wants only plausible years checks the range itself.
 */
export function parseDateWithPattern(text: string, pattern: DatePattern): string | null {
  const regExp = DATE_PATTERN_REGEXPS.get(pattern)
  if (!regExp) throw new RangeError(`unknown date pattern: ${pattern}`)
  const groups = regExp.exec(text.trim())?.groups
  if (!groups) return null
  let year = Number(groups.year)
  if (groups.year.length === 2) year += year < 70 ? 2000 : 1900
  const date = `${String(year).padStart(4, "0")}-${groups.month.padStart(2, "0")}-${
    groups.day.padStart(2, "0")
  }`
  try {
    parseIsoDate(date)
  } catch {
    return null
  }
  return date
}

/**
 * Every pattern under which all `samples` read as real dates, in {@link DATE_PATTERNS} order. More
 * than one means the column is ambiguous and a person picks: `["03/04/2026", "12/04/2026"]` fits
 * both `DD/MM/YYYY` and `MM/DD/YYYY`, and adding `"25/04/2026"` leaves only `DD/MM/YYYY`. Blank
 * samples are skipped; with none left the answer is empty, since nothing was seen.
 */
export function detectDatePatterns(samples: readonly string[]): DatePattern[] {
  const filled = samples.filter((sample) => sample.trim() !== "")
  if (filled.length === 0) return []
  return DATE_PATTERNS.filter((pattern) =>
    filled.every((sample) => parseDateWithPattern(sample, pattern) !== null)
  )
}
