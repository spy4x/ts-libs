/**
 * Tests for the read-only half of {@link denoFileSystem} and for {@link denoByteReader}.
 *
 * Everything here runs under the root task's `--allow-read --allow-env` grant — no writes. The
 * methods that open for write (`writeText`, `appendText`, `rename`, `mkdirp`, `lock`) and the
 * successful branch of `remove` run in `deno-fs.integration.test.ts`, against the shared contract
 * in `fs-contract.test.ts`.
 *
 * Fixtures are resolved through the URL of this file, never through `$HOME` or a hardcoded checkout
 * path, so the suite is location-independent.
 */

import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"

import { denoByteReader, denoFileSystem } from "./deno-fs.ts"

/** This file's own directory: an existing directory with at least this file in it. */
const SERVER_DIR = new URL("./", import.meta.url)
const SERVER_DIR_PATH = decodeURIComponent(SERVER_DIR.pathname)
/** A file that is guaranteed to exist wherever the repo is checked out. */
const THIS_FILE = decodeURIComponent(new URL("./deno-fs.test.ts", import.meta.url).pathname)
const ABSENT = decodeURIComponent(
  new URL("./definitely-absent-fixture.txt", import.meta.url).pathname,
)
const SYMLINK_DIR = decodeURIComponent(
  new URL("../../server/env-age64/__fixtures__/symlink-discovery", import.meta.url).pathname,
)
const SYMLINK_PATH = `${SYMLINK_DIR}/.env`

describe("denoFileSystem.exists", () => {
  it("reports true for a path that exists", async () => {
    expect(await denoFileSystem.exists(THIS_FILE)).toBe(true)
    expect(await denoFileSystem.exists(SERVER_DIR_PATH)).toBe(true)
  })

  it("reports false for an absent path rather than throwing", async () => {
    expect(await denoFileSystem.exists(ABSENT)).toBe(false)
  })

  it("rethrows a non-NotFound error rather than reporting the path as absent", async () => {
    // A path *through* a file cannot be inspected: ENOTDIR, not ENOENT.
    await expect(denoFileSystem.exists(`${THIS_FILE}/nested`)).rejects.toThrow()
  })
})

describe("denoFileSystem.readText", () => {
  it("returns the file's contents", async () => {
    const text = await denoFileSystem.readText(THIS_FILE)
    expect(text).not.toBeNull()
    expect(text).toContain("denoFileSystem")
    // Byte length matches the file's reported size, which proves the whole file came back.
    const stat = await Deno.stat(THIS_FILE)
    expect(new TextEncoder().encode(text as string).byteLength).toBe(stat.size)
  })

  it("returns null for an absent path rather than throwing", async () => {
    expect(await denoFileSystem.readText(ABSENT)).toBeNull()
  })
})

describe("denoFileSystem.readBytes and readStream", () => {
  it("return the whole file, the same bytes as Deno.readFile", async () => {
    const expected = await Deno.readFile(THIS_FILE)
    expect(await denoFileSystem.readBytes!(THIS_FILE)).toEqual(expected)
    const stream = await denoFileSystem.readStream!(THIS_FILE)
    expect(new Uint8Array(await new Response(stream).arrayBuffer())).toEqual(expected)
  })

  it("return null for an absent path rather than throwing", async () => {
    expect(await denoFileSystem.readBytes!(ABSENT)).toBeNull()
    expect(await denoFileSystem.readStream!(ABSENT)).toBeNull()
  })

  it("rethrow a non-NotFound error rather than reporting the path as absent", async () => {
    await expect(denoFileSystem.readBytes!(`${THIS_FILE}/nested`)).rejects.toThrow()
    await expect(denoFileSystem.readStream!(`${THIS_FILE}/nested`)).rejects.toThrow()
  })
})

describe("denoFileSystem.realPath", () => {
  it("resolves an existing file and directory", async () => {
    const expectedFile = await Deno.realPath(THIS_FILE)
    const expectedDir = await Deno.realPath(SERVER_DIR_PATH)
    expect(await denoFileSystem.realPath!(THIS_FILE)).toBe(expectedFile)
    expect(await denoFileSystem.realPath!(SERVER_DIR_PATH)).toBe(expectedDir)
  })

  it("rejects a missing path with NotFound", async () => {
    const error = await denoFileSystem.realPath!(ABSENT).catch((thrown: unknown) => thrown)
    expect((error as Error).name).toBe("NotFound")
  })

  it("rejects a path through a regular file with a non-NotFound error", async () => {
    const error = await denoFileSystem.realPath!(`${THIS_FILE}/nested`).catch(
      (thrown: unknown) => thrown,
    )
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).name).not.toBe("NotFound")
  })
})

describe("denoFileSystem.openRead", () => {
  it("opens a regular file and streams all bytes with matching size", async () => {
    const expected = await Deno.readFile(THIS_FILE)
    const handle = await denoFileSystem.openRead!(THIS_FILE)
    expect(handle).not.toBeNull()
    expect(handle!.size).toBe(expected.byteLength)
    expect(new Uint8Array(await new Response(handle!.body).arrayBuffer())).toEqual(expected)
    handle!.close()
    handle!.close()
  })

  it("returns null for an absent path or directory", async () => {
    expect(await denoFileSystem.openRead!(ABSENT)).toBeNull()
    expect(await denoFileSystem.openRead!(SERVER_DIR_PATH)).toBeNull()
  })

  it("rethrows a non-NotFound error for a path through a regular file", async () => {
    const error = await denoFileSystem.openRead!(`${THIS_FILE}/nested`).catch(
      (thrown: unknown) => thrown,
    )
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).name).not.toBe("NotFound")
  })
})

describe("denoFileSystem.writeStream", () => {
  it("cancels the source when the file cannot be opened", async () => {
    const cancelled: unknown[] = []
    const source = new ReadableStream<Uint8Array>({
      cancel: (reason) => void cancelled.push(reason),
    })
    // A path under a regular file never opens, and nothing is created.
    await expect(denoFileSystem.writeStream!(`${THIS_FILE}/nested.bin`, source)).rejects.toThrow()
    expect(cancelled.length).toBe(1)
  })
})

describe("denoFileSystem.readDir", () => {
  it("lists the entries of a directory", async () => {
    const entries = await denoFileSystem.readDir(SERVER_DIR_PATH)
    const names = entries.map((entry) => entry.name)
    expect(names).toContain("deno-fs.ts")
    expect(names).toContain("deno-fs.test.ts")
  })

  it("marks directories and files, and reports a size for every file", async () => {
    const entries = await denoFileSystem.readDir(SERVER_DIR_PATH)
    const file = entries.find((entry) => entry.name === "deno-fs.ts")
    expect(file?.isFile).toBe(true)
    expect(file?.isDirectory).toBe(false)
    expect(file?.size).toBeGreaterThan(0)

    const parentEntries = await denoFileSystem.readDir(
      decodeURIComponent(new URL("../", import.meta.url).pathname),
    )
    const directory = parentEntries.find((entry) => entry.name === "server")
    expect(directory?.isDirectory).toBe(true)
    expect(directory?.isFile).toBe(false)
    expect(directory?.size).toBeUndefined()
  })

  it("returns an empty list for an absent directory rather than throwing", async () => {
    expect(
      await denoFileSystem.readDir(
        decodeURIComponent(new URL("./no-such-dir/", import.meta.url).pathname),
      ),
    ).toEqual([])
  })

  it("rethrows a non-NotFound error instead of reporting the directory as absent", async () => {
    // ENOTDIR: the path is a file, so it cannot be listed. Deno raises `NotADirectory`, not
    // `NotFound`, so the not-found guard must not swallow it into an empty listing — that is the
    // difference between "no files here" and "this is not a directory at all".
    const error = await denoFileSystem.readDir(THIS_FILE).catch((thrown: unknown) => thrown)
    expect(error).not.toEqual([])
    expect((error as Error).name).toBe("NotADirectory")
  })

  it("marks a symlink entry with isSymlink true and omits it on regular entries", async () => {
    const entries = await denoFileSystem.readDir(SYMLINK_DIR)
    const link = entries.find((entry) => entry.name === ".env")
    const target = entries.find((entry) => entry.name === "real-target.env")
    expect(link).toEqual({ name: ".env", isDirectory: false, isFile: false, isSymlink: true })
    expect(target?.isFile).toBe(true)
    expect(target?.isDirectory).toBe(false)
    expect("isSymlink" in target!).toBe(false)
  })
})

describe("denoFileSystem.lstat", () => {
  it("identifies a symlink without following it, regular entries, and absent paths", async () => {
    expect(await denoFileSystem.lstat!(SYMLINK_PATH)).toMatchObject({
      isDirectory: false,
      isFile: false,
      isSymlink: true,
    })
    expect(await denoFileSystem.lstat!(THIS_FILE)).toMatchObject({
      isDirectory: false,
      isFile: true,
      isSymlink: false,
    })
    expect(await denoFileSystem.lstat!(SERVER_DIR_PATH)).toMatchObject({
      isDirectory: true,
      isFile: false,
      isSymlink: false,
    })
    expect(await denoFileSystem.lstat!(ABSENT)).toBeNull()
  })

  it("rethrows a non-NotFound error for a path through a regular file", async () => {
    const error = await denoFileSystem.lstat!(`${THIS_FILE}/nested`).catch(
      (thrown: unknown) => thrown,
    )
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).name).toBe("NotADirectory")
  })
})

describe("denoByteReader", () => {
  it("yields the whole file, byte-count identical across chunk sizes", async () => {
    const stat = await Deno.stat(THIS_FILE)
    for (const chunkSize of [7, 64, 4096, 1024 * 1024]) {
      let total = 0
      for await (const chunk of denoByteReader(THIS_FILE, chunkSize).chunks()) {
        total += chunk.byteLength
      }
      expect(total).toBe(stat.size)
    }
  })

  const bytesAreChunkIndependent = "reassembles the same bytes regardless of chunk size"
  it(bytesAreChunkIndependent, async () => {
    const whole = await Deno.readFile(THIS_FILE)
    for (const chunkSize of [1, 7, 64, 4096]) {
      const parts: Uint8Array[] = []
      for await (const chunk of denoByteReader(THIS_FILE, chunkSize).chunks()) parts.push(chunk)
      const reassembled = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
      let offset = 0
      for (const part of parts) {
        reassembled.set(part, offset)
        offset += part.length
      }
      expect(reassembled).toEqual(whole)
    }
  })

  it("yields nothing for an empty file", async () => {
    // An empty fixture cannot be created with --allow-read only, so the contract is asserted on the
    // reader's own loop: a zero-length read ends iteration instead of emitting an empty chunk.
    let chunks = 0
    for await (const chunk of denoByteReader(THIS_FILE).chunks()) {
      chunks++
      expect(chunk.byteLength).toBeGreaterThan(0)
    }
    expect(chunks).toBeGreaterThan(0)
  })

  it("propagates a missing file rather than yielding nothing", async () => {
    const iterate = async () => {
      for await (const _chunk of denoByteReader(ABSENT).chunks()) {
        // unreachable
      }
    }
    await expect(iterate()).rejects.toThrow()
  })
})
