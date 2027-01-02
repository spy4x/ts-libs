/**
 * Test helpers for server code. Import this subpath from tests only.
 *
 * {@link memoryFileSystem} is an in-memory {@link FileSystemPort} that holds to the same contract
 * as the real adapters (`@spy4x/platform/server/runtime-fs`), so code built on the port can be
 * tested without touching the disk, on Deno, Node and Bun alike.
 *
 * @module
 */

import { checkOffset, checkRange, checkTempFileOptions } from "./_read-range.ts"
import { fsError } from "./runtime-fs.ts"
import type { FileSystemPort, LockHandle, WalkEntry } from "./ports.ts"

/** One recorded call on {@link memoryFileSystem}. */
export type FileSystemCall = { op: string; path: string; extra?: string }

/** The in-memory file system, plus the hooks a test asserts on and the faults it injects. */
export interface MemoryFileSystem extends FileSystemPort {
  /**
   * Current file contents as text, keyed by path. Directories are tracked separately. A file
   * written as bytes appears here decoded as UTF-8, and its exact bytes are in {@link bytes}.
   */
  readonly files: Map<string, string>
  /** The exact bytes of the files written through `writeBytes` or `writeStream`, keyed by path. */
  readonly bytes: Map<string, Uint8Array>
  /** Permission bits of the files created with a `mode` and the folders given one, keyed by path. */
  readonly modes: Map<string, number>
  /** Modification time of each file and folder, as `now` gave it, keyed by path. */
  readonly mtimes: Map<string, number>
  /** The clock `mtimes` reads; `Date.now` unless a test replaces it. */
  now: () => number
  /** Paths known to be directories. */
  readonly dirs: Set<string>
  /** Symbolic links keyed by path, mapping each link path to its target. */
  readonly symlinks: Map<string, string>
  /** Every call, in order. */
  readonly calls: FileSystemCall[]
  /** Paths whose write should reject, to exercise failure paths. */
  failWrites: Set<string>
  /** Paths whose rename should reject. */
  failRenames: Set<string>
  /** Locks currently held, keyed by path. */
  readonly locks: Set<string>
}

/**
 * `path` and every ancestor of it, without a trailing slash: `/a/b` → `/a/b`, `/a`. The filesystem
 * root and a bare relative name's `.` are left out, because they always exist.
 */
function withAncestors(path: string): string[] {
  const chain: string[] = []
  let current = path.replace(/\/+$/, "")
  while (current !== "" && current !== "." && current !== "/") {
    chain.push(current)
    const slash = current.lastIndexOf("/")
    current = slash === -1 ? "" : current.slice(0, slash)
  }
  return chain
}

/** `parts` joined into one array. */
function concat(parts: Uint8Array[]): Uint8Array {
  const joined = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0))
  let offset = 0
  for (const part of parts) {
    joined.set(part, offset)
    offset += part.byteLength
  }
  return joined
}

/** The folder holding `path`, or `null` for a path at the root or a bare relative name. */
function parentOf(path: string): string | null {
  return withAncestors(path)[1] ?? null
}

/**
 * Create an in-memory {@link FileSystemPort} seeded with `initial`, a map of path to text content.
 *
 * Like the real disk, it refuses to write, append, rename or lock into a folder that does not exist:
 * the folders that hold the seeded files exist, and `mkdirp` creates a folder with its parents.
 * `lock` leaves an empty lock file behind, as the real adapters do. A missing folder or rename
 * source rejects with `fsError("NotFound", …)`, the error the real adapter throws on the running
 * runtime, so `isFsError(error, "NotFound")` holds on Deno, Node and Bun. The faults a test injects
 * through `failWrites` and `failRenames` reject with a plain `Error`.
 *
 * Every call is recorded in `calls`, so a test can assert what was written and in what order,
 * not only the final state.
 *
 * @example
 * ```ts
 * import { expect } from "@std/expect"
 * import { memoryFileSystem } from "@spy4x/platform/server/testing"
 *
 * const fs = memoryFileSystem({ "/data/state.json": "{}" })
 * await fs.writeText("/data/next.json", `{"n":1}`)
 * expect(fs.files.get("/data/next.json")).toBe(`{"n":1}`)
 * expect(fs.calls.map((call) => call.op)).toEqual(["writeText"])
 * ```
 */
export function memoryFileSystem(initial: Record<string, string> = {}): MemoryFileSystem {
  const files = new Map<string, string>(Object.entries(initial))
  const dirs = new Set<string>(Object.keys(initial).flatMap((path) => withAncestors(path).slice(1)))
  const symlinks = new Map<string, string>()
  const modes = new Map<string, number>()
  const created = Date.now()
  const mtimes = new Map<string, number>([...files.keys(), ...dirs].map((path) => [path, created]))
  /** Mark `path` as modified now. */
  const touch = (path: string): void => {
    mtimes.set(path, fake.now())
  }
  const calls: FileSystemCall[] = []
  const locks = new Set<string>()
  const bytes = new Map<string, Uint8Array>()
  const encoder = new TextEncoder()
  let nextTemp = 1
  /** The exact bytes of `path`, or `undefined` when it is absent. */
  const bytesOf = (path: string): Uint8Array | undefined => {
    const raw = bytes.get(path)
    if (raw) return raw.slice()
    const text = files.get(path)
    return text === undefined ? undefined : encoder.encode(text)
  }
  /** Store `data` as the content of `path`, as `writeBytes` would. */
  const storeBytes = (path: string, data: Uint8Array, mode: number | undefined): void => {
    if (!files.has(path) && mode !== undefined) modes.set(path, mode)
    bytes.set(path, data.slice())
    files.set(path, new TextDecoder().decode(data))
    touch(path)
  }
  /** A rejection for a write into `path`, or `null` when the write may go ahead. */
  const refuseWrite = (path: string): Promise<never> | null => {
    if (fake.failWrites.has(path)) return Promise.reject(new Error(`write refused: ${path}`))
    return missingParent(path)
  }
  /** A rejection like the real one when the folder for `path` is missing, otherwise `null`. */
  const missingParent = (path: string): Promise<never> | null => {
    const parent = parentOf(path)
    if (parent === null || dirs.has(parent)) return null
    return Promise.reject(fsError("NotFound", `no such directory: ${parent}`))
  }
  const fake: MemoryFileSystem = {
    files,
    bytes,
    modes,
    mtimes,
    now: Date.now,
    dirs,
    symlinks,
    calls,
    locks,
    failWrites: new Set(),
    failRenames: new Set(),

    exists(path) {
      calls.push({ op: "exists", path })
      return Promise.resolve(files.has(path) || dirs.has(path))
    },

    readText(path) {
      calls.push({ op: "readText", path })
      return Promise.resolve(files.get(path) ?? null)
    },

    writeText(path, content, options) {
      calls.push({ op: "writeText", path, extra: content })
      if (fake.failWrites.has(path)) return Promise.reject(new Error(`write refused: ${path}`))
      const missing = missingParent(path)
      if (missing) return missing
      // Like the real disk, a mode applies only to a file this call creates.
      if (!files.has(path) && options?.mode !== undefined) modes.set(path, options.mode)
      files.set(path, content)
      bytes.delete(path)
      touch(path)
      return Promise.resolve()
    },

    appendText(path, content) {
      calls.push({ op: "appendText", path, extra: content })
      if (fake.failWrites.has(path)) return Promise.reject(new Error(`write refused: ${path}`))
      const missing = missingParent(path)
      if (missing) return missing
      const raw = bytes.get(path)
      if (raw) storeBytes(path, concat([raw, encoder.encode(content)]), undefined)
      else {
        files.set(path, (files.get(path) ?? "") + content)
        touch(path)
      }
      return Promise.resolve()
    },

    rename(from, to) {
      calls.push({ op: "rename", path: from, extra: to })
      if (fake.failRenames.has(from)) return Promise.reject(new Error(`rename refused: ${from}`))
      const content = files.get(from)
      if (content === undefined) {
        return Promise.reject(fsError("NotFound", `rename source missing: ${from}`))
      }
      const missing = missingParent(to)
      if (missing) return missing
      files.delete(from)
      files.set(to, content)
      const raw = bytes.get(from)
      bytes.delete(from)
      if (raw) bytes.set(to, raw)
      else bytes.delete(to)
      // A rename carries the source's permissions over the target's.
      const mode = modes.get(from)
      modes.delete(from)
      if (mode === undefined) modes.delete(to)
      else modes.set(to, mode)
      // A rename keeps the file's modification time.
      mtimes.set(to, mtimes.get(from)!)
      mtimes.delete(from)
      return Promise.resolve()
    },

    remove(given) {
      calls.push({ op: "remove", path: given })
      // `/x/` is `/x`; `/` stays itself and holds everything.
      const path = given.replace(/(.)\/+$/, "$1")
      const root = path === "/"
      if (root || dirs.has(path)) {
        const inside = (candidate: string) => root || candidate.startsWith(`${path}/`)
        if ([...files.keys(), ...dirs, ...symlinks.keys()].some(inside)) {
          return Promise.reject(new Error(`directory not empty: ${path}`))
        }
        dirs.delete(path)
      }
      files.delete(path)
      bytes.delete(path)
      symlinks.delete(path)
      modes.delete(path)
      mtimes.delete(path)
      return Promise.resolve()
    },

    mkdirp(path, options) {
      calls.push({ op: "mkdirp", path })
      for (const folder of withAncestors(path)) {
        if (!dirs.has(folder)) touch(folder)
        dirs.add(folder)
      }
      // Like the real disk, the mode reaches the folder itself even when it existed already.
      if (options?.mode !== undefined) modes.set(path.replace(/\/+$/, ""), options.mode)
      return Promise.resolve()
    },

    readDir(path) {
      calls.push({ op: "readDir", path })
      const prefix = path.endsWith("/") ? path : `${path}/`
      const entries: WalkEntry[] = []
      // `childOf` returns the single path segment below `prefix`, or `null` when the path is not a
      // direct child. Depth-1 lookups keep a deep-tree test linear rather than quadratic.
      const childOf = (candidate: string): string | null => {
        if (!candidate.startsWith(prefix)) return null
        const rest = candidate.slice(prefix.length)
        if (rest === "" || rest.includes("/")) return null
        return rest
      }
      for (const name of dirs) {
        const child = childOf(name)
        if (child !== null) entries.push({ name: child, isDirectory: true, isFile: false })
      }
      for (const [name, content] of files) {
        const child = childOf(name)
        if (child === null) continue
        entries.push({
          name: child,
          isDirectory: false,
          isFile: true,
          size: bytes.get(name)?.byteLength ?? encoder.encode(content).byteLength,
        })
      }
      for (const name of symlinks.keys()) {
        const child = childOf(name)
        if (child !== null) {
          entries.push({ name: child, isDirectory: false, isFile: false, isSymlink: true })
        }
      }
      return Promise.resolve(entries)
    },

    lock(path) {
      calls.push({ op: "lock", path })
      const missing = missingParent(path)
      if (missing) return missing
      if (!files.has(path)) {
        files.set(path, "")
        touch(path)
      }
      if (locks.has(path)) return Promise.resolve(null)
      locks.add(path)
      const handle: LockHandle = {
        release: () => {
          locks.delete(path)
          return Promise.resolve()
        },
      }
      return Promise.resolve(handle)
    },

    readBytes(path, options) {
      calls.push({ op: "readBytes", path })
      let range: { offset: number; length: number }
      try {
        range = checkRange(options)
      } catch (error) {
        return Promise.reject(error)
      }
      const content = bytesOf(path)
      if (content === undefined) return Promise.resolve(null)
      return Promise.resolve(content.slice(range.offset, range.offset + range.length))
    },

    writeBytes(path, data, options) {
      calls.push({ op: "writeBytes", path })
      const refused = refuseWrite(path)
      if (refused) return refused
      storeBytes(path, data, options?.mode)
      return Promise.resolve()
    },

    readStream(path) {
      calls.push({ op: "readStream", path })
      const content = bytesOf(path)
      if (content === undefined) return Promise.resolve(null)
      return Promise.resolve(ReadableStream.from([content]))
    },

    async writeStream(path, source, options) {
      calls.push({ op: "writeStream", path })
      const refused = refuseWrite(path)
      if (refused) {
        await source.cancel()
        return refused
      }
      // Like the real file, the old content is gone as soon as the write starts.
      storeBytes(path, new Uint8Array(), options?.mode)
      const chunks: Uint8Array[] = []
      try {
        for await (const chunk of source) chunks.push(chunk)
      } finally {
        storeBytes(path, concat(chunks), undefined)
      }
      return chunks.reduce((total, chunk) => total + chunk.byteLength, 0)
    },

    makeTempDir(parent) {
      calls.push({ op: "makeTempDir", path: parent })
      if (!dirs.has(parent.replace(/\/+$/, ""))) {
        return Promise.reject(fsError("NotFound", `no such directory: ${parent}`))
      }
      let path: string
      do path = `${parent.replace(/\/+$/, "")}/tmp-${nextTemp++}`
      while (dirs.has(path) || files.has(path))
      dirs.add(path)
      touch(path)
      return Promise.resolve(path)
    },

    sync(path) {
      calls.push({ op: "sync", path })
      // `/` and `.` hold everything, as in `remove` and `mkdirp`.
      const folder = path.replace(/(.)\/+$/, "$1")
      if (files.has(path) || dirs.has(folder) || folder === "/" || folder === ".") {
        return Promise.resolve()
      }
      return Promise.reject(fsError("NotFound", `no such file: ${path}`))
    },

    removeTree(path) {
      calls.push({ op: "removeTree", path })
      const inside = (candidate: string) => candidate === path || candidate.startsWith(`${path}/`)
      for (const name of [...files.keys()].filter(inside)) {
        files.delete(name)
        bytes.delete(name)
        modes.delete(name)
        mtimes.delete(name)
      }
      for (const name of [...dirs].filter(inside)) {
        dirs.delete(name)
        modes.delete(name)
        mtimes.delete(name)
      }
      for (const name of [...symlinks.keys()].filter(inside)) {
        symlinks.delete(name)
        modes.delete(name)
        mtimes.delete(name)
      }
      return Promise.resolve()
    },

    stat(path) {
      calls.push({ op: "stat", path })
      const mtimeMs = mtimes.get(path) ?? 0
      if (dirs.has(path)) {
        return Promise.resolve({ isDirectory: true, isFile: false, size: 0, mtimeMs })
      }
      const content = bytesOf(path)
      if (content === undefined) return Promise.resolve(null)
      return Promise.resolve({
        isDirectory: false,
        isFile: true,
        size: content.byteLength,
        mtimeMs,
      })
    },

    realPath(path) {
      calls.push({ op: "realPath", path })
      const normalized = path.replace(/(.)\/+$/, "$1")
      if (files.has(normalized) || dirs.has(normalized) || normalized === "/") {
        return Promise.resolve(normalized)
      }
      return Promise.reject(fsError("NotFound", `no such file or directory: ${path}`))
    },

    openRead(path, options) {
      calls.push({ op: "openRead", path })
      let offset: number
      try {
        offset = checkOffset(options)
      } catch (error) {
        return Promise.reject(error)
      }
      if (dirs.has(path)) return Promise.resolve(null)
      const content = bytesOf(path)
      if (content === undefined) return Promise.resolve(null)
      const slice = content.slice(offset)
      return Promise.resolve({
        size: content.byteLength,
        mtimeMs: mtimes.get(path) ?? 0,
        body: ReadableStream.from(slice.byteLength > 0 ? [slice] : []),
        close: () => {},
      })
    },

    makeTempFile(dir, options) {
      calls.push({ op: "makeTempFile", path: dir })
      let affixes: { prefix: string; suffix: string }
      try {
        affixes = checkTempFileOptions(options)
      } catch (error) {
        return Promise.reject(error)
      }
      const folder = dir.replace(/\/+$/, "")
      if (!dirs.has(folder)) {
        return Promise.reject(fsError("NotFound", `no such directory: ${dir}`))
      }
      let path: string
      do path = `${folder}/${affixes.prefix}tmp-${nextTemp++}${affixes.suffix}`
      while (dirs.has(path) || files.has(path) || symlinks.has(path))
      files.set(path, "")
      modes.set(path, 0o600)
      touch(path)
      return Promise.resolve(path)
    },

    chmod(path, mode) {
      calls.push({ op: "chmod", path })
      const normalized = path.replace(/(.)\/+$/, "$1")
      if (files.has(normalized) || dirs.has(normalized)) {
        modes.set(normalized, mode)
        return Promise.resolve()
      }
      return Promise.reject(fsError("NotFound", `no such file or directory: ${path}`))
    },

    link(existingPath, newPath) {
      calls.push({ op: "link", path: existingPath, extra: newPath })
      if (!files.has(existingPath)) {
        return Promise.reject(fsError("NotFound", `no such file: ${existingPath}`))
      }
      const missing = missingParent(newPath)
      if (missing) return missing
      if (files.has(newPath) || dirs.has(newPath) || symlinks.has(newPath)) {
        return Promise.reject(fsError("AlreadyExists", `file exists: ${newPath}`))
      }
      files.set(newPath, files.get(existingPath)!)
      const raw = bytes.get(existingPath)
      if (raw) bytes.set(newPath, raw.slice())
      const mode = modes.get(existingPath)
      if (mode !== undefined) modes.set(newPath, mode)
      mtimes.set(newPath, mtimes.get(existingPath)!)
      return Promise.resolve()
    },

    lstat(path) {
      calls.push({ op: "lstat", path })
      const mtimeMs = mtimes.get(path) ?? 0
      if (symlinks.has(path)) {
        return Promise.resolve({
          isDirectory: false,
          isFile: false,
          isSymlink: true,
          size: 0,
          mtimeMs,
        })
      }
      if (dirs.has(path)) {
        return Promise.resolve({
          isDirectory: true,
          isFile: false,
          isSymlink: false,
          size: 0,
          mtimeMs,
        })
      }
      const content = bytesOf(path)
      if (content === undefined) return Promise.resolve(null)
      return Promise.resolve({
        isDirectory: false,
        isFile: true,
        isSymlink: false,
        size: content.byteLength,
        mtimeMs,
      })
    },
  }
  return fake
}
