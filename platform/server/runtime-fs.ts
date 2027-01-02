/**
 * {@link runtimeFileSystem}, a `FileSystemPort` for whichever runtime runs it,
 * {@link nodeFileSystem}, the one for Node and Bun, and {@link fsError} and {@link isFsError},
 * which make and recognise a file-system error the same way on all three.
 *
 * `node:fs/promises` is imported on the first call on Node or Bun, never at import time, so Deno
 * code that only imports this module never loads it, and its type check never sees Node's types.
 *
 * @example
 * ```ts
 * const fs = runtimeFileSystem
 * const keys = await fs.readText("/run/secrets/vapid.json")
 * const dir = await fs.makeTempDir!("/tmp")
 * try {
 *   await fs.writeBytes!(`${dir}/original`, new Uint8Array([1, 2, 3]))
 * } finally {
 *   await fs.removeTree!(dir)
 * }
 * ```
 *
 * @module
 */

import { join } from "@std/path"

import {
  currentHost,
  fileSystemOver,
  type FsErrorKind,
  fsErrorOver,
  matchesFsError,
} from "./_runtime-host.ts"
import { checkOffset, checkRange, checkTempFileOptions, readUpTo } from "./_read-range.ts"
import { type ChunkWriter, writeChunks } from "./_write-chunks.ts"
import { denoFileSystem } from "./deno-fs.ts"
import type { FileSystemPort, ReadableFileHandle, WalkEntry } from "./ports.ts"

/** A `node:fs/promises` file handle, as far as this file uses it. */
interface NodeFileHandle extends ChunkWriter {
  read(
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
  ): Promise<{ bytesRead: number }>
  stat(): Promise<{ isFile(): boolean; size: number; mtimeMs: number }>
  sync(): Promise<void>
  close(): Promise<void>
}

/** `node:fs/promises`, as far as this file uses it. */
interface NodeFs {
  stat(path: string): Promise<
    { size: number; mtimeMs: number; isFile(): boolean; isDirectory(): boolean }
  >
  lstat(path: string): Promise<
    {
      size: number
      mtimeMs: number
      isFile(): boolean
      isDirectory(): boolean
      isSymbolicLink(): boolean
    }
  >
  realpath(path: string): Promise<string>
  readFile(path: string, encoding: "utf8"): Promise<string>
  readFile(path: string): Promise<Uint8Array>
  writeFile(path: string, data: string | Uint8Array, options: { mode?: number }): Promise<void>
  appendFile(path: string, data: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  link(existingPath: string, newPath: string): Promise<void>
  rm(path: string, options: { force?: boolean; recursive?: boolean }): Promise<void>
  rmdir(path: string): Promise<void>
  mkdir(path: string, options: { recursive: true; mode?: number }): Promise<unknown>
  chmod(path: string, mode: number): Promise<void>
  readdir(
    path: string,
    options: { withFileTypes: true },
  ): Promise<
    { name: string; isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }[]
  >
  open(path: string, flags: string, mode?: number): Promise<NodeFileHandle>
  mkdtemp(prefix: string): Promise<string>
}

let nodeFsModule: Promise<NodeFs> | undefined

/**
 * Load `node:fs/promises` without letting the type checker resolve it. A literal specifier makes
 * `deno check` pull `@types/node` into every program that imports this module, which retypes
 * `setTimeout` as returning a `Timeout` and breaks code that stores its handle as a `number`
 * (`server/db/testing/node-sqlite-driver.ts` measured the same). `deno publish` warns that it
 * cannot analyze this import; that is expected and harmless, since a `node:` specifier needs no
 * rewriting, and Deno has no comment that silences the warning.
 */
const nodeFs = (): Promise<NodeFs> =>
  nodeFsModule ??= import(["node", "fs/promises"].join(":")) as Promise<NodeFs>

/** `null` instead of a not-found error from `read`. */
async function orNull<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read()
  } catch (error) {
    if (isFsError(error, "NotFound")) return null
    throw error
  }
}

/** A plain `Uint8Array` view of a Node `Buffer`, so it compares equal to one. */
function plainBytes(data: Uint8Array): Uint8Array {
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
}

/**
 * {@link FileSystemPort} over `node:fs/promises`, for Node and Bun. Every method is a thin wrapper
 * over one documented call, and a missing path maps to `null`, `false` or `[]` as in
 * `denoFileSystem`.
 *
 * `lock` always rejects: neither Node nor Bun has an advisory file lock, and a lock file made
 * with an exclusive create would outlive a crashed holder and lock the job forever.
 */
export const nodeFileSystem: FileSystemPort = {
  async exists(path) {
    const fs = await nodeFs()
    return (await orNull(() => fs.stat(path))) !== null
  },

  async readText(path) {
    const fs = await nodeFs()
    return await orNull(() => fs.readFile(path, "utf8"))
  },

  async writeText(path, content, options) {
    await (await nodeFs()).writeFile(path, content, { mode: options?.mode })
  },

  async appendText(path, content) {
    await (await nodeFs()).appendFile(path, content)
  },

  async rename(from, to) {
    await (await nodeFs()).rename(from, to)
  },

  async remove(path) {
    const fs = await nodeFs()
    try {
      await fs.rm(path, { force: true })
    } catch (error) {
      // `rm` refuses any folder with `ERR_FS_EISDIR`; `rmdir` removes an empty one and rejects
      // one with content.
      const code = (error as { code?: unknown } | null)?.code
      if (code !== "ERR_FS_EISDIR" && !isFsError(error, "IsADirectory")) throw error
      try {
        await fs.rmdir(path)
      } catch (rmdirError) {
        // The folder vanished between the two calls.
        if (!isFsError(rmdirError, "NotFound")) throw rmdirError
      }
    }
  },

  async mkdirp(path, options) {
    const fs = await nodeFs()
    await fs.mkdir(path, { recursive: true, mode: options?.mode })
    // `mkdir` leaves an existing folder's bits alone and masks a new one's with the umask.
    if (options?.mode !== undefined) await fs.chmod(path, options.mode)
  },

  async readDir(path): Promise<WalkEntry[]> {
    const fs = await nodeFs()
    const entries = await orNull(() => fs.readdir(path, { withFileTypes: true }))
    if (entries === null) return []
    return await Promise.all(entries.map(async (entry): Promise<WalkEntry> => {
      const listed: WalkEntry = {
        name: entry.name,
        isDirectory: entry.isDirectory(),
        isFile: entry.isFile(),
        ...(entry.isSymbolicLink() ? { isSymlink: true } : {}),
      }
      if (!listed.isFile) return listed
      // An entry that vanished mid-listing keeps no size, as in `denoFileSystem`.
      const stat = await fs.stat(join(path, entry.name)).catch(() => null)
      return stat ? { ...listed, size: stat.size } : listed
    }))
  },

  lock() {
    return Promise.reject(new Error("no file lock on Node or Bun: use denoFileSystem on Deno"))
  },

  async readBytes(path, options) {
    const fs = await nodeFs()
    if (options === undefined) {
      const data = await orNull(() => fs.readFile(path))
      return data === null ? null : plainBytes(data)
    }
    const { offset, length } = checkRange(options)
    const file = await orNull(() => fs.open(path, "r"))
    if (file === null) return null
    let position = offset
    try {
      return await readUpTo(async (buffer) => {
        const { bytesRead } = await file.read(buffer, 0, buffer.byteLength, position)
        position += bytesRead
        return bytesRead
      }, length)
    } finally {
      await file.close()
    }
  },

  async writeBytes(path, data, options) {
    await (await nodeFs()).writeFile(path, data, { mode: options?.mode })
  },

  async readStream(path) {
    const fs = await nodeFs()
    const file = await orNull(() => fs.open(path, "r"))
    if (file === null) return null
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const buffer = new Uint8Array(64 * 1024)
          const { bytesRead } = await file.read(buffer, 0, buffer.byteLength, null)
          if (bytesRead > 0) return controller.enqueue(buffer.subarray(0, bytesRead))
          await file.close()
          controller.close()
        } catch (error) {
          await file.close().catch(() => {})
          controller.error(error)
        }
      },
      cancel: () => file.close(),
    })
  },

  async writeStream(path, source, options) {
    let file
    try {
      const fs = await nodeFs()
      file = await fs.open(path, "w", options?.mode)
    } catch (error) {
      // Nothing will read the source now: cancel it, so its producer stops and frees what it holds.
      await source.cancel(error).catch(() => {})
      throw error
    }
    try {
      // `write` may land part of a chunk; `writeChunks` writes the rest.
      return await writeChunks(file, source)
    } finally {
      await file.close()
    }
  },

  async makeTempDir(parent) {
    return await (await nodeFs()).mkdtemp(join(parent, "tmp-"))
  },

  async removeTree(path) {
    await (await nodeFs()).rm(path, { recursive: true, force: true })
  },

  async stat(path) {
    const fs = await nodeFs()
    const info = await orNull(() => fs.stat(path))
    if (info === null) return null
    return {
      isDirectory: info.isDirectory(),
      isFile: info.isFile(),
      size: info.size,
      // Whole milliseconds, as Deno's `Date` gives them; Node adds a fraction.
      mtimeMs: Math.trunc(info.mtimeMs),
    }
  },

  async sync(path) {
    // Read-only, so a file its owner may only read (`0o444`) syncs too: Linux and macOS flush any
    // descriptor. Windows flushes only a handle opened for writing (`r+`). Neither creates the file.
    // Windows cannot open a folder for writing, and NTFS keeps a rename without a folder sync.
    // Nor a read-only file without changing its attributes (`EPERM`): it resolves unflushed.
    const { process } = globalThis as { process?: { platform?: string } }
    const windows = process?.platform === "win32"
    if (windows && (await (await nodeFs()).stat(path)).isDirectory()) return
    let file
    try {
      file = await (await nodeFs()).open(path, windows ? "r+" : "r")
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      if (windows && (code === "EPERM" || code === "EACCES")) return
      throw error
    }
    try {
      await file.sync()
    } finally {
      await file.close()
    }
  },

  async realPath(path) {
    return await (await nodeFs()).realpath(path)
  },

  async openRead(path, options): Promise<ReadableFileHandle | null> {
    const offset = checkOffset(options)
    const fs = await nodeFs()
    let file: NodeFileHandle
    try {
      file = await fs.open(path, "r")
    } catch (error) {
      if (isFsError(error, "NotFound") || isFsError(error, "IsADirectory")) return null
      throw error
    }
    let closed = false
    const close = () => {
      if (closed) return
      closed = true
      file.close().catch(() => {})
    }
    let info: { isFile(): boolean; size: number; mtimeMs: number }
    try {
      info = await file.stat()
    } catch (error) {
      close()
      throw error
    }
    if (!info.isFile()) {
      close()
      return null
    }
    let position = offset
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const buffer = new Uint8Array(64 * 1024)
          const { bytesRead } = await file.read(buffer, 0, buffer.byteLength, position)
          if (bytesRead === 0) {
            close()
            controller.close()
            return
          }
          position += bytesRead
          controller.enqueue(buffer.subarray(0, bytesRead))
        } catch (error) {
          close()
          controller.error(error)
        }
      },
      cancel() {
        close()
      },
    })
    return { size: info.size, mtimeMs: Math.trunc(info.mtimeMs), body, close }
  },

  async makeTempFile(dir, options) {
    const { prefix, suffix } = checkTempFileOptions(options)
    const fs = await nodeFs()
    const bytes = new Uint8Array(12)
    for (let attempt = 0; attempt < 16; attempt++) {
      crypto.getRandomValues(bytes)
      const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
      const candidate = join(dir, `${prefix}${hex}${suffix}`)
      let handle: NodeFileHandle
      try {
        handle = await fs.open(candidate, "wx", 0o600)
      } catch (error) {
        if (isFsError(error, "AlreadyExists")) continue
        throw error
      }
      await handle.close()
      return candidate
    }
    throw fsError("AlreadyExists", `could not create unique temp file in ${dir}`)
  },

  async chmod(path, mode) {
    await (await nodeFs()).chmod(path, mode)
  },

  async link(existingPath, newPath) {
    await (await nodeFs()).link(existingPath, newPath)
  },

  async lstat(path) {
    const fs = await nodeFs()
    const info = await orNull(() => fs.lstat(path))
    if (info === null) return null
    return {
      isDirectory: info.isDirectory(),
      isFile: info.isFile(),
      isSymlink: info.isSymbolicLink(),
      size: info.size,
      // Whole milliseconds, as Deno's `Date` gives them; Node adds a fraction.
      mtimeMs: Math.trunc(info.mtimeMs),
    }
  },
}

/**
 * The file system of the running runtime: `denoFileSystem` on Deno, {@link nodeFileSystem} on
 * Node and Bun. Every optional method of `FileSystemPort` is there; `lock` works on Deno only.
 *
 * On Deno each call needs the matching `--allow-read` or `--allow-write`.
 */
export const runtimeFileSystem: FileSystemPort = fileSystemOver(currentHost, {
  deno: denoFileSystem,
  node: nodeFileSystem,
})

export type { FsErrorKind }

/**
 * A file-system error of `kind` for the running runtime, for code that reports a failure the way
 * the platform would. On Deno it is `Deno.errors[kind]`, so `instanceof Deno.errors.NotFound`
 * keeps working. On Node and Bun it is an `Error` whose `name` is `kind`, with Node's `code`
 * (`ENOENT`, `EEXIST`) when the kind has one. Recognise it with {@link isFsError}.
 *
 * @example
 * ```ts
 * declare const path: string
 * declare const bytes: Uint8Array | null // what a store read for `path`
 * if (bytes === null) throw fsError("NotFound", `No such object: ${path}`)
 * ```
 */
export function fsError(kind: FsErrorKind, message: string): Error {
  return fsErrorOver(currentHost(), kind, message)
}

/**
 * Whether `error` is a file-system error of `kind` from any runtime: one {@link fsError} made, one
 * Deno threw (its `name` is the kind), or one Node or Bun threw (its `code`, such as `ENOENT`).
 */
export function isFsError(error: unknown, kind: FsErrorKind): boolean {
  return matchesFsError(error, kind)
}
