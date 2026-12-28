// Behaviour tests for reading the offsets of a VTIMEZONE.

import { assertEquals } from "@std/assert"
import { parseIcal } from "./ical.ts"
import { vtimezoneInstant, vtimezoneWallClock } from "./ical-timezone.ts"

/** A calendar whose one VTIMEZONE `Head Office` has a STANDARD part with these offsets. */
function office(from: string, to: string) {
  const parsed = parseIcal(
    [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//test//EN",
      "BEGIN:VTIMEZONE",
      "TZID:Head Office",
      "BEGIN:STANDARD",
      "DTSTART:16010101T000000",
      `TZOFFSETFROM:${from}`,
      `TZOFFSETTO:${to}`,
      "END:STANDARD",
      "END:VTIMEZONE",
      "END:VCALENDAR",
      "",
    ].join("\r\n"),
  )
  if (!parsed.success) throw new Error(parsed.error.message)
  return parsed.output
}

const at = (ms: number | undefined) => ms === undefined ? undefined : new Date(ms).toISOString()

Deno.test("a VTIMEZONE offset of up to 18 hours either way is read, local mean time included", () => {
  const instant = (offset: string) =>
    at(vtimezoneInstant(office(offset, offset), "Head Office", "2026-10-12", "09:00:00"))
  assertEquals(instant("+1400"), "2026-10-11T19:00:00.000Z")
  assertEquals(instant("+0530"), "2026-10-12T03:30:00.000Z")
  // Local mean time of Anchorage before 1867 and of Manila before 1845.
  assertEquals(instant("+140024"), "2026-10-11T18:59:36.000Z")
  assertEquals(instant("-155608"), "2026-10-13T00:56:08.000Z")
  assertEquals(instant("+1800"), "2026-10-11T15:00:00.000Z")
  assertEquals(instant("-1800"), "2026-10-13T03:00:00.000Z")
})

Deno.test("a VTIMEZONE offset beyond 18 hours or with more than 59 minutes makes the zone unusable", () => {
  for (const [from, to] of [["+9900", "+9800"], ["+0100", "+1801"], ["-1900", "-1900"]]) {
    const root = office(from!, to!)
    assertEquals(vtimezoneInstant(root, "Head Office", "2026-10-12", "09:00:00"), undefined, from)
  }
  const minutes = office("+0160", "+0160")
  assertEquals(vtimezoneInstant(minutes, "Head Office", "2026-10-12", "09:00:00"), undefined)
})

function dstOffice() {
  const parsed = parseIcal(
    [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//test//EN",
      "BEGIN:VTIMEZONE",
      "TZID:Custom/Office",
      "BEGIN:STANDARD",
      "DTSTART:19701025T030000",
      "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU",
      "TZOFFSETFROM:+0200",
      "TZOFFSETTO:+0100",
      "END:STANDARD",
      "BEGIN:DAYLIGHT",
      "DTSTART:19700329T020000",
      "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU",
      "TZOFFSETFROM:+0100",
      "TZOFFSETTO:+0200",
      "END:DAYLIGHT",
      "END:VTIMEZONE",
      "END:VCALENDAR",
      "",
    ].join("\r\n"),
  )
  if (!parsed.success) throw new Error(parsed.error.message)
  return parsed.output
}

Deno.test("vtimezoneWallClock reads summer, winter, transitions and LMT offsets", () => {
  const root = dstOffice()
  const read = (iso: string) => vtimezoneWallClock(root, "Custom/Office", Date.parse(iso))
  assertEquals(read("2026-07-01T12:00:00.000Z"), { date: "2026-07-01", time: "14:00:00" })
  assertEquals(read("2026-01-15T12:00:00.000Z"), { date: "2026-01-15", time: "13:00:00" })
  // Spring forward at 2026-03-29T01:00:00Z: +01:00 -> +02:00.
  assertEquals(read("2026-03-29T00:59:59.999Z"), { date: "2026-03-29", time: "01:59:59" })
  assertEquals(read("2026-03-29T01:00:00.000Z"), { date: "2026-03-29", time: "03:00:00" })
  // Before the first transition (1970-03-29T01:00:00Z) uses its TZOFFSETFROM (+01:00).
  assertEquals(read("1960-06-01T12:00:00.000Z"), { date: "1960-06-01", time: "13:00:00" })
  // LMT offsets with seconds.
  assertEquals(
    vtimezoneWallClock(
      office("+140024", "+140024"),
      "Head Office",
      Date.parse("2026-10-11T18:59:36.000Z"),
    ),
    { date: "2026-10-12", time: "09:00:00" },
  )
  assertEquals(
    vtimezoneWallClock(
      office("-155608", "-155608"),
      "Head Office",
      Date.parse("2026-10-13T00:56:08.000Z"),
    ),
    { date: "2026-10-12", time: "09:00:00" },
  )
  // Missing, unusable, or non-finite instant.
  assertEquals(vtimezoneWallClock(root, "No/Such", Date.parse("2026-07-01T12:00:00Z")), undefined)
  assertEquals(
    vtimezoneWallClock(office("+9900", "+9900"), "Head Office", Date.parse("2026-07-01T12:00:00Z")),
    undefined,
  )
  assertEquals(vtimezoneWallClock(root, "Custom/Office", Number.NaN), undefined)
  assertEquals(vtimezoneWallClock(root, "Custom/Office", Infinity), undefined)
})
