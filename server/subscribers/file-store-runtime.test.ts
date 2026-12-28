/**
 * The file store's temporary file names, written without `Deno.*` so the test runs unchanged on
 * Deno, Node and Bun (#1172).
 */

import { expect } from "@std/expect"
import { fakeFs } from "../../platform/server/_fake-fs.ts"
import { processId } from "@spy4x/platform/server/process"
import { nodeFileSystem, runtimeFileSystem } from "@spy4x/platform/server/runtime-fs"
import { createFileSendLog } from "./file-send-log.ts"
import { createFileSubscriberStore } from "./file-store.ts"

const hasDeno = Boolean((globalThis as { Deno?: unknown }).Deno)

Deno.test("createFileSubscriberStore names its temporary files after the process id", async () => {
  const fs = fakeFs()
  const store = createFileSubscriberStore({ path: "/data/subscribers.json", fs, lockRetryMs: 1 })
  const result = await store.add({
    email: "ada@example.com",
    key: "k",
    mark: "m",
    issuedAt: 0,
    at: new Date(0),
  })
  expect(result).toBe("added")
  const temps = fs.calls.filter((call) => call.op === "writeText").map((call) => call.path)
  expect(temps.length).toBe(1)
  expect(temps[0].startsWith(`/data/subscribers.json.${processId()}.1.`)).toBe(true)
  expect(await store.count()).toBe(1)
})

Deno.test(
  "createFileSubscriberStore and createFileSendLog require advisory locking at construction",
  () => {
    const path = "/data/newsletter.json"
    // nodeFileSystem never has advisory locking on any runtime.
    expect(() => createFileSubscriberStore({ path, fs: nodeFileSystem })).toThrow(
      /advisory file lock/,
    )
    expect(() => createFileSendLog({ path, fs: nodeFileSystem })).toThrow(/advisory file lock/)

    if (hasDeno) {
      expect(() => createFileSubscriberStore({ path })).not.toThrow()
      expect(() => createFileSubscriberStore({ path, fs: runtimeFileSystem })).not.toThrow()
      expect(() => createFileSendLog({ path })).not.toThrow()
      expect(() => createFileSendLog({ path, fs: runtimeFileSystem })).not.toThrow()
    } else {
      expect(() => createFileSubscriberStore({ path })).toThrow(/advisory file lock/)
      expect(() => createFileSubscriberStore({ path, fs: runtimeFileSystem })).toThrow(
        /advisory file lock/,
      )
      expect(() => createFileSendLog({ path })).toThrow(/advisory file lock/)
      expect(() => createFileSendLog({ path, fs: runtimeFileSystem })).toThrow(/advisory file lock/)
    }

    // A custom fs with lock() still constructs on every runtime.
    const fs = fakeFs()
    expect(() => createFileSubscriberStore({ path, fs })).not.toThrow()
    expect(() => createFileSendLog({ path, fs })).not.toThrow()
  },
)
