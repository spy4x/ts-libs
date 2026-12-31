/**
 * A structured logger that writes one JSON line per call, with a time, a level, a message and
 * fields, so a log line can be found by its request id, level or any other field.
 *
 * Every line is `{ time, level, msg, ...context, ...bound fields, ...call fields }`, where a later
 * source wins a shared key. `time`, `level` and `msg` always come first and keep their values: a
 * field with one of these names is renamed to `field.time`, `field.level` or `field.msg`. Field
 * values JSON cannot hold are made safe: an `Error` becomes `{ name, message, stack, cause }` (its
 * own `toJSON()` is ignored), a `BigInt` its decimal string, a cycle `"[Circular]"`, and an
 * `undefined` field is left out. A call never throws because of its fields or its context: a
 * throwing `context()` adds no fields, a bound field whose getter throws is left out (the others
 * stay, and a `Proxy` whose keys cannot be listed binds none), and a line that still cannot be
 * serialised is written as `{ time, level, msg, logError }`. A huge field is written whole;
 * nothing is truncated.
 *
 * Web standards only, so it runs on Deno, Node, Bun and in a browser.
 *
 * @module
 */

/** How severe a line is. */
export type LogLevel = "debug" | "info" | "warn" | "error"

/** Named values added to a line. */
export type LogFields = Record<string, unknown>

/** Writes one JSON line per call; {@link Logger.child} binds fields to every line it writes. */
export interface Logger {
  /** Writes a `debug` line. */
  debug(msg: string, fields?: LogFields): void
  /** Writes an `info` line. */
  info(msg: string, fields?: LogFields): void
  /** Writes a `warn` line. */
  warn(msg: string, fields?: LogFields): void
  /** Writes an `error` line. */
  error(msg: string, fields?: LogFields): void
  /** A logger that adds `fields` to every line, after this logger's own bound fields. */
  child(fields: LogFields): Logger
}

/** Options of {@link createLogger}. */
export interface LoggerOptions {
  /** Fields bound to every line. */
  fields?: LogFields
  /** Read on every call, e.g. a request id from the request's async context. May throw. */
  context?: () => LogFields | undefined
  /** Receives each line. Default: `console.log` for debug and info, `console.error` otherwise. */
  write?: (line: string, level: LogLevel) => void
  /** The clock, in milliseconds since the epoch. Default: `Date.now`. */
  now?: () => number
}

const RESERVED = new Set(["time", "level", "msg"])

/**
 * Creates a logger that writes one JSON line per call.
 *
 * @example Bind a service name and read a request id on every call
 * ```ts
 * import { createLogger } from "@spy4x/platform/universal/logger"
 *
 * const lines: string[] = []
 * const log = createLogger({
 *   fields: { service: "api" },
 *   context: () => ({ requestId: "0193b2c4-0000-7000-8000-000000000000" }),
 *   write: (line) => lines.push(line),
 *   now: () => 0,
 * })
 * log.child({ job: "invoice" }).error("job failed", { error: new Error("db down") })
 * const line = JSON.parse(lines[0])
 * if (line.requestId === undefined || line.error.message !== "db down") throw new Error("bad line")
 * ```
 */
export function createLogger(options: LoggerOptions = {}): Logger {
  const { context, write = writeToConsole, now = Date.now } = options

  function format(level: LogLevel, msg: string, bound: LogFields, fields?: LogFields): string {
    let contextFields: LogFields | undefined
    try {
      contextFields = context?.()
    } catch {
      contextFields = undefined
    }
    const time = new Date(now()).toISOString()
    try {
      const record: LogFields = { time, level, msg }
      for (const source of [contextFields, bound, fields]) {
        for (const [key, value] of Object.entries(source ?? {})) {
          setOwn(record, RESERVED.has(key) ? `field.${key}` : key, value)
        }
      }
      return JSON.stringify(record, safeValues())
    } catch (error) {
      let logError = "the fields could not be serialised"
      try {
        if (error instanceof Error) logError = `${error.name}: ${error.message}`
      } catch {
        // A throwing name or message: the generic text stays.
      }
      return JSON.stringify({ time, level, msg, logError })
    }
  }

  function build(bound: LogFields): Logger {
    const log = (level: LogLevel) => (msg: string, fields?: LogFields) =>
      write(format(level, msg, bound, fields), level)
    return {
      debug: log("debug"),
      info: log("info"),
      warn: log("warn"),
      error: log("error"),
      child: (fields) => build({ ...bound, ...copyFields(fields) }),
    }
  }

  return build(copyFields(options.fields))
}

/** Sets an own property, also for `"__proto__"`, which `=` would turn into a prototype. */
function setOwn(target: LogFields, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

/**
 * Copies `fields` key by key, leaving out a key whose getter throws. When listing the keys throws
 * (a hostile `Proxy`), it copies none.
 */
function copyFields(fields: LogFields | undefined): LogFields {
  const copy: LogFields = {}
  try {
    for (const key of Object.keys(fields ?? {})) {
      try {
        setOwn(copy, key, fields?.[key])
      } catch {
        // A throwing getter: this key is left out.
      }
    }
  } catch {
    // Listing the keys threw: no fields are bound.
  }
  return copy
}

function writeToConsole(line: string, level: LogLevel): void {
  if (level === "warn" || level === "error") console.error(line)
  else console.log(line)
}

/**
 * A `JSON.stringify` replacer that turns an `Error` into `{ name, message, stack, cause }`
 * (ignoring its own `toJSON()`), a `BigInt` into its string and a reference back to an ancestor
 * into `"[Circular]"`.
 */
function safeValues(): (this: unknown, key: string, value: unknown) => unknown {
  // The objects on the path from the root to the value being serialised: `holders` as written
  // (an Error's replacement), `originals` as given, to spot a cycle through an Error's cause.
  const holders: unknown[] = []
  const originals: unknown[] = []
  const seen = new Set<unknown>()
  return function (this: unknown, key: string, value: unknown): unknown {
    // An Error's toJSON() has already replaced `value`: take the Error itself from its holder.
    const original = (this as LogFields)[key]
    if (original instanceof Error) value = original
    if (typeof value === "bigint") return value.toString()
    if (typeof value !== "object" || value === null) return value
    while (holders.length > 0 && holders.at(-1) !== this) {
      holders.pop()
      seen.delete(originals.pop())
    }
    if (seen.has(value)) return "[Circular]"
    const out = value instanceof Error
      ? { name: value.name, message: value.message, stack: value.stack, cause: value.cause }
      : value
    holders.push(out)
    originals.push(value)
    seen.add(value)
    return out
  }
}
