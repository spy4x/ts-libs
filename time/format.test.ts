import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"

import { createFormatters, deviceFormat, regionHourCycle } from "./format.ts"

/** Saturday 17 October 2026, 13:45 UTC: 15:45 in Berlin, 22:45 in Tokyo. */
const AT = Date.parse("2026-10-17T13:45:00Z")
const BERLIN_DEVICE = { locale: "en-GB", timeZone: "Europe/Berlin" }
const fixed = { device: BERLIN_DEVICE, now: () => AT }

describe("createFormatters", () => {
  it("writes dates and numbers in the person's region format", () => {
    const german = createFormatters({ locale: "de-DE" }, fixed)
    const american = createFormatters({ locale: "en-US" }, fixed)
    expect(german.date(AT)).toBe("17.10.2026")
    expect(american.date(AT)).toBe("Oct 17, 2026")
    expect(german.number(1234.5)).toBe("1.234,5")
    expect(american.number(1234.5)).toBe("1,234.5")
  })

  it("shows the time in the person's chosen zone, not the device's", () => {
    const format = createFormatters({ locale: "en-GB", timeZone: "Asia/Tokyo" }, fixed)
    expect(format.timeZone).toBe("Asia/Tokyo")
    expect(format.time(AT)).toBe("22:45")
  })

  it("follows the device when the locale and zone are automatic", () => {
    const format = createFormatters({ locale: null, timeZone: null }, fixed)
    expect(format.locale).toBe("en-GB")
    expect(format.timeZone).toBe("Europe/Berlin")
    expect(format.dateTime(AT)).toBe("17 Oct 2026, 15:45")
  })

  it("uses the chosen clock over the region format's", () => {
    expect(createFormatters({ locale: "en-US" }, fixed).time(AT)).toBe("3:45 PM")
    expect(createFormatters({ locale: "en-US", hourCycle: "h23" }, fixed).time(AT)).toBe("15:45")
    expect(createFormatters({ locale: "en-GB", hourCycle: "h12" }, fixed).time(AT)).toMatch(
      /^0?3:45\spm$/i,
    )
  })

  it("falls back to the device for an unknown locale tag or zone name", () => {
    const format = createFormatters({ locale: "not a tag", timeZone: "Not/A_Zone" }, fixed)
    expect(format.locale).toBe("en-GB")
    expect(format.timeZone).toBe("Europe/Berlin")
    expect(format.time(AT)).toBe("15:45")
  })

  it("ignores a clock value it does not know", () => {
    const format = createFormatters({ locale: "en-US", hourCycle: "h99" as never }, fixed)
    expect(format.hourCycle).toBeUndefined()
    expect(format.time(AT)).toBe("3:45 PM")
  })

  it("writes a missing or unreadable date as a dash", () => {
    const format = createFormatters({}, fixed)
    for (const value of [null, undefined, "", "not a date"]) {
      expect(format.date(value)).toBe("-")
      expect(format.time(value)).toBe("-")
      expect(format.dateTime(value)).toBe("-")
      expect(format.relative(value)).toBe("-")
      expect(format.dayMonth(value)).toBe("-")
      expect(format.month(value)).toBe("-")
      expect(format.exact(value)).toBe("-")
    }
  })

  it("accepts a Date, epoch milliseconds and an ISO string alike", () => {
    const format = createFormatters({}, fixed)
    const expected = format.dateTime(AT)
    expect(format.dateTime(new Date(AT))).toBe(expected)
    expect(format.dateTime("2026-10-17T13:45:00Z")).toBe(expected)
  })

  it("prints a YYYY-MM-DD date as written in every zone", () => {
    for (const timeZone of ["America/New_York", "Pacific/Auckland", "Pacific/Kiritimati", "UTC"]) {
      const format = createFormatters({ locale: "en-GB", timeZone }, fixed)
      expect(format.date("2026-03-01")).toBe("1 Mar 2026")
      expect(format.dayMonth("2026-03-01")).toBe("1 Mar")
      expect(format.month("2026-03-01")).toBe("Mar")
      expect(format.dateTime("2026-03-01")).toBe("1 Mar 2026, 00:00")
    }
  })

  it("reads a date and time without an offset as wall time in the person's zone", () => {
    const newYork = createFormatters(
      { locale: "en-GB", timeZone: "America/New_York", hourCycle: "h23" },
      fixed,
    )
    expect(newYork.dateTime("2026-03-01T10:00")).toBe("1 Mar 2026, 10:00")
    expect(newYork.dateTime("2026-03-01 10:00")).toBe("1 Mar 2026, 10:00")
    expect(newYork.exact("2026-03-01T10:00:09")).toBe("1 Mar 2026, 10:00:09 GMT-5")
    expect(newYork.exact("2026-03-01T10:00:09.5")).toBe("1 Mar 2026, 10:00:09 GMT-5")
    expect(newYork.utc().dateTime("2026-03-01T10:00")).toBe("1 Mar 2026, 10:00")
    // An offset still wins over the zone.
    expect(newYork.dateTime("2026-03-01T10:00Z")).toBe("1 Mar 2026, 05:00")
  })

  it("moves a wall time the clock skips to the first time after the jump", () => {
    // New York skips 02:00-03:00 on 8 March 2026; midnight is skipped in Santiago on 6 Sep 2026.
    const newYork = createFormatters(
      { locale: "en-GB", timeZone: "America/New_York", hourCycle: "h23" },
      fixed,
    )
    expect(newYork.dateTime("2026-03-08T02:30")).toBe("8 Mar 2026, 03:30")
    // 01:30 happens twice on 1 November 2026, first in daylight time (GMT-4): the earlier wins.
    expect(newYork.exact("2026-11-01T01:30")).toBe("1 Nov 2026, 01:30:00 GMT-4")
    const santiago = createFormatters(
      { locale: "en-GB", timeZone: "America/Santiago", hourCycle: "h23" },
      fixed,
    )
    expect(santiago.dateTime("2026-09-06")).toBe("6 Sept 2026, 01:00")
  })

  it("writes a plain date or wall time the calendar does not have as a dash", () => {
    const format = createFormatters({ timeZone: "America/New_York" }, fixed)
    for (
      const value of [
        "2026-02-30",
        "2026-13-01",
        "2026-03-01T25:00",
        "2026-03-01T10:60",
        "2026-03-01T10:00:60",
      ]
    ) {
      expect(format.date(value)).toBe("-")
      expect(format.dateTime(value)).toBe("-")
    }
  })

  it("writes a date at the requested length", () => {
    const format = createFormatters({ locale: "en-GB" }, fixed)
    expect(format.date(AT, "short")).toBe("17/10/2026")
    expect(format.date(AT, "full")).toBe("Saturday, 17 October 2026")
  })
})

describe("dayMonth", () => {
  it("writes the day without its year in the region format's order", () => {
    expect(createFormatters({ locale: "en-GB" }, fixed).dayMonth(AT)).toBe("17 Oct")
    expect(createFormatters({ locale: "en-US" }, fixed).dayMonth(AT)).toBe("Oct 17")
  })

  it("counts the day in the person's zone", () => {
    // 13:45 UTC on the 17th is 00:45 on the 18th in Auckland (NZDT, UTC+13).
    const format = createFormatters({ locale: "en-GB", timeZone: "Pacific/Auckland" }, fixed)
    expect(format.dayMonth(AT)).toBe("18 Oct")
  })
})

describe("month", () => {
  it("writes the month's short name in the region format's language", () => {
    expect(createFormatters({ locale: "en-GB" }, fixed).month(AT)).toBe("Oct")
    expect(createFormatters({ locale: "de-DE" }, fixed).month(AT)).toBe("Okt")
  })

  it("counts the month in the person's zone", () => {
    // 23:30 UTC on 31 October is 08:30 on 1 November in Tokyo (UTC+9).
    const format = createFormatters({ locale: "en-GB", timeZone: "Asia/Tokyo" }, fixed)
    expect(format.month(`2026-10-31T23:30:00Z`)).toBe("Nov")
    expect(format.utc().month(`2026-10-31T23:30:00Z`)).toBe("Oct")
  })
})

describe("exact", () => {
  const EXACT = Date.parse("2026-10-17T13:45:09Z")

  it("writes the instant to the second with the zone named", () => {
    const format = createFormatters({ locale: "en-GB" }, fixed)
    expect(format.utc().exact(EXACT)).toBe("17 Oct 2026, 13:45:09 UTC")
    expect(format.exact(EXACT)).toBe("17 Oct 2026, 15:45:09 CEST")
  })

  it("writes the date in the region format and the time on the chosen clock", () => {
    const german = createFormatters({ locale: "de-DE" }, fixed)
    const american = createFormatters({ locale: "en-US", hourCycle: "h23" }, fixed)
    expect(german.utc().exact(EXACT)).toBe("17.10.2026, 13:45:09 UTC")
    expect(american.utc().exact(EXACT)).toBe("Oct 17, 2026, 13:45:09 UTC")
  })
})

describe("utc", () => {
  it("keeps the region format and clock but reads the instant in UTC", () => {
    const format = createFormatters(
      { locale: "de-DE", timeZone: "Asia/Tokyo", hourCycle: "h23" },
      fixed,
    )
    const utc = format.utc()
    expect(utc.timeZone).toBe("UTC")
    expect(utc.locale).toBe("de-DE")
    expect(utc.hourCycle).toBe("h23")
    expect(utc.time(AT)).toBe("13:45")
    expect(format.time(AT)).toBe("22:45")
  })

  it("keeps a day counted in UTC on its own date for a reader west of UTC", () => {
    const bucket = Date.parse("2026-10-17T00:00:00Z")
    const reader = createFormatters({ locale: "en-GB", timeZone: "America/New_York" }, fixed)
    expect(reader.dayMonth(bucket)).toBe("16 Oct")
    expect(reader.utc().dayMonth(bucket)).toBe("17 Oct")
  })

  it("keeps the injected current time for relative labels", () => {
    const utc = createFormatters({ locale: "en-GB" }, fixed).utc()
    expect(utc.relative(AT - 5 * 60_000)).toBe("5 minutes ago")
  })
})

describe("regionHourCycle", () => {
  it("reads the clock a region format uses on its own", () => {
    expect(regionHourCycle("en-US")).toBe("h12")
    expect(regionHourCycle("de-DE")).toBe("h23")
    expect(regionHourCycle("en-GB")).toBe("h23")
  })

  it("reads a 0-11 clock as the 12-hour clock", () => {
    expect(
      new Intl.DateTimeFormat("en-US-u-hc-h11", { hour: "numeric" }).resolvedOptions().hourCycle,
    )
      .toBe("h11")
    expect(regionHourCycle("en-US-u-hc-h11")).toBe("h12")
  })

  it("reads a malformed tag as en-GB instead of throwing", () => {
    expect(regionHourCycle("not a tag!!")).toBe("h23")
  })
})

describe("relative", () => {
  const format = createFormatters({ locale: "en-GB" }, fixed)
  const ago = (ms: number) => format.relative(AT - ms)

  it("names the largest unit the distance fills", () => {
    expect(ago(0)).toBe("now")
    expect(ago(30_000)).toBe("30 seconds ago")
    expect(ago(5 * 60_000)).toBe("5 minutes ago")
    expect(ago(3 * 3_600_000)).toBe("3 hours ago")
    expect(ago(26 * 3_600_000)).toBe("yesterday")
    expect(ago(14 * 86_400_000)).toBe("2 weeks ago")
    expect(ago(90 * 86_400_000)).toBe("3 months ago")
    expect(ago(800 * 86_400_000)).toBe("2 years ago")
  })

  it("takes the next unit when rounding reaches it, never 60 seconds", () => {
    expect(ago(59_600)).toBe("1 minute ago")
    expect(ago(59.6 * 60_000)).toBe("1 hour ago")
    expect(ago(23.6 * 3_600_000)).toBe("yesterday")
    expect(format.relative(AT + 23.6 * 3_600_000)).toBe("tomorrow")
    expect(ago(6.6 * 86_400_000)).toBe("last week")
  })

  it("rounds the past and the future alike", () => {
    expect(ago(36 * 3_600_000)).toBe("2 days ago")
    expect(format.relative(AT + 36 * 3_600_000)).toBe("in 2 days")
  })

  it("speaks of the future too", () => {
    expect(format.relative(AT + 2 * 3_600_000)).toBe("in 2 hours")
  })

  it("speaks the person's region format", () => {
    const german = createFormatters({ locale: "de-DE" }, fixed)
    expect(german.relative(AT - 5 * 60_000)).toBe("vor 5 Minuten")
  })
})

describe("deviceFormat", () => {
  it("reports a locale and a zone this runtime accepts", () => {
    const { locale, timeZone } = deviceFormat()
    expect(Intl.DateTimeFormat.supportedLocalesOf([locale])).toHaveLength(1)
    expect(() => new Intl.DateTimeFormat("en", { timeZone })).not.toThrow()
  })
})
