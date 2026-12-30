import { assertEquals, assertRejects } from "@std/assert"
import { parseRange, windowStream } from "./range.ts"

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

Deno.test("windowStream: zero length cancels the source and closes once", async () => {
  let cancelled = false
  let closed = 0
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.of(42))
    },
    cancel() {
      cancelled = true
    },
  })
  const stream = windowStream({ body, close: () => closed++ }, 0, 0)
  assertEquals(await stream.getReader().read(), { done: true, value: undefined })
  assertEquals(cancelled, true)
  assertEquals(closed, 1)
})

Deno.test("windowStream: early EOF sends only available bytes and closes once", async () => {
  let closed = 0
  const body = ReadableStream.from([Uint8Array.of(42)])
  const stream = windowStream({ body, close: () => closed++ }, 0, 2)
  assertEquals(await new Response(stream).bytes(), Uint8Array.of(42))
  assertEquals(closed, 1)
})

Deno.test("windowStream: cancellation forwards the reason and closes once", async () => {
  let cancelled: unknown
  let closed = 0
  const body = new ReadableStream<Uint8Array>({
    cancel(reason) {
      cancelled = reason
    },
  })
  const stream = windowStream({ body, close: () => closed++ }, 0, 2)
  await stream.cancel("client aborted")
  assertEquals(cancelled, "client aborted")
  assertEquals(closed, 1)
})

Deno.test("windowStream: cancelling during a pending read closes once", async () => {
  let closed = 0
  const started = Promise.withResolvers<void>()
  const body = new ReadableStream<Uint8Array>({
    pull() {
      started.resolve()
    },
  }, { highWaterMark: 0 })
  const reader = windowStream({ body, close: () => closed++ }, 0, 2).getReader()
  const pending = reader.read()
  await started.promise
  await reader.cancel()
  await pending
  assertEquals(closed, 1)
})

Deno.test("windowStream: a failed read errors the stream and closes once", async () => {
  let closed = 0
  const body = new ReadableStream<Uint8Array>({
    pull() {
      throw new Error("disk read failed")
    },
  })
  const stream = windowStream({ body, close: () => closed++ }, 0, 2)
  await assertRejects(() => stream.getReader().read(), Error, "disk read failed")
  assertEquals(closed, 1)
})
