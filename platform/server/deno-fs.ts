/**
 * {@link denoFileSystem}, the `Deno`-backed implementation of `FileSystemPort`.
 *
 * @module
 */

import { join } from "@std/path"

import { checkOffset, checkRange, checkTempFileOptions, readUpTo } from "./_read-range.ts"
// `isFsError` itself lives in `runtime-fs.ts`, which imports this file.
import { matchesFsError as isFsError } from "./_runtime-host.ts"
import type {
  ByteReader,
  FileSystemPort,
  LockHandle,
  ReadableFileHandle,
  WalkEntry,
} from "./ports.ts"

/**
 * {@link FileSystemPort} backed by Deno's filesystem APIs.
 *
 * Every method body is a thin wrapper over one documented `Deno` call. The root test task grants
 * `--allow-read` and `--allow-env` only, so the write side is checked in the integration tier, by
 * the same contract suite the in-memory fake passes. The *decisions* — which file to write, when to
 * flush, which entry to skip — are tested against an in-memory fake in the modules that use this
 * port. Reviewers should read this file as the boundary, not as logic.
 *
 * `readText` and `readDir` map a missing path to `null` / `[]` so callers do not need to know
 * which of Deno's two not-found shapes a platform produces.
 */
export const denoFileSystem: FileSystemPort = {
  async exists(path) {
    try {
      await Deno.stat(path)
      return true
    } catch (error) {
      if (isFsError(error, "NotFound")) return false
      throw error
    }
  },

  async readText(path) {
    try {
      return await Deno.readTextFile(path)
    } catch (error) {
      if (isFsError(error, "NotFound")) return null
      throw error
    }
  },

  writeText(path, content, options) {
    const mode = options?.mode
    if (mode === undefined) return Deno.writeTextFile(path, content)
    return writeWithMode(path, new TextEncoder().encode(content), mode)
  },

  appendText(path, content) {
    return Deno.writeTextFile(path, content, { append: true, create: true })
  },

  rename(from, to) {
    return Deno.rename(from, to)
  },

  async remove(path) {
    try {
      await Deno.remove(path)
    } catch (error) {
      if (isFsError(error, "NotFound")) return
      throw error
    }
  },

  async mkdirp(path, options) {
    await Deno.mkdir(path, { recursive: true, ...modeOption(options?.mode) })
    // `mkdir` leaves an existing folder's bits alone and masks a new one's with the umask.
    if (options?.mode !== undefined) await Deno.chmod(path, options.mode)
  },

  async readDir(path): Promise<WalkEntry[]> {
    const entries: WalkEntry[] = []
    try {
      for await (const entry of Deno.readDir(path)) {
        entries.push({
          name: entry.name,
          isDirectory: entry.isDirectory,
          isFile: entry.isFile,
          ...(entry.isSymlink ? { isSymlink: true } : {}),
        })
      }
    } catch (error) {
      if (isFsError(error, "NotFound")) return []
      throw error
    }
    return Promise.all(
      entries.map((entry) => withSize(join(path, entry.name), entry)),
    )
  },

  async readBytes(path, options) {
    if (options === undefined) {
      try {
        return await Deno.readFile(path)
      } catch (error) {
        if (isFsError(error, "NotFound")) return null
        throw error
      }
    }
    const { offset, length } = checkRange(options)
    let file: Deno.FsFile
    try {
      file = await Deno.open(path, { read: true })
    } catch (error) {
      if (isFsError(error, "NotFound")) return null
      throw error
    }
    try {
      await file.seek(offset, Deno.SeekMode.Start)
      return await readUpTo(async (buffer) => (await file.read(buffer)) ?? 0, length)
    } finally {
      file.close()
    }
  },

  writeBytes(path, data, options) {
    const mode = options?.mode
    if (mode === undefined) return Deno.writeFile(path, data)
    return writeWithMode(path, data, mode)
  },

  async readStream(path) {
    try {
      // The stream closes the file when it is read to the end or cancelled.
      return (await Deno.open(path, { read: true })).readable
    } catch (error) {
      if (isFsError(error, "NotFound")) return null
      throw error
    }
  },

  async writeStream(path, source, options) {
    let file: Deno.FsFile
    try {
      file = await Deno.open(path, {
        write: true,
        create: true,
        truncate: true,
        ...modeOption(options?.mode),
      })
    } catch (error) {
      // Nothing will read the source now: cancel it, so its producer stops and frees what it holds.
      await source.cancel(error).catch(() => {})
      throw error
    }
    let written = 0
    const counter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        written += chunk.byteLength
        controller.enqueue(chunk)
      },
    })
    // `pipeTo` closes the file on success and aborts it, which also closes it, on an error.
    await source.pipeThrough(counter).pipeTo(file.writable)
    return written
  },

  makeTempDir(parent) {
    return Deno.makeTempDir({ dir: parent })
  },

  async removeTree(path) {
    try {
      await Deno.remove(path, { recursive: true })
    } catch (error) {
      if (isFsError(error, "NotFound")) return
      throw error
    }
  },

  async stat(path) {
    try {
      const info = await Deno.stat(path)
      return {
        isDirectory: info.isDirectory,
        isFile: info.isFile,
        size: info.size,
        mtimeMs: info.mtime?.getTime() ?? 0,
      }
    } catch (error) {
      if (isFsError(error, "NotFound")) return null
      throw error
    }
  },

  async sync(path) {
    // Read-only, so a file its owner may only read (`0o444`) syncs too: Linux and macOS flush any
    // descriptor. Windows flushes only a handle opened for writing. Neither creates the file.
    // Windows cannot open a folder for writing, and NTFS keeps a rename without a folder sync.
    // Nor a read-only file without changing its attributes, so that one resolves unflushed.
    const windows = Deno.build.os === "windows"
    if (windows && (await Deno.stat(path)).isDirectory) return
    let file: Deno.FsFile
    try {
      file = await Deno.open(path, windows ? { write: true } : { read: true })
    } catch (error) {
      if (windows && error instanceof Deno.errors.PermissionDenied) return
      throw error
    }
    try {
      await file.sync()
    } finally {
      file.close()
    }
  },

  realPath(path) {
    return Deno.realPath(path)
  },

  async openRead(path, options): Promise<ReadableFileHandle | null> {
    const offset = checkOffset(options)
    let file: Deno.FsFile
    try {
      file = await Deno.open(path, { read: true })
    } catch (error) {
      if (isFsError(error, "NotFound") || isFsError(error, "IsADirectory")) return null
      throw error
    }
    let closed = false
    const close = () => {
      if (closed) return
      closed = true
      try {
        file.close()
      } catch {
        // `file.readable` closes the descriptor when fully read or cancelled.
      }
    }
    let info: Deno.FileInfo
    try {
      info = await file.stat()
      if (!info.isFile) {
        close()
        return null
      }
      if (offset > 0) await file.seek(offset, Deno.SeekMode.Start)
    } catch (error) {
      close()
      throw error
    }
    return { size: info.size, mtimeMs: info.mtime?.getTime() ?? null, body: file.readable, close }
  },

  async makeTempFile(dir, options) {
    const { prefix, suffix } = checkTempFileOptions(options)
    return await Deno.makeTempFile({
      dir,
      ...(prefix !== "" ? { prefix } : {}),
      ...(suffix !== "" ? { suffix } : {}),
    })
  },

  chmod(path, mode) {
    return Deno.chmod(path, mode)
  },

  link(existingPath, newPath) {
    return Deno.link(existingPath, newPath)
  },

  async lstat(path) {
    try {
      const info = await Deno.lstat(path)
      return {
        isDirectory: info.isDirectory,
        isFile: info.isFile,
        isSymlink: info.isSymlink,
        size: info.size,
        mtimeMs: info.mtime?.getTime() ?? 0,
      }
    } catch (error) {
      if (isFsError(error, "NotFound")) return null
      throw error
    }
  },

  async lock(path): Promise<LockHandle | null> {
    const file = await Deno.open(path, { create: true, write: true, read: false })
    if (!file.tryLockSync(true)) {
      file.close()
      return null
    }
    let released = false
    return {
      release: () => {
        if (released) return Promise.resolve()
        released = true
        try {
          file.unlockSync()
        } catch {
          // Best effort: the descriptor is closed below either way.
        }
        file.close()
        return Promise.resolve()
      },
    }
  },
}

/** `{ mode }` when a mode was asked for, otherwise no options. */
function modeOption(mode: number | undefined): { mode?: number } {
  return mode === undefined ? {} : { mode }
}

/**
 * Replace the content of `path`. `mode` applies only when this call creates the file, masked by
 * the umask, as in `writeStream`: `Deno.writeFile` with a mode would chmod an existing file.
 */
async function writeWithMode(path: string, data: Uint8Array, mode: number): Promise<void> {
  const file = await Deno.open(path, { write: true, create: true, truncate: true, mode })
  // Piping closes the file, also when the write fails.
  await ReadableStream.from([data]).pipeTo(file.writable)
}

/** Stat a file entry for its byte size; an entry that vanished mid-listing keeps no size. */
async function withSize(path: string, entry: WalkEntry): Promise<WalkEntry> {
  if (!entry.isFile) return entry
  try {
    const stat = await Deno.stat(path)
    return { ...entry, size: stat.size }
  } catch {
    return entry
  }
}

/**
 * {@link ByteReader} over one file, read in chunks so a large file never lands in memory at
 * once.
 */
export function denoByteReader(path: string, chunkSize = 64 * 1024): ByteReader {
  return {
    async *chunks() {
      const file = await Deno.open(path, { read: true })
      try {
        const buffer = new Uint8Array(chunkSize)
        for (;;) {
          const read = await file.read(buffer)
          if (read === null) return
          // Copy: the next read overwrites `buffer`.
          yield buffer.slice(0, read)
        }
      } finally {
        file.close()
      }
    },
  }
}
