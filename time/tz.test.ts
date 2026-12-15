import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import {
  addDays,
  canonicalTimeZone,
  canonicalTimeZoneOr,
  canonicalValidTimeZoneOrNull,
  dayOfWeek,
  formatDateLong,
  formatDateTimeLong,
  formatDateTimeShort,
  formatInstantLong,
  formatInstantShort,
  formatTimeOfDay,
  hhmmInTz,
  isoDateInTz,
  isValidTimeZone,
  minToHHMM,
  resolveWallClock,
  type TimeZoneOption,
  timeZoneOptions,
  todayInTz,
  tzOffsetMinutes,
  validTimeZoneOr,
  WallClockKind,
  zoneCity,
  zonedDateTime,
  zoneLabel,
  type ZoneLabelParts,
  zoneOffsetLabel,
} from "./tz.ts"
import { FORMATTER_CACHE_LIMIT, formatterCaches } from "./formatter-cache.ts"

const BERLIN = "Europe/Berlin"
const NEW_YORK = "America/New_York"
const LOS_ANGELES = "America/Los_Angeles"
const UTC_ZONE = "UTC"

function utc(text: string): Date {
  return new Date(text)
}

describe("isValidTimeZone", () => {
  it("accepts an IANA zone", () => {
    expect(isValidTimeZone("Europe/Berlin")).toBe(true)
    expect(isValidTimeZone("UTC")).toBe(true)
  })

  it("rejects a missing zone that Intl would read as the host's", () => {
    expect(isValidTimeZone(undefined as unknown as string)).toBe(false)
    expect(isValidTimeZone(null as unknown as string)).toBe(false)
  })

  it("rejects garbage and an empty string", () => {
    expect(isValidTimeZone("Not/A_Timezone")).toBe(false)
    expect(isValidTimeZone("")).toBe(false)
    expect(isValidTimeZone("Europe/Berlin ")).toBe(false)
  })
})

describe("validTimeZoneOr", () => {
  it("keeps a valid zone and falls back otherwise", () => {
    expect(validTimeZoneOr("Asia/Tokyo", BERLIN)).toBe("Asia/Tokyo")
    expect(validTimeZoneOr("Not/A_Timezone", BERLIN)).toBe(BERLIN)
  })

  it("falls back for undefined and empty input", () => {
    expect(validTimeZoneOr(undefined, BERLIN)).toBe(BERLIN)
    expect(validTimeZoneOr("", BERLIN)).toBe(BERLIN)
  })
})

describe("zonedDateTime", () => {
  it("converts a Berlin wall clock to the matching UTC instant", () => {
    expect(zonedDateTime("2026-08-28", "10:00", BERLIN).toISOString()).toBe(
      "2026-08-28T08:00:00.000Z",
    )
  })

  it("reads the same instant as a different wall clock in another zone", () => {
    expect(formatInstantShort(zonedDateTime("2026-08-28", "10:00", BERLIN), NEW_YORK)).toBe(
      "Fri 28 Aug 04:00",
    )
  })

  it("handles a zone on a half-hour offset", () => {
    expect(zonedDateTime("2026-08-28", "10:00", "Asia/Kolkata").toISOString()).toBe(
      "2026-08-28T04:30:00.000Z",
    )
  })

  it("resolves a wall clock after the spring-forward boundary", () => {
    // 03:30 CEST is 01:30 UTC. Reading the offset at the naive 02:30 UTC
    // candidate returns CET (+60) and yields 00:30 UTC — 02:30 local — which is
    // the off-by-an-hour answer a single-pass conversion produces.
    expect(zonedDateTime("2026-03-29", "03:30", BERLIN).toISOString()).toBe(
      "2026-03-29T01:30:00.000Z",
    )
  })

  it("resolves a wall clock before the spring-forward boundary", () => {
    expect(zonedDateTime("2026-03-29", "01:30", BERLIN).toISOString()).toBe(
      "2026-03-29T00:30:00.000Z",
    )
    expect(zonedDateTime("2026-03-29", "00:00", BERLIN).toISOString()).toBe(
      "2026-03-28T23:00:00.000Z",
    )
  })

  it("shifts a wall clock inside the spring-forward gap forward by the gap", () => {
    // 02:30 does not exist in Berlin on 2026-03-29: the clock jumps 02:00 -> 03:00.
    const resolved = zonedDateTime("2026-03-29", "02:30", BERLIN)
    expect(resolved.toISOString()).toBe("2026-03-29T01:30:00.000Z")
    expect(hhmmInTz(resolved, BERLIN)).toBe("03:30")
    expect(zonedDateTime("2026-03-29", "02:00", BERLIN).toISOString()).toBe(
      "2026-03-29T01:00:00.000Z",
    )
  })

  it("returns the instant that reads back as the requested wall clock", () => {
    const wallClocks = [
      ["2026-08-28", "10:00"],
      ["2026-01-15", "00:00"],
      ["2026-10-24", "23:45"],
    ] as const

    for (const [date, time] of wallClocks) {
      const resolved = zonedDateTime(date, time, BERLIN)
      expect(isoDateInTz(resolved, BERLIN)).toBe(date)
      expect(hhmmInTz(resolved, BERLIN)).toBe(time)
    }
  })

  it("picks the daylight-time occurrence of the two fall-back wall clocks", () => {
    // 02:30 exists twice in Berlin on 2026-10-25: 00:30Z (CEST) and 01:30Z
    // (CET). Both read "02:30", so the choice is a convention — the earlier
    // instant, the pre-transition occurrence, which is the reading a guest who
    // wrote "02:30" in a schedule means.
    expect(zonedDateTime("2026-10-25", "02:30", BERLIN).toISOString()).toBe(
      "2026-10-25T00:30:00.000Z",
    )
    expect(zonedDateTime("2026-10-25", "01:30", BERLIN).toISOString()).toBe(
      "2026-10-24T23:30:00.000Z",
    )
    expect(zonedDateTime("2026-10-25", "03:30", BERLIN).toISOString()).toBe(
      "2026-10-25T02:30:00.000Z",
    )
  })

  it("resolves both sides of the fall-back transition in New York", () => {
    // America/New_York falls back 2026-11-01 02:00 EDT -> 01:00 EST, so 01:30
    // occurs twice and the earlier (EDT, 05:30Z) instant wins; 02:30 occurs once.
    expect(zonedDateTime("2026-11-01", "01:30", NEW_YORK).toISOString()).toBe(
      "2026-11-01T05:30:00.000Z",
    )
    expect(zonedDateTime("2026-11-01", "02:30", NEW_YORK).toISOString()).toBe(
      "2026-11-01T07:30:00.000Z",
    )
    expect(zonedDateTime("2026-11-01", "00:30", NEW_YORK).toISOString()).toBe(
      "2026-11-01T04:30:00.000Z",
    )
  })

  it("shifts across a zone whose DST step is not an hour", () => {
    // Australia/Lord_Howe moves by 30 minutes (2026-04-05 02:00 -> 01:30), so
    // 01:45 occurs twice; Pacific/Chatham moves by 60 minutes on a :45 boundary
    // (2026-09-27 02:45 -> 03:45), so 03:00 does not exist.
    expect(zonedDateTime("2026-04-05", "01:45", "Australia/Lord_Howe").toISOString()).toBe(
      "2026-04-04T14:45:00.000Z",
    )
    expect(zonedDateTime("2026-09-27", "03:00", "Pacific/Chatham").toISOString()).toBe(
      "2026-09-26T14:15:00.000Z",
    )
    expect(zonedDateTime("2026-09-27", "02:00", "Pacific/Chatham").toISOString()).toBe(
      "2026-09-26T13:15:00.000Z",
    )
  })

  it("rejects input that is not a date and time", () => {
    expect(() => zonedDateTime("not-a-date", "10:00", BERLIN)).toThrow(RangeError)
    expect(() => zonedDateTime("2026-08-28", "not-a-time", BERLIN)).toThrow(RangeError)
    expect(() => zonedDateTime("", "", BERLIN)).toThrow(RangeError)
  })

  it("rejects 30 February instead of rolling it into 2 March", () => {
    expect(() => zonedDateTime("2026-02-30", "12:00", BERLIN)).toThrow(RangeError)
  })

  it("rejects month 13 instead of rolling it into next January", () => {
    expect(() => zonedDateTime("2026-13-01", "12:00", BERLIN)).toThrow(RangeError)
  })

  it("rejects hour 25 instead of rolling it into the next day", () => {
    expect(() => zonedDateTime("2026-06-15", "25:00", BERLIN)).toThrow(RangeError)
  })

  it("rejects a two-digit year instead of folding it into 19xx", () => {
    // `Date.UTC(99, ...)` silently means 1999, not year 99.
    expect(() => zonedDateTime("0099-06-15", "12:00", BERLIN)).toThrow(RangeError)
  })

  it("rejects a historical wall clock whose offset is not minute-aligned", () => {
    // Africa/Monrovia's LMT offset was -00:44:30 until 1972: no minute-aligned
    // candidate reads back as the requested wall clock.
    expect(() => zonedDateTime("1971-06-15", "12:00", "Africa/Monrovia")).toThrow(
      /minute resolution/,
    )
  })

  it("rejects a non-minute-aligned wall clock before year 1000 too", () => {
    // A year below 1000 used to read back unpadded ("500"), which sorted after
    // "0500" and let a candidate a minute off through.
    expect(() => zonedDateTime("0500-06-15", "12:00", "Africa/Monrovia")).toThrow(
      /minute resolution/,
    )
  })

  it("rejects a non-zero-padded date with a format message, not a zone one", () => {
    // "2026-6-15" denotes a real, ordinary date — the offset math never runs,
    // because the shape check rejects it first.
    expect(() => zonedDateTime("2026-6-15", "12:00", BERLIN)).toThrow(/YYYY-MM-DD/)
    expect(() => zonedDateTime("2026-6-15", "12:00", BERLIN)).not.toThrow(/minute resolution/)
  })

  it("rejects a time with seconds with a format message, not a zone one", () => {
    expect(() => zonedDateTime("2026-06-15", "12:00:30", BERLIN)).toThrow(/HH:MM/)
    expect(() => zonedDateTime("2026-06-15", "12:00:30", BERLIN)).not.toThrow(/minute resolution/)
  })

  it("rejects a time with surrounding whitespace with a format message, not a zone one", () => {
    expect(() => zonedDateTime("2026-06-15", "12:00 ", BERLIN)).toThrow(/HH:MM/)
    expect(() => zonedDateTime(" 2026-06-15", "12:00", BERLIN)).toThrow(/YYYY-MM-DD/)
  })

  it("shifts a gap that falls at midnight into the same day", () => {
    // America/Santiago springs forward at 2026-09-06 00:00 local, so midnight
    // itself does not exist and the conversion shifts to 01:00 — still the day
    // it was asked for, which is why the date is not lost.
    const resolved = zonedDateTime("2026-09-06", "00:00", "America/Santiago")
    expect(resolved.toISOString()).toBe("2026-09-06T04:00:00.000Z")
    expect(hhmmInTz(resolved, "America/Santiago")).toBe("01:00")
    expect(isoDateInTz(resolved, "America/Santiago")).toBe("2026-09-06")
  })

  it("does not use the host timezone", () => {
    // Identical assertion under any TZ: the zone is always explicit.
    const instant = zonedDateTime("2026-03-29", "12:00", "Pacific/Chatham")
    expect(instant.toISOString()).toBe("2026-03-28T22:15:00.000Z")
  })

  it("gives the same moment for a half-hour zone regardless of locale", () => {
    // ICU's offset text for Asia/Kolkata depends on locale: "en-GB" renders
    // "GMT+5:30", "fr-FR" renders "UTC+5:30", "ar-EG" renders Arabic-indic
    // digits — neither of the latter two matches tzOffsetMinutes' "GMT±H:MM"
    // pattern. Confirmed against the real formatters, not assumed.
    const instant = utc("2026-01-15T12:00:00Z")
    const offsetText = (locale: string) =>
      new Intl.DateTimeFormat(locale, { timeZone: "Asia/Kolkata", timeZoneName: "shortOffset" })
        .formatToParts(instant)
        .find((part) => part.type === "timeZoneName")!.value

    expect(offsetText("en-GB")).toBe("GMT+5:30")
    expect(offsetText("fr-FR")).not.toBe(offsetText("en-GB"))
    expect(offsetText("ar-EG")).not.toBe(offsetText("en-GB"))

    // tzOffsetMinutes and zonedDateTime never read a caller-supplied locale,
    // so the hazard above cannot reach them: the offset is correct regardless.
    expect(tzOffsetMinutes(instant, "Asia/Kolkata")).toBe(330)
    expect(zonedDateTime("2026-01-15", "17:30", "Asia/Kolkata").toISOString()).toBe(
      "2026-01-15T12:00:00.000Z",
    )
  })

  it("resolves candidates correctly even if a display-locale parameter reached isoDateInTz/hhmmInTz", () => {
    // zonedDateTime screens candidates with its own formatter, one call that
    // reads year through minute together (six fields, including hourCycle).
    // isoDateInTz and hhmmInTz — built on zonedFormatter, the code path the
    // display formatters use — each read a narrower slice (three fields: date
    // only, or time only). That shape difference is what this intercepts:
    // it forces "ar-EG" onto any three-field call, simulating a locale
    // parameter added to the display side, and leaves the six-field call
    // zonedDateTime actually depends on untouched. Reverting zonedDateTime to
    // read its wall clock through isoDateInTz/hhmmInTz (as it once did) makes
    // this go red, because ar-EG renders Arabic-indic digits that can never
    // equal the plain-ASCII `requested` string.
    //
    // Europe/Madrid and Pacific/Auckland — never passed to isoDateInTz or
    // hhmmInTz anywhere else in this file — so zonedFormatter's per-zone
    // cache is empty for them here and the interception below cannot be
    // bypassed by a formatter an earlier test already built.
    const RealDateTimeFormat = Intl.DateTimeFormat

    function isThreeFieldDateOrTimeShape(options: Intl.DateTimeFormatOptions | undefined) {
      if (!options) return false
      const hasDate = "year" in options && "month" in options && "day" in options
      const hasTime = "hour" in options && "minute" in options
      return (hasDate && !hasTime) || (hasTime && !hasDate)
    }

    function FakeDateTimeFormat(
      locale?: string | string[],
      options?: Intl.DateTimeFormatOptions,
    ) {
      return new RealDateTimeFormat(
        isThreeFieldDateOrTimeShape(options) ? "ar-EG" : locale,
        options,
      )
    }

    Intl.DateTimeFormat = FakeDateTimeFormat as unknown as typeof Intl.DateTimeFormat
    try {
      // Europe/Madrid's spring-forward gap — same rule and instant as Berlin's.
      expect(zonedDateTime("2026-03-29", "02:30", "Europe/Madrid").toISOString()).toBe(
        "2026-03-29T01:30:00.000Z",
      )
      // New Zealand's own spring-forward gap — an unrelated hemisphere and rule.
      expect(zonedDateTime("2026-09-27", "02:30", "Pacific/Auckland").toISOString()).toBe(
        "2026-09-26T14:30:00.000Z",
      )
    } finally {
      Intl.DateTimeFormat = RealDateTimeFormat
    }
  })
})

describe("resolveWallClock", () => {
  const HOUR_MS = 3_600_000
  const LORD_HOWE = "Australia/Lord_Howe"
  const SYDNEY = "Australia/Sydney"

  it("reports a Berlin wall clock skipped by spring-forward as a gap, shifted forward", () => {
    const resolution = resolveWallClock("2026-03-29", "02:30", BERLIN)
    expect(resolution.kind).toBe(WallClockKind.Gap)
    expect(resolution.instant.toISOString()).toBe("2026-03-29T01:30:00.000Z")
    expect(hhmmInTz(resolution.instant, BERLIN)).toBe("03:30")
    expect(resolution.later).toBeUndefined()
  })

  it("reports a Berlin wall clock repeated by fall-back as an overlap one hour apart", () => {
    const resolution = resolveWallClock("2026-10-25", "02:30", BERLIN)
    expect(resolution.kind).toBe(WallClockKind.Overlap)
    expect(resolution.instant.toISOString()).toBe("2026-10-25T00:30:00.000Z")
    expect(resolution.later?.getTime()).toBe(resolution.instant.getTime() + HOUR_MS)
  })

  it("reports an ordinary Berlin wall clock as unique", () => {
    const resolution = resolveWallClock("2026-06-15", "12:00", BERLIN)
    expect(resolution.kind).toBe(WallClockKind.Unique)
    expect(resolution.instant.toISOString()).toBe("2026-06-15T10:00:00.000Z")
    expect(resolution.later).toBeUndefined()
  })

  it("reports Lord Howe's half-hour spring-forward gap", () => {
    // 4 October 2026: 02:00 jumps to 02:30, +10:30 to +11:00.
    const resolution = resolveWallClock("2026-10-04", "02:15", LORD_HOWE)
    expect(resolution.kind).toBe(WallClockKind.Gap)
    expect(hhmmInTz(resolution.instant, LORD_HOWE)).toBe("02:45")
    expect(resolution.later).toBeUndefined()
  })

  it("reports Lord Howe's half-hour fall-back overlap thirty minutes apart", () => {
    // 5 April 2026: 02:00 falls back to 01:30, +11:00 to +10:30.
    const resolution = resolveWallClock("2026-04-05", "01:45", LORD_HOWE)
    expect(resolution.kind).toBe(WallClockKind.Overlap)
    expect(resolution.instant.toISOString()).toBe("2026-04-04T14:45:00.000Z")
    expect(resolution.later?.getTime()).toBe(resolution.instant.getTime() + HOUR_MS / 2)
  })

  it("reports Sydney's October gap and April overlap in the southern hemisphere", () => {
    const gap = resolveWallClock("2026-10-04", "02:30", SYDNEY)
    expect(gap.kind).toBe(WallClockKind.Gap)
    expect(gap.instant.toISOString()).toBe("2026-10-03T16:30:00.000Z")
    expect(hhmmInTz(gap.instant, SYDNEY)).toBe("03:30")
    expect(gap.later).toBeUndefined()

    const overlap = resolveWallClock("2026-04-05", "02:30", SYDNEY)
    expect(overlap.kind).toBe(WallClockKind.Overlap)
    expect(overlap.instant.toISOString()).toBe("2026-04-04T15:30:00.000Z")
    expect(overlap.later?.toISOString()).toBe("2026-04-04T16:30:00.000Z")
  })

  it("reports a wall clock before year 1000 as unique, not as a gap", () => {
    const resolution = resolveWallClock("0500-06-15", "12:00", UTC_ZONE)
    expect(resolution.kind).toBe(WallClockKind.Unique)
    expect(resolution.instant.toISOString()).toBe("0500-06-15T12:00:00.000Z")
  })

  it("returns zonedDateTime's instant and a kind consistent with the read-back, everywhere", () => {
    const zones = [
      BERLIN,
      NEW_YORK,
      LOS_ANGELES,
      UTC_ZONE,
      LORD_HOWE,
      SYDNEY,
      "America/Santiago",
      "Pacific/Auckland",
      "Asia/Kolkata",
      "Europe/London",
    ]
    // The 1st and 15th of every month, plus each zone's 2026 transition days.
    const dates = [
      ...Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}`)
        .flatMap((month) => [`${month}-01`, `${month}-15`]),
      "2026-03-08",
      "2026-03-29",
      "2026-04-04",
      "2026-04-05",
      "2026-09-06",
      "2026-09-27",
      "2026-10-04",
      "2026-10-25",
      "2026-11-01",
    ]
    const times = Array.from({ length: 96 }, (_, i) => minToHHMM(i * 15))
    const seen = new Map<WallClockKind, number>()

    for (const tz of zones) {
      for (const date of dates) {
        for (const time of times) {
          const resolution = resolveWallClock(date, time, tz)
          const label = `${date} ${time} ${tz}`
          expect(resolution.instant.getTime(), label).toBe(zonedDateTime(date, time, tz).getTime())
          seen.set(resolution.kind, (seen.get(resolution.kind) ?? 0) + 1)

          const readsBack = (instant: Date) =>
            isoDateInTz(instant, tz) === date && hhmmInTz(instant, tz) === time
          if (resolution.kind === WallClockKind.Gap) {
            expect(readsBack(resolution.instant), label).toBe(false)
            expect(resolution.later, label).toBeUndefined()
          } else if (resolution.kind === WallClockKind.Unique) {
            expect(readsBack(resolution.instant), label).toBe(true)
            expect(resolution.later, label).toBeUndefined()
          } else {
            expect(readsBack(resolution.instant), label).toBe(true)
            expect(readsBack(resolution.later!), label).toBe(true)
            expect(resolution.later!.getTime(), label).toBeGreaterThan(resolution.instant.getTime())
          }
        }
      }
    }

    // Not vacuous: the grid crosses real gaps and overlaps, not only ordinary hours.
    expect(seen.get(WallClockKind.Gap) ?? 0).toBeGreaterThan(0)
    expect(seen.get(WallClockKind.Overlap) ?? 0).toBeGreaterThan(0)
  })

  it("throws exactly the RangeError zonedDateTime throws for the same bad input", () => {
    const bad: [string, string, string][] = [
      ["not-a-date", "10:00", BERLIN],
      ["2026-08-28", "not-a-time", BERLIN],
      ["", "", BERLIN],
      ["2026-6-15", "12:00", BERLIN],
      ["2026-06-15", "12:00:30", BERLIN],
      ["2026-06-15", "12:00 ", BERLIN],
      ["2026-02-30", "12:00", BERLIN],
      ["2026-13-01", "12:00", BERLIN],
      ["2026-06-15", "25:00", BERLIN],
      ["0099-06-15", "12:00", BERLIN],
      ["1971-06-15", "12:00", "Africa/Monrovia"],
      ["2026-06-15", "12:00", "Not/AZone"],
    ]
    const thrown = (run: () => unknown): Error => {
      try {
        run()
      } catch (error) {
        return error as Error
      }
      throw new Error("expected a throw")
    }

    for (const [date, time, tz] of bad) {
      const expected = thrown(() => zonedDateTime(date, time, tz))
      const actual = thrown(() => resolveWallClock(date, time, tz))
      expect(actual, `${date} ${time} ${tz}`).toBeInstanceOf(RangeError)
      expect(actual.constructor, `${date} ${time} ${tz}`).toBe(expected.constructor)
      expect(actual.message, `${date} ${time} ${tz}`).toBe(expected.message)
    }
  })
})

describe("tzOffsetMinutes", () => {
  it("reports whole-hour offsets in both hemispheres of the year", () => {
    expect(tzOffsetMinutes(utc("2026-01-15T12:00:00Z"), BERLIN)).toBe(60)
    expect(tzOffsetMinutes(utc("2026-07-15T12:00:00Z"), BERLIN)).toBe(120)
    expect(tzOffsetMinutes(utc("2026-01-15T12:00:00Z"), NEW_YORK)).toBe(-300)
    expect(tzOffsetMinutes(utc("2026-07-15T12:00:00Z"), NEW_YORK)).toBe(-240)
  })

  it("reports fractional offsets", () => {
    expect(tzOffsetMinutes(utc("2026-07-15T12:00:00Z"), "Asia/Kolkata")).toBe(330)
    expect(tzOffsetMinutes(utc("2026-01-15T12:00:00Z"), "Pacific/Chatham")).toBe(825)
    expect(tzOffsetMinutes(utc("2026-07-15T12:00:00Z"), "Australia/Lord_Howe")).toBe(630)
  })

  it("treats a bare GMT name as zero", () => {
    // ICU prints "GMT" with no sign for UTC, which the offset regex must not
    // mistake for a positive offset.
    expect(tzOffsetMinutes(utc("2026-01-15T12:00:00Z"), "UTC")).toBe(0)
    expect(tzOffsetMinutes(utc("2026-01-15T12:00:00Z"), "Europe/London")).toBe(0)
    expect(tzOffsetMinutes(utc("2026-07-15T12:00:00Z"), "Europe/London")).toBe(60)
  })
})

describe("isoDateInTz", () => {
  it("renders the date the zone reads, not the UTC date", () => {
    expect(isoDateInTz(utc("2026-08-28T08:00:00Z"), BERLIN)).toBe("2026-08-28")
    expect(isoDateInTz(utc("2026-08-28T00:00:00Z"), LOS_ANGELES)).toBe("2026-08-27")
  })

  it("zero-pads month and day", () => {
    expect(isoDateInTz(utc("2026-01-05T12:00:00Z"), BERLIN)).toBe("2026-01-05")
  })

  it("zero-pads a year below 1000 to four digits", () => {
    expect(isoDateInTz(utc("0500-06-15T12:00:00Z"), UTC_ZONE)).toBe("0500-06-15")
  })

  it("keeps addDays working before year 1000", () => {
    // addDays reads its result through isoDateInTz, so an unpadded year would
    // return a date that zonedDateTime then rejects.
    expect(addDays("0500-06-15", 1, UTC_ZONE)).toBe("0500-06-16")
    expect(addDays(addDays("0500-06-15", 1, UTC_ZONE), 1, UTC_ZONE)).toBe("0500-06-17")
  })

  it("is reversible with zonedDateTime", () => {
    const instant = zonedDateTime("2026-12-31", "23:59", BERLIN)
    expect(isoDateInTz(instant, BERLIN)).toBe("2026-12-31")
  })

  it("gives the date Intl's en-CA format gives, for apps that formatted it that way", () => {
    // An app that formatted today with `new Intl.DateTimeFormat("en-CA", { timeZone }).format(now)` can switch to `isoDateInTz`.
    const instants = ["2026-01-05T12:00:00Z", "2026-03-29T00:30:00Z", "2026-10-25T23:30:00Z"]
    for (const zone of [UTC_ZONE, BERLIN, LOS_ANGELES, "Asia/Ho_Chi_Minh", "Pacific/Auckland"]) {
      for (const at of instants) {
        const expected = new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(utc(at))
        expect(isoDateInTz(utc(at), zone)).toBe(expected)
      }
    }
  })
})

describe("hhmmInTz", () => {
  it("renders the time the zone reads, not the UTC time", () => {
    expect(hhmmInTz(utc("2026-08-28T08:00:00Z"), BERLIN)).toBe("10:00")
    expect(hhmmInTz(utc("2026-08-28T08:00:00Z"), NEW_YORK)).toBe("04:00")
  })

  it("renders midnight as 00:00, never 24:00", () => {
    // An h24 hour cycle renders this instant as "24:00" — the next day to a reader.
    expect(hhmmInTz(utc("2026-08-27T22:00:00Z"), BERLIN)).toBe("00:00")
    expect(hhmmInTz(utc("2026-08-28T00:00:00Z"), UTC_ZONE)).toBe("00:00")
  })

  it("distinguishes the two hours across a fall-back overlap", () => {
    expect(hhmmInTz(utc("2026-10-25T00:30:00Z"), BERLIN)).toBe("02:30")
    expect(hhmmInTz(utc("2026-10-25T01:30:00Z"), BERLIN)).toBe("02:30")
  })
})

describe("todayInTz", () => {
  it("matches isoDateInTz on the same clock", () => {
    expect(todayInTz(BERLIN)).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(Math.abs(new Date(todayInTz(BERLIN) + "T12:00:00Z").getTime() - Date.now()))
      .toBeLessThan(36 * 3_600_000)
  })
})

describe("formatInstantLong", () => {
  it("formats an instant in the guest timezone with an 'at' separator", () => {
    expect(formatInstantLong(zonedDateTime("2026-08-28", "10:00", BERLIN), NEW_YORK)).toBe(
      "Friday, 28 August 2026 at 04:00",
    )
  })

  it("writes the instant in the locale asked for, and keeps en-GB for the default", () => {
    const instant = zonedDateTime("2026-08-28", "10:00", BERLIN)
    expect(formatInstantLong(instant, BERLIN, "de-DE")).toBe("Freitag, 28. August 2026 um 10:00")
    expect(formatInstantLong(instant, BERLIN)).toBe("Friday, 28 August 2026 at 10:00")
  })

  it("formats an instant at midnight without a 24:00 hour", () => {
    expect(formatInstantLong(utc("2026-08-27T22:00:00Z"), BERLIN)).toBe(
      "Friday, 28 August 2026 at 00:00",
    )
  })
})

describe("formatInstantShort", () => {
  it("drops the comma after the weekday", () => {
    expect(formatInstantShort(zonedDateTime("2026-08-28", "10:00", BERLIN), NEW_YORK)).toBe(
      "Fri 28 Aug 04:00",
    )
  })

  it("handles a date boundary in the guest timezone", () => {
    expect(formatInstantShort(zonedDateTime("2026-08-28", "01:00", BERLIN), LOS_ANGELES)).toBe(
      "Thu 27 Aug 16:00",
    )
  })
})

describe("formatDateTimeLong", () => {
  it("reads back the wall clock it was given", () => {
    expect(formatDateTimeLong("2026-08-28", "10:00", BERLIN)).toBe(
      "Friday, 28 August 2026 at 10:00",
    )
  })

  it("keeps the wall clock across a DST boundary", () => {
    expect(formatDateTimeLong("2026-03-29", "03:30", BERLIN)).toBe(
      "Sunday, 29 March 2026 at 03:30",
    )
    expect(formatDateTimeLong("2026-10-25", "08:00", BERLIN)).toBe(
      "Sunday, 25 October 2026 at 08:00",
    )
  })
})

describe("formatDateTimeShort", () => {
  it("formats a wall clock compactly", () => {
    expect(formatDateTimeShort("2026-08-28", "10:00", BERLIN)).toBe("Fri 28 Aug 10:00")
  })
})

describe("formatDateLong", () => {
  it("formats the date without a time", () => {
    expect(formatDateLong("2026-09-02", BERLIN)).toBe("Wednesday, 2 September 2026")
  })

  it("does not drift a date that sits next to a transition", () => {
    expect(formatDateLong("2026-03-29", BERLIN)).toBe("Sunday, 29 March 2026")
    expect(formatDateLong("2026-10-25", BERLIN)).toBe("Sunday, 25 October 2026")
  })

  it("does not drift a date whose own midnight does not exist", () => {
    // America/Santiago springs forward at 2026-09-06 00:00 local, so the noon
    // anchor is the only reason this date survives the conversion.
    expect(formatDateLong("2026-09-06", "America/Santiago")).toBe("Sunday, 6 September 2026")
    expect(formatDateTimeLong("2026-09-06", "12:00", "America/Santiago")).toBe(
      "Sunday, 6 September 2026 at 12:00",
    )
  })
})

describe("formatTimeOfDay", () => {
  it("formats the time without a date", () => {
    expect(formatTimeOfDay("2026-08-28", "11:00", BERLIN)).toBe("11:00")
    expect(formatTimeOfDay("2026-08-28", "09:05", BERLIN)).toBe("09:05")
  })

  it("renders midnight as 00:00", () => {
    expect(formatTimeOfDay("2026-08-28", "00:00", BERLIN)).toBe("00:00")
  })
})

describe("dayOfWeek", () => {
  it("returns the uppercase short weekday", () => {
    expect(dayOfWeek("2026-08-28", BERLIN)).toBe("FRI")
    expect(dayOfWeek("2026-08-30", BERLIN)).toBe("SUN")
    expect(dayOfWeek("2026-03-30", BERLIN)).toBe("MON")
  })

  it("is stable across a DST transition of the anchor hour", () => {
    expect(dayOfWeek("2026-03-29", BERLIN)).toBe("SUN")
    expect(dayOfWeek("2026-10-25", BERLIN)).toBe("SUN")
  })
})

describe("addDays", () => {
  it("moves the calendar date by whole days", () => {
    expect(addDays("2026-08-28", 1, BERLIN)).toBe("2026-08-29")
    expect(addDays("2026-08-28", 0, BERLIN)).toBe("2026-08-28")
    expect(addDays("2026-08-28", -1, BERLIN)).toBe("2026-08-27")
    expect(addDays("2026-12-31", 1, BERLIN)).toBe("2027-01-01")
    expect(addDays("2027-01-01", -1, BERLIN)).toBe("2026-12-31")
  })

  it("crosses the spring-forward boundary without losing a day", () => {
    // Berlin 2026-03-29 is 23 hours long. The day before the transition starts
    // at 22:00Z and the transition day starts at 23:00Z: +86_400_000 from
    // local midnight lands at 01:00 on 2026-03-29, so a day is skipped.
    // Noon anchoring keeps the date.
    expect(addDays("2026-03-28", 1, BERLIN)).toBe("2026-03-29")
    expect(addDays("2026-03-28", 2, BERLIN)).toBe("2026-03-30")
  })

  it("goes back over the spring-forward boundary without losing a day", () => {
    expect(addDays("2026-03-29", -1, BERLIN)).toBe("2026-03-28")
    expect(addDays("2026-03-29", -2, BERLIN)).toBe("2026-03-27")
  })

  it("crosses the fall-back boundary without gaining a day", () => {
    // Berlin 2026-10-25 is 25 hours long. The day before the transition starts
    // at 22:00Z and the transition day starts at 23:00Z: the shift is -86_400_000
    // from local midnight, which lands back on the day it started from.
    expect(addDays("2026-10-24", 1, BERLIN)).toBe("2026-10-25")
    expect(addDays("2026-10-24", 2, BERLIN)).toBe("2026-10-26")
  })

  it("goes back over the fall-back boundary without gaining a day", () => {
    expect(addDays("2026-10-25", -1, BERLIN)).toBe("2026-10-24")
    expect(addDays("2026-10-25", -2, BERLIN)).toBe("2026-10-23")
  })

  it("leaves no gap when walking across the spring transition day by day", () => {
    let date = "2026-03-25"
    const visited: string[] = []
    for (let step = 0; step < 8; step++) {
      visited.push(date)
      date = addDays(date, 1, BERLIN)
    }
    expect(visited).toEqual([
      "2026-03-25",
      "2026-03-26",
      "2026-03-27",
      "2026-03-28",
      "2026-03-29",
      "2026-03-30",
      "2026-03-31",
      "2026-04-01",
    ])
    expect(addDays("2026-04-01", -8, BERLIN)).toBe("2026-03-24")
  })

  it("crosses a month and a transition in a zone on a half-hour offset", () => {
    // Australia/Lord_Howe shifts by 30 minutes, not 60.
    expect(addDays("2026-04-04", 1, "Australia/Lord_Howe")).toBe("2026-04-05")
    expect(addDays("2026-04-05", -1, "Australia/Lord_Howe")).toBe("2026-04-04")
    expect(addDays("2026-09-30", 30, "Asia/Kolkata")).toBe("2026-10-30")
  })
})

describe("minToHHMM", () => {
  it("formats minutes since midnight as HH:MM", () => {
    expect(minToHHMM(0)).toBe("00:00")
    expect(minToHHMM(540)).toBe("09:00")
    expect(minToHHMM(570)).toBe("09:30")
    expect(minToHHMM(1439)).toBe("23:59")
  })

  it("renders the exclusive end of a day as 24:00", () => {
    // Callers use 1440 as a range bound, so it is passed through, not wrapped.
    expect(minToHHMM(1440)).toBe("24:00")
  })
})

describe("invalid timezone fallback", () => {
  it("formats a guest instant in the host zone when the stored zone is invalid", () => {
    const instant = zonedDateTime("2026-08-28", "10:00", BERLIN)
    const guestTz = validTimeZoneOr("Not/A_Timezone", BERLIN)
    expect(guestTz).toBe(BERLIN)
    expect(formatInstantLong(instant, guestTz)).toBe("Friday, 28 August 2026 at 10:00")
    expect(formatInstantShort(instant, guestTz)).toBe("Fri 28 Aug 10:00")
  })
})

describe("addDays without a zone", () => {
  it("adds days within a month and across month and year boundaries", () => {
    expect(addDays("2026-08-10", 5)).toBe("2026-08-15")
    expect(addDays("2026-08-31", 1)).toBe("2026-09-01")
    expect(addDays("2026-09-01", -1)).toBe("2026-08-31")
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01")
    expect(addDays("2027-01-01", -1)).toBe("2026-12-31")
    expect(addDays("2026-08-10", 0)).toBe("2026-08-10")
  })

  it("handles a leap day", () => {
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29")
    expect(addDays("2028-02-29", 1)).toBe("2028-03-01")
    expect(addDays("2026-02-28", 1)).toBe("2026-03-01")
  })

  it("does not drift across the days a zone changes its clocks", () => {
    expect(addDays("2026-03-28", 1)).toBe("2026-03-29")
    expect(addDays("2026-03-29", 1)).toBe("2026-03-30")
    expect(addDays("2026-10-24", 1)).toBe("2026-10-25")
    expect(addDays("2026-10-25", 1)).toBe("2026-10-26")
  })

  it("rejects a day the calendar does not have instead of rolling it over", () => {
    expect(() => addDays("2026-02-30", 1)).toThrow("expected a YYYY-MM-DD date")
    expect(() => addDays("2026-13-01", 1)).toThrow("expected a YYYY-MM-DD date")
    expect(() => addDays("10/08/2026", 1)).toThrow("expected a YYYY-MM-DD date")
  })

  it("throws past 9999-12-31 instead of clamping or answering a six-digit year", () => {
    expect(() => addDays("9999-12-31", 5))
      .toThrow("expected a date in the 0001-9999 window, received: +010000-01")
    expect(addDays("9999-12-30", 1)).toBe("9999-12-31")
  })

  it("steps a calendar day where the zone-aware call follows a zone that skipped one", () => {
    // Samoa moved across the date line and has no 2011-12-30.
    expect(addDays("2011-12-29", 1)).toBe("2011-12-30")
    expect(addDays("2011-12-29", 1, "Pacific/Apia")).toBe("2011-12-31")
  })
})

describe("canonicalTimeZone", () => {
  it("returns a zone the runtime lists exactly as given", () => {
    expect(canonicalTimeZone("America/New_York")).toBe("America/New_York")
  })

  it("never renames a listed legacy spelling to a modern one", () => {
    // Deno's ICU lists Asia/Calcutta and not Asia/Kolkata; neither is rewritten to the other.
    expect(canonicalTimeZone("Asia/Calcutta")).toBe("Asia/Calcutta")
    expect(canonicalTimeZone("Asia/Kolkata")).toBe("Asia/Kolkata")
  })

  it("resolves a slash-less alias to the zone it links to", () => {
    expect(canonicalTimeZone("Japan")).toBe("Asia/Tokyo")
  })

  it("resolves a slash-less alias Node's Intl keeps, in any casing", () => {
    expect(canonicalTimeZone("EST5EDT")).toBe("America/New_York")
    expect(canonicalTimeZone("pst8pdt")).toBe("America/Los_Angeles")
  })

  it("fixes only the casing of a listed name", () => {
    expect(canonicalTimeZone("america/new_york")).toBe("America/New_York")
  })

  it("fixes the casing of an unlisted name Intl resolves to itself", () => {
    expect(canonicalTimeZone("etc/gmt+5")).toBe("Etc/GMT+5")
  })

  it("keeps a slashed alias as given when Intl would rename it", () => {
    // US/Eastern resolves to America/New_York; the answer is discarded, not applied.
    expect(canonicalTimeZone("US/Eastern")).toBe("US/Eastern")
  })

  it("throws on an invalid zone", () => {
    expect(() => canonicalTimeZone("Not/A_Zone")).toThrow(RangeError)
  })
})

describe("canonicalValidTimeZoneOrNull", () => {
  it("canonicalises a valid zone", () => {
    expect(canonicalValidTimeZoneOrNull("japan")).toBe("Asia/Tokyo")
  })

  it("returns null for an invalid, empty or missing zone", () => {
    expect(canonicalValidTimeZoneOrNull("Not/A_Zone")).toBeNull()
    expect(canonicalValidTimeZoneOrNull("")).toBeNull()
    expect(canonicalValidTimeZoneOrNull(undefined)).toBeNull()
    expect(canonicalValidTimeZoneOrNull(null)).toBeNull()
  })
})

describe("canonicalTimeZoneOr", () => {
  it("returns the canonical zone when valid and the fallback otherwise", () => {
    expect(canonicalTimeZoneOr("Japan", "UTC")).toBe("Asia/Tokyo")
    expect(canonicalTimeZoneOr("Not/A_Zone", "Europe/Berlin")).toBe("Europe/Berlin")
    expect(canonicalTimeZoneOr(undefined, "Europe/Berlin")).toBe("Europe/Berlin")
  })
})

describe("zoneCity", () => {
  it("takes the last segment and turns underscores into spaces", () => {
    expect(zoneCity("America/New_York")).toBe("New York")
    expect(zoneCity("America/Argentina/Buenos_Aires")).toBe("Buenos Aires")
    expect(zoneCity("Asia/Kolkata")).toBe("Kolkata")
  })

  it("turns every underscore into a space, as in the documented Asia/Ho_Chi_Minh", () => {
    expect(zoneCity("Asia/Ho_Chi_Minh")).toBe("Ho Chi Minh")
  })

  it("spells a city whose IANA name drops a space or an apostrophe as CLDR does", () => {
    expect(zoneCity("Antarctica/DumontDUrville")).toBe("Dumont d’Urville")
    expect(zoneCity("America/St_Johns")).toBe("St. John’s")
    expect(zoneCity("toString")).toBe("toString")
  })

  it("returns a slash-less name whole", () => {
    expect(zoneCity("UTC")).toBe("UTC")
  })

  it("reads a missing zone from untyped JSON as - instead of throwing", () => {
    expect(zoneCity(undefined as unknown as string)).toBe("-")
  })
})

describe("zoneOffsetLabel", () => {
  const winter = new Date("2026-01-15T12:00:00Z")
  const summer = new Date("2026-07-15T12:00:00Z")

  it("writes a half-hour zone with minutes", () => {
    expect(zoneOffsetLabel("Asia/Kolkata", winter)).toBe("UTC+5:30")
  })

  it("follows daylight saving time on both sides of a change", () => {
    expect(zoneOffsetLabel("America/New_York", winter)).toBe("UTC-5")
    expect(zoneOffsetLabel("America/New_York", summer)).toBe("UTC-4")
    // The exact instants of the 2026 spring-forward: 07:00Z is 02:00 EST, the gap's start.
    expect(zoneOffsetLabel("America/New_York", new Date("2026-03-08T06:59:00Z"))).toBe("UTC-5")
    expect(zoneOffsetLabel("America/New_York", new Date("2026-03-08T07:00:00Z"))).toBe("UTC-4")
  })

  it("writes UTC as a signed zero", () => {
    expect(zoneOffsetLabel("UTC", winter)).toBe("UTC+0")
  })

  it("writes a negative half-hour offset with its sign once", () => {
    expect(zoneOffsetLabel("America/St_Johns", winter)).toBe("UTC-3:30")
  })

  it("writes the offset against GMT when asked", () => {
    expect(zoneOffsetLabel("Asia/Kolkata", winter, "GMT")).toBe("GMT+5:30")
  })

  it("returns a zone the runtime does not know as its name instead of throwing", () => {
    expect(zoneOffsetLabel("Mars/Olympus_Mons", winter, "GMT")).toBe("Mars/Olympus_Mons")
  })

  it("reads a missing zone from untyped JSON as - instead of the host's offset", () => {
    expect(zoneOffsetLabel(undefined as unknown as string, winter)).toBe("-")
  })
})

describe("zoneLabel", () => {
  const winter = new Date("2026-01-15T12:00:00Z")
  const summer = new Date("2026-07-15T12:00:00Z")

  it("names the city, its area and the offset at the given instant", () => {
    expect(zoneLabel("Europe/Berlin", summer)).toBe("Berlin, Europe\u00a0· GMT+2")
    expect(zoneLabel("Europe/Berlin", winter)).toBe("Berlin, Europe\u00a0· GMT+1")
    expect(zoneLabel("America/Argentina/Buenos_Aires", winter)).toBe(
      "Buenos Aires, America\u00a0· GMT-3",
    )
  })

  it("leaves the area out of a slash-less zone", () => {
    expect(zoneLabel("UTC", winter)).toBe("UTC\u00a0· GMT+0")
  })

  it("keeps the separator dot off a new line with a no-break space (#1147)", () => {
    expect(zoneLabel("Europe/Berlin", summer)).toContain("Europe\u00a0· ")
    expect(zoneLabel("Europe/Berlin", summer)).not.toContain(" · ")
    expect(zoneLabel("UTC", winter)).toContain("UTC\u00a0· ")
    expect(zoneLabel("UTC", winter)).not.toContain(" · ")
  })

  it("writes the offset against the requested word", () => {
    expect(zoneLabel("Asia/Kolkata", winter, { prefix: "UTC" })).toBe(
      "Kolkata, Asia\u00a0· UTC+5:30",
    )
  })

  it("lets the caller join the parts in its own order", () => {
    const label = zoneLabel("America/New_York", summer, {
      join: ({ city, area, offset }) => `${offset} ${area} – ${city}`,
    })
    expect(label).toBe("GMT-4 America – New York")
  })

  it("returns a zone the runtime does not know as its name instead of throwing", () => {
    expect(zoneLabel("Mars/Olympus_Mons", winter)).toBe("Mars/Olympus_Mons")
  })

  it("reads a missing zone from untyped JSON as - instead of throwing", () => {
    expect(zoneLabel(undefined as unknown as string, winter)).toBe("-")
  })
})

/** The default label's separator: a no-break space, then the dot. */
const DOT = `${String.fromCharCode(0xa0)}· `

/** What `Intl` itself calls `tz` in `locale`, so a test states the ICU data it relies on. */
function intlZoneName(locale: string, tz: string, at: Date): string {
  return new Intl.DateTimeFormat(locale, { timeZone: tz, timeZoneName: "longGeneric" })
    .formatToParts(at).find((part) => part.type === "timeZoneName")?.value ?? ""
}

/**
 * A zone whose Russian name, in this runtime's ICU data, is only its city, or `undefined` when
 * there is none. Which zones these are differs between ICU builds: Deno names
 * `Antarctica/Troll` `Troll`, Node 26 `Тролль` and has no such zone, so the test looks one up.
 */
function cityNamedZone(at: Date): string | undefined {
  const found = Intl.supportedValuesOf("timeZone")
    .find((tz) => intlZoneName("ru", tz, at) === zoneCity(tz))
  // Deno is the runtime the main check uses, so there the case must not go untested.
  if (`Deno` in globalThis && !found) throw new Error(`no zone named only by its city in ru`)
  return found
}

describe("zoneLabel in another language (#788)", () => {
  const summer = new Date("2026-07-15T12:00:00Z")

  /** The parts the default join would get, read through a custom `join`. */
  function partsOf(tz: string, locale?: string): ZoneLabelParts {
    let seen: ZoneLabelParts | undefined
    zoneLabel(tz, summer, { locale, join: (parts) => (seen = parts, "") })
    if (!seen) throw new Error(`join was not called for ${tz}`)
    return seen
  }

  it("has no name without a locale and keeps the English label", () => {
    expect(partsOf(BERLIN).name).toBe("")
    expect(zoneLabel(BERLIN, summer)).toBe(`Berlin, Europe${DOT}GMT+2`)
  })

  it("leads with the zone's name in the given language, the city in brackets", () => {
    expect(zoneLabel(BERLIN, summer, { locale: "de" }))
      .toBe(`Mitteleuropäische Zeit (Berlin)${DOT}GMT+2`)
  })

  it("gives no name when Intl answers only an offset", () => {
    // Node answers `GMT+00:00`, Deno a plain `GMT`: both are no name.
    expect(intlZoneName("de", UTC_ZONE, summer)).toMatch(/^GMT/)
    expect(partsOf(UTC_ZONE, "de").name).toBe("")
    expect(zoneLabel(UTC_ZONE, summer, { locale: "de" })).toBe(`UTC${DOT}GMT+0`)
  })

  it("gives no name when Intl answers an offset in non-ASCII digits", () => {
    for (const locale of [`de-u-nu-arab`, `fa`]) {
      const name = intlZoneName(locale, `Etc/GMT-3`, summer)
      expect(name).toMatch(/\p{Nd}/u)
      expect(name).not.toMatch(/\d/)
      expect(zoneLabel(`Etc/GMT-3`, summer, { locale })).toBe(`GMT-3${DOT}GMT+3`)
    }
  })

  it("gives no name when Intl answers the city itself", () => {
    const tz = cityNamedZone(summer)
    if (!tz) return
    expect(partsOf(tz, "ru").name).toBe("")
    expect(zoneLabel(tz, summer, { locale: "ru" }))
      .toBe(`${zoneCity(tz)}${DOT}${zoneOffsetLabel(tz, summer, "GMT")}`)
  })

  it("leaves the English area out when a locale is given but the zone has no name", () => {
    expect(intlZoneName("de", "Etc/GMT-3", summer)).toMatch(/\d/)
    expect(zoneLabel("Etc/GMT-3", summer)).toBe(`GMT-3, Etc${DOT}GMT+3`)
    expect(zoneLabel("Etc/GMT-3", summer, { locale: "de" })).toBe(`GMT-3${DOT}GMT+3`)
  })

  it("reads a locale written with an underscore as the same tag with a hyphen", () => {
    expect(zoneLabel(BERLIN, summer, { locale: "de_DE" }))
      .toBe(zoneLabel(BERLIN, summer, { locale: "de-DE" }))
    expect(partsOf(BERLIN, "de_DE").name).toBe("Mitteleuropäische Zeit")
  })

  it("reads a malformed locale as no locale instead of throwing", () => {
    for (const locale of ["!!", "", 42 as unknown as string]) {
      expect(zoneLabel(BERLIN, summer, { locale })).toBe(`Berlin, Europe${DOT}GMT+2`)
    }
  })

  it("returns an unknown or missing zone as before when a locale is given", () => {
    expect(zoneLabel("Mars/Olympus_Mons", summer, { locale: "de" })).toBe("Mars/Olympus_Mons")
    expect(zoneLabel(undefined as unknown as string, summer, { locale: "de" })).toBe("-")
  })

  it("hands the name to a custom join", () => {
    expect(partsOf(BERLIN, "de")).toEqual({
      city: "Berlin",
      area: "Europe",
      offset: "GMT+2",
      name: "Mitteleuropäische Zeit",
    })
  })

  it("keeps its formatter caches bounded however many locales callers send", () => {
    for (let index = 0; index < FORMATTER_CACHE_LIMIT * 3; index++) {
      zoneLabel(BERLIN, summer, { locale: `en-x-a${String(index).padStart(5, "0")}` })
    }
    for (const cache of formatterCaches) {
      expect(cache.size).toBeLessThanOrEqual(FORMATTER_CACHE_LIMIT)
    }
  })
})

describe("timeZoneOptions in another language (#788)", () => {
  const summer = new Date("2026-07-15T12:00:00Z")

  function option(tz: string, locale?: string): TimeZoneOption {
    const [found] = timeZoneOptions(summer, { zones: [tz], locale })
    if (!found) throw new Error(`no option for ${tz}`)
    return found
  }

  it("leads the label with the zone's name in the given language", () => {
    expect(option(BERLIN, "de").name).toBe("Mitteleuropäische Zeit")
    expect(option(BERLIN, "de").label).toBe("Mitteleuropäische Zeit (Berlin), GMT+2")
  })

  it("finds a zone by its name in the given language", () => {
    expect(option(BERLIN, "de").searchText).toContain("mitteleuro")
  })

  it("gives no name when Intl answers only an offset", () => {
    expect(option(UTC_ZONE, "de")).toMatchObject({ name: "", label: "UTC, GMT+0" })
  })

  it("gives no name when Intl answers the city itself", () => {
    const tz = cityNamedZone(summer)
    if (!tz) return
    expect(option(tz, "ru")).toMatchObject({
      name: "",
      label: `${zoneCity(tz)}, ${zoneOffsetLabel(tz, summer, "GMT")}`,
    })
  })

  it("reads a locale written with an underscore as the same tag with a hyphen", () => {
    expect(option(BERLIN, "de_DE")).toEqual(option(BERLIN, "de-DE"))
    expect(option(BERLIN, "de_DE").name).toBe("Mitteleuropäische Zeit")
  })

  it("reads a malformed locale as no locale instead of throwing", () => {
    expect(option(BERLIN, "!!")).toEqual(option(BERLIN))
  })
})

describe("timeZoneOptions", () => {
  const summer = new Date("2026-07-15T12:00:00Z")
  const winter = new Date("2026-01-15T12:00:00Z")

  it("labels each zone with its city and its offset at the given instant", () => {
    const [berlin] = timeZoneOptions(summer, { zones: [BERLIN] })
    expect(berlin).toEqual({
      value: BERLIN,
      city: "Berlin",
      area: "Europe",
      offsetMinutes: 120,
      offset: "GMT+2",
      label: "Berlin, GMT+2",
      name: "",
      searchText: "europe/berlin berlin europe gmt+2 utc+2",
    })
    expect(timeZoneOptions(winter, { zones: [BERLIN] })[0]?.label).toBe("Berlin, GMT+1")
  })

  it("sorts west to east, then by city", () => {
    const zones = [BERLIN, "Africa/Lagos", NEW_YORK, LOS_ANGELES, "Europe/Amsterdam"]
    expect(timeZoneOptions(winter, { zones }).map((option) => option.value)).toEqual([
      LOS_ANGELES,
      NEW_YORK,
      "Europe/Amsterdam",
      BERLIN,
      "Africa/Lagos",
    ])
  })

  it("leaves out a name the runtime does not know, and lists a name once", () => {
    const zones = [BERLIN, "Not/A_Zone", BERLIN]
    expect(timeZoneOptions(winter, { zones }).map((option) => option.value)).toEqual([BERLIN])
  })

  it("writes the offset against UTC when asked", () => {
    expect(timeZoneOptions(winter, { zones: [UTC_ZONE], prefix: "UTC" })[0]?.label)
      .toBe("UTC, UTC+0")
  })

  it("finds a respelled city by its IANA name as well", () => {
    const [option] = timeZoneOptions(winter, { zones: ["Antarctica/DumontDUrville"] })
    expect(option?.label).toBe("Dumont d’Urville, GMT+10")
    expect(option?.searchText).toContain("dumontdurville")
  })

  it("finds a zone by its offset written against either word", () => {
    const [gmtLabel] = timeZoneOptions(summer, { zones: [BERLIN] })
    const [utcLabel] = timeZoneOptions(summer, { zones: [BERLIN], prefix: "UTC" })
    expect(gmtLabel?.searchText).toContain("utc+2")
    expect(utcLabel?.searchText).toContain("gmt+2")
  })

  it("lists every zone the runtime knows, UTC included, by default", () => {
    const values = timeZoneOptions(winter).map((option) => option.value)
    expect(values).toContain(UTC_ZONE)
    expect(values).toContain(BERLIN)
    expect(values.length).toBeGreaterThanOrEqual(Intl.supportedValuesOf("timeZone").length)
  })
})
