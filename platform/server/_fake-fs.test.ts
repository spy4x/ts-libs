// The in-memory fake every server module here is tested through, held to the same
// `FileSystemPort` contract that `deno-fs.integration.test.ts` runs on the real disk.

import { expect } from "@std/expect"
import { fakeFs } from "./_fake-fs.ts"
import { describeFileSystemContract } from "./fs-contract.test.ts"
import { isFsError } from "./runtime-fs.ts"

describeFileSystemContract("fakeFs", () => {
  const fs = fakeFs()
  const root = "/scratch"
  return fs.mkdirp(root).then(() => ({
    fs,
    root,
    modeOf: (path) => Promise.resolve(fs.modes.get(path)),
    umask: 0,
    close: () => Promise.resolve(),
  }))
})

Deno.test("fakeFs treats the folders of seeded files as existing", async () => {
  const fs = fakeFs({ "/data/state/now.json": "{}" })
  expect(await fs.exists("/data/state")).toBe(true)
  expect(await fs.exists("/data")).toBe(true)
  await fs.writeText("/data/state/next.json", "{}")
  expect(await fs.readText("/data/state/next.json")).toBe("{}")
})

Deno.test("fakeFs gives a mode to a file it creates, keeps an existing file's, and renames carry it", async () => {
  const fs = fakeFs({ "/data/old.json": "{}" })
  await fs.writeText("/data/new.json", "{}", { mode: 0o600 })
  await fs.writeText("/data/old.json", "{}", { mode: 0o600 })
  expect(fs.modes.get("/data/new.json")).toBe(0o600)
  expect(fs.modes.has("/data/old.json")).toBe(false)
  await fs.rename("/data/new.json", "/data/old.json")
  expect(fs.modes.get("/data/old.json")).toBe(0o600)
  expect(fs.modes.has("/data/new.json")).toBe(false)
})

Deno.test("fakeFs gives a mode to a file it creates as bytes or from a stream", async () => {
  const fs = fakeFs({ "/data/old.bin": "" })
  await fs.writeBytes!("/data/a.bin", new Uint8Array([1]), { mode: 0o600 })
  await fs.writeStream!("/data/b.bin", ReadableStream.from([new Uint8Array([1])]), { mode: 0o600 })
  await fs.writeBytes!("/data/old.bin", new Uint8Array([1]), { mode: 0o600 })
  expect(fs.modes.get("/data/a.bin")).toBe(0o600)
  expect(fs.modes.get("/data/b.bin")).toBe(0o600)
  expect(fs.modes.has("/data/old.bin")).toBe(false)
})

Deno.test("fakeFs moves and removes the exact bytes with the file", async () => {
  const fs = fakeFs({ "/data/x": "" })
  const data = new Uint8Array([0xff, 0x01])
  await fs.writeBytes!("/data/a.bin", data)
  await fs.rename("/data/a.bin", "/data/b.bin")
  expect(await fs.readBytes!("/data/b.bin")).toEqual(data)
  expect(await fs.readBytes!("/data/a.bin")).toBeNull()
  await fs.appendText("/data/b.bin", "A")
  expect(await fs.readBytes!("/data/b.bin")).toEqual(new Uint8Array([0xff, 0x01, 0x41]))
  await fs.writeText("/data/b.bin", "text")
  expect(await fs.readBytes!("/data/b.bin")).toEqual(new TextEncoder().encode("text"))
  await fs.remove("/data/b.bin")
  expect(await fs.readBytes!("/data/b.bin")).toBeNull()
})

Deno.test("fakeFs remove ignores trailing slashes and `/` holds everything", async () => {
  const fs = fakeFs()
  await fs.mkdirp("/scratch/empty")
  await fs.mkdirp("/scratch/full")
  await fs.writeText("/scratch/full/a.txt", "kept")
  await fs.remove("/scratch/empty/")
  expect(await fs.exists("/scratch/empty")).toBe(false)
  await expect(fs.remove("/scratch/full/")).rejects.toThrow()
  expect(await fs.exists("/scratch/full/a.txt")).toBe(true)
  await expect(fs.remove("/")).rejects.toThrow()
  expect(await fs.exists("/scratch")).toBe(true)
})

Deno.test("fakeFs mkdirp gives its mode to the folder whether it is new or existed already", async () => {
  const fs = fakeFs({ "/data/old/a.json": "{}" })
  await fs.mkdirp("/data/old", { mode: 0o700 })
  await fs.mkdirp("/data/new/private", { mode: 0o700 })
  expect(fs.modes.get("/data/old")).toBe(0o700)
  expect(fs.modes.get("/data/new/private")).toBe(0o700)
  expect(fs.modes.has("/data/new")).toBe(false)
  await fs.removeTree!("/data/new")
  expect(fs.modes.has("/data/new/private")).toBe(false)
})

Deno.test("fakeFs stat reports the time of the last write, and a rename keeps it", async () => {
  const fs = fakeFs({ "/data/x": "" })
  fs.now = () => 1_000
  await fs.writeText("/data/a.txt", "one")
  fs.now = () => 2_000
  await fs.appendText("/data/a.txt", "two")
  expect((await fs.stat!("/data/a.txt"))?.mtimeMs).toBe(2_000)
  fs.now = () => 3_000
  await fs.rename("/data/a.txt", "/data/b.txt")
  expect((await fs.stat!("/data/b.txt"))?.mtimeMs).toBe(2_000)
  expect(await fs.stat!("/data/a.txt")).toBeNull()
})

Deno.test("fakeFs lstat and readDir identify symlinks without following them", async () => {
  const fs = fakeFs({ "/data/real.txt": "hello" })
  fs.symlinks.set("/data/link", "/data/real.txt")
  expect(await fs.lstat!("/data/link")).toEqual({
    isDirectory: false,
    isFile: false,
    isSymlink: true,
    size: 0,
    mtimeMs: 0,
  })
  expect(await fs.lstat!("/data/real.txt")).toMatchObject({
    isDirectory: false,
    isFile: true,
    isSymlink: false,
    size: 5,
  })
  const entries = await fs.readDir("/data")
  entries.sort((left, right) => left.name.localeCompare(right.name))
  expect(entries).toEqual([
    { name: "link", isDirectory: false, isFile: false, isSymlink: true },
    { name: "real.txt", isDirectory: false, isFile: true, size: 5 },
  ])
})

Deno.test("fakeFs link refuses an existing symlink and remove deletes symlinks", async () => {
  const fs = fakeFs({ "/data/real.txt": "hello" })
  await fs.mkdirp("/data/nested")
  fs.symlinks.set("/data/link", "/data/target")
  fs.symlinks.set("/data/nested/inner", "/data/target")
  const error = await fs.link!("/data/real.txt", "/data/link").catch((reason: unknown) => reason)
  expect(isFsError(error, "AlreadyExists")).toBe(true)
  expect(fs.symlinks.get("/data/link")).toBe("/data/target")
  await expect(fs.remove("/data/nested")).rejects.toThrow()
  await fs.remove("/data/link")
  expect(await fs.lstat!("/data/link")).toBeNull()
  await fs.removeTree!("/data/nested")
  expect(fs.symlinks.has("/data/nested/inner")).toBe(false)
})
