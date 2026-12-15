/**
 * Form-validation state: which field carries which issue.
 *
 * The issue map is keyed by field with a per-field record of issue types, so an application's own
 * checks (`NOT_UNIQUE`, `LINKED_ENTITY_IS_DELETED`) sit beside the schema's and neither overwrites
 * the other.
 *
 * `model.ts` carries the field-keyed issue map (`ValidationModel`, `FieldValidation`, `FieldIssue`,
 * `ValidationType`) with `isValid`, `setFieldIssue`, `schemaIssues`, `validateSchema` and
 * `sameValidation`. It is a plain state shape — `{ [field]: { [errorType]: { message, payload } } }` —
 * with no renderer in it, which is why it lives here rather than in a component library.
 *
 * An arktype issue that does not belong to a single field — a rule spanning two fields, or the value
 * not being an object at all — is filed under `FORM_FIELD` rather than dropped, so it still makes
 * `isValid` return `false`. A caller that renders per-field errors should also render `vl[FORM_FIELD]`
 * somewhere the whole form can show it. `FORM_FIELD` is the string `"_form"`: a model with a real field
 * literally named `_form` would have that field's own issues and the cross-field ones overwrite each
 * other, so avoid that field name.
 *
 * @module
 */

import { Type } from "arktype"
import { flatIssues } from "./flat-issues.ts"
import { isArkErrors } from "./validate.ts"

/**
 * Issue kinds the schema itself reports.
 *
 * An application extends this with its own string constants — the type of an issue is only ever a
 * map key, so nothing has to be registered anywhere.
 */
export enum ValidationType {
  /** The value did not satisfy the model's arktype schema. */
  SCHEMA = "SCHEMA",
}

/**
 * Key an issue with no single field is reported under.
 *
 * A cross-field rule ("end date must be after start date") or a value that is not even an object
 * fails without a field path arktype can point at. Filing that under `FORM_FIELD` instead of
 * dropping it is what makes {@link isValid} treat it as an error a caller can render and act on.
 */
export const FORM_FIELD = "_form"

/** One issue on one field. */
export interface FieldIssue {
  /** Text shown next to the field. */
  message: string
  /** Optional pointer a caller can act on — typically the id of the row the value collides with. */
  payload?: number
}

/** Issues of one field, keyed by issue type. A cleared issue is either absent or `undefined`. */
export type FieldValidation = Record<string, FieldIssue | undefined>

/**
 * Issues of a whole model, keyed by field name.
 *
 * The mapped member types and autocompletes the fields of `M`, so `vl.value.name?.SCHEMA` reads
 * like the model. The index signature is what lets `validateSchema` write a dotted path reported by
 * arktype (`"address.city"`) back under its top-level field without an assertion.
 */
export type ValidationModel<M extends object> =
  & { [K in keyof M]?: FieldValidation }
  & Record<string, FieldValidation | undefined>

/**
 * Whether no field carries an issue.
 *
 * A field whose every issue type has been cleared counts as valid, which is what makes
 * `setFieldIssue(…, undefined)` an eraser rather than a new issue.
 */
export function isValid<M extends object>(vl: ValidationModel<M>): boolean {
  return Object.values(vl).every((field) => !hasIssue(field))
}

/** Set or clear one issue on one field, leaving that field's other issue types alone. */
export function setFieldIssue<M extends object>(
  vl: ValidationModel<M>,
  field: keyof M & string,
  type: string,
  message: string | undefined,
  payload?: number,
): ValidationModel<M> {
  const issue: FieldIssue | undefined = message === undefined ? undefined : { message, payload }
  const next: ValidationModel<M> = { ...vl }
  const field_ = pruned({ ...ownField(vl, field), [type]: issue })
  updateModelField(next, field, field_)
  return next
}

/**
 * The issues arktype reported for a value, keyed by the model field they belong to.
 *
 * A nested failure (`address.city`) is reported against its top-level field (`address`), because
 * that is the one a field row can render. An issue with no field at all — a cross-field rule, or
 * the value not being an object in the first place — is filed under {@link FORM_FIELD} instead of
 * being dropped, so it still makes the model invalid. Several issues on one field (or on
 * `FORM_FIELD`) are joined into one message.
 *
 * It reads the same issues `validate` puts in `errors`, one per failed constraint; each message keeps
 * its path (`"address.city must be a string"`), because the row it renders in is the top-level field.
 */
export function schemaIssues<S extends Type>(
  schema: S,
  value: unknown,
): Record<string, FieldValidation> {
  const outcome = schema(value)
  if (!isArkErrors(outcome)) return {}

  const issues = new Map<string, FieldValidation>()
  for (const issue of flatIssues(outcome)) {
    const field = issue.field ?? FORM_FIELD
    const previous = issues.get(field)?.[ValidationType.SCHEMA]?.message
    issues.set(field, {
      [ValidationType.SCHEMA]: {
        message: previous === undefined ? issue.message : `${previous} ${issue.message}`,
      },
    })
  }
  return Object.fromEntries(issues)
}

/**
 * Validate a model against its schema and fold the result into a validation model.
 *
 * Only {@link ValidationType.SCHEMA} is written: a field that now passes has that entry cleared,
 * and an application's own issue types survive untouched, so a domain check does not have to be
 * re-run to avoid being erased by the next keystroke. A field left with no issue at all is dropped,
 * as {@link setFieldIssue} drops it, so `vl.name` reads `undefined` rather than `{}`.
 */
export function validateSchema<S extends Type, M extends object>(
  schema: S,
  value: M,
  vl: ValidationModel<M>,
): ValidationModel<M> {
  const issues = schemaIssues(schema, value)
  const next: ValidationModel<M> = { ...vl }

  for (const field of new Set([...Object.keys(vl), ...Object.keys(issues)])) {
    const message = ownField(issues, field)?.[ValidationType.SCHEMA]?.message
    const current = pruned({
      ...ownField(next, field),
      [ValidationType.SCHEMA]: message === undefined ? undefined : { message },
    })
    updateModelField(next, field, current)
  }
  return next
}

/**
 * Whether two validation models carry the same issues.
 *
 * Kept separate from a reference check because `validateSchema` builds a fresh object on every
 * pass: without this, a validation effect would write its own signal in a loop. Comparison is by
 * sorted key, so it does not depend on the order fields were added in.
 */
export function sameValidation<M extends object>(
  a: ValidationModel<M>,
  b: ValidationModel<M>,
): boolean {
  const left = issueKeys(a)
  const right = issueKeys(b)
  return left.length === right.length && left.every((entry, index) => entry === right[index])
}

/** Flatten a validation model into sorted, comparable lines. */
function issueKeys<M extends object>(vl: ValidationModel<M>): string[] {
  const lines: string[] = []
  for (const field of Object.keys(vl).sort()) {
    const entry = ownField(vl, field)
    if (entry === undefined) continue
    for (const type of Object.keys(entry).sort()) {
      const issue = Object.hasOwn(entry, type) ? entry[type] : undefined
      if (issue === undefined) continue
      lines.push(`${field}\u0000${type}\u0000${issue.message}\u0000${issue.payload ?? ""}`)
    }
  }
  return lines
}

/** Read an own field's validation map without falling back to `Object.prototype`. */
function ownField<M extends object>(
  model: Readonly<Record<string, FieldValidation | undefined>> | ValidationModel<M>,
  field: string,
): FieldValidation | undefined {
  return Object.hasOwn(model, field) ? model[field] : undefined
}

/**
 * Write or delete a field's validation map as an own enumerable property without invoking
 * `Object.prototype.__proto__` on Node or Bun.
 */
function updateModelField<M extends object>(
  next: ValidationModel<M>,
  field: string,
  issues: FieldValidation,
): void {
  // A field with nothing left to report is dropped, so `vl.name` is `undefined` rather than `{}`
  // — the difference a caller sees when it asks whether a field has any issue at all.
  if (Object.keys(issues).length === 0) {
    delete next[field]
    return
  }
  Object.defineProperty(next, field, {
    value: issues,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

/** Whether a field carries at least one live issue. */
function hasIssue(field: FieldValidation | undefined): boolean {
  return field !== undefined && Object.values(field).some((issue) => issue !== undefined)
}

/** Drop the cleared entries, so a validated field holds no undefined noise. */
function pruned(field: FieldValidation): FieldValidation {
  return Object.fromEntries(Object.entries(field).filter(([, issue]) => issue !== undefined))
}
