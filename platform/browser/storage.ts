/**
 * Typed `localStorage` / `sessionStorage` wrapper.
 *
 * 1. **No global at import time.** Constructing a helper over `localStorage` at module scope would
 *    throw under SSR (Deno, a worker without storage, a prerender pass) and make the module
 *    untestable without a global stub. Here the `Storage`-shaped object is a
 *    parameter, so this works against a real `localStorage`, a `Map`-backed fake, or a namespaced
 *    adapter.
 * 2. **Validation through `@spy4x/validation`.** The written value is checked against the schema
 *    before it is stored, not only on read — an invalid writer is a bug, and a test is where it
 *    should surface. A read that fails validation evicts the entry, because a stored value that no
 *    longer matches its schema is stale, not merely missing.
 *
 * @module
 */

import type { Type } from "arktype"

import type { InferSchema } from "../universal/schema.ts"
import type { KeyValueStore } from "../universal/key-value-store.ts"
import { validate } from "@spy4x/validation"

/**
 * The subset of the DOM `Storage` interface this module uses.
 *
 * @deprecated Use `KeyValueStore` from `@spy4x/platform/universal/key-value-store` — the same
 * three methods, in a file with no import of its own.
 */
export type StorageLike = KeyValueStore

/** Outcome of a write or a read, so a caller can tell "absent" from "present but rejected". */
export type StorageRead<T> =
  | { status: "ok"; value: T }
  | { status: "missing" }
  | { status: "invalid"; reason: string }

/** A namespaced handle over one key. */
export interface TypedStorage<T> {
  /** Parse and, when a schema was given, validate the stored value. */
  get(): StorageRead<T>
  /**
   * Serialise and, when a schema was given, validate the JSON before writing, as `get()` reads it.
   * A schema that transforms its value takes the output only when it serialises back to the input
   * (a `Date` for `string.date.iso.parse`); otherwise pass the input shape.
   */
  set(value: T): StorageRead<T>
  /** Remove the key. */
  del(): void
  /** The key this handle owns. */
  readonly key: string
}

/** Options for {@link makeStorage}. */
export interface MakeStorageOptions<S extends Type> {
  /** Validation schema. Omit for a raw JSON store. */
  schema?: S
  /**
   * Called when a value fails to parse or validate, before it is evicted. Defaults to a no-op — a
   * storage helper must not decide that a product's error surface exists.
   */
  onReject?: (key: string, reason: string) => void
}

/**
 * Bind a {@link StorageLike} to one key.
 *
 * Overloads rather than one signature: with a schema the value type is inferred from it, without
 * one the caller names the type. Both return a store whose `set` argument is checked.
 */
export function makeStorage<S extends Type>(
  storage: StorageLike,
  key: string,
  options: MakeStorageOptions<S> & { schema: S },
): TypedStorage<InferSchema<S>>
/**
 * Bind a {@link StorageLike} to one key as a raw JSON store of the type `T` the caller names: a
 * read only parses the stored JSON, and a value that fails to parse is evicted.
 */
export function makeStorage<T>(
  storage: StorageLike,
  key: string,
  options?: MakeStorageOptions<Type> & { schema?: undefined },
): TypedStorage<T>
export function makeStorage<T>(
  storage: StorageLike,
  key: string,
  options: MakeStorageOptions<Type> = {},
): TypedStorage<T> {
  const onReject = options.onReject ?? (() => {})

  /** A value already in storage failed to parse or validate: evict it, so a read never re-rejects. */
  const rejectRead = (reason: string): StorageRead<T> => {
    onReject(key, reason)
    // A stored value that cannot satisfy its own schema is never readable again; keeping it would
    // silently re-reject on every read.
    storage.removeItem(key)
    return { status: "invalid", reason }
  }

  /**
   * A caller's new value failed validation: report it, without touching whatever is already
   * stored. The value being written was never persisted, so there is nothing stale to evict — the
   * key still holds the last value that *did* pass, and a bad write must not erase it.
   */
  const rejectWrite = (reason: string): StorageRead<T> => {
    onReject(key, reason)
    return { status: "invalid", reason }
  }

  return {
    key,

    get(): StorageRead<T> {
      const raw = storage.getItem(key)
      if (raw === null) return { status: "missing" }

      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch (error) {
        return rejectRead(error instanceof Error ? error.message : "unparseable JSON")
      }

      if (!options.schema) return { status: "ok", value: parsed as T }

      const result = validate(options.schema, parsed)
      if (result.error) return rejectRead(result.error.description)
      return { status: "ok", value: result.data as unknown as T }
    },

    set(value: T): StorageRead<T> {
      if (!options.schema) {
        storage.setItem(key, JSON.stringify(value))
        return { status: "ok", value }
      }
      // Validate what will be stored, as `get()` will read it: a schema that transforms its value
      // (`string.date.iso.parse`) expects the stored shape, a string, not the `Date` it returns.
      let raw: string | undefined
      try {
        raw = JSON.stringify(value)
      } catch (error) {
        return rejectWrite(error instanceof Error ? error.message : "value is not serialisable")
      }
      if (raw === undefined) return rejectWrite("value is not serialisable")
      const result = validate(options.schema, JSON.parse(raw))
      if (result.error) return rejectWrite(result.error.description)
      storage.setItem(key, storedText(options.schema, result.data) ?? raw)
      return { status: "ok", value: result.data as unknown as T }
    },

    del(): void {
      storage.removeItem(key)
    },
  }
}

/**
 * The schema's output as JSON, when that JSON passes the schema again; otherwise `undefined`.
 *
 * Storing the output keeps whatever the schema removed (an undeclared key it deletes) out of
 * storage. A schema whose output does not serialise back to its input (`string.json.parse` gives
 * an object where a string is expected) returns `undefined`, and the caller stores its input.
 */
function storedText(schema: Type, output: unknown): string | undefined {
  try {
    const text = JSON.stringify(output)
    if (text === undefined || validate(schema, JSON.parse(text)).error) return undefined
    return text
  } catch {
    return undefined
  }
}

/** A `Map`-backed {@link StorageLike}. Handy in tests and as a server-side fallback. */
export function memoryStorage(
  initial: Record<string, string> = {},
): StorageLike & { readonly size: number } {
  const map = new Map<string, string>(Object.entries(initial))
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
    get size() {
      return map.size
    },
  }
}

/**
 * The browser's `localStorage`, made safe to call: it never throws, and a value the browser
 * refuses to keep is remembered in memory until the page closes.
 *
 * A browser can block storage entirely (Safari with cookies blocked, a sandboxed frame), where
 * even reading the `localStorage` property throws, or refuse one write because the quota is full.
 * A caller that keeps something it can rebuild, such as a sync cursor or a flag, should not need a
 * `try`/`catch` at every call for that. With this store:
 *
 * - `setItem` that the browser refuses keeps the value in memory, and `getItem` returns it from
 *   there. A later `setItem` that succeeds moves the key back to the browser.
 * - `getItem` that the browser refuses gives `null` for a key that is not kept in memory.
 * - `removeItem` forgets the key in both places and ignores a refusal.
 *
 * While storage works, every call goes to it, so another tab's write is seen as usual. A key
 * whose write was refused is answered from memory until this page writes it again, so another
 * tab's later write to that key is not seen. A value kept in memory is gone on the next page load.
 *
 * @example
 * ```ts
 * declare const cursor: string
 * const storage = browserStorage()
 * storage.setItem(`sync:cursor`, cursor) // never throws
 * ```
 *
 * @param open Gives the store to wrap. It is called on every operation and may throw. Defaults to
 * reading `globalThis.localStorage`, so nothing is touched at import time or under SSR. Pass
 * `() => sessionStorage` for a store that lasts one tab.
 */
export function browserStorage(
  open: () => KeyValueStore = () => globalThis.localStorage,
): KeyValueStore {
  const refused = new Map<string, string>()
  return {
    getItem(key) {
      const kept = refused.get(key)
      if (kept !== undefined) return kept
      try {
        return open().getItem(key)
      } catch (_error) {
        return null
      }
    },
    setItem(key, value) {
      try {
        open().setItem(key, value)
        refused.delete(key)
      } catch (_error) {
        refused.set(key, value)
      }
    },
    removeItem(key) {
      refused.delete(key)
      try {
        open().removeItem(key)
      } catch (_error) {
        // Nothing stored that the browser lets us reach, so nothing to remove.
      }
    },
  }
}
