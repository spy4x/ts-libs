/** Replayable phone CSV exports with file-wide date inference and row-local mapping. */
import { readCsvStream } from "@spy4x/platform/universal/csv"
import {
  appColumns,
  type AppCsvFormat,
  appRow,
  type DateOrder,
  dateOrderDetector,
  datePart,
  readDate,
} from "./app-csv.ts"
import { StatementError } from "./statement.ts"

/** Options for reading a phone export from replayable UTF-8 bytes. */
export interface AppCsvStreamOptions {
  /** Omit to infer the order from a separate pass over the dates. */
  dateOrder?: DateOrder
  /** Abort between reads or records. */
  signal?: AbortSignal
}

/** Count separators on the first nonblank line without retaining the header or leading blanks. */
async function probeDelimiter(chunks: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder()
  let lead = 0
  let started = false
  for await (const chunk of chunks) {
    for (let offset = 0; offset < chunk.length; offset += 65536) {
      const part = decoder.decode(chunk.subarray(offset, offset + 65536), { stream: true })
      for (const char of part) {
        if (started && (char === "\r" || char === "\n")) return lead > 0 ? ";" : ","
        if (!started && char.trim()) started = true
        if (char === ";") lead++
        else if (char === ",") lead--
      }
    }
  }
  return lead > 0 ? ";" : ","
}

/** Validate the header on every pass and decide the order before yielding the first row. */
export async function* readAppCsvStream(
  open: () => AsyncIterable<Uint8Array>,
  format: AppCsvFormat,
  column: string,
  { signal, dateOrder }: AppCsvStreamOptions,
) {
  async function* chunks() {
    signal?.throwIfAborted()
    for await (const chunk of open()) {
      signal?.throwIfAborted()
      yield chunk
      signal?.throwIfAborted()
    }
    signal?.throwIfAborted()
  }
  const delimiter = format.delimiter ?? await probeDelimiter(chunks())
  async function* rows() {
    let columns: Map<string, number> | undefined
    for await (const result of readCsvStream(chunks(), { delimiter })) {
      signal?.throwIfAborted()
      if (!result.ok) {
        const { type, line } = result.error
        const code = type === "unclosed-quote" || type === "malformed" ? "malformed" : "too-large"
        throw new StatementError(code, `csv: ${type} at line ${line}`)
      }
      const { line, fields } = result.value
      // The scanner skips empty lines. A single empty field came from a quoted record.
      if (fields.length === 1 && fields[0] && !fields[0].trim()) continue
      if (!columns) columns = appColumns(fields, format)
      else yield appRow(line, fields, columns)
    }
    if (!columns) throw new StatementError("malformed", "the file has no header")
  }
  if (!dateOrder) {
    const detector = dateOrderDetector()
    for await (const row of rows()) detector.add(datePart(row.cell(column)))
    dateOrder = detector.order()
  }
  for await (const row of rows()) {
    yield { row, date: readDate(datePart(row.cell(column)), dateOrder) }
  }
}
