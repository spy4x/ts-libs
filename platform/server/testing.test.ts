// The public entry point a consumer's tests import. The file-system contract itself runs on the
// same function in `_fake-fs.test.ts`; this file proves the subpath resolves and works as its
// JSDoc example shows.

import { expect } from "@std/expect"
import { memoryFileSystem } from "@spy4x/platform/server/testing"

Deno.test("memoryFileSystem is importable from the testing subpath and records its calls", async () => {
  const fs = memoryFileSystem({ "/data/state.json": "{}" })
  await fs.writeText("/data/next.json", `{"n":1}`)
  expect(fs.files.get("/data/next.json")).toBe(`{"n":1}`)
  expect(fs.calls.map((call) => call.op)).toEqual(["writeText"])
})
