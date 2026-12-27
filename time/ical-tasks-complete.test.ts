// Behaviour tests for completing and reopening tasks. The fixtures in `testdata/ical/complete/`
// are `<name>.before.ics` and `<name>.after.ics`: the "before" files copy the shape of repeating
// tasks written by Tasks.org (text anonymised), the "after" files were written by hand from the
// rules of Tasks.org's RepeatTaskHelper (commit b5c8b08), not captured from a phone.

import { assert, assertEquals } from "@std/assert"
import { getProperty, IcalComponent, parseIcal, serializeIcal } from "./ical.ts"
import {
  completeTodo,
  CompleteTodoErrorCode,
  CompleteTodoKind,
  readTodo,
  reopenTodo,
  TodoStatus,
} from "./ical-tasks.ts"

const FIXTURES = new URL("./testdata/ical/complete/", import.meta.url)
const NOW = new Date("2026-10-08T12:30:45.678Z")
const OPTIONS = { now: NOW }

async function fixture(name: string): Promise<string> {
  return await Deno.readTextFile(new URL(name, FIXTURES))
}

function parse(text: string): IcalComponent {
  const result = parseIcal(text)
  if (!result.success) throw new Error(`parse failed: ${result.error.message}`)
  return result.output
}

/** A before fixture with one line replaced, so each refusal starts from a real shape. */
async function withLine(name: string, from: string | RegExp, to: string): Promise<string> {
  const text = await fixture(`${name}.before.ics`)
  const changed = text.replace(from, to)
  assert(changed !== text, `${name} has no line matching ${from}`)
  return changed
}

function complete(text: string, options: { now: Date; timeZone?: string } = OPTIONS) {
  const root = parse(text)
  const result = completeTodo(root, options)
  return { root, result, text: serializeIcal(root) }
}

function assertRefused(
  text: string,
  code: CompleteTodoErrorCode,
  options: { now: Date; timeZone?: string } = OPTIONS,
): string | undefined {
  const { result, text: after } = complete(text, options)
  assert(!result.success, `expected a refusal with code ${code}`)
  assertEquals(result.error.code, code)
  assertEquals(after, serializeIcal(parse(text)), `a refusal leaves the document as it was`)
  return result.error.part
}

const PAIRS: [string, CompleteTodoKind][] = [
  ["daily-overdue", CompleteTodoKind.Advanced],
  ["weekly-start-differs-from-due", CompleteTodoKind.Advanced],
  ["count-lowered", CompleteTodoKind.Advanced],
  ["count-one-ends-series", CompleteTodoKind.Completed],
  ["monthly-date-only-short-month", CompleteTodoKind.Advanced],
  ["alarms-follow-due", CompleteTodoKind.Advanced],
  ["plain-task", CompleteTodoKind.Completed],
]

for (const [name, kind] of PAIRS) {
  Deno.test(`completing ${name} writes the text the Tasks.org rules give and nothing else`, async () => {
    const { result, text } = complete(await fixture(`${name}.before.ics`))
    assert(result.success)
    assertEquals(result.output.kind, kind)
    assertEquals(text, await fixture(`${name}.after.ics`))
  })
}

Deno.test(`an overdue task moves one step from its old due date, not to the future`, async () => {
  // NOW is almost two months after the due date of 14 August.
  const { result } = complete(await fixture(`daily-overdue.before.ics`))
  assert(result.success)
  assertEquals(result.output.todo.due?.date, `2026-08-15`)
  assert(result.output.todo.due!.date < `2026-10-08`)
})

Deno.test(`the series is anchored on DUE, not on DTSTART`, async () => {
  // DTSTART is Monday 10 August and DUE is Tuesday 18 August, every 2 weeks. From DTSTART the
  // next date would be a Monday; from DUE it is Tuesday 1 September.
  const { result } = complete(await fixture(`weekly-start-differs-from-due.before.ics`))
  assert(result.success)
  assertEquals(result.output.todo.due?.date, `2026-09-01`)
})

Deno.test(`DTSTART moves by the same offset as DUE and keeps the gap between them`, async () => {
  const { result } = complete(await fixture(`weekly-start-differs-from-due.before.ics`))
  assert(result.success)
  assertEquals(result.output.todo.start?.date, `2026-08-24`)
  assertEquals(result.output.todo.start?.time, `09:00:00`)
  assertEquals(result.output.todo.due?.time, `16:00:01`)
})

Deno.test(`a task without DTSTART gets none when it repeats`, async () => {
  const { root, result } = complete(await fixture(`daily-overdue.before.ics`))
  assert(result.success)
  assertEquals(getProperty(root.components[0]!, `DTSTART`), undefined)
})

Deno.test(`COUNT is lowered by one and the other rule parts stay in place`, async () => {
  const { result } = complete(await fixture(`count-lowered.before.ics`))
  assert(result.success)
  assertEquals(result.output.todo.rrule, `FREQ=DAILY;COUNT=2;INTERVAL=3`)
})

Deno.test(`a rule with COUNT=1 completes the task and keeps its rule`, async () => {
  const { result } = complete(await fixture(`count-one-ends-series.before.ics`))
  assert(result.success)
  assertEquals(result.output.todo.status, TodoStatus.Completed)
  assertEquals(result.output.todo.rrule, `FREQ=DAILY;COUNT=1`)
  assertEquals(result.output.todo.completed?.date, `2026-10-08`)
})

Deno.test(`COUNT=1 completes the task even when DUE is not a day the rule selects`, async () => {
  // DUE is a Tuesday; the rule selects Mondays, so the next Monday would be the first occurrence.
  const text = await withLine(
    `weekly-start-differs-from-due`,
    `RRULE:FREQ=WEEKLY;INTERVAL=2`,
    `RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=1`,
  )
  const { result } = complete(text)
  assert(result.success)
  assertEquals(result.output.kind, CompleteTodoKind.Completed)
  assertEquals(result.output.todo.due?.date, `2026-08-18`)
})

Deno.test(`a rule with no occurrence left completes the task instead of moving it`, async () => {
  const text = await withLine(
    `daily-overdue`,
    `RRULE:FREQ=DAILY;INTERVAL=1`,
    `RRULE:FREQ=DAILY;INTERVAL=1;UNTIL=20260814T040000Z`,
  )
  const { result } = complete(text)
  assert(result.success)
  assertEquals(result.output.kind, CompleteTodoKind.Completed)
  assertEquals(result.output.todo.due?.date, `2026-08-14`)
})

Deno.test(`the end of a month is used when the next month is shorter`, async () => {
  const { result } = complete(await fixture(`monthly-date-only-short-month.before.ics`))
  assert(result.success)
  assertEquals(result.output.todo.due?.date, `2026-09-30`)
})

Deno.test(`a repeating task stays open: no COMPLETED and the status is kept`, async () => {
  const { result } = complete(await fixture(`daily-overdue.before.ics`))
  assert(result.success)
  assertEquals(result.output.todo.status, TodoStatus.NeedsAction)
  assertEquals(result.output.todo.completed, undefined)
  assertEquals(result.output.todo.sequence, 1)
})

Deno.test(`the snooze is dropped and absolute alarms follow the due date`, async () => {
  const { text } = complete(await fixture(`alarms-follow-due.before.ics`))
  assert(!text.includes(`X-MOZ-SNOOZE-TIME`))
  assert(text.includes(`TRIGGER;VALUE=DATE-TIME:20260823T020000Z`))
  assert(text.includes(`TRIGGER;RELATED=END:PT0S`), `a relative trigger is kept as it is`)
})

Deno.test(`FROM=COMPLETION is refused as an unsupported rule part`, async () => {
  const text = await withLine(
    `daily-overdue`,
    `RRULE:FREQ=DAILY;INTERVAL=1`,
    `RRULE:FREQ=DAILY;INTERVAL=1;FROM=COMPLETION`,
  )
  assertEquals(assertRefused(text, CompleteTodoErrorCode.UnsupportedRule), `FROM`)
})

Deno.test(`an hourly rule is refused as unsupported`, async () => {
  const text = await withLine(`daily-overdue`, `FREQ=DAILY`, `FREQ=HOURLY`)
  assertEquals(assertRefused(text, CompleteTodoErrorCode.UnsupportedRule), `FREQ`)
})

Deno.test(`BYDAY on a daily rule is refused because Tasks.org ignores it`, async () => {
  const text = await withLine(`daily-overdue`, `FREQ=DAILY;INTERVAL=1`, `FREQ=DAILY;BYDAY=MO`)
  assertEquals(assertRefused(text, CompleteTodoErrorCode.UnsupportedRule), `BYDAY`)
})

Deno.test(`a repeating task with no DUE is refused`, async () => {
  const text = await withLine(`daily-overdue`, /DUE;[^\r]*\r\n/, ``)
  assertRefused(text, CompleteTodoErrorCode.NoDueDate)
})

Deno.test(`a repeating task whose due zone has no VTIMEZONE in the document is completed and keeps its TZID`, async () => {
  const text = await withLine(`daily-overdue`, /BEGIN:VTIMEZONE[\s\S]*END:VTIMEZONE\r\n/, ``)
  const { result, text: after } = complete(text)
  assert(result.success, result.error?.message)
  assertEquals(result.output.kind, CompleteTodoKind.Advanced)
  assert(after.includes(`\r\nDUE;TZID=Asia/Ho_Chi_Minh:20260815T110001\r\n`), after)
})

Deno.test(`a weekly task due in a Windows zone name moves a week at the same wall clock, as in its IANA zone`, () => {
  for (const zone of [`W. Europe Standard Time`, `Europe/Berlin`]) {
    const text = vtodo(`DUE;TZID=${zone}:20261012T090000`, `RRULE:FREQ=WEEKLY`)
    const { result, text: after } = complete(text)
    assert(result.success, `${zone}: ${result.error?.message}`)
    assertEquals(result.output.kind, CompleteTodoKind.Advanced)
    assert(after.includes(`\r\nDUE;TZID=${zone}:20261019T090000\r\n`), after)
  }
})

Deno.test(`a task counted from completion and due in a Windows zone name restarts on that zone's day`, () => {
  const text = vtodo(
    `DUE;TZID=W. Europe Standard Time:20261012T090000`,
    `RRULE:FREQ=DAILY`,
    `X-REPEAT-FROM:COMPLETION`,
  )
  const { result, text: after } = complete(text)
  assert(result.success, result.error?.message)
  assert(after.includes(`\r\nDUE;TZID=W. Europe Standard Time:20261009T090000\r\n`), after)
})

Deno.test("a task counted from completion refuses an unreadable DUE without replacing it", () => {
  const text = vtodo(
    "DUE;TZID=Europe/Berlin:20260230T090000",
    "RRULE:FREQ=DAILY",
    "X-REPEAT-FROM:COMPLETION",
  )
  assertRefused(text, CompleteTodoErrorCode.UnusableDate, { now: NOW, timeZone: "Europe/Berlin" })
})

Deno.test(`a due date in a vendor time zone is refused as unusable`, async () => {
  const text = await withLine(`daily-overdue`, /DUE;TZID=[^:]*:/, `DUE;TZID=Vendor Standard Time:`)
  assertRefused(text, CompleteTodoErrorCode.UnusableDate)
})

Deno.test(`a start date in a vendor time zone is refused as unusable`, async () => {
  const text = await withLine(
    `weekly-start-differs-from-due`,
    /DTSTART;TZID=[^:]*:/,
    `DTSTART;TZID=Vendor Standard Time:`,
  )
  assertRefused(text, CompleteTodoErrorCode.UnusableDate)
})

Deno.test(`a completed task cannot be completed again`, async () => {
  assertRefused(await fixture(`plain-task.after.ics`), CompleteTodoErrorCode.AlreadyCompleted)
})

Deno.test(`a document with no VTODO is refused`, () => {
  assertRefused(
    `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Example//EN\r\nEND:VCALENDAR\r\n`,
    CompleteTodoErrorCode.NoTodo,
  )
})

Deno.test(`a floating due time moves a day and keeps its time of day`, async () => {
  const text = await withLine(`daily-overdue`, /DUE;TZID=[^:]*:/, `DUE:`)
  const { result } = complete(text)
  assert(result.success)
  assertEquals(result.output.todo.due?.date, `2026-08-15`)
  assertEquals(result.output.todo.due?.time, `11:00:01`)
})

Deno.test(`reopening a completed task restores NEEDS-ACTION and drops COMPLETED and 100 percent`, async () => {
  const root = parse(await fixture(`plain-task.after.ics`))
  const result = reopenTodo(root, { now: new Date(`2026-10-09T08:00:00Z`) })
  assert(result.success)
  assertEquals(result.output.status, TodoStatus.NeedsAction)
  const text = serializeIcal(root)
  assert(!text.includes(`COMPLETED:`) && !text.includes(`PERCENT-COMPLETE`))
  assert(text.includes(`SEQUENCE:2`) && text.includes(`LAST-MODIFIED:20261009T080000Z`))
  assertEquals(readTodo(root)?.due?.date, `2026-08-04`)
})

Deno.test(`reopening a task that is not completed is refused and changes nothing`, async () => {
  const text = await fixture(`plain-task.before.ics`)
  const root = parse(text)
  const result = reopenTodo(root, OPTIONS)
  assert(!result.success)
  assertEquals(result.error.code, CompleteTodoErrorCode.NotCompleted)
  assertEquals(serializeIcal(root), text)
})

/** A task document with these VTODO lines. */
function vtodo(...lines: string[]): string {
  return [
    `BEGIN:VCALENDAR`,
    `VERSION:2.0`,
    `PRODID:-//test//EN`,
    `BEGIN:VTODO`,
    `UID:edge-years`,
    `DTSTAMP:20261001T000000Z`,
    ...lines,
    `END:VTODO`,
    `END:VCALENDAR`,
    ``,
  ].join(`\r\n`)
}

Deno.test("an unreadable DTSTART prevents a repeating task from advancing", () => {
  const text = vtodo(
    "DTSTART;TZID=Europe/Berlin:20260230T080000",
    "DUE;TZID=Europe/Berlin:20260328T090000",
    "RRULE:FREQ=DAILY;COUNT=2",
  )
  assertRefused(text, CompleteTodoErrorCode.UnusableDate)
})

Deno.test("without DTSTART the due date advances and COUNT decreases", () => {
  const text = vtodo("DUE;TZID=Europe/Berlin:20260328T090000", "RRULE:FREQ=DAILY;COUNT=2")
  const { result, text: after } = complete(text)
  assert(result.success, result.error?.message)
  assert(after.includes("\r\nDUE;TZID=Europe/Berlin:20260329T090000\r\n"), after)
  assertEquals(result.output.todo.rrule, "FREQ=DAILY;COUNT=1")
  assert(!after.includes("DTSTART"), after)
})

Deno.test(`a zoned start keeps its wall clock and its seconds across a clock change`, () => {
  // Berlin springs forward on 2026-03-29: the due date moves 23 hours, and so does the start.
  const text = vtodo(
    `DTSTART;TZID=Europe/Berlin:20260328T080030`,
    `DUE;TZID=Europe/Berlin:20260328T100000`,
    `RRULE:FREQ=DAILY`,
  )
  const { result, text: after } = complete(text)
  assert(result.success, result.error?.message)
  assert(after.includes(`\r\nDUE;TZID=Europe/Berlin:20260329T100000\r\n`), after)
  assert(after.includes(`\r\nDTSTART;TZID=Europe/Berlin:20260329T080030\r\n`), after)
})

Deno.test(`a date-only start that would move past the year 9999 is refused, not thrown`, () => {
  const text = vtodo(`DTSTART;VALUE=DATE:99991231`, `DUE;VALUE=DATE:99990101`, `RRULE:FREQ=DAILY`)
  assertRefused(text, CompleteTodoErrorCode.UnusableDate)
})

Deno.test(`a date-only start that would move before the year 0000 is refused with the reason`, () => {
  // Completed centuries early and counted from completion, the due date moves back 474 years, and
  // the start with it. A date before the year 0100 does not read, so the start begins there.
  const text = vtodo(
    `DTSTART;VALUE=DATE:01000101`,
    `DUE;VALUE=DATE:25000101`,
    `RRULE:FREQ=DAILY`,
    `X-REPEAT-FROM:COMPLETION`,
  )
  const { result, text: after } = complete(text, { now: NOW, timeZone: `UTC` })
  assert(!result.success, `expected a refusal`)
  assertEquals(result.error.code, CompleteTodoErrorCode.UnusableDate)
  assertEquals(result.error.message, `the date would move outside the years 0000 to 9999`)
  assertEquals(after, serializeIcal(parse(text)), `a refusal leaves the document as it was`)
})

Deno.test(`a weekly restart from completion that would pass the year 9999 is refused, not thrown`, () => {
  const text = vtodo(
    `DUE;VALUE=DATE:99991201`,
    `RRULE:FREQ=WEEKLY;INTERVAL=3;BYDAY=MO`,
    `X-REPEAT-FROM:COMPLETION`,
  )
  const options = { now: new Date(`9999-12-20T10:00:00Z`), timeZone: `UTC` }
  const { result, text: after } = complete(text, options)
  assert(!result.success, `expected a refusal`)
  assertEquals(result.error.code, CompleteTodoErrorCode.UnusableDate)
  assertEquals(after, serializeIcal(parse(text)), `a refusal leaves the document as it was`)
})

Deno.test(`an absolute reminder before the year 1000 moves with four year digits`, () => {
  const text = vtodo(
    `DUE:20261010T080000Z`,
    `RRULE:FREQ=DAILY`,
    `BEGIN:VALARM`,
    `ACTION:DISPLAY`,
    `DESCRIPTION:Reminder`,
    `TRIGGER;VALUE=DATE-TIME:09990101T080000Z`,
    `END:VALARM`,
  )
  const { result, text: after } = complete(text)
  assert(result.success, result.error?.message)
  assert(after.includes(`\r\nTRIGGER;VALUE=DATE-TIME:09990102T080000Z\r\n`), after)
})

Deno.test(`an absolute reminder that would move past the year 9999 keeps its time, not thrown`, () => {
  const text = vtodo(
    `DUE:20261010T080000Z`,
    `RRULE:FREQ=DAILY`,
    `BEGIN:VALARM`,
    `ACTION:DISPLAY`,
    `DESCRIPTION:Reminder`,
    `TRIGGER;VALUE=DATE-TIME:99991231T120000Z`,
    `END:VALARM`,
  )
  const { result, text: after } = complete(text)
  assert(result.success, result.error?.message)
  assert(after.includes(`\r\nTRIGGER;VALUE=DATE-TIME:99991231T120000Z\r\n`), after)
})

Deno.test(`date-only weekly task across fall-back DST keeps reminder at local 09:00`, () => {
  // 2026-10-19 is CEST (+02:00): 07:00Z = 09:00 local.
  // 2026-10-26 is CET (+01:00): 08:00Z = 09:00 local.
  const text = vtodo(
    `DUE;VALUE=DATE:20261019`,
    `RRULE:FREQ=WEEKLY`,
    `BEGIN:VALARM`,
    `ACTION:DISPLAY`,
    `DESCRIPTION:Reminder`,
    `TRIGGER;VALUE=DATE-TIME:20261019T070000Z`,
    `END:VALARM`,
  )
  const { result, text: after } = complete(text, { now: NOW, timeZone: `Europe/Berlin` })
  assert(result.success, result.error?.message)
  assert(after.includes(`\r\nDUE;VALUE=DATE:20261026\r\n`), after)
  assert(after.includes(`\r\nTRIGGER;VALUE=DATE-TIME:20261026T080000Z\r\n`), after)
})

Deno.test(`date-only task landing on fall-back DST Sunday keeps reminder at local 09:00`, () => {
  // 2026-10-24 is CEST (+02:00): 07:00Z = 09:00 local.
  // 2026-10-25 is the DST transition day (CET after 03:00): 08:00Z = 09:00 local.
  const text = vtodo(
    `DUE;VALUE=DATE:20261024`,
    `RRULE:FREQ=DAILY`,
    `BEGIN:VALARM`,
    `ACTION:DISPLAY`,
    `DESCRIPTION:Reminder`,
    `TRIGGER;VALUE=DATE-TIME:20261024T070000Z`,
    `END:VALARM`,
  )
  const { result, text: after } = complete(text, { now: NOW, timeZone: `Europe/Berlin` })
  assert(result.success, result.error?.message)
  assert(after.includes(`\r\nDUE;VALUE=DATE:20261025\r\n`), after)
  assert(after.includes(`\r\nTRIGGER;VALUE=DATE-TIME:20261025T080000Z\r\n`), after)
})

Deno.test(`date-only weekly task across spring-forward DST keeps reminder at local 09:00`, () => {
  // 2026-03-23 is CET (+01:00): 08:00Z = 09:00 local.
  // 2026-03-30 is CEST (+02:00): 07:00Z = 09:00 local.
  const text = vtodo(
    `DUE;VALUE=DATE:20260323`,
    `RRULE:FREQ=WEEKLY`,
    `BEGIN:VALARM`,
    `ACTION:DISPLAY`,
    `DESCRIPTION:Reminder`,
    `TRIGGER;VALUE=DATE-TIME:20260323T080000Z`,
    `END:VALARM`,
  )
  const { result, text: after } = complete(text, { now: NOW, timeZone: `Europe/Berlin` })
  assert(result.success, result.error?.message)
  assert(after.includes(`\r\nDUE;VALUE=DATE:20260330\r\n`), after)
  assert(after.includes(`\r\nTRIGGER;VALUE=DATE-TIME:20260330T070000Z\r\n`), after)
})

Deno.test(`a floating due time across fall-back DST uses timeZone for its reminder move`, () => {
  const text = vtodo(
    `DUE:20261019T090000`,
    `RRULE:FREQ=WEEKLY`,
    `BEGIN:VALARM`,
    `ACTION:DISPLAY`,
    `DESCRIPTION:Reminder`,
    `TRIGGER;VALUE=DATE-TIME:20261019T070000Z`,
    `END:VALARM`,
  )
  const { result, text: after } = complete(text, { now: NOW, timeZone: `Europe/Berlin` })
  assert(result.success, result.error?.message)
  assert(after.includes(`\r\nDUE:20261026T090000\r\n`), after)
  assert(after.includes(`\r\nTRIGGER;VALUE=DATE-TIME:20261026T080000Z\r\n`), after)
})

Deno.test(`a date-only weekly task without timeZone keeps the UTC reminder move`, () => {
  const text = vtodo(
    `DUE;VALUE=DATE:20261019`,
    `RRULE:FREQ=WEEKLY`,
    `BEGIN:VALARM`,
    `ACTION:DISPLAY`,
    `DESCRIPTION:Reminder`,
    `TRIGGER;VALUE=DATE-TIME:20261019T070000Z`,
    `END:VALARM`,
  )
  const { result, text: after } = complete(text, { now: NOW })
  assert(result.success, result.error?.message)
  assert(after.includes(`\r\nDUE;VALUE=DATE:20261026\r\n`), after)
  assert(after.includes(`\r\nTRIGGER;VALUE=DATE-TIME:20261026T070000Z\r\n`), after)
})

Deno.test(`zoned due date keeps measuring its reminder move in its own zone`, () => {
  const text = vtodo(
    `DUE;TZID=America/New_York:20261019T090000`,
    `RRULE:FREQ=WEEKLY`,
    `BEGIN:VALARM`,
    `ACTION:DISPLAY`,
    `DESCRIPTION:Reminder`,
    `TRIGGER;VALUE=DATE-TIME:20261019T130000Z`,
    `END:VALARM`,
  )
  const { result, text: after } = complete(text, { now: NOW, timeZone: `Europe/Berlin` })
  assert(result.success, result.error?.message)
  assert(after.includes(`\r\nDUE;TZID=America/New_York:20261026T090000\r\n`), after)
  // New York has not fallen back yet on 2026-10-26, so UTC delta stays 7 days.
  assert(after.includes(`\r\nTRIGGER;VALUE=DATE-TIME:20261026T130000Z\r\n`), after)
})

function customZoneCalendar(lines: string[], rrule = `FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU`): string {
  return [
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
    `RRULE:${rrule}`,
    `TZOFFSETFROM:+0100`,
    `TZOFFSETTO:+0200`,
    `END:DAYLIGHT`,
    `END:VTIMEZONE`,
    `BEGIN:VTODO`,
    `UID:custom-tz-1`,
    `DTSTAMP:20260320T080000Z`,
    `SUMMARY:Weekly office check`,
    `STATUS:NEEDS-ACTION`,
    ...lines,
    `END:VTODO`,
    `END:VCALENDAR`,
    ``,
  ].join(`\r\n`)
}

Deno.test(`completing a weekly task in a VTIMEZONE-only zone shifts DTSTART and alarm`, () => {
  // 2026-03-23 is +01:00 (09:00 local = 08:00Z); 2026-03-30 is +02:00 (09:00 local = 07:00Z).
  // DTSTART is 1 hour before DUE; alarm is 2 hours before DUE (06:00Z -> 05:00Z).
  const text = customZoneCalendar([
    `DTSTART;TZID=Custom/Office:20260323T080000`,
    `DUE;TZID=Custom/Office:20260323T090000`,
    `RRULE:FREQ=WEEKLY`,
    `BEGIN:VALARM`,
    `ACTION:DISPLAY`,
    `DESCRIPTION:Reminder`,
    `TRIGGER;VALUE=DATE-TIME:20260323T060000Z`,
    `END:VALARM`,
  ])
  const { result, text: after } = complete(text, { now: NOW })
  assert(result.success, result.error?.message)
  assertEquals(result.output.kind, CompleteTodoKind.Advanced)
  assert(after.includes(`\r\nDUE;TZID=Custom/Office:20260330T090000\r\n`), after)
  assert(after.includes(`\r\nDTSTART;TZID=Custom/Office:20260330T080000\r\n`), after)
  assert(after.includes(`\r\nTRIGGER;VALUE=DATE-TIME:20260330T050000Z\r\n`), after)
})

Deno.test(`X-REPEAT-FROM:COMPLETION in a VTIMEZONE-only zone anchors in that zone`, () => {
  const text = customZoneCalendar([
    `DUE;TZID=Custom/Office:20260323T090000`,
    `RRULE:FREQ=DAILY`,
    `X-REPEAT-FROM:COMPLETION`,
  ])
  // 2026-10-25T23:30:00Z is already 2026-10-26 in Custom/Office (+01:00 after fall back).
  const { result, text: after } = complete(text, { now: new Date(`2026-10-25T23:30:00.000Z`) })
  assert(result.success, result.error?.message)
  assertEquals(result.output.kind, CompleteTodoKind.Advanced)
  assert(after.includes(`\r\nDUE;TZID=Custom/Office:20261027T090000\r\n`), after)
})

Deno.test(`a repeating task with an unusable VTIMEZONE is still refused with UnusableDate`, () => {
  const text = customZoneCalendar(
    [
      `DUE;TZID=Custom/Office:20260323T090000`,
      `RRULE:FREQ=WEEKLY`,
    ],
    `FREQ=MONTHLY;BYMONTHDAY=1`,
  )
  assertRefused(text, CompleteTodoErrorCode.UnusableDate)
})
