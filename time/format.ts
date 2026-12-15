/**
 * One set of formatters for a person's settings: their region format, their time zone and their
 * 12- or 24-hour clock, each "automatic" (the device's own) when not set.
 *
 * Every date, time and number an app shows goes through the functions {@link createFormatters}
 * returns, so a person in Berlin with a German region format sees `17.10.2026, 15:45` on every
 * screen, and the same person travelling with "automatic" time zone sees the local time of the
 * place they are in. Everything is `Intl`; nothing reads the host `TZ` except the "automatic"
 * default, which a test replaces through `device`, and a string that is neither the `YYYY-MM-DD` form
 * {@link DateInput} names nor carries an offset, which `Date` may read in the host's zone (see {@link DateInput}).
 *
 * @example
 * ```ts
 * declare const note: { updatedAt: Date }
 *
 * const format = createFormatters({ locale: "de-DE", timeZone: null, hourCycle: "h23" })
 * format.dateTime(note.updatedAt) // "17.10.2026, 15:45"
 * format.relative(note.updatedAt) // "vor 5 Minuten"
 * ```
 *
 * @module
 */

import { isValidTimeZone, zonedDateTime } from "./tz.ts"

/** A clock: `h12` shows `3:45 PM`, `h23` shows `15:45`. */
export type HourCycle = "h12" | "h23"

/** A date's length, as `Intl.DateTimeFormat`'s `dateStyle`: `17/10/2026` … `Saturday 17 October 2026`. */
export type DateLength = "short" | "medium" | "long" | "full"

/** A person's display settings. `null` or a missing field means "automatic": the device's own. */
export interface FormatSettings {
  /** A BCP 47 tag for the region format, e.g. `de-DE`. */
  locale?: string | null
  /** An IANA zone, e.g. `Europe/Berlin`. */
  timeZone?: string | null
  /** The clock. Automatic follows the region format. */
  hourCycle?: HourCycle | null
}

/** What "automatic" resolves to. */
export interface DeviceFormat {
  /** The device's BCP 47 region format, e.g. `de-DE`. */
  locale: string
  /** The device's IANA zone, e.g. `Europe/Berlin`. */
  timeZone: string
}

/** Options for {@link createFormatters}. */
export interface CreateFormattersOptions {
  /** The device's locale and zone. Default: what this runtime's `Intl` reports. */
  device?: DeviceFormat
  /** The current time in epoch milliseconds, for {@link Formatters.relative}. Default `Date.now`. */
  now?: () => number
}

/**
 * A value a formatter accepts: a `Date`, epoch milliseconds or a string.
 *
 * A string without an offset is read in the formatter's zone, never the host's: a plain
 * `YYYY-MM-DD` date as midnight of that calendar day, so it prints as written in every zone, and a
 * `YYYY-MM-DDTHH:MM` date and time (a space for the `T`, seconds and a fraction allowed) as that
 * wall time there. A wall time the clock skips reads as the first time after the jump, one it shows
 * twice as the earlier, and a date or time the calendar does not have formats as `-`. Any other
 * string goes to `Date`: give it an offset (`Z`, `+02:00`), or `Date` may read it in the host's
 * zone.
 */
export type DateInput = Date | number | string | null | undefined

/**
 * The formatters for one person's settings. A missing or unreadable date formats as `-`.
 *
 * Only {@link createFormatters} produces it; no app implements it. It may gain members in a minor
 * release, so build a test double from `createFormatters(...)`, spreading it and overriding what
 * the test needs, never by writing the interface out by hand.
 */
export interface Formatters {
  /** The locale in use, after "automatic" and an unknown tag fell back to the device's. */
  readonly locale: string
  /** The zone in use, after "automatic" and an unknown zone fell back to the device's. */
  readonly timeZone: string
  /** The clock in use, or `undefined` when the region format decides. */
  readonly hourCycle: HourCycle | undefined
  /** The calendar date, `17 Oct 2026` at the default `medium` length. */
  date(value: DateInput, length?: DateLength): string
  /** The time of day in hours and minutes, `15:45` or `3:45 PM`. */
  time(value: DateInput): string
  /** Date and time, `17 Oct 2026, 15:45` at the default `medium` date length. */
  dateTime(value: DateInput, length?: DateLength): string
  /** A day without its year, `17 Oct` or `Oct 17`: the label of a chart's axis. */
  dayMonth(value: DateInput): string
  /**
   * The month's short name, `Nov` or `nov.`: the label of a month in a strip or a chart's axis.
   * With its year, `November 2026`, a month comes from `periodLabel` in `./period.ts`.
   */
  month(value: DateInput): string
  /**
   * The exact instant to the second, with the zone named as the region format writes it:
   * `17 Oct 2026, 14:05:09 UTC` from {@link Formatters.utc}. For a log a reader matches against
   * other logs.
   */
  exact(value: DateInput): string
  /** Distance from now in the largest fitting unit: `5 minutes ago`, `yesterday`, `in 2 weeks`. */
  relative(value: DateInput): string
  /** A number in the region format, `1,234.5` or `1.234,5`. */
  number(value: number, options?: Intl.NumberFormatOptions): string
  /**
   * The same region format and clock in UTC: a day a server counted in UTC (a chart's bucket)
   * keeps its own date wherever the reader is.
   */
  utc(): Formatters
}

const EMPTY = "-"

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * Build the formatters for a person's settings.
 *
 * Settings arrive from storage and from other devices, so none of them is trusted: an unknown
 * locale tag or zone name falls back to the device's instead of throwing.
 */
export function createFormatters(
  settings: FormatSettings = {},
  options: CreateFormattersOptions = {},
): Formatters {
  const device = options.device ?? deviceFormat()
  const now = options.now ?? Date.now
  const locale = supportedLocale(settings.locale) ?? supportedLocale(device.locale) ?? "en-GB"
  const timeZone =
    [settings.timeZone, device.timeZone].find((zone): zone is string =>
      typeof zone === "string" && isValidTimeZone(zone)
    ) ?? "UTC"
  const hourCycle = settings.hourCycle === "h12" || settings.hourCycle === "h23"
    ? settings.hourCycle
    : undefined

  const dateFormats = new Map<string, Intl.DateTimeFormat>()
  const dateFormat = (key: string, format: Intl.DateTimeFormatOptions) => {
    let cached = dateFormats.get(key)
    if (!cached) {
      cached = new Intl.DateTimeFormat(locale, { ...format, timeZone })
      dateFormats.set(key, cached)
    }
    return cached
  }
  const clock = hourCycle ? { hourCycle } : {}
  const numbers = new Intl.NumberFormat(locale)
  const relativeFormat = new Intl.RelativeTimeFormat(locale, { numeric: "auto" })

  return {
    locale,
    timeZone,
    hourCycle,
    date(value, length = "medium") {
      const instant = toInstant(value, timeZone)
      return instant === null
        ? EMPTY
        : dateFormat(`d${length}`, { dateStyle: length }).format(instant)
    },
    time(value) {
      const instant = toInstant(value, timeZone)
      return instant === null
        ? EMPTY
        : dateFormat("t", { timeStyle: "short", ...clock }).format(instant)
    },
    dateTime(value, length = "medium") {
      const instant = toInstant(value, timeZone)
      return instant === null
        ? EMPTY
        : dateFormat(`dt${length}`, { dateStyle: length, timeStyle: "short", ...clock })
          .format(instant)
    },
    dayMonth(value) {
      const instant = toInstant(value, timeZone)
      return instant === null
        ? EMPTY
        : dateFormat("dm", { day: "numeric", month: "short" }).format(instant)
    },
    month(value) {
      const instant = toInstant(value, timeZone)
      return instant === null ? EMPTY : dateFormat("m", { month: "short" }).format(instant)
    },
    exact(value) {
      const instant = toInstant(value, timeZone)
      return instant === null
        ? EMPTY
        : dateFormat("x", { dateStyle: "medium", timeStyle: "long", ...clock }).format(instant)
    },
    relative(value) {
      const instant = toInstant(value, timeZone)
      if (instant === null) return EMPTY
      const [amount, unit] = relativeUnit(instant - now())
      return relativeFormat.format(amount, unit)
    },
    number(value, format) {
      return format ? new Intl.NumberFormat(locale, format).format(value) : numbers.format(value)
    },
    utc() {
      return createFormatters({ locale, timeZone: "UTC", hourCycle }, options)
    },
  }
}

/**
 * The clock a region format uses on its own: `h12` (`3:45 PM`) for `en-US`, `h23` (`15:45`) for
 * `de-DE`. A settings screen shows it as what "automatic" means. A tag this runtime does not
 * support reads as `en-GB`, like {@link createFormatters}, so the answer never depends on the host.
 */
export function regionHourCycle(locale: string): HourCycle {
  const cycle = new Intl.DateTimeFormat(supportedLocale(locale) ?? "en-GB", { hour: "numeric" })
    .resolvedOptions().hourCycle
  return cycle === "h11" || cycle === "h12" ? "h12" : "h23"
}

/** The device's locale and zone, as this runtime's `Intl` reports them. */
export function deviceFormat(): DeviceFormat {
  const resolved = new Intl.DateTimeFormat().resolvedOptions()
  return { locale: resolved.locale, timeZone: resolved.timeZone ?? "UTC" }
}

function supportedLocale(tag: string | null | undefined): string | undefined {
  if (typeof tag !== "string" || tag === "") return undefined
  try {
    return Intl.DateTimeFormat.supportedLocalesOf([tag])[0]
  } catch {
    return undefined // not a well-formed tag
  }
}

/** A date, or a date and time, without an offset: read in the formatter's zone. */
const WALL_CLOCK = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::([0-5]\d(?:\.\d+)?))?)?$/

/** Epoch milliseconds of a value, or `null` when it is missing or unreadable. See {@link DateInput}. */
function toInstant(value: DateInput, timeZone: string): number | null {
  if (value === null || value === undefined || value === "") return null
  const wall = typeof value === "string" ? WALL_CLOCK.exec(value) : null
  if (wall) {
    const [, date, time = "00:00", seconds = "0"] = wall
    try {
      return zonedDateTime(date, time, timeZone).getTime() + Math.floor(Number(seconds) * 1000)
    } catch {
      return null // a date or time the calendar does not have
    }
  }
  const time = new Date(value).getTime()
  return Number.isNaN(time) ? null : time
}

/**
 * The largest unit the distance fills, rounded: 90 seconds is `2 minutes`, 36 hours is `2 days`.
 * A week is 7 days, a month 30 and a year 365, like every relative label people read.
 *
 * The size is rounded before the sign goes back on, so the past and the future read alike: 36 hours
 * is `2 days ago` and `in 2 days`. A distance that rounds up to the next unit's threshold takes the
 * next unit: 59.6 seconds is `1 minute`, never `60 seconds`; 23.6 hours is `yesterday`.
 */
function relativeUnit(distance: number): [number, Intl.RelativeTimeFormatUnit] {
  const abs = Math.abs(distance)
  const sign = distance < 0 ? -1 : 1
  for (const [unit, size, below] of RELATIVE_UNITS) {
    const amount = Math.round(abs / size)
    if (abs < below && amount * size < below) return [sign * amount, unit]
  }
  return [sign * Math.round(abs / (365 * DAY)), "year"]
}

/** Each unit, its length, and the distance below which it is the largest that fits. */
const RELATIVE_UNITS: [Intl.RelativeTimeFormatUnit, number, number][] = [
  ["second", SECOND, MINUTE],
  ["minute", MINUTE, HOUR],
  ["hour", HOUR, DAY],
  ["day", DAY, 7 * DAY],
  ["week", 7 * DAY, 30 * DAY],
  ["month", 30 * DAY, 365 * DAY],
]
