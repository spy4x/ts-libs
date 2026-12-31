import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"

import { createLogger, type LoggerOptions, type LogLevel } from "./logger.ts"

const TIME = "2026-01-02T03:04:05.000Z"

/** A logger whose lines land in `lines`, parsed, with a fixed clock. */
function capture(options: LoggerOptions = {}) {
  const raw: { line: string; level: LogLevel }[] = []
  const log = createLogger({
    now: () => Date.parse(TIME),
    write: (line, level) => raw.push({ line, level }),
    ...options,
  })
  return { log, raw, lines: () => raw.map(({ line }) => JSON.parse(line)) }
}

/** Runs `run` with `console.log` and `console.error` recorded, and puts them back afterwards. */
function withConsole(run: () => void): { log: unknown[]; error: unknown[] } {
  const seen = { log: [] as unknown[], error: [] as unknown[] }
  const { log, error } = console
  console.log = (line: unknown) => seen.log.push(line)
  console.error = (line: unknown) => seen.error.push(line)
  try {
    run()
  } finally {
    console.log = log
    console.error = error
  }
  return seen
}

describe("createLogger", () => {
  for (const level of ["debug", "info", "warn", "error"] as const) {
    const stream = level === "warn" || level === "error" ? "error" : "log"
    it(`writes a ${level} line to console.${stream} by default`, () => {
      const seen = withConsole(() => createLogger({ now: () => 0 })[level]("hi"))
      expect(seen[stream]).toEqual([
        `{"time":"1970-01-01T00:00:00.000Z","level":"${level}","msg":"hi"}`,
      ])
      expect(seen[stream === "log" ? "error" : "log"]).toEqual([])
    })
  }

  it("sends each line and its level to the given write and leaves the console alone", () => {
    let result: ReturnType<typeof capture> | undefined
    const seen = withConsole(() => {
      result = capture()
      result.log.warn("careful")
    })
    expect(seen).toEqual({ log: [], error: [] })
    expect(result?.raw).toEqual([
      { line: `{"time":"${TIME}","level":"warn","msg":"careful"}`, level: "warn" },
    ])
  })

  it("writes only time, level and msg when there are no fields", () => {
    const { log, raw } = capture()
    log.info("started")
    expect(raw[0].line).toBe(`{"time":"${TIME}","level":"info","msg":"started"}`)
  })

  it("lets call fields win over bound fields, and bound fields over context fields", () => {
    const { log, lines } = capture({
      context: () => ({ a: "context", b: "context", c: "context" }),
      fields: { b: "bound", c: "bound" },
    })
    log.info("x", { c: "call" })
    expect(lines()[0]).toEqual({
      time: TIME,
      level: "info",
      msg: "x",
      a: "context",
      b: "bound",
      c: "call",
    })
  })

  it("keeps both bound field sets in a child of a child, the inner one winning", () => {
    const { log, lines } = capture({ fields: { service: "api", who: "root" } })
    log.child({ requestId: "r1", who: "child" }).child({ job: "j1", who: "grandchild" }).info("x")
    log.info("y")
    expect(lines()).toEqual([
      {
        time: TIME,
        level: "info",
        msg: "x",
        service: "api",
        who: "grandchild",
        requestId: "r1",
        job: "j1",
      },
      { time: TIME, level: "info", msg: "y", service: "api", who: "root" },
    ])
  })

  it("keeps time, level and msg first and renames a field of that name to field.<name>", () => {
    const { log, raw } = capture({
      context: () => ({ level: "context" }),
      fields: { msg: "bound" },
    })
    log.error("real", { time: "call" })
    expect(raw[0].line).toBe(
      `{"time":"${TIME}","level":"error","msg":"real",` +
        `"field.level":"context","field.msg":"bound","field.time":"call"}`,
    )
  })

  it("writes no context fields when context returns undefined", () => {
    const { log, lines } = capture({ context: () => undefined, fields: { service: "api" } })
    log.info("x")
    expect(lines()[0]).toEqual({ time: TIME, level: "info", msg: "x", service: "api" })
  })

  it("still writes the line, without context fields, when context throws", () => {
    const { log, lines } = capture({
      context: () => {
        throw new Error("no request")
      },
    })
    log.info("x", { a: 1 })
    expect(lines()[0]).toEqual({ time: TIME, level: "info", msg: "x", a: 1 })
  })

  it("writes an Error, in a field or nested deeper, as name, message, stack and cause", () => {
    const cause = new TypeError("socket")
    const error = new Error("db down", { cause })
    const { log, lines } = capture()
    log.error("x", { error, nested: { list: [error] } })
    const expected = {
      name: "Error",
      message: "db down",
      stack: error.stack,
      cause: { name: "TypeError", message: "socket", stack: cause.stack },
    }
    expect(lines()[0].error).toEqual(expected)
    expect(lines()[0].nested).toEqual({ list: [expected] })
  })

  /** An Error whose `toJSON()` returns its extra fields, as a database driver's error does. */
  class DetailedError extends Error {
    detail = "SECRET"
    toJSON(): unknown {
      return { ...this, message: this.message }
    }
  }

  const written = (error: Error) => ({ name: "Error", message: error.message, stack: error.stack })

  it("ignores an Error's own toJSON() in a call field", () => {
    const error = new DetailedError("insert failed")
    const { log, raw, lines } = capture()
    log.error("x", { error })
    expect(lines()[0].error).toEqual(written(error))
    expect(raw[0].line).not.toContain("SECRET")
  })

  it("ignores an Error's own toJSON() when it is the cause of an Error", () => {
    const cause = new DetailedError("insert failed")
    const error = new Error("save failed", { cause })
    const { log, raw, lines } = capture()
    log.error("x", { error })
    expect(lines()[0].error).toEqual({ ...written(error), cause: written(cause) })
    expect(raw[0].line).not.toContain("SECRET")
  })

  it("ignores an Error's own toJSON() nested in an object and in an array", () => {
    const error = new DetailedError("insert failed")
    const { log, raw, lines } = capture()
    log.error("x", { nested: { error }, list: [error] })
    expect(lines()[0].nested).toEqual({ error: written(error) })
    expect(lines()[0].list).toEqual([written(error)])
    expect(raw[0].line).not.toContain("SECRET")
  })

  it("ignores an Error's own toJSON() in a bound field and in a context field", () => {
    const bound = new DetailedError("bound failed")
    const fromContext = new DetailedError("context failed")
    const { log, raw, lines } = capture({
      fields: { bound },
      context: () => ({ fromContext }),
    })
    log.error("x")
    expect(lines()[0].bound).toEqual(written(bound))
    expect(lines()[0].fromContext).toEqual(written(fromContext))
    expect(raw[0].line).not.toContain("SECRET")
  })

  for (
    const [kind, result] of [
      ["a string", "SECRET"],
      ["null", null],
      ["undefined", undefined],
      ["a BigInt", 1n],
      ["another Error", new Error("SECRET")],
    ] as const
  ) {
    it(`writes the four fields of an Error whose toJSON() returns ${kind}`, () => {
      const error = new class extends Error {
        toJSON(): unknown {
          return result
        }
      }("insert failed")
      const { log, lines } = capture()
      log.error("x", { error })
      expect(lines()[0].error).toEqual(written(error))
    })
  }

  it("writes [Circular] for the cause of an Error with toJSON() that is its own cause", () => {
    const error = new DetailedError("again")
    error.cause = error
    const { log, lines } = capture()
    log.error("x", { error })
    expect(lines()[0].error).toEqual({ ...written(error), cause: "[Circular]" })
  })

  it("writes what toJSON() returns for a value that is no Error", () => {
    const returning = (result: unknown) => ({ hidden: 1, toJSON: () => result })
    const { log, raw } = capture()
    log.info("x", {
      date: new Date(0),
      url: new URL("https://example.com/a"),
      object: returning({ shown: 2 }),
      text: returning("shown"),
      none: returning(undefined),
      list: [returning(undefined)],
    })
    expect(raw[0].line).toBe(
      `{"time":"${TIME}","level":"info","msg":"x","date":"1970-01-01T00:00:00.000Z",` +
        `"url":"https://example.com/a","object":{"shown":2},"text":"shown","list":[null]}`,
    )
  })

  it("writes the four fields of an Error that a non-Error's toJSON() returns", () => {
    const error = new Error("wrapped")
    const { log, lines } = capture()
    log.info("x", { box: { toJSON: () => error } })
    expect(lines()[0].box).toEqual(written(error))
  })

  it("writes only logError when an Error's toJSON() throws", () => {
    const error = new class extends Error {
      toJSON(): unknown {
        throw new Error("no json")
      }
    }("insert failed")
    const { log, lines } = capture()
    log.error("x", { error })
    expect(lines()).toEqual([{ time: TIME, level: "error", msg: "x", logError: "Error: no json" }])
  })

  it("writes a BigInt as its decimal string", () => {
    const { log, lines } = capture()
    log.info("x", { amount: 12345678901234567890n })
    expect(lines()[0].amount).toBe("12345678901234567890")
  })

  it("writes a cycle as [Circular], also via an Error's cause, and a shared object twice", () => {
    const loop: Record<string, unknown> = { name: "loop" }
    loop.self = loop
    const error = new Error("again")
    error.cause = error
    const shared = { v: 1 }
    const { log, lines } = capture()
    log.info("x", { loop, error, a: shared, b: shared })
    const line = lines()[0]
    expect(line.loop).toEqual({ name: "loop", self: "[Circular]" })
    expect(line.error.cause).toBe("[Circular]")
    expect([line.a, line.b]).toEqual([{ v: 1 }, { v: 1 }])
  })

  it("leaves out an undefined field", () => {
    const { log, raw } = capture({ fields: { gone: undefined } })
    log.info("x", { also: undefined })
    expect(raw[0].line).toBe(`{"time":"${TIME}","level":"info","msg":"x"}`)
  })

  it("writes exactly one line even when msg and a field contain newlines", () => {
    const { log, raw, lines } = capture()
    log.info("one\ntwo", { text: "a\r\nb" })
    expect(raw[0].line).not.toMatch(/[\n\r]/)
    expect(lines()[0]).toMatchObject({ msg: "one\ntwo", text: "a\r\nb" })
  })

  it("writes only time, level, msg and logError when the fields cannot be serialised", () => {
    let deep: Record<string, unknown> = {}
    for (let i = 0; i < 1_000_000; i++) deep = { deep }
    const { log, lines } = capture()
    log.warn("x", { deep, kept: "no" })
    expect(Object.keys(lines()[0])).toEqual(["time", "level", "msg", "logError"])
    expect(lines()[0].logError).toMatch(/^RangeError: /)
  })

  it("skips a bound field whose getter throws and keeps the others, in child and logger", () => {
    const fields = {
      a: 1,
      get bad(): number {
        throw new Error("no")
      },
      b: 2,
    }
    const { log, lines } = capture({ fields })
    log.info("x")
    log.child(fields).info("y")
    expect(lines()).toEqual([
      { time: TIME, level: "info", msg: "x", a: 1, b: 2 },
      { time: TIME, level: "info", msg: "y", a: 1, b: 2 },
    ])
  })

  it("binds no fields when listing the keys of the bound fields throws", () => {
    const hostile = new Proxy({}, {
      ownKeys() {
        throw new Error("no")
      },
    })
    const { log, lines } = capture({ fields: hostile })
    log.child(hostile).info("x")
    expect(lines()).toEqual([{ time: TIME, level: "info", msg: "x" }])
  })

  it("keeps an own __proto__ field, passed to a call, to a child or to createLogger", () => {
    const own = () => JSON.parse(`{"__proto__":{"a":1}}`)
    const { log, raw } = capture({ fields: own() })
    log.info("x", own())
    log.child(own()).info("y")
    const field = `"__proto__":{"a":1}`
    expect(raw[0].line).toBe(`{"time":"${TIME}","level":"info","msg":"x",${field}}`)
    expect(raw[1].line).toBe(`{"time":"${TIME}","level":"info","msg":"y",${field}}`)
  })

  for (const prop of ["name", "message"]) {
    it(`still writes a line when the Error that failed the fields has a throwing ${prop}`, () => {
      const error = new Error("m")
      Object.defineProperty(error, prop, {
        get() {
          throw new Error("getter")
        },
      })
      const { log, lines } = capture()
      log.info("m", {
        get v(): number {
          throw error
        },
      })
      expect(lines()).toEqual([{
        time: TIME,
        level: "info",
        msg: "m",
        logError: "the fields could not be serialised",
      }])
    })
  }
})
