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
 * refused as `"too-large"` and stops using the CPU. pdf.js loads with `isEvalSupported: false`
 * and no fonts, and renders nothing. A line pattern is a list of typed tokens, never a regular
 * expression, and is matched in time linear in a line's words, on lines of at most 500 words and
 * on at most 50,000 words of one file; lines that start like a row past that budget become row
 * errors that say so.
 *
 * @module
 */

import { getDocumentProxy } from "unpdf"
import {
  DEFAULT_TIMEOUT_MS,
  type ExtractPdfLinesOptions,
  type OpenPdf,
  type PdfDocument,
  type PdfPage,
  type PdfRefusal,
  readPdfLines,
  refuseMalformed,
  tooSlow,
} from "./pdf-read.ts"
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

const openWithUnpdf: OpenPdf = async (data, options) =>
  await getDocumentProxy(data, options as Parameters<typeof getDocumentProxy>[1]) as PdfDocument

/**
 * The name of the worker {@link extractPdfLines} starts on this very module. The module is
 * already in the app's module graph and lockfile, so the worker loads nothing new.
 */
const WORKER_NAME = "@spy4x/bank-statements/pdf"

/** What the worker is sent. */
interface ReadRequest {
  bytes: Uint8Array
  options: ExtractPdfLinesOptions
  /** When the caller gives up, in `Date.now` milliseconds; a worker shares its process' clock. */
  deadline: number
}

const scope = globalThis as unknown as {
  name?: unknown
  postMessage(message: Result<PdfPage[], PdfRefusal>): void
}
if (scope.name === WORKER_NAME) {
  addEventListener("message", async (event) => {
    const { bytes, options, deadline } = (event as MessageEvent<ReadRequest>).data
    const late = throwOnClockPast(deadline)
    const result = await readPdfLines(bytes, options, openWithUnpdf)
    // A page the throw ended reads as empty, so the answer past the deadline is the time limit.
    scope.postMessage(late() ? tooSlow(options.timeoutMs ?? DEFAULT_TIMEOUT_MS) : result)
  })
}

/**
 * Makes `Date.now` throw once `deadline` passes, in the worker's own global only, and returns
 * whether it has passed. Deno's `terminate()` waits for the worker's event loop, which pdf.js
 * never reaches while it parses a page, so it cannot stop one. pdf.js reads `Date.now` every 100
 * operators to share its time, and the throw there ends the page.
 */
function throwOnClockPast(deadline: number): () => boolean {
  const now = Date.now
  Date.now = () => {
    const time = now()
    if (time > deadline) throw new Error("The PDF read passed its deadline.")
    return time
  }
  return () => now() > deadline
}

/**
 * The lines of every page of a PDF, top to bottom, each line's words left to right with their x.
 * Words whose baselines sit within 2 points of each other are one line. A refusal comes back as
 * an error, never a throw: `"too-large"`, `"encrypted"`, `"no-text-layer"` (a scan, with
 * {@link NO_TEXT_LAYER_MESSAGE}) or `"malformed"`.
 *
 * Where the runtime has `Worker` (Deno, Bun, browsers), the read runs in a module worker that
 * stops at `timeoutMs` and is then terminated: pdf.js parses a page without yielding to a timer,
 * so only that stops a page crafted to take minutes. Without `Worker` (Node) the read runs in this
 * thread, and a slow page is refused only once it ends.
 */
export function extractPdfLines(
  bytes: Uint8Array,
  options: ExtractPdfLinesOptions = {},
): Promise<Result<PdfPage[], PdfRefusal>> {
  // A file over maxBytes is refused here before any worker starts or any byte is copied.
  if (typeof Worker !== "function" || bytes.length > (options.maxBytes ?? DEFAULT_MAX_BYTES)) {
    return readPdfLines(bytes, options, openWithUnpdf)
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return new Promise((resolve) => {
    const worker = new Worker(import.meta.url, { type: "module", name: WORKER_NAME })
    const finish = (result: Result<PdfPage[], PdfRefusal>) => {
      clearTimeout(timer)
      worker.terminate()
      resolve(result)
    }
    const timer = setTimeout(() => finish(tooSlow(timeoutMs)), timeoutMs)
    worker.onmessage = (event: MessageEvent<Result<PdfPage[], PdfRefusal>>) => finish(event.data)
    // The worker failed to load or crashed: nothing was read.
    const failed = (event: Event) => {
      event.preventDefault()
      finish(refuseMalformed())
    }
    worker.onerror = failed
    worker.onmessageerror = failed
    const deadline = Date.now() + timeoutMs
    worker.postMessage({ bytes, options, deadline } satisfies ReadRequest)
  })
}
