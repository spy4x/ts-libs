import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import {
  JsonStreamError,
  type JsonStreamEvent,
  type JsonStreamOptions,
  readJsonStream,
} from "./json-stream.ts"

const encode = (text: string): Uint8Array => new TextEncoder().encode(text)

/** `bytes` cut into chunks of `size`, with `pulled` counting the chunks asked for. */
function source(bytes: Uint8Array | string, size = Infinity) {
  const data = typeof bytes === "string" ? encode(bytes) : bytes
  const state = { pulled: 0, closed: false }
  async function* chunks(): AsyncGenerator<Uint8Array> {
    try {
      for (let at = 0; at < data.length; at += size) {
        state.pulled++
        yield data.subarray(at, at + size)
      }
    } finally {
      state.closed = true
    }
  }
  return { state, chunks: chunks() }
}

/** A source that never ends: `head`, then `repeat` for ever. */
function endless(head: string, repeat: string) {
  const state = { pulled: 0, closed: false }
  async function* chunks(): AsyncGenerator<Uint8Array> {
    try {
      state.pulled++
      yield encode(head)
      // A ceiling, so that a reader without its limit fails the test instead of hanging it.
      while (state.pulled < 1000) {
        state.pulled++
        yield encode(repeat)
      }
      throw new Error("the reader pulled 1000 chunks")
    } finally {
      state.closed = true
    }
  }
  return { state, chunks: chunks() }
}

const options: JsonStreamOptions = {
  walk: (path) => path.length === 0 || path[0] === "data",
  maxValueBytes: 1000,
}

async function collect(
  chunks: AsyncIterable<Uint8Array>,
  extra: Partial<JsonStreamOptions> = {},
): Promise<JsonStreamEvent[]> {
  return await Array.fromAsync(readJsonStream(chunks, { ...options, ...extra }))
}

/** The document the events describe, to compare with `JSON.parse` of the same text. */
function rebuild(events: JsonStreamEvent[]): unknown {
  const root: Record<string, unknown> = {}
  const set = (path: readonly string[], value: unknown) => {
    let parent = root
    const keys = ["root", ...path]
    for (const key of keys.slice(0, -1)) parent = parent[key] as Record<string, unknown>
    parent[keys.at(-1)!] = value
  }
  const lists = new Map<string, unknown[]>()
  for (const event of events) {
    if (event.kind === "value") set(event.path, event.value)
    else if (event.kind === "open") {
      const value = event.container === "list" ? [] : {}
      if (Array.isArray(value)) lists.set(event.path.join("/"), value)
      set(event.path, value)
    } else {
      const list = lists.get(event.path.join("/"))!
      expect(event.index).toBe(list.length)
      list.push(event.value)
    }
  }
  return root.root
}

async function failure(
  chunks: AsyncIterable<Uint8Array>,
  extra: Partial<JsonStreamOptions> = {},
): Promise<JsonStreamError> {
  try {
    await collect(chunks, extra)
  } catch (error) {
    if (error instanceof JsonStreamError) return error
    throw error
  }
  throw new Error("the document was accepted")
}

const DOCUMENT = ` {
  "name": "Ёжик 🦔 \\ud83e\\udd94 \\"q\\" \\\\",
  "version": -1.5e+3,
  "flags": [true, false, null, {"deep": [["]}"]]}],
  "data": {
    "empty": [], "none": {}, "scalar": 0,
    "rows": [ {"t": "[{\\\\\\"]", "n": 2E-2} , "x,y]", 12 , [], {} ],
    "ключ\\n": [1]
  }
} \n`

describe("readJsonStream", () => {
  it("gives the values of JSON.parse wherever the bytes are split", async () => {
    const bytes = encode(DOCUMENT)
    const expected = JSON.parse(DOCUMENT)
    const two = async function* (split: number) {
      yield bytes.subarray(0, split)
      yield bytes.subarray(split)
    }
    for (let split = 0; split <= bytes.length; split++) {
      expect(rebuild(await collect(two(split)))).toEqual(expected)
    }
    expect(rebuild(await collect(source(bytes, 1).chunks))).toEqual(expected)
  })

  it("keeps a value whole when the source reuses its buffer for every chunk", async () => {
    const bytes = encode(DOCUMENT)
    async function* reused() {
      const buffer = new Uint8Array(3)
      for (let at = 0; at < bytes.length; at += 3) {
        const part = bytes.subarray(at, at + 3)
        buffer.set(part)
        yield buffer.subarray(0, part.length)
      }
    }
    expect(rebuild(await collect(reused()))).toEqual(JSON.parse(DOCUMENT))
  })

  it("parses an unwalked root and a scalar on a walked path whole", async () => {
    for (const text of [`[1,{"a":2}]`, `"x"`, `42`, `null`]) {
      expect(await collect(source(text, 1).chunks, { walk: () => false }))
        .toEqual([{ kind: "value", path: [], value: JSON.parse(text) }])
    }
    expect(await collect(source(`7`).chunks))
      .toEqual([{ kind: "value", path: [], value: 7 }])
  })

  it("reports each item's byte length and each container's byte offset", async () => {
    const events = await collect(source(`\uFEFF{"data": {"é": [ "é" , 10]}}`, 1).chunks)
    expect(events).toEqual([
      { kind: "open", path: [], container: "object", offset: 3 },
      { kind: "open", path: ["data"], container: "object", offset: 12 },
      { kind: "open", path: ["data", "é"], container: "list", offset: 19 },
      { kind: "item", path: ["data", "é"], index: 0, value: "é", bytes: 4 },
      { kind: "item", path: ["data", "é"], index: 1, value: 10, bytes: 2 },
    ])
  })

  it("reads a list again from its saved offset", async () => {
    const bytes = encode(`{"data":{"ü":0,"rows":[1,[2],"3"]},"after":true}`)
    const open = (await collect(source(bytes).chunks))
      .find((event) => event.kind === "open" && event.path[1] === "rows")
    if (open?.kind !== "open") throw new Error("no list")
    const events = await collect(source(bytes.subarray(open.offset), 1).chunks, {
      walk: (path) => path.length === 0,
      trailing: "ignore",
    })
    expect(events.flatMap((event) => event.kind === "item" ? [event.value] : []))
      .toEqual([1, [2], "3"])
  })

  it("refuses malformed input as syntax", async () => {
    const bad = [
      "",
      "  ",
      "{",
      "[",
      "[1",
      "[1,",
      `"abc`,
      `{"a"`,
      `{"a":`,
      `{"a":1`,
      "[1,]",
      "[,1]",
      `{"a":1,}`,
      `{,"a":1}`,
      `{"a" 1}`,
      `{"a":}`,
      `{a:1}`,
      `{1:1}`,
      "[1 2]",
      `{"a":1 "b":2}`,
      "[1}",
      `{"a":1]`,
      `{"data":[1}}`,
      "[[1}]",
      "[1]]",
      "{} {}",
      "1 2",
      "01",
      "tru",
      `["\t"]`,
      "[\uFEFF1]",
      "\uFEFF\uFEFF[]",
      "[".repeat(400) + "1",
    ]
    const invalidUtf8 = [[0x22, 0xff, 0x22], [0x5b, 0x22, 0xc3, 0x22, 0x5d], [0xef, 0xbb]]
    for (const input of [...bad.map(encode), ...invalidUtf8.map((b) => new Uint8Array(b))]) {
      for (const walk of [options.walk, () => false]) {
        const error = await failure(source(input, 1).chunks, { walk })
        expect([new TextDecoder().decode(input), error.code])
          .toEqual([new TextDecoder().decode(input), "syntax"])
      }
    }
  })

  it("names where it failed by path, without file content in the message", async () => {
    const error = await failure(source(`{"data":{"secret-key":[1,oops]}}`).chunks)
    expect(error.path).toEqual(["data", "secret-key"])
    expect(error.message).not.toMatch(/secret|oops/)
  })

  it("refuses a key repeated in a walked object, however it is escaped", async () => {
    const error = await failure(source(`{"data":{"a":1,"\\u0061":2}}`).chunks)
    expect(error.code).toBe("duplicate_key")
    expect(error.path).toEqual(["data", "a"])
  })

  it("treats __proto__ as an ordinary key", async () => {
    const events = await collect(source(`{"__proto__":1,"constructor":2}`).chunks)
    expect(events.map((event) => event.path)).toEqual([[], ["__proto__"], ["constructor"]])
    expect((await failure(source(`{"__proto__":1,"__proto__":2}`).chunks)).code)
      .toBe("duplicate_key")
  })

  it("refuses more keys than maxKeys, 1000 by default", async () => {
    const object = (keys: number) =>
      `{${Array.from({ length: keys }, (_, i) => `"${i}":0`).join(",")}}`
    const big = { maxValueBytes: 10_000 }
    expect(await collect(source(object(1000)).chunks, big)).toHaveLength(1001)
    expect((await failure(source(object(1001)).chunks, big)).code).toBe("too_many_keys")
    expect((await failure(source(object(3)).chunks, { maxKeys: 2 })).code).toBe("too_many_keys")
  })

  it("accepts a value and a key of exactly maxValueBytes and refuses one byte more", async () => {
    const limit = { maxValueBytes: 6 }
    for (const size of [Infinity, 1]) {
      await collect(source(`{"abcd":1}`, size).chunks, limit)
      await collect(source(`["wxyz",123456]`, size).chunks, limit)
      for (const text of [`["wxyz!"]`, `[1234567]`, `{"abcde":1}`, `{"a":"wxyz!"}`, `"wxyz!"`]) {
        expect((await failure(source(text, size).chunks, limit)).code).toBe("too_large")
      }
    }
  })

  it("refuses the keys of one object that together pass maxValueBytes", async () => {
    const error = await failure(source(`{"abc":1,"def":2}`).chunks, { maxValueBytes: 9 })
    expect(error.code).toBe("too_large")
  })

  it("stops an endless value at the limit, before it is complete", async () => {
    for (const head of [`["`, "[1", "[["]) {
      const { state, chunks } = endless(head, "1111111111")
      expect((await failure(chunks, { maxValueBytes: 50 })).code).toBe("too_large")
      expect(state.pulled).toBeLessThanOrEqual(7)
      expect(state.closed).toBe(true)
    }
  })

  it("does not count white space between values against the limit", async () => {
    const space = " \t\r\n".repeat(50)
    const text = `${space}[${space}1${space},${space}2${space}]${space}`
    expect(await collect(source(text, 7).chunks, { maxValueBytes: 1 })).toHaveLength(3)
  })

  it("pulls only what three items of an endless list need and closes the source", async () => {
    const { state, chunks } = endless("[", "1,")
    let items = 0
    for await (const event of readJsonStream(chunks, options)) {
      if (event.kind === "item" && ++items === 3) break
    }
    expect(state).toEqual({ pulled: 4, closed: true })
  })

  it("passes on the source's own error, not a refusal of the document", async () => {
    const broken = new Error("connection lost")
    for (const head of ["[1]", "[1,", `["a`]) {
      const chunks = async function* (): AsyncGenerator<Uint8Array> {
        yield encode(head)
        throw broken
      }
      await expect(collect(chunks())).rejects.toBe(broken)
    }
  })

  it("stops at the root's end without another chunk when trailing is ignored", async () => {
    for (const root of ["[1]", `{"a":1}`, `"a"`]) {
      const { state, chunks } = endless(root, "not json")
      await collect(chunks, { trailing: "ignore" })
      expect(state).toEqual({ pulled: 1, closed: true })
    }
    expect((await failure(source(`[1] x`).chunks)).code).toBe("syntax")
  })
})
