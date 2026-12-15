import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { Type, type } from "arktype"
import { validate } from "./validate.ts"
import {
  FORM_FIELD,
  isValid,
  sameValidation,
  schemaIssues,
  setFieldIssue,
  validateSchema,
  type ValidationModel,
  ValidationType,
} from "./model.ts"

const personSchema = type({
  name: "1 <= string <= 10",
  age: "number",
  address: { city: "string" },
})

type Person = typeof personSchema.infer

const clean = (): ValidationModel<Person> => ({})

/**
 * A model that does not satisfy the schema.
 *
 * The cast is the point: `validateSchema` types its value as the model it validates, while the
 * whole reason it exists is to fold data that is still wrong into the model.
 */
const wrong = (model: Record<string, unknown>): Person => model as unknown as Person

/**
 * An object with arktype's public rejection shape — an array of issues with a `summary` string,
 * a `throw` method, and the `flatByPath` record {@link schemaIssues} reads — but no `ArkErrors` in
 * its prototype chain.
 *
 * Stands in for a rejection built by a second, differently-loaded copy of arktype: same shape,
 * different class identity, so `instanceof` against this module's `type.errors` fails on it even
 * though `schemaIssues` should still read it as a rejection.
 */
function foreignRejection(issues: Array<{ path: PropertyKey[]; message: string }>) {
  return Object.assign([...issues], {
    summary: issues.map((issue) => issue.message).join("\n"),
    throw: () => {
      throw new Error("ArkErrors.throw")
    },
    issues,
    flatByPath: Object.fromEntries(issues.map((issue) => [issue.path.join("."), [issue]])),
  })
}

describe("isValid", () => {
  it("accepts a model with no issues", () => {
    expect(isValid(clean())).toBe(true)
  })

  it("rejects a model whose field carries an issue", () => {
    const vl = setFieldIssue(clean(), "name", ValidationType.SCHEMA, "name must be non-empty")
    expect(isValid(vl)).toBe(false)
  })

  it("accepts a field whose issues have all been cleared", () => {
    const set = setFieldIssue(clean(), "name", ValidationType.SCHEMA, "name must be non-empty")
    const cleared = setFieldIssue(set, "name", ValidationType.SCHEMA, undefined)

    expect(isValid(cleared)).toBe(true)
    expect(cleared.name).toBeUndefined()
  })

  it("keeps one issue type when another is cleared", () => {
    const both = setFieldIssue(
      setFieldIssue(clean(), "name", ValidationType.SCHEMA, "too short"),
      "name",
      "NON_UNIQUE",
      "already in use",
    )
    const withoutSchema = setFieldIssue(both, "name", ValidationType.SCHEMA, undefined)

    expect(withoutSchema.name?.NON_UNIQUE?.message).toBe("already in use")
    expect(withoutSchema.name?.[ValidationType.SCHEMA]).toBeUndefined()
    expect(isValid(withoutSchema)).toBe(false)
  })

  it("clears one field of a multi-field model without touching the other", () => {
    const both = setFieldIssue(
      setFieldIssue(clean(), "name", ValidationType.SCHEMA, "too short"),
      "age",
      ValidationType.SCHEMA,
      "must be a number",
    )
    const withoutName = setFieldIssue(both, "name", ValidationType.SCHEMA, undefined)

    expect(withoutName.name).toBeUndefined()
    expect(withoutName.age?.[ValidationType.SCHEMA]?.message).toBe("must be a number")
    expect(isValid(withoutName)).toBe(false)
  })
})

describe("setFieldIssue", () => {
  it("carries the payload a caller navigates with", () => {
    const vl = setFieldIssue(clean(), "name", "NON_UNIQUE", "already in use", 42)
    expect(vl.name?.NON_UNIQUE?.payload).toBe(42)
  })

  it("does not mutate the model it was given", () => {
    const before = clean()
    setFieldIssue(before, "name", ValidationType.SCHEMA, "too short")

    expect(before.name).toBeUndefined()
  })

  it("preserves Object.prototype keys and __proto__ without mutating prototypes", () => {
    for (const key of ["__proto__", "toString", "constructor", "hasOwnProperty"]) {
      const vl = setFieldIssue(
        {} as ValidationModel<Record<string, unknown>>,
        key,
        ValidationType.SCHEMA,
        "bad",
      )
      expect(Object.getPrototypeOf(vl)).toBe(Object.prototype)
      expect(Object.hasOwn(vl, key)).toBe(true)
      expect(Object.keys(vl)).toEqual([key])
      expect(Object.getOwnPropertyDescriptor(vl, key)?.enumerable).toBe(true)
      expect(isValid(vl)).toBe(false)

      const both = setFieldIssue(vl, key, "NON_UNIQUE", "taken")
      expect(Object.getPrototypeOf(both)).toBe(Object.prototype)
      expect(both[key]?.[ValidationType.SCHEMA]?.message).toBe("bad")
      expect(both[key]?.NON_UNIQUE?.message).toBe("taken")

      const clearedSchema = setFieldIssue(both, key, ValidationType.SCHEMA, undefined)
      expect(isValid(clearedSchema)).toBe(false)
      expect(clearedSchema[key]?.NON_UNIQUE?.message).toBe("taken")

      const clearedAll = setFieldIssue(clearedSchema, key, "NON_UNIQUE", undefined)
      expect(Object.getPrototypeOf(clearedAll)).toBe(Object.prototype)
      expect(Object.hasOwn(clearedAll, key)).toBe(false)
      expect(Object.keys(clearedAll)).toEqual([])
      expect(isValid(clearedAll)).toBe(true)
    }
  })
})

describe("schemaIssues", () => {
  it("reports nothing for a value the schema accepts", () => {
    expect(schemaIssues(personSchema, { name: "Ada", age: 36, address: { city: "London" } }))
      .toEqual({})
  })

  it("keys an issue by the field it belongs to", () => {
    const issues = schemaIssues(personSchema, { name: "Ada", age: "old", address: { city: "L" } })

    expect(issues.age?.[ValidationType.SCHEMA]?.message).toContain("age must be a number")
  })

  it("reports a nested failure against its top-level field", () => {
    const issues = schemaIssues(personSchema, { name: "Ada", age: 36, address: { city: 5 } })

    expect(issues.address?.[ValidationType.SCHEMA]?.message).toContain("address.city")
  })

  it("joins several issues on one field into one message", () => {
    const issues = schemaIssues(personSchema, { name: "", age: 36, address: { city: "L" } })

    expect(issues.name?.[ValidationType.SCHEMA]?.message).toContain("name must be non-empty")
  })

  it("describes a failed intersection with the same issues validate reports", () => {
    const codeSchema = type({ code: "string.alpha & /^a/" })
    const value = { code: "1" }
    const { error } = validate(codeSchema, value)
    if (error === null) throw new Error("expected a validation error")

    const reported = error.errors.code ?? []
    expect(reported).toHaveLength(2)
    expect(schemaIssues(codeSchema, value).code?.[ValidationType.SCHEMA]?.message).toBe(
      reported.map((issue) => `${issue.path} ${issue.message}`).join(" "),
    )
  })

  it("reports every failing field of a multi-field model", () => {
    const issues = schemaIssues(personSchema, { name: "", age: "old", address: { city: "L" } })

    expect(Object.keys(issues).sort()).toEqual(["age", "name"])
  })

  it("keeps a cross-field rule under FORM_FIELD instead of dropping it", () => {
    const pairSchema = type({ start: "string", end: "string" }).narrow(
      (v, ctx) => v.start < v.end || ctx.mustBe("start before end"),
    )
    const issues = schemaIssues(pairSchema, { start: "2024-02-01", end: "2024-01-01" })

    expect(issues[FORM_FIELD]?.[ValidationType.SCHEMA]?.message).toContain("start before end")
  })

  it("keeps a non-object value under FORM_FIELD instead of dropping it", () => {
    const issues = schemaIssues(personSchema, "oops")

    expect(issues[FORM_FIELD]?.[ValidationType.SCHEMA]?.message).toBeTruthy()
    expect(isValid(issues as ValidationModel<Person>)).toBe(false)
  })

  it("preserves Object.prototype keys and __proto__ without mutating prototypes", () => {
    const protoKeysSchema = type({
      toString: "number > 5 & number % 2",
      constructor: "string",
      hasOwnProperty: "number",
    })
    const protoKeyIssues = schemaIssues(
      protoKeysSchema,
      JSON.parse(`{"toString":3,"constructor":1,"hasOwnProperty":"x"}`),
    )
    expect(Object.getPrototypeOf(protoKeyIssues)).toBe(Object.prototype)
    expect(Object.keys(protoKeyIssues).sort()).toEqual([
      "constructor",
      "hasOwnProperty",
      "toString",
    ])
    expect(isValid(protoKeyIssues)).toBe(false)

    const flatProto = schemaIssues(
      type({ "[string]": "number" }),
      JSON.parse(`{"__proto__":"bad"}`),
    )
    expect(Object.getPrototypeOf(flatProto)).toBe(Object.prototype)
    expect(Object.hasOwn(flatProto, "__proto__")).toBe(true)
    expect(Object.keys(flatProto)).toEqual(["__proto__"])
    expect(isValid(flatProto)).toBe(false)

    const nestedProto = schemaIssues(
      type({ "[string]": { x: "number", y: "number" } }),
      JSON.parse(`{"__proto__":{"x":"bad","y":"bad"}}`),
    )
    expect(Object.getPrototypeOf(nestedProto)).toBe(Object.prototype)
    expect(Object.hasOwn(nestedProto, "__proto__")).toBe(true)
    expect(Object.keys(nestedProto)).toEqual(["__proto__"])
    const protoKey = "__proto__"
    expect(nestedProto[protoKey]?.[ValidationType.SCHEMA]?.message).toContain("__proto__.x")
    expect(nestedProto[protoKey]?.[ValidationType.SCHEMA]?.message).toContain("__proto__.y")
    expect(isValid(nestedProto)).toBe(false)
  })
})

describe("validateSchema", () => {
  it("clears the issue of a field that now passes", () => {
    const invalid = validateSchema(
      personSchema,
      { name: "", age: 36, address: { city: "L" } },
      clean(),
    )
    expect(isValid(invalid)).toBe(false)

    const fixed = validateSchema(
      personSchema,
      { name: "Ada", age: 36, address: { city: "L" } },
      invalid,
    )
    expect(isValid(fixed)).toBe(true)
  })

  it("leaves an application's own issue types alone", () => {
    const withDomainIssue = setFieldIssue(clean(), "name", "NON_UNIQUE", "already in use")
    const validated = validateSchema(
      personSchema,
      { name: "Ada", age: 36, address: { city: "L" } },
      withDomainIssue,
    )

    expect(validated.name?.NON_UNIQUE?.message).toBe("already in use")
    expect(validated.name?.[ValidationType.SCHEMA]).toBeUndefined()
  })

  it("drops a field that is left with no issue, rather than leaving an empty record", () => {
    const invalid = validateSchema(
      personSchema,
      wrong({ name: "", age: "old", address: { city: "L" } }),
      clean(),
    )
    expect(invalid.name?.[ValidationType.SCHEMA]?.message).toContain("name must be non-empty")
    expect(invalid.age?.[ValidationType.SCHEMA]?.message).toContain("age must be a number")

    const partial = validateSchema(
      personSchema,
      wrong({ name: "Ada", age: "old", address: { city: "L" } }),
      invalid,
    )

    // Like `setFieldIssue`, a field whose only issue was cleared is gone, not `{}`.
    expect(partial.name).toBeUndefined()
    expect("name" in partial).toBe(false)
    expect(partial.age?.[ValidationType.SCHEMA]?.message).toContain("age must be a number")
    expect(isValid(partial)).toBe(false)
  })

  it("makes the model invalid when a cross-field rule fails", () => {
    const pairSchema = type({ start: "string", end: "string" }).narrow(
      (v, ctx) => v.start < v.end || ctx.mustBe("start before end"),
    )
    const invalid = validateSchema(
      pairSchema,
      { start: "2024-02-01", end: "2024-01-01" },
      {},
    )

    expect(isValid(invalid)).toBe(false)
    expect(invalid[FORM_FIELD]?.[ValidationType.SCHEMA]?.message).toContain("start before end")
  })

  it("still reports issues when the schema rejects with a shape that fails instanceof", () => {
    // A rejection built by a differently-loaded copy of arktype is not `instanceof` this module's
    // `type.errors`, so this drives the same `schemaIssues` call `validateSchema` makes with a
    // stand-in for that case — see `foreignRejection` above.
    const foreign = foreignRejection([{ path: ["age"], message: "age must be a number" }])
    const fakeSchema = ((_value: unknown) => foreign) as unknown as Type

    const invalid = validateSchema(fakeSchema, { name: "Ada", age: "old" }, {})

    expect(isValid(invalid)).toBe(false)
    expect(invalid.age?.[ValidationType.SCHEMA]?.message).toContain("age must be a number")
  })

  it("marks nested __proto__.x and Object.prototype key failures invalid", () => {
    const nestedSchema = type({ "[string]": { x: "number" } })
    const invalid = validateSchema(nestedSchema, JSON.parse(`{"__proto__":{"x":"bad"}}`), {})

    expect(Object.getPrototypeOf(invalid)).toBe(Object.prototype)
    expect(Object.hasOwn(invalid, "__proto__")).toBe(true)
    expect(Object.keys(invalid)).toEqual(["__proto__"])
    expect(isValid(invalid)).toBe(false)

    const cleared = validateSchema(nestedSchema, JSON.parse(`{"__proto__":{"x":1}}`), invalid)
    expect(Object.getPrototypeOf(cleared)).toBe(Object.prototype)
    expect(Object.hasOwn(cleared, "__proto__")).toBe(false)
    expect(isValid(cleared)).toBe(true)

    const withDomain = setFieldIssue(invalid, "__proto__", "NON_UNIQUE", "taken")
    const keptDomain = validateSchema(
      nestedSchema,
      JSON.parse(`{"__proto__":{"x":1}}`),
      withDomain,
    )
    expect(Object.getPrototypeOf(keptDomain)).toBe(Object.prototype)
    expect(Object.hasOwn(keptDomain, "__proto__")).toBe(true)
    expect(keptDomain["__proto__"]?.[ValidationType.SCHEMA]).toBeUndefined()
    expect(keptDomain["__proto__"]?.NON_UNIQUE?.message).toBe("taken")
    expect(isValid(keptDomain)).toBe(false)

    const protoKeysSchema = type({
      toString: "number",
      constructor: "number",
      hasOwnProperty: "number",
    })
    const keyInvalid = validateSchema(
      protoKeysSchema,
      JSON.parse(`{"toString":"x","constructor":"x","hasOwnProperty":"x"}`),
      {},
    )
    expect(Object.keys(keyInvalid).sort()).toEqual([
      "constructor",
      "hasOwnProperty",
      "toString",
    ])
    expect(isValid(keyInvalid)).toBe(false)
  })
})

describe("sameValidation", () => {
  it("compares by issue, not by object identity", () => {
    const a = setFieldIssue(clean(), "name", ValidationType.SCHEMA, "too short")
    const b = setFieldIssue(clean(), "name", ValidationType.SCHEMA, "too short")

    expect(sameValidation(a, b)).toBe(true)
  })

  it("ignores the order the fields were added in", () => {
    const a = setFieldIssue(
      setFieldIssue(clean(), "name", "NON_UNIQUE", "x"),
      "age",
      "NON_UNIQUE",
      "y",
    )
    const b = setFieldIssue(
      setFieldIssue(clean(), "age", "NON_UNIQUE", "y"),
      "name",
      "NON_UNIQUE",
      "x",
    )

    expect(sameValidation(a, b)).toBe(true)
  })

  it("separates an empty model from one with an issue", () => {
    expect(sameValidation(clean(), setFieldIssue(clean(), "age", "NON_UNIQUE", "y"))).toBe(false)
  })

  it("separates two models whose payloads differ", () => {
    const a = setFieldIssue(clean(), "name", "NON_UNIQUE", "already in use", 1)
    const b = setFieldIssue(clean(), "name", "NON_UNIQUE", "already in use", 2)

    expect(sameValidation(a, b)).toBe(false)
  })

  it("compares models containing __proto__ and Object.prototype keys", () => {
    const a = setFieldIssue(
      setFieldIssue({} as ValidationModel<Record<string, unknown>>, "__proto__", "SCHEMA", "bad"),
      "toString",
      "SCHEMA",
      "bad",
    )
    const b = setFieldIssue(
      setFieldIssue({} as ValidationModel<Record<string, unknown>>, "toString", "SCHEMA", "bad"),
      "__proto__",
      "SCHEMA",
      "bad",
    )
    expect(sameValidation(a, b)).toBe(true)
  })
})
