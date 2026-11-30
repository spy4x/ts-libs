/**
 * Calendar weeks and months as inclusive `YYYY-MM-DD` ranges, cut in a time zone.
 *
 * "Which month is it" depends on where the question is asked: at 2026-10-31T17:30Z it is already
 * November in Ho Chi Minh City and still October in Berlin. {@link currentPeriod} answers it for one
 * zone from a `now` the caller passes in, so a server total and the month a screen shows cover the
 * same days. Everything after that first step works on plain dates, which have no zone, so stepping
 * across a year or a daylight-saving change can neither lose nor double a day.
 *
 * Out of scope: quarters, years and months that start on a day other than the 1st.
 *
 * `time/period` answers "which month or week is it for this household" and steps from there. Only
 * the first step reads a zone: `currentPeriod` takes `now` and a `timeZone` from the caller, so a
 * server total and the month a screen shows cover the same days, and a test pins the clock. At
 * 2026-10-31T17:30Z that is November in `Asia/Ho_Chi_Minh` and October in `Europe/Berlin`. A period
 * is an inclusive `DateRange` of plain dates with its `unit`, so stepping across a year or a
 * daylight-saving change cannot lose or double a day.
 *
 * ```ts
 * import {
 *   currentPeriod,
 *   periodLabel,
 *   periodSoFar,
 *   PeriodUnit,
 *   samePartOf,
 *   shiftPeriod,
 * } from "@spy4x/time/period"
 *
 * const clock = { now: new Date(), timeZone: "Asia/Ho_Chi_Minh" }
 * const month = currentPeriod(PeriodUnit.Month, clock) // { from: "2026-11-01", to: "2026-11-30" }
 * const soFar = periodSoFar(month, clock) // 1 to 3 November, or null before the month starts
 * const before = soFar && samePartOf(shiftPeriod(month, -1), soFar) // 1 to 3 October
 * periodLabel(month, "en-GB") // "November 2026"
 * periodLabel(currentPeriod(PeriodUnit.Week, { ...clock, firstWeekday: 7 })) // "1 – 7 Nov 2026"
 * ```
 *
 * A week starts on `firstWeekday`, `1` for Monday (the default) to `7` for Sunday; `localeFirstWeekday`
 * in `time/locale` reads it from a locale. `samePartOf` stops at the other period's last day, so all
 * of March compares with all of February. Quarters, years and months that start on another day than
 * the 1st are not here.
 *
 * @module
 */

import {
  type DateRange,
  endOfMonth,
  parseIsoDate,
  shiftMonth,
  startOfMonth,
  startOfWeek,
} from "./date.ts"
import { monthLabel } from "./locale.ts"
import { addDays, isoDateInTz } from "./tz.ts"

/** Milliseconds in one UTC calendar day. */
const MS_PER_DAY = 86_400_000

/** The length of a period. */
export enum PeriodUnit {
  /** Seven days from the week's first day. */
  Week = 1,
  /** A calendar month, from the 1st to its last day. */
  Month,
}

/** A week or a month: an inclusive range of `YYYY-MM-DD` dates and the unit it spans. */
export interface Period extends DateRange {
  /** Whether the range is a week or a month. */
  unit: PeriodUnit
}

/** How a week is laid out. */
export interface PeriodOptions {
  /**
   * The week's first day, `1` = Monday … `7` = Sunday, as `startOfWeek` and `Intl` number them.
   * `localeFirstWeekday` in `./locale.ts` reads it from a locale. Default: Monday. A month ignores it.
   */
  firstWeekday?: number
}

/** The instant and the zone that decide which calendar date "today" is. */
export interface PeriodNow {
  /** The current instant, passed in so the answer never depends on the host clock. */
  now: Date
  /** The IANA zone whose calendar is read, e.g. `Asia/Ho_Chi_Minh`. */
  timeZone: string
}

function checkUnit(unit: PeriodUnit): void {
  if (unit !== PeriodUnit.Week && unit !== PeriodUnit.Month) {
    throw new RangeError(`Unknown period unit: ${unit}`)
  }
}

function checkFirstWeekday(firstWeekday: number): void {
  if (!Number.isInteger(firstWeekday) || firstWeekday < 1 || firstWeekday > 7) {
    throw new RangeError(`firstWeekday must be a whole number from 1 to 7, got ${firstWeekday}`)
  }
}

/**
 * The week or month that contains a calendar date.
 *
 * `periodOf(PeriodUnit.Week, "2026-11-01")` is Monday 26 October to Sunday 1 November; with
 * `{ firstWeekday: 7 }` it is Sunday 1 November to Saturday 7 November.
 *
 * @param unit Week or month.
 * @param date An existing `YYYY-MM-DD` date.
 * @param options The week's first day; a month ignores it.
 * @throws {RangeError} On an unknown `unit`, or a `firstWeekday` that is not a whole number 1–7.
 * @throws When `date` is not a `YYYY-MM-DD` date the calendar has.
 */
export function periodOf(unit: PeriodUnit, date: string, options: PeriodOptions = {}): Period {
  checkUnit(unit)
  if (unit === PeriodUnit.Month) {
    return { unit, from: startOfMonth(date), to: endOfMonth(date) }
  }
  const firstWeekday = options.firstWeekday ?? 1
  checkFirstWeekday(firstWeekday)
  const from = startOfWeek(date, firstWeekday)
  return { unit, from, to: addDays(from, 6) }
}

/**
 * The week or month that contains today in `timeZone`.
 *
 * @param unit Week or month.
 * @param options `now`, `timeZone` and the week's first day.
 * @throws {RangeError} On an unknown `unit`, a bad `firstWeekday`, or a zone `Intl` does not know.
 */
export function currentPeriod(unit: PeriodUnit, options: PeriodNow & PeriodOptions): Period {
  return periodOf(unit, isoDateInTz(options.now, options.timeZone), options)
}

/**
 * The period `steps` before or after `period`, of the same unit.
 *
 * A month steps by calendar months, so the month after January is all of February. A week steps by
 * seven days from its own first day, so it keeps the first weekday it was made with.
 *
 * @param period A period from {@link periodOf} or a function built on it.
 * @param steps Periods to move, a whole number, negative to go back.
 * @throws {RangeError} On an unknown unit, or a `steps` that is not a whole number.
 * @throws When the answer falls outside the `0001`–`9999` years `./date.ts` supports.
 */
export function shiftPeriod(period: Period, steps: number): Period {
  checkUnit(period.unit)
  if (!Number.isSafeInteger(steps)) {
    throw new RangeError(`steps must be a whole number, got ${steps}`)
  }
  if (period.unit === PeriodUnit.Month) {
    return periodOf(PeriodUnit.Month, shiftMonth(period.from, steps))
  }
  const from = addDays(period.from, steps * 7)
  return { unit: period.unit, from, to: addDays(from, 6) }
}

/**
 * The part of `period` up to and including today in `timeZone`: "this month so far".
 *
 * A period that has ended comes back whole. A period that has not started has no days so far and
 * comes back as `null`, because an inclusive range cannot be empty.
 *
 * @param period The period to cut.
 * @param options `now` and `timeZone`.
 * @throws {RangeError} On a zone `Intl` does not know.
 */
export function periodSoFar(period: Period, options: PeriodNow): Period | null {
  const today = isoDateInTz(options.now, options.timeZone)
  if (parseIsoDate(today) < parseIsoDate(period.from)) return null
  if (parseIsoDate(today) >= parseIsoDate(period.to)) return { ...period }
  return { ...period, to: today }
}

/**
 * The same number of days as `soFar` at the start of `other`, to compare like with like: 1 to 3
 * November against 1 to 3 October. When `other` is shorter, the answer stops at its last day, so
 * all of March compares with all of February.
 *
 * @param other The period to cut, usually the one before (`shiftPeriod(period, -1)`).
 * @param soFar The range whose length is matched, usually from {@link periodSoFar}.
 * @throws {RangeError} When `soFar` ends before it starts, which would give an inverted range.
 * @throws When either range holds a value that is not a `YYYY-MM-DD` date.
 */
export function samePartOf(other: Period, soFar: DateRange): Period {
  const days = (parseIsoDate(soFar.to) - parseIsoDate(soFar.from)) / MS_PER_DAY
  if (days < 0) throw new RangeError(`soFar ends before it starts: ${soFar.from} to ${soFar.to}`)
  const to = addDays(other.from, days)
  return { ...other, to: parseIsoDate(to) < parseIsoDate(other.to) ? to : other.to }
}

/**
 * The period as a person reads it in their region format: "November 2026" for a month, and
 * "2 – 8 Nov 2026" or "26 Oct – 1 Nov 2026" for a week, through `Intl.DateTimeFormat`'s
 * `formatRange`, which drops the parts both ends share. The dash always has one plain space on
 * each side, so every runtime writes the same text.
 *
 * @param period The period to name.
 * @param locale A BCP 47 tag, e.g. `en-US`. Default: `en-GB`, as in `./locale.ts`.
 * @throws {RangeError} On an unknown unit or a tag `Intl` cannot read.
 */
export function periodLabel(period: Period, locale = "en-GB"): string {
  checkUnit(period.unit)
  if (period.unit === PeriodUnit.Month) return monthLabel(period.from, locale)
  const range = new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).formatRange(parseIsoDate(period.from), parseIsoDate(period.to))
  // ICU versions disagree on the spaces around the dash ("2–8 Nov" against "2 – 8 Nov", some with
  // thin or no-break spaces), so a page rendered on the server would change its text on hydration.
  return range.replace(/\s*–\s*/u, " – ")
}
