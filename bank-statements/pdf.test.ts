import { expect } from "@std/expect"
import { type } from "arktype"
import { describe, it } from "@std/testing/bdd"
import { FakeTime } from "@std/testing/time"
import { spy } from "jsr:@std/testing@1.0.20/mock"
import { assertLinearGrowth } from "@integration-testing"
import { inflatingPdf } from "./fixtures/make-pdfs.ts"
import { type StatementProfile, statementProfile, verifyStatement } from "./mod.ts"
import {
  DEFAULT_MAX_CHARACTERS,
  DEFAULT_TIMEOUT_MS,
  extractPdfLines,
  NO_TEXT_LAYER_MESSAGE,
  parsePdfStatement,
  type PdfPage,
} from "./pdf.ts"
import { type ReadRequest, WORKER_LOADED, type WorkerMessage } from "./pdf-open.ts"
import { type OpenPdf, type PdfDocument, readPdfLines, tooSlow } from "./pdf-read.ts"
import { definePDFJSModule } from "unpdf"

const FIXTURES = new URL("./fixtures/", import.meta.url)
// The deadline includes worker startup and Deno's first type check of each worker entry.
const FIXTURE_TIMEOUT_MS = 60_000
const bytes = (name: string) => Deno.readFile(new URL(name, FIXTURES))

/** The pages of `name`, failing the test when the fixture is refused. */
async function pages(name: string, change?: [string, string]): Promise<PdfPage[]> {
  let data = await bytes(name)
  if (change) {
    const source = new TextDecoder().decode(data)
    if (!source.includes(change[0])) throw new Error(`${name} has no ${change[0]}`)
    data = new TextEncoder().encode(source.replace(change[0], change[1]))
  }
  const read = await extractPdfLines(data, { timeoutMs: FIXTURE_TIMEOUT_MS })
  if (!read.ok) throw new Error(`${name} was refused: ${read.error.message}`)
  return read.value
}

const base: StatementProfile = {
  id: "019a6000-0000-7000-8000-0000000000f1",
  name: "Example Bank, PDF statement",
  encoding: "utf-8",
  delimiter: ",",
  headerLine: 1,
  date: { column: 0, pattern: "DD.MM.YYYY" },
  amount: { column: 2 },
  numberFormat: { decimal: ".", group: "," },
  currency: { code: "EUR" },
  description: 1,
  balance: 3,
  fingerprint: { headers: [], columns: 4, delimiter: "," },
}

const byColumns: StatementProfile = {
  ...base,
  pdf: {
    columns: [{ from: 0, to: 120 }, { from: 120, to: 340 }, { from: 340, to: 440 }, {
      from: 440,
      to: 600,
    }],
  },
}

const byPattern: StatementProfile = {
  ...base,
  pdf: { pattern: [{ type: "date" }, { type: "text" }, { type: "amount" }, { type: "amount" }] },
}

/** A fake pdf.js document with `numPages` pages, each holding `items`, that records its use. */
function fakeOpener(
  numPages: number,
  items: { str: string; transform: number[]; width: number }[] = [],
) {
  const seen = { pagesRead: 0, opened: 0, destroyed: 0 }
  const open: OpenPdf = () => {
    seen.opened++
    const document: PdfDocument = {
      numPages,
      getPage: () => {
        seen.pagesRead++
        return Promise.resolve({
          streamTextContent: () =>
            new ReadableStream({
              start(controller) {
                controller.enqueue({ items })
                controller.close()
              },
            }),
        })
      },
      loadingTask: { destroy: () => Promise.resolve(void seen.destroyed++) },
    }
    return Promise.resolve(document)
  }
  return { open, seen }
}

/**
 * A fake one-page document whose text streams in as `chunks` chunks of one `text` item each,
 * pulled one at a time, that counts the chunks pulled.
 */
function chunkedOpener(chunks: number, text: string, hangs?: "cancel" | "destroy") {
  const seen = { pulled: 0, cancelled: 0 }
  const open: OpenPdf = () =>
    Promise.resolve({
      numPages: 1,
      getPage: () =>
        Promise.resolve({
          streamTextContent: () =>
            new ReadableStream({
              pull(controller) {
                if (seen.pulled === chunks) return controller.close()
                controller.enqueue({ items: [item(text, 50, 700 - seen.pulled++)] })
              },
              // As pdf.js does: a cancel without an Error reason throws.
              cancel(reason) {
                if (!(reason instanceof Error)) throw new Error("cancel must have a valid reason")
                seen.cancelled++
                if (hangs === "cancel") return new Promise<void>(() => {})
              },
            }, { highWaterMark: 0 }),
        }),
      loadingTask: {
        destroy: () => hangs === "destroy" ? new Promise<void>(() => {}) : Promise.resolve(),
      },
    })
  return { open, seen }
}

const item = (str: string, x: number, y: number) => ({
  str,
  transform: [10, 0, 0, 10, x, y],
  width: str.length * 5,
})

/** One page with one line of `words`, 50 points apart, as `extractPdfLines` would group it. */
const handPage = (words: string[]): PdfPage => ({
  page: 1,
  lines: [{
    line: 1,
    page: 1,
    y: 700,
    text: words.join(" "),
    words: words.map((text, index) => ({ text, x: index * 50, width: 40 })),
  }],
})

describe("extractPdfLines", () => {
  // https://github.com/spy4x/ts-libs/issues/892: pdf.js builds text before yielding a chunk.
  it("refuses compressed text over 4 MiB before opening the PDF, even across streams", async () => {
    const compressed = new Blob(["(a) Tj\n".repeat(400_000)]).stream()
      .pipeThrough(new CompressionStream("deflate"))
    const data = await new Response(compressed).arrayBuffer()
    const stream = (dictionary: string) =>
      new Blob([
        `<< /Length ${data.byteLength} ${dictionary} >>\r\nstream\r\n`,
        data,
        "\nendstream\n",
      ])
    const first = stream("/Filter/FlateDecode")
    const second = stream("/Filter [\n/FlateDecode ]")
    const { open, seen } = fakeOpener(1)
    const single = await readPdfLines(await inflatingPdf(5), {}, open)
    expect(single).toMatchObject({ ok: false, error: { code: "too-large" } })
    for (const parts of [[first, second], [second, second], [first, first]]) {
      const read = await readPdfLines(new Uint8Array(await new Blob(parts).arrayBuffer()), {}, open)
      expect(read).toMatchObject({ ok: false, error: { code: "too-large" } })
    }
    expect(seen.opened).toBe(0)
    const image = stream("/Subtype/Image /Filter/FlateDecode")
    await readPdfLines(new Uint8Array(await new Blob([first, image]).arrayBuffer()), {}, open)
    expect(seen.opened).toBe(1)
  })

  it("leaves broken Flate streams to the PDF parser", async () => {
    const data = new TextEncoder().encode("<< /Filter/FlateDecode >>\nstream\nbad\nendstream")
    let opened = false
    const read = await readPdfLines(data, {}, () => {
      opened = true
      throw new Error("bad PDF")
    })
    expect(opened).toBe(true)
    expect(read).toEqual(refusedAsMalformed)
  })

  it("groups the text fixture's words into numbered lines, left to right, with their x", async () => {
    const read = await pages("statement.pdf")
    expect(read.map(({ page, lines }) => [page, lines.map((line) => line.line)])).toEqual([
      [1, [1, 2, 3, 4, 5, 6, 7]],
      [2, [8, 9, 10, 11]],
    ])
    const row = read[0].lines[4]
    expect(row.text).toBe("03.01.2026 Coffee Shop -4.50 3,495.50")
    expect(row.words.map(({ text, x }) => [text, Math.round(x)])).toEqual([
      ["03.01.2026", 50],
      ["Coffee", 130],
      ["Shop", 165],
      ["-4.50", 375],
      ["3,495.50", 460],
    ])
  })

  it("joins words whose baselines are within 2 points and splits lines further apart", async () => {
    const { open } = fakeOpener(1, [
      item("right", 200, 701.5),
      item("left", 50, 700),
      item("below", 50, 697),
    ])
    const read = await readPdfLines(new Uint8Array(8), {}, open)
    expect(read.ok && read.value[0].lines.map((line) => line.text)).toEqual([
      "left right",
      "below",
    ])
  })

  it("returns no-text-layer with the scan message for an image-only PDF", async () => {
    expect(await extractPdfLines(await bytes("scanned.pdf"))).toEqual({
      ok: false,
      error: { code: "no-text-layer", message: NO_TEXT_LAYER_MESSAGE },
    })
    expect(NO_TEXT_LAYER_MESSAGE).toBe(
      "This PDF is a scanned image. Download a CSV or a text PDF from your bank.",
    )
  })

  it("returns encrypted for a password-protected PDF", async () => {
    const read = await extractPdfLines(await bytes("encrypted.pdf"))
    expect(!read.ok && read.error.code).toBe("encrypted")
  })

  it("returns malformed for bytes that are not a PDF", async () => {
    const read = await extractPdfLines(new TextEncoder().encode("Date,Amount\n"))
    expect(!read.ok && read.error.code).toBe("malformed")
  })

  it("passes isEvalSupported: false and no fonts to pdf.js on every load", async () => {
    // The loader below is set in this thread only, so the read runs here, as it does on a runtime
    // without Worker; a worker opens with the same options.
    const { Worker } = globalThis
    Reflect.deleteProperty(globalThis, "Worker")
    const seen: unknown[] = []
    definePDFJSModule(() =>
      Promise.resolve({
        getDocument: (params: unknown) => {
          seen.push(params)
          return { promise: Promise.reject(new Error("fake pdf.js opens nothing")) }
        },
      })
    )
    try {
      await extractPdfLines(new Uint8Array(8))
      await extractPdfLines(new Uint8Array(8), { maxPages: 1, maxBytes: 100 })
    } finally {
      // No loader: unpdf goes back to its bundled pdf.js.
      definePDFJSModule(undefined as unknown as () => Promise<unknown>)
      globalThis.Worker = Worker
    }
    expect(seen).toHaveLength(2)
    for (const options of seen) {
      expect(options).toMatchObject({
        isEvalSupported: false,
        disableFontFace: true,
        useSystemFonts: false,
      })
    }
  })

  it("refuses a file over maxBytes before pdf.js opens it", async () => {
    const { open, seen } = fakeOpener(1, [item("text", 50, 700)])
    const read = await readPdfLines(new Uint8Array(101), { maxBytes: 100 }, open)
    expect(!read.ok && read.error.code).toBe("too-large")
    expect(seen.opened).toBe(0)
  })

  it("refuses a PDF over maxPages before any page's text is read", async () => {
    const { open, seen } = fakeOpener(51, [item("text", 50, 700)])
    const read = await readPdfLines(new Uint8Array(8), {}, open)
    expect(read).toEqual({
      ok: false,
      error: { code: "too-large", message: "The PDF has 51 pages, over the limit of 50." },
    })
    expect(seen.pagesRead).toBe(0)
    expect(seen.destroyed).toBe(1)
    const real = await extractPdfLines(await bytes("statement.pdf"), { maxPages: 1 })
    expect(!real.ok && real.error.code).toBe("too-large")
  })

  it("never reads more characters of text than maxBytes", async () => {
    const { open } = fakeOpener(1, [item("a".repeat(60), 50, 700), item("b".repeat(60), 50, 680)])
    const read = await readPdfLines(new Uint8Array(8), { maxBytes: 100 }, open)
    expect(!read.ok && read.error.code).toBe("too-large")
  })

  it("stops reading a page part-way once its text passes maxCharacters", async () => {
    const { open, seen } = chunkedOpener(1000, "a".repeat(60))
    const read = await readPdfLines(new Uint8Array(8), { maxCharacters: 100 }, open)
    expect(read).toEqual({
      ok: false,
      error: { code: "too-large", message: "The PDF holds over 100 characters of text." },
    })
    expect(seen.pulled).toBeLessThan(5)
    expect(seen.cancelled).toBe(1)
  })

  it("refuses text past 1,000,000 characters by default, far below maxBytes", async () => {
    expect(DEFAULT_MAX_CHARACTERS).toBe(1_000_000)
    const over = await readPdfLines(
      new Uint8Array(8),
      {},
      chunkedOpener(1001, "a".repeat(1000)).open,
    )
    expect(!over.ok && over.error.code).toBe("too-large")
    const atCap = await readPdfLines(
      new Uint8Array(8),
      {},
      chunkedOpener(1000, "a".repeat(1000)).open,
    )
    expect(atCap.ok).toBe(true)
  })

  it("reads one text item of a million words instead of calling it malformed", async () => {
    const { open } = fakeOpener(1, [item("a ".repeat(1_000_000), 50, 700)])
    const read = await readPdfLines(new Uint8Array(8), { maxCharacters: 3_000_000 }, open)
    expect(read.ok && read.value[0].lines[0].words.length).toBe(1_000_000)
  })

  it("refuses a PDF with more lines than maxLines", async () => {
    const read = await extractPdfLines(await bytes("statement.pdf"), { maxLines: 10 })
    expect(!read.ok && read.error.code).toBe("too-large")
  })

  it("refuses a PDF past timeoutMs, whether it hangs opening, on a page or in text", async () => {
    for (const where of ["open", "getPage", "stream"] as const) {
      const { open, seen } = hangingOpener(where)
      const read = await readPdfLines(new Uint8Array(8), { timeoutMs: 10 }, open)
      expect(read).toEqual({
        ok: false,
        error: { code: "too-large", message: "The PDF takes too long to read: over 10 ms." },
      })
      expect(seen.destroyed).toBe(where === "open" ? 0 : 1)
      expect(seen.cancelled).toEqual(where === "stream" ? [new Error("too slow")] : [])
    }
  })

  // Read in this thread, pdf.js parses a crafted page without yielding, so the timer cannot fire
  // until it is done, and the page then reads as empty: a scan, not a slow file.
  it("refuses as too slow a page that held the thread past timeoutMs, though it ends", async () => {
    const { open } = fakeOpener(1)
    const blocking: OpenPdf = async (data, options) => {
      const document = await open(data, options)
      const getPage = (page: number) => {
        const end = performance.now() + 30
        while (performance.now() < end) continue
        return document.getPage(page)
      }
      return { ...document, getPage }
    }
    expect(await readPdfLines(new Uint8Array(8), { timeoutMs: 10 }, blocking)).toEqual({
      ok: false,
      error: { code: "too-large", message: "The PDF takes too long to read: over 10 ms." },
    })
  })

  for (const hangs of ["cancel", "destroy"] as const) {
    it(`returns the read result at the deadline even if ${hangs} hangs`, async () => {
      const time = new FakeTime()
      try {
        const { open } = chunkedOpener(1, "hello", hangs)
        const options = { timeoutMs: 1000, maxCharacters: hangs === "cancel" ? 1 : 10 }
        let settled = false
        const reading = readPdfLines(new Uint8Array(8), options, open)
          .finally(() => settled = true)
        await time.tickAsync(999)
        expect(settled).toBe(false)
        await time.tickAsync(1)
        await time.tickAsync(0)
        expect(settled).toBe(true)
        if (hangs === "destroy") expect((await reading).ok).toBe(true)
        else {
          expect(await reading).toEqual({
            ok: false,
            error: { code: "too-large", message: "The PDF holds over 1 characters of text." },
          })
        }
      } finally {
        time.restore()
      }
    })
  }

  it("keeps the read result when destroy throws synchronously", async () => {
    const { open } = fakeOpener(1, [item("hello", 50, 700)])
    const read = await readPdfLines(new Uint8Array(8), {}, async (data, options) => {
      const document = await open(data, options)
      document.loadingTask.destroy = () => {
        throw new Error("cannot destroy")
      }
      return document
    })
    expect(read.ok).toBe(true)
  })

  it("refuses a PDF even when opening throws synchronously", async () => {
    const read = await readPdfLines(new Uint8Array(8), {}, () => {
      throw new Error("cannot open")
    })
    expect(read).toEqual(refusedAsMalformed)
  })

  it("gives up on a PDF after 10 seconds by default", async () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(10_000)
    const time = new FakeTime()
    try {
      let settled = false
      const reading = readPdfLines(new Uint8Array(8), {}, hangingOpener("stream").open)
        .finally(() => settled = true)
      await time.tickAsync(DEFAULT_TIMEOUT_MS - 1)
      expect(settled).toBe(false)
      await time.tickAsync(1)
      expect(await reading).toMatchObject({ ok: false, error: { code: "too-large" } })
    } finally {
      time.restore()
    }
  })

  it("retries inline only for startup failures before timeout", async () => {
    const statement = await bytes("statement.pdf")
    const { Worker } = globalThis
    let failure = "constructor"
    let fail!: () => void
    class BrokenWorker {
      onmessage?: (event: MessageEvent) => void
      onerror?: (event: Event) => void
      constructor() {
        if (failure === "constructor") throw new Error("Worker unavailable")
        fail = () => this.onerror?.(new Event("error"))
        if (failure === "load") queueMicrotask(fail)
        if (failure === "read") {
          queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data: "loaded" })))
        }
      }
      postMessage() {
        queueMicrotask(fail)
      }
      terminate() {}
    }
    Reflect.set(globalThis, "Worker", BrokenWorker)
    try {
      expect((await extractPdfLines(statement)).ok).toBe(true)
      failure = "load"
      expect((await extractPdfLines(statement)).ok).toBe(true)
      failure = "read"
      expect(await extractPdfLines(statement)).toEqual(refusedAsMalformed)
      failure = "timeout"
      // An inline read copies the file for pdf.js before it starts parsing.
      let copies = 0
      statement.slice = () => {
        copies++
        return new Uint8Array()
      }
      const read = await extractPdfLines(statement, { timeoutMs: 10 })
      expect(!read.ok && read.error.code).toBe("too-large")
      fail()
      expect(copies).toBe(0)

      // The worker fails before its timer runs. Only the unused budget is left for pdf.js.
      const time = new FakeTime()
      const now = performance.now
      let elapsed = 0
      performance.now = () => elapsed
      definePDFJSModule(() => new Promise(() => {}))
      try {
        const expected = {
          ok: false,
          error: { code: "too-large", message: "The PDF takes too long to read: over 100 ms." },
        }
        const expired = extractPdfLines(statement, { timeoutMs: 100 })
        elapsed += 100
        fail()
        expect(copies).toBe(0)
        expect(await expired).toEqual(expected)

        let settled = false
        const reading = extractPdfLines(statement, { timeoutMs: 100 })
          .finally(() => settled = true)
        elapsed += 80
        fail()
        expect(copies).toBe(1)
        await time.tickAsync(19)
        expect(settled).toBe(false)
        await time.tickAsync(1)
        // Let the worker's promise adopt the result of the inline read.
        await time.tickAsync(0)
        expect(settled).toBe(true)
        expect(await reading).toEqual(expected)
      } finally {
        definePDFJSModule(undefined as unknown as () => Promise<unknown>)
        performance.now = now
        time.restore()
      }
    } finally {
      globalThis.Worker = Worker
    }
  })

  // A bundled app passes the URL of its own bundle of the worker entry, since `import.meta.url`
  // there names the app's bundle, not `pdf.ts`.
  it("reads in the worker module the caller names", async () => {
    const statement = await bytes("statement.pdf")
    const named = await extractPdfLines(statement, {
      worker: new URL("app-worker.ts", FIXTURES),
      timeoutMs: FIXTURE_TIMEOUT_MS,
    })
    if (!named.ok) throw new Error(`app-worker.ts refused statement.pdf: ${named.error.message}`)
    expect(named.value).toHaveLength(2)
    const missing = await extractPdfLines(statement, {
      worker: new URL("none.ts", FIXTURES),
      timeoutMs: FIXTURE_TIMEOUT_MS,
    })
    expect(missing).toEqual(refusedAsMalformed)
  })

  it("rejects a timeoutMs that is not a number from 1 to 2^31 - 1", async () => {
    const statement = await bytes("statement.pdf")
    for (const timeoutMs of [0, -1, Number.NaN, Infinity, 2 ** 31]) {
      await expect(extractPdfLines(statement, { timeoutMs })).rejects.toThrow(RangeError)
    }
    expect((await extractPdfLines(statement, { timeoutMs: 2 ** 31 - 1 })).ok).toBe(true)
  })

  it("refuses, never throws, when its options cannot be sent to the worker", async () => {
    const maxPages = (() => 50) as unknown as number
    expect(await extractPdfLines(await bytes("statement.pdf"), { maxPages })).toEqual(
      refusedAsMalformed,
    )
  })
})

// https://github.com/spy4x/ts-libs/issues/1311: reuse one stream below the inflation cap so
// only the deadline can stop the work.
it("stops a PDF that repeats 2 MiB of drawing on 50 pages at the deadline", async () => {
  const file = await inflatingPdf(2, 50)
  expect(file.length).toBeLessThan(1024 * 1024)
  // Process CPU time, every thread counted; a test-only measurement, so a runtime call is fine.
  // `Deno.cpuUsage` has no type yet, and `node:process` would bring Node's types into every
  // file the type check reads.
  const { cpuUsage } = Deno as unknown as { cpuUsage(): { user: number; system: number } }
  const cpuMs = () => {
    const { user, system } = cpuUsage()
    return (user + system) / 1000
  }
  using terminate = spy(Worker.prototype, "terminate")
  const start = cpuMs()
  const startedAt = performance.now()
  const read = await extractPdfLines(file, { timeoutMs: 500 })
  expect(performance.now() - startedAt).toBeLessThanOrEqual(1500)
  expect(read).toEqual({
    ok: false,
    error: { code: "too-large", message: "The PDF takes too long to read: over 500 ms." },
  })
  expect(cpuMs() - start).toBeLessThan(5000)
  expect(terminate.calls).toHaveLength(1)

  // terminate() waits for synchronous parsing. Give the reader a long timeout so that only
  // the worker's clock guard can interrupt the drawing in time (#1738).
  const worker = new Worker(new URL("./pdf-worker.ts", import.meta.url), { type: "module" })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await new Promise((resolve, reject) => {
      timer = setTimeout(() => resolve("worker did not load"), FIXTURE_TIMEOUT_MS)
      worker.onerror = reject
      worker.onmessage = ({ data }: MessageEvent<WorkerMessage>) => {
        if (data !== WORKER_LOADED) return resolve(data)
        clearTimeout(timer)
        worker.postMessage(
          {
            bytes: file,
            options: { timeoutMs: FIXTURE_TIMEOUT_MS },
            deadline: Date.now() + 500,
          } satisfies ReadRequest,
        )
        timer = setTimeout(() => resolve("still parsing"), 3000)
      }
    })
    expect(result).toEqual(tooSlow(FIXTURE_TIMEOUT_MS))
  } finally {
    clearTimeout(timer)
    worker.terminate()
  }
})

const refusedAsMalformed = {
  ok: false,
  error: { code: "malformed", message: "This file is not a PDF that can be read." },
}

/** A fake one-page document that never answers at `where`, recording its cancels and destroys. */
function hangingOpener(where: "open" | "getPage" | "stream") {
  const seen = { cancelled: [] as unknown[], destroyed: 0 }
  const never = new Promise<never>(() => {})
  const document: PdfDocument = {
    numPages: 1,
    getPage: () =>
      where === "getPage" ? never : Promise.resolve({
        streamTextContent: () =>
          new ReadableStream({
            pull: () => never,
            cancel(reason) {
              seen.cancelled.push(reason)
            },
          }, { highWaterMark: 0 }),
      }),
    loadingTask: { destroy: () => Promise.resolve(void seen.destroyed++) },
  }
  const open: OpenPdf = () => where === "open" ? never : Promise.resolve(document)
  return { open, seen }
}

describe("parsePdfStatement", () => {
  it("reads the text fixture with column ranges into rows that verify", async () => {
    const statement = parsePdfStatement(await pages("statement.pdf"), byColumns)
    expect(statement.rowErrors).toEqual([])
    expect(statement.format).toBe("pdf")
    expect(statement.rows.map(({ line, date, amount, memo, balance }) => [
      line,
      date,
      amount,
      memo,
      balance,
    ])).toEqual([
      [4, "2026-01-02", 250000, "Salary", 350000],
      [5, "2026-01-03", -450, "Coffee Shop", 349550],
      [6, "2026-01-05", -120000, "Rent January", 229550],
      [9, "2026-01-07", -8520, "Grocery Store", 221030],
      [10, "2026-01-09", 1999, "Refund Online Shop", 223029],
    ])
    expect(verifyStatement(statement)).toEqual({ status: "verified" })
  })

  it("reads the same rows with a line pattern of typed tokens", async () => {
    const read = await pages("statement.pdf")
    expect(parsePdfStatement(read, byPattern)).toEqual(parsePdfStatement(read, byColumns))
  })

  it("fails the fixture with one amount changed and names that row's line", async () => {
    const changed = await pages("statement.pdf", ["(-4.50)", "(-4.60)"])
    for (const profile of [byColumns, byPattern]) {
      expect(verifyStatement(parsePdfStatement(changed, profile))).toEqual({
        status: "failed",
        failures: [{ type: "running", line: 5, expected: 349540, found: 349550 }],
      })
    }
    expect(changed[0].lines.find((line) => line.line === 5)?.text).toContain("-4.60")
  })

  it("turns a line that starts like a row but does not match the pattern into a row error", async () => {
    const changed = await pages("statement.pdf", ["(-4.50)", "(four)"])
    expect(parsePdfStatement(changed, byPattern).rowErrors).toEqual([
      { line: 5, reason: `line "03.01.2026 Coffee Shop four 3,495.50" does not match the pattern` },
    ])
  })

  it("matches a literal token and an amount written over two words", () => {
    const page = handPage(["02.01.2026", "Salary", "EUR", "2", "500,00", "3", "500,00"])
    const profile: StatementProfile = {
      ...base,
      numberFormat: { decimal: ",", group: " " },
      pdf: {
        pattern: [
          { type: "date" },
          { type: "text" },
          { literal: "EUR" },
          { type: "amount" },
          { type: "amount" },
        ],
      },
    }
    expect(parsePdfStatement([page], profile).rows).toMatchObject([
      { line: 1, amount: 250000, memo: "Salary", balance: 350000 },
    ])
  })

  it("keeps a number inside the description when the amounts come after it", () => {
    const page = handPage(["02.01.2026", "Invoice", "2024", "paid", "-5.00", "95.00"])
    expect(parsePdfStatement([page], byPattern)).toMatchObject({
      rows: [{ line: 1, memo: "Invoice 2024 paid", amount: -500, balance: 9500 }],
      rowErrors: [],
    })
  })

  it("reads a crafted file of long lines of numbers in linear time", async () => {
    // The longest pattern a profile allows: a date, 31 text-and-amount pairs and an amount.
    const pairs = Array.from({ length: 31 }, () => [{ type: "text" }, { type: "amount" }] as const)
    const profile: StatementProfile = {
      ...base,
      pdf: { pattern: [{ type: "date" }, ...pairs.flat(), { type: "amount" }] },
    }
    const numbers = (count: number) => Array.from({ length: count }, (_, index) => `${index + 1}`)
    const line = (size: number) => handPage(["02.01.2026", ...numbers(size), "end"])
    const shapes: [string, (size: number) => PdfPage[], number, number, number][] = [
      // A line past the 500-word limit costs time linear in its words. The limit itself saves
      // only milliseconds here; "reads a row of 500 words and rejects one of 501" guards it.
      ["long", (size) => [line(size)], 1_000, 40_000, 4],
      // A line under the limit that matches no way costs time linear in its words.
      ["unmatched", (size) => [line(size)], 71, 497, 4],
      // Lines that each could match: past the file's 50,000-word budget they are refused
      // unmatched, so the time stops growing with the number of lines.
      ["many", (size) => Array(size).fill(line(497)), 50, 1_000, 0.5],
    ]
    for (const [label, shape, small, large, maxRatio] of shapes) {
      // Built before the clock starts, so only the parse is timed.
      const inputs = new Map([small, large].map((size) => [size, shape(size)]))
      await assertLinearGrowth((size) => {
        const pages = inputs.get(size)!
        const parsed = parsePdfStatement(pages, profile)
        expect(parsed.rows.length + parsed.rowErrors.length).toBe(pages.length)
      }, { small, large, maxRatio, label, rounds: 3 })
    }
  })

  it("reads a row of 500 words and rejects one of 501", () => {
    const profile: StatementProfile = {
      ...base,
      pdf: { pattern: [{ type: "date" }, { type: "text" }, { type: "amount" }] },
    }
    const line = (count: number) =>
      handPage(["02.01.2026", ...Array.from({ length: count - 2 }, () => "word"), "-5.00"])
    expect(parsePdfStatement([line(500)], profile).rows).toHaveLength(1)
    expect(parsePdfStatement([line(501)], profile).rowErrors).toHaveLength(1)
  })

  it("names the file's word budget for rows past it, and does not count headings", () => {
    // 100 rows of 500 words are the 50,000-word budget; a long heading before them must not count.
    const row = handPage(["02.01.2026", ...Array(497).fill("word"), "-5.00", "95.00"])
    const heading = handPage(Array(500).fill("Heading"))
    const closing = handPage(["31.12.2025", "Closing", "balance", "0.00", "95.00"])
    const parsed = parsePdfStatement([heading, ...Array(100).fill(row), closing], {
      ...byPattern,
      pdf: { ...byPattern.pdf!, closingBalanceLabel: "Closing balance" },
    })
    expect(parsed.closingBalance).toBeUndefined()
    expect(parsed.rows).toHaveLength(100)
    expect(parsed.rowErrors).toHaveLength(1)
    expect(parsed.rowErrors[0].reason).toMatch(/ is past the file's 50000-word pattern budget$/)
  })

  it("tells two different literal tokens apart", () => {
    const profile: StatementProfile = {
      ...base,
      description: 1,
      amount: { column: 3 },
      balance: 4,
      pdf: {
        pattern: [
          { type: "date" },
          { literal: "IN" },
          { type: "text" },
          { literal: "REF" },
          { type: "text" },
          { type: "amount" },
          { type: "amount" },
        ],
      },
    }
    const line = (first: string) =>
      handPage(["02.01.2026", first, "Salary", "REF", "42", "-5.00", "95.00"])
    expect(parsePdfStatement([line("IN")], profile).rows).toMatchObject([
      { memo: "Salary", amount: -500, balance: 9500 },
    ])
    expect(parsePdfStatement([line("REF")], profile).rowErrors).toEqual([
      {
        line: 1,
        reason: `line "02.01.2026 REF Salary REF 42 -5.00 95.00" does not match the pattern`,
      },
    ])
  })

  it("throws for a profile without a pdf layout", () => {
    expect(() => parsePdfStatement([], base)).toThrow("no pdf layout")
  })
})

describe("parsePdfStatement wrapped descriptions and stated balances", () => {
  const settings = {
    wrappedDescriptions: true,
    openingBalanceLabel: "Opening balance",
    closingBalanceLabel: "Closing balance",
  }
  const withSettings = (profile: StatementProfile, extra: object = settings): StatementProfile => ({
    ...profile,
    pdf: { ...profile.pdf!, ...extra },
  })
  const wrappedColumns = withSettings(byColumns)
  const wrappedPattern = withSettings(byPattern)
  const { balance: _, ...noBalanceColumn } = wrappedColumns
  const word = (text: string, x: number, width = 20) => ({ text, x, width })
  /** Line `number` on `page`, 16 points below the one before, as `extractPdfLines` groups it. */
  const line = (number: number, page: number, words: ReturnType<typeof word>[]) => ({
    line: number,
    page,
    y: 700 - number * 16,
    text: words.map(({ text }) => text).join(" "),
    words,
  })

  it("limits wrapped descriptions to 1024 continuation lines on one page", () => {
    const first = line(1, 1, [
      word("13.01.2026", 10),
      word("Memo", 130),
      word("1.00", 350),
      word("2.00", 450),
    ])
    const more = line(2, 1, [word("x", 130)])
    const read = (count: number) =>
      parsePdfStatement([{ page: 1, lines: [first, ...Array(count).fill(more)] }], wrappedColumns)
    expect(read(1024).rows[0].memo).toBe("Memo" + " x".repeat(1024))
    expect(() => read(100_000)).toThrow(/continuation lines/)
  })

  it("reads a description wrapped over the lines below its row into one memo", async () => {
    const read = await pages("wrapped.pdf")
    const statement = parsePdfStatement(read, wrappedColumns)
    expect(statement.rowErrors).toEqual([])
    expect(statement.rows.map(({ line, memo }) => [line, memo])).toEqual([
      [4, "Salary Example Employer January payroll"],
      [7, "Coffee Shop"],
      [12, "Rent January Flat 4B Example Street"],
    ])
    expect(parsePdfStatement(read, wrappedPattern)).toEqual(statement)
  })

  it("glues no footer, line after a footer or next page's heading to the row above", async () => {
    // In wrapped.pdf "Page 1 of 2" follows row 7, then "Thank you for banking with us" sits in the
    // description column, and page 2 opens with "Statement continued" there too.
    const memo = parsePdfStatement(await pages("wrapped.pdf"), wrappedColumns).rows[1].memo
    expect(memo).toBe("Coffee Shop")
    const hand: PdfPage[] = [
      {
        page: 1,
        lines: [
          line(1, 1, [word("02.01.2026", 50), word("Salary", 130), word("5.00", 360)]),
          // A word in the amount column: a subtotal, not part of the description.
          line(2, 1, [word("Subtotal", 130), word("5.00", 360)]),
          line(3, 1, [word("payroll", 130)]),
        ],
      },
      { page: 2, lines: [line(4, 2, [word("continued", 130)])] },
    ]
    const { balance: __, ...noBalance } = base
    const profile = withSettings({ ...noBalance, pdf: byColumns.pdf }, {
      wrappedDescriptions: true,
    })
    expect(parsePdfStatement(hand, profile).rows.map((row) => row.memo)).toEqual(["Salary"])
    const nextPage: PdfPage[] = [{ ...hand[0], lines: [hand[0].lines[0]] }, hand[1]]
    expect(parsePdfStatement(nextPage, profile).rows.map((row) => row.memo)).toEqual(["Salary"])
  })

  it("glues no page total whose wider amount starts inside a pattern's description", () => {
    // Amounts are right-aligned: the total's wider number starts left of the row's amount, inside
    // the description's range, but ends past it.
    const hand: PdfPage[] = [{
      page: 1,
      lines: [
        line(1, 1, [
          word("03.01.2026", 50),
          word("Coffee", 130),
          word("Shop", 165),
          word("-4.50", 375, 25),
        ]),
        line(2, 1, [word("Page", 130), word("total", 160), word("-1,204.50", 355, 45)]),
      ],
    }]
    const { balance: __, ...noBalance } = base
    const profile = withSettings({
      ...noBalance,
      pdf: { pattern: [{ type: "date" }, { type: "text" }, { type: "amount" }] },
    }, { wrappedDescriptions: true })
    expect(parsePdfStatement(hand, profile).rows.map((row) => row.memo)).toEqual(["Coffee Shop"])
  })

  const dated = (n: number, label: string) =>
    line(n, 1, [
      word("31.12.2025", 50),
      word(label, 130),
      word("balance", 180),
      word(n === 1 ? "1,000.00" : `${n}.00`, 360),
    ])
  const simplePattern = withSettings({
    ...noBalanceColumn,
    pdf: { pattern: [{ type: "date" }, { type: "text" }, { type: "amount" }] },
  })

  it("reads dated balances from exact descriptions and ends wrapping", () => {
    const page = {
      page: 1,
      lines: [
        dated(1, "Opening"),
        dated(2, "Opening"),
        dated(3, "Transfer"),
        dated(4, "Closing"),
        line(5, 1, [word("continued", 130)]),
        dated(6, "Closing"),
      ],
    }
    for (const profile of [noBalanceColumn, simplePattern]) {
      const statement = parsePdfStatement([page], profile)
      expect(statement.openingBalance).toEqual({ amount: 100000, line: 1 })
      expect(statement.closingBalance).toEqual({ amount: 600, line: 6 })
      expect(statement.rows.map((row) => row.memo)).toEqual(["Transfer balance"])
      expect(statement.rowErrors).toEqual([])
    }
  })

  it("keeps dated balances as rows without a label or description column", () => {
    const page = { page: 1, lines: [dated(1, "Opening")] }
    const { description: _, ...withoutDescription } = noBalanceColumn
    const profiles = [
      { ...noBalanceColumn, pdf: byColumns.pdf },
      withSettings({ ...withoutDescription, pdf: byColumns.pdf }, {
        openingBalanceLabel: "Opening balance",
      }),
    ]
    for (const profile of profiles) {
      const statement = parsePdfStatement([page], profile)
      expect(statement.rows).toMatchObject([{ amount: 100000 }])
      expect(statement.openingBalance).toBeUndefined()
    }
  })

  it("requires a matched pattern and a valid date for dated balances", () => {
    const page = { page: 1, lines: [dated(1, "Opening")] }
    expect(parsePdfStatement([page], wrappedPattern).rowErrors[0].reason)
      .toMatch(/does not match the pattern$/)
    const invalid = handPage(["31.02.2025", "Opening", "balance", "1,000.00"])
    const textDate = withSettings({
      ...noBalanceColumn,
      pdf: { pattern: [{ type: "text" }, { type: "text" }, { type: "amount" }] },
    })
    expect(parsePdfStatement([invalid], textDate).rowErrors[0].reason).toMatch(/^date /)
    expect(parsePdfStatement([invalid], simplePattern)).toEqual({
      format: "pdf",
      rows: [],
      rowErrors: [],
    })
  })

  it("reads the first opening balance line and the last closing one", () => {
    const hand: PdfPage[] = [{
      page: 1,
      lines: [
        line(1, 1, [word("Opening", 130), word("balance", 170), word("10.00", 460)]),
        line(2, 1, [
          word("02.01.2026", 50),
          word("Salary", 130),
          word("5.00", 360),
          word("15.00", 460),
        ]),
        // A later page repeating the balances it carries over.
        line(3, 1, [word("Opening", 130), word("balance", 170), word("99.00", 460)]),
        line(4, 1, [word("Closing", 130), word("balance", 170), word("1.00", 460)]),
        line(5, 1, [word("Closing", 130), word("balance", 170), word("15.00", 460)]),
      ],
    }]
    const statement = parsePdfStatement(hand, wrappedColumns)
    expect(statement.openingBalance).toEqual({ amount: 1000, line: 1 })
    expect(statement.closingBalance).toEqual({ amount: 1500, line: 5 })
    expect(verifyStatement(statement)).toEqual({ status: "verified" })
  })

  it("keeps a row whose memo holds a balance label a row, not a balance", () => {
    const hand: PdfPage[] = [{
      page: 1,
      lines: [
        line(1, 1, [word("Opening", 130), word("balance", 170), word("10.00", 460)]),
        line(2, 1, [
          word("02.01.2026", 50),
          word("Opening", 130),
          word("balance", 170),
          word("fee", 210),
          word("-1.00", 360),
          word("9.00", 460),
        ]),
        line(3, 1, [
          word("03.01.2026", 50),
          word("Closing", 130),
          word("balance", 170),
          word("fee", 210),
          word("-1.00", 360),
          word("8.00", 460),
        ]),
      ],
    }]
    const statement = parsePdfStatement(hand, wrappedColumns)
    expect(parsePdfStatement(hand, wrappedPattern)).toEqual(statement)
    expect(statement.rows.map(({ line, memo }) => [line, memo])).toEqual([
      [2, "Opening balance fee"],
      [3, "Closing balance fee"],
    ])
    expect(statement.openingBalance).toEqual({ amount: 1000, line: 1 })
    expect(statement.closingBalance).toBeUndefined()
    expect(verifyStatement(statement)).toEqual({ status: "verified" })
  })

  it("reads the wrapped fixture as before without the new settings", async () => {
    const statement = parsePdfStatement(await pages("wrapped.pdf"), byColumns)
    expect(statement.rows.map((row) => row.memo)).toEqual([
      "Salary Example",
      "Coffee Shop",
      "Rent January Flat",
    ])
    expect("openingBalance" in statement || "closingBalance" in statement).toBe(false)
  })

  it("reads the opening and closing balances from the lines that state them", async () => {
    const statement = parsePdfStatement(await pages("wrapped.pdf"), wrappedColumns)
    expect(statement.openingBalance).toEqual({ amount: 100000, line: 3 })
    expect(statement.closingBalance).toEqual({ amount: 229550, line: 14 })
    expect(statement.rows).toHaveLength(3)
    expect(verifyStatement(statement)).toEqual({ status: "verified" })
  })

  it("checks the first row against the opening balance, so a changed amount fails", async () => {
    const changed = await pages("wrapped.pdf", ["(2,500.00)", "(2,400.00)"])
    for (const profile of [wrappedColumns, wrappedPattern]) {
      expect(verifyStatement(parsePdfStatement(changed, profile))).toEqual({
        status: "failed",
        failures: [{ type: "running", line: 4, expected: 340000, found: 350000 }],
      })
    }
    // Without the opening balance nothing states what came before the first row.
    const unlabelled = withSettings(byColumns, { wrappedDescriptions: true })
    expect(verifyStatement(parsePdfStatement(changed, unlabelled))).toEqual({ status: "verified" })
  })

  it("checks the last row against the closing balance when rows carry no balance", async () => {
    expect(verifyStatement(parsePdfStatement(await pages("wrapped.pdf"), noBalanceColumn)))
      .toEqual({ status: "verified" })
    const changed = await pages("wrapped.pdf", ["(-1,200.00)", "(-1,100.00)"])
    expect(verifyStatement(parsePdfStatement(changed, noBalanceColumn))).toEqual({
      status: "failed",
      failures: [{ type: "closing", line: 14, expected: 239550, found: 229550 }],
    })
  })

  it("turns a balance line whose amount does not read into a row error", async () => {
    const changed = await pages("wrapped.pdf", ["(1,000.00)", "(n/a)"])
    const statement = parsePdfStatement(changed, wrappedColumns)
    expect(statement.rowErrors).toEqual([
      { line: 3, reason: `opening balance line "Opening balance n/a" has no amount` },
    ])
    expect(statement.openingBalance).toBeUndefined()
  })
})

describe("statementProfile pdf layout", () => {
  const isRejected = (pdf: unknown) => statementProfile({ ...base, pdf }) instanceof type.errors

  it("accepts column ranges and a pattern of typed tokens", () => {
    expect(isRejected(byColumns.pdf)).toBe(false)
    expect(isRejected({ pattern: [{ type: "date" }, { literal: "EUR" }] })).toBe(false)
    expect(isRejected(byPattern.pdf)).toBe(false)
  })

  it("rejects a line pattern that is a regular expression and not the typed-token list", () => {
    expect(isRejected({ pattern: "^(\\d{2}\\.){2}\\d{4} (.+) (-?[\\d,.]+)$" })).toBe(true)
    expect(isRejected({ pattern: [{ regex: "(a+)+$" }] })).toBe(true)
    expect(isRejected({ pattern: [{ type: "regex" }] })).toBe(true)
    expect(isRejected({ pattern: [{ type: "date", regex: "(a+)+$" }] })).toBe(true)
    expect(isRejected({ pattern: [] })).toBe(true)
    expect(isRejected({ pattern: Array(65).fill({ type: "text" }) })).toBe(true)
    expect(isRejected({ pattern: [{ literal: "two  spaces" }] })).toBe(true)
  })

  it("rejects a column range whose from is not below its to", () => {
    expect(isRejected({ columns: [{ from: 100, to: 100 }] })).toBe(true)
    expect(isRejected({ columns: [] })).toBe(true)
  })

  it("accepts 64 column ranges and rejects 65", () => {
    const ranges = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ from: index * 10, to: index * 10 + 10 }))
    expect(isRejected({ columns: ranges(64) })).toBe(false)
    expect(isRejected({ columns: ranges(65) })).toBe(true)
  })

  it("rejects column ranges that end before the date, amount or balance column", () => {
    // `base` reads the date from column 0, the amount from 2 and the balance from 3.
    const ranges = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ from: index * 10, to: index * 10 + 10 }))
    const { balance: _, ...noBalance } = base
    const rejects = (profile: Partial<StatementProfile>, count: number, from = base) =>
      statementProfile({ ...from, ...profile, pdf: { columns: ranges(count) } }) instanceof
        type.errors
    expect(rejects({}, 4)).toBe(false)
    expect(rejects({}, 3)).toBe(true)
    expect(rejects({ date: { column: 5, pattern: "DD.MM.YYYY" } }, 4)).toBe(true)
    expect(rejects({}, 3, noBalance)).toBe(false)
    expect(rejects({ amount: { debit: 1, credit: 2 } }, 3, noBalance)).toBe(false)
    expect(rejects({ amount: { debit: 1, credit: 3 } }, 3, noBalance)).toBe(true)
    expect(rejects({ amount: { column: 3 } }, 3, noBalance)).toBe(true)
    // A line pattern has no column ranges, so the columns are not checked against them.
    expect(isRejected({ pattern: [{ type: "date" }] })).toBe(false)
  })

  it("accepts wrapped descriptions and balance labels, and refuses them malformed", () => {
    const pdf = { ...byColumns.pdf, openingBalanceLabel: "Opening balance" }
    expect(isRejected({ ...pdf, wrappedDescriptions: true, closingBalanceLabel: "Closing" }))
      .toBe(false)
    expect(isRejected({ ...byPattern.pdf, wrappedDescriptions: false })).toBe(false)
    expect(isRejected({ ...pdf, openingBalanceLabel: "two  spaces" })).toBe(true)
    expect(isRejected({ ...pdf, closingBalanceLabel: "x".repeat(101) })).toBe(true)
    expect(isRejected({ ...pdf, wrappedDescriptions: "yes" })).toBe(true)
  })

  it("rejects wrapped descriptions in a profile without a description column", () => {
    const { description: _, ...noDescription } = base
    const pdf = { ...byColumns.pdf, wrappedDescriptions: true }
    expect(statementProfile({ ...noDescription, pdf }) instanceof type.errors).toBe(true)
    expect(statementProfile({ ...noDescription, pdf: byColumns.pdf }) instanceof type.errors)
      .toBe(false)
  })
})

describe("the main entry", () => {
  it("imports no pdf.js, so an app that reads only CSV does not carry it", async () => {
    const seen = new Set<string>()
    const visit = async (url: URL) => {
      if (seen.has(url.href)) return
      seen.add(url.href)
      const source = await Deno.readTextFile(url)
      for (const [, specifier] of source.matchAll(/^(?:import|export)\b[^"]*?\bfrom "([^"]+)"/gm)) {
        if (specifier.startsWith(".")) await visit(new URL(specifier, url))
        else seen.add(specifier)
      }
    }
    await visit(new URL("./mod.ts", import.meta.url))
    expect(seen.has(new URL("./profile.ts", import.meta.url).href)).toBe(true)
    expect([...seen].filter((name) => /unpdf|pdfjs|pdf\.ts|pdf-read\.ts/.test(name))).toEqual([])
  })
})
