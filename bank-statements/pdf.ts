/**
 * Bank statements from PDF: the text layer read with each word's position, grouped into lines,
 * and turned into statement rows by a profile's `pdf` layout. A separate entry, so pdf.js stays
 * out of apps that read only CSV and the standard formats.
 *
 * ```ts
 * import { extractPdfLines, parsePdfStatement } from "@spy4x/bank-statements/pdf"
 * import { type StatementProfile, verifyStatement } from "@spy4x/bank-statements"
 *
 * declare const upload: Uint8Array
 * declare const profile: StatementProfile // with `pdf: { pattern: [...] }` or `pdf: { columns: [...] }`
 *
 * const lines = await extractPdfLines(upload)
 * if (!lines.ok) throw new Error(lines.error.message) // "This PDF is a scanned image. …"
 * const check = verifyStatement(parsePdfStatement(lines.value, profile))
 * ```
 *
 * Before pdf.js opens a file the reader checks `maxBytes` (10 MiB) and counts up to 4 MiB of
 * inflated data across non-image streams with a direct Flate filter. It checks
 * `maxPages` (50) before any page's text is read, `maxCharacters` (1,000,000) as each page's text
 * streams in, and `maxLines` (100,000) caps the lines. `timeoutMs` (10 seconds) caps the whole
 * read, so a small file whose page inflates into hundreds of megabytes of drawing commands is
 * refused as `"too-large"`. The CPU work on it stops at that deadline only when the read runs in
 * the worker entry, `@spy4x/bank-statements/pdf-worker`: {@link extractPdfLines} says when it
 * does. pdf.js loads with `isEvalSupported: false` and no fonts, and renders nothing. A line
 * pattern is a list of typed tokens, never a regular expression, and is matched in time linear in
 * a line's words, on lines of at most 500 words and on at most 50,000 words of one file; lines
 * that start like a row past that budget become row errors that say so.
 *
 * @module
 */

import {
  DEFAULT_TIMEOUT_MS,
  type ExtractPdfLinesOptions,
  type PdfPage,
  type PdfRefusal,
  readPdfLines,
  refuseMalformed,
  tooSlow,
} from "./pdf-read.ts"
import { openWithUnpdf, type ReadRequest, WORKER_LOADED, type WorkerMessage } from "./pdf-open.ts"
import { DEFAULT_MAX_BYTES } from "./statement.ts"
import type { Result } from "@spy4x/platform/universal/result"

export {
  DEFAULT_MAX_CHARACTERS,
  DEFAULT_MAX_PAGES,
  DEFAULT_TIMEOUT_MS,
  type ExtractPdfLinesOptions,
  NO_TEXT_LAYER_MESSAGE,
  parsePdfStatement,
  type PdfLine,
  type PdfPage,
  type PdfRefusal,
  type PdfRefusalCode,
  type PdfWord,
} from "./pdf-read.ts"

/** The longest `timeoutMs`: `setTimeout` fires at once on anything longer. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1

/**
 * The lines of every page of a PDF, top to bottom, each line's words left to right with their x.
 * Words whose baselines sit within 2 points of each other are one line. A refusal comes back as
 * an error, never a throw: `"too-large"`, `"encrypted"`, `"no-text-layer"` (a scan, with
 * {@link NO_TEXT_LAYER_MESSAGE}) or `"malformed"`. Only a `timeoutMs` outside 1 to 2^31 - 1
 * rejects, with a `RangeError`.
 *
 * pdf.js parses a page without yielding to a timer, so only a read in a worker stops a page
 * crafted to take minutes. The read runs in a module worker started on `options.worker` when it
 * is given; one that cannot start or load refuses every file as `"malformed"`. Without it, the
 * worker starts on `pdf-worker.ts` beside this file when this file runs from source (its URL ends
 * in `/pdf.ts`), and the read falls back to this thread when that worker cannot start or load
 * (a `deno compile` binary, for one). Each read in a worker pays about 0.3 seconds to start it. In
 * a bundle this file's URL is the bundle's, and a worker started there would run the whole app
 * again, so a bundled app gets the worker only by passing `worker`. Read in this thread, and on a
 * runtime without `Worker`, a page crafted to be slow holds the thread and the CPU until pdf.js
 * finishes it, and only then is the file refused as `"too-large"`. Options that cannot be copied
 * to a worker refuse the file as `"malformed"`.
 */
export async function extractPdfLines(
  bytes: Uint8Array,
  options: ExtractPdfLinesOptions = {},
): Promise<Result<PdfPage[], PdfRefusal>> {
  const { worker, ...limits } = options
  const timeoutMs = limits.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (typeof timeoutMs !== "number" || !(timeoutMs >= 1 && timeoutMs <= MAX_TIMEOUT_MS)) {
    throw new RangeError(`timeoutMs must be a number from 1 to ${MAX_TIMEOUT_MS}: ${timeoutMs}.`)
  }
  const deadline = performance.now() + timeoutMs
  const inThread = () => readPdfLines(bytes, limits, openWithUnpdf, deadline)
  // A file over maxBytes is refused here before any worker starts or any byte is copied.
  if (bytes.length > (limits.maxBytes ?? DEFAULT_MAX_BYTES)) return await inThread()
  const request = { bytes, options: limits, timeoutMs, deadline }
  if (worker) return await readInWorker(worker, request, refuseMalformed)
  const source = sourceWorker()
  return await (source ? readInWorker(source, request, inThread) : inThread())
}

/**
 * `pdf-worker.ts` beside this file, only when this file runs from source. A bundler names the file
 * it emits after the app, never `pdf.ts`, and emits no `pdf-worker.ts` beside it.
 */
function sourceWorker(): URL | undefined {
  return typeof Worker === "function" && import.meta.url.endsWith("/pdf.ts")
    ? new URL("./pdf-worker.ts", import.meta.url)
    : undefined
}

/**
 * Reads in a new worker on `url`, which is terminated on every way out. The request is sent once
 * the worker says it loaded; a worker that cannot start or load answers with `unloaded()`.
 */
function readInWorker(
  url: URL,
  { bytes, options, timeoutMs, deadline }: ReadRequest & { timeoutMs: number },
  unloaded: () => Result<PdfPage[], PdfRefusal> | Promise<Result<PdfPage[], PdfRefusal>>,
): Promise<Result<PdfPage[], PdfRefusal>> {
  return new Promise((resolve) => {
    // Only the wall clock is shared with the worker.
    const workerDeadline = Date.now() + (deadline - performance.now())
    let worker: Worker
    try {
      worker = new Worker(url, { type: "module" })
    } catch {
      return resolve(unloaded())
    }
    let loaded = false
    let finished = false
    const finish = (
      result: Result<PdfPage[], PdfRefusal> | Promise<Result<PdfPage[], PdfRefusal>>,
    ) => {
      finished = true
      clearTimeout(timer)
      worker.terminate()
      resolve(result)
    }
    const remaining = Math.ceil(deadline - performance.now())
    const timer = setTimeout(() => finish(tooSlow(timeoutMs)), remaining)
    // Before it loaded, the worker's file is missing or broken; after, the worker crashed.
    const failed = (event: Event) => {
      event.preventDefault()
      if (finished) return
      finish(loaded ? refuseMalformed() : unloaded())
    }
    worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
      if (finished) return
      if (event.data !== WORKER_LOADED) return finish(event.data)
      loaded = true
      try {
        worker.postMessage({ bytes, options, deadline: workerDeadline } satisfies ReadRequest)
      } catch {
        // An option is not data that can be copied to the worker.
        finish(refuseMalformed())
      }
    }
    worker.onerror = failed
    worker.onmessageerror = failed
  })
}
