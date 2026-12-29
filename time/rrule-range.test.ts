// Behaviour tests for `occurrencesBetween`. Expected dates come from the calendar and RFC 5545
// section 3.3.10, not from the implementation. Deterministic: explicit zones, no host clock.

import { assert, assertEquals, assertThrows } from "@std/assert"
import { IcalDateKind, type IcalDateValue, parseIcal, resolveInstant } from "./ical.ts"
import {
  nextOccurrence,
  occurrencesBetween,
  type OccurrencesBetweenOptions,
  parseRrule,
  type Rrule,
  RruleErrorCode,
  RruleMonthEnd,
} from "./rrule.ts"

function rule(text: string): Rrule {
  const result = parseRrule(text)
  if (!result.success) throw new Error(`${text}: ${result.error.message}`)
  return result.output
}

const utc = (date: string, time = `09:00:00`): IcalDateValue => ({
  kind: IcalDateKind.Utc,
  date,
  time,
})
const berlin = (date: string, time = `09:00:00`): IcalDateValue => ({
  kind: IcalDateKind.Zoned,
  date,
  time,
  tzid: `Europe/Berlin`,
})
const day = (date: string): IcalDateValue => ({ kind: IcalDateKind.Date, date })

function between(
  text: string,
  options: Omit<OccurrencesBetweenOptions, `from` | `to`> & { from: string; to: string },
): IcalDateValue[] {
  const result = occurrencesBetween(rule(text), {
    ...options,
    from: new Date(options.from),
    to: new Date(options.to),
  })
  if (!result.success) throw new Error(`${text}: ${result.error.message}`)
  return result.output
}

const dates = (values: IcalDateValue[]): string[] => values.map((value) => value.date)

Deno.test(`occurrencesBetween skips months without day 31 when asked to, as RFC 5545 says`, () => {
  const found = between(`FREQ=MONTHLY;BYMONTHDAY=31`, {
    start: utc(`2026-01-31`),
    from: `2026-01-01T00:00:00Z`,
    to: `2026-06-30T23:59:59Z`,
    monthEnd: RruleMonthEnd.Skip,
  })
  assertEquals(dates(found), [`2026-01-31`, `2026-03-31`, `2026-05-31`])
})

Deno.test(`occurrencesBetween clips day 31 to the month's last day by default, as nextOccurrence does`, () => {
  const found = between(`FREQ=MONTHLY;BYMONTHDAY=31`, {
    start: utc(`2026-01-31`),
    from: `2026-01-01T00:00:00Z`,
    to: `2026-06-30T23:59:59Z`,
  })
  assertEquals(dates(found), [
    `2026-01-31`,
    `2026-02-28`,
    `2026-03-31`,
    `2026-04-30`,
    `2026-05-31`,
    `2026-06-30`,
  ])
})

Deno.test(`occurrencesBetween puts BYMONTHDAY=-1 on the last day of every month`, () => {
  const expected = [
    `2026-01-31`,
    `2026-02-28`,
    `2026-03-31`,
    `2026-04-30`,
    `2026-05-31`,
    `2026-06-30`,
  ]
  for (const monthEnd of [RruleMonthEnd.Clip, RruleMonthEnd.Skip]) {
    const found = between(`FREQ=MONTHLY;BYMONTHDAY=-1`, {
      start: utc(`2026-01-31`),
      from: `2026-01-01T00:00:00Z`,
      to: `2026-06-30T23:59:59Z`,
      monthEnd,
    })
    assertEquals(dates(found), expected, `monthEnd ${monthEnd}`)
  }
})

Deno.test(`occurrencesBetween keeps a weekly 09:00 in Berlin at 09:00 across both clock changes`, () => {
  const found = between(`FREQ=WEEKLY`, {
    start: berlin(`2026-03-20`),
    from: `2026-03-20T00:00:00Z`,
    to: `2026-11-06T23:59:59Z`,
  })
  assertEquals(found.length, 34)
  for (const value of found) {
    assertEquals([value.kind, value.time, value.tzid], [
      IcalDateKind.Zoned,
      `09:00:00`,
      `Europe/Berlin`,
    ])
  }
  const instant = (date: string) => {
    const value = found.find((item) => item.date === date)
    assert(value, `${date} is in the range`)
    return resolveInstant(value)!.toISOString()
  }
  // Winter time is UTC+1, summer time UTC+2; the clocks change on 29 March and 25 October 2026.
  assertEquals(instant(`2026-03-27`), `2026-03-27T08:00:00.000Z`)
  assertEquals(instant(`2026-04-03`), `2026-04-03T07:00:00.000Z`)
  assertEquals(instant(`2026-10-23`), `2026-10-23T07:00:00.000Z`)
  assertEquals(instant(`2026-10-30`), `2026-10-30T08:00:00.000Z`)
})

Deno.test(`occurrencesBetween includes an occurrence exactly at either end of the range`, () => {
  const found = between(`FREQ=DAILY`, {
    start: utc(`2026-05-01`),
    from: `2026-05-03T09:00:00Z`,
    to: `2026-05-05T09:00:00Z`,
  })
  assertEquals(dates(found), [`2026-05-03`, `2026-05-04`, `2026-05-05`])
  const inside = between(`FREQ=DAILY`, {
    start: utc(`2026-05-01`),
    from: `2026-05-03T09:00:01Z`,
    to: `2026-05-05T08:59:59Z`,
  })
  assertEquals(dates(inside), [`2026-05-04`])
})

Deno.test(`occurrencesBetween reads a date-only series by its dates in the given zone`, () => {
  // 2026-05-02T22:00:00Z is already 3 May in Tokyo and still 2 May in UTC.
  const options = {
    start: day(`2026-05-01`),
    from: `2026-05-02T22:00:00Z`,
    to: `2026-05-04T00:00:00Z`,
  }
  assertEquals(dates(between(`FREQ=DAILY`, { ...options, timeZone: `Asia/Tokyo` })), [
    `2026-05-03`,
    `2026-05-04`,
  ])
  assertEquals(dates(between(`FREQ=DAILY`, options)), [`2026-05-02`, `2026-05-03`, `2026-05-04`])
})

Deno.test(`occurrencesBetween refuses more occurrences than the limit instead of cutting the list`, () => {
  const options = {
    start: utc(`2026-01-01`),
    from: new Date(`2026-01-01T00:00:00Z`),
    to: new Date(`2026-12-31T23:59:59Z`),
  }
  const tooMany = occurrencesBetween(rule(`FREQ=DAILY`), { ...options, limit: 364 })
  assert(!tooMany.success)
  assertEquals(tooMany.error.code, RruleErrorCode.SearchLimit)
  const exact = occurrencesBetween(rule(`FREQ=DAILY`), { ...options, limit: 365 })
  assert(exact.success)
  assertEquals(exact.output.length, 365)
  const byDefault = occurrencesBetween(rule(`FREQ=DAILY`), {
    ...options,
    to: new Date(`2028-12-31T23:59:59Z`),
  })
  assert(!byDefault.success, `1,096 days are more than the default limit of 1,000`)
  assertEquals(byDefault.error.code, RruleErrorCode.SearchLimit)
})

Deno.test(`occurrencesBetween gives the same dates as chaining nextOccurrence`, () => {
  const rules = [
    `FREQ=DAILY;INTERVAL=3`,
    `FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH`,
    `FREQ=MONTHLY;BYDAY=-1FR`,
    `FREQ=MONTHLY;BYMONTHDAY=31`,
    `FREQ=MONTHLY;BYMONTHDAY=1,15,-1`,
    `FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29`,
    `FREQ=WEEKLY;COUNT=10`,
    `FREQ=DAILY;UNTIL=20260415T080000Z`,
  ]
  // 09:00 on 31 January in Auckland is still 30 January in UTC, so the zone's date is the one used.
  const auckland: IcalDateValue = { ...berlin(`2026-01-31`), tzid: `Pacific/Auckland` }
  assertEquals(resolveInstant(auckland)?.toISOString(), `2026-01-30T20:00:00.000Z`)
  const from = new Date(`2026-03-01T00:00:00Z`)
  // Two years keep a 29 February (2028) and every month end, and stay well inside Bun's 5 s
  // test timeout on a loaded CI machine; six years timed out there (#1113).
  const to = new Date(`2028-03-01T00:00:00Z`)
  for (const start of [berlin(`2026-01-31`), auckland]) {
    for (const text of rules) {
      for (const monthEnd of [RruleMonthEnd.Clip, RruleMonthEnd.Skip]) {
        const chained: IcalDateValue[] = []
        let after = new Date(from.getTime() - 1)
        while (true) {
          const next = nextOccurrence(rule(text), { start, after, monthEnd })
          assert(next.success, text)
          if (next.output === null) break
          const at = resolveInstant(next.output)!
          if (at > to) break
          chained.push(next.output)
          after = at
        }
        const range = occurrencesBetween(rule(text), { start, from, to, monthEnd, limit: 5_000 })
        assert(range.success, text)
        assertEquals(range.output, chained, `${start.tzid} ${text} monthEnd ${monthEnd}`)
      }
    }
  }
})

Deno.test(`occurrencesBetween stops where COUNT ends the series`, () => {
  const found = between(`FREQ=WEEKLY;COUNT=3`, {
    start: utc(`2026-01-05`),
    from: `2026-01-01T00:00:00Z`,
    to: `2026-12-31T00:00:00Z`,
  })
  assertEquals(dates(found), [`2026-01-05`, `2026-01-12`, `2026-01-19`])
})

Deno.test(`occurrencesBetween gives an empty list for a range that ends before it starts`, () => {
  const found = between(`FREQ=DAILY`, {
    start: utc(`2026-01-01`),
    from: `2026-02-01T00:00:00Z`,
    to: `2026-01-01T00:00:00Z`,
  })
  assertEquals(found, [])
})

Deno.test("impossible yearly dates reach the search limit without scanning years", () => {
  const from = new Date("2026-01-01")
  const to = new Date("2027-01-01")
  const cases = [
    ["2000-01-31", "BYMONTH=2;BYMONTHDAY=30"],
    ["2000-01-31", "BYMONTH=2,4;BYMONTHDAY=-31;COUNT=2"],
    ["2000-01-31", "BYMONTH=2;BYMONTHDAY=31,-30;UNTIL=20250101"],
    ["2000-01-31", "BYMONTH=4"],
    ["2025-01-01", "INTERVAL=2;BYMONTH=2;BYMONTHDAY=29"],
    ["2025-01-01", "INTERVAL=2;BYMONTH=2;BYMONTHDAY=29;COUNT=1"],
    ["2025-01-01", "INTERVAL=2;BYMONTH=2;BYMONTHDAY=29;UNTIL=20251231"],
    ["2025-01-01", "INTERVAL=2;BYMONTH=2;BYMONTHDAY=-29"],
    ["2025-01-29", "INTERVAL=2;BYMONTH=2"],
    ["2100-01-01", "INTERVAL=400;BYMONTH=2;BYMONTHDAY=29"],
  ] as const
  for (const [date, parts] of cases) {
    const start = day(date)
    const parsed = rule(`FREQ=YEARLY;${parts}`)
    let reads = 0
    const tracked = {
      ...parsed,
      get byMonth() {
        reads++
        return parsed.byMonth
      },
    }
    const next = nextOccurrence(tracked, { start, after: from })
    const range = occurrencesBetween(tracked, { start, from, to })
    assert(!next.success && !range.success)
    assertEquals(next.error.code, RruleErrorCode.SearchLimit)
    assertEquals(range.error.code, RruleErrorCode.SearchLimit)
    assert(reads < 100, `${parts} read the month list ${reads} times`)
  }
})

Deno.test("yearly intervals keep reachable leap days and other matching dates", () => {
  const cases = [
    [2096, 4, "BYMONTH=2;BYMONTHDAY=29", "2104-02-29"],
    [2026, 2, "BYMONTH=2;BYMONTHDAY=29", "2028-02-29"],
    [2025, 3, "BYMONTH=2;BYMONTHDAY=29", "2028-02-29"],
    [2025, 2, "BYMONTH=2,3;BYMONTHDAY=29", "2027-03-29"],
    [2025, 2, "BYMONTH=2;BYMONTHDAY=29,-1", "2027-02-28"],
  ] as const
  for (const [year, interval, parts, expected] of cases) {
    const parsed = rule(`FREQ=YEARLY;INTERVAL=${interval};${parts}`)
    const start = day(`${year}-01-01`)
    const from = new Date(`${year + 1}-01-01`)
    const to = new Date(`${expected.slice(0, 4)}-12-31`)
    const next = nextOccurrence(parsed, { start, after: from })
    const range = occurrencesBetween(parsed, { start, from, to })
    assert(next.success && range.success)
    assertEquals(next.output, day(expected))
    assertEquals(range.output, [day(expected)])
  }
})

Deno.test("yearly searches keep every possible month and signed day", () => {
  const options = { start: day("2028-01-31"), from: "2028-02-01", to: "2028-03-31" }
  const cases = [
    ["BYMONTH=2,3,3;BYMONTHDAY=31", "2028-03-31"],
    ["BYMONTH=2;BYMONTHDAY=30,-1", "2028-02-29"],
    ["BYMONTH=2;BYMONTHDAY=29", "2028-02-29"],
    ["BYMONTHDAY=31", "2028-03-31"],
    ["BYMONTH=2,3", "2028-03-31"],
  ] as const
  for (const [parts, date] of cases) {
    assertEquals(between(`FREQ=YEARLY;${parts}`, options), [day(date)], parts)
  }
})

Deno.test("a yearly weekday overrides the implicit start day in a hand-built rule", () => {
  const yearly = rule("FREQ=YEARLY;BYMONTH=2")
  yearly.byDay = rule("FREQ=MONTHLY;BYDAY=1MO").byDay
  const next = nextOccurrence(yearly, {
    start: day("2028-01-31"),
    after: new Date("2028-01-31"),
  })
  assert(next.success)
  assertEquals(next.output, day("2028-02-07"))
})

Deno.test("daily month filters ignore the start day", () => {
  const found = between("FREQ=DAILY;BYMONTH=2;COUNT=1", {
    start: day("2028-01-31"),
    from: "2028-02-01",
    to: "2028-02-29",
  })
  assertEquals(found, [day("2028-02-01")])
})

Deno.test("invalid instants and reversed ranges take precedence over impossible dates", () => {
  const impossible = rule("FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30")
  const start = day("2028-01-31")
  const next = nextOccurrence(impossible, { start, after: new Date(NaN) })
  assert(!next.success)
  assertEquals(next.error.code, RruleErrorCode.InvalidStart)
  const range = occurrencesBetween(impossible, { start, from: new Date(1), to: new Date(0) })
  assert(range.success)
  assertEquals(range.output, [])
})

Deno.test(`occurrencesBetween reports a rule that never matches`, () => {
  const result = occurrencesBetween(rule(`FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30`), {
    start: utc(`2026-01-01`),
    from: new Date(`2026-01-01T00:00:00Z`),
    to: new Date(`2027-01-01T00:00:00Z`),
  })
  assert(!result.success)
  assertEquals(result.error.code, RruleErrorCode.SearchLimit)
})

Deno.test(`occurrencesBetween skips ahead for huge daily/weekly COUNT rules from year 1`, () => {
  const utcDay = (year: number, month: number, dayNum: number): number => {
    const date = new Date(0)
    date.setUTCFullYear(year, month - 1, dayNum)
    date.setUTCHours(0, 0, 0, 0)
    return date.getTime() / 86_400_000
  }
  const dailyStop = utcDay(2026, 10, 11) - utcDay(1, 1, 1) + 1
  const beganDaily = performance.now()
  const daily = occurrencesBetween(rule(`FREQ=DAILY;COUNT=${dailyStop}`), {
    start: utc(`0001-01-01`),
    from: new Date(`2026-10-09T00:00:00Z`),
    to: new Date(`2026-10-20T23:59:59Z`),
  })
  assert(daily.success)
  assertEquals(dates(daily.output), [`2026-10-09`, `2026-10-10`, `2026-10-11`])
  assert(performance.now() - beganDaily < 500, `daily took ${performance.now() - beganDaily} ms`)

  const weekStart = utcDay(1, 1, 1)
  const k = Math.floor((utcDay(2026, 10, 12) - weekStart) / 7)
  // 0001-01-01 is Monday: BYDAY=MO,WE gives 2 occurrences in every week from 0 to k - 1.
  const weeklyStop = 2 * k + 1
  const firstMonday = new Date((weekStart + 7 * k) * 86_400_000).toISOString().slice(0, 10)
  const beganWeekly = performance.now()
  const weekly = occurrencesBetween(rule(`FREQ=WEEKLY;BYDAY=MO,WE;COUNT=${weeklyStop}`), {
    start: utc(`0001-01-01`),
    from: new Date(`${firstMonday}T00:00:00Z`),
    to: new Date(`${firstMonday}T23:59:59Z`),
  })
  assert(weekly.success)
  assertEquals(dates(weekly.output), [firstMonday])
  assert(performance.now() - beganWeekly < 500, `weekly took ${performance.now() - beganWeekly} ms`)
})

Deno.test(`occurrencesBetween fails with SearchLimit for filtered counted rules`, () => {
  const result = occurrencesBetween(rule(`FREQ=DAILY;BYMONTH=1;COUNT=1000000`), {
    start: utc(`0001-01-01`),
    from: new Date(`2026-10-01T00:00:00Z`),
    to: new Date(`2026-10-10T00:00:00Z`),
  })
  assert(!result.success)
  assertEquals(result.error.code, RruleErrorCode.SearchLimit)
})

Deno.test(`occurrencesBetween refuses a start, zone or instant it cannot use`, () => {
  const good = { start: utc(`2026-01-01`), from: new Date(0), to: new Date(1) }
  const cases: OccurrencesBetweenOptions[] = [
    { ...good, start: { kind: IcalDateKind.Utc, date: `2026-02-30`, time: `09:00:00` } },
    { ...good, start: day(`2026-01-01`), timeZone: `Mars/Base` },
    { ...good, from: new Date(Number.NaN) },
    { ...good, to: new Date(Number.NaN) },
  ]
  for (const options of cases) {
    const result = occurrencesBetween(rule(`FREQ=DAILY`), options)
    assert(!result.success, JSON.stringify(options))
    assertEquals(result.error.code, RruleErrorCode.InvalidStart)
  }
  for (const limit of [0, -1, 1.5, Number.NaN]) {
    assertThrows(() => occurrencesBetween(rule(`FREQ=DAILY`), { ...good, limit }), RangeError)
  }
})

function customZoneCalendar() {
  const parsed = parseIcal(
    [
      `BEGIN:VCALENDAR`,
      `VERSION:2.0`,
      `PRODID:-//test//EN`,
      `BEGIN:VTIMEZONE`,
      `TZID:Custom/Office`,
      `BEGIN:STANDARD`,
      `DTSTART:19701025T030000`,
      `RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU`,
      `TZOFFSETFROM:+0200`,
      `TZOFFSETTO:+0100`,
      `END:STANDARD`,
      `BEGIN:DAYLIGHT`,
      `DTSTART:19700329T020000`,
      `RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU`,
      `TZOFFSETFROM:+0100`,
      `TZOFFSETTO:+0200`,
      `END:DAYLIGHT`,
      `END:VTIMEZONE`,
      `END:VCALENDAR`,
      ``,
    ].join(`\r\n`),
  )
  if (!parsed.success) throw new Error(parsed.error.message)
  return parsed.output
}

const customOffice = (date: string, time = `09:00:00`): IcalDateValue => ({
  kind: IcalDateKind.Zoned,
  date,
  time,
  tzid: `Custom/Office`,
})

Deno.test(`occurrencesBetween with root keeps a VTIMEZONE-only wall clock across DST`, () => {
  const root = customZoneCalendar()
  const found = between(`FREQ=WEEKLY`, {
    start: customOffice(`2026-03-23`),
    from: `2026-03-23T08:00:00.000Z`,
    to: `2026-04-06T07:00:00.000Z`,
    root,
  })
  assertEquals(dates(found), [`2026-03-23`, `2026-03-30`, `2026-04-06`])
  assert(found.every((v) => v.time === `09:00:00` && v.tzid === `Custom/Office`))

  // Tight bounds: 1 ms after first excludes it; 1 ms before last excludes it.
  const tight = between(`FREQ=WEEKLY`, {
    start: customOffice(`2026-10-19`),
    from: `2026-10-19T07:00:00.001Z`,
    to: `2026-10-26T07:59:59.999Z`,
    root,
  })
  assertEquals(dates(tight), [])
})

Deno.test(`occurrencesBetween refuses a VTIMEZONE-only zone without root`, () => {
  const result = occurrencesBetween(rule(`FREQ=WEEKLY`), {
    start: customOffice(`2026-03-23`),
    from: new Date(`2026-03-23T00:00:00Z`),
    to: new Date(`2026-04-06T23:59:59Z`),
  })
  assert(!result.success)
  assertEquals(result.error.code, RruleErrorCode.InvalidStart)
})
