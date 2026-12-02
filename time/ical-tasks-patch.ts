/**
 * Changing and creating tasks and events: {@link patchTodo}, {@link patchEvent}, {@link newTodo}
 * and {@link newEvent}, each all-or-nothing on a copy of the calendar object.
 * Private to the package: import `./ical-tasks.ts`.
 * @module
 */

import {
  getProperty,
  IcalComponent,
  IcalDateKind,
  IcalDateValue,
  IcalErrorCode,
  IcalResult,
  removeProperty,
  resolveInstant,
  setProperty,
} from "./ical.ts"
import { icsEscape } from "./ics-core.ts"
import { isRfcDuration } from "./ical-duration.ts"
import {
  type CalendarEvent,
  type EventPatch,
  type NewOptions,
  type PatchOptions,
  type Todo,
  type TodoPatch,
  TodoStatus,
} from "./ical-tasks-todo.ts"
import {
  dateOf,
  fail,
  findMaster,
  integerOf,
  ok,
  readEvent,
  readStatus,
  readTodo,
  STATUS_EVENT,
  STATUS_TODO,
} from "./ical-tasks-read.ts"
import {
  anchorsOf,
  checkPair,
  firstFailure,
  orphanedAlarm,
  putDate,
  repeatWithoutDue,
  stamp,
  utcOf,
  writeAlarms,
  writeCategories,
  writeOptionalDate,
  writeOptionalInteger,
  writeOptionalText,
  writeRelatedTo,
  writeRepeatFrom,
  writeRrule,
} from "./ical-tasks-write.ts"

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
