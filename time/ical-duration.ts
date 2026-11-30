/**
 * The iCalendar duration (`P1DT2H`) as this package reads and writes it. Private to the package:
 * not an entry point.
 *
 * One pattern holds the grammar. Reading is lenient, as for any text from another app: any case,
 * weeks next to days, and a time that skips a unit. Writing is checked by {@link isRfcDuration},
 * stated on the same parts.
 * @module
 */

/** Sign, then weeks, days, hours, minutes and seconds, each optional. */
const PARTS = /^([+-]?)P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i

/** Milliseconds of one week, day, hour, minute and second, in the order of {@link Duration}. */
const UNIT_MS = [604_800_000, 86_400_000, 3_600_000, 60_000, 1_000]

/** A duration split into its parts. */
export interface Duration {
  /** Whether it starts with `-`. */
  negative: boolean
  /** Weeks, days, hours, minutes and seconds; `undefined` where the text has no such part. */
  units: (number | undefined)[]
}

/** The parts of `text`, whether it is in the grammar or not, with whether it has a `T`. */
function parts(text: string): (Duration & { time: boolean }) | undefined {
  const match = PARTS.exec(text)
  if (!match) return undefined
  return {
    negative: match[1] === "-",
    units: match.slice(2, 7).map((part) => part === undefined ? undefined : Number(part)),
    time: /T/i.test(text),
  }
}

/**
 * A duration as written by another app, or `undefined` when it is not one. Surrounding space is
 * ignored. It needs at least one unit, and a `T` needs a time after it (`P1DT` is refused).
 */
export function readDuration(text: string): Duration | undefined {
  const value = text.trim()
  const read = parts(value)
  if (!read || /T$/i.test(value) || read.units.every((unit) => unit === undefined)) {
    return undefined
  }
  return { negative: read.negative, units: read.units }
}

/**
 * A read duration in milliseconds, counting a day as 24 hours and a week as 168 hours.
 *
 * RFC 5545 counts days and weeks as calendar time, so across a daylight-saving change `P1D`
 * lasts 23 or 25 hours. This function knows no zone and stays exact only for hours, minutes and
 * seconds; a calendar-correct length needs the start's zone: add the days to the start's date in
 * that zone and measure from there.
 */
export function durationMs(duration: Duration): number {
  const total = UNIT_MS.reduce((sum, unit, index) => sum + (duration.units[index] ?? 0) * unit, 0)
  return duration.negative ? -total : total
}

/**
 * Whether `text` is an RFC 5545 `dur-value`, upper-case: weeks alone, or days with an optional
 * time, or a time. A time runs hours, minutes, seconds without a gap, so `PT1H1S` is refused.
 * Every duration this package writes passes it.
 */
export function isRfcDuration(text: string): boolean {
  const read = parts(text)
  if (!read || /[a-z]/.test(text)) return false
  const [weeks, days, hours, minutes, seconds] = read.units
  if (weeks !== undefined) {
    return !read.time && [days, hours, minutes, seconds].every((unit) => unit === undefined)
  }
  if (!read.time) return days !== undefined
  if (hours === undefined && minutes === undefined && seconds === undefined) return false
  return !(hours !== undefined && seconds !== undefined && minutes === undefined)
}
