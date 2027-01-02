// `nodeFileSystem` on a real folder, held to the same `FileSystemPort` contract as
// `denoFileSystem` (`deno-fs.integration.test.ts`). It runs on Deno's `node:fs/promises`; the PR that
// added it ran the same calls on Node and Bun themselves. `runtimeFileSystem` runs the contract too,
// so every method, the optional ones included, reaches the port it picks.

import { createScratchFolder, removeScratchFolder } from "@integration-testing"
import { expect } from "@std/expect"
import { describeFileSystemContract, permissionBits, processUmask } from "./fs-contract.test.ts"
import { nodeFileSystem, runtimeFileSystem } from "./runtime-fs.ts"

describeFileSystemContract("nodeFileSystem", async () => {
  const root = await createScratchFolder("it_node_fs")
  return {
    fs: nodeFileSystem,
    root,
    modeOf: permissionBits,
    umask: await processUmask(root),
    close: () => removeScratchFolder(root),
  }
}, { locks: false })

describeFileSystemContract("runtimeFileSystem", async () => {
  const root = await createScratchFolder("it_runtime_fs")
  return {
    fs: runtimeFileSystem,
    root,
    modeOf: permissionBits,
    umask: await processUmask(root),
    close: () => removeScratchFolder(root),
  }
})

Deno.test("nodeFileSystem creates a file with the permission bits asked for, as bytes, text or a stream", async () => {
  const root = await createScratchFolder("it_node_fs_mode")
  try {
    await nodeFileSystem.writeText(`${root}/a.json`, "{}", { mode: 0o600 })
    await nodeFileSystem.writeBytes!(`${root}/b.bin`, new Uint8Array([1]), { mode: 0o600 })
    const source = ReadableStream.from([new Uint8Array([1])])
    await nodeFileSystem.writeStream!(`${root}/c.bin`, source, { mode: 0o600 })
    for (const name of ["a.json", "b.bin", "c.bin"]) {
      expect((await Deno.stat(`${root}/${name}`)).mode! & 0o777).toBe(0o600)
    }
    // The control: without a mode the file is readable by more than its owner.
    await nodeFileSystem.writeText(`${root}/open.json`, "{}")
    expect((await Deno.stat(`${root}/open.json`)).mode! & 0o777).not.toBe(0o600)
  } finally {
    await removeScratchFolder(root)
  }
})

Deno.test("nodeFileSystem mkdirp with a mode makes a new folder and an existing one owner-only", async () => {
  const root = await createScratchFolder("it_node_fs_dir_mode")
  try {
    const bits = async (path: string) => (await Deno.stat(path)).mode! & 0o777
    await nodeFileSystem.mkdirp(`${root}/existing`)
    // The control: without a mode the folder is open to more than its owner.
    expect(await bits(`${root}/existing`)).not.toBe(0o700)
    await nodeFileSystem.mkdirp(`${root}/existing`, { mode: 0o700 })
    expect(await bits(`${root}/existing`)).toBe(0o700)
    await nodeFileSystem.mkdirp(`${root}/new/private`, { mode: 0o700 })
    expect(await bits(`${root}/new/private`)).toBe(0o700)
  } finally {
    await removeScratchFolder(root)
  }
})

// Reuse the repo's committed symlink fixture because `test:integration` grants only
// `--allow-write=.volumes`, and `Deno.symlink()` requires unscoped read/write permissions.
Deno.test("nodeFileSystem realPath resolves a symlink to its target canonical path", async () => {
  const dir = decodeURIComponent(
    new URL("../../server/env-age64/__fixtures__/symlink-discovery", import.meta.url).pathname,
  )
  expect(await nodeFileSystem.realPath!(`${dir}/.env`)).toBe(
    await Deno.realPath(`${dir}/real-target.env`),
  )
})

Deno.test("nodeFileSystem and runtimeFileSystem lstat and readDir identify a symlink", async () => {
  const dir = decodeURIComponent(
    new URL("../../server/env-age64/__fixtures__/symlink-discovery", import.meta.url).pathname,
  )
  for (const fs of [nodeFileSystem, runtimeFileSystem]) {
    expect(await fs.lstat!(`${dir}/.env`)).toMatchObject({
      isDirectory: false,
      isFile: false,
      isSymlink: true,
    })
    const entries = await fs.readDir(dir)
    expect(entries.find((entry) => entry.name === ".env")).toEqual({
      name: ".env",
      isDirectory: false,
      isFile: false,
      isSymlink: true,
    })
    expect("isSymlink" in entries.find((entry) => entry.name === "real-target.env")!).toBe(false)
  }
})
