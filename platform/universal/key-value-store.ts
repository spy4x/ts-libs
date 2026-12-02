/**
 * The `KeyValueStore` port, on a subpath of its own so a consumer can import it without the bare
 * `@spy4x/platform` specifier, which also pulls in `@spy4x/validation`.
 *
 * @module
 */

/**
 * Minimal synchronous key/value port: the subset of the DOM `Storage` interface a caller needs to
 * persist a small value, and the one shape `@spy4x/platform/browser/storage`'s `StorageLike` and
 * `@spy4x/realtime`'s `KeyValueStore` both alias. No import here on purpose — a package with
 * a KeyValueStore-shaped dependency (browser storage, a realtime cursor, a server-side fallback)
 * pulls in nothing but this file.
 */
export interface KeyValueStore {
  /** The value stored under `key`, or `null` when there is none. */
  getItem(key: string): string | null
  /** Stores `value` under `key`, replacing what was there. */
  setItem(key: string, value: string): void
  /** Removes `key` and its value. */
  removeItem(key: string): void
}
