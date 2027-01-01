/**
 * A read cache in front of any list read: every answer from the server is kept on the device, and
 * a read that cannot reach the server answers from that copy, with the time it was taken: the
 * "offline-readable" level of local data.
 *
 * - {@link cachedRead} asks the server, keeps the answer and returns it as fresh. When the server
 *   is unreachable (`ConnectionLostError`, a `RequestTimeoutError`, or the `TypeError` a failed
 *   `fetch` rejects with) it returns the copy instead, or throws the connection error when there
 *   is none. Any other error, `unauthorized` and `forbidden` included, is thrown and leaves the
 *   copy alone: a refused read never replaces the copy and never returns it.
 * - {@link readCopy} returns the copy alone, at once, so a screen paints before the server answers.
 * - With no cache (`undefined`) {@link cachedRead} only calls `read`: one code path for a store
 *   whether the app has local data or not, and nothing is written to IndexedDB.
 * - {@link ReadCache.clear} deletes every copy of the user. One cache per user: name its database
 *   for the user and clear it at sign-out, and at a start that finds no session.
 * - {@link createLocalReads} puts the rules a screen needs on top: a proxy's answer is treated as
 *   an unreachable server, a refusal ({@link isRefusal}) deletes the copy and keeps it deleted (an
 *   older read of the key that answers later saves nothing), and a copy painted early
 *   is taken back when the read then rejects and no copy answers it. REST readers throw
 *   {@link ReadRefused} for an answer that is not `ok`, so these rules can tell the answers apart.
 *
 * The cache holds server state only. Values must be structured-cloneable. Writes made offline wait
 * in the outbox (`@spy4x/realtime/outbox`), and the app layers them on top of what a read returns.
 *
 * The offline-readable level: a copy of a list read, kept on the device, that answers when
 * the server cannot be reached. One cache per signed-in user, over `createDataCache`.
 *
 * ```ts
 * import { cachedRead, createReadCache, readCopy } from "@spy4x/realtime/read-cache"
 *
 * interface Group {
 *   id: string
 *   name: string
 * }
 * declare const userId: string
 * declare function fetchGroups(): Promise<Group[]>
 *
 * const cache = createReadCache({ name: `reads:${userId}` }) // or undefined: no local data
 *
 * const copy = await readCopy<Group[]>(cache, `groups`) // paint at once; undefined when none
 * const { value, fresh, savedAt } = await cachedRead(cache, `groups`, () => fetchGroups())
 * // fresh: the server answered now. Not fresh: a copy taken at `savedAt` (epoch ms).
 *
 * await cache.delete(`groups`) // the server refused this read: drop only that list's copy
 * await cache.clear() // sign-out, or a start that finds no session: every copy of this user
 * ```
 *
 * - Every answer replaces the copy under its key, except one that arrives after a newer read of
 *   that key has its answer: the read started last wins. A read that cannot reach the server
 *   (`ConnectionLostError`, a `RequestTimeoutError`, or the `TypeError` a failed `fetch` rejects
 *   with) answers from the copy, or throws the connection error when there is none. A `TypeError`
 *   thrown by your own `read` function counts as unreachable too.
 * - `delete(key)` removes one copy and leaves the rest; it does nothing when there is none.
 *   `createMemoryReadCache()` from `@spy4x/realtime/testing` is an in-memory `ReadCache` for tests
 *   (no IndexedDB); it keeps the same rule that nothing is saved after `clear`. A custom `ReadCache`
 *   must now implement `delete`.
 * - `clear()` finishes the instance: it stores nothing more, so a read still in flight at sign-out
 *   cannot write its answer back. A new user needs a new cache.
 * - Any other error is thrown and the copy stays. `unauthorized` and `forbidden` therefore neither
 *   return nor replace it.
 * - A device that cannot save does not fail the read; the answer is returned and the copy is not
 *   updated. `readCopy` never rejects.
 * - `cachedRead(undefined, key, read)` only calls `read`, so a store has one code path and an app
 *   without local data touches no IndexedDB.
 * - Run the full read inside `read` (all pages), so the copy is the whole list. Search and filters
 *   then run over the list the store holds. `cache.get` / `cache.set` let a layer on top (the
 *   offline-writable collection) read and update a copy directly.
 * - A key per page opened (`run:<id>`) piles up copies. `limit` keeps only the ones saved last,
 *   among the keys `counts` accepts (every key without it), and leaves the rest:
 *   `createReadCache({ name, limit: { copies: 100, counts: (key) => key.startsWith("run:") } })`.
 *
 * ## Local reads: the rules a screen needs
 *
 * `createLocalReads` wraps `cachedRead` with the rules a store follows when a read is refused, so an
 * app does not write them again:
 *
 * ```ts
 * import { createLocalReads, type ReadCache, ReadRefused } from "@spy4x/realtime/read-cache"
 *
 * interface Group {
 *   id: string
 *   name: string
 * }
 * declare const currentUserCache: ReadCache | undefined, groups: { value: Group[] }
 *
 * const reads = createLocalReads(() => currentUserCache) // undefined: no local data, nothing kept
 *
 * async function fetchGroups(): Promise<Group[]> {
 *   const response = await fetch(`/api/groups`)
 *   const body = await response.json().catch(() => null)
 *   if (!response.ok) {
 *     throw new ReadRefused(
 *       body?.error?.message ?? `Request failed`,
 *       response.status,
 *       body?.error?.code,
 *     )
 *   }
 *   return body.groups
 * }
 *
 * const { value, fresh, savedAt } = await reads.through(`groups`, fetchGroups, (copy) => {
 *   if (groups.value.length) return false // a list is on screen already: do not paint the copy
 *   groups.value = copy?.value ?? [] // the copy before the answer; `undefined` takes it back
 * })
 * ```
 *
 * - A REST reader throws `ReadRefused(failure, status, code)` for an answer that is not `ok`, so the
 *   answer is neither kept nor hidden behind the copy.
 * - `isProxyAnswer(error)`: a `ReadRefused` that `isForeignAnswer` takes for the proxy's (a 5xx, a
 *   404 or a 429 without an error code). `through` answers it from the copy, as with no network.
 * - `isRefusal(error)`: the server refuses this person the list. A 401 or 403, a 404 with a code, or a
 *   socket read refused `unauthorized`, `forbidden` or `not_found`. `through` deletes the copy, so it
 *   is not shown offline later. Any other error (a 500 with a code) is thrown and the copy stays.
 * - `early` is given the copy only before the server has answered. When the read then rejects,
 *   `early` is called once more with `undefined` to take back what it painted, unless it returned
 *   `false` (it painted nothing).
 * - `current` is asked at every read, so the reads follow the signed-in user's cache.
 *
 * @module
 */

import { createDataCache } from "@spy4x/platform/browser/data-cache"
import { createSystemClock, type TimerClock } from "./clock.ts"
import { isForeignAnswer } from "./calls.ts"
import { ConnectionLostError, RequestTimeoutError } from "./client-transport.ts"
import { RealtimeRequestError } from "./errors.ts"

/** What a read answered, and how old it is. */
export interface ReadResult<T> {
  /** The server's answer, or the saved copy of it. */
  value: T
  /** `true` when the server answered just now, `false` when `value` is a saved copy. */
  fresh: boolean
  /** Epoch milliseconds when `value` was taken from the server. For a fresh answer: now. */
  savedAt: number
}

/** Options of {@link createReadCache}. */
export interface ReadCacheOptions {
  /** The database name, for example `reads:${userId}`. One database per user. */
  name: string
  /** The factory to open with. Defaults to `globalThis.indexedDB`. */
  indexedDB?: IDBFactory
  /** The time source for `savedAt`. Defaults to the system clock. */
  clock?: Pick<TimerClock, "now">
  /** Caps the copies kept. Without it every copy stays until it is deleted or cleared. */
  limit?: ReadCacheLimit
}

/** How many copies {@link createReadCache} keeps, and of which keys. */
export interface ReadCacheLimit {
  /** The most copies kept among the keys that count. A positive integer. */
  copies: number
  /**
   * Whether the copy under `key` counts toward `copies`; a key that does not is never removed by
   * the limit. Every key counts when absent.
   */
  counts?(key: string): boolean
}

/**
 * The copies of one user: see the module documentation.
 *
 * A custom cache must apply `set` and `delete` calls on one key in the order they were made: when
 * two of them overlap, the one called last is what stays, even if the earlier one finishes later.
 * {@link cachedRead} and {@link createLocalReads} rely on it to keep the newest answer and a
 * refusal's delete. `createReadCache` (IndexedDB runs writes to one store in call order) and
 * `createMemoryReadCache` keep it. Reads are ordered per `ReadCache` object, so two objects over
 * one store are not ordered with each other: keep one per user.
 */
export interface ReadCache {
  /** The copy kept under `key` and when it was taken, or `undefined` when there is none. */
  get<T>(key: string): Promise<{ value: T; savedAt: number } | undefined>
  /** Keeps `value` as the copy under `key`, replacing the one there, taken now. Returns the time. */
  set<T>(key: string, value: T): Promise<number>
  /**
   * Deletes the copy under `key`, for example when the server refused that read and the saved
   * list must not be shown again. Other keys stay. Does nothing when there is no copy. Called
   * directly, it does not stop a `cachedRead` of the same key still in flight from saving its
   * answer afterwards. A refusal through {@link createLocalReads} does stop it: the copy stays gone.
   */
  delete(key: string): Promise<void>
  /**
   * Deletes every copy of this user. Another user's database is not touched. The instance is
   * finished after this: `set` stores nothing more, so a read still in flight cannot write its
   * answer back. A new user needs a new cache.
   */
  clear(): Promise<void>
}

interface Entry {
  key: string
  savedAt: number
  value: unknown
}

const SCOPE = "reads"

/**
 * A read cache over IndexedDB (`createDataCache`), one entry per key. With `options.limit`, saving
 * a key that counts removes, in the same transaction, the counted copies saved longest ago beyond
 * `copies`, never the one just saved.
 *
 * @throws {RangeError} When `limit.copies` is not a positive safe integer.
 */
export function createReadCache(options: ReadCacheOptions): ReadCache {
  const { limit } = options
  if (limit && !(Number.isSafeInteger(limit.copies) && limit.copies > 0)) {
    throw new RangeError(`limit.copies must be a positive integer, got ${limit.copies}`)
  }
  const counts = (key: string) => limit?.counts?.(key) ?? true
  const clock = options.clock ?? createSystemClock()
  const store = createDataCache<Entry>({
    name: options.name,
    getId: (entry) => entry.key,
    indexedDB: options.indexedDB,
  })
  return {
    async get<T>(key: string) {
      const entry = await store.get(SCOPE, key)
      return entry ? { value: entry.value as T, savedAt: entry.savedAt } : undefined
    },
    async set(key, value) {
      const savedAt = clock.now()
      const item = { key, savedAt, value }
      if (!limit || !counts(key)) await store.put(SCOPE, item)
      else {
        await store.batch([{ op: "put", scope: SCOPE, item }, {
          op: "trim",
          scope: SCOPE,
          keep: limit.copies - 1,
          rank: (entry) => entry.savedAt,
          matches: (id) => id !== key && counts(id),
        }])
      }
      return savedAt
    },
    delete: (key) => store.delete(SCOPE, key),
    clear: () => store.finish(),
  }
}

/** Whether a failure means the server could not be reached, as opposed to it having answered. */
export function isUnreachable(error: unknown): boolean {
  return error instanceof ConnectionLostError || error instanceof RequestTimeoutError ||
    error instanceof TypeError
}

/**
 * Returns the saved copy under `key`, or `undefined` when there is none, the cache is `undefined`
 * or the device cannot read it. Never rejects: a screen calls it only to paint early.
 */
export async function readCopy<T>(
  cache: ReadCache | undefined,
  key: string,
): Promise<ReadResult<T> | undefined> {
  if (!cache) return undefined
  try {
    const found = await cache.get<T>(key)
    return found && { value: found.value, fresh: false, savedAt: found.savedAt }
  } catch {
    return undefined
  }
}

/** The reads of one key in flight: how many, the last one started and the last one that saved. */
interface KeyReads {
  inFlight: number
  started: number
  saved: number
}

/** Per cache, the reads in flight by key. An entry goes when its last read settles. */
const readsInFlight = new WeakMap<ReadCache, Map<string, KeyReads>>()

/**
 * Asks the server with `read`, keeps the answer under `key` and returns it as fresh. When the
 * server is unreachable it returns the copy (`fresh: false`), or throws the connection error when
 * there is no copy. Any other error is thrown and the copy is left as it was.
 *
 * When reads of one key overlap, the one started last wins: an older read that answers after a
 * newer one has its answer returns its own answer (fresh, `savedAt` the time it answered) and keeps
 * nothing. A device that cannot save (storage blocked, disk full) does not fail the read: the
 * answer is returned and the copy stays as it was. With no `cache` this only calls `read`.
 */
export async function cachedRead<T>(
  cache: ReadCache | undefined,
  key: string,
  read: () => Promise<T>,
): Promise<ReadResult<T>> {
  if (!cache) return { value: await read(), fresh: true, savedAt: Date.now() }
  let byKey = readsInFlight.get(cache)
  if (!byKey) readsInFlight.set(cache, byKey = new Map())
  let reads = byKey.get(key)
  if (!reads) byKey.set(key, reads = { inFlight: 0, started: 0, saved: 0 })
  const order = ++reads.started
  reads.inFlight++
  try {
    let value: T
    try {
      value = await read()
    } catch (error) {
      if (!isUnreachable(error)) throw error
      const copy = await readCopy<T>(cache, key)
      if (copy) return copy
      throw error
    }
    let savedAt = Date.now()
    if (reads.saved >= order) return { value, fresh: true, savedAt }
    reads.saved = order
    try {
      savedAt = await cache.set(key, value)
    } catch {
      // The answer is good; only the copy is lost.
    }
    return { value, fresh: true, savedAt }
  } finally {
    if (--reads.inFlight === 0) byKey.delete(key)
  }
}

/**
 * Carries an answer of the server that is not the list out of a REST read, so a read through
 * {@link LocalReads} neither keeps it nor hides it behind the copy. `status` is the HTTP status and
 * `code` the error code of the body, absent when the answer carried none. A `failure` that is a
 * string is the message of the error.
 *
 * - 401, 403, and a 404 with a code: the server refuses this person the list ({@link isRefusal}),
 *   and the device deletes its copy.
 * - A 5xx, a 404 or a 429 without a code: taken for an answer of the proxy in front of the API
 *   ({@link isProxyAnswer}), and the copy answers it, as it does with no network.
 * - Anything else, such as a 500 with a code: the server is struggling. The error shows and the
 *   copy stays.
 */
export class ReadRefused<F> extends Error {
  /**
   * Makes the error for one refused read.
   *
   * @param failure What the store shows; a string is also the error's message.
   * @param status The HTTP status of the answer.
   * @param code The error code of the answer's body, when it carried one.
   */
  constructor(readonly failure: F, readonly status: number, readonly code?: string | null) {
    super(typeof failure === "string" ? failure : "The server refused the read")
    this.name = "ReadRefused"
  }
}

const REFUSING_STATUSES = [401, 403, 404]

/**
 * Whether a REST read's answer is taken for a proxy's, such as a 502 during a deploy: a
 * {@link ReadRefused} that `isForeignAnswer` (`@spy4x/realtime/calls`) takes for foreign. The
 * API's own answers without an error code (a rate limit's 429, an unhandled error's 500) count too.
 */
export function isProxyAnswer(error: unknown): boolean {
  return error instanceof ReadRefused && isForeignAnswer(error.status, error.code)
}

/**
 * Whether the server answered that this person may not read the list, or that it is gone: a
 * socket read refused with `unauthorized`, `forbidden` or `not_found`, or a REST read answered 401,
 * 403 or 404. Any other failure, such as a 500 or a timeout, says nothing about access, and neither
 * does a 404 without an error code, which is taken for a proxy's.
 */
export function isRefusal(error: unknown): boolean {
  if (error instanceof ReadRefused) {
    return REFUSING_STATUSES.includes(error.status) && !isProxyAnswer(error)
  }
  return error instanceof RealtimeRequestError &&
    (error.code === "unauthorized" || error.code === "forbidden" || error.code === "not_found")
}

/** Tracks which pending results a store with one or more views can still use. */
export interface ReadLifetime {
  /** Whether at least one view is open. */
  readonly isOpen: boolean
  /** Register a view. Its cleanup counts once, and the last close invalidates all reads. */
  open(): () => void
  /** Replace the current read and return a predicate for its results. */
  begin(): () => boolean
  /** Take a predicate for the same generation, for example to load another page. */
  snapshot(): () => boolean
  /** Discard pending results without closing any views. */
  invalidate(): void
}

/**
 * Share one read lifetime across the views of a store. Check the predicate returned by
 * `begin` before applying a saved copy, a response or an error. A predicate taken while
 * closed stays false even after a view opens.
 */
export function createReadLifetime(): ReadLifetime {
  let count = 0
  let generation = Symbol()

  function invalidate() {
    generation = Symbol()
  }

  function snapshot() {
    const current = generation
    return count ? () => current === generation : () => false
  }

  return {
    get isOpen() {
      return count > 0
    },
    open() {
      count++
      let closed = false
      return () => {
        if (closed) return
        closed = true
        if (--count === 0) invalidate()
      }
    },
    begin() {
      invalidate()
      return snapshot()
    },
    snapshot,
    invalidate,
  }
}

/**
 * The read copies of the offline-readable lists, as a store uses them. A store reads its list
 * `through` a key: the answer replaces the device's copy, and when the server is unreachable the
 * copy answers instead (`fresh: false`, with the time it was taken). `copy` is the copy alone, for
 * a screen to show before the server has answered.
 */
export interface LocalReads {
  /**
   * Rejects as `read` does, except when the server is unreachable and a copy exists. Unreachable
   * is no connection, and also an answer {@link isProxyAnswer} takes for a proxy's: a 5xx, a 404 or
   * a 429 without an error code, as while the API is replaced. A {@link isRefusal refusal} deletes
   * the copy.
   *
   * `early` is given the copy when the device has one before the server has answered, so a screen
   * with nothing to show paints it first; it is never given a copy after the answer. When the read
   * then rejects, `early` is called once more with `undefined`: the screen takes back what it
   * painted, so a refusal is never read next to a list the person may no longer see. A screen that
   * did not paint the copy (it had a list already) returns `false`, and is not asked to take
   * anything back.
   */
  through<T>(
    key: string,
    read: () => Promise<T>,
    early?: (copy: ReadResult<T> | undefined) => boolean | void,
  ): Promise<ReadResult<T>>
  /** The copy under `key`, or `undefined`. Never rejects. */
  copy<T>(key: string): Promise<ReadResult<T> | undefined>
}

/**
 * Deletes the saved copy of a list the server refused, so it is not shown again offline. Every
 * read of `key` started before the refusal and still in flight then saves nothing: the refusal
 * counts as the newest answer, so a late answer cannot bring the copy back.
 */
async function dropCopy(cache: ReadCache, key: string): Promise<void> {
  const reads = readsInFlight.get(cache)?.get(key)
  if (reads) reads.saved = reads.started
  try {
    await cache.delete(key)
  } catch {
    // The device cannot delete; the refusal is still what the caller sees.
  }
}

/**
 * {@link LocalReads} over the cache `current` names at the moment of each read, or over none. An
 * app passes a function that returns the signed-in user's cache, or `undefined` while nobody is
 * signed in or the app keeps no local data: then every read goes to the server and nothing is kept.
 */
export function createLocalReads(current: () => ReadCache | undefined): LocalReads {
  return {
    async through<T>(
      key: string,
      read: () => Promise<T>,
      early?: (copy: ReadResult<T> | undefined) => boolean | void,
    ) {
      const cache = current()
      let answered = false
      let painted = false
      if (early && cache) {
        void readCopy<T>(cache, key).then((copy) => {
          if (!copy || answered) return
          painted = early(copy) !== false
        })
      }
      try {
        return await cachedRead(cache, key, read)
      } catch (refusal) {
        // A proxy's answer is an unreachable server too: the copy answers it, when there is one.
        if (cache && isProxyAnswer(refusal)) {
          const copy = await readCopy<T>(cache, key)
          if (copy) return copy
        }
        // An unreachable server is answered by the copy, so this is the server saying no.
        answered = true
        if (painted) early?.(undefined)
        if (cache && isRefusal(refusal)) await dropCopy(cache, key)
        throw refusal
      } finally {
        answered = true
      }
    },
    copy: (key) => readCopy(current(), key),
  }
}
