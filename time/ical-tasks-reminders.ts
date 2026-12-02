/**
 * Which reminders of a task are due: the moments its `VALARM`s and its snooze denote, filtered to
 * a time window.
 *
 * The rules:
 *
 * - A relative trigger counts from `DTSTART` (`RELATED=START`, the default) or from `DUE`
 *   (`RELATED=END`), or from `DTSTART` plus `DURATION` when the task has no `DUE`. A week is seven
 *   days and a day is 24 hours. A trigger relative to a date the task does not have is skipped.
 * - An absolute trigger (`TRIGGER;VALUE=DATE-TIME`) is its own moment.
 * - A `VALARM` with `REPEAT` and a positive `DURATION` rings `REPEAT` more times, `DURATION`
 *   apart; each ring is a reminder of its own. A `REPEAT` above 999 is ignored.
 * - `X-MOZ-SNOOZE-TIME` on the task is one more reminder at that moment. Tasks.org and Thunderbird
 *   write a snooze this way.
 * - A reminder is acknowledged, and so never due, when its moment is not after `X-MOZ-LASTACK` on
 *   the task or on its `VALARM`, or after the `VALARM`'s `ACKNOWLEDGED` (RFC 9074). Tasks.org
 *   writes `X-MOZ-LASTACK` on the task when a reminder is dismissed or snoozed.
 * - A date-only `DTSTART` or `DUE` is read at `dateOnlyTime` (midnight by default) in the given
 *   zone, a floating time is that wall clock in the given zone, and a `TZID` value keeps its own
 *   zone, including one a `VTIMEZONE` of the same resource defines; a `TZID` that is neither known
 *   to this runtime nor defined there is read as a wall clock in the given zone, as `dateInstant`
 *   does.
 * - A completed or cancelled task has no reminders.
 *
 * Nothing here throws for a task it cannot read: text that is not iCalendar, a resource with no
 * VTODO or no `UID`, and a trigger that is not a duration all give no reminders. Only the first
 * VTODO that is not a recurrence override is read, as `readTodo` does: Tasks.org keeps a repeating
 * task as one VTODO whose `DUE` moves forward.
 *
 * Runs in the browser and on the server: web-platform APIs only, no `Deno.*`.
 *
 * @deprecated Import from `@spy4x/tasks/reminders`. `@spy4x/time/ical-tasks-reminders` hands out
 * the same names and stays until 2.0.
 * @module
 */

import {
  getProperty,
  type IcalComponent,
  IcalDateKind,
  type IcalDateValue,
  parseIcal,
  readDate,
  resolveInstant,
} from "./ical.ts"
import {
  AlarmRelated,
  type AlarmTrigger,
  AlarmTriggerKind,
  findMaster,
  readTodo,
  type Todo,
  TodoStatus,
} from "./ical-tasks.ts"
import { dateInstant } from "./ical-tasks-model.ts"
import { durationMs, readDuration } from "./ical-duration.ts"
import { isValidTimeZone } from "./tz.ts"

/** A half-open stretch of time: after `after`, up to and including `upTo`. */
export interface ReminderWindow {
  /** Exclusive lower bound: a reminder at exactly this moment belongs to the window before. */
  after: Date
  /** Inclusive upper bound. */
  upTo: Date
}

/** Options of {@link dueReminders}. */
export interface DueRemindersOptions {
  /** IANA zone that date-only and floating values are read in, such as `Europe/Berlin`. */
  zone: string
  /**
   * The wall-clock time (`HH:MM` or `HH:MM:SS`) a date-only `DTSTART` or `DUE` stands for, so a
   * reminder "when due" on a task with no time does not ring at midnight. Default `00:00`.
   */
  dateOnlyTime?: string
}

/** One reminder of one task, placed in time. */
export interface DueReminder {
  /** The task's `UID`. */
  uid: string
  /** The task's `SUMMARY`; empty when it has none. */
  summary: string
  /** The moment the reminder is for. */
  at: Date
  /**
   * `<UID>|<moment as ISO 8601 UTC>`: the same for the same reminder on every read, so a sender
   * can remember what it already sent.
   */
  key: string
}

const TIME_OF_DAY = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/

/** The instant of a UTC or zoned date-time property of `component`, such as `X-MOZ-LASTACK`. */
function instantOf(
  component: IcalComponent,
  name: string,
  zone: string,
  root: IcalComponent,
): number | undefined {
  const property = getProperty(component, name)
  const value = property && readDate(property)
  return value ? resolveInstant(value, { zone, root })?.getTime() : undefined
}

/** The instant a `DTSTART` or `DUE` value stands for; see the module rules. */
function anchorInstant(
  value: IcalDateValue,
  zone: string,
  dateOnlyTime: string,
  root: IcalComponent,
): number {
  const read = value.kind === IcalDateKind.Date
    ? { kind: IcalDateKind.Floating, date: value.date, time: dateOnlyTime }
    : value
  return dateInstant(read, zone, root).getTime()
}

/** The moment of one trigger in milliseconds, or `undefined` when it cannot be placed in time. */
function triggerMoment(
  trigger: AlarmTrigger | undefined,
  todo: Todo,
  component: IcalComponent,
  zone: string,
  dateOnlyTime: string,
  root: IcalComponent,
): number | undefined {
  if (!trigger) return undefined
  if (trigger.kind === AlarmTriggerKind.Absolute) {
    return resolveInstant(trigger.at, { zone, root })?.getTime()
  }
  const offset = readDuration(trigger.duration)
  if (!offset) return undefined
  if (trigger.related !== AlarmRelated.End || todo.due) {
    const anchor = trigger.related === AlarmRelated.End ? todo.due : todo.start
    if (!anchor) return undefined
    return anchorInstant(anchor, zone, dateOnlyTime, root) + durationMs(offset)
  }
  // No DUE: the end is DTSTART plus DURATION, when the task has both.
  const length = readDuration(getProperty(component, "DURATION")?.value ?? "")
  if (!todo.start || !length) return undefined
  return anchorInstant(todo.start, zone, dateOnlyTime, root) + durationMs(length) +
    durationMs(offset)
}

/**
 * The moments an alarm rings at that fall after `after` and up to `upTo`. It rings at `first`,
 * then `REPEAT` more times, `DURATION` apart (RFC 5545); once without both, with a `DURATION` that
 * is not positive, or with a `REPEAT` above 999. Only rings inside the bounds are built, so a call
 * costs the rings it returns, however many the alarm has.
 */
function rings(valarm: IcalComponent, first: number, after: number, upTo: number): number[] {
  const count = getProperty(valarm, "REPEAT")?.value.trim() ?? ""
  const gap = readDuration(getProperty(valarm, "DURATION")?.value ?? "")
  const step = gap ? durationMs(gap) : 0
  if (!/^\d{1,3}$/.test(count) || step <= 0) return first > after && first <= upTo ? [first] : []
  const from = Math.max(0, Math.floor((after - first) / step) + 1)
  const to = Math.min(Number(count), Math.floor((upTo - first) / step))
  // NaN bounds (an invalid window) make the loop run zero times.
  const out: number[] = []
  for (let k = from; k <= to; k++) out.push(first + k * step)
  return out
}

function normaliseTimeOfDay(value: string | undefined): string {
  if (value === undefined) return "00:00:00"
  if (!TIME_OF_DAY.test(value)) {
    throw new TypeError("dateOnlyTime must be HH:MM or HH:MM:SS")
  }
  return value.length === 5 ? `${value}:00` : value
}

/**
 * Every reminder of the task in `ics` that can be placed in time, is not acknowledged and rings
 * after `after` and up to `upTo`, earliest first. Two reminders at the same moment are one.
 */
function taskReminders(
  ics: string,
  after: number,
  upTo: number,
  options: DueRemindersOptions,
): DueReminder[] {
  const dateOnlyTime = normaliseTimeOfDay(options.dateOnlyTime)
  if (!isValidTimeZone(options.zone)) {
    throw new TypeError(`zone must be a time zone this runtime knows, got "${options.zone}"`)
  }
  const parsed = parseIcal(ics)
  if (!parsed.success) return []
  const component = findMaster(parsed.output, "VTODO")
  const todo = readTodo(parsed.output)
  if (!component || !todo?.uid) return []
  if (
    todo.status === TodoStatus.Completed || todo.status === TodoStatus.Cancelled || todo.completed
  ) return []

  const { zone } = options
  const root = parsed.output
  const taskAck = instantOf(component, "X-MOZ-LASTACK", zone, root) ?? -Infinity
  const valarms = component.components.filter((child) => child.name.toUpperCase() === "VALARM")
  const moments = new Set<number>()
  // `todo.alarms` is read from the same VALARMs in the same order.
  todo.alarms.forEach((alarm, index) => {
    const moment = triggerMoment(alarm.trigger, todo, component, zone, dateOnlyTime, root)
    if (moment === undefined) return
    const ack = Math.max(
      taskAck,
      instantOf(valarms[index], "X-MOZ-LASTACK", zone, root) ?? -Infinity,
      instantOf(valarms[index], "ACKNOWLEDGED", zone, root) ?? -Infinity,
    )
    for (const ring of rings(valarms[index], moment, Math.max(after, ack), upTo)) moments.add(ring)
  })
  const snooze = instantOf(component, "X-MOZ-SNOOZE-TIME", zone, root)
  if (snooze !== undefined && snooze > Math.max(after, taskAck) && snooze <= upTo) {
    moments.add(snooze)
  }

  const uid = todo.uid
  return [...moments]
    // Outside what a `Date` can hold, such as a trigger of millions of weeks: its ISO text would throw.
    .filter((moment) => Math.abs(moment) < 8.64e15)
    .sort((left, right) => left - right)
    .map((moment) => {
      const at = new Date(moment)
      return { uid, summary: todo.summary ?? "", at, key: `${uid}|${at.toISOString()}` }
    })
}

/**
 * The reminders of the task in `ics` whose moment falls in `window`: after `window.after`, up to
 * and including `window.upTo`, earliest first. Consecutive windows therefore never report a
 * reminder twice and never miss one. Two reminders of the task at the same moment are one. See the
 * module documentation for the rules.
 *
 * Every ring in the window is returned, up to 1,000 per reminder (`REPEAT` has at most three
 * digits), so a wide window over a file with many repeating reminders returns many. Pass short
 * windows, as a runner that checks every few minutes does.
 *
 * @param ics The iCalendar text of one task resource (a `VCALENDAR` with a `VTODO`).
 * @throws {TypeError} when `options.dateOnlyTime` is not a time of day or `options.zone` is not a
 *   zone this runtime knows. Never for the task.
 *
 * @example
 * ```ts
 * import type { Task } from "@spy4x/time/ical-tasks-model"
 *
 * declare const task: Task
 * declare const lastRun: Date
 * declare function notify(summary: string, key: string): Promise<void>
 *
 * const due = dueReminders(task.ics, { after: lastRun, upTo: new Date() }, { zone: "Europe/Berlin" })
 * for (const reminder of due) await notify(reminder.summary, reminder.key)
 * ```
 */
export function dueReminders(
  ics: string,
  window: ReminderWindow,
  options: DueRemindersOptions,
): DueReminder[] {
  return taskReminders(ics, window.after.getTime(), window.upTo.getTime(), options)
}
