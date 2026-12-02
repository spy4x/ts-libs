import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { withProperties } from "@integration-testing"
import { workingDirectory } from "@spy4x/platform/server/process"
import { runtimeFileSystem } from "@spy4x/platform/server/runtime-fs"
import { LocalStorage } from "./local.ts"
import { createMemoryObjectFs } from "./memory-fs.ts"

describe("LocalStorage.getDownloadURL", () => {
  it("roots a relative base path at the working directory", async () => {
    const storage = new LocalStorage({ basePath: "./file-storage", fs: createMemoryObjectFs() })
    expect(await storage.getDownloadURL("photos", "a/b.png")).toBe(
      `file://${workingDirectory()}/file-storage/photos/a/b.png`,
    )
  })

  it("keeps an absolute base path as it is", async () => {
    const storage = new LocalStorage({ basePath: "/srv/files", fs: createMemoryObjectFs() })
    expect(await storage.getDownloadURL("photos", "a/b.png")).toBe(
      "file:///srv/files/photos/a/b.png",
    )
  })
})

describe("LocalStorage without an fs", () => {
  it("uses the running runtime's file system, which works on Node and Bun too", async () => {
    const asked: string[] = []
    const exists = (path: string) => {
      asked.push(path)
      return Promise.resolve(true)
    }
    await withProperties(runtimeFileSystem, { exists }, async () => {
      expect(await new LocalStorage({ basePath: "/srv" }).doesExist("photos", "a.png")).toBe(true)
    })
    expect(asked).toEqual(["/srv/photos/a.png"])
  })
})
