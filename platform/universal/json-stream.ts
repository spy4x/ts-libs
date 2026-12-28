/**
 * Reading a large JSON document one item at a time, in bounded memory, from a stream of bytes a
 * stranger may have crafted.
 *
 * The caller says which objects and lists to walk. Everything else is cut out of the stream byte by
 * byte and handed to `JSON.parse`, one value at a time, so only that value, one chunk and the keys
 * of the open walked objects are held.
 * Import it from `@spy4x/platform/universal/json-stream`.
 *
 * @module
 */

/** How {@link readJsonStream} walks a document, and its limits. */
export interface JsonStreamOptions {
  /**
   * Whether the object or list at `path` is walked instead of parsed whole. `[]` is the root.
   * Each walked level keeps its keys in memory, so do not accept a path of any depth.
   */
  walk: (path: readonly string[]) => boolean
  /**
   * The most bytes one parsed value (or one key) may take. The keys of one walked object, which
   * are kept to find a repeated one, may not take more together either.
   */
  maxValueBytes: number
  /** The most keys one walked object may have. Default 1000. */
  maxKeys?: number
  /** What follows the root: `refuse` allows only white space, `ignore` stops reading there. */
  trailing?: "refuse" | "ignore"
}

/** One step through the document. `path` holds the object keys leading to it, `[]` at the root. */
export type JsonStreamEvent =
  /** A walked object or list begins. `offset` is the stream's byte offset of its `{` or `[`. */
  | { kind: "open"; path: readonly string[]; container: "object" | "list"; offset: number }
  /** A value that is not walked. */
  | { kind: "value"; path: readonly string[]; value: unknown }
  /** One item of the walked list at `path`, `index` from 0, `bytes` long in the source. */
  | { kind: "item"; path: readonly string[]; index: number; value: unknown; bytes: number }

const MESSAGES: Record<JsonStreamError["code"], string> = {
  syntax: "The document is not valid JSON",
  too_large: "A value or an object's keys are over the size limit",
  duplicate_key: "An object repeats a key",
  too_many_keys: "An object has too many keys",
}

/** Why {@link readJsonStream} refused a document. The message never quotes the document. */
export class JsonStreamError extends Error {
  /** What was wrong. */
  readonly code: "syntax" | "too_large" | "duplicate_key" | "too_many_keys"
  /** The keys leading to where it was wrong. */
  readonly path: readonly string[]

  /** A refusal of the document for `code` at `path`. */
  constructor(code: JsonStreamError["code"], path: readonly string[]) {
    super(MESSAGES[code])
    this.name = "JsonStreamError"
    this.code = code
    this.path = path
  }
}

const QUOTE = 0x22
const COMMA = 0x2c
const COLON = 0x3a
const OPEN_LIST = 0x5b
const BACKSLASH = 0x5c
const CLOSE_LIST = 0x5d
const OPEN_OBJECT = 0x7b
const CLOSE_OBJECT = 0x7d

const isSpace = (byte: number): boolean =>
  byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d

// `ignoreBOM` keeps a byte order mark in the text, so `JSON.parse` refuses one inside the document.
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

function parse(bytes: Uint8Array, path: readonly string[]): unknown {
  try {
    return JSON.parse(decoder.decode(bytes))
  } catch {
    // Any throw: bad UTF-8, bad JSON, or an engine's RangeError on very deep nesting.
    throw new JsonStreamError("syntax", path)
  }
}

/**
 * The events of one JSON document read from `chunks`: each walked container as it opens, each item
 * of a walked list, and each other value whole. Throws {@link JsonStreamError}; events yielded
 * before the error came from a document that is not valid, so undo what they caused.
 *
 * To read a list again, pass the bytes from its `offset` with `trailing: "ignore"` and a `walk`
 * that accepts only `[]`.
 *
 * @example
 * ```ts
 * import { readJsonStream } from "@spy4x/platform/universal/json-stream"
 *
 * const file = new Blob([`{"version":1,"rows":[{"id":1},{"id":2}]}`])
 * const events = readJsonStream(file.stream(), {
 *   walk: (path) => path.length === 0 || path[0] === "rows",
 *   maxValueBytes: 64 * 1024,
 * })
 * for await (const event of events) {
 *   if (event.kind === "item") console.log(event.index, event.value)
 * }
 * ```
 */
export async function* readJsonStream(
  chunks: AsyncIterable<Uint8Array>,
  options: JsonStreamOptions,
): AsyncGenerator<JsonStreamEvent> {
  const { walk, maxValueBytes, maxKeys = 1000, trailing = "refuse" } = options
  const iterator = chunks[Symbol.asyncIterator]()
  let open = true
  let chunk: Uint8Array = new Uint8Array(0)
  let pos = 0
  /** The stream offset of `chunk[0]`. */
  let base = 0

  /** Makes `chunk[pos]` the next byte; false at the end of the stream. */
  async function fill(): Promise<boolean> {
    while (pos === chunk.length) {
      if (!open) return false
      const next = await iterator.next()
      if (next.done) open = false
      else {
        base += chunk.length
        chunk = next.value
        pos = 0
      }
    }
    return true
  }

  /** The next byte that is not white space, left unread; -1 at the end of the stream. */
  async function peek(): Promise<number> {
    while (await fill()) {
      if (!isSpace(chunk[pos])) return chunk[pos]
      pos++
    }
    return -1
  }

  /**
   * The bytes of the value that starts here. It only finds where the value ends, and `parse` then
   * judges it. The result may view `chunk`, so parse it before reading further.
   */
  async function take(path: readonly string[]): Promise<Uint8Array> {
    const first = chunk[pos]
    // A number or a word ends before the next delimiter, anything else with its closing byte.
    const bare = first !== QUOTE && first !== OPEN_OBJECT && first !== OPEN_LIST
    let depth = 0
    let quoted = false
    let escaped = false
    let held = new Uint8Array(0)
    let size = 0
    let done = false
    while (true) {
      let end = pos
      while (!done && end < chunk.length) {
        const byte = chunk[end]
        if (bare) {
          done = isSpace(byte) || byte === COMMA || byte === CLOSE_LIST || byte === CLOSE_OBJECT
          if (!done) end++
          continue
        }
        end++
        if (escaped) escaped = false
        else if (quoted) {
          if (byte === BACKSLASH) escaped = true
          else if (byte === QUOTE) {
            quoted = false
            done = depth === 0
          }
        } else if (byte === QUOTE) quoted = true
        else if (byte === OPEN_OBJECT || byte === OPEN_LIST) depth++
        else if (byte === CLOSE_OBJECT || byte === CLOSE_LIST) done = --depth === 0
      }
      const part = chunk.subarray(pos, end)
      pos = end
      const total = size + part.length
      // Checked before the next chunk is asked for, so an endless value cannot pile up.
      if (total > maxValueBytes) throw new JsonStreamError("too_large", path)
      if (done && size === 0) return part
      // The value crosses chunks: copy, doubling the room so that small chunks stay linear.
      if (total > held.length) {
        const grown = new Uint8Array(total * 2)
        grown.set(held.subarray(0, size))
        held = grown
      }
      held.set(part, size)
      size = total
      if (done || !(await fill())) return held.subarray(0, size)
    }
  }

  async function* value(path: readonly string[]): AsyncGenerator<JsonStreamEvent> {
    const first = await peek()
    if ((first !== OPEN_OBJECT && first !== OPEN_LIST) || !walk(path)) {
      yield { kind: "value", path, value: parse(await take(path), path) }
      return
    }
    const list = first === OPEN_LIST
    yield { kind: "open", path, container: list ? "list" : "object", offset: base + pos }
    pos++
    const close = list ? CLOSE_LIST : CLOSE_OBJECT
    const keys = new Set<string>()
    let keyBytes = 0
    for (let index = 0;; index++) {
      let next = await peek()
      if (next === close) break
      if (index > 0) {
        if (next !== COMMA) throw new JsonStreamError("syntax", path)
        pos++
        next = await peek()
      }
      if (list) {
        const bytes = await take(path)
        yield { kind: "item", path, index, value: parse(bytes, path), bytes: bytes.length }
        continue
      }
      if (next !== QUOTE) throw new JsonStreamError("syntax", path)
      const bytes = await take(path)
      const key = parse(bytes, path) as string
      if (keys.has(key)) throw new JsonStreamError("duplicate_key", [...path, key])
      if (keys.size === maxKeys) throw new JsonStreamError("too_many_keys", path)
      keyBytes += bytes.length
      if (keyBytes > maxValueBytes) throw new JsonStreamError("too_large", path)
      keys.add(key)
      if (await peek() !== COLON) throw new JsonStreamError("syntax", path)
      pos++
      yield* value([...path, key])
    }
    pos++
  }

  try {
    // A UTF-8 byte order mark before the root is allowed, and counts towards offsets.
    if (await fill() && chunk[pos] === 0xef) {
      pos++
      for (const byte of [0xbb, 0xbf]) {
        if (!(await fill()) || chunk[pos++] !== byte) throw new JsonStreamError("syntax", [])
      }
    }
    yield* value([])
    if (trailing === "refuse" && await peek() !== -1) throw new JsonStreamError("syntax", [])
  } finally {
    // Stops the source when the consumer stops early or the document is refused.
    if (open) await iterator.return?.()
  }
}
