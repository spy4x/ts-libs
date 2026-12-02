/**
 * Reading tasks and events: {@link readTodo}, {@link readEvent} and {@link findMaster}, plus the
 * small readers and result helpers that `./ical-tasks-write.ts` and `./ical-tasks-patch.ts` share.
 * Private to the package: import `./ical-tasks.ts`.
 * @module
 */

import {
  getParameter,
  getProperties,
  getProperty,
  IcalComponent,
  IcalDateValue,
  IcalErrorCode,
  IcalProperty,
  IcalResult,
  readDate,
  readList,
  readText,
} from "./ical.ts"
import {
  type Alarm,
  AlarmRelated,
  AlarmTriggerKind,
  type CalendarEvent,
  EventStatus,
  type RelatedTo,
  RepeatFrom,
  type Todo,
  TodoStatus,
} from "./ical-tasks-todo.ts"

/** The property that keeps {@link RepeatFrom.Completion} in a VTODO. */
export const REPEAT_FROM = "X-REPEAT-FROM"

export function repeatsFromCompletion(todo: IcalComponent): boolean {
  return getProperty(todo, REPEAT_FROM)?.value.trim().toUpperCase() === "COMPLETION"
}

export const STATUS_TODO: [string, TodoStatus][] = [
  ["NEEDS-ACTION", TodoStatus.NeedsAction],
  ["IN-PROCESS", TodoStatus.InProcess],
  ["COMPLETED", TodoStatus.Completed],
  ["CANCELLED", TodoStatus.Cancelled],
]
export const STATUS_EVENT: [string, EventStatus][] = [
  ["TENTATIVE", EventStatus.Tentative],
  ["CONFIRMED", EventStatus.Confirmed],
  ["CANCELLED", EventStatus.Cancelled],
]

export function fail(code: IcalErrorCode, message: string): IcalResult<never> {
  return { success: false, output: null, error: { code, message } }
}

export function ok<T>(output: T): IcalResult<T> {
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

export function textOf(component: IcalComponent, name: string): string | undefined {
  const property = getProperty(component, name)
  return property ? readText(property) : undefined
}

export function dateOf(component: IcalComponent, name: string): IcalDateValue | undefined {
  const property = getProperty(component, name)
  return property ? readDate(property) : undefined
}

export function integerOf(component: IcalComponent, name: string): number | undefined {
  const value = getProperty(component, name)?.value.trim()
  return value !== undefined && /^[+-]?\d{1,15}$/.test(value) ? Number(value) : undefined
}

export function readAlarm(alarm: IcalComponent): Alarm {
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

export function readAlarms(component: IcalComponent): Alarm[] {
  return component.components.filter((child) => child.name.toUpperCase() === "VALARM")
    .map(readAlarm)
}

export function relatedOf(property: IcalProperty): RelatedTo {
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

export function readStatus<T>(component: IcalComponent, table: [string, T][]): T | undefined {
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
