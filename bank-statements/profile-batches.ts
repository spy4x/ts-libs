import { readCsvStream } from "@spy4x/platform/universal/csv"
import { checkHeader, checkProfile, readRow, type StatementProfile } from "./profile.ts"
import { matchProfile } from "./profiles.ts"
import {
  checkRowCount,
  DEFAULT_MAX_BYTES,
  type ParsedStatement,
  StatementError,
  type StatementLimits,
} from "./statement.ts"

/**
 * Read up to 256 transactions and row errors per batch, with file-relative line numbers.
 * Pass a profile or candidates in preference order. Detection opens a bounded sample first,
 * then reopens the same bytes for the first exact match. Use the file's actual encoding.
 * The usual statement limits apply across batches. Stage changes until iteration completes:
 * bad CSV, decoding, limits, abort and source errors can reject after earlier batches.
 * Pass the same signal to the producer to interrupt a pending read.
 */
export async function* parseProfileBatches(
  open: () => AsyncIterable<Uint8Array>,
  profiles: StatementProfile | readonly StatementProfile[],
  options: StatementLimits & { signal?: AbortSignal } = {},
): AsyncGenerator<ParsedStatement> {
  const { signal, maxBytes = DEFAULT_MAX_BYTES } = options
  signal?.throwIfAborted()

  async function* chunks() {
    let size = 0
    for await (const chunk of open()) {
      signal?.throwIfAborted()
      size += chunk.length
      if (size > maxBytes) throw new StatementError("too-large", `file is over ${maxBytes} bytes`)
      yield chunk
    }
    signal?.throwIfAborted()
  }

  const profile = "fingerprint" in profiles ? profiles : await detect(chunks(), profiles)
  checkProfile(profile)
  signal?.throwIfAborted()
  const { encoding, delimiter, headerLine } = profile
  const offset = headerLine - 1
  const records = offset
    ? readCsvStream(skipPreamble(chunks(), encoding, offset), { delimiter })
    : readCsvStream(chunks(), { encoding, delimiter })
  let header = false
  let count = 0
  let batch: ParsedStatement = { format: "csv", rows: [], rowErrors: [] }
  for await (const result of records) {
    signal?.throwIfAborted()
    if (!result.ok) {
      const { type, line } = result.error
      throw new StatementError("malformed", `csv: ${type} on line ${line + offset}`)
    }
    const { fields } = result.value
    if (fields.length === 1 && fields[0] && !fields[0].trim()) continue
    const line = result.value.line + offset
    if (!header) {
      checkHeader({ fields, line }, profile)
      header = true
      continue
    }
    checkRowCount(++count, options.maxRows)
    const row = readRow(fields, line, profile)
    if (typeof row === "string") batch.rowErrors.push({ line, reason: row })
    else batch.rows.push(row)
    if (count % 256 === 0) {
      yield batch
      signal?.throwIfAborted()
      batch = { format: "csv", rows: [], rowErrors: [] }
    }
  }
  if (!header) checkHeader(undefined, profile)
  if (batch.rows.length || batch.rowErrors.length) {
    yield batch
    signal?.throwIfAborted()
  }
}

/** Cover matchProfile's 65,536 UTF-16 units even at three UTF-8 bytes each plus a BOM. */
async function detect(
  chunks: AsyncIterable<Uint8Array>,
  profiles: readonly StatementProfile[],
): Promise<StatementProfile> {
  const sample = new Uint8Array(65_536 * 3 + 3)
  let size = 0
  for await (const chunk of chunks) {
    const part = chunk.subarray(0, sample.length - size)
    sample.set(part, size)
    size += part.length
    if (size === sample.length) break
  }
  const samples = new Map<string, string>()
  for (const profile of profiles) {
    checkProfile(profile)
    const { encoding, fingerprint: { headers, columns, delimiter } } = profile
    if (!headers.length) continue
    // A perfect score on a subset of names would silently accept a changed column.
    if (headers.length !== columns || delimiter !== profile.delimiter) {
      throw new TypeError("bad profile: incomplete or inconsistent header fingerprint")
    }
    const text = samples.get(encoding) ?? new TextDecoder(encoding).decode(sample.subarray(0, size))
    samples.set(encoding, text)
    if (matchProfile(text, [profile])[0]?.score === 1) return profile
  }
  throw new StatementError("unsupported", "no profile matches the CSV header")
}

/** Skip physical lines before interpreting quotes, including in split UTF-16 input. */
async function* skipPreamble(
  chunks: AsyncIterable<Uint8Array>,
  encoding: string,
  lines: number,
): AsyncGenerator<Uint8Array> {
  const decoder = new TextDecoder(encoding, { fatal: true })
  const encoder = new TextEncoder()
  for await (const chunk of chunks) {
    for (let at = 0; at < chunk.length; at += 65_536) {
      const text = decoder.decode(chunk.subarray(at, at + 65_536), { stream: true })
      let start = 0
      while (lines) {
        const end = text.indexOf("\n", start)
        if (end === -1) break
        start = end + 1
        lines--
      }
      if (!lines) yield encoder.encode(text.slice(start))
    }
  }
  decoder.decode()
}
