/**
 * A durable copy of the last data the server sent, so a page opens with it and shows it with no
 * network. Items are grouped in scopes, for example one per signed-in user or per calendar, and a
 * scope is replaced as a whole when a full answer arrives (an item the server dropped goes too).
 *
 * It holds server state only. Writes made offline wait in the outbox
 * (`@spy4x/realtime/outbox-indexeddb`) and the app layers them on top of what this cache returns.
 *
 * One database per signed-in user: name it for the user, and `finish` it at sign-out, so an answer
 * that was still on its way cannot put that person's data back on the device.
 *
 * Items read back in the order `replace` wrote them (the server's order). An item added later by
 * `put` follows the others, and a `put` of an item already there keeps its place.
 *
 * `browser/data-cache` keeps the last data the server sent, in IndexedDB, so a page opens with it and
 * shows it with no network. Items live in scopes (a user, a calendar); a full server answer replaces a
 * whole scope in one transaction, so an item the server dropped goes too, and a single item can be
 * put or deleted when one pushed change arrives. It holds server state only: writes made offline
 * wait in the outbox (`@spy4x/realtime/outbox-indexeddb`). Name the database for the signed-in user
 * and `finish` it at sign-out. `browser/indexeddb` is the small plumbing under it (a lazily
 * opened database, promises for a request and a transaction), exported so a store of your own does
 * not repeat it. `requestPersistentStorage` asks for `navigator.storage.persist()` and answers
 * whether it was granted. Ask once the first offline write is queued: Safari clears the storage of a
 * site that is not installed as an app after seven days unused, which would lose writes that were
 * never sent.
 *
 * ```ts
 * import { createDataCache } from "@spy4x/platform/browser/data-cache"
 * import { requestPersistentStorage } from "@spy4x/platform/browser/persistent-storage"
 *
 * interface Task {
 *   id: string
 *   title: string
 * }
 * declare const userId: string
 * declare const calendarId: string
 * declare const changedTask: Task
 * declare function fetchTasks(calendarId: string): Promise<Task[]>
 *
 * const cache = createDataCache<Task>({ name: `data:${userId}`, getId: (t) => t.id })
 * const shown = await cache.read(calendarId) // render this first, then ask the server
 * await cache.replace(calendarId, await fetchTasks(calendarId)) // a full answer
 * await cache.put(calendarId, changedTask) // one pushed change
 * const persistent = await requestPersistentStorage() // false: tell the person to install the app
 * ```
 *
 * Items read back in the order `replace` wrote them, so the server's order survives without the app
 * wrapping each item with a position. A single item `put` later follows the others; one put again
 * keeps its place. `batch(ops)` applies puts, deletes, replaces, clears and trims across items and
 * scopes in one transaction, all or none: a sync answer ("these calendars, these changed objects,
 * these removed") lands without a reader seeing it half applied, and an item whose id cannot be
 * read leaves the cache as it was. A `trim` step caps a scope:
 * `{ op: "trim", scope, keep: 100, rank }` keeps the 100 items `rank` scores highest and removes
 * the rest, and its `matches(id)` limits it to some ids. A CalDAV sync store, for instance, keeps
 * the calendar list in one scope and each calendar's objects in a scope of their own;
 * `replaceCalendars` is one `batch` that replaces the list and `clear`s the scope of every calendar
 * `scopes()` shows that the list no longer has. `clearAll()` empties every scope and leaves the
 * cache usable. At sign-out call `finish()`: it empties every scope too, and from then on this
 * instance stores nothing, so a server answer that was still on its way cannot put the signed-out
 * person's data back. A write on a finished cache does not open the database either; a read still
 * does. The next user gets a new cache. After
 * `indexedDB.deleteDatabase(name)` at sign-out, stop whatever still holds the cache or an outbox
 * store: the next call on a store that is still referenced creates an empty database again.
 *
 * @module
 */

import { createDatabaseOpener, idbRequest, idbTransactionDone } from "./indexeddb.ts"

/** Options of {@link createDataCache}. */
export interface DataCacheOptions<T> {
  /** The database name, for example `data:${userId}`. */
  name: string
  /** The unique id of an item within its scope. */
  getId(item: T): string
  /** The factory to open with. Defaults to `globalThis.indexedDB`. */
  indexedDB?: IDBFactory
}

/** One step of {@link DataCache.batch}. */
export type DataCacheOp<T> =
  /** Adds the item to the scope, or replaces the one with the same id (keeping its place). */
  | { op: "put"; scope: string; item: T }
  /** Removes one item. Does nothing when it is not there. */
  | { op: "delete"; scope: string; id: string }
  /** Makes the scope hold exactly `items`, in that order. */
  | { op: "replace"; scope: string; items: readonly T[] }
  /** Removes every item of the scope. */
  | { op: "clear"; scope: string }
  /**
   * Keeps the `keep` highest-ranked items of the scope among those whose id `matches` (every item
   * when absent) and removes the others that match. Of equal ranks, the item placed earlier in the
   * scope goes first. It sees the steps before it in the batch.
   * A negative keep removes all matches. A fractional keep rounds up. NaN ranks the matches
   * but removes none. With timestamp ranks, excluding the new key protects it on this save
   * even if the clock went backwards. On a later save its older timestamp goes first.
   */
  | {
    op: "trim"
    scope: string
    keep: number
    rank(item: T): number
    matches?(id: string): boolean
  }

/** The durable cache: see the module documentation. Items must be structured-cloneable. */
export interface DataCache<T> {
  /** Every item of the scope, in the order described above. An unknown scope has none. */
  read(scope: string): Promise<T[]>
  /** One item, or `undefined` when the scope has none with that id. */
  get(scope: string, id: string): Promise<T | undefined>
  /** Every scope that holds at least one item. */
  scopes(): Promise<string[]>
  /**
   * Applies the steps in order, across items and scopes, in one transaction: all of them or none
   * (an item whose id cannot be read, or a full disk, leaves the cache as it was). This is how a
   * sync answer ("these calendars, these changed objects, these removed") lands without a reader
   * seeing it half applied.
   */
  batch(ops: readonly DataCacheOp<T>[]): Promise<void>
  /** Makes the scope hold exactly `items`, in one transaction. */
  replace(scope: string, items: readonly T[]): Promise<void>
  /** Adds the item, or replaces the one with the same id. */
  put(scope: string, item: T): Promise<void>
  /** Removes one item. Does nothing when it is not there. */
  delete(scope: string, id: string): Promise<void>
  /** Removes every item of the scope. Other scopes stay. */
  clear(scope: string): Promise<void>
  /** Removes every item of every scope. The cache stays usable; at sign-out use {@link finish}. */
  clearAll(): Promise<void>
  /**
   * Removes every item of every scope and finishes this instance, for sign-out. From the moment it
   * is called, `batch`, `replace`, `put`, `delete` and `clear` on this instance resolve without
   * writing anything and without opening the database, so they do not create it again after
   * `indexedDB.deleteDatabase(name)`, and resolve even when storage is blocked. That includes a call made earlier whose transaction had not started yet, so
   * a server answer that arrives after sign-out cannot put the data back. A write whose
   * transaction was already open is removed with the rest. Reads keep working. `clearAll` on a
   * finished instance still empties the database. Another instance on the same database is not
   * finished: a new user needs a new cache.
   *
   * Rejects when the database cannot be opened or emptied: nothing was deleted then, and the
   * caller must handle it. The instance is finished all the same.
   */
  finish(): Promise<void>
}

const ITEMS = "items"
const BY_SCOPE = "byScope"
const BY_POSITION = "byPosition"

interface Row<T> {
  scope: string
  id: string
  /** Place in the scope: ascending, not necessarily without gaps. */
  position: number
  item: T
}

/** What a transaction knows of one scope: where each item sits, and the next free place. */
interface ScopePlaces {
  positions: Map<string, number>
  next: number
}

/** A data cache over IndexedDB. */
export function createDataCache<T>(options: DataCacheOptions<T>): DataCache<T> {
  const open = createDatabaseOpener({
    name: options.name,
    version: 2,
    indexedDB: options.indexedDB,
    upgrade(db, oldVersion, transaction) {
      const items = oldVersion === 0
        ? db.createObjectStore(ITEMS, { keyPath: ["scope", "id"] })
        : transaction.objectStore(ITEMS)
      if (oldVersion === 0) items.createIndex(BY_SCOPE, "scope")
      items.createIndex(BY_POSITION, ["scope", "position"])
    },
  })

  /** Set by `finish`, synchronously: from then on `batch` and the writers over it store nothing. */
  let finished = false

  /**
   * Runs `work` in a read-write transaction and resolves when it has committed. `work` may await
   * IndexedDB requests of this transaction and nothing else, or the transaction commits early. If
   * it throws, the transaction is aborted and nothing is written. When `skip` answers `true`,
   * before the database is opened or once it is open, no transaction is made.
   */
  async function write(
    work: (items: IDBObjectStore) => Promise<void> | void,
    skip?: () => boolean,
  ): Promise<void> {
    // Before opening: a finished cache must not touch IndexedDB, or it creates a deleted database
    // again. After opening: a write that was waiting for the database when `finish` was called.
    if (skip?.()) return
    const db = await open()
    if (skip?.()) return
    const transaction = db.transaction(ITEMS, "readwrite")
    const done = idbTransactionDone(transaction)
    try {
      await work(transaction.objectStore(ITEMS))
    } catch (error) {
      transaction.abort()
      await done.catch(() => {})
      throw error
    }
    await done
  }

  /** Deletes every item of the scope inside the transaction of `items`. */
  async function deleteScope(items: IDBObjectStore, scope: string): Promise<void> {
    const keys = await idbRequest(items.index(BY_SCOPE).getAllKeys(scope))
    for (const key of keys) items.delete(key)
  }

  /** Seek past later scopes without requiring a global IDBKeyRange for an injected factory. */
  async function nextPosition(store: IDBObjectStore, scope: string): Promise<number> {
    const request = store.index(BY_POSITION).openKeyCursor(null, "prev")
    let cursor = await idbRequest(request)
    if (cursor && (cursor.key as [string, number])[0] > scope) {
      cursor.continue([scope, Infinity])
      cursor = await idbRequest(request)
    }
    const key = cursor?.key as [string, number] | undefined
    return key?.[0] === scope ? key[1] + 1 : 0
  }

  async function applyAll(store: IDBObjectStore, ops: readonly DataCacheOp<T>[]): Promise<void> {
    // A pushed change can include a second put for its cursor. Neither needs a scope scan.
    if (ops.length <= 2 && ops.every((step) => step.op === "put")) {
      for (const { scope, item } of ops) {
        const id = options.getId(item)
        const row = await idbRequest(store.get([scope, id])) as Row<T> | undefined
        const position = row?.position ?? await nextPosition(store, scope)
        store.put({ scope, id, position, item } satisfies Row<T>)
      }
      return
    }

    const places = new Map<string, ScopePlaces>()
    // Only scopes that will be trimmed need their values as well as their positions.
    const trims = new Map<string, { items: Map<string, T>; remaining: number }>()
    for (const step of ops) {
      if (step.op !== "trim") continue
      const trim = trims.get(step.scope)
      if (trim) trim.remaining++
      else trims.set(step.scope, { items: new Map(), remaining: 1 })
    }
    /** Reads a scope's places once per transaction, and keeps them current as steps apply. */
    async function placesOf(scope: string): Promise<ScopePlaces> {
      let found = places.get(scope)
      if (!found) {
        const rows = await idbRequest(store.index(BY_SCOPE).getAll(scope)) as Row<T>[]
        found = { positions: new Map(), next: 0 }
        for (const row of rows) {
          found.positions.set(row.id, row.position)
          trims.get(scope)?.items.set(row.id, row.item)
          found.next = Math.max(found.next, row.position + 1)
        }
        places.set(scope, found)
      }
      return found
    }
    /** Snapshot once so later caller mutations cannot change the value seen by a trim. */
    function put(scope: string, state: ScopePlaces, id: string, item: T) {
      const position = state.positions.get(id) ?? state.next++
      state.positions.set(id, position)
      const items = trims.get(scope)?.items
      if (items) {
        item = structuredClone(item)
        items.set(id, item)
      }
      store.put({ scope, id, position, item } satisfies Row<T>)
    }
    for (const step of ops) {
      if (step.op === "put") {
        const id = options.getId(step.item)
        put(step.scope, await placesOf(step.scope), id, step.item)
      } else if (step.op === "delete") {
        store.delete([step.scope, step.id])
        places.get(step.scope)?.positions.delete(step.id)
        trims.get(step.scope)?.items.delete(step.id)
      } else if (step.op === "replace" || step.op === "clear") {
        await deleteScope(store, step.scope)
        const scope = { positions: new Map<string, number>(), next: 0 }
        places.set(step.scope, scope)
        trims.get(step.scope)?.items.clear()
        if (step.op === "replace") {
          for (const item of step.items) put(step.scope, scope, options.getId(item), item)
        }
      } else {
        const { positions } = await placesOf(step.scope)
        const trim = trims.get(step.scope)!
        // The last rank callback can consume the snapshots directly.
        if (--trim.remaining === 0) trims.delete(step.scope)
        const matching = [...positions.keys()].filter((id) => step.matches?.(id) ?? true)
        const excess = matching.length - step.keep
        if (excess <= 0) continue
        const lowest = matching
          .map((id) => {
            const item = trim.items.get(id)!
            const rank = step.rank(trim.remaining ? structuredClone(item) : item)
            return { id, position: positions.get(id)!, rank }
          })
          .sort((a, b) => a.rank - b.rank || a.position - b.position)
          .slice(0, excess)
        for (const { id } of lowest) {
          store.delete([step.scope, id])
          positions.delete(id)
          trim.items.delete(id)
        }
      }
    }
  }

  /**
   * Checks `finished` inside the write, before the database is opened and again right before the
   * transaction: a batch called before `finish` that was still waiting to open stores nothing.
   */
  const batch = (ops: readonly DataCacheOp<T>[]) =>
    write((store) => applyAll(store, ops), () => finished)
  const clearAll = () => write((store) => void store.clear())

  return {
    async read(scope) {
      const db = await open()
      const rows = await idbRequest(
        db.transaction(ITEMS).objectStore(ITEMS).index(BY_SCOPE).getAll(scope),
      ) as Row<T>[]
      return rows.sort((a, b) => a.position - b.position).map((r) => r.item)
    },
    async get(scope, id) {
      const db = await open()
      const found = await idbRequest(
        db.transaction(ITEMS).objectStore(ITEMS).get([scope, id]),
      ) as Row<T> | undefined
      return found?.item
    },
    async scopes() {
      const db = await open()
      const cursor = db.transaction(ITEMS).objectStore(ITEMS).index(BY_SCOPE)
        .openKeyCursor(null, "nextunique")
      return await new Promise<string[]>((resolve, reject) => {
        const found: string[] = []
        cursor.onsuccess = () => {
          const at = cursor.result
          if (!at) return resolve(found)
          found.push(at.key as string)
          at.continue()
        }
        cursor.onerror = () => reject(cursor.error)
      })
    },
    batch,
    replace: (scope, items) => batch([{ op: "replace", scope, items }]),
    put: (scope, item) => batch([{ op: "put", scope, item }]),
    delete: (scope, id) => batch([{ op: "delete", scope, id }]),
    clear: (scope) => batch([{ op: "clear", scope }]),
    clearAll,
    finish() {
      finished = true
      return clearAll()
    },
  }
}
