/**
 * Calendar-date helpers: format a date, accept only a real calendar date, and read a
 * weekday bitmask.
 *
 * No host-`TZ`-dependent assertion lives behind these — every one is a pure function of its
 * arguments, and the two date-formatting entry points take an explicit IANA time zone.
 *
 * @module
 */

import { parseIsoDate } from "@spy4x/time/date"

/**
 * Weekday names indexed Monday-first, matching {@link getDaysOfWeek}'s bitmask order.
 *
 * Exported as a mutable-in-name-only array for callers that need the labels; {@link DAY_OF_WEEK}
 * is the same list as a string-literal union for `interface` fields.
 */
export const DAYS_OF_WEEK = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const

/** Weekday identifier, Monday-first. */
export type DayOfWeek = (typeof DAYS_OF_WEEK)[number]

/**
 * Read a weekday bitmask into day names.
 *
 * `"1000001"` is Monday and Sunday. Positions beyond the seven names are ignored, and a missing
 * digit is treated as `0`, so a short mask does not throw.
 */
export function getDaysOfWeek(daysOfWeek: string): string[] {
  if (!daysOfWeek) return []
  return Array.from(daysOfWeek).reduce<string[]>((accum, day, i) => {
    const name = DAYS_OF_WEEK[i]
    if (day === "1" && name !== undefined) accum.push(name)
    return accum
  }, [])
}

const ISO_CALENDAR_PREFIX = /^\d{4}-\d{2}-\d{2}/
const CALENDAR_DATE = /^(\d{4})[.-](\d{2})[.-](\d{2})$/

/**
 * Whether the input is a usable date: a `Date` or an ISO `YYYY-MM-DD`-prefixed string that
 * `Date` can parse.
 *
 * A string-only check — an arbitrary object with a `getTime` is not accepted. Note this does NOT
 * reject impossible dates such as `"2023-02-30"`, because `new Date` rolls those over; use
 * {@link normalizeCalendarDate} when a real calendar date is required.
 */
export function isValidDate(input: unknown): boolean {
  if (input instanceof Date) return !Number.isNaN(input.getTime())
  return typeof input === "string" && ISO_CALENDAR_PREFIX.test(input) &&
    !Number.isNaN(new Date(input).getTime())
}

/**
 * The next time the clock reads `hour`:00 UTC after `now`: later today when that hour has not come
 * yet, tomorrow when it is now or past. Use it for the first run of a nightly job.
 *
 * @param now The moment to count from. It is not changed.
 * @param hour A whole hour, 0 to 23.
 * @throws {RangeError} When `hour` is not a whole number from 0 to 23.
 */
export function nextUtcHour(now: Date, hour: number): Date {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new RangeError(`hour must be a whole number from 0 to 23, got ${hour}`)
  }
  const next = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    hour,
  ))
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1)
  return next
}

/**
 * Normalise `YYYY.MM.DD` or `YYYY-MM-DD` to `YYYY-MM-DD`, rejecting impossible dates.
 *
 * Leap years are resolved properly (`2000-02-29` and `2024-02-29` pass; `1900-02-29` and
 * `2023-02-29` do not), which `Date` parsing would silently roll over into March. The calendar
 * check is `parseIsoDate` from `@spy4x/time/date`; year `0000` is refused besides.
 *
 * @returns the normalised date, or `null` when the input is not a real calendar date.
 */
export function normalizeCalendarDate(value: string): string | null {
  const match = CALENDAR_DATE.exec(value.trim())
  if (!match || match[1] === "0000") return null
  const date = `${match[1]}-${match[2]}-${match[3]}`
  try {
    parseIsoDate(date)
  } catch {
    return null
  }
  return date
}

/** Options for {@link formatTime}. */
export interface FormatTimeOptions {
  /** Always include the date, even for today. */
  full?: boolean
  /** Return only `HH:MM`. */
  timeOnly?: boolean
  /** IANA zone, e.g. `"Europe/Berlin"`. Defaults to the host zone. */
  timeZone?: string
}

/**
 * Injectable time source, so formatting and relative times are testable without a frozen host.
 *
 * The one home for the object-shaped clock: `platform/server/ports.ts`'s `ClockPort` is
 * now an alias of this type, and `realtime/clock.ts`'s `TimerClock` extends it with timer methods.
 * The function-shaped clock (`() => number`) lives in {@link NowFn}/{@link systemNow} below, and
 * `platform/rate-limit/memory.ts`'s deprecated `Clock`/`systemClock` are the same type as, and
 * delegate to, these.
 */
export interface Clock {
  /** Current instant in epoch milliseconds. */
  now(): number
}

/** The host clock. The only place `Date.now()` is read in this package. */
export const systemClock: Clock = { now: () => Date.now() }

/**
 * Injectable one-shot timer, so code that waits is testable without wall time.
 *
 * The one timer port of this repository. `platform/server/throttled-saver.ts`'s `TimerPort` and
 * `systemTimerPort` are now deprecated aliases of these. Four other timer shapes stay until 2.0
 * (#1215) replaces them with this one: `TimerAdapter` (`platform/browser/download.ts`),
 * `ProbeTimer` (`server/healthcheck.ts`), the `setTimer` option of `server/http/trusted-proxy.ts`,
 * and `TimerClock` (`realtime/clock.ts`).
 */
export interface TimerPort {
  /**
   * Runs `fn` once after `ms` milliseconds. Returns a handle accepted by
   * {@link TimerPort.clear}.
   */
  set(fn: () => void, ms: number): ReturnType<typeof setTimeout>
  /** Cancels the timer `handle` if it has not run yet; a handle that already ran is ignored. */
  clear(handle: ReturnType<typeof setTimeout>): void
}

/** The host's `setTimeout` and `clearTimeout`. */
export const systemTimerPort: TimerPort = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle),
}

/**
 * Monotonic millisecond clock, function-shaped rather than object-shaped — the home for the
 * `() => number` clock shape, which cannot be merged into {@link Clock} without breaking
 * a 1.x caller of one shape or the other. `platform/rate-limit/memory.ts`'s `Clock` is now the
 * same type as this one.
 */
export type NowFn = () => number

/**
 * The host clock, function-shaped. `platform/rate-limit/memory.ts`'s `systemClock` now delegates
 * to this constant.
 */
export const systemNow: NowFn = (): number => Date.now()

/** Locale and zone applied by {@link formatTime} and {@link timeAgo}. */
export interface TimeFormatOptions {
  /** IANA zone for the calendar day and clock time. Defaults to the host zone. */
  timeZone?: string
  /** BCP-47 tag. Defaults to `"en-GB"`, i.e. `DD/MM/YYYY` and 24-hour time. */
  locale?: string
}

const DEFAULT_LOCALE = "en-GB"

/**
 * Format an instant for display.
 *
 * Default form is `"Today 14:30"` when the instant falls on the current calendar day in the
 * target zone, otherwise `"12/03/2023 14:30"`. `full` forces the dated form; `timeOnly` returns
 * `HH:MM` alone. `null`, `undefined`, `0` and `""` render as `"-"`.
 *
 * The result depends on the time zone, so it is deliberately NOT reachable without one:
 * construct the formatter with an explicit `timeZone` to get a host-independent string.
 */
export class TimeFormatter {
  readonly #clock: Clock
  readonly #timeZone?: string
  readonly #locale: string

  /** Creates a formatter; `clock` gives "now" for relative times, the real clock by default. */
  constructor(options: { clock?: Clock } & TimeFormatOptions = {}) {
    this.#clock = options.clock ?? systemClock
    this.#timeZone = options.timeZone
    this.#locale = options.locale ?? DEFAULT_LOCALE
  }

  /** `HH:MM` in the given zone, or in the instance's zone when none is given. */
  timeOf(date: Date, timeZone?: string): string {
    return this.#timeOf(date, timeZone ?? this.#timeZone)
  }

  #timeOf(date: Date, timeZone?: string): string {
    return date.toLocaleTimeString(this.#locale, {
      hour: "2-digit",
      minute: "2-digit",
      timeZone,
    })
  }

  /**
   * Calendar-only comparison in one zone, so "today" never depends on the host's zone.
   *
   * Built from `formatToParts` rather than a `toLocaleDateString` string: the rendered string
   * depends on the locale's field order, which would make "same day" a locale question.
   */
  static #isSameDayInZone(a: Date, b: Date, timeZone?: string): boolean {
    const calendarDay = (date: Date): string => {
      const parts = new Intl.DateTimeFormat("en-US", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        timeZone,
      }).formatToParts(date)
      const field = (type: string) => parts.find((part) => part.type === type)?.value ?? ""
      return `${field("year")}-${field("month")}-${field("day")}`
    }
    return calendarDay(a) === calendarDay(b)
  }

  /**
   * Format an instant using this instance's zone and locale.
   *
   * `options.timeZone` overrides the instance zone for this call only.
   */
  format(
    date: undefined | null | number | string | Date,
    options: FormatTimeOptions = {},
  ): string {
    if (date === undefined || date === null || date === "" || date === 0) return "-"
    const target = new Date(date)
    if (Number.isNaN(target.getTime())) return "-"

    // The effective zone governs the clock time AND the "today" comparison: a per-call override
    // that only moved the clock but kept the instance's day would render "Today 18:05" for
    // yesterday.
    const timeZone = options.timeZone ?? this.#timeZone
    const clockTime = this.#timeOf(target, timeZone)
    if (options.timeOnly) return clockTime

    const isToday = TimeFormatter.#isSameDayInZone(
      target,
      new Date(this.#clock.now()),
      timeZone,
    )

    if (isToday && !options.full) return `Today ${clockTime}`

    const day = target.toLocaleDateString(this.#locale, {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      timeZone,
    })
    return `${day} ${clockTime}`
  }

  /**
   * Coarse relative time. Buckets: `"a moment ago"` under 10s, then seconds, minutes, hours,
   * days (up to 30), months (30-day months, up to 365 days) and years.
   *
   * Buckets are approximate by design — a "month" is 30 days and a "year" is 365 days.
   */
  ago(date: null | undefined | number | string | Date): string {
    if (date === null || date === undefined || date === "") return "-"
    const target = new Date(date)
    if (Number.isNaN(target.getTime())) return "-"
    const secondsPast = Math.floor((this.#clock.now() - target.getTime()) / 1000)

    if (secondsPast < 10) return "a moment ago"
    if (secondsPast < 60) return `${secondsPast} ${plural(secondsPast, "second")}`
    const minutesPast = Math.floor(secondsPast / 60)
    if (minutesPast < 60) return `${minutesPast} ${plural(minutesPast, "minute")}`
    const hoursPast = Math.floor(minutesPast / 60)
    if (hoursPast < 24) return `${hoursPast} ${plural(hoursPast, "hour")}`
    const daysPast = Math.floor(hoursPast / 24)
    if (daysPast < 30) return `${daysPast} ${plural(daysPast, "day")}`
    // Days 360–364 are twelve 30-day months but not yet a 365-day year, so the month bucket runs
    // to 365 days; otherwise they would read "0 years ago".
    const monthsPast = Math.floor(daysPast / 30)
    if (daysPast < 365) return `${monthsPast} ${plural(monthsPast, "month")}`
    const yearsPast = Math.floor(daysPast / 365)
    return `${yearsPast} ${plural(yearsPast, "year")}`
  }
}

function plural(count: number, unit: string): string {
  return count === 1 ? `${unit} ago` : `${unit}s ago`
}

/**
 * One-off {@link TimeFormatter#format} on the host clock.
 *
 * Pass `options.timeZone` whenever the output is asserted or cached — without it the result
 * follows the host zone and is not reproducible.
 */
export function formatTime(
  date: undefined | null | number | string | Date,
  options: FormatTimeOptions & TimeFormatOptions & { clock?: Clock } = {},
): string {
  const { clock, timeZone, locale, ...format } = options
  return new TimeFormatter({ clock, timeZone, locale }).format(date, format)
}

/** One-off {@link TimeFormatter#ago} on the host clock. */
export function timeAgo(date: null | undefined | number | string | Date): string {
  return new TimeFormatter().ago(date)
}
