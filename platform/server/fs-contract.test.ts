// The `FileSystemPort` contract, written once and run against both implementations:
// `_fake-fs.test.ts` runs it on the in-memory fake in the unit tier, and
// `deno-fs.integration.test.ts` runs it on `denoFileSystem` in a real scratch folder. Every server
// module in this package is tested through the fake, so a case the fake gets wrong here is a case
// those tests get wrong too.
//
// Not a test file in itself: it is named `*.test.ts` only so the root `publish.exclude` pattern keeps
// it out of the published package, and it registers no tests until a caller runs
// `describeFileSystemContract`.

import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import type { FileSystemPort } from "./ports.ts"
import { isFsError } from "./runtime-fs.ts"

/**
 * Asserts that `pending` rejects with the cross-runtime `NotFound` error that `isFsError`
 * recognises, so code that branches on it behaves the same on every implementation.
 */
async function expectNotFound(pending: Promise<unknown>): Promise<void> {
  const error = await pending.then(() => undefined, (reason: unknown) => reason)
  expect(error).toBeInstanceOf(Error)
  expect(isFsError(error, "NotFound")).toBe(true)
}

async function expectAlreadyExists(pending: Promise<unknown>): Promise<void> {
  const error = await pending.then(() => undefined, (reason: unknown) => reason)
  expect(error).toBeInstanceOf(Error)
  expect(isFsError(error, "AlreadyExists")).toBe(true)
}

/** A port, an existing empty folder to work in, and how to dispose of both. */
export interface FileSystemFixture {
  fs: FileSystemPort
  /** Absolute path of an existing, empty folder that belongs to this case alone. */
  root: string
  /** The permission bits (`& 0o777`) of `path`, `undefined` when unknown. */
  modeOf(path: string): Promise<number | undefined>
  /** The process umask masking a new file's mode; `0` for the in-memory fake, which has none. */
  umask: number
  close(): Promise<void>
}

/** The permission bits of `path`; fails where the platform has none, instead of passing unseen. */
export async function permissionBits(path: string): Promise<number> {
  const { mode } = await Deno.stat(path)
  if (mode === null) throw new Error("this platform reports no file permissions")
  return mode & 0o777
}

/**
 * The umask new files under `root` get, read from a probe folder made with every bit asked for.
 * `Deno.umask()` would need a `--allow-sys` grant the integration tier does not give.
 */
export async function processUmask(root: string): Promise<number> {
  const probe = `${root}/.umask-probe`
  await Deno.mkdir(probe, { mode: 0o777 })
  const bits = await permissionBits(probe)
  await Deno.remove(probe)
  return 0o777 & ~bits
}

/** Opens a fresh fixture for one case. */
export type OpenFileSystem = () => Promise<FileSystemFixture>

/** Runs `body` on a fresh fixture and closes it, whether the body passed or not. */
async function withFixture(
  open: OpenFileSystem,
  body: (
    fs: FileSystemPort,
    root: string,
    modeOf: FileSystemFixture["modeOf"],
    umask: number,
  ) => Promise<void>,
): Promise<void> {
  const fixture = await open()
  try {
    await body(fixture.fs, fixture.root, fixture.modeOf, fixture.umask)
  } finally {
    await fixture.close()
  }
}

/** What an implementation leaves out of the contract, each case checked instead of skipped. */
export interface FileSystemContractOptions {
  /**
   * `false` for an implementation whose `lock` always rejects because its runtime has no file lock
   * (`nodeFileSystem`): the lock cases then check that it rejects, instead of that it locks.
   */
  locks?: boolean
}

/** Registers the contract suite for one implementation. */
export function describeFileSystemContract(
  name: string,
  open: OpenFileSystem,
  { locks = true }: FileSystemContractOptions = {},
): void {
  describe(`${name} (file system contract)`, () => {
    it("writeText replaces the whole content of an existing file", async () => {
      await withFixture(open, async (fs, root) => {
        const path = `${root}/a.txt`
        await fs.writeText(path, "a longer first version")
        await fs.writeText(path, "short")
        expect(await fs.readText(path)).toBe("short")
        expect(await fs.exists(path)).toBe(true)
      })
    })

    it("refuses to write, append, rename or lock into a folder that does not exist", async () => {
      await withFixture(open, async (fs, root) => {
        await expectNotFound(fs.writeText(`${root}/missing/a.txt`, "x"))
        await expectNotFound(fs.appendText(`${root}/missing/a.txt`, "x"))
        await fs.writeText(`${root}/source.txt`, "kept")
        await expectNotFound(fs.rename(`${root}/source.txt`, `${root}/missing/a.txt`))
        // Not `NotFound`: `nodeFileSystem` has no lock and always rejects with a plain error.
        await expect(fs.lock(`${root}/missing/.job.lock`)).rejects.toThrow()
        expect(await fs.exists(`${root}/missing`)).toBe(false)
        expect(await fs.readText(`${root}/source.txt`)).toBe("kept")
      })
    })

    it("appendText creates a missing file, then adds to its end", async () => {
      await withFixture(open, async (fs, root) => {
        const path = `${root}/log.jsonl`
        await fs.appendText(path, "one\n")
        await fs.appendText(path, "two\n")
        expect(await fs.readText(path)).toBe("one\ntwo\n")
      })
    })

    it("rename over an existing file replaces it and removes the source", async () => {
      await withFixture(open, async (fs, root) => {
        await fs.writeText(`${root}/target.json`, "old")
        await fs.writeText(`${root}/target.json.tmp`, "new")
        await fs.rename(`${root}/target.json.tmp`, `${root}/target.json`)
        expect(await fs.readText(`${root}/target.json`)).toBe("new")
        expect(await fs.exists(`${root}/target.json.tmp`)).toBe(false)
      })
    })

    it("rename of a missing source rejects and leaves the target alone", async () => {
      await withFixture(open, async (fs, root) => {
        await fs.writeText(`${root}/target.json`, "kept")
        await expectNotFound(fs.rename(`${root}/absent`, `${root}/target.json`))
        expect(await fs.readText(`${root}/target.json`)).toBe("kept")
      })
    })

    it("remove deletes a file, and a missing path is not an error", async () => {
      await withFixture(open, async (fs, root) => {
        const path = `${root}/gone.txt`
        await fs.writeText(path, "x")
        await fs.remove(path)
        expect(await fs.exists(path)).toBe(false)
        expect(await fs.readText(path)).toBeNull()
        await fs.remove(path)
        await fs.remove(`${root}/never-existed/either`)
      })
    })

    it("mkdirp creates the folder and every missing parent, and runs twice", async () => {
      await withFixture(open, async (fs, root) => {
        await fs.mkdirp(`${root}/a/b/c`)
        await fs.mkdirp(`${root}/a/b/c`)
        expect(await fs.exists(`${root}/a`)).toBe(true)
        expect(await fs.exists(`${root}/a/b`)).toBe(true)
        expect(await fs.exists(`${root}/a/b/c`)).toBe(true)
        await fs.writeText(`${root}/a/b/c/file.txt`, "x")
        expect(await fs.readText(`${root}/a/b/c/file.txt`)).toBe("x")
      })
    })

    it("readDir lists one level, with a file's size in bytes", async () => {
      await withFixture(open, async (fs, root) => {
        await fs.mkdirp(`${root}/sub/deeper`)
        await fs.writeText(`${root}/sub/inner.txt`, "x")
        await fs.writeText(`${root}/top.txt`, "ü€") // 2 + 3 bytes, 2 UTF-16 code units
        const entries = await fs.readDir(root)
        entries.sort((left, right) => left.name.localeCompare(right.name))
        expect(entries).toEqual([
          { name: "sub", isDirectory: true, isFile: false },
          { name: "top.txt", isDirectory: false, isFile: true, size: 5 },
        ])
        expect(await fs.readDir(`${root}/absent`)).toEqual([])
      })
    })

    if (!locks) {
      it("lock rejects, since this runtime has no file lock", async () => {
        await withFixture(open, async (fs, root) => {
          await expect(fs.lock(`${root}/.job.lock`)).rejects.toThrow("no file lock")
        })
      })
    } else {
      it("lock refuses a second holder until the first releases", async () => {
        await withFixture(open, async (fs, root) => {
          const path = `${root}/.job.lock`
          const first = await fs.lock(path)
          expect(first).not.toBeNull()
          expect(await fs.lock(path)).toBeNull()
          await first!.release()
          await first!.release()
          const second = await fs.lock(path)
          expect(second).not.toBeNull()
          await second!.release()
        })
      })

      it("lock leaves an empty lock file behind, as the real one does", async () => {
        await withFixture(open, async (fs, root) => {
          const path = `${root}/.job.lock`
          const handle = await fs.lock(path)
          expect(await fs.readText(path)).toBe("")
          await handle!.release()
          expect(await fs.exists(path)).toBe(true)
        })
      })
    }

    // The byte, stream and folder methods are optional on the port, but every implementation here
    // has them: a missing one fails these cases with a TypeError instead of skipping them.

    it("writeBytes and readBytes round-trip bytes that are not valid UTF-8", async () => {
      await withFixture(open, async (fs, root) => {
        const path = `${root}/blob.bin`
        const data = new Uint8Array([0xff, 0x00, 0xfe, 0x80, 0x41])
        await fs.writeText(path, "a longer first version")
        await fs.writeBytes!(path, data)
        expect(await fs.readBytes!(path)).toEqual(data)
        expect(await fs.readDir(root)).toEqual([
          { name: "blob.bin", isDirectory: false, isFile: true, size: 5 },
        ])
        expect(await fs.readBytes!(`${root}/absent.bin`)).toBeNull()
      })
    })

    it("readBytes returns the UTF-8 bytes of a file written as text", async () => {
      await withFixture(open, async (fs, root) => {
        await fs.writeText(`${root}/a.txt`, "ü€")
        expect(await fs.readBytes!(`${root}/a.txt`)).toEqual(new TextEncoder().encode("ü€"))
      })
    })

    it("writeStream writes every chunk, replaces old content and returns the byte count", async () => {
      await withFixture(open, async (fs, root) => {
        const path = `${root}/upload.bin`
        await fs.writeText(path, "a longer first version than the upload")
        const chunks = [new Uint8Array([1, 2, 3]), new Uint8Array([0xff]), new Uint8Array([4, 5])]
        expect(await fs.writeStream!(path, ReadableStream.from(chunks))).toBe(6)
        expect(await fs.readBytes!(path)).toEqual(new Uint8Array([1, 2, 3, 0xff, 4, 5]))
        const stream = await fs.readStream!(path)
        expect(new Uint8Array(await new Response(stream).arrayBuffer())).toEqual(
          new Uint8Array([1, 2, 3, 0xff, 4, 5]),
        )
        expect(await fs.readStream!(`${root}/absent.bin`)).toBeNull()
      })
    })

    it("writeStream rejects when its source errors", async () => {
      await withFixture(open, async (fs, root) => {
        const source = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1]))
            controller.error(new Error("connection reset"))
          },
        })
        await expect(fs.writeStream!(`${root}/cut.bin`, source)).rejects.toThrow()
      })
    })

    it("writeBytes and writeStream refuse a folder that does not exist", async () => {
      await withFixture(open, async (fs, root) => {
        await expect(fs.writeBytes!(`${root}/missing/a.bin`, new Uint8Array([1]))).rejects
          .toThrow()
        await expect(
          fs.writeStream!(`${root}/missing/b.bin`, ReadableStream.from([new Uint8Array([1])])),
        ).rejects.toThrow()
        expect(await fs.exists(`${root}/missing`)).toBe(false)
      })
    })

    it("writeStream cancels its source when opening the file fails", async () => {
      await withFixture(open, async (fs, root) => {
        let cancelled = false
        const source = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1]))
          },
          cancel() {
            cancelled = true
          },
        })
        await expect(fs.writeStream!(`${root}/missing/b.bin`, source)).rejects.toThrow()
        expect(cancelled).toBe(true)
      })
    })

    it("makeTempDir creates a new empty folder in the parent, a different one each call", async () => {
      await withFixture(open, async (fs, root) => {
        const first = await fs.makeTempDir!(root)
        const second = await fs.makeTempDir!(root)
        expect(first).not.toBe(second)
        expect(first.startsWith(`${root}/`)).toBe(true)
        expect(await fs.readDir(first)).toEqual([])
        expect((await fs.readDir(root)).map((entry) => entry.isDirectory)).toEqual([true, true])
        await expectNotFound(fs.makeTempDir!(`${root}/missing`))
      })
    })

    it("readBytes with a range reads from the offset, at most length bytes, nothing past the end", async () => {
      await withFixture(open, async (fs, root) => {
        const path = `${root}/log.jsonl`
        await fs.writeBytes!(path, new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]))
        expect(await fs.readBytes!(path, { offset: 4 })).toEqual(new Uint8Array([4, 5, 6, 7, 8, 9]))
        expect(await fs.readBytes!(path, { offset: 4, length: 3 })).toEqual(
          new Uint8Array([4, 5, 6]),
        )
        expect(await fs.readBytes!(path, { length: 2 })).toEqual(new Uint8Array([0, 1]))
        expect(await fs.readBytes!(path, { offset: 8, length: 5 })).toEqual(new Uint8Array([8, 9]))
        expect(await fs.readBytes!(path, { offset: 10 })).toEqual(new Uint8Array())
        expect(await fs.readBytes!(path, { offset: 50 })).toEqual(new Uint8Array())
        // Reading from the old size returns only what was appended since.
        await fs.appendText(path, "new\n")
        expect(await fs.readBytes!(path, { offset: 10 })).toEqual(new TextEncoder().encode("new\n"))
        expect(await fs.readBytes!(`${root}/absent.bin`, { offset: 1 })).toBeNull()
      })
    })

    it("readBytes rejects a negative or fractional offset or length", async () => {
      await withFixture(open, async (fs, root) => {
        const path = `${root}/a.bin`
        await fs.writeBytes!(path, new Uint8Array([1, 2, 3]))
        await expect(fs.readBytes!(path, { offset: -1 })).rejects.toThrow("non-negative integer")
        await expect(fs.readBytes!(path, { length: 1.5 })).rejects.toThrow("non-negative integer")
        await expect(fs.readBytes!(path, { offset: NaN })).rejects.toThrow("non-negative integer")
      })
    })

    it("readBytes from an offset reads a range longer than one read chunk", async () => {
      await withFixture(open, async (fs, root) => {
        const path = `${root}/big.bin`
        const data = new Uint8Array(200_000).map((_, index) => index % 251)
        await fs.writeBytes!(path, data)
        expect(await fs.readBytes!(path, { offset: 70_001 })).toEqual(data.slice(70_001))
        expect(await fs.readBytes!(path, { offset: 1, length: 150_000 })).toEqual(
          data.slice(1, 150_001),
        )
      })
    })

    it("stat reports a file's size and recent mtime, a folder's kind, and null for a missing path", async () => {
      await withFixture(open, async (fs, root) => {
        const before = Date.now()
        await fs.writeText(`${root}/a.txt`, "ü€") // 5 bytes
        await fs.mkdirp(`${root}/sub`)
        const file = await fs.stat!(`${root}/a.txt`)
        expect(file).toMatchObject({ isFile: true, isDirectory: false, size: 5 })
        // Deno's `node:fs` already reports whole milliseconds, so on this tier this line cannot
        // catch a `nodeFileSystem` that keeps real Node's fraction.
        expect(Number.isInteger(file!.mtimeMs)).toBe(true)
        // Slack for a file system clock that rounds to whole seconds.
        expect(file!.mtimeMs).toBeGreaterThanOrEqual(before - 2000)
        expect(file!.mtimeMs).toBeLessThanOrEqual(Date.now() + 2000)
        expect(await fs.stat!(`${root}/sub`)).toMatchObject({ isFile: false, isDirectory: true })
        expect(await fs.stat!(`${root}/absent`)).toBeNull()
      })
    })

    it("sync keeps a written file's content, and a missing file rejects with NotFound", async () => {
      await withFixture(open, async (fs, root) => {
        await fs.writeText(`${root}/a.txt`, "kept")
        await fs.sync!(`${root}/a.txt`)
        expect(await fs.readText(`${root}/a.txt`)).toBe("kept")
        await expectNotFound(fs.sync!(`${root}/absent.txt`))
      })
    })

    it("sync flushes a folder, so a rename into it is kept", async () => {
      await withFixture(open, async (fs, root) => {
        await fs.mkdirp(`${root}/sub`)
        await fs.writeText(`${root}/sub/a.txt`, "kept")
        await fs.sync!(`${root}/sub`)
        expect(await fs.readText(`${root}/sub/a.txt`)).toBe("kept")
        await expectNotFound(fs.sync!(`${root}/absent`))
      })
    })

    it("sync flushes a file its owner may only read", async () => {
      await withFixture(open, async (fs, root) => {
        await fs.writeText(`${root}/ro.txt`, "kept", { mode: 0o444 })
        // Root, or the in-memory fake, may write the file anyway, so a sync that opens it for
        // writing would pass too: the case proves nothing there and says so.
        if (await fs.appendText(`${root}/ro.txt`, "").then(() => true, () => false)) {
          console.warn(
            "skipped: this file system lets the process write a read-only file (root, a fake)",
          )
          return
        }
        await fs.sync!(`${root}/ro.txt`)
        expect(await fs.readText(`${root}/ro.txt`)).toBe("kept")
      })
    })

    it("a mode applies only to the file a write creates", async () => {
      await withFixture(open, async (fs, root, modeOf, umask) => {
        const writes = {
          text: (path: string, mode: number) => fs.writeText(path, "x", { mode }),
          bytes: (path: string, mode: number) =>
            fs.writeBytes!(path, new Uint8Array([1]), { mode }),
          stream: (path: string, mode: number) =>
            fs.writeStream!(path, ReadableStream.from([new Uint8Array([1])]), { mode }),
        }
        for (const [name, write] of Object.entries(writes)) {
          const path = `${root}/${name}.bin`
          await write(path, 0o600)
          expect(await modeOf(path)).toBe(0o600)
          await write(path, 0o644)
          expect(await modeOf(path)).toBe(0o600)
          const wide = `${root}/${name}.wide`
          await write(wide, 0o666)
          expect(await modeOf(wide)).toBe(0o666 & ~umask)
        }
      })
    })

    it("remove of the same empty folder twice at once resolves both", async () => {
      await withFixture(open, async (fs, root) => {
        await fs.mkdirp(`${root}/gone`)
        await Promise.all([fs.remove(`${root}/gone`), fs.remove(`${root}/gone`)])
        expect(await fs.exists(`${root}/gone`)).toBe(false)
      })
    })

    it("remove deletes an empty folder and rejects one with content", async () => {
      await withFixture(open, async (fs, root) => {
        await fs.mkdirp(`${root}/empty`)
        await fs.remove(`${root}/empty`)
        expect(await fs.exists(`${root}/empty`)).toBe(false)
        await fs.mkdirp(`${root}/full`)
        await fs.writeText(`${root}/full/a.txt`, "kept")
        await expect(fs.remove(`${root}/full`)).rejects.toThrow()
        expect(await fs.readText(`${root}/full/a.txt`)).toBe("kept")
      })
    })

    it("removeTree removes a folder with everything in it, and a missing path is not an error", async () => {
      await withFixture(open, async (fs, root) => {
        await fs.mkdirp(`${root}/job/nested`)
        await fs.writeText(`${root}/job/a.txt`, "a")
        await fs.writeBytes!(`${root}/job/nested/b.bin`, new Uint8Array([1]))
        await fs.writeText(`${root}/kept.txt`, "kept")
        await fs.removeTree!(`${root}/job`)
        expect(await fs.exists(`${root}/job`)).toBe(false)
        expect(await fs.exists(`${root}/job/nested/b.bin`)).toBe(false)
        expect(await fs.readText(`${root}/kept.txt`)).toBe("kept")
        await fs.removeTree!(`${root}/job`)
      })
    })

    it(
      "realPath resolves an existing file and directory, and rejects a missing path with NotFound",
      async () => {
        await withFixture(open, async (fs, root) => {
          await fs.mkdirp(`${root}/sub`)
          await fs.writeText(`${root}/sub/a.txt`, "hi")
          const fileReal = await fs.realPath!(`${root}/sub/a.txt`)
          const dirReal = await fs.realPath!(`${root}/sub/`)
          expect(fileReal.endsWith("/sub/a.txt")).toBe(true)
          expect(dirReal.endsWith("/sub")).toBe(true)
          await expectNotFound(fs.realPath!(`${root}/absent`))
        })
      },
    )

    it(
      "openRead streams a regular file from offset 0 or a non-zero offset, including past 64 KiB",
      async () => {
        await withFixture(open, async (fs, root) => {
          const path = `${root}/big.bin`
          const data = new Uint8Array(100_000).map((_, index) => index % 251)
          await fs.writeBytes!(path, data)

          const full = await fs.openRead!(path)
          expect(full).not.toBeNull()
          expect(full!.size).toBe(data.byteLength)
          expect(full!.mtimeMs === null || Number.isInteger(full!.mtimeMs)).toBe(true)
          expect(new Uint8Array(await new Response(full!.body).arrayBuffer())).toEqual(data)
          full!.close()
          full!.close()

          const partial = await fs.openRead!(path, { offset: 70_001 })
          expect(partial).not.toBeNull()
          expect(partial!.size).toBe(data.byteLength)
          expect(new Uint8Array(await new Response(partial!.body).arrayBuffer())).toEqual(
            data.slice(70_001),
          )
          partial!.close()
        })
      },
    )

    it("openRead yields empty body when offset is at or past EOF", async () => {
      await withFixture(open, async (fs, root) => {
        const path = `${root}/small.bin`
        await fs.writeBytes!(path, new Uint8Array([1, 2, 3, 4]))

        for (const offset of [4, 20]) {
          const handle = await fs.openRead!(path, { offset })
          expect(handle).not.toBeNull()
          expect(handle!.size).toBe(4)
          expect(new Uint8Array(await new Response(handle!.body).arrayBuffer())).toEqual(
            new Uint8Array(),
          )
          handle!.close()
        }
      })
    })

    it("openRead rejects invalid offsets with RangeError", async () => {
      await withFixture(open, async (fs, root) => {
        const path = `${root}/a.bin`
        await fs.writeBytes!(path, new Uint8Array([1, 2, 3]))
        for (const offset of [-1, 1.5, NaN, Infinity]) {
          await expect(fs.openRead!(path, { offset })).rejects.toThrow("non-negative integer")
        }
      })
    })

    it("openRead returns null for a missing path or directory", async () => {
      await withFixture(open, async (fs, root) => {
        await fs.mkdirp(`${root}/dir`)
        expect(await fs.openRead!(`${root}/missing.bin`)).toBeNull()
        expect(await fs.openRead!(`${root}/dir`)).toBeNull()
      })
    })

    it("openRead handle close is idempotent after cancel and direct close", async () => {
      await withFixture(open, async (fs, root) => {
        const path = `${root}/cancel.bin`
        await fs.writeBytes!(path, new Uint8Array(100_000).fill(7))
        const handle = await fs.openRead!(path)
        expect(handle).not.toBeNull()
        await handle!.body.cancel()
        handle!.close()
        handle!.close()
      })
    })

    it(
      "makeTempFile creates distinct 0o600 files with prefix and suffix, and rejects bad args",
      async () => {
        await withFixture(open, async (fs, root, modeOf) => {
          const first = await fs.makeTempFile!(root, { prefix: "pre-", suffix: ".tmp" })
          const second = await fs.makeTempFile!(root, { prefix: "pre-", suffix: ".tmp" })
          const plain = await fs.makeTempFile!(root)
          expect(first).not.toBe(second)
          for (const path of [first, second]) {
            expect(path.startsWith(`${root}/pre-`)).toBe(true)
            expect(path.endsWith(".tmp")).toBe(true)
            expect(await modeOf(path)).toBe(0o600)
            expect(await fs.readBytes!(path)).toEqual(new Uint8Array())
          }
          expect(plain.startsWith(`${root}/`)).toBe(true)
          expect(await modeOf(plain)).toBe(0o600)
          await expectNotFound(fs.makeTempFile!(`${root}/missing`))
          for (const bad of ["a/b", "a\\b", "a\0b"]) {
            await expect(fs.makeTempFile!(root, { prefix: bad })).rejects.toBeInstanceOf(RangeError)
            await expect(fs.makeTempFile!(root, { suffix: bad })).rejects.toBeInstanceOf(RangeError)
          }
        })
      },
    )

    it(
      "chmod sets exact permission bits ignoring umask, and rejects missing paths with NotFound",
      async () => {
        await withFixture(open, async (fs, root, modeOf) => {
          const file = `${root}/mode.txt`
          await fs.writeText(file, "x", { mode: 0o600 })
          expect(await modeOf(file)).toBe(0o600)
          await fs.chmod!(file, 0o644)
          expect(await modeOf(file)).toBe(0o644)
          // `0o660` keeps group write even under umask `0o022`, proving umask does not mask chmod.
          await fs.chmod!(file, 0o660)
          expect(await modeOf(file)).toBe(0o660)
          await fs.chmod!(file, 0o600)
          expect(await modeOf(file)).toBe(0o600)
          const dir = `${root}/dir`
          await fs.mkdirp(dir, { mode: 0o700 })
          await fs.chmod!(dir, 0o750)
          expect(await modeOf(dir)).toBe(0o750)
          await expectNotFound(fs.chmod!(`${root}/absent`, 0o600))
        })
      },
    )

    it(
      "link creates a hard link atomically and leaves one winner under concurrent calls",
      async () => {
        await withFixture(open, async (fs, root) => {
          const src = `${root}/src.txt`
          const dst = `${root}/dst.txt`
          await fs.writeText(src, "secret")
          await fs.link!(src, dst)
          expect(await fs.readText(dst)).toBe("secret")
          expect(await fs.readText(src)).toBe("secret")
          await expectAlreadyExists(fs.link!(src, dst))
          await expectNotFound(fs.link!(`${root}/missing.txt`, `${root}/out.txt`))
          await expectNotFound(fs.link!(src, `${root}/missing/out.txt`))

          const raceDst = `${root}/race.txt`
          const results = await Promise.allSettled(
            Array.from({ length: 16 }, () => fs.link!(src, raceDst)),
          )
          const winners = results.filter((result) => result.status === "fulfilled")
          const losers = results.filter((result) => result.status === "rejected")
          expect(winners).toHaveLength(1)
          expect(losers).toHaveLength(15)
          for (const loser of losers) {
            expect(isFsError(loser.reason, "AlreadyExists")).toBe(true)
          }
          expect(await fs.readText(raceDst)).toBe("secret")
        })
      },
    )

    it(
      "lstat reports regular files and directories with isSymlink false, and null when absent",
      async () => {
        await withFixture(open, async (fs, root) => {
          await fs.writeText(`${root}/a.txt`, "ü€")
          await fs.mkdirp(`${root}/sub`)
          const file = await fs.lstat!(`${root}/a.txt`)
          expect(file).toMatchObject({
            isFile: true,
            isDirectory: false,
            isSymlink: false,
            size: 5,
          })
          expect(Number.isInteger(file!.mtimeMs)).toBe(true)
          expect(await fs.lstat!(`${root}/sub`)).toMatchObject({
            isFile: false,
            isDirectory: true,
            isSymlink: false,
          })
          expect(await fs.lstat!(`${root}/absent`)).toBeNull()
        })
      },
    )
  })
}
