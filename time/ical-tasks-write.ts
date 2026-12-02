/**
 * The writers behind `./ical-tasks-patch.ts`: dates, text, RRULE, categories, RELATED-TO, VALARMs,
 * the repeat-from choice and the DTSTAMP, LAST-MODIFIED and SEQUENCE stamp, each checking its input
 * before it changes a component. Private to the package: import `./ical-tasks.ts`.
 * @module
 */

import {
  getProperties,
  getProperty,
  IcalComponent,
  IcalDateKind,
  IcalDateValue,
  IcalErrorCode,
  IcalParameter,
  IcalProperty,
  IcalResult,
  removeProperty,
  setProperty,
  writeDate,
  writeList,
  writeText,
} from "./ical.ts"
import { icsEscape } from "./ics-core.ts"
import { isRfcDuration } from "./ical-duration.ts"
import {
  type AlarmInput,
  AlarmRelated,
  type AlarmTrigger,
  AlarmTriggerKind,
  RepeatFrom,
  type TodoPatch,
} from "./ical-tasks-todo.ts"
import {
  dateOf,
  fail,
  integerOf,
  ok,
  readAlarm,
  readAlarms,
  relatedOf,
  REPEAT_FROM,
  repeatsFromCompletion,
  textOf,
} from "./ical-tasks-read.ts"

/** `now` as a UTC date value, whole seconds. */
export function utcOf(now: Date): IcalDateValue | undefined {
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
export function putDate(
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
export function checkPair(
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

export function writeOptionalDate(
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

export function writeOptionalText(
  component: IcalComponent,
  name: string,
  value: string | null | undefined,
) {
  if (value === undefined) return
  if (value === null) removeProperty(component, name)
  else writeText(component, name, value)
}

export function writeOptionalInteger(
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

export function writeRrule(component: IcalComponent, value: string | null | undefined) {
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

export function writeCategories(component: IcalComponent, value: string[] | null | undefined) {
  if (value === undefined) return
  writeList(component, "CATEGORIES", value ?? [])
}

export function writeRelatedTo(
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
export function writeAlarms(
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

export function anchorsOf(component: IcalComponent): Anchors {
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
export function orphanedAlarm(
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
export function repeatWithoutDue(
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
export function writeRepeatFrom(
  todo: IcalComponent,
  patch: TodoPatch,
): IcalResult<never> | undefined {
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
export function stamp(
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
export function firstFailure(
  ...steps: (() => IcalResult<unknown> | undefined | void)[]
): IcalResult<never> | undefined {
  for (const step of steps) {
    const result = step()
    if (result && !result.success) return result as IcalResult<never>
  }
  return undefined
}
