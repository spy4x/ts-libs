import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"
import { type } from "arktype"

import { atomicWriteJson, atomicWriteText, readJsonFile, tempPathFor } from "./atomic-json.ts"
import { fakeFs } from "./_fake-fs.ts"
import { isUuid } from "../universal/uuid.ts"

const options = { pid: 1234, sequence: 0 }

describe("readJsonFile", () => {
  it("parses a present document", async () => {
    const fs = fakeFs({ "/state.json": `{"version":2}` })
    expect(await readJsonFile(fs, "/state.json")).toEqual({ kind: "ok", value: { version: 2 } })
  })

  it("reports a missing document as missing, not as an error", async () => {
    expect(await readJsonFile(fakeFs(), "/absent.json")).toEqual({ kind: "missing" })
  })

  it("reports unparseable content with the raw text kept for repair", async () => {
    const fs = fakeFs({ "/state.json": '{"version":2,' })
    const result = await readJsonFile(fs, "/state.json")
    expect(result.kind).toBe("invalid")
    if (result.kind === "invalid") {
      expect(result.raw).toBe(`{"version":2,`)
      expect(result.reason.length).toBeGreaterThan(0)
    }
  })

  it("accepts any JSON value, including a bare scalar", async () => {
    const fs = fakeFs({ "/n.json": "42" })
    expect(await readJsonFile(fs, "/n.json")).toEqual({ kind: "ok", value: 42 })
  })

  it("reports a document that fails the schema as invalid, naming the field", async () => {
    const fs = fakeFs({ "/state.json": `{"version":"two"}` })
    const result = await readJsonFile(fs, "/state.json", { schema: type({ version: "number" }) })
    expect(result.kind).toBe("invalid")
    if (result.kind === "invalid") {
      expect(result.raw).toBe(`{"version":"two"}`)
      expect(result.reason).toContain("version")
    }
  })

  it("reports invalid when the schema's errors come from another copy of arktype", async () => {
    const fs = fakeFs({ "/state.json": `{"version":"two"}` })
    // Errors-shaped like arktype's, but not an instance of this copy's class.
    const foreignErrors = Object.assign([{ path: ["version"] }], {
      summary: "version must be a number (was string)",
      throw: () => {},
    })
    const schema = (_data: unknown) => foreignErrors as unknown as { version: number }
    const result = await readJsonFile(fs, "/state.json", { schema })
    expect(result).toEqual({
      kind: "invalid",
      raw: `{"version":"two"}`,
      reason: "version must be a number (was string)",
    })
  })

  it("returns the schema's output for a document that matches it", async () => {
    const fs = fakeFs({ "/state.json": `{"version":2,"extra":true}` })
    const schema = type({ "+": "delete", version: "number" })
    expect(await readJsonFile(fs, "/state.json", { schema }))
      .toEqual({ kind: "ok", value: { version: 2 } })
  })
})

describe("tempPathFor", () => {
  it("keeps the temp file in the target directory so the rename stays atomic", () => {
    const temp = tempPathFor("/dir/state.json", options)
    expect(temp.startsWith("/dir/state.json.1234.0.")).toBe(true)
    expect(temp.endsWith(".tmp")).toBe(true)
    expect(isUuid(temp.slice("/dir/state.json.1234.0.".length, -".tmp".length), 7)).toBe(true)
  })

  it("never gives two writers the same temp file, even with the same pid and sequence", () => {
    expect(tempPathFor("/s.json", options)).not.toBe(tempPathFor("/s.json", options))
  })

  it("distinguishes two writers by pid and by sequence", () => {
    const a = tempPathFor("/s.json", { pid: 1, sequence: 0 })
    const b = tempPathFor("/s.json", { pid: 1, sequence: 1 })
    const c = tempPathFor("/s.json", { pid: 2, sequence: 0 })
    expect(new Set([a, b, c]).size).toBe(3)
  })
})

describe("atomicWriteJson", () => {
  it("writes the temp file and renames it over the target", async () => {
    const fs = fakeFs()
    const temp = await atomicWriteJson(fs, "/dir/state.json", { version: 2 }, options)
    expect(fs.files.get("/dir/state.json")).toBe(`{\n  "version": 2\n}`)
    // The temp file is gone: the rename moved it.
    expect(fs.files.has(temp)).toBe(false)
  })

  it("syncs the temp file before the rename and its folder after it", async () => {
    const fs = fakeFs()
    const temp = await atomicWriteJson(fs, "/dir/state.json", { version: 2 }, options)
    const ops = fs.calls.filter((call) => call.op !== "mkdirp")
    expect(ops.map((call) => [call.op, call.path])).toEqual([
      ["writeText", temp],
      ["sync", temp],
      ["rename", temp],
      ["sync", "/dir"],
    ])
  })

  it("still writes and renames on a port that cannot sync", async () => {
    const { sync: _, ...port } = fakeFs()
    await atomicWriteJson(port, "/state.json", { version: 2 }, options)
    expect(port.files.get("/state.json")).toBe(`{\n  "version": 2\n}`)
    expect(port.calls.map((call) => call.op)).toEqual(["mkdirp", "writeText", "rename"])
  })

  it("creates the parent directory first", async () => {
    const fs = fakeFs()
    await atomicWriteJson(fs, "/deep/nested/state.json", 1, options)
    expect(fs.dirs.has("/deep/nested")).toBe(true)
  })

  it("replaces an existing document rather than appending", async () => {
    const fs = fakeFs({ "/state.json": `{"old":true}` })
    await atomicWriteJson(fs, "/state.json", { fresh: true }, options)
    expect(JSON.parse(fs.files.get("/state.json") as string)).toEqual({ fresh: true })
  })

  it("never leaves the target half-written: the write goes to the temp path", async () => {
    const fs = fakeFs({ "/state.json": `{"old":true}` })
    const temp = await atomicWriteJson(fs, "/state.json", { fresh: true }, options)
    expect(temp.startsWith("/state.json.1234.0.")).toBe(true)
    const write = fs.calls.find((call) => call.op === "writeText")
    expect(write?.path).toBe(temp)
    const rename = fs.calls.find((call) => call.op === "rename")
    expect(rename?.path).toBe(temp)
    expect(rename?.extra).toBe("/state.json")
  })

  it("removes the temp file when the rename fails, so no litter is left", async () => {
    const fs = fakeFs()
    const port = { ...fs, rename: () => Promise.reject(new Error("rename refused")) }
    await expect(atomicWriteJson(port, "/state.json", 1, options)).rejects.toThrow("rename refused")
    const written = fs.calls.find((call) => call.op === "writeText")?.path
    expect(written?.endsWith(".tmp")).toBe(true)
    expect(fs.calls.find((call) => call.op === "remove")?.path).toBe(written)
    expect(fs.files.has(written as string)).toBe(false)
    expect(fs.files.has("/state.json")).toBe(false)
  })

  it("propagates a write failure after cleaning up", async () => {
    const fs = fakeFs()
    const port = { ...fs, writeText: () => Promise.reject(new Error("write refused")) }
    await expect(atomicWriteJson(port, "/state.json", 1, options)).rejects.toThrow("write refused")
    expect(fs.files.size).toBe(0)
  })

  it("writes compact JSON when space is zero", async () => {
    const fs = fakeFs()
    await atomicWriteJson(fs, "/s.json", { a: 1 }, options, 0)
    expect(fs.files.get("/s.json")).toBe(`{"a":1}`)
  })

  it("gives the document the permission bits asked for, on the first write and on a later one", async () => {
    const fs = fakeFs()
    await atomicWriteJson(fs, "/s.json", { a: 1 }, options, 2, { mode: 0o600 })
    expect(fs.modes.get("/s.json")).toBe(0o600)
    await atomicWriteJson(fs, "/s.json", { a: 2 }, { pid: 1234, sequence: 1 }, 2, { mode: 0o600 })
    expect(fs.modes.get("/s.json")).toBe(0o600)
    expect(fs.files.get("/s.json")).toContain(`"a": 2`)
  })

  it("asks for no permission bits when none are given", async () => {
    const fs = fakeFs()
    await atomicWriteJson(fs, "/s.json", { a: 1 }, options)
    expect(fs.modes.has("/s.json")).toBe(false)
  })

  it("round-trips through readJsonFile", async () => {
    const fs = fakeFs()
    await atomicWriteJson(fs, "/s.json", { version: 2, entries: {} }, options)
    expect(await readJsonFile(fs, "/s.json")).toEqual({
      kind: "ok",
      value: { version: 2, entries: {} },
    })
  })
})

describe("atomicWriteJson with an options object", () => {
  it("indents with two spaces when space is left out", async () => {
    const fs = fakeFs()
    await atomicWriteJson(fs, { path: "/s.json", value: { a: 1 }, ...options })
    expect(fs.files.get("/s.json")).toBe(`{\n  "a": 1\n}`)
  })

  it("indents with two spaces when space is undefined", async () => {
    const fs = fakeFs()
    await atomicWriteJson(fs, { path: "/s.json", value: { a: 1 }, ...options, space: undefined })
    expect(fs.files.get("/s.json")).toBe(`{\n  "a": 1\n}`)
  })

  it("writes compact JSON when space is zero", async () => {
    const fs = fakeFs()
    await atomicWriteJson(fs, { path: "/s.json", value: { a: 1 }, ...options, space: 0 })
    expect(fs.files.get("/s.json")).toBe(`{"a":1}`)
  })

  it("gives the document the permission bits asked for in write", async () => {
    const fs = fakeFs()
    await atomicWriteJson(fs, {
      path: "/s.json",
      value: { a: 1 },
      ...options,
      write: { mode: 0o600 },
    })
    expect(fs.modes.get("/s.json")).toBe(0o600)
  })

  it("asks for no permission bits when write is left out", async () => {
    const fs = fakeFs()
    await atomicWriteJson(fs, { path: "/s.json", value: { a: 1 }, ...options })
    expect(fs.modes.has("/s.json")).toBe(false)
  })

  it("names the temp file after the given pid and sequence", async () => {
    const fs = fakeFs()
    const temp = await atomicWriteJson(fs, { path: "/s.json", value: 1, pid: 77, sequence: 5 })
    expect(temp.startsWith("/s.json.77.5.")).toBe(true)
  })

  it("removes the temp file when the rename fails, so no litter is left", async () => {
    const fs = fakeFs()
    const port = { ...fs, rename: () => Promise.reject(new Error("rename refused")) }
    await expect(atomicWriteJson(port, { path: "/s.json", value: 1, ...options })).rejects
      .toThrow("rename refused")
    const written = fs.calls.find((call) => call.op === "writeText")?.path
    expect(fs.calls.find((call) => call.op === "remove")?.path).toBe(written)
    expect(fs.files.has(written as string)).toBe(false)
    expect(fs.files.has("/s.json")).toBe(false)
  })

  it("leaves the same file, mode and operations as the positional form", async () => {
    const run = async (write: (fs: ReturnType<typeof fakeFs>) => Promise<string>) => {
      const fs = fakeFs()
      const temp = await write(fs)
      return {
        files: fs.files,
        modes: fs.modes,
        calls: fs.calls.map((call) => ({
          op: call.op,
          path: call.path === temp ? "<temp>" : call.path,
          extra: call.extra,
        })),
      }
    }
    const value = { a: [1, 2] }
    const write = { mode: 0o600 }
    const positional = await run((fs) => atomicWriteJson(fs, "/d/s.json", value, options, 4, write))
    const withOptions = await run((fs) =>
      atomicWriteJson(fs, { path: "/d/s.json", value, ...options, space: 4, write })
    )
    expect(withOptions).toEqual(positional)
    expect(withOptions.modes.get("/d/s.json")).toBe(0o600)
  })
})

describe("atomicWriteText", () => {
  it("writes the temp file, syncs it, renames over the target, and syncs its folder", async () => {
    const fs = fakeFs()
    const temp = await atomicWriteText(fs, { path: "/dir/note.txt", text: "hello", ...options })
    expect(fs.files.get("/dir/note.txt")).toBe("hello")
    expect(fs.files.has(temp)).toBe(false)
    expect(temp.startsWith("/dir/note.txt.1234.0.")).toBe(true)
    expect(fs.calls.map((call) => [call.op, call.path])).toEqual([
      ["mkdirp", "/dir"],
      ["writeText", temp],
      ["sync", temp],
      ["rename", temp],
      ["sync", "/dir"],
    ])
  })

  it("still writes and renames on a port that cannot sync", async () => {
    const { sync: _, ...port } = fakeFs()
    await atomicWriteText(port, { path: "/note.txt", text: "hello", ...options })
    expect(port.files.get("/note.txt")).toBe("hello")
    expect(port.calls.map((call) => call.op)).toEqual(["mkdirp", "writeText", "rename"])
  })

  it("creates parent directories and applies write.mode", async () => {
    const fs = fakeFs()
    await atomicWriteText(fs, {
      path: "/deep/nested/note.txt",
      text: "secret",
      ...options,
      write: { mode: 0o600 },
    })
    expect(fs.dirs.has("/deep/nested")).toBe(true)
    expect(fs.modes.get("/deep/nested/note.txt")).toBe(0o600)
    expect(fs.files.get("/deep/nested/note.txt")).toBe("secret")
  })

  it("removes the temp file and leaves the target untouched when writeText fails", async () => {
    const fs = fakeFs({ "/note.txt": "old" })
    const port = { ...fs, writeText: () => Promise.reject(new Error("write refused")) }
    await expect(atomicWriteText(port, { path: "/note.txt", text: "new", ...options }))
      .rejects.toThrow("write refused")
    expect(fs.files.get("/note.txt")).toBe("old")
    expect(fs.files.size).toBe(1)
  })

  it("removes the temp file and leaves the target untouched when sync fails", async () => {
    const fs = fakeFs({ "/note.txt": "old" })
    const port = { ...fs, sync: () => Promise.reject(new Error("sync refused")) }
    await expect(atomicWriteText(port, { path: "/note.txt", text: "new", ...options }))
      .rejects.toThrow("sync refused")
    const written = fs.calls.find((call) => call.op === "writeText")?.path
    expect(fs.calls.find((call) => call.op === "remove")?.path).toBe(written)
    expect(fs.files.has(written as string)).toBe(false)
    expect(fs.files.get("/note.txt")).toBe("old")
  })

  it("removes the temp file and leaves the target untouched when rename fails", async () => {
    const fs = fakeFs({ "/note.txt": "old" })
    const port = { ...fs, rename: () => Promise.reject(new Error("rename refused")) }
    await expect(atomicWriteText(port, { path: "/note.txt", text: "new", ...options }))
      .rejects.toThrow("rename refused")
    const written = fs.calls.find((call) => call.op === "writeText")?.path
    expect(fs.calls.find((call) => call.op === "remove")?.path).toBe(written)
    expect(fs.files.has(written as string)).toBe(false)
    expect(fs.files.get("/note.txt")).toBe("old")
  })
})
