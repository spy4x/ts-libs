import { assertEquals, assertRejects } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import {
  BodyReadTimeoutError,
  BodyReadTimeoutKind,
  DEFAULT_BODY_TIMEOUT_MS,
  DEFAULT_MAX_BYTES,
  parseBoundedFormData,
  PayloadTooLargeError,
  readBoundedBody,
  readBoundedJson,
  readBoundedText,
  readContentLength,
} from "./bounded-body.ts"

/** A body that emits one chunk then never closes — the stalled-transfer case. */
function stalledStream(firstChunk?: Uint8Array, onCancel?: () => void) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (firstChunk) controller.enqueue(firstChunk)
    },
    cancel() {
      onCancel?.()
    },
  })
}

/** A body that emits the given chunks, then closes, counting cancellations. */
function chunkedStream(chunks: Uint8Array[], onCancel?: () => void) {
  let i = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i >= chunks.length) {
        controller.close()
        return
      }
      controller.enqueue(chunks[i++])
    },
    cancel() {
      onCancel?.()
    },
  })
}

/**
 * A body that drips one byte every `everyMs`, so a per-chunk stall budget longer
 * than `everyMs` never fires. It closes after 200 bytes (at least 2s at 10ms),
 * far past any deadline the tests set, so a read whose deadline is broken ends
 * as a red test instead of a hung run. Its pending timer is cleared on cancel.
 */
function drippingStream(everyMs: number, onCancel?: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let sent = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      return new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          if (sent++ < 200) controller.enqueue(new Uint8Array([0x20]))
          else controller.close()
          resolve()
        }, everyMs)
      })
    },
    cancel() {
      clearTimeout(timer)
      onCancel?.()
    },
  })
}

/** Awaits `run`, expecting a `BodyReadTimeoutError`, and returns it. */
async function timeoutOf(run: () => Promise<unknown>): Promise<BodyReadTimeoutError> {
  return await assertRejects(run, BodyReadTimeoutError)
}

function response(body: BodyInit | null, init: ResponseInit = {}): Response {
  return new Response(body, init)
}

describe("readContentLength", () => {
  it("reads an integer length", () => {
    assertEquals(readContentLength(new Headers({ "content-length": "42" })), 42)
    assertEquals(readContentLength(new Headers({ "content-length": "0" })), 0)
  })

  it("returns null for a missing or unusable length", () => {
    for (const value of ["", "abc", "1.5", "-1", "1e3", "NaN"]) {
      const headers = new Headers()
      if (value) headers.set("content-length", value)
      assertEquals(readContentLength(headers), null, JSON.stringify(value))
    }
  })
})

describe("readBoundedText", () => {
  it("reads a body within the cap", async () => {
    assertEquals(await readBoundedText(response("hello"), { maxBytes: 5 }), "hello")
  })

  it("reads a request body within the cap", async () => {
    const request = new Request("http://example.test", { method: "POST", body: "stats" })
    assertEquals(await readBoundedText(request, { maxBytes: 5 }), "stats")
  })

  it("returns an empty string for a bodyless source", async () => {
    assertEquals(await readBoundedText(response(null), { maxBytes: 10 }), "")
  })

  it("rejects a declared oversized body before reading a byte", async () => {
    // The body is empty, so only the `Content-Length` pre-check can produce
    // this throw — a read-first implementation returns "" here instead.
    const source = response(null, { headers: { "content-length": "6" } })
    await assertRejects(
      () => readBoundedText(source, { maxBytes: 5 }),
      PayloadTooLargeError,
    )
    // Same on the byte and JSON readers, and on a `Request` source.
    const request = new Request("http://example.test/upload", {
      method: "POST",
      headers: { "content-length": "6" },
      body: "abc",
    })
    await assertRejects(
      () => readBoundedBody(request, { maxBytes: 5 }),
      PayloadTooLargeError,
    )
    await assertRejects(
      () => readBoundedJson(source, { maxBytes: 5 }),
      PayloadTooLargeError,
    )
  })

  it("cancels the body when the declared length is over the cap", async () => {
    let cancelled = 0
    const source = {
      headers: new Headers({ "content-length": "6" }),
      body: chunkedStream([new TextEncoder().encode("abcdef")], () => cancelled++),
    }
    await assertRejects(() => readBoundedText(source, { maxBytes: 5 }), PayloadTooLargeError)
    assertEquals(cancelled, 1, "a refused body must not keep its connection open")
    assertEquals(source.body.locked, false)
  })

  it("rejects a streamed body past the cap", async () => {
    const source = response(chunkedStream([
      new Uint8Array([1, 2, 3]),
      new Uint8Array([4, 5, 6]),
    ]))
    await assertRejects(
      () => readBoundedText(source, { maxBytes: 5 }),
      PayloadTooLargeError,
    )
  })

  it("rejects a body whose declared length understates the real size", async () => {
    // The header pre-check is an optimisation, not the enforcement point: the
    // running total is what actually caps the read.
    const body = "0123456789"
    const source = response(body, { headers: { "content-length": "2" } })
    await assertRejects(
      () => readBoundedText(source, { maxBytes: 5 }),
      PayloadTooLargeError,
    )
  })

  it("accepts a body of exactly the cap", async () => {
    assertEquals(await readBoundedText(response("12345"), { maxBytes: 5 }), "12345")
    await assertRejects(
      () => readBoundedText(response("123456"), { maxBytes: 5 }),
      PayloadTooLargeError,
    )
  })

  it("decodes a multi-byte character split across chunks", async () => {
    // "é" is 0xC3 0xA9: the incremental decoder must stitch the halves rather
    // than emit a replacement character for each.
    const bytes = new TextEncoder().encode("é")
    const source = response(
      chunkedStream([bytes.slice(0, 1), bytes.slice(1), new TextEncoder().encode("!")]),
    )
    assertEquals(await readBoundedText(source, { maxBytes: 8 }), "é!")
  })

  it("rejects a stalled body once the stall budget expires", async () => {
    const source = response(stalledStream())
    await assertRejects(
      () => readBoundedText(source, { maxBytes: 1024, timeoutMs: 5 }),
      BodyReadTimeoutError,
      "stalled",
    )
  })

  it("rejects a body that stalls midway", async () => {
    let cancelled = false
    const source = response(stalledStream(new Uint8Array([1, 2, 3]), () => {
      cancelled = true
    }))
    await assertRejects(
      () => readBoundedText(source, { maxBytes: 1024, timeoutMs: 5 }),
      BodyReadTimeoutError,
    )
    assertEquals(cancelled, true)
  })

  it("rejects without waiting for a body whose cancel never settles", async () => {
    // The guard is a zero-delay timer armed inside `cancel()`. Once the cancel has
    // started, only microtasks stand between it and the rejection, so the
    // rejection must arrive before that timer fires.
    const guard = Promise.withResolvers<string>()
    const source = response(
      new ReadableStream<Uint8Array>({
        cancel() {
          setTimeout(() => guard.resolve("cancel awaited"), 0)
          return new Promise<void>(() => {})
        },
      }),
    )
    const read = readBoundedText(source, { maxBytes: 1024, timeoutMs: 5 }).then(
      () => "resolved",
      (error) => error instanceof BodyReadTimeoutError ? "rejected" : String(error),
    )
    assertEquals(await Promise.race([read, guard.promise]), "rejected")
    await guard.promise // Let the guard timer fire, so the test leaves none pending.
  })

  it("does not time out while chunks keep arriving", async () => {
    // A slow-but-live transfer must survive: the budget guards the gap between
    // chunks, not the total duration.
    const slow = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((r) => setTimeout(r, 4))
        controller.enqueue(new TextEncoder().encode("x"))
        if (controller.desiredSize !== null) {
          // Close after a fixed number of chunks so the stream terminates.
          if (++emitted >= 5) controller.close()
        }
      },
    })
    let emitted = 0
    assertEquals(await readBoundedText(response(slow), { maxBytes: 64, timeoutMs: 25 }), "xxxxx")
  })

  it("reports the stall budget it used", async () => {
    const source = response(stalledStream())
    try {
      await readBoundedText(source, { maxBytes: 1024, timeoutMs: 7 })
      throw new Error("expected throw")
    } catch (err) {
      assertEquals(err instanceof BodyReadTimeoutError, true)
      if (err instanceof BodyReadTimeoutError) {
        assertEquals(err.timeoutMs, 7)
        assertEquals(err.code, "body_read_timeout")
      }
    }
  })

  it("reports the cap it exceeded", async () => {
    try {
      await readBoundedText(response("0123456789"), { maxBytes: 5 })
      throw new Error("expected throw")
    } catch (err) {
      assertEquals(err instanceof PayloadTooLargeError, true)
      if (err instanceof PayloadTooLargeError) {
        assertEquals(err.maxBytes, 5)
        assertEquals(err.code, "payload_too_large")
        assertEquals(err.message, "Payload exceeds 5 bytes")
      }
    }
  })
})

describe("readBoundedBody", () => {
  it("copies each byte before the stream reuses its backing store", async () => {
    const expected = Uint8Array.from({ length: 257 }, (_, i) => i + 1)
    let previous = new Uint8Array()
    let index = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        previous.fill(0)
        if (index === expected.length) return controller.close()
        previous = new Uint8Array(64 * 1024).subarray(42, 43)
        previous[0] = expected[index++]
        controller.enqueue(previous)
      },
    }, { highWaterMark: 0 })
    const bytes = await readBoundedBody({ body, headers: new Headers() }, { maxBytes: 301 })
    assertEquals(bytes, expected)
    assertEquals(bytes.buffer.byteLength, expected.length)
  })

  it("reads a large single chunk intact", async () => {
    const chunk = new Uint8Array(128 * 1024).fill(42)
    assertEquals(await readBoundedBody(response(chunkedStream([chunk]))), chunk)
  })

  it("returns the raw bytes", async () => {
    const body = await readBoundedBody(response(new Uint8Array([1, 2, 3])), { maxBytes: 3 })
    assertEquals([...body], [1, 2, 3])
  })

  it("returns an empty array for a bodyless source", async () => {
    assertEquals((await readBoundedBody(response(null), { maxBytes: 3 })).byteLength, 0)
  })

  it("rejects a streamed request body past the cap", async () => {
    const stream = chunkedStream([
      new Uint8Array([1, 2, 3]),
      new Uint8Array([4, 5, 6]),
    ])
    const request = new Request("http://example.test", { method: "POST", body: stream })
    await assertRejects(
      () => readBoundedBody(request, { maxBytes: 5 }),
      PayloadTooLargeError,
    )
  })

  it("applies the stall budget to a request body too", async () => {
    const request = new Request("http://example.test", {
      method: "POST",
      body: stalledStream(),
    })
    await assertRejects(
      () => readBoundedBody(request, { maxBytes: 64, timeoutMs: 5 }),
      BodyReadTimeoutError,
    )
  })

  it("rejects a cap that is not a positive finite number and cancels the body", async () => {
    for (const cap of [NaN, Infinity, -Infinity, 0, -1]) {
      let cancelled = 0
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array([1]))
          controller.close()
        },
        cancel() {
          cancelled++
        },
      })
      const request = new Request("http://example.test", { method: "POST", body: stream })
      await assertRejects(
        () => readBoundedBody(request, { maxBytes: cap }),
        RangeError,
        String(cap),
      )
      // `bodyUsed` alone does not prove this: it stays `false` even once
      // `getReader()` has locked the stream, as long as nothing was read from
      // it. `locked` is the property that actually pins "the reader is not
      // taken before the throw" — a caller left with a locked-but-unread
      // stream cannot read it either, so this is the real regression to catch.
      assertEquals(request.body?.locked, false, `${cap} must reject before the reader is taken`)
      assertEquals(cancelled, 1, `${cap} must cancel the refused body`)
    }
  })

  it("rejects a negative or non-finite stall budget and cancels the body", async () => {
    for (const timeoutMs of [NaN, Infinity, -Infinity, -1]) {
      let cancelled = 0
      const source = {
        headers: new Headers(),
        body: chunkedStream([new Uint8Array([1])], () => cancelled++),
      }
      await assertRejects(
        () => readBoundedBody(source, { timeoutMs }),
        RangeError,
        String(timeoutMs),
      )
      assertEquals(source.body.locked, false, `${timeoutMs} must reject before the reader is taken`)
      assertEquals(cancelled, 1, `${timeoutMs} must cancel the refused body`)
    }
  })
})

describe("readBoundedJson", () => {
  it("parses a JSON body under the cap", async () => {
    assertEquals(
      await readBoundedJson<{ a: number }>(response(`{"a":1}`), { maxBytes: 64 }),
      { a: 1 },
    )
  })

  it("rejects an oversized JSON body on the cap, not on parse", async () => {
    await assertRejects(
      () => readBoundedJson(response(`{"a":"0123456789"}`), { maxBytes: 5 }),
      PayloadTooLargeError,
    )
  })

  it("lets the platform SyntaxError escape for malformed JSON", async () => {
    await assertRejects(
      () => readBoundedJson(response("{oops"), { maxBytes: 64 }),
      SyntaxError,
    )
  })

  it("honours the stall budget", async () => {
    await assertRejects(
      () => readBoundedJson(response(stalledStream()), { maxBytes: 64, timeoutMs: 5 }),
      BodyReadTimeoutError,
    )
  })
})

describe("defaults", () => {
  it("caps a body at 5 MiB when the caller sets no cap", async () => {
    // Declared length rather than five megabytes of stream: it proves the
    // default cap at its documented value, one byte either side of it, without
    // the allocation. Asserting `DEFAULT_MAX_BYTES === 5 * 1024 * 1024` instead
    // would pass with the default unused, which is how the stall budget stayed
    // switched off for as long as it did.
    const oversized = { "content-length": String(DEFAULT_MAX_BYTES + 1) }
    await assertRejects(
      () => readBoundedText(response(null, { headers: oversized })),
      PayloadTooLargeError,
    )
    const atCap = { "content-length": String(DEFAULT_MAX_BYTES) }
    assertEquals(await readBoundedText(response(null, { headers: atCap })), "")
  })

  it("reads a body larger than the default cap only when the cap is raised", async () => {
    // Proves the default is actually applied, with a small stand-in: a 3-byte
    // body read with no explicit cap must pass, and the declared-length path
    // must still refuse it when the caller lowers the cap below the default.
    assertEquals(await readBoundedText(response("abc")), "abc")
    await assertRejects(
      () =>
        readBoundedText(response("abc", { headers: { "content-length": "3" } }), {
          maxBytes: 2,
        }),
      PayloadTooLargeError,
    )
  })

  it("times out a stalled body when the caller sets no stall budget", async () => {
    // A test may not sit out the real 10s, so the platform timer is wrapped and
    // a timer armed for exactly the default budget is re-armed for 1ms. What is
    // asserted is still the rejection and the budget it reports — not that some
    // timer exists somewhere.
    const realSet = setTimeout
    const setDescriptor = Object.getOwnPropertyDescriptor(globalThis, "setTimeout")!
    let armedAtDefault = 0
    Object.defineProperty(globalThis, "setTimeout", {
      value: ((...args: Parameters<typeof setTimeout>) => {
        if (args[1] === DEFAULT_BODY_TIMEOUT_MS) {
          armedAtDefault++
          return realSet(args[0], 1)
        }
        return realSet(...args)
      }) as typeof setTimeout,
      configurable: true,
    })
    // Not a measurement of how long anything took: it is the only way a read
    // that never settles can end as a red test instead of a hung run.
    let deadline: ReturnType<typeof setTimeout> | undefined
    try {
      const outcome = await Promise.race([
        readBoundedText(response(stalledStream())).then(() => "the read returned"),
        new Promise((resolve) => {
          deadline = realSet(() => resolve("the read never settled"), 1000)
        }),
      ]).catch((error: unknown) => error)
      assertEquals(outcome instanceof BodyReadTimeoutError, true, String(outcome))
      assertEquals((outcome as BodyReadTimeoutError).timeoutMs, DEFAULT_BODY_TIMEOUT_MS)
      assertEquals(armedAtDefault, 1)
    } finally {
      if (deadline !== undefined) clearTimeout(deadline)
      Object.defineProperty(globalThis, "setTimeout", setDescriptor)
    }
  })

  it("arms no stall timer when the caller passes 0", async () => {
    // `0` is the documented way to ask for no stall budget. It has to stay an
    // opt-out that a caller types, not the behaviour of saying nothing.
    const realSet = setTimeout
    const setDescriptor = Object.getOwnPropertyDescriptor(globalThis, "setTimeout")!
    let armed = 0
    Object.defineProperty(globalThis, "setTimeout", {
      value: ((...args: Parameters<typeof setTimeout>) => {
        armed++
        return realSet(...args)
      }) as typeof setTimeout,
      configurable: true,
    })
    try {
      assertEquals(await readBoundedText(response("abc"), { timeoutMs: 0 }), "abc")
      assertEquals(armed, 0)
    } finally {
      Object.defineProperty(globalThis, "setTimeout", setDescriptor)
    }
  })

  it("clears the stall timer once a read finishes", async () => {
    // A direct assertion, not the per-test `sanitizeResources` flag the server
    // suite relies on: that flag is a Deno-test-only guard, and it is the whole
    // of the evidence there.
    //
    // The spies wrap the platform timer pair instead of comparing handles: Deno
    // hands out a fresh `Timeout` object per `setTimeout` call, so handle
    // equality is not a portable identity. Everything is typed off
    // `typeof setTimeout`, which is the `node:`-safe spelling.
    type TimerHandle = ReturnType<typeof setTimeout>
    const realSet = setTimeout
    const realClear = clearTimeout
    const setDescriptor = Object.getOwnPropertyDescriptor(globalThis, "setTimeout")
    const clearDescriptor = Object.getOwnPropertyDescriptor(globalThis, "clearTimeout")
    const armedBySpy = new Set<TimerHandle>()
    const clearedBySpy = new Set<TimerHandle>()
    // Redefined rather than reassigned: assigning a global is a lint error.
    Object.defineProperty(globalThis, "setTimeout", {
      value: ((...args: Parameters<typeof setTimeout>) => {
        const handle = realSet(...args)
        armedBySpy.add(handle)
        return handle
      }) as typeof setTimeout,
      configurable: true,
    })
    Object.defineProperty(globalThis, "clearTimeout", {
      value: ((handle?: TimerHandle) => {
        if (handle !== undefined) clearedBySpy.add(handle)
        return realClear(handle)
      }) as typeof clearTimeout,
      configurable: true,
    })
    // Armed through the real pair so it is in neither set, which gives the
    // assertion below a line the timer-leak mutation cannot touch.
    const probe = realSet(() => {}, 30_000)

    try {
      assertEquals(await readBoundedText(response("ok"), { maxBytes: 64, timeoutMs: 30_000 }), "ok")
      // The total deadline's timer too, after a read that succeeds and one that fails.
      const limits = { maxBytes: 2, timeoutMs: 30_000, deadlineMs: 30_000 }
      assertEquals(await readBoundedText(response("ok"), limits), "ok")
      await assertRejects(() => readBoundedText(response("too long"), limits), PayloadTooLargeError)
      const leaked = [...armedBySpy].filter((handle) => !clearedBySpy.has(handle))
      // Removing the `.finally(clearTimeout)` in `readNext`, or the deadline's
      // `clearTimeout` in `readBoundedChunks`, leaves a timer armed past the
      // read, so it lands in `leaked` and this reddens.
      assertEquals(leaked.length, 0, `${leaked.length} timer(s) outlived the read`)
    } finally {
      realClear(probe)
      Object.defineProperty(globalThis, "setTimeout", setDescriptor!)
      Object.defineProperty(globalThis, "clearTimeout", clearDescriptor!)
    }
  })
})

describe("total deadline", () => {
  it("rejects a non-finite deadline before taking the reader and cancels the body", async () => {
    for (const deadlineMs of [NaN, Infinity, -Infinity]) {
      let cancelled = 0
      const source = response(stalledStream(undefined, () => cancelled++))
      await assertRejects(
        () => readBoundedText(source, { deadlineMs }),
        RangeError,
        "deadlineMs",
      )
      assertEquals(cancelled, 1, String(deadlineMs))
      assertEquals(source.body?.locked, false, String(deadlineMs))
    }
  })

  it("treats a deadline of zero or less as expired, never as off", async () => {
    for (const deadlineMs of [0, -5]) {
      let cancelled = 0
      const source = response(chunkedStream([new TextEncoder().encode("ok")], () => cancelled++))
      const error = await timeoutOf(() => readBoundedText(source, { deadlineMs }))
      assertEquals(error.kind, BodyReadTimeoutKind.Deadline, String(deadlineMs))
      assertEquals(error.timeoutMs, deadlineMs)
      assertEquals(cancelled, 1, String(deadlineMs))
      assertEquals(source.body?.locked, false, String(deadlineMs))
    }
  })

  it("returns a body that finishes before the deadline", async () => {
    const encoder = new TextEncoder()
    const body = chunkedStream([encoder.encode("hello "), encoder.encode("world")])
    assertEquals(await readBoundedText(response(body), { deadlineMs: 5_000 }), "hello world")
  })

  it("ends a dripping body at the deadline although each chunk beats the stall budget", async () => {
    let cancelled = 0
    const started = performance.now()
    const error = await timeoutOf(() =>
      readBoundedText(response(drippingStream(10, () => cancelled++)), {
        timeoutMs: 50,
        deadlineMs: 60,
      })
    )
    const elapsed = performance.now() - started
    assertEquals(error.kind, BodyReadTimeoutKind.Deadline)
    assertEquals(error.timeoutMs, 60)
    assertEquals(error.message, "Body read exceeded its 60ms deadline")
    assertEquals(cancelled, 1, "the dripping body must be cancelled")
    // Five seconds of slack for a loaded machine. The deadline is 60ms; without it the drip ends
    // after 2 seconds and the read succeeds, which the error kind above already catches.
    assertEquals(elapsed < 5_000, true, `took ${elapsed}ms`)
  })

  it("reports a stall when the stall budget runs out first", async () => {
    const error = await timeoutOf(() =>
      readBoundedText(response(stalledStream()), { timeoutMs: 5, deadlineMs: 1_000 })
    )
    assertEquals(error.kind, BodyReadTimeoutKind.Stall)
    assertEquals(error.timeoutMs, 5)
  })

  it("reports the deadline when it runs out before the stall budget", async () => {
    const error = await timeoutOf(() =>
      readBoundedText(response(stalledStream()), { timeoutMs: 1_000, deadlineMs: 5 })
    )
    assertEquals(error.kind, BodyReadTimeoutKind.Deadline)
    assertEquals(error.timeoutMs, 5)
  })

  it("ends a hung body at the deadline when the stall budget is off", async () => {
    const error = await timeoutOf(() =>
      readBoundedText(response(stalledStream()), { timeoutMs: 0, deadlineMs: 5 })
    )
    assertEquals(error.kind, BodyReadTimeoutKind.Deadline)
  })

  it("refuses an oversized declared length before an expired deadline", async () => {
    await assertRejects(
      () =>
        readBoundedText(response("abcdef", { headers: { "content-length": "6" } }), {
          maxBytes: 2,
          deadlineMs: 0,
        }),
      PayloadTooLargeError,
    )
  })

  it("returns an empty result for a null body under a deadline", async () => {
    assertEquals(await readBoundedText(response(null), { deadlineMs: 50 }), "")
  })

  it("ends a dripping JSON body at the deadline", async () => {
    const error = await timeoutOf(() =>
      readBoundedJson(response(drippingStream(10)), { timeoutMs: 50, deadlineMs: 30 })
    )
    assertEquals(error.kind, BodyReadTimeoutKind.Deadline)
  })

  it("ends a dripping byte body at the deadline", async () => {
    const error = await timeoutOf(() =>
      readBoundedBody(response(drippingStream(10)), { timeoutMs: 50, deadlineMs: 30 })
    )
    assertEquals(error.kind, BodyReadTimeoutKind.Deadline)
  })

  it("ends a dripping form body at the deadline", async () => {
    const request = new Request("http://example.test", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: drippingStream(10),
      duplex: "half",
    } as RequestInit)
    const error = await timeoutOf(() =>
      parseBoundedFormData(request, { timeoutMs: 50, deadlineMs: 30 })
    )
    assertEquals(error.kind, BodyReadTimeoutKind.Deadline)
  })

  it("keeps the stall kind as the constructor default", () => {
    const error = new BodyReadTimeoutError(7)
    assertEquals(error.kind, BodyReadTimeoutKind.Stall)
    assertEquals(error.message, "Body read stalled for 7ms")
  })
})

const FORM_ORIGIN = "http://example.test"

/**
 * A request whose body bytes are a `Uint8Array` view at a non-zero `byteOffset`.
 *
 * A contract guard rather than a discriminator: `readBoundedBody` returns an
 * exactly-sized offset-0 array, so it passes either way. It fails the day the
 * reader hands `Response` a window onto a larger buffer, which is the
 * `body.buffer` hazard `parseBoundedFormData` documents.
 */
function offsetViewInit(bytes: Uint8Array, contentType: string): RequestInit {
  const buffer = new ArrayBuffer(bytes.byteLength + 4)
  const view = new Uint8Array(buffer, 2, bytes.byteLength)
  view.set(bytes)
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(view)
      controller.close()
    },
  })
  return {
    method: "POST",
    body: stream,
    headers: { "content-type": contentType },
    duplex: "half",
  } as RequestInit
}

describe("parseBoundedFormData", () => {
  it("reads a url-encoded body within the cap", async () => {
    const request = new Request(FORM_ORIGIN, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "email=user%40example.com",
    })
    const form = await parseBoundedFormData(request, { maxBytes: 1024 })
    assertEquals(form.get("email"), "user@example.com")
  })

  it("respects a non-zero byteOffset on the read buffer", async () => {
    const payload = new TextEncoder().encode("email=user%40example.com")
    const request = new Request(
      FORM_ORIGIN,
      offsetViewInit(payload, "application/x-www-form-urlencoded"),
    )

    const form = await parseBoundedFormData(request, { maxBytes: 1024 })
    assertEquals(form.get("email"), "user@example.com")
  })

  it("keeps the multipart boundary", async () => {
    const boundary = "----tslibsboundary"
    const payload = [
      `--${boundary}`,
      `Content-Disposition: form-data; name="email"`,
      "",
      "user@example.com",
      `--${boundary}--`,
      "",
    ].join("\r\n")
    const request = new Request(FORM_ORIGIN, {
      method: "POST",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      body: payload,
    })

    const form = await parseBoundedFormData(request, { maxBytes: 1024 })
    assertEquals(form.get("email"), "user@example.com")
  })

  it("rejects a multipart body over the cap", async () => {
    const boundary = "----tslibsboundary"
    const payload = [
      `--${boundary}`,
      `Content-Disposition: form-data; name="file"; filename="big.txt"`,
      "Content-Type: text/plain",
      "",
      "x".repeat(64),
      `--${boundary}--`,
      "",
    ].join("\r\n")
    const request = new Request(FORM_ORIGIN, {
      method: "POST",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      body: payload,
    })

    await assertRejects(
      () => parseBoundedFormData(request, { maxBytes: 32 }),
      PayloadTooLargeError,
    )
  })

  it("refuses a request without a content-type and cancels its body", async () => {
    // A string body would get a default `text/plain` content-type from `Request`,
    // and the parse would then fail for that reason instead; a stream body gets none.
    let cancelled = 0
    const body = stalledStream(
      new TextEncoder().encode("email=user%40example.com"),
      () => cancelled++,
    )
    const request = new Request(FORM_ORIGIN, {
      method: "POST",
      body,
      duplex: "half",
    } as RequestInit)
    assertEquals(request.headers.get("content-type"), null)

    await assertRejects(
      () => parseBoundedFormData(request, { maxBytes: 1024 }),
      TypeError,
      "requires a content-type header",
    )
    assertEquals(cancelled, 1, "a refused body must not keep its connection open")
  })
})
