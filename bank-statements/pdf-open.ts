/** What `extractPdfLines` and its worker share: how pdf.js opens a file, and the request sent. */

import { getDocumentProxy } from "unpdf"
import type {
  ExtractPdfLinesOptions,
  OpenPdf,
  PdfDocument,
  PdfPage,
  PdfRefusal,
} from "./pdf-read.ts"
import type { Result } from "@spy4x/platform/universal/result"

/** Opens a PDF with the pdf.js that unpdf bundles. */
export const openWithUnpdf: OpenPdf = async (data, options) =>
  await getDocumentProxy(data, options as Parameters<typeof getDocumentProxy>[1]) as PdfDocument

/** What the worker posts once it loaded and listens, before it is sent a request. */
export const WORKER_LOADED = "loaded"

/** What the worker posts: that it loaded, then the read's result. */
export type WorkerMessage = typeof WORKER_LOADED | Result<PdfPage[], PdfRefusal>

/** What the worker is sent. */
export interface ReadRequest {
  bytes: Uint8Array
  options: Omit<ExtractPdfLinesOptions, "worker">
  /** When the caller gives up, in `Date.now` milliseconds; a worker shares its process' clock. */
  deadline: number
}
