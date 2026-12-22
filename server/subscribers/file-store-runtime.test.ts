/**
 * The file store's temporary file names, written without `Deno.*` so the test runs unchanged on
 * Deno, Node and Bun (#1172).
 */

import { expect } from "@std/expect"
import { fakeFs } from "../../platform/server/_fake-fs.ts"
import { processId } from "@spy4x/platform/server/process"
import { createFileSubscriberStore } from "./file-store.ts"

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
