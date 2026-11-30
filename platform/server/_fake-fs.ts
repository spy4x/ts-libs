/**
 * The in-memory `FileSystemPort` under its in-repo names, plus clock and timer fakes.
 *
 * Not a test file — the name deliberately does not match Deno's test discovery patterns. Every
 * server module is tested through this fake, because the root `test` task grants `--allow-read` and
 * `--allow-env` only: a helper that writes files cannot touch the real filesystem here. The file
 * system itself is public as `memoryFileSystem` in `./testing.ts`.
 */

import type { ByteReader } from "./ports.ts"
import type { TimerPort } from "./throttled-saver.ts"
import type { Clock } from "../universal/time.ts"

export {
  type FileSystemCall as FsCall,
  type MemoryFileSystem as FakeFs,
  memoryFileSystem as fakeFs,
} from "./testing.ts"

/** A clock that advances only when a test says so. */
export interface FakeClock extends Clock {
  set(ms: number): void
  advance(ms: number): void
}

/** Create a fake clock starting at `startMs`. */
export function fakeClock(startMs = 0): FakeClock {
  let current = startMs
  return {
    now: () => current,
    set: (ms) => {
      current = ms
    },
    advance: (ms) => {
      current += ms
    },
  }
}

/** A timer port whose schedule a test fires by hand. */
export interface FakeTimers extends TimerPort {
  /** Delays that were requested, in order, for callbacks not yet fired. */
  readonly scheduled: number[]
  /** Fire every pending callback that is due at the current fake time. */
  runAll(): void
  /** Number of currently pending callbacks. */
  readonly pending: number
}

/** Create a fake timer port. */
export function fakeTimers(): FakeTimers {
  let next = 1
  const handles = new Map<number, { fn: () => void; ms: number }>()
  const scheduled: number[] = []
  return {
    scheduled,
    get pending() {
      return handles.size
    },
    set(fn, ms) {
      const handle = next++
      handles.set(handle, { fn, ms })
      scheduled.push(ms)
      return handle
    },
    clear(handle) {
      handles.delete(handle)
    },
    runAll() {
      const due = [...handles.entries()]
      handles.clear()
      for (const [, entry] of due) entry.fn()
    },
  }
}

/** A {@link ByteReader} over fixed chunks, so hashing is tested without touching a file. */
export function fakeByteReader(chunks: Uint8Array[]): ByteReader {
  return {
    async *chunks() {
      for (const chunk of chunks) yield chunk
    },
  }
}

/** Split `bytes` into fixed-size chunks, or one chunk when `size` is not given. */
export function chunkBytes(bytes: Uint8Array, size?: number): Uint8Array[] {
  if (size === undefined) return [bytes]
  const chunks: Uint8Array[] = []
  for (let offset = 0; offset < bytes.length; offset += size) {
    chunks.push(bytes.slice(offset, offset + size))
  }
  return chunks
}
