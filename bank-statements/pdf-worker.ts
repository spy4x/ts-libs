/**
 * The worker entry for `extractPdfLines`: a module worker started on this file, or on a bundle of
 * it, reads each PDF it is sent and stops at the read's deadline, CPU work included. Run from
 * source, `extractPdfLines` starts it by itself. A bundled app bundles this entry as a file of its
 * own and passes that file's URL as the `worker` option:
 *
 * ```ts ignore
 * // deno bundle --platform deno -o dist/pdf-worker.js jsr:@spy4x/bank-statements/pdf-worker
 * import { extractPdfLines } from "@spy4x/bank-statements/pdf"
 *
 * declare const upload: Uint8Array
 * const lines = await extractPdfLines(upload, {
 *   worker: new URL("./pdf-worker.js", import.meta.url),
 * })
 * ```
 *
 * Imported outside a worker, it does nothing.
 *
 * @module
 */

import {
  DEFAULT_TIMEOUT_MS,
  type PdfPage,
  type PdfRefusal,
  readPdfLines,
  tooSlow,
} from "./pdf-read.ts"
import { openWithUnpdf, type ReadRequest } from "./pdf-open.ts"
import type { Result } from "@spy4x/platform/universal/result"

if ("WorkerGlobalScope" in globalThis) {
  const scope = globalThis as unknown as {
    postMessage(message: Result<PdfPage[], PdfRefusal>): void
  }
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
