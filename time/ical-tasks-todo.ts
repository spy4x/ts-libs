/**
 * The task and event model behind `./ical-tasks.ts`, which re-exports all of it. A module of its
 * own so that `./ical-tasks-complete.ts` can build on it without importing the entry point that
 * re-exports it. Private to the package: import `./ical-tasks.ts`.
 * @module
 */

import {
  getParameter,
  getProperties,
  getProperty,
  IcalComponent,
  IcalDateKind,
  IcalDateValue,
  IcalErrorCode,
  IcalParameter,
  IcalProperty,
  IcalResult,
  readDate,
  readList,
  readText,
  removeProperty,
  resolveInstant,
  setProperty,
  writeDate,
  writeList,
  writeText,
} from "./ical.ts"
import { icsEscape } from "./ics-core.ts"
import { isRfcDuration, readDuration } from "./ical-duration.ts"
import { formatInstantLong } from "./tz.ts"

/** The STATUS of a task. */
export enum TodoStatus {
  NeedsAction = 1,
  InProcess,
  Completed,
  Cancelled,
}

/** The STATUS of an event. */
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

/** The property that keeps {@link RepeatFrom.Completion} in a VTODO. */
const REPEAT_FROM = "X-REPEAT-FROM"

function repeatsFromCompletion(todo: IcalComponent): boolean {
  return getProperty(todo, REPEAT_FROM)?.value.trim().toUpperCase() === "COMPLETION"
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

const STATUS_TODO: [string, TodoStatus][] = [
  ["NEEDS-ACTION", TodoStatus.NeedsAction],
  ["IN-PROCESS", TodoStatus.InProcess],
  ["COMPLETED", TodoStatus.Completed],
  ["CANCELLED", TodoStatus.Cancelled],
]
const STATUS_EVENT: [string, EventStatus][] = [
  ["TENTATIVE", EventStatus.Tentative],
  ["CONFIRMED", EventStatus.Confirmed],
  ["CANCELLED", EventStatus.Cancelled],
]

function fail(code: IcalErrorCode, message: string): IcalResult<never> {
  return { success: false, output: null, error: { code, message } }
}

function ok<T>(output: T): IcalResult<T> {
  return { success: true, output, error: null }
}

/**
 * The component an app edits: `root` itself, or the first child of that name that is not an override.
 * `name` must be upper-case (`VTODO`); component names in the document match in any case.
 */
export function findMaster(root: IcalComponent, name: string): IcalComponent | undefined {
  if (root.name.toUpperCase() === name) return root
  return root.components.find((component) =>
    component.name.toUpperCase() === name && !getProperty(component, "RECURRENCE-ID")
  )
}

function textOf(component: IcalComponent, name: string): string | undefined {
  const property = getProperty(component, name)
  return property ? readText(property) : undefined
}

function dateOf(component: IcalComponent, name: string): IcalDateValue | undefined {
  const property = getProperty(component, name)
  return property ? readDate(property) : undefined
}

function integerOf(component: IcalComponent, name: string): number | undefined {
  const value = getProperty(component, name)?.value.trim()
  return value !== undefined && /^[+-]?\d{1,15}$/.test(value) ? Number(value) : undefined
}

function readAlarm(alarm: IcalComponent): Alarm {
  const out: Alarm = {}
  const action = getProperty(alarm, "ACTION")
  if (action) out.action = action.value
  const trigger = getProperty(alarm, "TRIGGER")
  if (trigger) {
    if (getParameter(trigger, "VALUE")?.values[0]?.toUpperCase() === "DATE-TIME") {
      const at = readDate(trigger)
      if (at) out.trigger = { kind: AlarmTriggerKind.Absolute, at }
    } else {
      const end = getParameter(trigger, "RELATED")?.values[0]?.toUpperCase() === "END"
      out.trigger = {
        kind: AlarmTriggerKind.Relative,
        duration: trigger.value,
        related: end ? AlarmRelated.End : AlarmRelated.Start,
      }
    }
  }
  const description = getProperty(alarm, "DESCRIPTION")
  if (description) out.description = readText(description)
  return out
}

function readAlarms(component: IcalComponent): Alarm[] {
  return component.components.filter((child) => child.name.toUpperCase() === "VALARM")
    .map(readAlarm)
}

function relatedOf(property: IcalProperty): RelatedTo {
  return {
    uid: readText(property),
    type: getParameter(property, "RELTYPE")?.values[0]?.toUpperCase() || "PARENT",
  }
}

/** Fields both kinds share. */
function readCommon(component: IcalComponent) {
  const rrule = getProperty(component, "RRULE")?.value
  const alarms = readAlarms(component)
  return {
    uid: textOf(component, "UID"),
    summary: textOf(component, "SUMMARY"),
    description: textOf(component, "DESCRIPTION"),
    start: dateOf(component, "DTSTART"),
    categories: readList(component, "CATEGORIES"),
    rrule,
    repeats: rrule !== undefined,
    alarms,
    hasAlarms: alarms.length > 0,
    created: dateOf(component, "CREATED"),
    lastModified: dateOf(component, "LAST-MODIFIED"),
    sequence: integerOf(component, "SEQUENCE"),
  }
}

/** Drop absent fields so `"summary" in todo` means the task has one. */
function compact<T extends object>(value: T): T {
  for (const key of Object.keys(value) as (keyof T)[]) {
    if (value[key] === undefined) delete value[key]
  }
  return value
}

function readStatus<T>(component: IcalComponent, table: [string, T][]): T | undefined {
  const value = getProperty(component, "STATUS")?.value.trim().toUpperCase()
  return table.find(([name]) => name === value)?.[1]
}

/**
 * Read the first VTODO of `root` that is not a recurrence override. Returns `undefined` when
 * there is none.
 */
export function readTodo(root: IcalComponent): Todo | undefined {
  const todo = findMaster(root, "VTODO")
  if (!todo) return undefined
  return compact({
    ...readCommon(todo),
    status: readStatus(todo, STATUS_TODO),
    priority: integerOf(todo, "PRIORITY"),
    start: dateOf(todo, "DTSTART"),
    due: dateOf(todo, "DUE"),
    completed: dateOf(todo, "COMPLETED"),
    percentComplete: integerOf(todo, "PERCENT-COMPLETE"),
    relatedTo: getProperties(todo, "RELATED-TO").map(relatedOf),
    sortOrder: integerOf(todo, "X-APPLE-SORT-ORDER"),
    repeatFrom: repeatsFromCompletion(todo) ? RepeatFrom.Completion : undefined,
  })
}

/**
 * Read the first VEVENT of `root` that is not a recurrence override. Returns `undefined` when
 * there is none.
 */
export function readEvent(root: IcalComponent): CalendarEvent | undefined {
  const event = findMaster(root, "VEVENT")
  if (!event) return undefined
  return compact({
    ...readCommon(event),
    location: textOf(event, "LOCATION"),
    status: readStatus(event, STATUS_EVENT),
    end: dateOf(event, "DTEND"),
    duration: getProperty(event, "DURATION")?.value,
  })
}

// ---------------------------------------------------------------------------------------------
// Writing

/** `now` as a UTC date value, whole seconds. */
function utcOf(now: Date): IcalDateValue | undefined {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) return undefined
  const iso = now.toISOString()
  if (iso.startsWith("+") || iso.startsWith("-")) return undefined
  return { kind: IcalDateKind.Utc, date: iso.slice(0, 10), time: iso.slice(11, 19) }
}

/**
 * Write one date. `writeDate` checks DUE/DTEND against the DTSTART that is still in the
 * component, which would refuse a patch that changes both; the caller has already checked the
 * final pair, so this writes through a component that holds the property alone.
 */
function putDate(
  component: IcalComponent,
  root: IcalComponent,
  name: string,
  value: IcalDateValue,
): IcalResult<IcalProperty> {
  const existing = getProperty(component, name)
  const alone: IcalComponent = {
    name: component.name,
    properties: existing ? [existing] : [],
    components: [],
  }
  const result = writeDate(alone, name, value, { root })
  if (result.success && !existing) component.properties.push(result.output)
  return result
}

/** Whether a date value is a plain date, for the DUE/DTEND versus DTSTART rule. */
function isDateOnly(value: IcalDateValue | undefined): boolean | undefined {
  return value ? value.kind === IcalDateKind.Date : undefined
}

/** Refuse a patch after which the two values would differ in type (RFC 5545 §3.8.2). */
function checkPair(
  component: IcalComponent,
  patch: Record<string, unknown>,
  first: [string, string],
  second: [string, string],
): IcalResult<true> | undefined {
  const [firstKey, firstName] = first
  const [secondKey, secondName] = second
  if (patch[firstKey] === undefined && patch[secondKey] === undefined) return undefined
  const final = (key: string, name: string) =>
    patch[key] === undefined
      ? isDateOnly(dateOf(component, name))
      : isDateOnly(patch[key] as IcalDateValue | null ?? undefined)
  const a = final(firstKey, firstName)
  const b = final(secondKey, secondName)
  if (a !== undefined && b !== undefined && a !== b) {
    return fail(
      IcalErrorCode.ValueTypeMismatch,
      `${firstName} and ${secondName} must both be dates or both be date-times`,
    )
  }
  return undefined
}

function writeOptionalDate(
  component: IcalComponent,
  root: IcalComponent,
  name: string,
  value: IcalDateValue | null | undefined,
): IcalResult<unknown> | undefined {
  if (value === undefined) return undefined
  if (value === null) {
    removeProperty(component, name)
    return undefined
  }
  const result = putDate(component, root, name, value)
  return result.success ? undefined : result
}

function writeOptionalText(
  component: IcalComponent,
  name: string,
  value: string | null | undefined,
) {
  if (value === undefined) return
  if (value === null) removeProperty(component, name)
  else writeText(component, name, value)
}

function writeOptionalInteger(
  component: IcalComponent,
  name: string,
  value: number | null | undefined,
  min: number,
  max: number,
): IcalResult<unknown> | undefined {
  if (value === undefined) return undefined
  if (value === null) {
    removeProperty(component, name)
    return undefined
  }
  if (!Number.isInteger(value) || value < min || value > max) {
    return fail(IcalErrorCode.InvalidValue, `${name} must be an integer from ${min} to ${max}`)
  }
  setProperty(component, name, String(value))
  return undefined
}

const FREQUENCIES = ["SECONDLY", "MINUTELY", "HOURLY", "DAILY", "WEEKLY", "MONTHLY", "YEARLY"]

/** Shape check only: every part is `NAME=VALUE`, names are unique and FREQ is a known one. */
function validRrule(value: string): boolean {
  const names = new Set<string>()
  let freq = ""
  for (const part of value.split(";")) {
    const match = /^([A-Za-z][A-Za-z0-9-]*)=([^\s;=\r\n][^\s;\r\n]*)$/.exec(part)
    if (!match) return false
    const name = match[1]!.toUpperCase()
    if (names.has(name)) return false
    names.add(name)
    if (name === "FREQ") freq = match[2]!.toUpperCase()
  }
  return FREQUENCIES.includes(freq)
}

function writeRrule(component: IcalComponent, value: string | null | undefined) {
  if (value === undefined) return undefined
  if (value === null) {
    removeProperty(component, "RRULE")
    return undefined
  }
  if (typeof value !== "string" || !validRrule(value)) {
    return fail(
      IcalErrorCode.InvalidValue,
      "RRULE must be NAME=VALUE parts with a FREQ of SECONDLY to YEARLY and no repeated name",
    )
  }
  setProperty(component, "RRULE", value)
  return undefined
}

function writeCategories(component: IcalComponent, value: string[] | null | undefined) {
  if (value === undefined) return
  writeList(component, "CATEGORIES", value ?? [])
}

function writeRelatedTo(
  component: IcalComponent,
  value: { uid: string; type?: string }[] | null | undefined,
): IcalResult<unknown> | undefined {
  if (value === undefined) return undefined
  const wanted = value ?? []
  if (!Array.isArray(wanted)) return fail(IcalErrorCode.InvalidValue, "relatedTo must be a list")
  for (const entry of wanted) {
    if (
      entry === null || typeof entry !== "object" || typeof entry.uid !== "string" ||
      (entry.type !== undefined && typeof entry.type !== "string")
    ) {
      return fail(IcalErrorCode.InvalidValue, "RELATED-TO entries need a string uid and type")
    }
    if (!entry.uid || /[\r\n]/.test(entry.uid) || /[^A-Za-z0-9-]/.test(entry.type ?? "")) {
      return fail(IcalErrorCode.InvalidValue, "RELATED-TO needs a uid and a plain RELTYPE")
    }
  }
  const existing = getProperties(component, "RELATED-TO")
  const keep = new Set<IcalProperty>()
  const fresh: IcalProperty[] = []
  for (const entry of wanted) {
    const type = entry.type?.toUpperCase() || "PARENT"
    const match = existing.find((property) => {
      if (keep.has(property)) return false
      const related = relatedOf(property)
      return related.uid === entry.uid && related.type === type
    })
    if (match) keep.add(match)
    else {
      const params: IcalParameter[] = entry.type
        ? [{ name: "RELTYPE", values: [entry.type.toUpperCase()] }]
        : []
      fresh.push({ name: "RELATED-TO", params, value: icsEscape(entry.uid) })
    }
  }
  component.properties = component.properties.filter((property) =>
    property.name.toUpperCase() !== "RELATED-TO" || keep.has(property)
  )
  component.properties.push(...fresh)
  return undefined
}

interface WantedAlarm {
  action: "DISPLAY" | "AUDIO"
  trigger: AlarmTrigger
  description?: string
}

function wantedAlarms(value: unknown): IcalResult<WantedAlarm[]> {
  if (!Array.isArray(value)) return fail(IcalErrorCode.InvalidValue, "alarms must be a list")
  const out: WantedAlarm[] = []
  for (const entry of value as (AlarmInput | null)[]) {
    if (entry === null || typeof entry !== "object" || !entry.trigger) {
      return fail(IcalErrorCode.InvalidValue, "an alarm needs a trigger")
    }
    const action = entry.action ?? "DISPLAY"
    if (action !== "DISPLAY" && action !== "AUDIO") {
      return fail(IcalErrorCode.InvalidValue, "alarm action must be DISPLAY or AUDIO")
    }
    if (
      entry.description !== undefined &&
      (typeof entry.description !== "string" || !entry.description)
    ) {
      return fail(IcalErrorCode.InvalidValue, "alarm description must be a non-empty string")
    }
    const trigger = entry.trigger
    let parsed: AlarmTrigger
    if (trigger.kind === AlarmTriggerKind.Relative) {
      if (typeof trigger.duration !== "string" || !isRfcDuration(trigger.duration)) {
        return fail(IcalErrorCode.InvalidValue, "alarm trigger must be an RFC 5545 duration")
      }
      if (
        trigger.related !== undefined && trigger.related !== AlarmRelated.Start &&
        trigger.related !== AlarmRelated.End
      ) {
        return fail(IcalErrorCode.InvalidValue, `unknown alarm related ${String(trigger.related)}`)
      }
      parsed = {
        kind: AlarmTriggerKind.Relative,
        duration: trigger.duration,
        related: trigger.related ?? AlarmRelated.Start,
      }
    } else if (trigger.kind === AlarmTriggerKind.Absolute) {
      const probe: IcalComponent = { name: "VALARM", properties: [], components: [] }
      const written = trigger.at && trigger.at.kind === IcalDateKind.Utc
        ? writeDate(probe, "TRIGGER", trigger.at)
        : undefined
      if (!written?.success) {
        return fail(IcalErrorCode.InvalidValue, "an absolute alarm trigger must be a UTC date-time")
      }
      parsed = { kind: AlarmTriggerKind.Absolute, at: trigger.at }
    } else {
      return fail(IcalErrorCode.InvalidValue, "unknown alarm trigger kind")
    }
    if (action === "AUDIO" && entry.description !== undefined) {
      return fail(IcalErrorCode.InvalidValue, "an AUDIO alarm has no description")
    }
    out.push({ action, trigger: parsed, description: entry.description })
  }
  return ok(out)
}

function sameTrigger(left: AlarmTrigger | undefined, right: AlarmTrigger): boolean {
  if (!left || left.kind !== right.kind) return false
  if (left.kind === AlarmTriggerKind.Relative && right.kind === AlarmTriggerKind.Relative) {
    return left.duration.toUpperCase() === right.duration && left.related === right.related
  }
  if (left.kind === AlarmTriggerKind.Absolute && right.kind === AlarmTriggerKind.Absolute) {
    return left.at.kind === right.at.kind && left.at.date === right.at.date &&
      left.at.time === right.at.time
  }
  return false
}

function newAlarm(wanted: WantedAlarm, fallback: string): IcalComponent {
  const alarm: IcalComponent = { name: "VALARM", properties: [], components: [] }
  setProperty(alarm, "ACTION", wanted.action)
  if (wanted.trigger.kind === AlarmTriggerKind.Relative) {
    const params: IcalParameter[] = wanted.trigger.related === AlarmRelated.End
      ? [{ name: "RELATED", values: ["END"] }]
      : []
    setProperty(alarm, "TRIGGER", wanted.trigger.duration, params)
  } else {
    writeDate(alarm, "TRIGGER", wanted.trigger.at)
    getProperty(alarm, "TRIGGER")!.params = [{ name: "VALUE", values: ["DATE-TIME"] }]
  }
  if (wanted.action === "DISPLAY") writeText(alarm, "DESCRIPTION", wanted.description ?? fallback)
  return alarm
}

/**
 * The property a new relative trigger needs in `component`, or undefined when it has it
 * (RFC 5545 §3.8.6.3: a trigger counts from DTSTART, or from DUE or DTEND with `RELATED=END`).
 */
function missingAnchor(component: IcalComponent, related: AlarmRelated): string | undefined {
  const has = (name: string) => getProperty(component, name) !== undefined
  const task = component.name.toUpperCase() === "VTODO"
  if (related === AlarmRelated.Start) return has("DTSTART") ? undefined : "DTSTART"
  if (task) return has("DUE") || (has("DTSTART") && has("DURATION")) ? undefined : "DUE"
  return has("DTEND") || (has("DTSTART") && has("DURATION")) ? undefined : "DTEND or DURATION"
}

/**
 * Replace the VALARMs of `component` with `value` (see {@link TodoPatch.alarms}). Call it after
 * SUMMARY and the dates are written: the default DESCRIPTION is the final SUMMARY, and a new
 * relative trigger is refused when the component lacks the date it counts from.
 */
function writeAlarms(
  component: IcalComponent,
  value: AlarmInput[] | null | undefined,
): IcalResult<unknown> | undefined {
  if (value === undefined) return undefined
  const isAlarm = (child: IcalComponent) => child.name.toUpperCase() === "VALARM"
  if (value === null) {
    component.components = component.components.filter((child) => !isAlarm(child))
    return undefined
  }
  const wanted = wantedAlarms(value)
  if (!wanted.success) return wanted
  const fallback = textOf(component, "SUMMARY") || "Reminder"
  const keep = new Set<IcalComponent>()
  const fresh: IcalComponent[] = []
  for (const entry of wanted.output) {
    const match = component.components.find((child) => {
      if (!isAlarm(child) || keep.has(child)) return false
      const read = readAlarm(child)
      if (read.action?.toUpperCase() !== entry.action) return false
      if (!sameTrigger(read.trigger, entry.trigger)) return false
      return entry.description === undefined || textOf(child, "DESCRIPTION") === entry.description
    })
    if (match) keep.add(match)
    else {
      if (entry.trigger.kind === AlarmTriggerKind.Relative) {
        const missing = missingAnchor(component, entry.trigger.related)
        if (missing) {
          return fail(
            IcalErrorCode.InvalidValue,
            `a reminder counted from the ${
              entry.trigger.related === AlarmRelated.End ? "end" : "start"
            } needs ${missing} on the ${component.name.toLowerCase().slice(1)}`,
          )
        }
      }
      fresh.push(newAlarm(entry, fallback))
    }
  }
  component.components = component.components.filter((child) => !isAlarm(child) || keep.has(child))
  component.components.push(...fresh)
  return undefined
}

/** The dates of `component` a relative trigger can count from, taken before a patch is written. */
interface Anchors {
  /** The ends a relative trigger could count from. */
  related: AlarmRelated[]
  /** The date properties present. */
  names: string[]
}

function anchorsOf(component: IcalComponent): Anchors {
  return {
    related: [AlarmRelated.Start, AlarmRelated.End].filter((related) =>
      !missingAnchor(component, related)
    ),
    names: ["DTSTART", "DUE", "DTEND", "DURATION"].filter((name) =>
      getProperty(component, name) !== undefined
    ),
  }
}

/**
 * Refuse a patch that took away the date a remaining relative trigger counts from: `before` is
 * {@link anchorsOf} the component before the patch. Call it after the dates and the VALARMs are
 * written. A trigger that had no date before the patch is left alone, so a document another
 * client wrote that way can still be changed; an absolute trigger counts from nothing.
 */
function orphanedAlarm(
  component: IcalComponent,
  before: Anchors,
): IcalResult<never> | undefined {
  for (const alarm of readAlarms(component)) {
    const trigger = alarm.trigger
    if (trigger?.kind !== AlarmTriggerKind.Relative) continue
    if (!before.related.includes(trigger.related)) continue
    const missing = missingAnchor(component, trigger.related)
    if (!missing) continue
    const end = trigger.related === AlarmRelated.End
    const removed = before.names.filter((name) =>
      (end || name === "DTSTART") && getProperty(component, name) === undefined
    )
    return fail(
      IcalErrorCode.InvalidValue,
      `a reminder counted from the ${
        end ? "end" : "start"
      } (${trigger.duration}) needs ${missing} on the ${
        component.name.toLowerCase().slice(1)
      }; to clear ${removed.join(" and ")}, change or remove the reminder in the same patch`,
    )
  }
  return undefined
}

/**
 * Refuse a patch that leaves a repeat rule on a task with no DUE: `completeTodo` moves a repeating
 * task from its DUE and refuses one that has none. Call it after the dates and the rule are
 * written. `hadDue` is whether the task had a DUE before the patch and `ruleWritten` whether the
 * patch wrote a rule. A task that already had a rule and no DUE, and whose rule the patch does not
 * write, is left alone, so a document another client wrote that way can still be changed.
 */
function repeatWithoutDue(
  todo: IcalComponent,
  hadDue: boolean,
  ruleWritten: boolean,
): IcalResult<never> | undefined {
  const rule = getProperty(todo, "RRULE")
  if (!rule || getProperty(todo, "DUE")) return undefined
  if (ruleWritten) {
    return fail(
      IcalErrorCode.InvalidValue,
      `a repeat rule (${rule.value}) needs DUE on the todo; set DUE in the same patch`,
    )
  }
  if (!hadDue) return undefined
  return fail(
    IcalErrorCode.InvalidValue,
    `a repeat rule (${rule.value}) needs DUE on the todo; to clear DUE, remove the rule in the same patch`,
  )
}

/**
 * Write or remove `X-REPEAT-FROM`. Call it after the rule is written: the line belongs to a rule,
 * so it goes when the patch removes the rule and is not written on a task without one. A line
 * that already says what the patch asks for keeps its bytes.
 */
function writeRepeatFrom(todo: IcalComponent, patch: TodoPatch): IcalResult<never> | undefined {
  const wanted = patch.repeatFrom
  if (wanted === undefined) {
    if (patch.rrule === null) removeProperty(todo, REPEAT_FROM)
    return undefined
  }
  if (wanted !== null && wanted !== RepeatFrom.DueDate && wanted !== RepeatFrom.Completion) {
    return fail(IcalErrorCode.InvalidValue, `unknown repeatFrom ${String(wanted)}`)
  }
  if (wanted !== RepeatFrom.Completion || !getProperty(todo, "RRULE")) {
    removeProperty(todo, REPEAT_FROM)
  } else if (!repeatsFromCompletion(todo)) {
    removeProperty(todo, REPEAT_FROM)
    setProperty(todo, REPEAT_FROM, "COMPLETION")
  }
  return undefined
}

/** DTSTAMP and LAST-MODIFIED to `now`; SEQUENCE up by one when `bump`. */
function stamp(
  component: IcalComponent,
  root: IcalComponent,
  now: IcalDateValue,
  bump: boolean,
): IcalResult<unknown> | undefined {
  for (const name of ["DTSTAMP", "LAST-MODIFIED"]) {
    const result = putDate(component, root, name, now)
    if (!result.success) return result
  }
  if (bump) {
    const current = integerOf(component, "SEQUENCE")
    setProperty(
      component,
      "SEQUENCE",
      String((current !== undefined && current > 0 ? current : 0) + 1),
    )
  }
  return undefined
}

/** Run the writers in order and stop at the first refusal. */
function firstFailure(
  ...steps: (() => IcalResult<unknown> | undefined | void)[]
): IcalResult<never> | undefined {
  for (const step of steps) {
    const result = step()
    if (result && !result.success) return result as IcalResult<never>
  }
  return undefined
}

function applyTodo(
  todo: IcalComponent,
  root: IcalComponent,
  patch: TodoPatch,
  now: IcalDateValue,
  fresh: boolean,
  completeSeries: boolean,
): IcalResult<never> | undefined {
  const typed = checkTypes(patch)
  if (typed) return typed
  const mismatch = checkPair(todo, patch as Record<string, unknown>, ["start", "DTSTART"], [
    "due",
    "DUE",
  ])
  if (mismatch) return mismatch as IcalResult<never>
  if (patch.completed !== undefined && patch.status !== TodoStatus.Completed) {
    return fail(IcalErrorCode.InvalidValue, "completed only goes with status Completed")
  }
  if (
    patch.status !== undefined && patch.status !== TodoStatus.Completed &&
    patch.percentComplete === 100
  ) {
    return fail(IcalErrorCode.InvalidValue, "only a completed task is 100 percent complete")
  }
  if (
    patch.status === undefined && patch.percentComplete !== undefined &&
    patch.percentComplete !== 100 && isCompleted(todo)
  ) {
    return fail(
      IcalErrorCode.InvalidValue,
      "a completed task is 100 percent complete; reopen it with a status to change the percent",
    )
  }
  if (patch.status === TodoStatus.Completed && !completeSeries && !isCompleted(todo)) {
    const rrule = patch.rrule === undefined ? getProperty(todo, "RRULE") : patch.rrule
    if (rrule) {
      return fail(
        IcalErrorCode.InvalidValue,
        "a repeating task is not completed here; pass completeSeries to end the series",
      )
    }
  }
  if (
    patch.status === TodoStatus.Completed && patch.percentComplete !== undefined &&
    patch.percentComplete !== 100
  ) {
    return fail(IcalErrorCode.InvalidValue, "a completed task is 100 percent complete")
  }
  if (
    patch.status !== undefined && patch.status !== null &&
    !STATUS_TODO.some(([, value]) => value === patch.status)
  ) {
    return fail(IcalErrorCode.InvalidValue, `unknown task status ${String(patch.status)}`)
  }
  const changed = scheduleChanges(todo, patch)
  const anchors = anchorsOf(todo)
  const hadDue = getProperty(todo, "DUE") !== undefined
  return firstFailure(
    () => writeOptionalText(todo, "SUMMARY", patch.summary),
    () => writeOptionalText(todo, "DESCRIPTION", patch.description),
    () => writeOptionalDate(todo, root, "DTSTART", changed.start ? patch.start : undefined),
    () => writeOptionalDate(todo, root, "DUE", changed.due ? patch.due : undefined),
    // RFC 5545 allows DUE or DURATION on a task, never both.
    () => {
      if (changed.due && patch.due) removeProperty(todo, "DURATION")
    },
    () => writeOptionalInteger(todo, "PRIORITY", patch.priority, 0, 9),
    () => writeOptionalInteger(todo, "PERCENT-COMPLETE", patch.percentComplete, 0, 100),
    () =>
      writeOptionalInteger(
        todo,
        "X-APPLE-SORT-ORDER",
        patch.sortOrder,
        -(2 ** 53 - 1),
        2 ** 53 - 1,
      ),
    () => writeCategories(todo, patch.categories),
    () => writeRelatedTo(todo, patch.relatedTo),
    () => writeRrule(todo, changed.rrule ? patch.rrule : undefined),
    () => repeatWithoutDue(todo, hadDue, changed.rrule && typeof patch.rrule === "string"),
    () => writeRepeatFrom(todo, patch),
    () => changed.writeStatus ? applyStatus(todo, root, patch, now) : undefined,
    () => writeAlarms(todo, patch.alarms),
    () => orphanedAlarm(todo, anchors),
    () => stamp(todo, root, now, !fresh && changed.revision),
  )
}

/** Whether two date values are the same kind, date, time and TZID. */
function sameDate(a: IcalDateValue | undefined, b: IcalDateValue | null | undefined): boolean {
  return !!a && !!b && a.kind === b.kind && a.date === b.date && a.time === b.time &&
    a.tzid === b.tzid
}

/**
 * Which of DTSTART, DUE, RRULE and STATUS a task patch really changes, compared with the stored
 * task: the four that RFC 5545 §3.8.7.4 lists as a revision. A field left out, or given the value
 * it already has (a form that saves every field does), is not a change; `null` is one only when
 * the line is present. A field that is not a change is not written, so its stored line stays
 * byte for byte. A title, a reminder or a category is never one, so SEQUENCE stays.
 * `writeStatus` is also true for a completed task that still needs its COMPLETED line.
 */
function scheduleChanges(todo: IcalComponent, patch: TodoPatch) {
  const date = (name: string, value: IcalDateValue | null | undefined) =>
    value !== undefined &&
    (value === null ? !!getProperty(todo, name) : !sameDate(dateOf(todo, name), value))
  const start = date("DTSTART", patch.start)
  const due = date("DUE", patch.due)
  const rrule = patch.rrule !== undefined &&
    (patch.rrule === null
      ? !!getProperty(todo, "RRULE")
      : getProperty(todo, "RRULE")?.value !== patch.rrule)
  const status = patch.status !== undefined &&
    (patch.status === null
      ? !!getProperty(todo, "STATUS")
      : readStatus(todo, STATUS_TODO) !== patch.status)
  const writeStatus = status || (patch.status === TodoStatus.Completed &&
    (patch.completed !== undefined || !getProperty(todo, "COMPLETED")))
  return { start, due, rrule, writeStatus, revision: start || due || rrule || status }
}

function isCompleted(todo: IcalComponent): boolean {
  return readStatus(todo, STATUS_TODO) === TodoStatus.Completed || !!getProperty(todo, "COMPLETED")
}

/** Reject values of the wrong JavaScript type with an error instead of a thrown TypeError. */
function checkTypes(patch: TodoPatch | EventPatch): IcalResult<never> | undefined {
  const texts = ["summary", "description", "location"] as const
  for (const key of texts) {
    const value = (patch as Record<string, unknown>)[key]
    if (value !== undefined && value !== null && typeof value !== "string") {
      return fail(IcalErrorCode.InvalidValue, `${key} must be a string`)
    }
  }
  const categories = patch.categories
  if (
    categories !== undefined && categories !== null &&
    (!Array.isArray(categories) || categories.some((item) => typeof item !== "string"))
  ) {
    return fail(IcalErrorCode.InvalidValue, "categories must be a list of strings")
  }
  return undefined
}

/** STATUS with COMPLETED and PERCENT-COMPLETE kept consistent with it. */
function applyStatus(
  todo: IcalComponent,
  root: IcalComponent,
  patch: TodoPatch,
  now: IcalDateValue,
): IcalResult<unknown> | undefined {
  if (patch.status === undefined) return undefined
  if (patch.status === TodoStatus.Completed) {
    const already = readStatus(todo, STATUS_TODO) === TodoStatus.Completed &&
      getProperty(todo, "COMPLETED") !== undefined && !patch.completed
    setProperty(todo, "STATUS", "COMPLETED")
    setProperty(todo, "PERCENT-COMPLETE", "100")
    if (already) return undefined
    return putDate(todo, root, "COMPLETED", patch.completed ?? now).success
      ? undefined
      : fail(IcalErrorCode.InvalidValue, "COMPLETED must be a UTC date-time")
  }
  if (patch.status === null) removeProperty(todo, "STATUS")
  else setProperty(todo, "STATUS", STATUS_TODO.find(([, value]) => value === patch.status)![0])
  removeProperty(todo, "COMPLETED")
  if (integerOf(todo, "PERCENT-COMPLETE") === 100) removeProperty(todo, "PERCENT-COMPLETE")
  return undefined
}

function hasKeys(patch: object): boolean {
  return Object.values(patch).some((value) => value !== undefined)
}

/** Apply `change` to a copy of `root` and, if it succeeds, move the copy's contents into `root`. */
function transaction(
  root: IcalComponent,
  name: string,
  change: (component: IcalComponent, copy: IcalComponent) => IcalResult<never> | undefined,
): IcalResult<true> {
  const copy = structuredClone(root)
  const component = findMaster(copy, name)
  if (!component) return fail(IcalErrorCode.Malformed, `no ${name} to patch`)
  const failure = change(component, copy)
  if (failure) return failure
  root.properties = copy.properties
  root.components = copy.components
  return ok(true)
}

/**
 * Patch the first VTODO of `root` in place and return the task as it now reads.
 *
 * Changes only the patched fields plus DTSTAMP, LAST-MODIFIED (both `options.now`) and, when the
 * patch gives `start`, `due`, `rrule` or `status` a value different from the stored one (or
 * `null` for a present one), SEQUENCE (+1). A field repeated unchanged, as a form that saves
 * every field does, does not raise SEQUENCE and its stored line stays as it was. A patch with no fields is a
 * no-op: nothing is stamped. See {@link TodoPatch}.
 *
 * Refuses, leaving `root` untouched: no VTODO ({@link IcalErrorCode.Malformed}); a DUE and
 * DTSTART that would differ in value type ({@link IcalErrorCode.ValueTypeMismatch}); a zoned
 * date with no VTIMEZONE ({@link IcalErrorCode.UnknownTzid}); a bad priority, percent, status,
 * date, RRULE or RELATED-TO ({@link IcalErrorCode.InvalidValue}); clearing `start` or `due`
 * while a reminder left after the patch counts from it (the same code: pass `alarms` in the same
 * patch to change or remove the reminder); a new or changed `rrule` when the task has no DUE after
 * the patch, or clearing `due` while the rule stays (the same code, naming the rule: set `due` or
 * pass `rrule: null` in the same patch). A task that already repeats without DUE takes any patch
 * that does not write a rule.
 *
 * A repeating task stays repeating, and `status: Completed` on one is refused unless
 * `options.completeSeries` is true, which ends the series as written. To move a series to its
 * next occurrence, use `completeTodo`. `percentComplete` other than 100 on a completed task is
 * refused: reopen it with a `status` to change it.
 *
 * On success `root.properties` and `root.components` are replaced with new arrays, so objects
 * the caller took from `root` before the call no longer belong to it; on refusal `root` is not
 * touched.
 */
export function patchTodo(
  root: IcalComponent,
  patch: TodoPatch,
  options: PatchOptions,
): IcalResult<Todo> {
  const now = utcOf(options.now)
  if (!now) return fail(IcalErrorCode.InvalidValue, "now is not a valid date")
  if (!hasKeys(patch)) {
    const current = readTodo(root)
    return current ? ok(current) : fail(IcalErrorCode.Malformed, "no VTODO to patch")
  }
  const done = transaction(
    root,
    "VTODO",
    (todo, copy) => applyTodo(todo, copy, patch, now, false, options.completeSeries === true),
  )
  return done.success ? ok(readTodo(root)!) : done
}

/**
 * Patch the first VEVENT of `root` in place and return the event as it now reads. Changes only
 * the patched fields plus DTSTAMP, LAST-MODIFIED and SEQUENCE (+1); recurrence overrides are
 * untouched. Refusals are those of {@link patchTodo}, with DTEND in place of DUE, plus a start or
 * end that leaves DTEND before DTSTART and a negative `duration`; a reminder
 * counted from the end has its date while the event keeps DTEND, or DTSTART with DURATION.
 */
export function patchEvent(
  root: IcalComponent,
  patch: EventPatch,
  options: PatchOptions,
): IcalResult<CalendarEvent> {
  const now = utcOf(options.now)
  if (!now) return fail(IcalErrorCode.InvalidValue, "now is not a valid date")
  if (!hasKeys(patch)) {
    const current = readEvent(root)
    return current ? ok(current) : fail(IcalErrorCode.Malformed, "no VEVENT to patch")
  }
  const done = transaction(
    root,
    "VEVENT",
    (event, copy) => applyEvent(event, copy, patch, now, false),
  )
  return done.success ? ok(readEvent(root)!) : done
}

function applyEvent(
  event: IcalComponent,
  root: IcalComponent,
  patch: EventPatch,
  now: IcalDateValue,
  fresh: boolean,
): IcalResult<never> | undefined {
  const typed = checkTypes(patch)
  if (typed) return typed
  if (patch.end && patch.duration) {
    return fail(IcalErrorCode.InvalidValue, "an event has an end or a duration, not both")
  }
  if (
    patch.status !== undefined && patch.status !== null &&
    !STATUS_EVENT.some(([, value]) => value === patch.status)
  ) {
    return fail(IcalErrorCode.InvalidValue, `unknown event status ${String(patch.status)}`)
  }
  if (patch.duration != null && !isRfcDuration(patch.duration)) {
    return fail(IcalErrorCode.InvalidValue, "DURATION must be an RFC 5545 duration")
  }
  if (patch.duration?.startsWith("-")) {
    return fail(IcalErrorCode.InvalidValue, "an event cannot end before it starts")
  }
  const mismatch = checkPair(event, patch as Record<string, unknown>, ["start", "DTSTART"], [
    "end",
    "DTEND",
  ])
  if (mismatch) return mismatch as IcalResult<never>
  const anchors = anchorsOf(event)
  return firstFailure(
    () => writeOptionalText(event, "SUMMARY", patch.summary),
    () => writeOptionalText(event, "DESCRIPTION", patch.description),
    () => writeOptionalText(event, "LOCATION", patch.location),
    () => writeOptionalDate(event, root, "DTSTART", patch.start),
    () => writeOptionalDate(event, root, "DTEND", patch.end),
    () => patch.start || patch.end ? endBeforeStart(event, root) : undefined,
    () => {
      if (patch.end) removeProperty(event, "DURATION")
      if (patch.duration) removeProperty(event, "DTEND")
      if (patch.duration === null) removeProperty(event, "DURATION")
      if (patch.duration) setProperty(event, "DURATION", patch.duration)
    },
    () => {
      if (patch.status === undefined) return
      if (patch.status === null) removeProperty(event, "STATUS")
      else setProperty(event, "STATUS", STATUS_EVENT.find(([, v]) => v === patch.status)![0])
    },
    () => writeCategories(event, patch.categories),
    () => writeRrule(event, patch.rrule),
    () => writeAlarms(event, patch.alarms),
    () => orphanedAlarm(event, anchors),
    () => stamp(event, root, now, !fresh),
  )
}

/**
 * A refusal when the event's DTEND is before its DTSTART. A floating value next to a zoned one is
 * read in that zone, the only reading in which the two can be compared; two floating values are
 * read as UTC.
 */
function endBeforeStart(event: IcalComponent, root: IcalComponent): IcalResult<never> | undefined {
  const startValue = dateOf(event, "DTSTART")
  const endValue = dateOf(event, "DTEND")
  if (!startValue || !endValue) return undefined
  const at = (value: IcalDateValue, other: IcalDateValue) => {
    const inZone = value.kind === IcalDateKind.Floating && other.kind === IcalDateKind.Zoned
      ? { ...value, kind: IcalDateKind.Zoned, tzid: other.tzid }
      : value
    return resolveInstant(inZone, { zone: "UTC", root })?.getTime()
  }
  const start = at(startValue, endValue)
  const end = at(endValue, startValue)
  if (start === undefined || end === undefined || end >= start) return undefined
  return fail(IcalErrorCode.InvalidValue, "an event cannot end before it starts")
}

/** A VCALENDAR with the VERSION and PRODID headers and an empty component of `name`. */
function skeleton(name: string, options: NewOptions): IcalResult<[IcalComponent, IcalComponent]> {
  if (!options.uid || /[\r\n]/.test(options.uid)) {
    return fail(IcalErrorCode.InvalidValue, "uid must be a non-empty single line")
  }
  if (!options.prodid || /[\r\n]/.test(options.prodid)) {
    return fail(IcalErrorCode.InvalidValue, "prodid must be a non-empty single line")
  }
  const item: IcalComponent = { name, properties: [], components: [] }
  setProperty(item, "UID", icsEscape(options.uid))
  const root: IcalComponent = {
    name: "VCALENDAR",
    properties: [],
    components: [item],
  }
  setProperty(root, "VERSION", "2.0")
  setProperty(root, "PRODID", icsEscape(options.prodid))
  return ok([root, item])
}

/**
 * Build a new calendar object holding one VTODO from `fields`, with UID, DTSTAMP, CREATED and
 * LAST-MODIFIED from `options`. Serialise it with `serializeIcal`. Fields are those of
 * {@link TodoPatch}; `null` is the same as leaving a field out. Refuses what {@link patchTodo}
 * refuses; a zoned date is refused because a new document has no VTIMEZONE.
 */
export function newTodo(fields: TodoPatch, options: NewOptions): IcalResult<IcalComponent> {
  const now = utcOf(options.now)
  if (!now) return fail(IcalErrorCode.InvalidValue, "now is not a valid date")
  const made = skeleton("VTODO", options)
  if (!made.success) return made
  const [root, todo] = made.output
  const clean = Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== null),
  ) as TodoPatch
  const failure = applyTodo(todo, root, clean, now, true, options.completeSeries === true) ??
    addCreated(todo, root, now)
  return failure ?? ok(root)
}

/** Build a new calendar object holding one VEVENT; see {@link newTodo}. */
export function newEvent(fields: EventPatch, options: NewOptions): IcalResult<IcalComponent> {
  const now = utcOf(options.now)
  if (!now) return fail(IcalErrorCode.InvalidValue, "now is not a valid date")
  const made = skeleton("VEVENT", options)
  if (!made.success) return made
  const [root, event] = made.output
  const clean = Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== null),
  ) as EventPatch
  const failure = applyEvent(event, root, clean, now, true) ?? addCreated(event, root, now)
  return failure ?? ok(root)
}

function addCreated(
  component: IcalComponent,
  root: IcalComponent,
  now: IcalDateValue,
): IcalResult<never> | undefined {
  const result = putDate(component, root, "CREATED", now)
  return result.success ? undefined : (result as IcalResult<never>)
}
