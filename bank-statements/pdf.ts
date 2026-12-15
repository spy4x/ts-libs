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
 * The file comes from a stranger. `maxBytes` (10 MiB) is checked before pdf.js sees it,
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
import { openWithUnpdf, type ReadRequest } from "./pdf-open.ts"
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
 * is given, and on `pdf-worker.ts` beside this file when this file runs from source (its URL ends
 * in `/pdf.ts`); each read then pays about 0.3 seconds to start it. In a bundle this file's URL is
 * the bundle's, and a worker started there would run the whole app again, so a bundled app gets
 * the worker only by passing `worker`. Otherwise, and on a runtime without `Worker`, the read runs
 * in this thread: a page crafted to be slow holds the thread and the CPU until pdf.js finishes
 * it, and only then is the file refused as `"too-large"`. A worker that fails to start or load, or options that cannot be copied to
 * it, refuse the file as `"malformed"`.
 */
export async function extractPdfLines(
  bytes: Uint8Array,
  options: ExtractPdfLinesOptions = {},
): Promise<Result<PdfPage[], PdfRefusal>> {
  const { worker = sourceWorker(), ...limits } = options
  const timeoutMs = limits.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (typeof timeoutMs !== "number" || !(timeoutMs >= 1 && timeoutMs <= MAX_TIMEOUT_MS)) {
    throw new RangeError(`timeoutMs must be a number from 1 to ${MAX_TIMEOUT_MS}: ${timeoutMs}.`)
  }
  // A file over maxBytes is refused here before any worker starts or any byte is copied.
  if (!worker || bytes.length > (limits.maxBytes ?? DEFAULT_MAX_BYTES)) {
    return await readPdfLines(bytes, limits, openWithUnpdf)
  }
  return await readInWorker(worker, bytes, limits, timeoutMs)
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

/** Reads `bytes` in a new worker on `url`, which is terminated on every way out. */
function readInWorker(
  url: URL,
  bytes: Uint8Array,
  options: ReadRequest["options"],
  timeoutMs: number,
): Promise<Result<PdfPage[], PdfRefusal>> {
  return new Promise((resolve) => {
    let worker: Worker | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (result: Result<PdfPage[], PdfRefusal>) => {
      clearTimeout(timer)
      worker?.terminate()
      resolve(result)
    }
    // The worker failed to load or crashed: nothing was read.
    const failed = (event: Event) => {
      event.preventDefault()
      finish(refuseMalformed())
    }
    try {
      worker = new Worker(url, { type: "module" })
      timer = setTimeout(() => finish(tooSlow(timeoutMs)), timeoutMs)
      worker.onmessage = (event: MessageEvent<Result<PdfPage[], PdfRefusal>>) => finish(event.data)
      worker.onerror = failed
      worker.onmessageerror = failed
      worker.postMessage({ bytes, options, deadline: Date.now() + timeoutMs } satisfies ReadRequest)
    } catch {
      // No worker could start on `url`, or an option is not data that can be copied to it.
      finish(refuseMalformed())
    }
  })
}
