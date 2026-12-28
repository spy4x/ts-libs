import { expect } from "@std/expect"
import type { Task } from "@spy4x/time/ical-tasks-model"
import { SortMode, sortTasks, todayView, upcomingView } from "./ical-tasks-view.ts"
import {
  CREATION,
  CREATION_MANUAL_ORDER,
  ERRANDS,
  fixtureTask,
  MANUAL_ORDER,
  STAMP_ONLY,
  task,
  vtodo,
} from "../../time/testdata/tasks/fixtures.ts"

const UTC = `UTC`

/** A zone Outlook names itself and defines in the document: +09:00 all year. */
const HEAD_OFFICE_TIME = [
  `BEGIN:VTIMEZONE`,
  `TZID:Head Office Time`,
  `BEGIN:STANDARD`,
  `DTSTART:16010101T000000`,
  `TZOFFSETFROM:+0900`,
  `TZOFFSETTO:+0900`,
  `END:STANDARD`,
  `END:VTIMEZONE`,
]
const make = (uid: string, title: string, ...lines: string[]) =>
  fixtureTask(task(uid, title, lines))
const order = (tasks: Task[], mode: SortMode, zone = UTC) =>
  sortTasks(tasks, mode, zone).map((t) => t.uid)

Deno.test("manual order on the Errands fixture is the order Tasks.org shows", () => {
  const tasks = Object.values(ERRANDS).map(fixtureTask)
  expect(order(tasks, SortMode.Manual)).toEqual(MANUAL_ORDER)
  expect(order([...tasks].reverse(), SortMode.Manual)).toEqual(MANUAL_ORDER)
})

Deno.test("manual order puts a negative position first", () => {
  const tasks = [
    make(`pos`, `B`, `X-APPLE-SORT-ORDER:5`),
    make(`neg`, `C`, `X-APPLE-SORT-ORDER:-3`),
  ]
  expect(order(tasks, SortMode.Manual)).toEqual([`neg`, `pos`])
})

Deno.test("manual order puts a never-dragged task at its creation time, among dragged ones", () => {
  const tasks = Object.values(CREATION).map(fixtureTask)
  expect(order(tasks, SortMode.Manual)).toEqual(CREATION_MANUAL_ORDER)
  expect(order([...tasks].reverse(), SortMode.Manual)).toEqual(CREATION_MANUAL_ORDER)
})

Deno.test("a task with no CREATED is placed at its DTSTAMP", () => {
  const tasks = [
    fixtureTask(STAMP_ONLY),
    make(`before`, `Z`, `X-APPLE-SORT-ORDER:812534399`),
    make(`after`, `A`, `X-APPLE-SORT-ORDER:812534401`),
  ]
  expect(order(tasks, SortMode.Manual)).toEqual([`before`, `100200410`, `after`])
})

Deno.test("manual order breaks a tie by title only", () => {
  const tasks = [
    make(`b`, `Banana`, `X-APPLE-SORT-ORDER:1`, `DUE;VALUE=DATE:20261009`, `PRIORITY:1`),
    make(`a`, `apple`, `X-APPLE-SORT-ORDER:1`, `DUE;VALUE=DATE:20261010`, `PRIORITY:9`),
  ]
  expect(order(tasks, SortMode.Manual)).toEqual([`a`, `b`])
})

Deno.test("due order is earliest first with undated tasks last, across due kinds", () => {
  const tasks = [
    make(`none`, `A`),
    make(`date`, `B`, `DUE;VALUE=DATE:20261009`),
    make(`utc`, `C`, `DUE:20261008T233000Z`),
    make(`float`, `D`, `DUE:20261009T000100`),
  ]
  expect(order(tasks, SortMode.Due)).toEqual([`utc`, `float`, `date`, `none`])
})

Deno.test("due and title sorts put all-day ties after the last second and before midnight", () => {
  const tasks = [
    make("none2", "A"),
    make("date2", "A", "DUE;VALUE=DATE:20261009"),
    make("next", "A", "DUE:20261010T000000"),
    make("date1", "A", "DUE;VALUE=DATE:20261009"),
    make("last", "A", "DUE:20261009T235959"),
    make("none1", "A"),
    make("late", "A", "DUE;TZID=Asia/Tokyo:20261010T015930"),
  ]
  const expected = ["late", "last", "date2", "date1", "next", "none2", "none1"]
  for (const mode of [SortMode.Due, SortMode.Title]) {
    expect(order(tasks, mode, "Asia/Ho_Chi_Minh")).toEqual(expected)
    expect(order([], mode)).toEqual([])
  }
})

for (
  const [name, zone, day, timed, midnight] of [
    ["second 23:59", "America/Santiago", "2026-04-04", "20260405T035930Z", "20260405T040000Z"],
    ["a floating leap second", UTC, "2016-12-31", "20161231T235960", "20170101T000000"],
  ]
) {
  Deno.test(`${zone}: ${name} precedes an all-day task, then comes midnight (#1813)`, () => {
    const tasks = [
      make("next", "A", `DUE:${midnight}`),
      make("date", "A", `DUE;VALUE=DATE:${day.replaceAll("-", "")}`),
      make("timed", "A", `DUE:${timed}`),
    ]
    const noon = new Date(`${day}T12:00Z`)
    const yesterday = new Date(noon.getTime() - 86_400_000)
    const uids = (tasks: Task[]) => tasks.map((task) => task.uid)
    expect({
      due: order(tasks, SortMode.Due, zone),
      title: order(tasks, SortMode.Title, zone),
      today: uids(todayView(tasks, noon, zone).today),
      upcoming: upcomingView(tasks, yesterday, zone).map((day) => uids(day.tasks)),
    }).toEqual({
      due: ["timed", "date", "next"],
      title: ["timed", "date", "next"],
      today: ["timed", "date"],
      upcoming: [["timed", "date"], ["next"]],
    })
  })
}

Deno.test("corrupt dates sort after valid days and before undated tasks", () => {
  const valid = make("valid", "A", "DUE;VALUE=DATE:20261009")
  const corrupt = { ...valid, uid: "corrupt", due: { ...valid.due!, date: "2025-02-30" } }
  const tasks = [make("none", "A"), corrupt, valid]
  for (const mode of [SortMode.Due, SortMode.Title]) {
    expect(order(tasks, mode)).toEqual(["valid", "corrupt", "none"])
  }
})

Deno.test("due order reads a date and a floating time in the viewer's zone", () => {
  const tasks = [
    make(`date`, `A`, `DUE;VALUE=DATE:20261009`),
    make(`utc`, `B`, `DUE:20261010T030000Z`),
  ]
  // The UTC task falls on the 10th in UTC and the 9th in Los Angeles.
  expect(order(tasks, SortMode.Due, UTC)).toEqual([`date`, `utc`])
  expect(order(tasks, SortMode.Due, `America/Los_Angeles`)).toEqual([`utc`, `date`])
})

Deno.test("due order breaks a tie by priority, high first", () => {
  const tasks = [
    make(`low`, `A`, `DUE;VALUE=DATE:20261010`, `PRIORITY:9`),
    make(`none`, `B`, `DUE;VALUE=DATE:20261010`),
    make(`high`, `C`, `DUE;VALUE=DATE:20261010`, `PRIORITY:2`),
  ]
  expect(order(tasks, SortMode.Due)).toEqual([`high`, `low`, `none`])
})

Deno.test("due order puts an earlier low-priority task before a later high-priority one", () => {
  const tasks = [
    make(`late-high`, `A`, `DUE;VALUE=DATE:20261011`, `PRIORITY:1`),
    make(`early-low`, `B`, `DUE;VALUE=DATE:20261010`, `PRIORITY:9`),
  ]
  expect(order(tasks, SortMode.Due)).toEqual([`early-low`, `late-high`])
})

Deno.test("priority order groups 1 to 4 as high, then 5, then 6 to 9, then none", () => {
  const tasks = [
    make(`none`, `A`),
    make(`p9`, `B`, `PRIORITY:9`),
    make(`p5`, `C`, `PRIORITY:5`),
    make(`p4`, `D`, `PRIORITY:4`, `DUE;VALUE=DATE:20261011`),
    make(`p1`, `E`, `PRIORITY:1`, `DUE;VALUE=DATE:20261012`),
    make(`p6`, `F`, `PRIORITY:6`, `DUE;VALUE=DATE:20261001`),
    make(`p2`, `G`, `PRIORITY:2`),
  ]
  // Priorities 4, 1 and 2 are one band, so the title decides (D, E, G), whatever the due dates;
  // the same for 9 and 6 (B, F).
  expect(order(tasks, SortMode.Priority)).toEqual([`p4`, `p1`, `p2`, `p5`, `p9`, `p6`, `none`])
})

Deno.test("title order ignores case and accents and puts item 2 before item 10", () => {
  const tasks = [
    make(`10`, `item 10`),
    make(`b`, `banana`, `DUE;VALUE=DATE:20261005`),
    make(`2`, `Item 2`),
    make(`e`, `Écrire`),
    make(`a`, `Apple`, `DUE;VALUE=DATE:20261012`),
    make(`a2`, `apple`, `DUE;VALUE=DATE:20261001`),
  ]
  expect(order(tasks, SortMode.Title)).toEqual([`a2`, `a`, `b`, `e`, `2`, `10`])
})

Deno.test("sorting leaves the list it was given as it was", () => {
  const tasks = Object.values(ERRANDS).map(fixtureTask)
  const before = tasks.map((t) => t.uid)
  sortTasks(tasks, SortMode.Manual, UTC)
  expect(tasks.map((t) => t.uid)).toEqual(before)
})

Deno.test("due order reads a zone the task's own VTIMEZONE defines by that definition", () => {
  // 09:00 in Head Office Time (+09:00) is 00:00Z, before 03:00Z; read in UTC it would be after.
  const custom = fixtureTask(vtodo([
    `DTSTAMP:20261001T080000Z`,
    `UID:custom`,
    `SUMMARY:B`,
    `DUE;TZID=Head Office Time:20261008T090000`,
  ], HEAD_OFFICE_TIME))
  const utc = make(`utc`, `A`, `DUE:20261008T030000Z`)
  expect(order([utc, custom], SortMode.Due)).toEqual([`custom`, `utc`])
})

Deno.test("manual order reads a creation time in a zone the task's own VTIMEZONE defines", () => {
  // Created 09:00 Head Office Time (+09:00) is 00:00Z, before the other task's 03:00Z.
  const custom = fixtureTask(vtodo([
    `DTSTAMP:20261001T080000Z`,
    `UID:custom`,
    `SUMMARY:B`,
    `CREATED;TZID=Head Office Time:20261001T090000`,
  ], HEAD_OFFICE_TIME))
  const utc = fixtureTask(vtodo([
    `DTSTAMP:20261001T080000Z`,
    `UID:utc`,
    `SUMMARY:A`,
    `CREATED:20261001T030000Z`,
  ]))
  expect(order([utc, custom], SortMode.Manual)).toEqual([`custom`, `utc`])
})

function countDateTimeFormats(run: () => void): number {
  const OriginalDateTimeFormat = Intl.DateTimeFormat
  let count = 0
  Intl.DateTimeFormat = new Proxy(OriginalDateTimeFormat, {
    construct(target, args, newTarget) {
      count++
      return Reflect.construct(target, args, newTarget)
    },
    apply(target, thisArg, args) {
      count++
      return Reflect.apply(target, thisArg, args)
    },
  })
  try {
    run()
    return count
  } finally {
    Intl.DateTimeFormat = OriginalDateTimeFormat
  }
}

Deno.test("priority order constructs no Intl.DateTimeFormat for zoned DUE and CREATED", () => {
  const tasks = [
    fixtureTask(vtodo([
      `DTSTAMP:20261001T080000Z`,
      `UID:custom`,
      `SUMMARY:B`,
      `PRIORITY:5`,
      `DUE;TZID=Head Office Time:20261008T090000`,
      `CREATED;TZID=Head Office Time:20261001T090000`,
    ], HEAD_OFFICE_TIME)),
    make(
      `iana`,
      `A`,
      `PRIORITY:1`,
      `DUE;TZID=Europe/Berlin:20261009T100000`,
      `CREATED;TZID=America/New_York:20261001T120000`,
    ),
  ]
  const count = countDateTimeFormats(() => {
    expect(order(tasks, SortMode.Priority)).toEqual([`iana`, `custom`])
  })
  expect(count).toBe(0)
})

Deno.test("due and title skip Intl.DateTimeFormat for zoned CREATED without DUE", () => {
  const tasks = [
    fixtureTask(vtodo([
      `DTSTAMP:20261001T080000Z`,
      `UID:custom`,
      `SUMMARY:B`,
      `CREATED;TZID=Head Office Time:20261001T090000`,
    ], HEAD_OFFICE_TIME)),
    make(`iana`, `A`, `CREATED;TZID=America/New_York:20261001T120000`),
  ]
  const dueCount = countDateTimeFormats(() => {
    expect(order(tasks, SortMode.Due)).toEqual([`iana`, `custom`])
  })
  expect(dueCount).toBe(0)

  const titleCount = countDateTimeFormats(() => {
    expect(order(tasks, SortMode.Title)).toEqual([`iana`, `custom`])
  })
  expect(titleCount).toBe(0)
})

Deno.test("manual order constructs no Intl.DateTimeFormat when X-APPLE-SORT-ORDER is set", () => {
  const tasks = [
    fixtureTask(vtodo([
      `DTSTAMP:20261001T080000Z`,
      `UID:custom`,
      `SUMMARY:B`,
      `X-APPLE-SORT-ORDER:2`,
      `DUE;TZID=Head Office Time:20261008T090000`,
      `CREATED;TZID=Head Office Time:20261001T090000`,
    ], HEAD_OFFICE_TIME)),
    make(
      `iana`,
      `A`,
      `X-APPLE-SORT-ORDER:1`,
      `DUE;TZID=Europe/Berlin:20261009T100000`,
      `CREATED;TZID=America/New_York:20261001T120000`,
    ),
  ]
  const count = countDateTimeFormats(() => {
    expect(order(tasks, SortMode.Manual)).toEqual([`iana`, `custom`])
  })
  expect(count).toBe(0)
})
