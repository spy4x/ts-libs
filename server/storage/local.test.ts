import { expect } from "@std/expect"
import { fromFileUrl } from "@std/path"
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

  it("encodes reserved URL characters in filenames", async () => {
    const storage = new LocalStorage({ basePath: "/srv/files", fs: createMemoryObjectFs() })
    const cases: [string, string][] = [
      ["a#b.txt", "file:///srv/files/photos/a%23b.txt"],
      ["a?b.txt", "file:///srv/files/photos/a%3Fb.txt"],
      ["100%.txt", "file:///srv/files/photos/100%25.txt"],
      ["dir with space/a#b.txt", "file:///srv/files/photos/dir%20with%20space/a%23b.txt"],
    ]
    for (const [key, expected] of cases) {
      const downloadUrl = await storage.getDownloadURL("photos", key)
      expect(downloadUrl).toBe(expected)
      expect(await storage.getUploadURL("photos", key)).toBe(expected)
      const parsed = new URL(downloadUrl)
      expect(parsed.hash).toBe("")
      expect(parsed.search).toBe("")
      expect(fromFileUrl(parsed)).toBe(`/srv/files/photos/${key}`)
    }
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
