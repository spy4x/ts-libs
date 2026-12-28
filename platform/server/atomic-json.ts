/**
 * Atomic JSON persistence: read a document, and replace one without ever leaving a half-written
 * file behind.
 *
 * "Atomic" here means the target path is only ever replaced by `rename`, which is atomic within
 * one filesystem — a reader sees either the old document or the new one, never a partial write.
 * The temporary file name carries a random version 7 UUID, so two writers never share one, even
 * with the same pid and counter (every container app runs as pid 1). The pid and the counter only
 * make a leftover file easy to trace.
 *
 * Everything goes through a {@link FileSystemPort}, so all of this is testable with an in-memory
 * fake under the root test task's `--allow-read --allow-env` grant.
 *
 * @module
 */

import type { ArkErrors } from "arktype"
import { dirname } from "@std/path"
import { isArkErrors } from "@spy4x/validation"

import { uuidV7 } from "../universal/uuid.ts"
import type { FileSystemPort, WriteTextOptions } from "./ports.ts"

/** Result of reading a JSON document. */
export type ReadJsonResult<T> =
  | { kind: "ok"; value: T }
  | { kind: "missing" }
  | { kind: "invalid"; raw: string; reason: string }

/** Options of {@link readJsonFile}. */
export interface ReadJsonOptions<T> {
  /**
   * An arktype type the parsed document must match, such as `type({ count: "number" })`. A
   * document that does not match is `{ kind: "invalid" }` with arktype's summary as the reason,
   * and `value` is what the type returns, morphs applied. A failure is recognised by its shape
   * (`isArkErrors` from `@spy4x/validation`), not by `instanceof`, so a type built with the app's
   * own copy of arktype works too. Left out, the parsed JSON is returned unchecked as `T`.
   */
  schema?: (data: unknown) => T | ArkErrors
}

/**
 * Read and parse a JSON document.
 *
 * A missing file is `{ kind: "missing" }`, not an error: a first run has no state yet. Unparseable
 * content, or content that fails `options.schema`, is `{ kind: "invalid" }` and keeps the raw
 * text, so a caller can quarantine or repair it instead of silently starting from scratch. Without
 * a schema, `T` is the caller's claim, not a check: a file edited by hand or written by an older
 * version comes back as `T` whatever it holds.
 */
export async function readJsonFile<T>(
  fs: FileSystemPort,
  path: string,
  options: ReadJsonOptions<T> = {},
): Promise<ReadJsonResult<T>> {
  const raw = await fs.readText(path)
  if (raw === null) return { kind: "missing" }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return {
      kind: "invalid",
      raw,
      reason: error instanceof Error ? error.message : String(error),
    }
  }
  if (options.schema === undefined) return { kind: "ok", value: parsed as T }
  const checked = options.schema(parsed)
  if (isArkErrors(checked)) return { kind: "invalid", raw, reason: checked.summary }
  return { kind: "ok", value: checked as T }
}

/** Where a temporary file should live, given the document it will replace. */
export interface TempPathOptions {
  /** Normally the process id; traces a leftover file, does not make the name unique. */
  pid: number
  /** Normally a monotonic counter; traces a leftover file, does not make the name unique. */
  sequence: number
}

/**
 * Build the temp path for an atomic write: `<path>.<pid>.<sequence>.<uuid>.tmp`, with a new
 * version 7 UUID on every call. The UUID makes the name unique; the pid and sequence only help
 * trace a leftover file.
 *
 * The suffix is appended rather than prepended so the file stays in the target directory (a
 * rename across filesystems is not atomic) and remains visible to a `*.json` cleanup glob.
 */
export function tempPathFor(path: string, options: TempPathOptions): string {
  return `${path}.${options.pid}.${options.sequence}.${uuidV7()}.tmp`
}

/** Options of {@link atomicWriteText}. */
export interface AtomicWriteTextOptions extends TempPathOptions {
  /** The file to replace. */
  path: string
  /** The UTF-8 text to write to the temporary file before renaming it over `path`. */
  text: string
  /** Options for the write of the temporary file, such as its permission bits. */
  write?: WriteTextOptions
}

/**
 * Replace `path` with `text` atomically:
 * `atomicWriteText(fs, { path, text, pid, sequence, write? })`.
 *
 * Write-temp-then-rename, with the temp removed if any step throws so a failed write does not
 * leave litter next to the real file. Where the port has `sync`, the temp file is flushed to disk
 * before the rename, so a crash cannot leave an empty file under the real name, and the folder
 * after it, so a crash cannot bring back the old file. With `write.mode`, the temporary file is
 * created with those bits masked by the process umask (as `open` does), and the rename carries
 * them over to the file on every write.
 *
 * @returns the temp path that was renamed away.
 */
export async function atomicWriteText(
  fs: FileSystemPort,
  options: AtomicWriteTextOptions,
): Promise<string> {
  const { path, text, write, ...tempOptions } = options
  const temp = tempPathFor(path, tempOptions)
  try {
    await fs.mkdirp(dirname(path))
    await fs.writeText(temp, text, write)
    // Without it, a crash soon after the rename can leave an empty file under the real name.
    await fs.sync?.(temp)
    await fs.rename(temp, path)
    // Without it, a crash soon after the rename can bring the old document back on some disks.
    await fs.sync?.(dirname(path))
  } catch (error) {
    await fs.remove(temp).catch(() => {})
    throw error
  }
  return temp
}

/** Options of {@link atomicWriteJson}. */
export interface AtomicWriteJsonOptions extends TempPathOptions {
  /** The document to replace. */
  path: string
  /** What to serialise with `JSON.stringify`. */
  value: unknown
  /** Indentation passed to `JSON.stringify`. Default: 2; `0` for compact. */
  space?: number
  /** Options for the write of the temporary file, such as its permission bits. */
  write?: WriteTextOptions
}

/**
 * Serialise `value` and replace `path` with it atomically:
 * `atomicWriteJson(fs, { path, value, pid, sequence, space?, write? })`.
 *
 * Write-temp-then-rename, with the temp removed if either step throws so a failed write does not
 * leave litter next to the real document. Where the port has `sync`, the temp file is flushed to
 * disk before the rename, so a crash cannot leave an empty document under the real name, and the
 * folder after it, so a crash cannot bring back the old document. With
 * `write.mode`, the temporary file is created with those bits masked by the process umask (as
 * `open` does), and the rename carries them over to the document on every write: pass
 * `write: { mode: 0o600 }` for a document only its owner may read, under any common umask.
 *
 * @returns the temp path that was renamed away.
 */
export function atomicWriteJson(
  fs: FileSystemPort,
  options: AtomicWriteJsonOptions,
): Promise<string>
/**
 * @deprecated Use `atomicWriteJson(fs, { path, value, pid, sequence, space, write })`; 2.0 removes
 * this form.
 *
 * @param fs The file system to write through.
 * @param path The document to replace.
 * @param value What to serialise with `JSON.stringify`.
 * @param options Where the temporary file lives, see {@link TempPathOptions}.
 * @param space Indentation passed to `JSON.stringify`. `0` for compact.
 * @param write Options for the write of the temporary file, such as its permission bits.
 */
export function atomicWriteJson(
  fs: FileSystemPort,
  path: string,
  value: unknown,
  options: TempPathOptions,
  space?: number,
  write?: WriteTextOptions,
): Promise<string>
export async function atomicWriteJson(
  fs: FileSystemPort,
  pathOrOptions: string | AtomicWriteJsonOptions,
  positionalValue?: unknown,
  positionalOptions?: TempPathOptions,
  positionalSpace?: number,
  positionalWrite?: WriteTextOptions,
): Promise<string> {
  const { path, value, space = 2, write, ...tempOptions } = typeof pathOrOptions === "string"
    ? {
      ...positionalOptions!,
      path: pathOrOptions,
      value: positionalValue,
      space: positionalSpace,
      write: positionalWrite,
    }
    : pathOrOptions
  return await atomicWriteText(fs, {
    ...tempOptions,
    path,
    text: JSON.stringify(value, null, space),
    write,
  })
}
