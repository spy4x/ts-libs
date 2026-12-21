/**
 * The task and event model behind `./ical-tasks.ts`, which re-exports all of it: the types and
 * enums of a task, an event, an alarm and a patch, and {@link describeAlarmTrigger}. Reading lives
 * in `./ical-tasks-read.ts`, the writers in `./ical-tasks-write.ts`, and patching and creating in
 * `./ical-tasks-patch.ts`. Separate modules so that `./ical-tasks-complete.ts` can build on them
 * without importing the entry point that re-exports them. Private to the package: import
 * `./ical-tasks.ts`.
 * @module
 */

import { IcalDateValue, resolveInstant } from "./ical.ts"
import { readDuration } from "./ical-duration.ts"
import { formatInstantLong } from "./tz.ts"

/** The STATUS of a task. */
export enum TodoStatus {
  NeedsAction = 1,
  InProcess,
  Completed,
  Cancelled,
}

/**
 * The STATUS of an event.
 *
 * @deprecated Use `IcsEventStatus` from `@spy4x/time/ics`: the same members and values, in
 *   capitals. It goes in 2.0.
 */
export enum EventStatus {
  Tentative = 1,
  Confirmed,
  Cancelled,
}

/** Whether a reminder's trigger is an offset or a moment. */
export enum AlarmTriggerKind {
  /** A duration such as `-PT15M`, counted from the start or the end of the task or event. */
  Relative = 1,
  /** A UTC moment. */
  Absolute,
}

/** What a relative trigger is counted from (`RELATED`, default `START`). */
export enum AlarmRelated {
  Start = 1,
  End,
}

/** The trigger of a reminder. */
export type AlarmTrigger =
  | { kind: AlarmTriggerKind.Relative; duration: string; related: AlarmRelated }
  | { kind: AlarmTriggerKind.Absolute; at: IcalDateValue }

/** A reminder (VALARM) as read. To write reminders, see {@link AlarmInput}. */
export interface Alarm {
  /** `DISPLAY`, `AUDIO`, `EMAIL`, … as written. */
  action?: string
  /** When the reminder fires; absent when the VALARM has no TRIGGER this module can read. */
  trigger?: AlarmTrigger
  /** The DESCRIPTION text, when the VALARM has one. */
  description?: string
}

/** The trigger of a reminder to write: `related` defaults to {@link AlarmRelated.Start}. */
export type AlarmTriggerInput =
  | { kind: AlarmTriggerKind.Relative; duration: string; related?: AlarmRelated }
  | { kind: AlarmTriggerKind.Absolute; at: IcalDateValue }

/** A reminder (VALARM) to write. */
export interface AlarmInput {
  /**
   * `DISPLAY` (default) or `AUDIO`; `EMAIL` needs recipients this module does not write, so it is
   * refused.
   */
  action?: "DISPLAY" | "AUDIO"
  /**
   * A relative duration such as `-PT1H` (RFC 5545 duration grammar, upper-case), counted from the
   * start or, with `related: End`, the end; or an absolute UTC moment.
   */
  trigger: AlarmTriggerInput
  /**
   * The DESCRIPTION a DISPLAY reminder requires. Defaults to the SUMMARY of the task or event as
   * it is after the patch, or `Reminder` when it has none.
   */
  description?: string
}

/** What owns a reminder. It decides whether the end of the object is called "due" or "end". */
export enum AlarmOwner {
  /** A VTODO: its end is `DUE`. */
  Task = 1,
  /** A VEVENT: its end is `DTEND`. */
  Event,
}

/** Options of {@link describeAlarmTrigger}. */
export interface DescribeAlarmTriggerOptions {
  /** The component the VALARM sits in. Default: {@link AlarmOwner.Task}. */
  owner?: AlarmOwner
  /** BCP 47 tag for the date of an absolute trigger. Default `en-GB`. The words stay English. */
  locale?: string
  /** IANA zone the date of an absolute trigger is shown in. Default `UTC`. */
  timeZone?: string
}

const TRIGGER_UNITS = ["week", "day", "hour", "minute", "second"]

/**
 * An English phrase for a reminder's trigger, such as `15 minutes before due`,
 * `1 hour 30 minutes after start`, `at end` or `Friday, 28 August 2026 at 10:00`.
 *
 * A relative trigger counts from the start or the end of the object ({@link AlarmRelated}). The
 * end is called `due` for a task and `end` for an event, because RFC 5545 relates a task's
 * reminder to `DUE` and an event's to `DTEND`. A zero offset reads `at start`, `at due` or
 * `at end`. A negative duration is before, a positive or unsigned one after. An absolute trigger is
 * a moment, shown in `options.timeZone` and `options.locale` as `formatInstantLong` writes it.
 *
 * Like {@link readTodo}, it answers `undefined` for what it cannot describe instead of throwing:
 * a duration the lenient reading of the grammar refuses (one with no unit, a month, a decimal),
 * an absolute trigger with no instant, an unknown zone or an unreadable locale. Show the raw
 * value then.
 *
 * @param trigger A trigger as read, from `Alarm.trigger`; a VALARM with none gives `undefined`.
 */
export function describeAlarmTrigger(
  trigger: AlarmTrigger | undefined,
  options: DescribeAlarmTriggerOptions = {},
): string | undefined {
  if (!trigger) return undefined
  if (trigger.kind === AlarmTriggerKind.Absolute) {
    const zone = options.timeZone ?? "UTC"
    const instant = resolveInstant(trigger.at, { zone })
    if (!instant) return undefined
    try {
      return formatInstantLong(instant, zone, options.locale)
    } catch {
      return undefined
    }
  }
  const duration = readDuration(trigger.duration)
  if (!duration) return undefined
  const parts = TRIGGER_UNITS.flatMap((unit, index) => {
    const count = duration.units[index] ?? 0
    return count === 0 ? [] : [`${count} ${unit}${count === 1 ? "" : "s"}`]
  })
  const anchor = trigger.related === AlarmRelated.Start
    ? "start"
    : options.owner === AlarmOwner.Event
    ? "end"
    : "due"
  if (parts.length === 0) return `at ${anchor}`
  return `${parts.join(" ")} ${duration.negative ? "before" : "after"} ${anchor}`
}

/** A link to another task (RELATED-TO). */
export interface RelatedTo {
  /** The `UID` of the other task. */
  uid: string
  /** Upper-case RELTYPE; `PARENT` when the property has none, as Tasks.org writes it. */
  type: string
}

/**
 * Which date the next occurrence of a repeating task is counted from when it is completed. The
 * choice is kept in the task as `X-REPEAT-FROM:COMPLETION`; a task without that line counts from
 * its due date.
 */
export enum RepeatFrom {
  /** From the due date: an overdue task moves one step from the date it was due. */
  DueDate = 1,
  /** From the day the task was completed. */
  Completion,
}

/** The fields of a task that apps read. A field the task does not have is absent. */
export interface Todo {
  /** The UID. */
  uid?: string
  /** The SUMMARY, the task's title, unescaped. */
  summary?: string
  /** The DESCRIPTION, the task's notes, unescaped. */
  description?: string
  /** Absent when the task has no STATUS or one this module does not know. */
  status?: TodoStatus
  /** 0 (undefined) to 9, as written. */
  priority?: number
  /** The DTSTART. */
  start?: IcalDateValue
  /** The DUE. */
  due?: IcalDateValue
  /** Always UTC when valid. */
  completed?: IcalDateValue
  /** The PERCENT-COMPLETE as written; RFC 5545 allows 0 to 100. */
  percentComplete?: number
  /** The CATEGORIES values; empty when there are none. */
  categories: string[]
  /** The RELATED-TO links, such as the parent of a subtask; empty when there are none. */
  relatedTo: RelatedTo[]
  /** The RRULE value as written, such as `FREQ=DAILY;INTERVAL=1`. */
  rrule?: string
  /** Whether the task has an RRULE. */
  repeats: boolean
  /**
   * {@link RepeatFrom.Completion} when the task says `X-REPEAT-FROM:COMPLETION`; absent when it
   * counts from its due date, which is every task without that line.
   */
  repeatFrom?: RepeatFrom
  /** X-APPLE-SORT-ORDER, which Tasks.org and Apple Reminders order tasks by. */
  sortOrder?: number
  /** The VALARM reminders, in the order they are written. */
  alarms: Alarm[]
  /** Whether the task has at least one VALARM. */
  hasAlarms: boolean
  /** The CREATED moment. */
  created?: IcalDateValue
  /** The LAST-MODIFIED moment. */
  lastModified?: IcalDateValue
  /** The SEQUENCE, the revision number a client raises on a significant change. */
  sequence?: number
}

/** The fields of an event that apps read. */
export interface CalendarEvent {
  /** The UID. */
  uid?: string
  /** The SUMMARY, the event's title, unescaped. */
  summary?: string
  /** The DESCRIPTION, unescaped. */
  description?: string
  /** The LOCATION, unescaped. */
  location?: string
  /** Absent when the event has no STATUS or one this module does not know. */
  status?: EventStatus
  /** The DTSTART. */
  start?: IcalDateValue
  /** The DTEND; absent when the event has a DURATION instead. */
  end?: IcalDateValue
  /** DURATION as written, such as `PT1H`. */
  duration?: string
  /** The CATEGORIES values; empty when there are none. */
  categories: string[]
  /** The RRULE value as written, such as `FREQ=WEEKLY;BYDAY=MO`. */
  rrule?: string
  /** Whether the event has an RRULE. */
  repeats: boolean
  /** The VALARM reminders, in the order they are written. */
  alarms: Alarm[]
  /** Whether the event has at least one VALARM. */
  hasAlarms: boolean
  /** The CREATED moment. */
  created?: IcalDateValue
  /** The LAST-MODIFIED moment. */
  lastModified?: IcalDateValue
  /** The SEQUENCE, the revision number a client raises on a significant change. */
  sequence?: number
}

/**
 * Changes to a task. A field left out stays as it is; `null` clears it.
 *
 * - `status: Completed` also sets COMPLETED (to `now`, UTC) and PERCENT-COMPLETE:100.
 *   `status` set to anything else, or cleared, removes COMPLETED and a PERCENT-COMPLETE of 100.
 * - A task with an RRULE keeps it; set `rrule: null` to end the series.
 * - A zoned `start` or `due` needs its VTIMEZONE in the document already, unless it keeps the
 *   `TZID` the stored date has.
 */
export interface TodoPatch {
  /** The new SUMMARY. */
  summary?: string | null
  /** The new DESCRIPTION. */
  description?: string | null
  /** The new STATUS; see the notes above for `Completed`. */
  status?: TodoStatus | null
  /** The new PRIORITY, 0 to 9. */
  priority?: number | null
  /** The new DTSTART. */
  start?: IcalDateValue | null
  /** The new DUE. */
  due?: IcalDateValue | null
  /** Only with `status: Completed`: a UTC moment other than `now`. */
  completed?: IcalDateValue | null
  /** The new PERCENT-COMPLETE, 0 to 100. */
  percentComplete?: number | null
  /** The new CATEGORIES values, all of them. */
  categories?: string[] | null
  /** Replaces the list. An entry already present with the same uid and type keeps its line. */
  relatedTo?: { uid: string; type?: string }[] | null
  /** The new RRULE value, such as `FREQ=DAILY`; `null` ends the series. */
  rrule?: string | null
  /**
   * {@link RepeatFrom.Completion} writes `X-REPEAT-FROM:COMPLETION` on a task that has a repeat
   * rule after the patch; {@link RepeatFrom.DueDate} or `null` removes the line, and so does
   * `rrule: null`. On a task with no rule nothing is written.
   */
  repeatFrom?: RepeatFrom | null
  /** The new X-APPLE-SORT-ORDER, the manual position inside a list. */
  sortOrder?: number | null
  /**
   * Reminders. A list replaces every VALARM, except that an existing VALARM with the same ACTION
   * and TRIGGER (and the same DESCRIPTION, when one is given) as an entry stays as it is, with
   * its vendor lines such as `X-MOZ-LASTACK`. `null` removes every VALARM; left out, they stay.
   */
  alarms?: AlarmInput[] | null
}

/** Changes to an event. A field left out stays as it is; `null` clears it. */
export interface EventPatch {
  /** The new SUMMARY. */
  summary?: string | null
  /** The new DESCRIPTION. */
  description?: string | null
  /** The new LOCATION. */
  location?: string | null
  /** The new STATUS. */
  status?: EventStatus | null
  /** The new DTSTART. */
  start?: IcalDateValue | null
  /** Setting `end` removes DURATION; setting `duration` removes DTEND. */
  end?: IcalDateValue | null
  /**
   * An RFC 5545 duration with a length, such as `PT1H30M`; `P`, `PT`, `P1DT` and a negative one
   * are refused.
   */
  duration?: string | null
  /** The new CATEGORIES values, all of them. */
  categories?: string[] | null
  /** The new RRULE value; `null` ends the series. */
  rrule?: string | null
  /** Reminders; the same rules as {@link TodoPatch.alarms}. */
  alarms?: AlarmInput[] | null
}

/** Caller-supplied inputs: the clock is never read here. */
export interface PatchOptions {
  /** The moment of the edit: DTSTAMP, LAST-MODIFIED and, for completing, COMPLETED. */
  now: Date
  /**
   * Allow `status: Completed` on a task that has an RRULE, which ends the whole series. Without
   * it such a patch is refused; completing one occurrence and moving on is not done here.
   */
  completeSeries?: boolean
}

/** Caller-supplied inputs for a new object. */
export interface NewOptions extends PatchOptions {
  /** The new object's UID, generated by the caller. */
  uid: string
  /** The PRODID of the calling product, such as `-//Example//Tasks 1.0//EN`. */
  prodid: string
}
