import { expect } from "@std/expect"
import { runHourly } from "./hourly.ts"

const commit = "a".repeat(40)
const self = { number: 60, event: "cron", cron: "hourly", branch: "main", commit }
const earlier = { ...self, number: 59 }

async function markers(fetchImpl: typeof fetch) {
  const writes: string[] = []
  await runHourly(60, commit, fetchImpl, (value) => {
    writes.push(value)
    return Promise.resolve()
  })
  return writes
}

const history = (rows: unknown) => markers(() => Promise.resolve(Response.json(rows)))

Deno.test("the first hourly runs all checks", async () => {
  expect(await history([self])).toEqual([])
})

for (const status of ["pending", "running", "failure", "success", "killed"]) {
  Deno.test(`an earlier ${status} hourly skips the duplicate`, async () => {
    expect(await history([self, { ...earlier, status }])).toEqual(["59"])
  })
}

Deno.test("the lowest number runs even when later ticks start first", async () => {
  expect(await history([{ ...self, number: 61 }, self])).toEqual([])
})

for (
  const [field, value] of Object.entries({
    branch: "other",
    event: "push",
    cron: "nightly",
    commit: "b".repeat(40),
  })
) {
  Deno.test(`a different ${field} does not suppress the suite`, async () => {
    expect(await history([self, { ...earlier, [field]: value }])).toEqual([])
  })
}

Deno.test("the earliest hourly wins across a full page", async () => {
  const pages = [
    [
      self,
      earlier,
      ...Array.from({ length: 48 }, (_, i) => ({
        ...self,
        cron: "nightly",
        number: 58 - i,
      })),
    ],
    [{ ...self, number: 10 }],
  ]
  let page = 0
  const writes = await markers((url) => {
    expect(String(url)).toBe(
      "https://ci.antonshubin.com/api/repos/10/pipelines" +
        `?event=cron&branch=main&perPage=50&page=${++page}`,
    )
    return Promise.resolve(Response.json(pages[page - 1]))
  })
  expect(writes).toEqual(["10"])
})

for (
  const [reason, rows] of Object.entries({
    missing: [earlier],
    mismatch: [{ ...self, cron: "nightly" }],
    invalid: [self, { ...earlier, commit: "a" }],
    malformed: {},
  })
) {
  Deno.test(`${reason} history fails the check`, async () => {
    await expect(history(rows)).rejects.toThrow()
  })
}

Deno.test("HTTP errors fail the check", async () => {
  await expect(markers(() => Promise.resolve(Response.json([self], { status: 503 }))))
    .rejects.toThrow("503")
})

Deno.test("network errors fail the check", async () => {
  await expect(markers(() => Promise.reject(new Error("offline")))).rejects.toThrow("offline")
})
