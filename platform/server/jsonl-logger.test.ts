import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"

import { fakeClock, fakeFs } from "./_fake-fs.ts"
import { formatLogLine, JsonlLogger, parseLogLines } from "./jsonl-logger.ts"
import type { FileSystemPort } from "./ports.ts"

const TS = Date.UTC(2024, 2, 12, 14, 30, 0)

describe("formatLogLine", () => {
  it("stamps an ISO timestamp and ends the line with a newline", () => {
    expect(formatLogLine({ event: "scan" }, TS)).toBe(
      `{"ts":"2024-03-12T14:30:00.000Z","event":"scan"}\n`,
    )
  })

  it("lets a caller-supplied ts win, so a captured log can be replayed", () => {
    expect(formatLogLine({ ts: "1999-01-01T00:00:00.000Z", event: "old" }, TS)).toContain(
      `"ts":"1999-01-01T00:00:00.000Z"`,
    )
  })

  it("keeps the event on one physical line even when it contains a newline", () => {
    const line = formatLogLine({ message: "first\nsecond" }, TS)
    expect(line.split("\n").length).toBe(2)
    expect(JSON.parse(line)).toEqual({
      ts: "2024-03-12T14:30:00.000Z",
      message: "first\nsecond",
    })
  })
})

describe("parseLogLines", () => {
  it("parses each line into an object", () => {
    const text = `{"a":1}\n{"b":2}\n`
    expect(parseLogLines(text).lines).toEqual([{ a: 1 }, { b: 2 }])
    expect(parseLogLines(text).invalid).toEqual([])
  })

  it("skips blank lines, including the trailing one", () => {
    expect(parseLogLines(`{"a":1}\n\n\n`).lines).toEqual([{ a: 1 }])
    expect(parseLogLines("").lines).toEqual([])
  })

  it("reports a truncated final line rather than discarding the whole log", () => {
    const text = `{"a":1}\n{"b":`
    const result = parseLogLines(text)
    expect(result.lines).toEqual([{ a: 1 }])
    expect(result.invalid.length).toBe(1)
    expect(result.invalid[0].line).toBe(2)
    expect(result.invalid[0].raw).toBe(`{"b":`)
  })

  it("reports a JSON array or scalar line, which is not a log record", () => {
    expect(parseLogLines("[1,2]").invalid[0].reason).toBe("not a JSON object")
    expect(parseLogLines("42").invalid[0].reason).toBe("not a JSON object")
    expect(parseLogLines("null").invalid[0].reason).toBe("not a JSON object")
  })

  it("reports 1-based line numbers across mixed valid and invalid lines", () => {
    const result = parseLogLines(`{"a":1}\nbroken\n{"c":3}\n`)
    expect(result.lines).toEqual([{ a: 1 }, { c: 3 }])
    expect(result.invalid.map((entry) => entry.line)).toEqual([2])
  })
})

describe("JsonlLogger", () => {
  it("appends a stamped line per event", async () => {
    const fs = fakeFs()
    const logger = new JsonlLogger(fs, "/dir/job.log.jsonl", fakeClock(TS))
    await logger.append({ event: "start" })
    await logger.append({ event: "done", count: 3 })

    const text = fs.files.get("/dir/job.log.jsonl") as string
    expect(text.split("\n").filter(Boolean).length).toBe(2)
    const { lines, invalid } = await logger.read()
    expect(invalid).toEqual([])
    expect(lines).toEqual([
      { ts: "2024-03-12T14:30:00.000Z", event: "start" },
      { ts: "2024-03-12T14:30:00.000Z", event: "done", count: 3 },
    ])
  })

  it("appends through the filesystem port instead of reading the whole file back first", async () => {
    // Before the fix, `append` read the existing file and wrote it back with one more line, so the
    // cost of each append grew with the size of the log and a crash mid-write could lose every
    // earlier line. A true append never reads the file at all.
    const fs = fakeFs({ "/job.jsonl": `{"ts":"old","event":"previous"}\n` })
    const logger = new JsonlLogger(fs, "/job.jsonl", fakeClock(TS))
    await logger.append({ event: "next" })

    expect(fs.calls.some((call) => call.op === "readText")).toBe(false)
    expect(fs.calls.filter((call) => call.op === "appendText").length).toBe(1)
    expect(fs.calls.some((call) => call.op === "writeText")).toBe(false)
  })

  it("creates the log directory before the first write", async () => {
    const fs = fakeFs()
    await new JsonlLogger(fs, "/dir/sub/job.jsonl", fakeClock(TS)).append({ event: "x" })
    expect(fs.dirs.has("/dir/sub")).toBe(true)
  })

  it("preserves an existing file's contents instead of truncating", async () => {
    const fs = fakeFs({ "/job.jsonl": `{"ts":"old","event":"previous"}\n` })
    await new JsonlLogger(fs, "/job.jsonl", fakeClock(TS)).append({ event: "next" })
    const { lines } = await new JsonlLogger(fs, "/job.jsonl", fakeClock(TS)).read()
    expect(lines.map((line) => line.event)).toEqual(["previous", "next"])
  })

  it("serialises concurrent appends, so no event is lost or interleaved", async () => {
    const fs = fakeFs()
    const logger = new JsonlLogger(fs, "/job.jsonl", fakeClock(TS))
    await Promise.all(
      Array.from({ length: 25 }, (_, i) => logger.append({ event: "e", n: i })),
    )
    const { lines, invalid } = await logger.read()
    expect(invalid).toEqual([])
    expect(lines.length).toBe(25)
    expect(lines.map((line) => line.n)).toEqual(Array.from({ length: 25 }, (_, i) => i))
  })

  it("recovers from a transient write failure instead of dying permanently", async () => {
    const fs = fakeFs()
    const logger = new JsonlLogger(fs, "/logs/job.jsonl", fakeClock(TS))

    fs.failWrites.add("/logs/job.jsonl")
    await expect(logger.append({ n: 1 })).rejects.toThrow("write refused: /logs/job.jsonl")

    // The disk error is gone. Before the fix every later append inherited the first rejection.
    fs.failWrites.clear()
    await expect(logger.append({ n: 2 })).resolves.toBeUndefined()
    await expect(logger.append({ n: 3 })).resolves.toBeUndefined()

    const { lines, invalid } = await logger.read()
    expect(invalid).toEqual([])
    expect(lines.map((line) => line.n)).toEqual([2, 3])
  })

  it("reports a stale failure as its own error, not as the next caller's", async () => {
    const fs = fakeFs()
    const logger = new JsonlLogger(fs, "/logs/job.jsonl", fakeClock(TS))
    fs.failWrites.add("/logs/job.jsonl")
    await expect(logger.append({ n: 1 })).rejects.toThrow("write refused")
    fs.failWrites.clear()
    // A successful append must not reject, and the failure must not be replayed.
    const second = await logger.append({ n: 2 }).then(() => "ok", (e: Error) => e.message)
    expect(second).toBe("ok")
  })

  it("does not poison the chain when the failure is in mkdirp rather than the write", async () => {
    const fs = fakeFs()
    const logger = new JsonlLogger(fs, "/logs/job.jsonl", fakeClock(TS))
    const realMkdirp = fs.mkdirp
    fs.mkdirp = () => Promise.reject(new Error("mkdir refused"))
    await expect(logger.append({ n: 1 })).rejects.toThrow("mkdir refused")

    fs.mkdirp = realMkdirp
    await expect(logger.append({ n: 2 })).resolves.toBeUndefined()
    expect(fs.files.get("/logs/job.jsonl")).toContain(`"n":2`)
  })

  it("reads back an empty file as no records", async () => {
    expect(await new JsonlLogger(fakeFs(), "/absent.jsonl", fakeClock()).read()).toEqual({
      lines: [],
      invalid: [],
    })
  })

  it("starts a new line when the existing file ends mid-record", async () => {
    const truncated = `{"ts":"2024-03-12T14:00:00.000Z","event":"ok"}\n` +
      `{"ts":"2024-03-12T14:01:00.000Z","eve`
    const fs = fakeFs({ "/job.jsonl": truncated })
    const logger = new JsonlLogger(fs, "/job.jsonl", fakeClock(TS))

    await logger.append({ event: "after-crash" })

    expect(fs.calls.filter((call) => call.op === "appendText").length).toBe(1)
    expect(fs.calls.some((call) => call.op === "readText")).toBe(false)
    expect(fs.calls.some((call) => call.op === "writeText")).toBe(false)

    const { lines, invalid } = await logger.read()
    expect(lines.map((line) => line.event)).toEqual(["ok", "after-crash"])
    expect(invalid.map((entry) => entry.line)).toEqual([2])
    expect(invalid[0].raw).toBe(`{"ts":"2024-03-12T14:01:00.000Z","eve`)
  })

  it("starts a new line when the existing file ends mid-UTF-8 character", async () => {
    const prefix = new TextEncoder().encode(`{"ts":"2024-03-12T14:00:00.000Z","msg":"é`)
    // Drop the final continuation byte of `é` (0xc3 0xa9).
    const truncated = prefix.slice(0, prefix.length - 1)
    const fs = fakeFs()
    await fs.mkdirp("/logs")
    await fs.writeBytes!("/logs/job.jsonl", truncated)
    fs.calls.length = 0

    const logger = new JsonlLogger(fs, "/logs/job.jsonl", fakeClock(TS))
    await logger.append({ event: "recovered" })

    expect(fs.calls.filter((call) => call.op === "appendText").length).toBe(1)
    expect(fs.calls.some((call) => call.op === "readText")).toBe(false)
    expect(fs.calls.some((call) => call.op === "writeText")).toBe(false)

    const { lines, invalid } = await logger.read()
    expect(lines.map((line) => line.event)).toEqual(["recovered"])
    expect(invalid.map((entry) => entry.line)).toEqual([1])
  })

  it("recovers onto a new line after a partial write failure", async () => {
    const fs = fakeFs()
    const logger = new JsonlLogger(fs, "/job.jsonl", fakeClock(TS))
    await logger.append({ event: "first" })
    const realAppend = fs.appendText
    fs.appendText = async (path, content) => {
      await realAppend(path, content.slice(0, 18))
      throw new Error("disk full")
    }

    await expect(logger.append({ event: "broken" })).rejects.toThrow("disk full")

    fs.appendText = realAppend
    await logger.append({ event: "after-partial" })

    const { lines, invalid } = await logger.read()
    expect(lines.map((line) => line.event)).toEqual(["first", "after-partial"])
    expect(invalid.map((entry) => entry.line)).toEqual([2])
  })

  it("starts a queued concurrent append on a new line after a partial failure", async () => {
    const fs = fakeFs()
    const logger = new JsonlLogger(fs, "/job.jsonl", fakeClock(TS))
    const realAppend = fs.appendText
    let first = true
    fs.appendText = async (path, content) => {
      if (first) {
        first = false
        await realAppend(path, content.slice(0, 15))
        throw new Error("disk full")
      }
      await realAppend(path, content)
    }

    const results = await Promise.allSettled([
      logger.append({ event: "partial" }),
      logger.append({ event: "queued" }),
    ])

    expect(results[0].status).toBe("rejected")
    expect(results[1].status).toBe("fulfilled")
    const { lines, invalid } = await logger.read()
    expect(lines.map((line) => line.event)).toEqual(["queued"])
    expect(invalid.map((entry) => entry.line)).toEqual([1])
  })

  it("does not insert a blank line after a failed write that wrote nothing", async () => {
    const initial = `{"ts":"2024-03-12T14:00:00.000Z","event":"first"}\n`
    const fs = fakeFs({ "/job.jsonl": initial })
    const logger = new JsonlLogger(fs, "/job.jsonl", fakeClock(TS))

    fs.failWrites.add("/job.jsonl")
    await expect(logger.append({ event: "refused" })).rejects.toThrow("write refused")

    fs.failWrites.clear()
    await logger.append({ event: "second" })

    expect(fs.files.get("/job.jsonl")).toBe(
      `${initial}{"ts":"2024-03-12T14:30:00.000Z","event":"second"}\n`,
    )
  })

  it("recovers after a transient stat error without poisoning the chain", async () => {
    const fs = fakeFs({ "/job.jsonl": `{"ts":"2024-03-12T14:00:00.000Z","trun` })
    const logger = new JsonlLogger(fs, "/job.jsonl", fakeClock(TS))
    const realStat = fs.stat
    fs.stat = () => Promise.reject(new Error("stat failed"))

    await expect(logger.append({ event: "first" })).rejects.toThrow("stat failed")

    fs.stat = realStat
    await expect(logger.append({ event: "second" })).resolves.toBeUndefined()

    const { lines, invalid } = await logger.read()
    expect(lines.map((line) => line.event)).toEqual(["second"])
    expect(invalid.map((entry) => entry.line)).toEqual([1])
  })

  it("recovers after a transient readBytes error without poisoning the chain", async () => {
    const fs = fakeFs({ "/job.jsonl": `{"ts":"2024-03-12T14:00:00.000Z","trun` })
    const logger = new JsonlLogger(fs, "/job.jsonl", fakeClock(TS))
    const realReadBytes = fs.readBytes
    fs.readBytes = () => Promise.reject(new Error("read failed"))

    await expect(logger.append({ event: "first" })).rejects.toThrow("read failed")

    fs.readBytes = realReadBytes
    await expect(logger.append({ event: "second" })).resolves.toBeUndefined()

    const { lines, invalid } = await logger.read()
    expect(lines.map((line) => line.event)).toEqual(["second"])
    expect(invalid.map((entry) => entry.line)).toEqual([1])
  })

  it("skips re-checking the line ending on consecutive successful appends", async () => {
    for (const ending of ["\n", "\r\n"]) {
      const initial = `{"ts":"2024-03-12T14:00:00.000Z","event":"first"}${ending}`
      const fs = fakeFs({ "/job.jsonl": initial })
      const logger = new JsonlLogger(fs, "/job.jsonl", fakeClock(TS))

      await logger.append({ event: "second" })
      await logger.append({ event: "third" })

      expect(fs.files.get("/job.jsonl")).toBe(
        `${initial}{"ts":"2024-03-12T14:30:00.000Z","event":"second"}\n` +
          `{"ts":"2024-03-12T14:30:00.000Z","event":"third"}\n`,
      )
      expect(fs.calls.filter((call) => call.op === "stat").length).toBe(1)
      expect(fs.calls.filter((call) => call.op === "readBytes").length).toBe(1)
      const { lines, invalid } = await logger.read()
      expect(invalid).toEqual([])
      expect(lines.map((line) => line.event)).toEqual(["first", "second", "third"])
    }
  })

  it("does not prepend a newline to an absent or empty file", async () => {
    for (const initial of [{}, { "/job.jsonl": "" }] as Record<string, string>[]) {
      const fs = fakeFs(initial)
      const logger = new JsonlLogger(fs, "/job.jsonl", fakeClock(TS))

      await logger.append({ event: "first" })

      expect(fs.files.get("/job.jsonl")).toBe(
        `{"ts":"2024-03-12T14:30:00.000Z","event":"first"}\n`,
      )
    }
  })

  it("falls back to exists when the filesystem port omits stat and readBytes", async () => {
    const minimalFs = (initial: Record<string, string> = {}) => {
      const base = fakeFs(initial)
      const port: FileSystemPort = {
        exists: (path) => base.exists(path),
        readText: (path) => base.readText(path),
        writeText: (path, content, options) => base.writeText(path, content, options),
        appendText: (path, content) => base.appendText(path, content),
        rename: (from, to) => base.rename(from, to),
        remove: (path) => base.remove(path),
        mkdirp: (path, options) => base.mkdirp(path, options),
        readDir: (path) => base.readDir(path),
        lock: (path) => base.lock(path),
      }
      return { base, port }
    }

    const absent = minimalFs()
    await new JsonlLogger(absent.port, "/job.jsonl", fakeClock(TS)).append({ event: "first" })
    expect(absent.base.files.get("/job.jsonl")).toBe(
      `{"ts":"2024-03-12T14:30:00.000Z","event":"first"}\n`,
    )
    expect(absent.base.calls.some((call) => call.op === "readText")).toBe(false)

    const truncated = minimalFs({ "/job.jsonl": `{"ts":"2024-03-12T14:00:00.000Z","trun` })
    const truncatedLogger = new JsonlLogger(truncated.port, "/job.jsonl", fakeClock(TS))
    await truncatedLogger.append({ event: "recovered" })
    expect(truncated.base.calls.some((call) => call.op === "readText")).toBe(false)
    const truncatedRead = await truncatedLogger.read()
    expect(truncatedRead.lines.map((line) => line.event)).toEqual(["recovered"])
    expect(truncatedRead.invalid.map((entry) => entry.line)).toEqual([1])

    const normal = minimalFs({ "/job.jsonl": `{"ts":"2024-03-12T14:00:00.000Z","event":"ok"}\n` })
    const normalLogger = new JsonlLogger(normal.port, "/job.jsonl", fakeClock(TS))
    await normalLogger.append({ event: "next" })
    expect(normal.base.calls.some((call) => call.op === "readText")).toBe(false)
    const normalRead = await normalLogger.read()
    expect(normalRead.invalid).toEqual([])
    expect(normalRead.lines.map((line) => line.event)).toEqual(["ok", "next"])
  })
})

describe("JsonlLogger with an options object", () => {
  it("appends a line at the path, stamped by the clock", async () => {
    const fs = fakeFs()
    const logger = new JsonlLogger({ fs, path: "/job.jsonl", clock: fakeClock(TS) })
    await logger.append({ event: "start" })
    expect(fs.files.get("/job.jsonl")).toBe(
      `{"ts":"2024-03-12T14:30:00.000Z","event":"start"}\n`,
    )
  })

  it("creates the log directory before the first write", async () => {
    const fs = fakeFs()
    await new JsonlLogger({ fs, path: "/dir/sub/job.jsonl", clock: fakeClock(TS) }).append({
      event: "x",
    })
    expect(fs.dirs.has("/dir/sub")).toBe(true)
  })

  it("reads back an absent file as no records", async () => {
    const logger = new JsonlLogger({ fs: fakeFs(), path: "/absent.jsonl", clock: fakeClock() })
    expect(await logger.read()).toEqual({ lines: [], invalid: [] })
  })

  it("writes the same file contents as the positional form", async () => {
    const options = fakeFs()
    const positional = fakeFs()
    const viaOptions = new JsonlLogger({ fs: options, path: "/a/job.jsonl", clock: fakeClock(TS) })
    const viaPositional = new JsonlLogger(positional, "/a/job.jsonl", fakeClock(TS))
    for (const logger of [viaOptions, viaPositional]) {
      await logger.append({ event: "one" })
      await logger.append({ event: "two", n: 2 })
    }
    expect(options.files.get("/a/job.jsonl")).toBe(positional.files.get("/a/job.jsonl"))
    expect(options.files.get("/a/job.jsonl")).toContain(`"event":"two"`)
  })

  it("treats an options object with an empty path as the options form", async () => {
    const fs = fakeFs()
    const logger = new JsonlLogger({ fs, path: "", clock: fakeClock(TS) })
    await logger.append({ event: "x" })
    expect(fs.files.get("")).toBe(`{"ts":"2024-03-12T14:30:00.000Z","event":"x"}\n`)
  })
})
