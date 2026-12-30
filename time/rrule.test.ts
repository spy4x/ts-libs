// Behaviour tests for repeat rules. Tables are written from RFC 5545 section 3.3.10, not from the
// implementation. `testdata/tasks-org-rrules.txt` holds the 18 `RRULE` lines of the owner's
// Tasks.org tasks (rule text only). Deterministic: explicit zones, no host clock.

import { assert, assertEquals } from "@std/assert"
import { IcalDateKind, type IcalDateValue, parseIcal, resolveInstant } from "./ical.ts"
import {
  describeRrule,
  formatRrule,
  nextOccurrence,
  occurrencesBetween,
  parseRrule,
  type Rrule,
  RruleErrorCode,
  RruleFreq,
  RruleWeekday,
} from "./rrule.ts"

function rule(text: string): Rrule {
  const result = parseRrule(text)
  if (!result.success) throw new Error(`${text}: ${result.error.message}`)
  return result.output
}

/** `2026-03-31T09:00:00Z`-style label of a value, so kind and zone show in the table. */
function label(value: IcalDateValue | null): string {
  if (value === null) return `none`
  const time = value.time ? `T${value.time}` : ``
  switch (value.kind) {
    case IcalDateKind.Date:
      return value.date
    case IcalDateKind.Floating:
      return `${value.date}${time}`
    case IcalDateKind.Utc:
      return `${value.date}${time}Z`
    case IcalDateKind.Zoned:
      return `${value.date}${time}[${value.tzid}]`
  }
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

function next(
  text: string,
  start: IcalDateValue,
  after: string,
  timeZone?: string,
): string {
  const result = nextOccurrence(rule(text), { start, after: new Date(after), timeZone })
  if (!result.success) throw new Error(`${text}: ${result.error.message}`)
  return label(result.output)
}

Deno.test(`parseRrule reads every part of the subset`, () => {
  const parsed = rule(
    `RRULE:FREQ=MONTHLY;INTERVAL=2;BYDAY=2MO,-1FR,TU;BYMONTHDAY=1,-1;BYMONTH=3,9;UNTIL=20271231T235959Z;WKST=SU`,
  )
  assertEquals(parsed.freq, RruleFreq.Monthly)
  assertEquals(parsed.interval, 2)
  assertEquals(parsed.byDay, [
    { weekday: RruleWeekday.Monday, ordinal: 2 },
    { weekday: RruleWeekday.Friday, ordinal: -1 },
    { weekday: RruleWeekday.Tuesday },
  ])
  assertEquals(parsed.byMonthDay, [1, -1])
  assertEquals(parsed.byMonth, [3, 9])
  assertEquals(parsed.until, { kind: IcalDateKind.Utc, date: `2027-12-31`, time: `23:59:59` })
  assertEquals(parsed.weekStart, RruleWeekday.Sunday)
  assertEquals(rule(`freq=daily;count=4`).count, 4)
  assertEquals(rule(`FREQ=DAILY;UNTIL=20270101`).until, {
    kind: IcalDateKind.Date,
    date: `2027-01-01`,
  })
})

Deno.test(`parseRrule refuses parts outside the subset and names the part`, () => {
  const table: [string, string][] = [
    [`FREQ=MONTHLY;BYSETPOS=-1;BYDAY=MO,TU`, `BYSETPOS`],
    [`FREQ=DAILY;BYHOUR=9`, `BYHOUR`],
    [`FREQ=DAILY;BYMINUTE=5`, `BYMINUTE`],
    [`FREQ=DAILY;BYSECOND=5`, `BYSECOND`],
    [`FREQ=YEARLY;BYWEEKNO=20`, `BYWEEKNO`],
    [`FREQ=YEARLY;BYYEARDAY=100`, `BYYEARDAY`],
    [`FREQ=HOURLY`, `FREQ`],
    [`FREQ=MINUTELY;INTERVAL=5`, `FREQ`],
    [`FREQ=SECONDLY`, `FREQ`],
    [`FREQ=DAILY;X-VENDOR=1`, `X-VENDOR`],
    [`FREQ=DAILY;RSCALE=HEBREW`, `RSCALE`],
    [`FREQ=WEEKLY;BYDAY=2MO`, `BYDAY`],
    [`FREQ=YEARLY;BYDAY=1MO`, `BYDAY`],
    [`FREQ=YEARLY;BYDAY=MO`, `BYDAY`],
    [`FREQ=YEARLY;BYMONTH=11;BYDAY=4TH`, `BYDAY`],
    [`FREQ=DAILY;BYDAY=MO,TU`, `BYDAY`],
    [`FREQ=WEEKLY;BYMONTHDAY=3`, `BYMONTHDAY`],
    [`FREQ=HOURLY;BYHOUR=3`, `FREQ`],
  ]
  for (const [text, part] of table) {
    const result = parseRrule(text)
    assert(!result.success, `${text} should be refused`)
    assertEquals(result.error.code, RruleErrorCode.Unsupported, text)
    assertEquals(result.error.part, part, text)
    assertEquals(result.output, null)
  }
})

Deno.test(`parseRrule reports a broken rule as malformed`, () => {
  const table: [string, string | undefined][] = [
    [``, undefined],
    [`FREQ`, undefined],
    [`INTERVAL=2`, `FREQ`],
    [`FREQ=FORTNIGHTLY`, `FREQ`],
    [`FREQ=DAILY;FREQ=WEEKLY`, `FREQ`],
    [`FREQ=DAILY;INTERVAL=0`, `INTERVAL`],
    [`FREQ=DAILY;INTERVAL=x`, `INTERVAL`],
    [`FREQ=DAILY;COUNT=0`, `COUNT`],
    [`FREQ=DAILY;COUNT=2;UNTIL=20270101`, `UNTIL`],
    [`FREQ=DAILY;UNTIL=20271301`, `UNTIL`],
    [`FREQ=DAILY;UNTIL=20270230`, `UNTIL`],
    [`FREQ=MONTHLY;BYDAY=0MO`, `BYDAY`],
    [`FREQ=MONTHLY;BYDAY=6MO`, `BYDAY`],
    [`FREQ=MONTHLY;BYDAY=XX`, `BYDAY`],
    [`FREQ=MONTHLY;BYDAY=`, `BYDAY`],
    [`FREQ=MONTHLY;BYMONTHDAY=0`, `BYMONTHDAY`],
    [`FREQ=MONTHLY;BYMONTHDAY=32`, `BYMONTHDAY`],
    [`FREQ=YEARLY;BYMONTH=13`, `BYMONTH`],
    [`FREQ=YEARLY;BYMONTH=5L`, `BYMONTH`],
    [`FREQ=WEEKLY;WKST=XX`, `WKST`],
  ]
  for (const [text, part] of table) {
    const result = parseRrule(text)
    assert(!result.success, `${JSON.stringify(text)} should be refused`)
    assertEquals(result.error.code, RruleErrorCode.Malformed, text)
    assertEquals(result.error.part, part, text)
  }
})

interface Row {
  name: string
  rule: string
  start: IcalDateValue
  /** Each `after` instant and the occurrence expected after it. */
  steps: [after: string, expected: string][]
  timeZone?: string
}

const rows: Row[] = [
  {
    name: `every 3 days counts from the start`,
    rule: `FREQ=DAILY;INTERVAL=3`,
    start: utc(`2026-01-30`),
    steps: [
      [`2026-01-29T00:00:00Z`, `2026-01-30T09:00:00Z`],
      [`2026-01-30T09:00:00Z`, `2026-02-02T09:00:00Z`],
      [`2026-02-02T09:00:01Z`, `2026-02-05T09:00:00Z`],
      [`2026-12-30T00:00:00Z`, `2027-01-01T09:00:00Z`],
    ],
  },
  {
    name: `every 2 weeks on Mon and Thu starts the pair in the start's week`,
    rule: `FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH`,
    start: utc(`2026-01-01`),
    steps: [
      [`2026-01-01T09:00:00Z`, `2026-01-12T09:00:00Z`],
      [`2026-01-12T09:00:00Z`, `2026-01-15T09:00:00Z`],
      [`2026-01-15T09:00:00Z`, `2026-01-26T09:00:00Z`],
    ],
  },
  {
    name: `weekly without BYDAY repeats on the start's weekday`,
    rule: `FREQ=WEEKLY`,
    start: utc(`2026-01-07`),
    steps: [[`2026-01-07T09:00:00Z`, `2026-01-14T09:00:00Z`]],
  },
  {
    name: `WKST=SU changes which days share a week (RFC 5545 example)`,
    rule: `FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,TU;WKST=SU`,
    start: utc(`2026-01-04`),
    steps: [
      [`2026-01-04T09:00:00Z`, `2026-01-06T09:00:00Z`],
      [`2026-01-06T09:00:00Z`, `2026-01-18T09:00:00Z`],
    ],
  },
  {
    name: `WKST=MO puts the same Sunday at the end of its week`,
    rule: `FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,TU;WKST=MO`,
    start: utc(`2026-01-04`),
    steps: [
      [`2026-01-04T09:00:00Z`, `2026-01-13T09:00:00Z`],
      [`2026-01-13T09:00:00Z`, `2026-01-18T09:00:00Z`],
    ],
  },
  {
    name: `monthly on the 31st falls back to the month's last day, as Tasks.org does`,
    rule: `FREQ=MONTHLY`,
    start: utc(`2017-01-31`),
    steps: [
      [`2017-01-31T09:00:00Z`, `2017-02-28T09:00:00Z`],
      [`2017-02-28T09:00:00Z`, `2017-03-31T09:00:00Z`],
      [`2017-03-31T09:00:00Z`, `2017-04-30T09:00:00Z`],
    ],
  },
  {
    name: `monthly on the 31st lands on 29 February in a leap year`,
    rule: `FREQ=MONTHLY;BYMONTHDAY=31`,
    start: utc(`2028-01-31`),
    steps: [[`2028-01-31T09:00:00Z`, `2028-02-29T09:00:00Z`]],
  },
  {
    name: `every 6 months from 30 August ends on 28 February`,
    rule: `FREQ=MONTHLY;INTERVAL=6`,
    start: utc(`2026-08-30`),
    steps: [
      [`2026-08-30T09:00:00Z`, `2027-02-28T09:00:00Z`],
      [`2027-02-28T09:00:00Z`, `2027-08-30T09:00:00Z`],
    ],
  },
  {
    name: `several month days skip a month that lacks one`,
    rule: `FREQ=MONTHLY;BYMONTHDAY=30,31`,
    start: utc(`2027-12-30`),
    steps: [
      [`2027-12-30T09:00:00Z`, `2027-12-31T09:00:00Z`],
      [`2027-12-31T09:00:00Z`, `2028-01-30T09:00:00Z`],
      [`2028-01-31T09:00:00Z`, `2028-03-30T09:00:00Z`],
    ],
  },
  {
    name: `monthly on the 29th keeps 29 February in a leap year`,
    rule: `FREQ=MONTHLY`,
    start: utc(`2028-01-29`),
    steps: [
      [`2028-01-29T09:00:00Z`, `2028-02-29T09:00:00Z`],
      [`2028-02-29T09:00:00Z`, `2028-03-29T09:00:00Z`],
    ],
  },
  {
    name: `every 3 months from the 31st`,
    rule: `FREQ=MONTHLY;INTERVAL=3`,
    start: utc(`2026-01-31`),
    steps: [
      [`2026-01-31T09:00:00Z`, `2026-04-30T09:00:00Z`],
      [`2026-04-30T09:00:00Z`, `2026-07-31T09:00:00Z`],
    ],
  },
  {
    name: `monthly on the last day lands on 28, 29, 30 and 31`,
    rule: `FREQ=MONTHLY;BYMONTHDAY=-1`,
    start: utc(`2027-12-31`),
    steps: [
      [`2027-12-31T09:00:00Z`, `2028-01-31T09:00:00Z`],
      [`2028-01-31T09:00:00Z`, `2028-02-29T09:00:00Z`],
      [`2028-02-29T09:00:00Z`, `2028-03-31T09:00:00Z`],
      [`2028-03-31T09:00:00Z`, `2028-04-30T09:00:00Z`],
      [`2028-12-31T09:00:00Z`, `2029-01-31T09:00:00Z`],
      [`2029-01-31T09:00:00Z`, `2029-02-28T09:00:00Z`],
    ],
  },
  {
    name: `monthly on days 1 and 15 gives both days of each month`,
    rule: `FREQ=MONTHLY;BYMONTHDAY=15,1`,
    start: utc(`2026-01-01`),
    steps: [
      [`2026-01-01T09:00:00Z`, `2026-01-15T09:00:00Z`],
      [`2026-01-15T09:00:00Z`, `2026-02-01T09:00:00Z`],
    ],
  },
  {
    name: `monthly on the second Monday`,
    rule: `FREQ=MONTHLY;BYDAY=2MO`,
    start: utc(`2026-01-12`),
    steps: [
      [`2026-01-12T09:00:00Z`, `2026-02-09T09:00:00Z`],
      [`2026-02-09T09:00:00Z`, `2026-03-09T09:00:00Z`],
      [`2026-03-09T09:00:00Z`, `2026-04-13T09:00:00Z`],
    ],
  },
  {
    name: `monthly on the last Friday`,
    rule: `FREQ=MONTHLY;BYDAY=-1FR`,
    start: utc(`2026-01-30`),
    steps: [
      [`2026-01-30T09:00:00Z`, `2026-02-27T09:00:00Z`],
      [`2026-02-27T09:00:00Z`, `2026-03-27T09:00:00Z`],
      [`2026-03-27T09:00:00Z`, `2026-04-24T09:00:00Z`],
      // July ends on a Friday: the 31st is the last one, the 24th is not.
      [`2026-06-26T09:00:00Z`, `2026-07-31T09:00:00Z`],
    ],
  },
  {
    name: `monthly on the fifth Monday skips months with four`,
    rule: `FREQ=MONTHLY;BYDAY=5MO`,
    start: utc(`2026-03-30`),
    steps: [
      [`2026-03-30T09:00:00Z`, `2026-06-29T09:00:00Z`],
      [`2026-06-29T09:00:00Z`, `2026-08-31T09:00:00Z`],
    ],
  },
  {
    name: `monthly on the second-to-last Sunday`,
    rule: `FREQ=MONTHLY;BYDAY=-2SU`,
    start: utc(`2026-01-18`),
    steps: [[`2026-01-18T09:00:00Z`, `2026-02-15T09:00:00Z`]],
  },
  {
    name: `monthly on the first and the last Friday gives both in order`,
    rule: `FREQ=MONTHLY;BYDAY=-1FR,1FR`,
    start: utc(`2026-01-02`),
    steps: [
      [`2026-01-02T09:00:00Z`, `2026-01-30T09:00:00Z`],
      [`2026-01-30T09:00:00Z`, `2026-02-06T09:00:00Z`],
    ],
  },
  {
    name: `monthly on every Friday that is the 13th`,
    rule: `FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13`,
    start: utc(`2026-01-01`),
    steps: [
      [`2026-01-01T09:00:00Z`, `2026-02-13T09:00:00Z`],
      [`2026-02-13T09:00:00Z`, `2026-03-13T09:00:00Z`],
      [`2026-03-13T09:00:00Z`, `2026-11-13T09:00:00Z`],
    ],
  },
  {
    name: `monthly limited to March and September`,
    rule: `FREQ=MONTHLY;BYMONTH=3,9`,
    start: utc(`2026-03-10`),
    steps: [
      [`2026-03-10T09:00:00Z`, `2026-09-10T09:00:00Z`],
      [`2026-09-10T09:00:00Z`, `2027-03-10T09:00:00Z`],
    ],
  },
  {
    name: `yearly on 29 February waits for the next leap year`,
    rule: `FREQ=YEARLY`,
    start: utc(`2024-02-29`),
    steps: [
      [`2024-02-29T09:00:00Z`, `2028-02-29T09:00:00Z`],
      [`2096-02-29T09:00:00Z`, `2104-02-29T09:00:00Z`],
    ],
  },
  {
    name: `every 2 years keeps the start's month and day`,
    rule: `FREQ=YEARLY;INTERVAL=2`,
    start: utc(`2026-06-15`),
    steps: [[`2026-06-15T09:00:00Z`, `2028-06-15T09:00:00Z`]],
  },
  {
    name: `yearly in two months on one day each`,
    rule: `FREQ=YEARLY;BYMONTH=6,3;BYMONTHDAY=1`,
    start: utc(`2026-03-01`),
    steps: [
      [`2026-03-01T09:00:00Z`, `2026-06-01T09:00:00Z`],
      [`2026-06-01T09:00:00Z`, `2027-03-01T09:00:00Z`],
    ],
  },
  {
    name: `yearly on the last day of February`,
    rule: `FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1`,
    start: utc(`2026-02-28`),
    steps: [[`2026-02-28T09:00:00Z`, `2027-02-28T09:00:00Z`]],
  },
  {
    name: `daily limited to the first of the month`,
    rule: `FREQ=DAILY;BYMONTHDAY=1`,
    start: utc(`2026-01-01`),
    steps: [[`2026-01-01T09:00:00Z`, `2026-02-01T09:00:00Z`]],
  },
  {
    name: `COUNT ends the series after that many occurrences`,
    rule: `FREQ=DAILY;COUNT=3`,
    start: utc(`2026-01-01`),
    steps: [
      [`2025-12-01T00:00:00Z`, `2026-01-01T09:00:00Z`],
      [`2026-01-01T09:00:00Z`, `2026-01-02T09:00:00Z`],
      [`2026-01-02T09:00:00Z`, `2026-01-03T09:00:00Z`],
      [`2026-01-03T09:00:00Z`, `none`],
      [`2030-01-01T00:00:00Z`, `none`],
    ],
  },
  {
    name: `COUNT counts occurrences of a multi-day week`,
    rule: `FREQ=WEEKLY;BYDAY=MO,WE;COUNT=3`,
    start: utc(`2026-01-05`),
    steps: [
      [`2026-01-05T09:00:00Z`, `2026-01-07T09:00:00Z`],
      [`2026-01-07T09:00:00Z`, `2026-01-12T09:00:00Z`],
      [`2026-01-12T09:00:00Z`, `none`],
    ],
  },
  {
    name: `COUNT counts a clipped month once`,
    rule: `FREQ=MONTHLY;COUNT=3`,
    start: utc(`2026-01-31`),
    steps: [
      [`2026-01-31T09:00:00Z`, `2026-02-28T09:00:00Z`],
      [`2026-02-28T09:00:00Z`, `2026-03-31T09:00:00Z`],
      [`2026-03-31T09:00:00Z`, `none`],
    ],
  },
  {
    name: `COUNT does not count a month that lacks one of several days`,
    rule: `FREQ=MONTHLY;BYMONTHDAY=30,31;COUNT=3`,
    start: utc(`2027-12-30`),
    steps: [[`2027-12-31T09:00:00Z`, `2028-01-30T09:00:00Z`], [`2028-01-30T09:00:00Z`, `none`]],
  },
  {
    name: `UNTIL as a UTC time includes an occurrence at that very instant`,
    rule: `FREQ=DAILY;UNTIL=20260103T090000Z`,
    start: utc(`2026-01-01`),
    steps: [[`2026-01-02T09:00:00Z`, `2026-01-03T09:00:00Z`], [`2026-01-03T09:00:00Z`, `none`]],
  },
  {
    name: `UNTIL as a UTC time ends a series west of UTC on the zone's wall clock`,
    // 20:00 in Honolulu (UTC-10) on 10 October is 06:00Z on 11 October, after UNTIL.
    rule: `FREQ=DAILY;UNTIL=20261011T000000Z`,
    start: {
      kind: IcalDateKind.Zoned,
      date: `2026-10-01`,
      time: `20:00:00`,
      tzid: `Pacific/Honolulu`,
    },
    steps: [
      [`2026-10-09T07:00:00Z`, `2026-10-09T20:00:00[Pacific/Honolulu]`],
      [`2026-10-10T06:00:00Z`, `none`],
    ],
  },
  {
    name: `UNTIL as a UTC time excludes an occurrence one second later`,
    rule: `FREQ=DAILY;UNTIL=20260103T085959Z`,
    start: utc(`2026-01-01`),
    steps: [[`2026-01-02T09:00:00Z`, `none`]],
  },
  {
    name: `UNTIL as a date includes occurrences on that date`,
    rule: `FREQ=DAILY;UNTIL=20260103`,
    start: berlin(`2026-01-01`, `23:30:00`),
    steps: [
      [`2026-01-02T22:30:00Z`, `2026-01-03T23:30:00[Europe/Berlin]`],
      [`2026-01-03T22:30:00Z`, `none`],
    ],
  },
  {
    name: `a date-only start stays date-only`,
    rule: `FREQ=WEEKLY;BYDAY=MO`,
    start: { kind: IcalDateKind.Date, date: `2026-01-05` },
    steps: [
      [`2026-01-05T00:00:00Z`, `2026-01-12`],
      [`2026-01-04T23:59:59Z`, `2026-01-05`],
      [`2025-12-01T00:00:00Z`, `2026-01-05`],
    ],
  },
  {
    name: `a date-only start reads the instant in the given zone`,
    rule: `FREQ=DAILY`,
    start: { kind: IcalDateKind.Date, date: `2026-03-01` },
    timeZone: `Pacific/Auckland`,
    steps: [
      // 23:00Z on 1 March is already 2 March 12:00 in Auckland.
      [`2026-03-01T23:00:00Z`, `2026-03-03`],
    ],
  },
  {
    name: `a floating start stays floating and reads the instant in the given zone`,
    rule: `FREQ=DAILY`,
    start: { kind: IcalDateKind.Floating, date: `2026-03-28`, time: `09:00:00` },
    timeZone: `Europe/Berlin`,
    steps: [
      // 08:00Z is 09:00 in Berlin on 28 March: not strictly before the occurrence.
      [`2026-03-28T08:00:00Z`, `2026-03-29T09:00:00`],
      [`2026-03-28T07:59:59Z`, `2026-03-28T09:00:00`],
    ],
  },
  {
    name: `a floating start is read as UTC without a zone`,
    rule: `FREQ=DAILY`,
    start: { kind: IcalDateKind.Floating, date: `2026-03-28`, time: `09:00:00` },
    steps: [[`2026-03-28T09:00:00Z`, `2026-03-29T09:00:00`]],
  },
  {
    name: `a zoned start keeps its zone`,
    rule: `FREQ=WEEKLY`,
    start: {
      kind: IcalDateKind.Zoned,
      date: `2026-01-05`,
      time: `18:15:30`,
      tzid: `America/New_York`,
    },
    steps: [[`2026-01-05T23:15:30Z`, `2026-01-12T18:15:30[America/New_York]`]],
  },
  {
    name: `daily at 09:00 in Berlin stays at 09:00 wall clock through spring forward`,
    rule: `FREQ=DAILY`,
    start: berlin(`2026-03-27`),
    steps: [
      [`2026-03-28T08:00:00Z`, `2026-03-29T09:00:00[Europe/Berlin]`],
      [`2026-03-29T07:00:00Z`, `2026-03-30T09:00:00[Europe/Berlin]`],
    ],
  },
  {
    name: `daily at 09:00 in Berlin stays at 09:00 wall clock through fall back`,
    rule: `FREQ=DAILY`,
    start: berlin(`2026-10-23`),
    steps: [
      [`2026-10-24T07:00:00Z`, `2026-10-25T09:00:00[Europe/Berlin]`],
      [`2026-10-25T08:00:00Z`, `2026-10-26T09:00:00[Europe/Berlin]`],
    ],
  },
  {
    name: `a wall clock skipped by spring forward keeps its date`,
    rule: `FREQ=WEEKLY`,
    start: berlin(`2026-03-22`, `02:30:00`),
    steps: [
      [`2026-03-22T01:30:00Z`, `2026-03-29T02:30:00[Europe/Berlin]`],
      [`2026-03-29T01:30:00Z`, `2026-04-05T02:30:00[Europe/Berlin]`],
    ],
  },
  {
    name: `a wall clock repeated by fall back occurs once, at its first reading`,
    rule: `FREQ=DAILY`,
    start: berlin(`2026-10-24`, `02:30:00`),
    steps: [
      // 02:30 on 25 October is 00:30Z (summer time) and again 01:30Z (winter time).
      [`2026-10-24T00:30:00Z`, `2026-10-25T02:30:00[Europe/Berlin]`],
      [`2026-10-25T00:30:00Z`, `2026-10-26T02:30:00[Europe/Berlin]`],
      [`2026-10-25T01:30:00Z`, `2026-10-26T02:30:00[Europe/Berlin]`],
    ],
  },
  {
    name: `New York spring forward on a Sunday at 02:30`,
    rule: `FREQ=WEEKLY;BYDAY=SU`,
    start: {
      kind: IcalDateKind.Zoned,
      date: `2026-03-01`,
      time: `02:30:00`,
      tzid: `America/New_York`,
    },
    steps: [
      [`2026-03-01T07:30:00Z`, `2026-03-08T02:30:00[America/New_York]`],
      [`2026-03-08T07:30:00Z`, `2026-03-15T02:30:00[America/New_York]`],
    ],
  },
  {
    name: `monthly on the last Sunday in Berlin crosses both clock changes`,
    rule: `FREQ=MONTHLY;BYDAY=-1SU`,
    start: berlin(`2026-02-22`, `01:30:00`),
    steps: [
      [`2026-02-22T00:30:00Z`, `2026-03-29T01:30:00[Europe/Berlin]`],
      [`2026-03-29T00:30:00Z`, `2026-04-26T01:30:00[Europe/Berlin]`],
      [`2026-09-27T00:30:00Z`, `2026-10-25T01:30:00[Europe/Berlin]`],
    ],
  },
  {
    name: `a zoned monthly 31st falls back to the last day`,
    rule: `FREQ=MONTHLY`,
    start: berlin(`2026-01-31`),
    steps: [[`2026-01-31T08:00:00Z`, `2026-02-28T09:00:00[Europe/Berlin]`]],
  },
]

for (const row of rows) {
  Deno.test(`nextOccurrence: ${row.name}`, () => {
    for (const [after, expected] of row.steps) {
      assertEquals(
        next(row.rule, row.start, after, row.timeZone),
        expected,
        `${row.rule} after ${after}`,
      )
    }
  })
}

Deno.test(`nextOccurrence moves 23 hours over spring forward and 25 over fall back`, () => {
  const hours = (from: string, text: string, start: IcalDateValue) => {
    const result = nextOccurrence(rule(text), { start, after: new Date(from) })
    if (!result.success || !result.output) throw new Error(`no result`)
    return (resolveInstant(result.output)!.getTime() - new Date(from).getTime()) / 3_600_000
  }
  assertEquals(hours(`2026-03-28T08:00:00Z`, `FREQ=DAILY`, berlin(`2026-03-27`)), 23)
  assertEquals(hours(`2026-10-24T07:00:00Z`, `FREQ=DAILY`, berlin(`2026-10-23`)), 25)
})

Deno.test(`nextOccurrence chains due date to next date the way Tasks.org completes a task`, () => {
  // Tasks.org passes the due date as both start and after, even when the task is overdue, and
  // lowers COUNT by one per completion; the series ends when COUNT is 1.
  const chain = (text: string, due: string, count: number | null) => {
    const dates: string[] = []
    let current: IcalDateValue = utc(due)
    for (;;) {
      const rule_ = rule(count === null ? text : `${text};COUNT=${count}`)
      const result = nextOccurrence(rule_, {
        start: current,
        after: new Date(`${current.date}T${current.time}Z`),
      })
      if (!result.success) throw new Error(result.error.message)
      if (result.output === null) return dates
      dates.push(result.output.date)
      current = result.output
      if (count !== null) count--
    }
  }
  assertEquals(chain(`FREQ=MONTHLY`, `2026-01-31`, 3), [`2026-02-28`, `2026-03-28`])
  assertEquals(chain(`FREQ=WEEKLY;BYDAY=MO,TH`, `2026-01-01`, 4), [
    `2026-01-05`,
    `2026-01-08`,
    `2026-01-12`,
  ])
  assertEquals(chain(`FREQ=DAILY;INTERVAL=3`, `2026-12-30`, 2), [`2027-01-02`])
  assertEquals(chain(`FREQ=MONTHLY`, `2026-01-31`, 1), [])
})

/** The next due date Tasks.org gives a task due at `due` (UTC wall clock), or `none`. */
function completeOnce(text: string, due: string, time = `13:30:00`): string {
  return next(text, utc(due, time), `${due}T${time}Z`)
}

Deno.test(`nextOccurrence gives the next due date Tasks.org's RepeatMonthlyTests expect`, () => {
  // Rows from tasks/tasks RepeatMonthlyTests.kt at b5c8b08, plus cases for a single BYMONTHDAY;
  // each completes a task due on the date, so start and after are the same.
  const cases: [rule: string, due: string, expected: string][] = [
    [`FREQ=MONTHLY;INTERVAL=3`, `2016-08-28`, `2016-11-28`],
    [`FREQ=MONTHLY;INTERVAL=1`, `2017-01-31`, `2017-02-28`],
    [`FREQ=MONTHLY`, `2017-11-01`, `2017-12-01`],
    [`FREQ=MONTHLY`, `2017-11-30`, `2017-12-30`],
    [`FREQ=MONTHLY;BYMONTHDAY=-1`, `2017-11-30`, `2017-12-31`],
    [`FREQ=MONTHLY;INTERVAL=1`, `2017-01-30`, `2017-02-28`],
    [`FREQ=MONTHLY;INTERVAL=6`, `2026-08-30`, `2027-02-28`],
    [`FREQ=MONTHLY;INTERVAL=6`, `2026-08-29`, `2027-02-28`],
    [`FREQ=MONTHLY;INTERVAL=6`, `2027-08-29`, `2028-02-29`],
    [`FREQ=MONTHLY;INTERVAL=6`, `2026-08-28`, `2027-02-28`],
    [`FREQ=MONTHLY;BYMONTH=1,3,5,7,9,11`, `2017-01-31`, `2017-03-31`],
    [`FREQ=MONTHLY;BYMONTHDAY=-1`, `2017-01-31`, `2017-02-28`],
    [`FREQ=MONTHLY;INTERVAL=6;BYMONTHDAY=-1`, `2026-08-31`, `2027-02-28`],
    [`FREQ=MONTHLY;UNTIL=20260228`, `2026-01-30`, `2026-02-28`],
    [`FREQ=MONTHLY;UNTIL=20260215`, `2026-01-30`, `none`],
    [`FREQ=MONTHLY;BYMONTHDAY=31`, `2017-01-31`, `2017-02-28`],
    [`FREQ=MONTHLY;BYMONTHDAY=20`, `2026-01-15`, `2026-01-20`],
    [`FREQ=MONTHLY;BYMONTHDAY=31`, `2026-02-28`, `2026-03-31`],
    [`FREQ=MONTHLY;BYMONTHDAY=31`, `2026-01-15`, `2026-02-28`],
    [`FREQ=MONTHLY;BYMONTHDAY=31`, `2026-02-10`, `2026-03-31`],
    // A clipped due date is an occurrence, so COUNT=1 ends the series as handleRepeat does.
    [`FREQ=MONTHLY;BYMONTHDAY=31;COUNT=1`, `2026-02-28`, `none`],
  ]
  for (const [text, due, expected] of cases) {
    const result = completeOnce(text, due)
    assertEquals(result === `none` ? result : result.slice(0, 10), expected, `${text} from ${due}`)
  }
})

Deno.test(`nextOccurrence follows Tasks.org's chains of completions around month ends`, () => {
  const chain = (text: string, due: string, length: number, time: string) => {
    const dates: string[] = []
    for (let i = 0; i < length; i++) {
      due = completeOnce(text, due, time).slice(0, 10)
      dates.push(due)
    }
    return dates
  }
  // A single BYMONTHDAY returns to its day after a clipped month.
  assertEquals(chain(`FREQ=MONTHLY;BYMONTHDAY=31`, `2017-01-31`, 4, `13:30:00`), [
    `2017-02-28`,
    `2017-03-31`,
    `2017-04-30`,
    `2017-05-31`,
  ])
  assertEquals(chain(`FREQ=MONTHLY;INTERVAL=6;BYMONTHDAY=30`, `2026-08-30`, 3, `18:00:00`), [
    `2027-02-28`,
    `2027-08-30`,
    `2028-02-29`,
  ])
  // Without BYMONTHDAY the anchor is the due date, so a clipped date drifts.
  assertEquals(chain(`FREQ=MONTHLY;INTERVAL=6`, `2026-08-30`, 3, `18:00:00`), [
    `2027-02-28`,
    `2027-08-28`,
    `2028-02-28`,
  ])
})

function utcDay(year: number, month: number, day: number): number {
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  date.setUTCHours(0, 0, 0, 0)
  return date.getTime() / 86_400_000
}

Deno.test(`nextOccurrence skips ahead for a huge plain daily COUNT from year 1`, () => {
  const began = performance.now()
  const result = nextOccurrence(rule(`FREQ=DAILY;COUNT=1000000`), {
    start: berlin(`0001-01-01`),
    after: new Date(`2026-10-08T12:00:00Z`),
  })
  assert(result.success)
  assertEquals(label(result.output), `2026-10-09T09:00:00[Europe/Berlin]`)
  assert(performance.now() - began < 500, `took ${performance.now() - began} ms`)
})

Deno.test(`nextOccurrence stops at exact COUNT for plain daily rules from centuries ago`, () => {
  const span = utcDay(2026, 10, 9) - utcDay(1, 1, 1)
  for (const interval of [1, 3]) {
    const targetPeriods = Math.floor(span / interval)
    const exactCount = targetPeriods + 1
    const lastDate = new Date((utcDay(1, 1, 1) + targetPeriods * interval) * 86_400_000)
      .toISOString()
      .slice(0, 10)
    const afterDate = new Date((utcDay(1, 1, 1) + targetPeriods * interval - 1) * 86_400_000)
      .toISOString()
      .slice(0, 10)
    const start = utc(`0001-01-01`)
    const after = new Date(`${afterDate}T12:00:00Z`)
    const began = performance.now()
    const hit = nextOccurrence(rule(`FREQ=DAILY;INTERVAL=${interval};COUNT=${exactCount}`), {
      start,
      after,
    })
    const miss = nextOccurrence(rule(`FREQ=DAILY;INTERVAL=${interval};COUNT=${exactCount - 1}`), {
      start,
      after,
    })
    assert(hit.success && miss.success)
    assertEquals(label(hit.output), `${lastDate}T09:00:00Z`, `interval ${interval}`)
    assertEquals(miss.output, null, `interval ${interval}`)
    assert(
      performance.now() - began < 500,
      `interval ${interval} took ${performance.now() - began} ms`,
    )
  }
})

Deno.test(`nextOccurrence stops at exact COUNT for plain weekly rules from centuries ago`, () => {
  // 0001-01-01 is Monday; 0001-01-06 is Saturday; 0001-01-07 is Sunday.
  const cases = [
    {
      name: `BYDAY preceding start weekday in week 0`,
      text: `FREQ=WEEKLY;BYDAY=MO,WE,FR`,
      start: utc(`0001-01-03`), // Wednesday: MO is skipped in week 0 -> 2 in week 0
      interval: 1,
      weekStartDay: utcDay(1, 1, 1), // MO
      firstWeekCount: 2, // WE, FR
      perPeriod: 3,
      weekOffsets: [0, 2, 4], // MO, WE, FR
    },
    {
      name: `INTERVAL > 1 with BYDAY`,
      text: `FREQ=WEEKLY;INTERVAL=3;BYDAY=TU,TH`,
      start: utc(`0001-01-03`), // Wednesday: TU skipped in week 0 -> 1 in week 0
      interval: 3,
      weekStartDay: utcDay(1, 1, 1), // MO
      firstWeekCount: 1, // TH
      perPeriod: 2,
      weekOffsets: [1, 3], // TU, TH
    },
    {
      name: `WKST=SU starting on Saturday`,
      text: `FREQ=WEEKLY;WKST=SU;BYDAY=MO,SA,SU`,
      start: utc(`0001-01-06`), // Saturday: SU, MO skipped in week 0 -> 1 in week 0
      interval: 1,
      weekStartDay: utcDay(1, 1, 1) - 1, // Sunday 0000-12-31
      firstWeekCount: 1, // SA
      perPeriod: 3,
      weekOffsets: [0, 1, 6], // SU, MO, SA
    },
    {
      name: `WKST=SU starting on Sunday`,
      text: `FREQ=WEEKLY;WKST=SU;BYDAY=MO,SA,SU`,
      start: utc(`0001-01-07`), // Sunday: all 3 in week 0
      interval: 1,
      weekStartDay: utcDay(1, 1, 7), // Sunday 0001-01-07
      firstWeekCount: 3, // SU, MO, SA
      perPeriod: 3,
      weekOffsets: [0, 1, 6], // SU, MO, SA
    },
  ]
  const refDay = utcDay(2026, 10, 9)
  for (const c of cases) {
    const k = Math.floor((refDay - c.weekStartDay) / (7 * c.interval))
    const lastDay = c.weekStartDay + 7 * c.interval * k + c.weekOffsets[0]!
    const exactCount = c.firstWeekCount + (k - 1) * c.perPeriod + 1
    const lastDate = new Date(lastDay * 86_400_000).toISOString().slice(0, 10)
    const after = new Date((lastDay - 1) * 86_400_000 + 12 * 3_600_000)
    const began = performance.now()
    const hit = nextOccurrence(rule(`${c.text};COUNT=${exactCount}`), { start: c.start, after })
    const miss = nextOccurrence(rule(`${c.text};COUNT=${exactCount - 1}`), {
      start: c.start,
      after,
    })
    assert(hit.success && miss.success, c.name)
    assertEquals(label(hit.output), `${lastDate}T09:00:00Z`, c.name)
    assertEquals(miss.output, null, c.name)
    assert(performance.now() - began < 500, `${c.name} took ${performance.now() - began} ms`)
  }
})

Deno.test(`nextOccurrence fails with SearchLimit for non-plain counted rules`, () => {
  const cases: [string, IcalDateValue, string][] = [
    [`FREQ=DAILY;BYMONTH=1;COUNT=1000000`, utc(`0001-01-01`), `2026-10-08T12:00:00Z`],
    [`FREQ=MONTHLY;BYMONTHDAY=1;COUNT=1000000`, utc(`0001-01-01`), `9999-01-01T12:00:00Z`],
  ]
  for (const [text, start, after] of cases) {
    const result = nextOccurrence(rule(text), { start, after: new Date(after) })
    assert(!result.success, text)
    assertEquals(result.error.code, RruleErrorCode.SearchLimit, text)
  }
})

Deno.test(`nextOccurrence keeps exact last occurrence for normal COUNT rules`, () => {
  const cases: [string, IcalDateValue, string, string][] = [
    [`FREQ=DAILY;COUNT=5`, utc(`2026-01-01`), `2026-01-04T12:00:00Z`, `2026-01-05T09:00:00Z`],
    [`FREQ=DAILY;COUNT=5`, utc(`2026-01-01`), `2026-01-05T09:00:00Z`, `none`],
    [
      `FREQ=WEEKLY;BYDAY=MO,WE;COUNT=3`,
      utc(`2026-01-07`),
      `2026-01-12T12:00:00Z`,
      `2026-01-14T09:00:00Z`,
    ],
    [`FREQ=WEEKLY;BYDAY=MO,WE;COUNT=3`, utc(`2026-01-07`), `2026-01-14T09:00:00Z`, `none`],
    [`FREQ=MONTHLY;COUNT=3`, utc(`2026-01-15`), `2026-02-15T12:00:00Z`, `2026-03-15T09:00:00Z`],
    [`FREQ=MONTHLY;COUNT=3`, utc(`2026-01-15`), `2026-03-15T09:00:00Z`, `none`],
    [`FREQ=YEARLY;COUNT=3`, utc(`2026-05-01`), `2027-05-01T12:00:00Z`, `2028-05-01T09:00:00Z`],
    [`FREQ=YEARLY;COUNT=3`, utc(`2026-05-01`), `2028-05-01T09:00:00Z`, `none`],
  ]
  for (const [text, start, after, expected] of cases) {
    const result = nextOccurrence(rule(text), { start, after: new Date(after) })
    assert(result.success, text)
    assertEquals(label(result.output), expected, `${text} after ${after}`)
  }
})

Deno.test(`nextOccurrence reads a UTC start against a far-east zone without skipping a day`, () => {
  // 22:00Z on 7 October is already 8 October 12:00 in Kiritimati (UTC+14), yet the UTC occurrence
  // at 23:30Z on 7 October is still ahead; a search that cut by the zone's date would skip it.
  assertEquals(
    next(`FREQ=DAILY`, utc(`2026-10-01`, `23:30:00`), `2026-10-07T22:00:00Z`, `Pacific/Kiritimati`),
    `2026-10-07T23:30:00Z`,
  )
})

Deno.test(`nextOccurrence skips ahead without changing the answer`, () => {
  // With and without COUNT, every frequency produces the same occurrence after `after`.
  for (
    const text of [
      `FREQ=DAILY;INTERVAL=7`,
      `FREQ=WEEKLY;INTERVAL=3;BYDAY=TU,SA`,
      `FREQ=MONTHLY;BYDAY=2MO`,
      `FREQ=MONTHLY;INTERVAL=5`,
      `FREQ=YEARLY;INTERVAL=3;BYMONTH=2,8;BYMONTHDAY=29`,
    ]
  ) {
    const start = berlin(`2000-01-10`)
    const after = new Date(`2026-10-08T12:00:00Z`)
    const jumped = nextOccurrence(rule(text), { start, after })
    const walked = nextOccurrence(rule(`${text};COUNT=1000000`), { start, after })
    assert(jumped.success && walked.success, text)
    assertEquals(label(jumped.output), label(walked.output), text)
    assert(jumped.output !== null, text)
  }
})

Deno.test(`nextOccurrence ends at year 9999 instead of failing`, () => {
  const result = nextOccurrence(rule(`FREQ=YEARLY`), {
    start: utc(`9999-06-01`),
    after: new Date(`9999-06-01T09:00:00Z`),
  })
  assert(result.success)
  assertEquals(result.output, null)
})

Deno.test(`nextOccurrence reports a rule that never matches`, () => {
  const result = nextOccurrence(rule(`FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30`), {
    start: utc(`2026-02-01`),
    after: new Date(`2026-01-01T00:00:00Z`),
  })
  assert(!result.success)
  assertEquals(result.error.code, RruleErrorCode.SearchLimit)
})

Deno.test(`nextOccurrence steps a Windows zone name as its IANA zone and keeps the name`, () => {
  const start = { ...berlin(`2026-03-23`), tzid: `W. Europe Standard Time` }
  // 29 March is the change to summer time in Berlin: 08:00Z on the 28th is 09:00 local.
  const result = nextOccurrence(rule(`FREQ=DAILY`), {
    start,
    after: new Date(`2026-03-28T08:00:00Z`),
  })
  assert(result.success, result.error?.message)
  assertEquals(result.output, { ...start, date: `2026-03-29` })
})

Deno.test(`nextOccurrence refuses a start or zone it cannot use`, () => {
  const bad: [IcalDateValue, string | undefined][] = [
    [{ kind: IcalDateKind.Date, date: `2026-02-30` }, undefined],
    [{ kind: IcalDateKind.Date, date: `2026-01-05`, time: `09:00:00` }, undefined],
    [{ kind: IcalDateKind.Utc, date: `2026-01-05` }, undefined],
    [{ kind: IcalDateKind.Zoned, date: `2026-01-05`, time: `09:00:00` }, undefined],
    [{ ...berlin(`2026-01-05`), tzid: `Vendor Standard Time` }, undefined],
    [{ kind: IcalDateKind.Floating, date: `2026-01-05`, time: `09:00:00` }, `Mars/Olympus`],
  ]
  for (const [start, timeZone] of bad) {
    const result = nextOccurrence(rule(`FREQ=DAILY`), {
      start,
      after: new Date(`2026-01-01T00:00:00Z`),
      timeZone,
    })
    assert(!result.success, JSON.stringify(start))
    assertEquals(result.error.code, RruleErrorCode.InvalidStart)
  }
})

Deno.test(`nextOccurrence refuses an impossible clock time at once instead of searching`, () => {
  const bad = [
    utc(`2026-01-05`, `24:00:00`),
    utc(`2026-01-05`, `10:60:00`),
    utc(`2026-01-05`, `10:00:60`),
    berlin(`2026-01-05`, `25:00:00`),
  ]
  for (const start of bad) {
    const result = nextOccurrence(rule(`FREQ=DAILY`), {
      start,
      after: new Date(`2026-01-01T00:00:00Z`),
    })
    assert(!result.success, label(start))
    assertEquals(result.error.code, RruleErrorCode.InvalidStart)
  }
  assertEquals(
    next(`FREQ=DAILY`, utc(`2026-01-05`, `23:59:59`), `2026-01-01T00:00:00Z`),
    `2026-01-05T23:59:59Z`,
  )
})

Deno.test("nextOccurrence refuses an after before year 1 instead of reading it as a year AD", () => {
  // 6 BC is ISO year -5; Intl prints its year without the era, as 0006.
  for (const after of [`-000005-06-01T00:00:00Z`, `0001-01-01T00:00:00Z`]) {
    const result = nextOccurrence(rule(`FREQ=DAILY`), {
      start: { kind: IcalDateKind.Date, date: `2026-01-05` },
      after: new Date(after),
    })
    assert(!result.success, after)
    assertEquals(result.error.code, RruleErrorCode.InvalidStart)
  }
  const fine = nextOccurrence(rule(`FREQ=DAILY`), {
    start: { kind: IcalDateKind.Date, date: `2026-01-05` },
    after: new Date(`0001-01-02T00:00:00Z`),
  })
  assert(fine.success)
})

const descriptions: [string, string][] = [
  [`FREQ=DAILY`, `Daily`],
  [`FREQ=DAILY;INTERVAL=1`, `Daily`],
  [`FREQ=DAILY;INTERVAL=3`, `Every 3 days`],
  [`FREQ=WEEKLY`, `Weekly`],
  [`FREQ=WEEKLY;INTERVAL=2;BYDAY=TH,MO`, `Every 2 weeks on Mon, Thu`],
  [`FREQ=MONTHLY`, `Monthly`],
  [`FREQ=MONTHLY;INTERVAL=6`, `Every 6 months`],
  [`FREQ=MONTHLY;BYDAY=-1FR`, `Monthly on the last Friday`],
  [`FREQ=MONTHLY;BYDAY=2MO`, `Monthly on the second Monday`],
  [`FREQ=MONTHLY;BYDAY=1FR,-1FR`, `Monthly on the first Friday and the last Friday`],
  [`FREQ=MONTHLY;BYDAY=-2SU`, `Monthly on the second to last Sunday`],
  [`FREQ=MONTHLY;BYMONTHDAY=15`, `Monthly on day 15`],
  [`FREQ=MONTHLY;BYMONTHDAY=-1`, `Monthly on the last day`],
  [`FREQ=MONTHLY;BYMONTHDAY=-3`, `Monthly on the 3rd to last day`],
  [`FREQ=MONTHLY;BYMONTHDAY=15,1,-1`, `Monthly on day 1, day 15 and the last day`],
  [`FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13`, `Monthly on every Fri when it is day 13`],
  [`FREQ=MONTHLY;BYMONTH=9,3`, `Monthly in Mar, Sep`],
  [`FREQ=YEARLY`, `Yearly`],
  [`FREQ=YEARLY;INTERVAL=2`, `Every 2 years`],
  [`FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29`, `Yearly on day 29 in Feb`],
  [`FREQ=DAILY;COUNT=5`, `Daily, 5 times`],
  [`FREQ=DAILY;COUNT=1`, `Daily, 1 time`],
  [`FREQ=WEEKLY;UNTIL=20261231T235959Z`, `Weekly, until 2026-12-31`],
]

Deno.test(`describeRrule gives an English label for every rule form`, () => {
  for (const [text, label] of descriptions) {
    assertEquals(describeRrule(rule(text)), label, text)
  }
})

Deno.test(`the owner's 18 Tasks.org rules all parse, step and describe`, async () => {
  const lines =
    (await Deno.readTextFile(new URL(`./testdata/tasks-org-rrules.txt`, import.meta.url)))
      .split(`\n`).filter((line) => line !== ``)
  assertEquals(lines.length, 18)
  for (const line of lines) {
    const parsed = parseRrule(line)
    assert(parsed.success, `${line} should parse`)
    assert(describeRrule(parsed.output).length > 0, line)
    const result = nextOccurrence(parsed.output, {
      start: berlin(`2026-01-31`),
      after: new Date(`2026-10-08T00:00:00Z`),
    })
    assert(result.success && result.output !== null, `${line} should have a next occurrence`)
    assert(result.output.date >= `2026-10-08`, line)
  }
})

Deno.test(`time/rrule, its catalogs and their local imports use web-platform APIs only`, async () => {
  const seen = new Set<string>()
  const queue = [
    new URL(`./rrule.ts`, import.meta.url),
    ...[`ar`, `de`, `es`, `fr`, `ja`, `pt-BR`, `ru`, `zh-CN`].map((language) =>
      new URL(`./rrule-words/${language}.ts`, import.meta.url)
    ),
  ]
  while (queue.length > 0) {
    const url = queue.pop()!
    if (seen.has(url.href)) continue
    seen.add(url.href)
    const code = (await Deno.readTextFile(url))
      .replace(/\/\*[\s\S]*?\*\//g, ``)
      .replace(/(^|\s)\/\/.*$/gm, `$1`)
    assertEquals(/\bDeno\./.test(code), false, `${url.pathname} uses Deno.*`)
    for (const [, specifier] of code.matchAll(/\b(?:from|import)\s*\(?\s*"([^"]+)"/g)) {
      assert(specifier!.startsWith(`./`), `${url.pathname} imports ${specifier}`)
      queue.push(new URL(specifier!, url))
    }
  }
  assertEquals(
    seen.size,
    20,
    `rrule.ts, ical.ts, ical-list.ts, ical-timezone.ts, windows-zones.ts, ics-core.ts, ` +
      `tz.ts, formatter-cache.ts, date.ts, locale.ts, first-weekday.ts and the nine catalogs`,
  )
})

// ---- formatRrule -------------------------------------------------------------------------------

function written(value: Rrule): string {
  const result = formatRrule(value)
  if (!result.success) throw new Error(result.error.message)
  return result.output
}

Deno.test(`formatRrule writes the parts in a fixed order and always writes INTERVAL`, () => {
  const table: [Partial<Rrule> & { freq: RruleFreq }, string][] = [
    [{ freq: RruleFreq.Daily }, `FREQ=DAILY;INTERVAL=1`],
    [{ freq: RruleFreq.Daily, interval: 3, count: 2 }, `FREQ=DAILY;COUNT=2;INTERVAL=3`],
    [
      { freq: RruleFreq.Weekly, byDay: [{ weekday: 1 }, { weekday: 4 }] },
      `FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TH`,
    ],
    [
      { freq: RruleFreq.Monthly, byDay: [{ weekday: 5, ordinal: -1 }], byMonth: [3] },
      `FREQ=MONTHLY;INTERVAL=1;BYDAY=-1FR;BYMONTH=3`,
    ],
    [
      { freq: RruleFreq.Monthly, byMonthDay: [1, -1], weekStart: RruleWeekday.Sunday },
      `FREQ=MONTHLY;WKST=SU;INTERVAL=1;BYMONTHDAY=1,-1`,
    ],
    [
      {
        freq: RruleFreq.Daily,
        until: { kind: IcalDateKind.Utc, date: `2026-08-14`, time: `04:00:00` },
      },
      `FREQ=DAILY;UNTIL=20260814T040000Z;INTERVAL=1`,
    ],
    [
      { freq: RruleFreq.Daily, until: { kind: IcalDateKind.Date, date: `2026-08-14` } },
      `FREQ=DAILY;UNTIL=20260814;INTERVAL=1`,
    ],
    [
      {
        freq: RruleFreq.Daily,
        until: { kind: IcalDateKind.Floating, date: `2026-08-14`, time: `09:30:00` },
      },
      `FREQ=DAILY;UNTIL=20260814T093000;INTERVAL=1`,
    ],
  ]
  for (const [partial, expected] of table) {
    const full: Rrule = {
      interval: 1,
      byDay: [],
      byMonthDay: [],
      byMonth: [],
      weekStart: RruleWeekday.Monday,
      ...partial,
    }
    assertEquals(written(full), expected)
  }
})

Deno.test(`formatRrule gives back a rule parseRrule reads as the same rule`, () => {
  const lines = [
    `FREQ=MONTHLY;INTERVAL=2;BYDAY=2MO,-1FR,TU;BYMONTHDAY=1,-1;BYMONTH=3,9;UNTIL=20271231T235959Z;WKST=SU`,
    `FREQ=YEARLY;COUNT=5;BYMONTH=11;BYMONTHDAY=3`,
    `FREQ=WEEKLY;UNTIL=20260814;BYDAY=SA,SU`,
    `FREQ=DAILY;UNTIL=20260814T090000`,
    ...Deno.readTextFileSync(new URL(`./testdata/tasks-org-rrules.txt`, import.meta.url))
      .trim().split(`\n`),
  ]
  assert(lines.length > 5)
  for (const line of lines) {
    assertEquals(rule(written(rule(line))), rule(line), line)
  }
})

Deno.test(`formatRrule leaves a rule Tasks.org wrote as it is`, () => {
  const lines = Deno.readTextFileSync(new URL(`./testdata/tasks-org-rrules.txt`, import.meta.url))
    .trim().split(`\n`).map((line) => line.replace(`RRULE:`, ``))
  assertEquals(lines.length, 18)
  for (const line of lines) assertEquals(written(rule(line)), line)
})

Deno.test(`formatRrule refuses a rule the parser would refuse instead of writing it`, () => {
  const base: Rrule = {
    freq: RruleFreq.Daily,
    interval: 1,
    byDay: [],
    byMonthDay: [],
    byMonth: [],
    weekStart: RruleWeekday.Monday,
  }
  const bad: [Rrule, RruleErrorCode][] = [
    [{ ...base, interval: 0 }, RruleErrorCode.Malformed],
    [{ ...base, byDay: [{ weekday: RruleWeekday.Monday }] }, RruleErrorCode.Unsupported],
    [
      { ...base, count: 3, until: { kind: IcalDateKind.Date, date: `2026-01-01` } },
      RruleErrorCode.Malformed,
    ],
    [{ ...base, byMonth: [13] }, RruleErrorCode.Malformed],
    [
      {
        ...base,
        until: {
          kind: IcalDateKind.Zoned,
          date: `2026-01-01`,
          time: `09:00:00`,
          tzid: `Europe/Paris`,
        },
      },
      RruleErrorCode.Malformed,
    ],
  ]
  for (const [value, code] of bad) {
    const result = formatRrule(value)
    assert(!result.success)
    assertEquals(result.error.code, code)
  }
})

Deno.test(`nextOccurrence finds no occurrence after an instant past the year 9999`, () => {
  const start: IcalDateValue = { kind: IcalDateKind.Date, date: `2024-02-29` }
  const result = nextOccurrence(rule(`FREQ=DAILY`), {
    start,
    after: new Date(`+010000-01-01T00:00:00Z`),
  })
  assertEquals(result, { success: true, output: null, error: null })
})

// ---- BYDAY deduplication (#1538) ---------------------------------------------------------------

Deno.test(`BYDAY=MO,MO with COUNT=10 gives ten distinct Mondays and formats once`, () => {
  const parsed = rule(`FREQ=WEEKLY;BYDAY=MO,MO;COUNT=10`)
  assertEquals(parsed.byDay, [{ weekday: RruleWeekday.Monday }])
  assertEquals(written(parsed), `FREQ=WEEKLY;COUNT=10;INTERVAL=1;BYDAY=MO`)
  assertEquals(describeRrule(parsed), `Weekly on Mon, 10 times`)

  const start = utc(`2026-01-05`)
  const listed = occurrencesBetween(parsed, {
    start,
    from: new Date(`2026-01-01T00:00:00Z`),
    to: new Date(`2026-06-01T00:00:00Z`),
  })
  assert(listed.success)
  assertEquals(
    listed.output.map((value) => value.date),
    [
      `2026-01-05`,
      `2026-01-12`,
      `2026-01-19`,
      `2026-01-26`,
      `2026-02-02`,
      `2026-02-09`,
      `2026-02-16`,
      `2026-02-23`,
      `2026-03-02`,
      `2026-03-09`,
    ],
  )

  const tenth = nextOccurrence(parsed, { start, after: new Date(`2026-03-02T09:00:00Z`) })
  assert(tenth.success)
  assertEquals(label(tenth.output), `2026-03-09T09:00:00Z`)
  const done = nextOccurrence(parsed, { start, after: new Date(`2026-03-09T09:00:00Z`) })
  assert(done.success)
  assertEquals(done.output, null)
})

Deno.test(`parseRrule deduplicates BYDAY case-insensitively and preserves first order`, () => {
  const lower = rule(`FREQ=WEEKLY;BYDAY=mo,MO`)
  assertEquals(lower.byDay, [{ weekday: RruleWeekday.Monday }])
  assertEquals(written(lower), `FREQ=WEEKLY;INTERVAL=1;BYDAY=MO`)

  const ordered = rule(`FREQ=WEEKLY;BYDAY=TH,MO,TH`)
  assertEquals(ordered.byDay, [
    { weekday: RruleWeekday.Thursday },
    { weekday: RruleWeekday.Monday },
  ])
  assertEquals(written(ordered), `FREQ=WEEKLY;INTERVAL=1;BYDAY=TH,MO`)
})

Deno.test(`parseRrule deduplicates monthly ordinal BYDAY entries`, () => {
  const repeated = rule(`FREQ=MONTHLY;BYDAY=1MO,1MO`)
  assertEquals(repeated.byDay, [{ weekday: RruleWeekday.Monday, ordinal: 1 }])
  assertEquals(written(repeated), `FREQ=MONTHLY;INTERVAL=1;BYDAY=1MO`)
  assertEquals(describeRrule(repeated), `Monthly on the first Monday`)
  const listed = occurrencesBetween(repeated, {
    start: utc(`2026-01-05`),
    from: new Date(`2026-01-01T00:00:00Z`),
    to: new Date(`2026-03-31T23:59:59Z`),
  })
  assert(listed.success)
  assertEquals(listed.output.map((value) => value.date), [`2026-01-05`, `2026-02-02`, `2026-03-02`])

  const plus = rule(`FREQ=MONTHLY;BYDAY=+1MO,1MO`)
  assertEquals(plus.byDay, [{ weekday: RruleWeekday.Monday, ordinal: 1 }])
  assertEquals(written(plus), `FREQ=MONTHLY;INTERVAL=1;BYDAY=1MO`)

  const negative = rule(`FREQ=MONTHLY;BYDAY=-1FR,-1FR`)
  assertEquals(negative.byDay, [{ weekday: RruleWeekday.Friday, ordinal: -1 }])
  assertEquals(written(negative), `FREQ=MONTHLY;INTERVAL=1;BYDAY=-1FR`)
})

Deno.test(`parseRrule keeps distinct ordinals and ordinal vs plain on the same weekday`, () => {
  const firstAndLast = rule(`FREQ=MONTHLY;BYDAY=1MO,-1MO`)
  assertEquals(firstAndLast.byDay, [
    { weekday: RruleWeekday.Monday, ordinal: 1 },
    { weekday: RruleWeekday.Monday, ordinal: -1 },
  ])
  assertEquals(written(firstAndLast), `FREQ=MONTHLY;INTERVAL=1;BYDAY=1MO,-1MO`)
  const pairDates = occurrencesBetween(firstAndLast, {
    start: utc(`2026-01-05`),
    from: new Date(`2026-01-01T00:00:00Z`),
    to: new Date(`2026-02-28T23:59:59Z`),
  })
  assert(pairDates.success)
  assertEquals(pairDates.output.map((value) => value.date), [
    `2026-01-05`,
    `2026-01-26`,
    `2026-02-02`,
    `2026-02-23`,
  ])

  const ordinalAndPlain = rule(`FREQ=MONTHLY;BYDAY=1MO,MO`)
  assertEquals(ordinalAndPlain.byDay, [
    { weekday: RruleWeekday.Monday, ordinal: 1 },
    { weekday: RruleWeekday.Monday },
  ])
  assertEquals(written(ordinalAndPlain), `FREQ=MONTHLY;INTERVAL=1;BYDAY=1MO,MO`)
  const janDates = occurrencesBetween(ordinalAndPlain, {
    start: utc(`2026-01-05`),
    from: new Date(`2026-01-01T00:00:00Z`),
    to: new Date(`2026-01-31T23:59:59Z`),
  })
  assert(janDates.success)
  assertEquals(janDates.output.map((value) => value.date), [
    `2026-01-05`,
    `2026-01-12`,
    `2026-01-19`,
    `2026-01-26`,
  ])
})

Deno.test(`parseRrule still rejects malformed BYDAY entries after a duplicate`, () => {
  for (const text of [`FREQ=WEEKLY;BYDAY=MO,MO,XX`, `FREQ=MONTHLY;BYDAY=1MO,1MO,6MO`]) {
    const result = parseRrule(text)
    assert(!result.success, text)
    assertEquals(result.error.code, RruleErrorCode.Malformed, text)
    assertEquals(result.error.part, `BYDAY`, text)
  }
})

Deno.test(`weekly stepping deduplicates repeated byDay entries in a hand-constructed Rrule`, () => {
  const handBuilt: Rrule = {
    freq: RruleFreq.Weekly,
    interval: 1,
    byDay: [{ weekday: RruleWeekday.Monday }, { weekday: RruleWeekday.Monday }],
    byMonthDay: [],
    byMonth: [],
    count: 10,
    weekStart: RruleWeekday.Monday,
  }
  const start = utc(`2026-01-05`)
  const listed = occurrencesBetween(handBuilt, {
    start,
    from: new Date(`2026-01-01T00:00:00Z`),
    to: new Date(`2026-06-01T00:00:00Z`),
  })
  assert(listed.success)
  assertEquals(
    listed.output.map((value) => value.date),
    [
      `2026-01-05`,
      `2026-01-12`,
      `2026-01-19`,
      `2026-01-26`,
      `2026-02-02`,
      `2026-02-09`,
      `2026-02-16`,
      `2026-02-23`,
      `2026-03-02`,
      `2026-03-09`,
    ],
  )
  const tenth = nextOccurrence(handBuilt, { start, after: new Date(`2026-03-02T09:00:00Z`) })
  assert(tenth.success)
  assertEquals(label(tenth.output), `2026-03-09T09:00:00Z`)
  const done = nextOccurrence(handBuilt, { start, after: new Date(`2026-03-09T09:00:00Z`) })
  assert(done.success)
  assertEquals(done.output, null)
})

function customZoneCalendar(tzid = `Custom/Office`, rrule = `FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU`) {
  const parsed = parseIcal(
    [
      `BEGIN:VCALENDAR`,
      `VERSION:2.0`,
      `PRODID:-//test//EN`,
      `BEGIN:VTIMEZONE`,
      `TZID:${tzid}`,
      `BEGIN:STANDARD`,
      `DTSTART:19701025T030000`,
      `RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU`,
      `TZOFFSETFROM:+0200`,
      `TZOFFSETTO:+0100`,
      `END:STANDARD`,
      `BEGIN:DAYLIGHT`,
      `DTSTART:19700329T020000`,
      `RRULE:${rrule}`,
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

Deno.test(`nextOccurrence with root repeats a VTIMEZONE-only zone across clock changes`, () => {
  const root = customZoneCalendar()
  // Spring forward: 2026-03-23 (+01:00) -> 2026-03-30 (+02:00).
  const springBefore = nextOccurrence(rule(`FREQ=WEEKLY`), {
    start: customOffice(`2026-03-23`),
    after: new Date(`2026-03-30T06:59:59.999Z`),
    root,
  })
  assert(springBefore.success, springBefore.error?.message)
  assertEquals(label(springBefore.output), `2026-03-30T09:00:00[Custom/Office]`)

  const springExact = nextOccurrence(rule(`FREQ=WEEKLY`), {
    start: customOffice(`2026-03-23`),
    after: new Date(`2026-03-30T07:00:00.000Z`),
    root,
  })
  assert(springExact.success, springExact.error?.message)
  assertEquals(label(springExact.output), `2026-04-06T09:00:00[Custom/Office]`)

  // Fall back: 2026-10-19 (+02:00) -> 2026-10-26 (+01:00).
  const fallBefore = nextOccurrence(rule(`FREQ=WEEKLY`), {
    start: customOffice(`2026-10-19`),
    after: new Date(`2026-10-26T07:59:59.999Z`),
    root,
  })
  assert(fallBefore.success, fallBefore.error?.message)
  assertEquals(label(fallBefore.output), `2026-10-26T09:00:00[Custom/Office]`)

  const fallExact = nextOccurrence(rule(`FREQ=WEEKLY`), {
    start: customOffice(`2026-10-19`),
    after: new Date(`2026-10-26T08:00:00.000Z`),
    root,
  })
  assert(fallExact.success, fallExact.error?.message)
  assertEquals(label(fallExact.output), `2026-11-02T09:00:00[Custom/Office]`)
})

Deno.test(`nextOccurrence with root checks UTC UNTIL against the VTIMEZONE offset`, () => {
  const root = customZoneCalendar()
  // 2026-03-30 09:00 in Custom/Office (+02:00) is 07:00:00Z.
  const included = nextOccurrence(rule(`FREQ=WEEKLY;UNTIL=20260330T070000Z`), {
    start: customOffice(`2026-03-23`),
    after: new Date(`2026-03-23T08:00:00.000Z`),
    root,
  })
  assert(included.success, included.error?.message)
  assertEquals(label(included.output), `2026-03-30T09:00:00[Custom/Office]`)

  const excluded = nextOccurrence(rule(`FREQ=WEEKLY;UNTIL=20260330T065959Z`), {
    start: customOffice(`2026-03-23`),
    after: new Date(`2026-03-23T08:00:00.000Z`),
    root,
  })
  assert(excluded.success, excluded.error?.message)
  assertEquals(excluded.output, null)
})

Deno.test(`nextOccurrence with root returns null when after is past 9999-12-31`, () => {
  const root = customZoneCalendar()
  const result = nextOccurrence(rule(`FREQ=WEEKLY`), {
    start: customOffice(`2026-03-23`),
    after: new Date(`+010000-01-01T00:00:00.000Z`),
    root,
  })
  assert(result.success, result.error?.message)
  assertEquals(result.output, null)
})

Deno.test(`nextOccurrence refuses a VTIMEZONE-only zone without root or if unusable`, () => {
  const withoutRoot = nextOccurrence(rule(`FREQ=WEEKLY`), {
    start: customOffice(`2026-03-23`),
    after: new Date(`2026-03-23T08:00:00.000Z`),
  })
  assert(!withoutRoot.success)
  assertEquals(withoutRoot.error.code, RruleErrorCode.InvalidStart)

  const missing = nextOccurrence(rule(`FREQ=WEEKLY`), {
    start: customOffice(`2026-03-23`),
    after: new Date(`2026-03-23T08:00:00.000Z`),
    root: customZoneCalendar(`Other/Zone`),
  })
  assert(!missing.success)
  assertEquals(missing.error.code, RruleErrorCode.InvalidStart)

  const unusable = nextOccurrence(rule(`FREQ=WEEKLY`), {
    start: customOffice(`2026-03-23`),
    after: new Date(`2026-03-23T08:00:00.000Z`),
    root: customZoneCalendar(`Custom/Office`, `FREQ=MONTHLY;BYMONTHDAY=1`),
  })
  assert(!unusable.success)
  assertEquals(unusable.error.code, RruleErrorCode.InvalidStart)
})

Deno.test(`nextOccurrence falls back to WINDOWS_ZONES if the VTIMEZONE is unusable`, () => {
  const result = nextOccurrence(rule(`FREQ=WEEKLY`), {
    start: {
      kind: IcalDateKind.Zoned,
      date: `2026-03-23`,
      time: `09:00:00`,
      tzid: `W. Europe Standard Time`,
    },
    after: new Date(`2026-03-23T08:00:00.000Z`),
    root: customZoneCalendar(`W. Europe Standard Time`, `FREQ=MONTHLY;BYMONTHDAY=1`),
  })
  assert(result.success, result.error?.message)
  assertEquals(label(result.output), `2026-03-30T09:00:00[W. Europe Standard Time]`)
})
