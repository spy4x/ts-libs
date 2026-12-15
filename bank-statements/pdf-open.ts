/** What `extractPdfLines` and its worker share: how pdf.js opens a file, and the request sent. */

import { getDocumentProxy } from "unpdf"
import type { ExtractPdfLinesOptions, OpenPdf, PdfDocument } from "./pdf-read.ts"

/** Opens a PDF with the pdf.js that unpdf bundles. */
export const openWithUnpdf: OpenPdf = async (data, options) =>
  await getDocumentProxy(data, options as Parameters<typeof getDocumentProxy>[1]) as PdfDocument

/** What the worker is sent. */
export interface ReadRequest {
  bytes: Uint8Array
  options: Omit<ExtractPdfLinesOptions, "worker">
  /** When the caller gives up, in `Date.now` milliseconds; a worker shares its process' clock. */
  deadline: number
}
