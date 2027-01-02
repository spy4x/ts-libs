/**
 * The I/O ports every server helper in this package talks through.
 *
 * The root `test` task grants `--allow-read --allow-env` and nothing else: no `--allow-write`, no
 * `--allow-run`. A helper that writes files therefore cannot be tested against the real
 * filesystem here. None of these modules call `Deno.*` directly — each takes a port, so the
 * decision logic (what to write, when to flush, which entry is skipped) is tested against an
 * in-memory fake, and {@link denoFileSystem} is a thin adapter around documented `Deno` APIs. The
 * integration tier holds the adapter and the fake to one shared contract (`fs-contract.test.ts`).
 *
 * This is also what keeps the module usable from an in-memory harness or a test double without
 * monkey-patching a global.
 *
 * `FileSystemPort` also has four optional methods for binary files: `readBytes` and `writeBytes` for
 * a whole file or a byte range, `readStream` and `writeStream` for one too large to hold in memory;
 * two for scratch folders: `makeTempDir` and `removeTree`; plus `stat`, `sync`, `realPath`,
 * `openRead`, `makeTempFile`, `chmod`, `link` and `lstat`. They are optional so a port written
 * before them still compiles; `denoFileSystem`, `nodeFileSystem` and the in-memory fake have all
 * fourteen.
 *
 * `writeText` and `atomicWriteJson` take an optional `mode` (such as `0o600`): the permission bits a
 * file is created with, for one that holds keys. An existing file keeps its bits. `mkdirp` takes one
 * too, and it applies it to an existing folder as well, so a private folder stays private.
 *
 * @module
 */

import { type Clock, systemClock } from "../universal/time.ts"

/** A single directory entry, as returned by a directory listing. */
export interface WalkEntry {
  /** Base name, not a path. */
  name: string
  /** Whether the entry is a directory. */
  isDirectory: boolean
  /** Whether the entry is a regular file. */
  isFile: boolean
  /** Whether the entry is a symbolic link; `true` when it is, omitted or `false` otherwise. */
  isSymlink?: boolean
  /** Size in bytes; required only for files. */
  size?: number
}

/**
 * Clock injection point, so throttling is testable without sleeping.
 *
 * @deprecated Identical shape to `Clock` from `@spy4x/platform/universal/time`, which is
 * now the one home for this shape. Use that instead in new code.
 */
export type ClockPort = Clock

/**
 * The host clock.
 *
 * @deprecated Use `systemClock` from `@spy4x/platform/universal/time`.
 */
export const systemClockPort: ClockPort = systemClock

/** What {@link FileSystemPort.stat} and {@link FileSystemPort.lstat} report about a path. */
export interface FileStat {
  /** Whether the path is a directory. */
  isDirectory: boolean
  /** Whether the path is a regular file. */
  isFile: boolean
  /**
   * Whether the path is a symbolic link: `true` for a link and `false` otherwise from `lstat`;
   * omitted from `stat`, which follows symbolic links.
   */
  isSymlink?: boolean
  /** Size in bytes. */
  size: number
  /** Last modification time in whole milliseconds since the epoch; `0` where the platform has none. */
  mtimeMs: number
}

/** Options of {@link FileSystemPort.readBytes}: which bytes to read. */
export interface ReadBytesOptions {
  /** The first byte to read; default `0`. Past the end of the file, the result is empty. */
  offset?: number
  /** The most bytes to read; default all of them up to the end of the file. */
  length?: number
}

/** Options of {@link FileSystemPort.makeTempFile}: optional filename prefix and suffix. */
export interface MakeTempFileOptions {
  /** Leading text for the filename; must not contain `/`, `\` or `\0`. */
  prefix?: string
  /** Trailing text for the filename; must not contain `/`, `\` or `\0`. */
  suffix?: string
}

/** Options of {@link FileSystemPort.openRead}: where to start streaming. */
export interface OpenReadOptions {
  /** Byte offset to start streaming from; default `0`. Must be a non-negative safe integer. */
  offset?: number
}

/** A regular file opened by {@link FileSystemPort.openRead} for streaming from an offset. */
export interface ReadableFileHandle {
  /** Size of the whole file in bytes, regardless of any `offset`. */
  readonly size: number
  /** Last modification time in whole milliseconds since the epoch, or `null` when unavailable. */
  readonly mtimeMs: number | null
  /** File bytes from `offset` to the end, streamed without buffering the whole file. */
  readonly body: ReadableStream<Uint8Array>
  /** Releases the underlying handle. Safe to call more than once or after the stream ends. */
  close(): void
}

/** Options of {@link FileSystemPort.mkdirp}. */
export interface MkdirOptions {
  /**
   * Permission bits for the folder `path` itself, such as `0o700` for one only its owner may open,
   * applied whether this call creates the folder or it existed already. Parents it creates get the
   * default. A platform without POSIX permissions ignores the value.
   */
  mode?: number
}

/** Options of {@link FileSystemPort.writeText}, `writeBytes` and `writeStream`. */
export interface WriteTextOptions {
  /**
   * Permission bits for a file this call creates, such as `0o600` for a file only its owner may
   * read, masked by the process umask. An existing file keeps the permissions it has, and a
   * platform without POSIX permissions ignores the value.
   */
  mode?: number
}

/** Storage primitives a server helper needs. No method here reads `Deno.*` by itself. */
export interface FileSystemPort {
  /** `false` rather than a throw when the path is absent. */
  exists(path: string): Promise<boolean>
  /** Raw text, or `null` when the path is absent. */
  readText(path: string): Promise<string | null>
  /** Write text, replacing any existing content. `options.mode` applies when the file is new. */
  writeText(path: string, content: string, options?: WriteTextOptions): Promise<void>
  /**
   * Append text to the end of the file, creating it first if it does not exist. One call is one
   * write at the filesystem level — never a read-modify-write of the whole file — so a caller
   * appending one line at a time never re-touches an earlier line.
   */
  appendText(path: string, content: string): Promise<void>
  /** Rename over an existing path. Atomic on the same filesystem. */
  rename(from: string, to: string): Promise<void>
  /**
   * Remove a file or an empty folder; a missing path is not an error. A folder with content
   * rejects: use `removeTree`.
   */
  remove(path: string): Promise<void>
  /** Create the directory and any missing parents. `options.mode` applies to `path` even when it exists. */
  mkdirp(path: string, options?: MkdirOptions): Promise<void>
  /** One directory level, entry order unspecified. */
  readDir(path: string): Promise<WalkEntry[]>
  /** Exclusive advisory lock on `path`. `null` when another holder owns it. */
  lock(path: string): Promise<LockHandle | null>
  /**
   * Raw bytes, or `null` when the path is absent: the whole file, or the range `options` names, so a
   * caller can read only what was appended since its last read. Rejects a negative or fractional
   * offset or length. Optional: an implementer written before it was added may leave it out, so a
   * caller checks for it or documents that it needs it.
   */
  readBytes?(path: string, options?: ReadBytesOptions): Promise<Uint8Array | null>
  /**
   * Write bytes, replacing any existing content. `options.mode` applies when the file is new.
   * Optional, as {@link FileSystemPort.readBytes} is.
   */
  writeBytes?(path: string, data: Uint8Array, options?: WriteTextOptions): Promise<void>
  /**
   * The file's bytes as a stream, so a large file never lands in memory at once, or `null` when
   * the path is absent. The caller reads it to the end or cancels it, which closes the file.
   * Optional, as {@link FileSystemPort.readBytes} is.
   */
  readStream?(path: string): Promise<ReadableStream<Uint8Array> | null>
  /**
   * Write everything `source` yields, replacing any existing content, and resolve to the number of
   * bytes written. `options.mode` applies when the file is new. When `source` errors, the call
   * rejects and the file may hold part of it: write to a temporary path and `rename` it into place
   * for an all-or-nothing write. Optional, as {@link FileSystemPort.readBytes} is.
   */
  writeStream?(
    path: string,
    source: ReadableStream<Uint8Array>,
    options?: WriteTextOptions,
  ): Promise<number>
  /**
   * Create a new, empty folder with a name no other call gets, inside the existing folder
   * `parent`, and resolve to its path. Optional, as {@link FileSystemPort.readBytes} is.
   */
  makeTempDir?(parent: string): Promise<string>
  /**
   * Remove a file, or a folder with everything in it; a missing path is not an error. Optional, as
   * {@link FileSystemPort.readBytes} is.
   */
  removeTree?(path: string): Promise<void>
  /**
   * Kind, size and modification time of `path`, or `null` when it is absent. Optional, as
   * {@link FileSystemPort.readBytes} is.
   */
  stat?(path: string): Promise<FileStat | null>
  /**
   * Flush the content of the file at `path` to the storage device (fsync), so a crash after this
   * call cannot leave it empty or half written. A folder works too: syncing it keeps a rename into
   * it. A missing path rejects with `NotFound`. On Windows a read-only file resolves without a
   * flush, because Windows flushes only a handle opened for writing and cannot open that file so
   * without changing its attributes. Optional, as {@link FileSystemPort.readBytes} is.
   */
  sync?(path: string): Promise<void>
  /**
   * Resolve symlinks in `path` and return the canonical path. Rejects with a cross-runtime
   * `NotFound` error when `path` is missing. Optional, as {@link FileSystemPort.readBytes} is.
   */
  realPath?(path: string): Promise<string>
  /**
   * Open a regular file for streaming from `options.offset` (default `0`). Returns `null` when
   * `path` is missing or not a regular file (for example a directory). Rejects with `RangeError`
   * when `offset` is not a non-negative safe integer, and rethrows other errors such as
   * `NotADirectory`.
   * Optional, as {@link FileSystemPort.readBytes} is.
   */
  openRead?(path: string, options?: OpenReadOptions): Promise<ReadableFileHandle | null>
  /**
   * Create a new private temporary file inside the existing folder `dir` with mode `0o600` from
   * creation and exclusive creation (fails or retries on collision, never overwrites an existing
   * file or follows a symlink), and resolve to its path. Rejects with `NotFound` when `dir` is
   * missing, and `RangeError` when `prefix` or `suffix` contains `/`, `\` or `\0`.
   * Optional, as {@link FileSystemPort.readBytes} is.
   */
  makeTempFile?(dir: string, options?: MakeTempFileOptions): Promise<string>
  /**
   * Set the permission bits of the existing file or folder `path` to `mode` directly, not masked
   * by the process umask. Rejects with `NotFound` when `path` is missing. A platform without POSIX
   * permissions ignores the value. Optional, as {@link FileSystemPort.readBytes} is.
   */
  chmod?(path: string, mode: number): Promise<void>
  /**
   * Create a hard link at `newPath` pointing to `existingPath`. Rejects atomically with
   * `AlreadyExists` when `newPath` already exists (including a symbolic link), and `NotFound` when
   * `existingPath` or `newPath`'s parent folder is missing.
   * Optional, as {@link FileSystemPort.readBytes} is.
   */
  link?(existingPath: string, newPath: string): Promise<void>
  /**
   * Like {@link FileSystemPort.stat}, without following a symbolic link at `path`: sets
   * `isSymlink` to `true` for a link (`isFile` and `isDirectory` both `false`) and `false`
   * otherwise, and returns `null` when `path` is absent. Rethrows other errors such as
   * `NotADirectory`. Optional, as {@link FileSystemPort.readBytes} is.
   */
  lstat?(path: string): Promise<FileStat | null>
}

/** A held file lock. Releasing twice is a no-op. */
export interface LockHandle {
  /** Frees the lock. */
  release(): Promise<void>
}

/** Chunked byte source for streaming hashing. */
export interface ByteReader {
  /** Yield the file's bytes in order. Chunk boundaries carry no meaning. */
  chunks(): AsyncIterable<Uint8Array>
}
