import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { type ArkErrors, type } from "arktype"
import { FORM_FIELD } from "./model.ts"
import { REDACTED_ISSUES_MAX, REDACTED_SEGMENT_MAX, redactIssues } from "./redact.ts"

function rejection(schema: { (value: unknown): unknown }, value: unknown): ArkErrors {
  const outcome = schema(value)
  if (!(outcome instanceof type.errors)) throw new Error("the schema accepted the value")
  return outcome
}

describe("redactIssues", () => {
  it("says a rejected literal's length instead of the value", () => {
    const { summary, errors } = redactIssues(
      rejection(type({ pw: "'a' | 'b'" }), { pw: "hunter2" }),
    )
    expect(summary).toBe(`pw must be "a" or "b" (was 7 characters)`)
    expect(errors).toEqual({
      pw: [{ code: "union", path: "pw", message: `must be "a" or "b" (was 7 characters)` }],
    })
  })

  it("keeps arktype's type, length and missing wording", () => {
    const schema = type({ a: "string", b: "string >= 10", c: "number" })
    expect(redactIssues(rejection(schema, { a: 1, b: "hunter2" })).summary).toBe(
      [
        "a must be a string (was a number)",
        "b must be at least length 10 (was 7)",
        "c must be a number (was missing)",
      ].join("\n"),
    )
  })

  it("leaves out a rejected number, pattern match or custom narrow's value", () => {
    const schema = type({
      pin: "1234",
      email: "string.email",
      word: type("string").narrow((_, ctx) => ctx.mustBe("nice")),
    })
    const { summary } = redactIssues(
      rejection(schema, { pin: 987654, email: "hunter2", word: "secretive" }),
    )
    expect(summary).toBe(
      [
        "email must be an email address (was 7 characters)",
        "pin must be 1234 (was a number)",
        "word must be nice (was 9 characters)",
      ].join("\n"),
    )
    for (const input of ["987654", "hunter2", "secretive"]) expect(summary).not.toContain(input)
  })

  it("names each branch of a union that failed at different paths", () => {
    const schema = type({ pw: "string" }).or({ q: "number" })
    expect(redactIssues(rejection(schema, { pw: 3, q: "hunter2" })).summary).toBe(
      "pw must be a string (was a number) or q must be a number (was a string)",
    )
  })

  it("says a string for a discriminant whose parent arktype reports as the data", () => {
    const schema = type({ kind: "'x'", a: "string" }).or({ kind: "'y'", b: "number" })
    expect(redactIssues(rejection(schema, { kind: "hunter2" })).summary).toBe(
      `kind must be "x" or "y" (was a string)`,
    )
  })

  it("cuts a key the sender chose to the segment limit", () => {
    const key = `secret${"k".repeat(100)}`
    const { summary, errors } = redactIssues(
      rejection(type({ "+": "reject", pw: "string" }), { pw: "x", [key]: 1 }),
    )
    const shown = `${key.slice(0, REDACTED_SEGMENT_MAX)}…`
    expect(summary).toBe(`${shown} must be removed`)
    expect(Object.keys(errors)).toEqual([shown])
  })

  it("never cuts a key through a surrogate pair", () => {
    const key = `${"k".repeat(REDACTED_SEGMENT_MAX - 1)}😀tail`
    const { summary } = redactIssues(rejection(type({ "[string]": "number" }), { [key]: "x" }))
    expect(summary).toBe(
      `["${"k".repeat(REDACTED_SEGMENT_MAX - 1)}…"] must be a number (was a string)`,
    )
  })

  it("lists at most the issue limit and counts the rest", () => {
    const input = Object.fromEntries(
      Array.from({ length: REDACTED_ISSUES_MAX + 5 }, (_, i) => [`k${i}`, 1]),
    )
    const { summary, errors } = redactIssues(rejection(type({ "+": "reject" }), input))
    const lines = summary.split("\n")
    expect(lines).toHaveLength(REDACTED_ISSUES_MAX + 1)
    expect(lines.at(-1)).toBe("and 5 more")
    expect(Object.keys(errors)).toHaveLength(REDACTED_ISSUES_MAX)
  })

  it("keys the field codes like the errors, with the sender's key cut", () => {
    const key = "SECRET".repeat(200)
    const { errors, fields } = redactIssues(
      rejection(type({ "[string]": "number" }), { [key]: "x" }),
    )
    expect(Object.keys(fields)).toEqual(Object.keys(errors))
    expect(Object.keys(fields).every((name) => name.length <= REDACTED_SEGMENT_MAX + 1)).toBe(true)
    expect(Object.values(fields)).toEqual([{ code: "domain" }])
  })

  it("lists at most the issue limit of field codes", () => {
    const input = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`k${i}`, "x"]))
    const { fields } = redactIssues(rejection(type({ "[string]": "number" }), input))
    expect(Object.keys(fields)).toHaveLength(REDACTED_ISSUES_MAX)
  })

  it("gives the first issue of a path its code and rule, as fieldErrors does", () => {
    const schema = type({ title: "string <= 3", tag: "string" })
    expect(redactIssues(rejection(schema, { title: "long" })).fields).toEqual({
      title: { code: "maxLength", values: { rule: 3 } },
      tag: { code: "required" },
    })
  })

  it("files an issue with no path under the form key and keeps a message-only rejection", () => {
    expect(redactIssues(rejection(type("string"), 1)).errors).toEqual({
      [FORM_FIELD]: [{ code: "domain", path: "", message: "must be a string (was a number)" }],
    })
    const own = type("string").narrow((_, ctx) => ctx.reject({ message: "Pick another word" }))
    expect(redactIssues(rejection(own, "x")).summary).toBe("Pick another word")
  })

  it("handles Object.prototype property names without throwing TypeError", () => {
    const schema = type({
      toString: "number > 5 & number % 2",
      constructor: "string",
      hasOwnProperty: "number",
    })
    const input = JSON.parse(`{"toString":3,"constructor":1,"hasOwnProperty":"x"}`)
    const { errors, fields } = redactIssues(rejection(schema, input))

    expect(Object.getPrototypeOf(errors)).toBe(Object.prototype)
    expect(Object.getPrototypeOf(fields)).toBe(Object.prototype)
    expect(Object.keys(errors).sort()).toEqual(["constructor", "hasOwnProperty", "toString"])
    expect(Object.keys(fields).sort()).toEqual(["constructor", "hasOwnProperty", "toString"])
    const getErr = (key: string) => errors[key]
    expect(getErr("toString")?.map((issue) => issue.code)).toEqual(["divisor", "min"])
    expect(getErr("constructor")?.[0]?.code).toBe("domain")
    expect(getErr("hasOwnProperty")?.[0]?.code).toBe("domain")
  })

  it("preserves __proto__ as an own enumerable key without mutating prototypes", () => {
    const flat = redactIssues(
      rejection(type({ "[string]": "number" }), JSON.parse(`{"__proto__":"bad"}`)),
    )
    expect(flat.summary).toBe("__proto__ must be a number (was a string)")
    expect(Object.getPrototypeOf(flat.errors)).toBe(Object.prototype)
    expect(Object.getPrototypeOf(flat.fields)).toBe(Object.prototype)
    expect(Object.hasOwn(flat.errors, "__proto__")).toBe(true)
    expect(Object.hasOwn(flat.fields, "__proto__")).toBe(true)
    expect(Object.keys(flat.errors)).toEqual(["__proto__"])
    expect(Object.keys(flat.fields)).toEqual(["__proto__"])
    const protoKey = "__proto__"
    expect(flat.fields[protoKey]).toEqual({ code: "domain" })

    const nested = redactIssues(
      rejection(type({ "[string]": { x: "number" } }), JSON.parse(`{"__proto__":{"x":"bad"}}`)),
    )
    expect(nested.summary).toBe("__proto__.x must be a number (was a string)")
    expect(Object.getPrototypeOf(nested.errors)).toBe(Object.prototype)
    expect(Object.getPrototypeOf(nested.fields)).toBe(Object.prototype)
    expect(Object.keys(nested.errors)).toEqual(["__proto__.x"])
    expect(Object.keys(nested.fields)).toEqual(["__proto__.x"])
  })
})
