/**
 * IANA time zone math on `Intl` — the platform's own tzdata, zero dependencies.
 *
 * Two different questions live in this module and conflating them is the usual
 * source of off-by-one-hour bugs:
 *
 * - a **wall clock in `tz`** — a `YYYY-MM-DD` + `HH:MM` pair as a human in that
 *   zone reads it (a booking time). This is not an instant on its own; it
 *   becomes one only once `tz` is attached. `zonedDateTime` converts it.
 * - an **instant** — a `Date`, one unambiguous point in UTC. Formatting an
 *   instant in a foreign `tz` (a guest's timezone, an email footer) is what the
 *   `*InTz` and `formatInstant*` functions do.
 *
 * Every zone-aware function takes an explicit IANA zone. Nothing here reads the host `TZ`,
 * so results are identical on every machine and in every CI container.
 *
 * Locale comes for free for display text: the formatters are `Intl`-based, so
 * the only thing that pins a language today is the hard-coded `"en-GB"` tag
 * on {@link zonedFormatter}. Two other formatters carry their own, separate
 * `"en-GB"` — {@link offsetFormatter} and {@link canonicalWallClockFormatter}
 * — and theirs must never change to whatever `zonedFormatter`'s becomes:
 * `zonedDateTime`'s correctness depends on reading `Intl`'s output back as
 * data, not on displaying it, and only a formatter no caller can reach stays
 * safe to parse. See {@link CANONICAL_LOCALE}.
 *
 * Zone-free calendar arithmetic on a plain `YYYY-MM-DD` date lives in `./date.ts`. {@link addDays}
 * is the one function here whose zone is optional: without one it is that module's day step.
 *
 * Out of scope: date parsing, durations, recurring rules, `Date` arithmetic in
 * the host zone, and anything that needs sub-minute offset precision.
 *
 * ```ts
 * import { zonedDateTime } from "@spy4x/time/tz"
 * import { createFormatters } from "@spy4x/time/format"
 *
 * // A stored booking: a wall clock, the zone it was made in, the guest's zone.
 * const instant = zonedDateTime("2026-08-28", "10:00", "Europe/Berlin")
 * createFormatters({ locale: "en-GB", timeZone: "Europe/Berlin" }).dateTime(instant, "full")
 * // "Friday, 28 August 2026 at 10:00"
 * ```
 *
 * ## Why `Intl` and not a date library
 *
 * Everything in `time/tz` is built on `Intl.DateTimeFormat`, not `Temporal`.
 * `Temporal` is newer, has a cleaner API, and is already built into Deno (2.9.7
 * needs no flag) — but this module is meant to run in browsers too, and browser
 * support for `Temporal` is not yet reliable enough to depend on. `Intl` is what
 * every target runtime already has. Revisit this once `Temporal` is broadly
 * available in browsers; until then, `Intl` stays.
 *
 * Three more consequences of the `Intl` choice:
 *
 * - **Zero dependencies, zero bundled tzdata.** `Intl` reads the runtime's own
 *   tzdata, which is already installed, already patched when a government changes
 *   its rules, and already correct for historical dates outside the fractional-
 *   minute LMT era (see [Not in scope](#not-in-scope)). The alternatives —
 *   `date-fns-tz`, Luxon — each carry a copy of the tz database and a release
 *   cadence to match. This module retires that dependency class rather than
 *   adding to it.
 * - **A display-locale parameter is genuinely safe to add, because two other
 *   formatters can never see it.** The display formatters (`formatDateTimeLong`
 *   and friends, including `isoDateInTz`/`hhmmInTz`) are built on locale data,
 *   not string assembly, so the same code could produce
 *   `"Friday, 28 August 2026 at 10:00"` in `en-GB` and
 *   `"Freitag, 28. August 2026 um 10:00"` in `de-DE` if a locale parameter were
 *   added — the locale tag is fixed inside each formatter today because nothing
 *   yet consumes a second one, not because it would be hard to add. Two
 *   computations must never see that parameter, because they turn `Intl`'s
 *   output back into data instead of displaying it, and `Intl` renders both
 *   differently per locale: the UTC offset `zonedDateTime` derives its instant
 *   from (`en-GB` renders `Asia/Kolkata`'s offset as `"GMT+5:30"`, `fr-FR` as
 *   `"UTC+5:30"`, `ar-EG` with Arabic-indic digits — an unread offset silently
 *   becomes zero), and the wall clock `zonedDateTime` screens its candidates
 *   against (the same digit substitution would apply to a year, month, day,
 *   hour and minute compared as ASCII text). Both live in their own formatters
 *   — `time/tz.ts`'s `offsetFormatter` and `canonicalWallClockFormatter`, both
 *   pinned to `en-GB` — outside the option-set table `formatDateTimeLong` and
 *   `isoDateInTz`/`hhmmInTz` share, so a locale parameter added to that table
 *   cannot reach either one. Verified by forcing `zonedFormatter`'s own locale
 *   to `ar-EG`: `zonedDateTime` keeps resolving every case in its test suite
 *   correctly, because it depends on neither `zonedFormatter` nor the display
 *   functions built on it.
 * - **Determinism is the caller's job, and here it is enforced.** The runtime's
 *   tzdata is the ICU build, not the host. Every function takes an explicit IANA
 *   zone and none of them read the host `TZ` or the host clock, so the suite
 *   produces identical results on a laptop in Asia/Bangkok and in a UTC CI
 *   container. The only two functions that read the clock are `todayInTz`, and
 *   `isoDateInTz`/`hhmmInTz` when given a `Date` the caller made.
 *
 * Cost: output text is ICU's, not yours. A different ICU version can change a
 * separator or an abbreviation. Where that matters, the tests pin the exact string
 * — `formatInstantLong` asserting `" at "` is a pinned contract, not decoration.
 *
 * ## Two things that are not the same thing
 *
 * Most timezone bugs are one of these being used as the other.
 *
 * **A wall clock in `tz`** is a `YYYY-MM-DD` plus `HH:MM` that a human in that zone
 * reads off a calendar and a clock face: `"2026-08-28"` `"10:00"` in
 * `Europe/Berlin`. It is _not_ an instant until a zone is attached to it — the same
 * pair means a different moment in every zone, and there is no tzdata-independent
 * answer. `zonedDateTime(date, time, tz)` attaches the zone and returns the UTC
 * `Date`. All the formatters that take a `date` + `time` + `tz` triple are built on
 * it, and `addDays`, `dayOfWeek`, `formatDateLong` anchor at noon for the same
 * reason.
 *
 * **An instant** is a `Date`: one unambiguous point on the timeline, no zone
 * attached. `formatInstantLong` / `formatInstantShort` render an instant _as_ a
 * particular zone — the guest's, the host's, the recipient's. The rendering is a
 * display choice and the instant is unchanged by it. `isoDateInTz` and `hhmmInTz`
 * are the raw pieces of that rendering when you need the value rather than a
 * sentence.
 *
 * So: `zonedDateTime` goes wall clock → instant. `formatInstant*` goes instant →
 * wall clock. `formatDateTimeLong` composes both and is a no-op round trip, which
 * is exactly what makes it a good assertion in a test.
 *
 * ## DST anchoring
 *
 * Two functions depend on an anchor, and both would be subtly wrong without it.
 *
 * **`addDays` anchors at noon**, and that anchoring _is_ the DST fix. Calendar days
 * are not 86,400 seconds: on a transition day a day is 23 or 25 hours long.
 * Adding `n * 86_400_000` to a local midnight crosses the transition and lands an
 * hour into the wrong day — Berlin's `2026-03-28 00:00` is 23:00Z on the 27th, and
 * `+ 86_400_000` from there is 01:00 on the 29th, so the 29th gets skipped
 * entirely. Anchoring at local noon and moving the _UTC_ date by `n` stays within
 * 12 hours of the transition in either direction, so the resulting instant is
 * always inside the intended local day, and re-reading that day in `tz` yields the
 * neighbouring calendar date. Midday is the anchor because no populated zone
 * transitions at noon, so no date arithmetic can land in a gap. The tests cover
 * both directions — forward over the spring transition and backward over the
 * fall-back transition — because the bug is directional and a test that only
 * walks one way passes with the anchor removed.
 *
 * **`dayOfWeek`, `formatDateLong` anchor at noon** for the same reason, one step
 * weaker. Nothing transitions at noon, so a date-only conversion anchored there
 * has twelve hours of margin on either side and can never land in a gap; anchored
 * at `00:00` it would be inside the gap for a zone that jumps at or near midnight.
 * `America/Santiago` does: its `2026-09-06 00:00` does not exist, and a
 * date-anchored conversion there reports `01:00`.
 *
 * **`zonedDateTime` has no anchor, because a booking time cannot be moved.** It
 * resolves the requested wall clock by screening candidates rather than shifting
 * to a safe hour. Where the wall clock is ambiguous or nonexistent, the convention
 * is explicit and tested:
 *
 * | Case                                        | Example                   | Result                                              |
 * | ------------------------------------------- | ------------------------- | --------------------------------------------------- |
 * | Fall-back overlap, wall clock occurs twice  | Berlin `2026-10-25 02:30` | earlier instant, `00:30Z` (CEST)                    |
 * | Spring-forward gap, wall clock never occurs | Berlin `2026-03-29 02:30` | shifted forward by the gap, `01:30Z`, reads `03:30` |
 * | Ordinary wall clock                         | Berlin `2026-08-28 10:00` | the only instant reading it, `08:00Z`               |
 *
 * That is Temporal's `"compatible"` disambiguation in both branch cases. A
 * single-pass conversion, reading the zone offset at the wall clock treated as UTC,
 * would be an hour late or early for the weeks around a transition.
 *
 * **`resolveWallClock` says which case applies.** A caller that must know whether
 * a wall clock is skipped or repeated — a booking page hiding slots in the gap, a
 * range picker offering both occurrences of a repeated hour — asks
 * `resolveWallClock(date, time, tz)`. It shares `zonedDateTime`'s candidate
 * screening, so its `instant` is always `zonedDateTime`'s answer and its errors
 * are the same `RangeError`s:
 *
 * ```ts
 * import { resolveWallClock, WallClockKind } from "@spy4x/time/tz"
 *
 * resolveWallClock("2026-10-25", "02:30", "Europe/Berlin")
 * // { kind: WallClockKind.Overlap, instant: 00:30Z, later: 01:30Z }
 * resolveWallClock("2026-03-29", "02:30", "Europe/Berlin")
 * // { kind: WallClockKind.Gap, instant: 01:30Z } — the shifted-forward instant only
 * ```
 *
 * `Gap` means a forward clock change skipped the wall clock, and `Overlap` means a
 * backward clock change repeats it. The change need not be daylight saving: Apia
 * skipped 2011-12-30 and Kwajalein 1993-08-21 by changing their standard offset.
 * A gap carries only the shifted-forward instant; a caller who wants the reading
 * before the change subtracts the gap itself.
 *
 * `zonedDateTime` also rejects a `date` + `time` that does not exist on the
 * Gregorian calendar — `"2026-02-30"`, `"2026-13-01"`, `"25:00"`, and a year
 * `Date.UTC` would fold into 19xx (`"0099"` becomes 1999) all throw a
 * `RangeError` rather than silently landing on the nearest date `Date.UTC`
 * happens to roll over into. It separately rejects a historical wall clock whose
 * zone offset is not aligned to a whole minute (`Africa/Monrovia` before 1972,
 * for example): this module is minute resolution only, so such a request is
 * refused rather than answered up to a minute wrong.
 *
 * **`time/tz` — timezone features.**
 *
 * - **Durations and arithmetic in the host zone.** `addDays` moves a calendar date. Elapsed-time math
 *   belongs on epoch milliseconds where no zone can interfere.
 * - **Sub-minute offsets.** `tzOffsetMinutes` is minute resolution, so historical LMT offsets (which
 *   carry seconds) are not resolved to the minute; `zonedDateTime` rejects a wall clock that would need
 *   one rather than answering up to a minute wrong. A scheduling library does not need them.
 * - **Validation of anything but a zone name.** `isValidTimeZone` answers whether the runtime knows the
 *   zone; it does not check that a date and time exist — that is `zonedDateTime`'s own, separate check.
 * - **Localisation of the display locale, never the two formatters `zonedDateTime` reads back as
 *   data.** The display formatters' locale tag — including `isoDateInTz`'s and `hhmmInTz`'s — is
 *   fixed to `"en-GB"` today, and adding a parameter is genuinely straightforward: `zonedDateTime`
 *   does not call either of them. It reads its own offset formatter and its own wall-clock
 *   formatter, both pinned to `en-GB` permanently and on purpose, because parsing `Intl`'s output
 *   back into data only works for the one locale the parser was written against — see
 *   [Why `Intl` and not a date library](#why-intl-and-not-a-date-library).
 * - **`Date` objects as the public currency for wall clocks.** They cannot represent one, which is the
 *   whole point.
 *
 * ## Naming a zone
 *
 * ```ts
 * import { canonicalTimeZoneOr, zoneCity, zoneLabel, zoneOffsetLabel } from "@spy4x/time/tz"
 *
 * canonicalTimeZoneOr("japan", "UTC") // "Asia/Tokyo"
 * zoneCity("America/New_York") // "New York"
 * zoneOffsetLabel("Asia/Kolkata", new Date("2026-01-15T12:00:00Z")) // "UTC+5:30"
 * zoneOffsetLabel("America/New_York", new Date("2026-07-15T12:00:00Z")) // "UTC-4"
 * zoneLabel("Europe/Berlin", new Date("2026-07-15T12:00:00Z")) // "Berlin, Europe\u00a0· GMT+2"
 * zoneLabel("Mars/Base", new Date()) // "Mars/Base": an unknown zone comes back as its name
 * ```
 *
 * `zoneLabel` takes the offset word (`prefix`) and a `join` function for a language that writes the
 * city, area and offset in another order. Neither it nor `zoneOffsetLabel` throws for a zone this
 * runtime does not know: both return the name, because a stored zone from another device must not
 * break the page that shows it.
 *
 * `canonicalTimeZone` renames only a slash-less alias. It returns a name the runtime lists as it is,
 * resolves slash-less aliases (`Japan` becomes `Asia/Tokyo`, `GMT` becomes `UTC`), and fixes letter case when `Intl` spells the same name
 * (`america/new_york`); a miscased name that `Intl` would rename (`asia/kolkata`) comes back unchanged.
 * For any other spelling it asks `Intl` and keeps
 * the answer only if it is the same name in other casing; otherwise it returns the input unchanged.
 * ICU decides which name is canonical, and Deno's answers `Asia/Calcutta` for `Asia/Kolkata`, so
 * following it would turn modern names into legacy ones. The consequence: `US/Eastern` and
 * `Asia/Calcutta` stay as written. To ask whether two names mean the same rules, compare their
 * offsets. `zoneOffsetLabel` needs an instant because daylight saving time moves the offset; pass a
 * fixed `Date` in tests.
 *
 * @module
 */

import { formatIsoDate, parseIsoDate } from "./date.ts"
import { FORMATTER_CACHE_LIMIT, formatterCache } from "./formatter-cache.ts"

/**
 * The `Intl` option sets this module uses, without the zone. Frozen so a caller
 * cannot mutate a shared option object, and named so each one appears once.
 *
 * `hourCycle: "h23"` is load-bearing wherever an hour is rendered: the `Intl`
 * default for a "24-hour" format is locale-dependent, `h23` counts `00:00`–`23:59`
 * while `h24` counts `01:00`–`24:00` and renders midnight as `"24:00"` — the same
 * day, one day later, to any reader. The `en-GB`/`en-US` data installed in Deno
 * today resolves to `h23`, but that is a locale-data accident: `h24` is one ICU
 * update away, and `hour12: false` is defined to mean "not 12-hour", not `h23`.
 */
const optionSets = {
  longDateTime: {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  },
  longDate: { weekday: "long", day: "numeric", month: "long", year: "numeric" },
  timeOfDay: { hour: "2-digit", minute: "2-digit", hourCycle: "h23" },
  shortDateTime: {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  },
  isoDate: { year: "numeric", month: "2-digit", day: "2-digit" },
  shortWeekday: { weekday: "short" },
  longGeneric: { timeZoneName: "longGeneric" },
  longOffset: { timeZoneName: "longOffset" },
} as const satisfies Record<string, Intl.DateTimeFormatOptions>

type OptionSetName = keyof typeof optionSets

const zonedFormatters = formatterCache()

/**
 * A formatter for one option set and one zone, kept in a bounded cache.
 *
 * `Intl.DateTimeFormat` construction costs tens of microseconds, this module
 * builds one per formatted booking, and the option sets are a small fixed list.
 *
 * Both halves belong in the cache key. A key that names only the option set —
 * the obvious first draft — hands the Berlin formatter to a Los Angeles call and
 * returns a confidently wrong answer for the rest of the process. The zone is
 * interpolated last and neither zones nor locale tags contain a `:`, so
 * `locale:set:zone` cannot collide.
 *
 * The cache is process-local and the values are pure: a formatter holds no
 * mutable state and `format` never reads the host zone or clock, so this cannot
 * change a result, only how long it takes to get one. It is bounded (see
 * `formatter-cache.ts`), because zone spellings and locale tags come from callers.
 */
function zonedFormatter(
  set: OptionSetName,
  tz: string,
  locale = "en-GB",
): Intl.DateTimeFormat {
  return zonedFormatters(
    `${locale}:${set}:${tz}`,
    () => new Intl.DateTimeFormat(locale, { timeZone: tz, ...optionSets[set] }),
  )
}

/**
 * Pull a named part out of a `formatToParts` result.
 *
 * Throws on a missing part rather than defaulting to `"0"`: an absent part means
 * the options and the parse disagree, and a silent `"00:00"` would be a wrong
 * answer that looks like a valid one.
 */
function requiredPart(
  parts: Intl.DateTimeFormatPart[],
  type: Intl.DateTimeFormatPartTypes,
): string {
  const part = parts.find((candidate) => candidate.type === type)
  if (!part) throw new Error(`Intl did not produce a "${type}" part`)
  return part.value
}

const zoneValidity = new Map<string, boolean>()

/**
 * True when `tz` is a zone this runtime's tzdata knows.
 *
 * A value that is not a string, such as `undefined` from untyped JSON, is false: `Intl` would read
 * `undefined` as the host's zone and accept it.
 *
 * The one home for this probe: `@spy4x/platform/validation/predicates`'s
 * `isValidTimeZoneName` delegates here and is `@deprecated`.
 */
export function isValidTimeZone(tz: string): boolean {
  if (typeof tz !== "string") return false
  const cached = zoneValidity.get(tz)
  if (cached !== undefined) return cached
  let valid = true
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz })
  } catch {
    valid = false
  }
  // A rejected name can span a whole calendar document. Bound retained key length too.
  if (tz.length > 128) return valid
  if (zoneValidity.size >= FORMATTER_CACHE_LIMIT) zoneValidity.clear()
  zoneValidity.set(tz, valid)
  return valid
}

/**
 * `tz` when it is a real IANA zone, `fallback` otherwise.
 *
 * Use this at every boundary where a zone arrives from user input or from a
 * stored record — a stored `"Not/A_Timezone"` must not reach `Intl`, which
 * throws a `RangeError` and takes the whole request down.
 */
export function validTimeZoneOr(tz: string | undefined, fallback: string): string {
  return tz && isValidTimeZone(tz) ? tz : fallback
}

/**
 * Format the wall clock `date` + `time` in `tz` as a long human string.
 *
 * Example: `formatDateTimeLong("2026-08-28", "10:00", "Europe/Berlin")` is
 * `"Friday, 28 August 2026 at 10:00"`. The separator is `" at "` — verified
 * against the `en-GB` locale data in the test suite, not assumed.
 *
 * @deprecated Use `createFormatters({ locale: "en-GB", timeZone: tz, hourCycle: "h23" })
 *   .dateTime(zonedDateTime(date, time, tz), "full")`
 *   from `@spy4x/time/format`. It goes in 2.0.
 */
export function formatDateTimeLong(date: string, time: string, tz: string): string {
  return formatInstantLong(zonedDateTime(date, time, tz), tz)
}

/**
 * Format an instant in `tz` as a long human string: `"Friday, 28 August 2026 at 04:00"`.
 *
 * @param locale A BCP 47 tag for the wording. Default `en-GB`, which the other formatters keep.
 * @deprecated Use `createFormatters({ locale, timeZone: tz, hourCycle: "h23" }).dateTime(instant,
 *   "full")` from `@spy4x/time/format`. It goes in 2.0. The `en-GB` wording is the same; another
 *   locale may write the hour without its leading zero.
 */
export function formatInstantLong(instant: Date, tz: string, locale = "en-GB"): string {
  return zonedFormatter("longDateTime", tz, locale).format(instant)
}

/**
 * Format a date as `"Friday, 28 August 2026"` — the date-only row of a confirmation view.
 *
 * @deprecated Use `createFormatters({ locale: "en-GB", timeZone: tz, hourCycle: "h23" })
 *   .date(zonedDateTime(date, "12:00", tz), "full")`
 *   from `@spy4x/time/format`. It goes in 2.0.
 */
export function formatDateLong(date: string, tz: string): string {
  return zonedFormatter("longDate", tz).format(zonedDateTime(date, "12:00", tz))
}

/**
 * Format a wall clock as 24-hour time-of-day, `"11:00"`.
 *
 * Midnight is `"00:00"`, never `"24:00"` — see the `hourCycle` note in
 * {@link hhmmInTz}.
 *
 * @deprecated Use `createFormatters({ locale: "en-GB", timeZone: tz, hourCycle: "h23" })
 *   .time(zonedDateTime(date, time, tz))`
 *   from `@spy4x/time/format`. It goes in 2.0.
 */
export function formatTimeOfDay(date: string, time: string, tz: string): string {
  return zonedFormatter("timeOfDay", tz).format(zonedDateTime(date, time, tz))
}

/**
 * Compact form for email subjects and buttons: `"Fri 28 Aug 04:00"`.
 *
 * @deprecated Use `createFormatters({ locale: "en-GB", timeZone: tz, hourCycle: "h23" })
 *   .dateTime(zonedDateTime(date, time, tz))`
 *   from `@spy4x/time/format`. It goes in 2.0.
 *   Its wording differs: `"28 Aug 2026, 04:00"`.
 */
export function formatDateTimeShort(date: string, time: string, tz: string): string {
  return formatInstantShort(zonedDateTime(date, time, tz), tz)
}

/**
 * Compact form of an instant in `tz`: `"Fri 28 Aug 04:00"`.
 *
 * `Intl` emits `"Fri, 28 Aug, 04:00"`; the comma after the weekday is dropped
 * so the string reads as one phrase. Only that first comma is touched — a
 * locale that also separates the time with a comma is preserved.
 *
 * @deprecated Use `createFormatters({ locale: "en-GB", timeZone: tz, hourCycle: "h23" })
 *   .dateTime(instant)`
 *   from `@spy4x/time/format`. It goes in 2.0.
 *   Its wording differs: `"28 Aug 2026, 04:00"`.
 */
export function formatInstantShort(instant: Date, tz: string): string {
  const formatted = zonedFormatter("shortDateTime", tz).format(instant)
  return formatted.replace(/^([^,]+),/, "$1")
}

/** `YYYY-MM-DD` for today in `tz`. */
export function todayInTz(tz: string): string {
  return isoDateInTz(new Date(), tz)
}

/** `YYYY-MM-DD` as `tz` reads the instant `instant`. */
export function isoDateInTz(instant: Date, tz: string): string {
  const parts = zonedFormatter("isoDate", tz).formatToParts(instant)

  // Padded because `Intl` prints a year below 1000 without leading zeros
  // (`"500"`), which is not `YYYY-MM-DD` and which `zonedDateTime` rejects.
  const year = requiredPart(parts, "year").padStart(4, "0")
  const month = requiredPart(parts, "month")
  const day = requiredPart(parts, "day")
  return `${year}-${month}-${day}`
}

/**
 * `HH:MM` as `tz` reads the instant `instant`.
 *
 * `hourCycle: "h23"` is load-bearing here, see the note on {@link optionSets}.
 */
export function hhmmInTz(instant: Date, tz: string): string {
  const parts = zonedFormatter("timeOfDay", tz).formatToParts(instant)

  const hour = requiredPart(parts, "hour")
  const minute = requiredPart(parts, "minute")
  return `${hour}:${minute}`
}

/**
 * The instant at which `tz`'s wall clock reads `date` + `time`.
 *
 * The conversion must obey one invariant: the result, read back in `tz`, shows
 * the requested wall clock. Getting that wrong is invisible for most of the
 * year and off by an hour for the weeks around a DST transition.
 *
 * `Intl` takes an instant and answers with a wall clock, so the inverse needs a
 * guess. The obvious guess — subtract the offset that `tz` reports at `naive`,
 * the wall clock read as if it were UTC — reads the offset at an instant that
 * is one whole offset away from the answer. For most of the year both instants
 * sit inside the same offset period and the guess is right. Near a transition
 * they straddle it, and the answer is off by an hour: in Berlin,
 * `2026-03-29 03:30` asked for the offset at 02:30 UTC, was told CET (+60,
 * still true at that instant), and returned 02:30 UTC — 04:30 local, an hour
 * late, on the first morning of summer time.
 *
 * The fix is to screen the candidates instead of trusting the guess: for each
 * offset the zone uses near `naive` the candidate is `naive - offset`, and the
 * candidate is only accepted if reading it back reproduces the requested wall
 * clock. Berlin's `2026-10-25 02:30` yields +120 and +60, giving the two
 * candidates 00:30Z and 01:30Z, both of which read `02:30`; Berlin's
 * `2026-03-29 01:30` yields the same pair, of which only 00:30Z reads `01:30`.
 * That screening is what removes the entire class of off-by-one-offset bugs,
 * and probing `naive` plus one day either side of it reports both sides of any
 * transition inside the 25-hour window the answer can occupy — including zones
 * that shift twice within a day, like Lord Howe's half-hour DST.
 *
 * Two wall clocks are not invertible, and every such case has to pick:
 *
 * - **fall-back overlap** — the wall clock exists twice, both candidates read
 *   it, and the **earlier** instant wins: the daylight-time occurrence, 00:30Z
 *   for Berlin's `02:30`. That is the pre-DST reading a person means by "the
 *   02:30 I booked" and matches Temporal's `"compatible"` disambiguation.
 * - **spring-forward gap** — the wall clock does not exist, so no candidate
 *   reproduces it and the requested value falls strictly between two candidate
 *   readings. The earliest candidate that has moved past the requested wall
 *   clock wins: Berlin's nonexistent `02:30` resolves to 01:30Z, which reads
 *   `03:30` local — the first candidate after the clock jumps from `02:00` to
 *   `03:00`. Also Temporal's `"compatible"` shift-forward, and it never
 *   returns a nonexistent local time.
 *
 * Both rules compare local date-times as `YYYY-MM-DD` + `HH:MM` strings, which
 * order identically to the values they denote precisely because the format is
 * fixed-width and zero-padded — so `time` is padded before use, and the year a
 * candidate reads back is padded to four digits, which keeps the order true
 * for every accepted year, 100 to 9999.
 *
 * `date` must be exactly `"YYYY-MM-DD"` and `time` exactly `"HH:MM"` —
 * zero-padded, no seconds, no surrounding whitespace — or the call throws
 * naming the format, not the zone: a shape mistake and an impossible date
 * fail for different reasons and the message says which one happened.
 * `date` and `time` must also name a wall clock that actually occurs on the
 * Gregorian calendar: `"2026-02-30"`, `"2026-13-01"` and `"25:00"` all throw,
 * as does a year outside 100–9999 (`Date.UTC` folds a two-digit year like
 * `99` into 1999 rather than rejecting it). A zone whose historical offset is
 * not aligned to a whole minute — `Africa/Monrovia` before 1972, for
 * example — also throws: no candidate below rounds back to the exact
 * requested wall clock, and this module answers at minute resolution or not
 * at all rather than up to a minute wrong.
 */
export function zonedDateTime(date: string, time: string, tz: string): Date {
  return new Date(screenCandidates(date, time, tz).chosenMs)
}

/** What {@link screenCandidates} found for one requested wall clock. */
interface ScreenedCandidates {
  /** The instant `zonedDateTime` returns, as epoch milliseconds. */
  chosenMs: number
  /** Every candidate that reads back as exactly the requested wall clock, ascending. */
  exactMs: number[]
}

/**
 * The candidate screening behind both {@link zonedDateTime} and
 * {@link resolveWallClock}, so the two agree by construction. Validates the
 * input, builds `naive - offset` for every offset the zone uses near `naive`,
 * and returns the chosen instant plus every candidate that reproduces the
 * requested wall clock exactly. Throws every error `zonedDateTime` documents.
 */
function screenCandidates(date: string, time: string, tz: string): ScreenedCandidates {
  // Checked before any parsing so a shape mistake is never mistaken for one
  // of the other two failure modes below: `"2026-6-15"` (not zero-padded),
  // `"12:00:30"` (seconds) and `"12:00 "` (trailing space) all reach
  // `Date.UTC` fine and denote a real calendar date, so neither the
  // impossible-date check nor the minute-resolution check would catch them —
  // they would instead fail the wall-clock string comparison later and blame
  // the zone's historical offset for what is actually a format problem.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
    throw new RangeError(
      `Expected date as "YYYY-MM-DD" and time as "HH:MM", got ${JSON.stringify({ date, time })}`,
    )
  }

  const [year, month, day] = date.split("-").map(Number)
  const [hour, minute] = time.split(":").map(Number)
  const naiveUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0)

  // `Date.UTC` is permissive — `"9999-99-99"` rolls over — so a non-finite
  // result is the only remaining signal that the numbers themselves are out
  // of any representable range. Rejecting it here is what keeps `Infinity`
  // from escaping as a `Date` and the comparison below from being made
  // against garbage.
  if (!Number.isFinite(naiveUtc)) {
    throw new RangeError(`Not a date and time: ${JSON.stringify({ date, time, tz })}`)
  }

  // `Date.UTC` is also permissive about a real-looking but impossible date: it
  // rolls "2026-02-30" into 2 March and "25:00" into 01:00 the next day rather
  // than rejecting either, and folds a two-digit year like `99` into 1999.
  // Reading the parts back off the UTC instant it produced and comparing them
  // against what was asked for is what turns that silent rollover into a
  // rejection.
  const probe = new Date(naiveUtc)
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day ||
    probe.getUTCHours() !== hour ||
    probe.getUTCMinutes() !== minute
  ) {
    throw new RangeError(`Not a real date and time: ${JSON.stringify({ date, time })}`)
  }

  // `naive - offset` for every offset the zone uses near `naive`, deduplicated:
  // one candidate on an ordinary day, two on a transition day, more only for a
  // zone that shifts twice within a day.
  const candidates: Date[] = []
  const seenOffsets = new Set<number>()

  for (const probeMs of [naiveUtc, naiveUtc - 86_400_000, naiveUtc + 86_400_000]) {
    const offsetMs = tzOffsetMinutes(new Date(probeMs), tz) * 60_000
    if (seenOffsets.has(offsetMs)) continue

    seenOffsets.add(offsetMs)
    candidates.push(new Date(naiveUtc - offsetMs))
  }

  // Not `isoDateInTz` + `hhmmInTz`: those are built on `zonedFormatter`, the
  // code path the display formatters use, and a locale parameter added there
  // later must not change which instant a booking resolves to. See
  // {@link CANONICAL_LOCALE}.
  const wallClock = (instant: Date): string => canonicalWallClock(instant, tz)

  const requested = `${date} ${time.padStart(5, "0")}`

  // Each candidate's wall clock is read once and both results come from that
  // one pass. Epoch milliseconds, not `Date` objects: `new Date(Infinity)` is
  // an invalid date that compares false against everything, so a `Date`
  // sentinel would swallow the candidates it was meant to seed.
  let earliestMs = Infinity
  const exactMs: number[] = []
  for (const candidate of candidates) {
    const reading = wallClock(candidate)
    if (reading < requested) continue

    earliestMs = Math.min(earliestMs, candidate.getTime())
    if (reading === requested) exactMs.push(candidate.getTime())
  }

  if (earliestMs === Infinity) {
    // Reachable, not a bug on its own: a handful of zones carry a historical
    // offset with a fractional minute (Africa/Monrovia's LMT was -00:44:30),
    // and this module is minute resolution only. No
    // candidate then rounds back to exactly the requested wall clock, so the
    // request is rejected rather than answered up to a minute wrong.
    throw new RangeError(
      `No instant reads as ${requested} in ${tz} at minute resolution ` +
        `(the zone's historical offset here may not be minute-aligned)`,
    )
  }

  if (exactMs.length > 1) exactMs.sort((a, b) => a - b)

  return { chosenMs: earliestMs, exactMs }
}

/** How often a wall clock occurs in a zone on its date. */
export enum WallClockKind {
  /** The wall clock occurs exactly once. */
  Unique = 1,
  /** The wall clock is skipped by a forward clock change and never occurs. */
  Gap = 2,
  /** The wall clock occurs twice because a backward clock change repeats it. */
  Overlap = 3,
}

/** The answer of {@link resolveWallClock}. */
export interface WallClockResolution {
  /** Whether the wall clock occurs once, never or twice. */
  kind: WallClockKind
  /**
   * The instant `zonedDateTime` returns for the same input: the only
   * occurrence, the earlier of two, or for a gap the shifted-forward instant.
   */
  instant: Date
  /** Overlap only: the later of the two occurrences. Absent otherwise. */
  later?: Date
}

/**
 * Tells whether `tz`'s wall clock reads `date` + `time` once, never or twice,
 * and gives the instants. The clock changes behind a gap or an overlap need
 * not be daylight-saving ones: Apia skipped 2011-12-30 and Kwajalein skipped
 * 1993-08-21 by changing their standard offset.
 *
 * Built on the same candidate screening as {@link zonedDateTime}, so
 * `instant` always equals `zonedDateTime(date, time, tz)`, and input rules and
 * errors are exactly the same `RangeError`s.
 *
 * - `Unique` — one candidate reads back as the requested wall clock.
 * - `Overlap` — two do, because a backward clock change repeats it; `instant`
 *   is the earlier and `later` the later one: Berlin's `2026-10-25 02:30`
 *   gives 00:30Z and 01:30Z.
 * - `Gap` — none does, because a forward clock change skips it; `instant` is
 *   the shifted-forward one: Berlin's `2026-03-29 02:30` gives 01:30Z, which
 *   reads `03:30`. There is no field for the reading before the change; a
 *   caller who wants it subtracts the gap.
 */
export function resolveWallClock(date: string, time: string, tz: string): WallClockResolution {
  const { chosenMs, exactMs } = screenCandidates(date, time, tz)
  const instant = new Date(chosenMs)

  if (exactMs.length === 0) return { kind: WallClockKind.Gap, instant }
  if (exactMs.length === 1) return { kind: WallClockKind.Unique, instant }

  return { kind: WallClockKind.Overlap, instant, later: new Date(exactMs[exactMs.length - 1]) }
}

/**
 * Locale this module uses for computation that must never see a caller's or
 * a future display parameter's locale: reading the numeric UTC offset, and
 * reading the wall clock `zonedDateTime` compares candidates against. Both
 * jobs read `Intl`-formatted text and turn it back into data — an offset
 * matched from `"GMT±H:MM"`, a wall clock compared as ASCII digits — and
 * `Intl` renders both differently per locale: `fr-FR` renders the
 * `Asia/Kolkata` offset as `"UTC+5:30"` and `ar-EG` with Arabic-indic digits
 * (`"غرينتش+٥:٣٠"`) instead of `"GMT+5:30"`, and the same digit substitution
 * would apply to a wall clock's year, month, day, hour and minute. An
 * unparsed offset silently becomes 0 (see below); an unparsed wall clock
 * fails every comparison and either raises the wrong error or, worse,
 * resolves to the wrong instant without one. Both formatters below are kept
 * outside {@link optionSets} and {@link zonedFormatter} — the code path the
 * display formatters (`formatDateTimeLong` and friends) use — so a locale
 * parameter added there later cannot reach either one by sharing a code
 * path; changing this constant is the only way to change what they read.
 */
const CANONICAL_LOCALE = "en-GB"

const offsetFormatters = formatterCache()

/** A formatter that reads `tz`'s UTC offset text, always in {@link CANONICAL_LOCALE}. */
function offsetFormatter(tz: string): Intl.DateTimeFormat {
  return offsetFormatters(tz, () =>
    new Intl.DateTimeFormat(CANONICAL_LOCALE, {
      timeZone: tz,
      timeZoneName: "shortOffset",
    }))
}

/**
 * Minutes east of UTC for `tz` at the instant `instant`. Positive east.
 *
 * ICU reports the offset as `"GMT+1"`, `"GMT-5"`, `"GMT+5:30"`, `"GMT+10:30"`
 * (Lord Howe) or `"GMT+12:45"` (Chatham), and plain `"GMT"` for zero — which
 * UTC, `Atlantic/Reykjavik` and every `GMT+x` zone's own baseline use. An
 * unmatched name is treated as 0 rather than throwing: the name is ICU's, so a
 * future rename should degrade to "no offset" instead of breaking every caller.
 * This reads {@link offsetFormatter}, pinned to {@link CANONICAL_LOCALE}, and
 * nothing else — see that formatter's doc for why.
 *
 * Minute resolution only — historical LMT offsets carry seconds, which no
 * scheduling use case here needs.
 */
export function tzOffsetMinutes(instant: Date, tz: string): number {
  const parts = offsetFormatter(tz).formatToParts(instant)

  const name = parts.find((part) => part.type === "timeZoneName")?.value ?? "GMT"
  const match = name.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/)
  if (!match) return 0

  const sign = match[1] === "-" ? -1 : 1
  const hours = parseInt(match[2], 10)
  const minutes = parseInt(match[3] ?? "0", 10)
  return sign * (hours * 60 + minutes)
}

const canonicalWallClockFormatters = formatterCache()

/**
 * A formatter that reads `tz`'s wall clock — year through minute — always in
 * {@link CANONICAL_LOCALE}. Separate from {@link zonedFormatter}'s `isoDate`
 * and `timeOfDay` option sets, which back the public `isoDateInTz` and
 * `hhmmInTz`: those exist to be displayed and may one day take a caller's
 * locale, and `zonedDateTime`'s own candidate screening must not share that
 * fate. One formatter call gets every field `canonicalWallClock` needs,
 * rather than the two `isoDateInTz` + `hhmmInTz` would cost.
 */
function canonicalWallClockFormatter(tz: string): Intl.DateTimeFormat {
  return canonicalWallClockFormatters(tz, () =>
    new Intl.DateTimeFormat(CANONICAL_LOCALE, {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }))
}

/**
 * `tz`'s wall clock at `instant`, as `"YYYY-MM-DD HH:MM"` — the form
 * `zonedDateTime` compares its candidates against. Reads
 * {@link canonicalWallClockFormatter} and nothing else: not `isoDateInTz`,
 * not `hhmmInTz`, not `zonedFormatter`, so nothing about how this module
 * might one day format a wall clock for display can change what a candidate
 * is screened against.
 */
function canonicalWallClock(instant: Date, tz: string): string {
  const parts = canonicalWallClockFormatter(tz).formatToParts(instant)

  // Padded because `Intl` prints a year below 1000 without leading zeros
  // (`"500"`), which never equals a requested `"0500"` and sorts after every
  // four-digit year, so the comparisons in `zonedDateTime` would go wrong.
  const year = requiredPart(parts, "year").padStart(4, "0")
  const month = requiredPart(parts, "month")
  const day = requiredPart(parts, "day")
  const hour = requiredPart(parts, "hour")
  const minute = requiredPart(parts, "minute")
  return `${year}-${month}-${day} ${hour}:${minute}`
}

/** Abbreviated weekday name in `tz`, uppercased: `"FRI"`. Noon anchor, see {@link addDays}. */
export function dayOfWeek(date: string, tz: string): string {
  // Noon, because 00:00 of the transition day does not exist in every zone.
  return zonedFormatter("shortWeekday", tz)
    .format(zonedDateTime(date, "12:00", tz))
    .toUpperCase()
}

/**
 * Add `n` days to a `YYYY-MM-DD` date, in `tz` when one is given. `n` may be negative.
 *
 * **Without `tz`** this is plain calendar arithmetic: fixed UTC day steps on the date, with no zone
 * consulted. It rejects a date the calendar does not have (`2026-02-31`) and throws past
 * `9999-12-31` rather than answering a six-digit year — see `./date.ts`, which it shares
 * `parseIsoDate` and `formatIsoDate` with. It is the step for code that holds a calendar date and
 * no zone: a month grid, a date-range preset, a server reading `?from=`.
 *
 * **With `tz`** it moves the date as that zone's calendar does, which differs from the zone-free
 * answer only where the zone skipped a whole calendar day: `Pacific/Apia` has no `2011-12-30`, so
 * one day after `2011-12-29` there is `2011-12-31`, where the zone-free step answers `2011-12-30`.
 *
 * The noon anchor is the DST fix, not a detail. Calendar days are not 86,400
 * seconds: on a transition day a day is 23 or 25 hours long, so
 * `+ n * 86_400_000` lands an hour off. Starting from 12:00 local and moving the
 * *UTC* date by `n` keeps the same instant-of-day offset — up to 23 hours of
 * slack in either direction — and re-reading the resulting day in `tz` yields
 * the neighbouring calendar date. Midday is the anchor because no zone
 * transitions at noon, so no date arithmetic can fall inside a gap, and
 * March–April and September–November, which contain 02:00 transitions almost
 * everywhere, are both safe.
 *
 * Note the intent: this moves the *date*, not a duration. Adding a day to
 * `2026-03-28` yields `2026-03-29`, whose local length is 23 hours.
 */
export function addDays(date: string, n: number, tz?: string): string {
  if (tz === undefined) return formatIsoDate(parseIsoDate(date) + n * 86_400_000)
  const noon = zonedDateTime(date, "12:00", tz)
  noon.setUTCDate(noon.getUTCDate() + n)
  return isoDateInTz(noon, tz)
}

/**
 * Minutes since midnight to a zero-padded `"HH:MM"`.
 *
 * The input is assumed to be inside a day (`0`–`1439`), as produced by slot
 * generation. Values outside it are passed through arithmetically rather than
 * clamped — `1440` is `"24:00"`, the exclusive end of a day, which callers use
 * as a range bound — so a negative or fractional input is a caller bug and
 * keeps its obviously-wrong output instead of being silently folded into a
 * plausible time.
 */
export function minToHHMM(minutes: number): string {
  const hours = Math.floor(minutes / 60)
  const mins = minutes % 60
  return `${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}`
}

/**
 * `tz` with its spelling normalised where that is safe: only a name with no `/` becomes another zone
 * name.
 *
 * Fixes only what is safe to fix, in this order:
 *
 * 1. A name the runtime lists (`Intl.supportedValuesOf("timeZone")`) is returned as given.
 * 2. A name with no `/` (`Japan`, `EST5EDT`, `GMT`) is an alias with no spelling worth
 *    preserving, so it becomes its canonical zone in the Unicode locale data (CLDR), which is
 *    what Deno's `Intl` answers (`Japan` becomes `Asia/Tokyo`, `GMT` becomes `UTC`). The answer
 *    comes from a table kept here, so every runtime gives the same one; it can differ from the
 *    IANA link target (IANA links `Iceland` to `Africa/Abidjan`). A slash-less name the table
 *    lacks is resolved by `Intl`.
 * 3. Any other name (`america/new_york`, `Etc/GMT+5`, `US/Eastern`, `Asia/Ho_Chi_Minh`) is asked
 *    of `Intl`, and the answer is used only when it is the same name in other casing. That fixes
 *    letter case (`america/new_york` becomes `America/New_York`). A genuinely different answer is
 *    discarded and `tz` comes back exactly as given.
 *
 * Step 3 is deliberate. Which name ICU calls canonical is the runtime's choice, not the IANA
 * database's: Deno's ICU answers `Asia/Saigon` for `Asia/Ho_Chi_Minh` and `Asia/Calcutta` for
 * `Asia/Kolkata`. Following it would turn a modern name into a legacy one, so a spelling the
 * runtime does not list stays as the caller wrote it, and a legacy alias such as `US/Eastern` or
 * `Asia/Calcutta` is never rewritten to a "modern" name either: there is no such table here.
 * Callers that must compare two zone names for the same rules should compare offsets, not names.
 *
 * Throws a `RangeError` on an invalid zone, like the `Intl` constructor it wraps; validate first
 * with {@link isValidTimeZone} or use {@link canonicalValidTimeZoneOrNull}.
 */
export function canonicalTimeZone(tz: string): string {
  const supported = Intl.supportedValuesOf("timeZone")
  if (supported.includes(tz)) return tz
  const resolved = new Intl.DateTimeFormat("en", { timeZone: tz }).resolvedOptions().timeZone
  if (!tz.includes("/")) return SLASHLESS_ZONES.get(tz.toLowerCase()) ?? resolved
  return resolved.toLowerCase() === tz.toLowerCase() ? resolved : tz
}

/**
 * The slash-less IANA zone aliases (mostly from its `backward` file), each mapped to its CLDR
 * canonical zone, not to its IANA link target, keyed in lower case. Owned here because runtimes
 * disagree: Deno and Node resolve `Japan` to `Asia/Tokyo`, Bun keeps `Japan`, and Node keeps
 * `EST5EDT`. The targets are Deno's answers. A slash-less name missing here still goes to `Intl`.
 */
const SLASHLESS_ZONES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    CET: "Europe/Brussels",
    CST6CDT: "America/Chicago",
    Cuba: "America/Havana",
    EET: "Europe/Athens",
    EST: "America/Panama",
    EST5EDT: "America/New_York",
    Egypt: "Africa/Cairo",
    Eire: "Europe/Dublin",
    GB: "Europe/London",
    "GB-Eire": "Europe/London",
    GMT: "UTC",
    "GMT+0": "UTC",
    "GMT-0": "UTC",
    GMT0: "UTC",
    Greenwich: "UTC",
    HST: "Pacific/Honolulu",
    Hongkong: "Asia/Hong_Kong",
    Iceland: "Atlantic/Reykjavik",
    Iran: "Asia/Tehran",
    Israel: "Asia/Jerusalem",
    Jamaica: "America/Jamaica",
    Japan: "Asia/Tokyo",
    Kwajalein: "Pacific/Kwajalein",
    Libya: "Africa/Tripoli",
    MET: "Europe/Brussels",
    MST: "America/Phoenix",
    MST7MDT: "America/Denver",
    NZ: "Pacific/Auckland",
    "NZ-CHAT": "Pacific/Chatham",
    Navajo: "America/Denver",
    PRC: "Asia/Shanghai",
    PST8PDT: "America/Los_Angeles",
    Poland: "Europe/Warsaw",
    Portugal: "Europe/Lisbon",
    ROC: "Asia/Taipei",
    ROK: "Asia/Seoul",
    Singapore: "Asia/Singapore",
    Turkey: "Europe/Istanbul",
    UCT: "UTC",
    UTC: "UTC",
    Universal: "UTC",
    "W-SU": "Europe/Moscow",
    WET: "Europe/Lisbon",
    Zulu: "UTC",
  }).map(([alias, zone]) => [alias.toLowerCase(), zone]),
)

/**
 * {@link canonicalTimeZone} of `value`, or `null` when it is missing or not a zone this runtime
 * knows. Never throws.
 */
export function canonicalValidTimeZoneOrNull(value: string | undefined | null): string | null {
  if (!value || !isValidTimeZone(value)) return null
  return canonicalTimeZone(value)
}

/**
 * {@link canonicalTimeZone} of `value` when it is a real zone, `fallback` otherwise. Unlike
 * {@link validTimeZoneOr}, the answer is normalised: passing it back in returns the same string, so
 * a redirect settles after one hop. It is not a key for the zone: `Asia/Kolkata` and
 * `Asia/Calcutta` stay distinct.
 */
export function canonicalTimeZoneOr(value: string | undefined, fallback: string): string {
  return canonicalValidTimeZoneOrNull(value) ?? fallback
}

/**
 * The last path segment of an IANA zone name with underscores as spaces: `America/New_York` is
 * `New York`, `Asia/Ho_Chi_Minh` is `Ho Chi Minh`, `UTC` is `UTC`.
 *
 * It follows IANA's naming convention, so a new zone reads right without an update. The few names
 * that convention cannot spell, because they drop a space or an apostrophe, come from a small map,
 * written as CLDR writes the city: `Antarctica/DumontDUrville` is `Dumont d’Urville`. It does not
 * validate `tz`; a value that is not a string reads `-`.
 */
export function zoneCity(tz: string): string {
  if (typeof tz !== "string") return NO_ZONE
  return CITY_SPELLINGS.get(tz) ?? tz.slice(tz.lastIndexOf("/") + 1).replaceAll("_", " ")
}

/** Cities whose IANA name drops a space or an apostrophe, spelled as CLDR's exemplar city. */
const CITY_SPELLINGS: ReadonlyMap<string, string> = new Map([
  ["America/St_Johns", "St. John’s"],
  ["Antarctica/DumontDUrville", "Dumont d’Urville"],
])

/**
 * The offset of `tz` at `at` as `UTC+7`, `UTC-4`, `UTC+5:30` or `UTC+0`.
 *
 * Always signed, zero included, so every label has one shape. `at` is required because a zone's
 * offset changes with daylight saving time: `America/New_York` is `UTC-5` in January and `UTC-4`
 * in July. Minute resolution, like {@link tzOffsetMinutes}, which it reads.
 *
 * A name this runtime does not know comes back as it is instead of throwing, so a stored zone from
 * another device cannot break the page that shows it. A value that is not a string reads `-`.
 *
 * @param prefix What the offset is written against: `UTC` (default) or `GMT`, the word most
 *   people recognise in a time zone picker (`GMT+2`).
 */
export function zoneOffsetLabel(tz: string, at: Date, prefix: "UTC" | "GMT" = "UTC"): string {
  return isValidTimeZone(tz) ? offsetLabel(tzOffsetMinutes(at, tz), prefix) : unknownZone(tz)
}

/** What a label shows for a zone this runtime does not know: the name itself, or `-`. */
function unknownZone(tz: unknown): string {
  return typeof tz === "string" ? tz : NO_ZONE
}

/** The label of a missing zone, like a missing date in `./format.ts`. */
const NO_ZONE = "-"

/** The parts {@link zoneLabel} joins, for a caller that writes them in another order. */
export interface ZoneLabelParts {
  /** The city, e.g. `New York` ({@link zoneCity}). */
  city: string
  /** The first part of the name with underscores as spaces, e.g. `America`; empty for `UTC`. */
  area: string
  /** The offset at the given instant, e.g. `GMT-4` ({@link zoneOffsetLabel}). */
  offset: string
  /**
   * The zone's name in the `locale` option's language, e.g. `Mitteleuropäische Zeit`; empty
   * without a locale, or when `Intl` has no name for the zone but an offset or the city.
   */
  name: string
}

/** Options for {@link zoneLabel}. */
export interface ZoneLabelOptions {
  /** The offset word, as in {@link zoneOffsetLabel}. Default `GMT`. */
  prefix?: "UTC" | "GMT"
  /**
   * A language tag (`de`, `de-DE`; `de_DE` reads as `de-DE`) to name the zone in. The default
   * label then reads `Mitteleuropäische Zeit (Berlin) · GMT+2`, or the city and the offset when
   * the zone has no name, because the area is English. The city stays as IANA spells it, because
   * `Intl` has no API for a city's name. A malformed tag reads as none.
   */
  locale?: string
  /**
   * Joins the parts. Default: `"Berlin, Europe\u00a0· GMT+2"`, or `"UTC\u00a0· GMT+0"` without an
   * area.
   */
  join?: (parts: ZoneLabelParts) => string
}

/**
 * A zone as a person reads it, with the offset it has at `at`: `"Berlin, Europe\u00a0· GMT+2"`.
 *
 * The default separator puts a no-break space (`\u00a0`) before `·` so the dot never starts a
 * wrapped line. A name this runtime does not know comes back as it is, because a label is shown
 * while a page renders and a stored zone from another device must not take that page down. A value
 * that is not a string, such as `undefined` from untyped JSON, reads `-`.
 */
export function zoneLabel(tz: string, at: Date, options: ZoneLabelOptions = {}): string {
  if (!isValidTimeZone(tz)) return unknownZone(tz)
  const slash = tz.indexOf("/")
  const locale = localeTag(options.locale)
  const city = zoneCity(tz)
  const parts = {
    city,
    area: slash === -1 ? "" : tz.slice(0, slash).replaceAll("_", " "),
    offset: zoneOffsetLabel(tz, at, options.prefix ?? "GMT"),
    name: zoneName(tz, at, city, locale),
  }
  if (options.join) return options.join(parts)
  if (locale === undefined) return joinZoneLabel(parts)
  // The area is English, so a localized label leaves it out.
  return joinZoneLabel({ ...parts, city: parts.name ? `${parts.name} (${city})` : city, area: "" })
}

/**
 * The generic name of `tz` in `locale` (`Mitteleuropäische Zeit`), or `""` without a locale or
 * when `Intl` answers only the zone's offset or its city. The offset is compared with `Intl`'s own
 * offset name, because ICU builds write it differently: `GMT+00:00` in Node, `GMT` in Deno.
 */
function zoneName(tz: string, at: Date, city: string, locale: string | undefined): string {
  if (locale === undefined) return ""
  const name = intlZoneName("longGeneric", tz, at, locale)
  return name === city || name === intlZoneName("longOffset", tz, at, locale) ? "" : name
}

function intlZoneName(set: OptionSetName, tz: string, at: Date, locale: string): string {
  return zonedFormatter(set, tz, locale).formatToParts(at)
    .find((part) => part.type === "timeZoneName")?.value ?? ""
}

/** A caller's locale as a canonical tag, `_` read as `-`; `undefined` when missing or malformed. */
function localeTag(locale: unknown): string | undefined {
  if (typeof locale !== "string") return undefined
  try {
    return Intl.getCanonicalLocales(locale.replaceAll("_", "-"))[0]
  } catch {
    return undefined
  }
}

function joinZoneLabel({ city, area, offset }: ZoneLabelParts): string {
  return area ? `${city}, ${area}\u00a0· ${offset}` : `${city}\u00a0· ${offset}`
}

function offsetLabel(minutes: number, prefix: string): string {
  const sign = minutes < 0 ? "-" : "+"
  const abs = Math.abs(minutes)
  const hours = Math.floor(abs / 60)
  const rest = abs % 60
  return rest === 0
    ? `${prefix}${sign}${hours}`
    : `${prefix}${sign}${hours}:${String(rest).padStart(2, "0")}`
}

/** One entry of a time zone picker, from {@link timeZoneOptions}. */
export interface TimeZoneOption {
  /** The IANA name to store, e.g. `Europe/Berlin`. */
  value: string
  /** The city part, e.g. `Berlin` ({@link zoneCity}). */
  city: string
  /** The first part of the name, e.g. `Europe`; empty for `UTC`. */
  area: string
  /** The offset from UTC at the given instant, in minutes. */
  offsetMinutes: number
  /** The offset as text, e.g. `GMT+2` ({@link zoneOffsetLabel}). */
  offset: string
  /**
   * What the option shows: `Berlin, GMT+2`, or `Mitteleuropäische Zeit (Berlin), GMT+2` with a
   * `locale`.
   */
  label: string
  /** The zone's name in the `locale` option's language, as in {@link ZoneLabelParts}; or `""`. */
  name: string
  /**
   * Lower-case text to match a search against: the name, city, area and offset, the offset written
   * against both GMT and UTC, so `utc+2` and `gmt+2` both find `Europe/Berlin` in summer, and the
   * localized name, so `mitteleuro` finds it in German.
   */
  searchText: string
}

/** Options for {@link timeZoneOptions}. */
export interface TimeZoneOptionsOptions {
  /** The offset word, as in {@link zoneOffsetLabel}. Default `GMT`. */
  prefix?: "UTC" | "GMT"
  /** The zone names to list. Default: every zone the runtime knows, plus `UTC`. */
  zones?: readonly string[]
  /**
   * A language tag to name each zone in, as in {@link ZoneLabelOptions}. The city stays as IANA
   * spells it, because `Intl` has no API for a city's name.
   */
  locale?: string
}

/**
 * Every time zone as an option for a searchable picker, west to east, then by city.
 *
 * The list comes from the runtime's own tzdata through `Intl.supportedValuesOf("timeZone")`, so it
 * never goes stale; a runtime without that method lists only `UTC`. Offsets are read at `at`,
 * because they move with daylight saving time: build the list with the current instant when the
 * picker opens. A name the runtime does not know is left out. The search text holds the offset
 * against both words, whichever `prefix` the label shows.
 */
export function timeZoneOptions(at: Date, options: TimeZoneOptionsOptions = {}): TimeZoneOption[] {
  const prefix = options.prefix ?? "GMT"
  const zones = options.zones ?? runtimeTimeZones()
  const locale = localeTag(options.locale)
  return [...new Set(zones)].filter(isValidTimeZone).map((value) => {
    const city = zoneCity(value)
    const slash = value.indexOf("/")
    const area = slash === -1 ? "" : value.slice(0, slash)
    const offsetMinutes = tzOffsetMinutes(at, value)
    const offset = offsetLabel(offsetMinutes, prefix)
    const otherOffset = offsetLabel(offsetMinutes, prefix === "GMT" ? "UTC" : "GMT")
    const name = zoneName(value, at, city, locale)
    const searchText = [value.replaceAll("_", " "), city, area, offset, otherOffset].join(" ")
      .toLowerCase() + (name ? ` ${name.toLocaleLowerCase(locale)}` : "")
    const label = name ? `${name} (${city}), ${offset}` : `${city}, ${offset}`
    return { value, city, area, offsetMinutes, offset, label, name, searchText }
  }).sort((a, b) => a.offsetMinutes - b.offsetMinutes || a.city.localeCompare(b.city, "en"))
}

function runtimeTimeZones(): string[] {
  const list = typeof Intl.supportedValuesOf === "function"
    ? Intl.supportedValuesOf("timeZone")
    : []
  return list.includes("UTC") ? list : ["UTC", ...list]
}
