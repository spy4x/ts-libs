import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"

import { fileSystemOver, fsErrorOver, type RuntimeHost } from "./_runtime-host.ts"
import { fakeFs } from "./_fake-fs.ts"
import { denoFileSystem } from "./deno-fs.ts"
import { fsError, isFsError, nodeFileSystem, runtimeFileSystem } from "./runtime-fs.ts"

describe("fileSystemOver", () => {
  const ports = () => ({ deno: fakeFs({ "/a.txt": "deno" }), node: fakeFs({ "/a.txt": "node" }) })

  it("uses the Deno port on Deno, even where process is defined too, and the Node port on Node and Bun", async () => {
    const both = ports()
    const deno = fileSystemOver(() => ({ Deno: {}, process: {} }), both)
    const node = fileSystemOver(() => ({ process: {} }), both)
    expect(await deno.readText("/a.txt")).toBe("deno")
    expect(await node.readText("/a.txt")).toBe("node")
    expect(await deno.realPath!("/a.txt")).toBe("/a.txt")
    expect(await node.realPath!("/a.txt")).toBe("/a.txt")
    const denoHandle = await deno.openRead!("/a.txt")
    expect(new TextDecoder().decode(await new Response(denoHandle!.body).arrayBuffer())).toBe(
      "deno",
    )
    denoHandle!.close()
    const nodeHandle = await node.openRead!("/a.txt")
    expect(new TextDecoder().decode(await new Response(nodeHandle!.body).arrayBuffer())).toBe(
      "node",
    )
    nodeHandle!.close()
    expect(both.deno.calls.map((call) => call.op)).toEqual(["readText", "realPath", "openRead"])
    expect(both.node.calls.map((call) => call.op)).toEqual(["readText", "realPath", "openRead"])
  })

  it("hands every method, the optional ones too, to the chosen port", async () => {
    const both = ports()
    const fs = fileSystemOver(() => ({ process: {} }), both)
    await fs.mkdirp("/job", { mode: 0o700 })
    expect(both.node.modes.get("/job")).toBe(0o700)
    const dir = await fs.makeTempDir!("/job")
    await fs.writeBytes!(`${dir}/b.bin`, new Uint8Array([1, 2]))
    expect(await fs.readBytes!(`${dir}/b.bin`, { offset: 1 })).toEqual(new Uint8Array([2]))
    expect(await fs.stat!(`${dir}/b.bin`)).toMatchObject({ isFile: true, size: 2 })
    await fs.sync!(`${dir}/b.bin`)
    const real = await fs.realPath!(`${dir}/b.bin`)
    expect(real).toBe(`${dir}/b.bin`)
    const handle = await fs.openRead!(`${dir}/b.bin`, { offset: 1 })
    expect(new Uint8Array(await new Response(handle!.body).arrayBuffer())).toEqual(
      new Uint8Array([2]),
    )
    handle!.close()
    const tempFile = await fs.makeTempFile!(dir, { prefix: "k-", suffix: ".tmp" })
    await fs.chmod!(tempFile, 0o644)
    expect(both.node.modes.get(tempFile)).toBe(0o644)
    await fs.link!(tempFile, `${dir}/linked.tmp`)
    expect(await fs.lstat!(`${dir}/linked.tmp`)).toMatchObject({ isFile: true, isSymlink: false })
    await fs.removeTree!("/job")
    expect(both.node.calls.map((call) => call.op)).toEqual([
      "mkdirp",
      "makeTempDir",
      "writeBytes",
      "readBytes",
      "stat",
      "sync",
      "realPath",
      "openRead",
      "makeTempFile",
      "chmod",
      "link",
      "lstat",
      "removeTree",
    ])
    expect(both.deno.calls).toEqual([])
  })

  it("picks the runtime again on every call", async () => {
    const both = ports()
    let host: RuntimeHost = { Deno: {} }
    const fs = fileSystemOver(() => host, both)
    expect(await fs.readText("/a.txt")).toBe("deno")
    host = { process: {} }
    expect(await fs.readText("/a.txt")).toBe("node")
  })

  it("throws on a runtime with neither Deno nor process", () => {
    expect(() => fileSystemOver(() => ({}), ports()).exists("/a.txt")).toThrow(
      "unsupported runtime",
    )
    expect(() => fileSystemOver(() => ({}), ports()).realPath!("/a.txt")).toThrow(
      "unsupported runtime",
    )
    expect(() => fileSystemOver(() => ({}), ports()).openRead!("/a.txt")).toThrow(
      "unsupported runtime",
    )
    expect(() => fileSystemOver(() => ({}), ports()).makeTempFile!("/tmp")).toThrow(
      "unsupported runtime",
    )
    expect(() => fileSystemOver(() => ({}), ports()).chmod!("/a.txt", 0o600)).toThrow(
      "unsupported runtime",
    )
    expect(() => fileSystemOver(() => ({}), ports()).link!("/a.txt", "/b.txt")).toThrow(
      "unsupported runtime",
    )
    expect(() => fileSystemOver(() => ({}), ports()).lstat!("/a.txt")).toThrow(
      "unsupported runtime",
    )
  })
})

describe("runtimeFileSystem", () => {
  it("reads a file on Deno", async () => {
    const path = new URL(import.meta.url).pathname
    expect(await runtimeFileSystem.readText(path)).toBe(await denoFileSystem.readText(path))
  })
})

describe("nodeFileSystem", () => {
  it("refuses to lock, since Node and Bun have no file lock", async () => {
    await expect(nodeFileSystem.lock("/tmp/never.lock")).rejects.toThrow("no file lock")
  })

  it(
    "openRead handle close is idempotent after EOF, cancel and repeated direct close",
    async () => {
      const path = decodeURIComponent(new URL(import.meta.url).pathname)
      const afterEof = await nodeFileSystem.openRead!(path)
      expect(afterEof).not.toBeNull()
      await new Response(afterEof!.body).arrayBuffer()
      afterEof!.close()
      afterEof!.close()

      const afterCancel = await nodeFileSystem.openRead!(path)
      expect(afterCancel).not.toBeNull()
      await afterCancel!.body.cancel()
      afterCancel!.close()
      afterCancel!.close()
    },
  )

  it("lstat and readDir identify a symlink without following it and rethrow ENOTDIR", async () => {
    const symlinkDir = decodeURIComponent(
      new URL("../../server/env-age64/__fixtures__/symlink-discovery", import.meta.url).pathname,
    )
    const thisFile = decodeURIComponent(new URL(import.meta.url).pathname)
    expect(await nodeFileSystem.lstat!(`${symlinkDir}/.env`)).toMatchObject({
      isDirectory: false,
      isFile: false,
      isSymlink: true,
    })
    expect(await nodeFileSystem.lstat!(thisFile)).toMatchObject({
      isDirectory: false,
      isFile: true,
      isSymlink: false,
    })
    expect(await nodeFileSystem.lstat!(`${symlinkDir}/missing`)).toBeNull()
    const error = await nodeFileSystem.lstat!(`${thisFile}/nested`).catch(
      (thrown: unknown) => thrown,
    )
    expect(isFsError(error, "NotADirectory")).toBe(true)

    const entries = await nodeFileSystem.readDir(symlinkDir)
    const link = entries.find((entry) => entry.name === ".env")
    const target = entries.find((entry) => entry.name === "real-target.env")
    expect(link).toEqual({ name: ".env", isDirectory: false, isFile: false, isSymlink: true })
    expect("isSymlink" in target!).toBe(false)
  })
})

describe("fsErrorOver", () => {
  const denoHost: RuntimeHost = { Deno: { errors: Deno.errors }, process: {} }
  const nodeHost: RuntimeHost = { process: {} }

  it("makes Deno's own error class on Deno, so instanceof checks keep working", () => {
    expect(fsErrorOver(denoHost, "NotFound", "gone")).toBeInstanceOf(Deno.errors.NotFound)
    expect(fsErrorOver(denoHost, "AlreadyExists", "there")).toBeInstanceOf(
      Deno.errors.AlreadyExists,
    )
    expect(fsErrorOver(denoHost, "WriteZero", "stuck")).toBeInstanceOf(Deno.errors.WriteZero)
    expect(fsErrorOver(denoHost, "IsADirectory", "folder")).toBeInstanceOf(
      Deno.errors.IsADirectory,
    )
    expect(fsErrorOver(denoHost, "NotADirectory", "file")).toBeInstanceOf(
      Deno.errors.NotADirectory,
    )
  })

  it("makes an Error named after the kind with Node's code on Node and Bun", () => {
    const missing = fsErrorOver(nodeHost, "NotFound", "gone") as Error & { code?: string }
    expect([missing.name, missing.code, missing.message]).toEqual(["NotFound", "ENOENT", "gone"])
    const there = fsErrorOver(nodeHost, "AlreadyExists", "there") as Error & { code?: string }
    expect([there.name, there.code]).toEqual(["AlreadyExists", "EEXIST"])
    const stuck = fsErrorOver(nodeHost, "WriteZero", "stuck") as Error & { code?: string }
    expect([stuck.name, stuck.code]).toEqual(["WriteZero", undefined])
    const folder = fsErrorOver(nodeHost, "IsADirectory", "folder") as Error & { code?: string }
    expect([folder.name, folder.code]).toEqual(["IsADirectory", "EISDIR"])
    const file = fsErrorOver(nodeHost, "NotADirectory", "file") as Error & { code?: string }
    expect([file.name, file.code]).toEqual(["NotADirectory", "ENOTDIR"])
  })
})

describe("isFsError", () => {
  it("recognises the kind from Deno, from Node's code, and from fsError on every runtime", () => {
    const nodeMissing = Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" })
    expect(isFsError(new Deno.errors.NotFound("gone"), "NotFound")).toBe(true)
    expect(isFsError(nodeMissing, "NotFound")).toBe(true)
    expect(isFsError(fsErrorOver({ process: {} }, "WriteZero", "stuck"), "WriteZero")).toBe(true)
    expect(isFsError(fsError("AlreadyExists", "there"), "AlreadyExists")).toBe(true)
  })

  it("recognises IsADirectory and NotADirectory from Node's EISDIR and ENOTDIR", () => {
    const folder = Object.assign(new Error("EISDIR: illegal operation"), { code: "EISDIR" })
    const file = Object.assign(new Error("ENOTDIR: not a directory"), { code: "ENOTDIR" })
    expect(isFsError(folder, "IsADirectory")).toBe(true)
    expect(isFsError(file, "NotADirectory")).toBe(true)
    expect(isFsError(folder, "NotADirectory")).toBe(false)
    expect(isFsError(file, "IsADirectory")).toBe(false)
  })

  it("rejects another kind, another code and anything that is not an Error", () => {
    expect(isFsError(new Deno.errors.NotFound("gone"), "AlreadyExists")).toBe(false)
    expect(isFsError(Object.assign(new Error("denied"), { code: "EACCES" }), "NotFound")).toBe(
      false,
    )
    expect(isFsError({ name: "NotFound", code: "ENOENT" }, "NotFound")).toBe(false)
    expect(isFsError(null, "NotFound")).toBe(false)
  })
})
