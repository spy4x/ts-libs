import { assertEquals } from "@std/assert"
import { parseRange } from "./range.ts"

const cases: [string | null, number, ReturnType<typeof parseRange>][] = [
  ["bytes=4-7", 10, { start: 4, end: 7 }],
  ["bytes=7-20", 10, { start: 7, end: 9 }],
  ["bytes=3-", 10, { start: 3, end: 9 }],
  ["bytes=-4", 10, { start: 6, end: 9 }],
  ["bytes=-40", 10, { start: 0, end: 9 }],
  [" bytes=0-0 ", 10, { start: 0, end: 0 }],
  ["bytes=10-", 10, "unsatisfiable"],
  ["bytes=10-12", 10, "unsatisfiable"],
  ["bytes=-0", 10, "unsatisfiable"],
  ["bytes=0-", 0, "unsatisfiable"],
  ["bytes=-5", 0, "unsatisfiable"],
  ["bytes=7-3", 10, undefined],
  ["bytes=0-1,4-5", 10, undefined],
  ["bytes=-", 10, undefined],
  ["items=0-1", 10, undefined],
  ["bytes=a-b", 10, undefined],
  ["", 10, undefined],
  [null, 10, undefined],
]

for (const [header, size, expected] of cases) {
  Deno.test(`parseRange: ${JSON.stringify(header)} of ${size} bytes`, () => {
    assertEquals(parseRange(header, size), expected)
  })
}
