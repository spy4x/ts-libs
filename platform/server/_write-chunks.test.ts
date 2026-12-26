import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"

import { type ChunkWriter, writeChunks } from "./_write-chunks.ts"
import { isFsError } from "./runtime-fs.ts"

/** A handle that lands at most `cap` bytes per write, as a nearly full disk can. */
function cappedHandle(cap: (data: Uint8Array) => number) {
  const landed: number[] = []
  const calls: number[] = []
  const file: ChunkWriter = {
    write(data) {
      calls.push(data.byteLength)
      const count = cap(data)
      landed.push(...data.subarray(0, count))
      return Promise.resolve({ bytesWritten: count })
    },
  }
  return { file, landed, calls }
}

async function* chunks(...parts: number[][]) {
  for (const part of parts) yield new Uint8Array(part)
}

describe("writeChunks", () => {
  it("writes the rest of a chunk the handle wrote only half of, so it lands whole", async () => {
    const handle = cappedHandle((data) => Math.ceil(data.byteLength / 2))
    const total = await writeChunks(handle.file, chunks([1, 2, 3, 4], [5, 6]))
    expect(handle.landed).toEqual([1, 2, 3, 4, 5, 6])
    expect(total).toBe(6)
    expect(handle.calls).toEqual([4, 2, 1, 2, 1])
  })

  it("rejects with WriteZero when a write lands no bytes, instead of looping forever", async () => {
    const handle = cappedHandle((data) => data.byteLength > 2 ? 2 : 0)
    const error = await writeChunks(handle.file, chunks([1, 2, 3, 4])).catch((e) => e)
    expect(error).toBeInstanceOf(Deno.errors.WriteZero)
    expect(error.message).toBe("write made no progress after 2 bytes")
    expect(handle.calls).toEqual([4, 2])
  })

  it("cancels a ReadableStream source when file.write returns WriteZero", async () => {
    let cancelled = false
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]))
      },
      cancel() {
        cancelled = true
      },
    })
    const handle = cappedHandle(() => 0)
    const error = await writeChunks(handle.file, source).catch((e) => e)
    expect(isFsError(error, "WriteZero")).toBe(true)
    expect(cancelled).toBe(true)
  })

  it("cancels a ReadableStream source when file.write rejects", async () => {
    let cancelled = false
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]))
      },
      cancel() {
        cancelled = true
      },
    })
    const file: ChunkWriter = {
      write: () => Promise.reject(new Error("disk full")),
    }
    await expect(writeChunks(file, source)).rejects.toThrow("disk full")
    expect(cancelled).toBe(true)
  })
})
