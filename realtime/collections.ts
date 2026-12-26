/**
 * Offline-writable collections: the "read cache plus outbox" level of local data, from one adapter
 * per aggregate. A collection owns an {@link Outbox} (`@spy4x/realtime/outbox`) over its own
 * IndexedDB database and the overlay of its queued entries on a list. {@link createCollections} puts several
 * collections behind one ordered flush. Nothing here names a product: the commands, the error
 * codes, the wording and the shape of a row come from the adapter, and the calls go through a
 * {@link CallPort}.
 *
 * - **Overlay.** A queued create shows in the list, a queued delete hides its row, a queued edit
 *   replaces it ({@link CollectionDefinition.queuedItem}, {@link CollectionDefinition.applyEdit}).
 * - **One ordered flush.** Collections are registered parents first. `flush` sends them in that
 *   order, and a write made online (`submit`) runs the same flush, so a child's write never
 *   overtakes its parent's queue. Every step of every outbox runs under the one `lock`, which the
 *   app shares between tabs (`createWebLock`); readiness is checked under it, at the moment a
 *   write is about to leave.
 * - **A child waits for its parent.** {@link CollectionDefinition.dependencies} names the parent
 *   entries an entry refers to. The entry is not sent while one of them is queued or in conflict,
 *   and {@link Collections.waiting} reports it, with `onPerson` set while a parent is in conflict,
 *   so a screen can say "waiting for your choice" rather than "failed to send".
 * - **A parent that will never exist.** When a queued create is withdrawn, dropped or discarded,
 *   each dependent collection's `without` removes the reference from its queued entries (and from
 *   the edits behind them, so a later `withdraw` does not bring it back). The removal runs just
 *   after the lock is released, so for a moment a child can still hold the reference; the server
 *   ignoring ids it does not know in a write keeps that moment harmless.
 * - **Sending is the app's call.** `canSend` says whether the calls port is reachable as the
 *   queue's user; this layer never looks at a socket.
 *
 * The stored entries are the outbox's own, in the database the adapter names, so a queue written
 * by an app before it used this module is read unchanged.
 *
 * The top level of local data: a collection is an outbox plus the overlay of its queued writes on a
 * list, built from one adapter. `createCollections` puts several behind one ordered flush. The adapter
 * holds everything that names a product (command names, error codes, wording, the shape of a row);
 * calls go through a `CallPort` and sending is the app's call (`canSend`).
 *
 * ```ts
 * import { classifyByCode, createCollections, defineCollection } from "@spy4x/realtime/collections"
 * import { createWebLock } from "@spy4x/realtime/outbox"
 * import type { CallPort } from "@spy4x/realtime/calls"
 *
 * interface Tag {
 *   id: string
 *   version: number
 *   name: string
 * }
 * interface TagPayload {
 *   name: string
 * }
 * interface Note {
 *   id: string
 *   version: number
 *   title: string
 *   tagIds: string[]
 * }
 * interface NotePayload {
 *   title: string
 *   tagIds: string[]
 * }
 * type Members = Omit<CollectionDefinition<NotePayload, Note>, "name" | "database" | "dependencies">
 *
 * declare const userId: string, calls: CallPort, noteMembers: Members
 * declare const entityId: string, payload: NotePayload, serverNotes: Note[]
 * declare function callsReachableAs(userId: string): boolean
 * declare function tell(message: string): void
 *
 * const tags = defineCollection<TagPayload, Tag>({
 *   name: `tags`,
 *   database: `offline:user:${userId}:tags`, // used as given: an existing queue is read unchanged
 *   toCall: (c) => ({
 *     name: `tag.${c.kind}`,
 *     payload: { id: c.entityId, ...c.payload, version: c.baseVersion },
 *   }),
 *   toQuery: (id) => ({ name: `tag.get`, payload: { id } }),
 *   entityFrom: (answer) => (answer as { tag?: Tag }).tag,
 *   classify: classifyByCode({ version: `VERSION_CONFLICT`, notFound: `TAG_NOT_FOUND` }),
 *   messages: { version: `Someone renamed this tag while you were offline.` },
 *   itemId: (tag) => tag.id,
 *   queuedItem: (entry) => ({ id: entry.entityId, version: 0, name: entry.payload.name }),
 *   applyEdit: (tag, entry) => ({ ...tag, name: entry.payload.name }),
 * })
 *
 * const notes = defineCollection<NotePayload, Note>({
 *   name: `notes`,
 *   database: `offline:user:${userId}:outbox`,
 *   ...noteMembers, // toCall, classify and the other members, as for `tags`
 *   dependencies: {
 *     parents: [`tags`], // registered before `notes`
 *     on: (entry) =>
 *       entry.kind === `delete`
 *         ? []
 *         : entry.payload.tagIds.map((entityId) => ({ collection: `tags`, entityId })),
 *     without: (payload, tag) => ({
 *       ...payload,
 *       tagIds: payload.tagIds.filter((id) => id !== tag.entityId),
 *     }),
 *   },
 * })
 *
 * const layer = createCollections({
 *   collections: [tags, notes], // parents first
 *   calls, // a CallPort
 *   canSend: () => callsReachableAs(userId),
 *   lock: createWebLock(navigator.locks, `offline-outbox:${userId}`), // one lock for every tab
 *   onReferenceRemoved: ({ parent, children }) =>
 *     tell(`${parent.entityId} is gone from ${children.length} notes`),
 * })
 * await layer.reload() // on start; then layer.flush() on reconnect, focus and pushed hints
 *
 * const outcome = await layer.get(notes).outbox.submit({ kind: `create`, entityId, payload })
 * const visible = await layer.get(notes).overlay(serverNotes) // queued writes applied
 * layer.waiting() // notes held back by a tag, with `onPerson` while the tag is in conflict
 * ```
 *
 * - **Overlay.** A queued create shows at the top, a queued delete hides its row, a queued edit
 *   replaces it. `inScope` limits an overlay to one list (a group), `applyQueued` is the pure form.
 * - **One ordered flush.** `layer.flush()` sends the collections in registration order. A write made
 *   with `submit` runs that same flush (also after `keepMine`), so a child never overtakes its
 *   parent's queue. Every step of every outbox runs under the one `lock`.
 * - **A child waits for its parent.** An entry is not sent while an entry it names is queued or in
 *   conflict. It stays queued with its text safe, is not marked failed, and `waiting()` lists it;
 *   `onPerson` is true while the person must choose first. Other entries keep going.
 * - **A parent that will never exist.** When a queued create is withdrawn, dropped (created and
 *   deleted before any send) or discarded after a refusal, `without` removes the reference from the
 *   queued entries that named it, and from the edits merged behind them. An entry that may already
 *   have been sent keeps its key and its `attempted` mark, so the outbox still treats the entity as
 *   possibly on the server. The removal runs just after the lock is released;
 *   have the server ignore ids it does not know, so that moment is harmless.
 *   A listener that fails never makes `withdraw` or `useTheirs` reject.
 * - **A flush for the sync runner.** Pass `layer.syncFlush` as `createSyncRunner`'s `flush`. It runs
 *   the ordered flush and answers `"unreachable"` only when an entry that nothing holds back is still
 *   queued, so the runner retries with backoff. A note that waits for a person's choice about its tag
 *   is not counted: retrying cannot help it.
 * - **Every tab sees the queue.** `channel(name)` gives each collection's outbox a
 *   `BroadcastChannel`, so a write in one tab, a removed reference included, reloads that
 *   collection in the others, and `subscribe` and `waiting()` follow. The app closes the channels.
 * - **Existing queues.** The database name and the stored entries are exactly what you pass and what
 *   `createOutbox` writes, so a queue an app kept before using this module is read unchanged.
 * - Conflict choices (`keepMine`, `useTheirs`), `withdraw` and the entries for a "queued" badge are on
 *   `layer.get(collection).outbox`.
 *
 * **A write answered `unauthorized` stays pending.** The session ended, belongs to someone else or
 * owes a second factor, so the server never judged the write: `classifyByCode` keeps it queued
 * (`unreachable`) until its owner signs in, rather than filing it as a conflict the person could only
 * discard. Pass `classifyByCode({ unauthorized: "rejected" })` to file it as `rejected`.
 *
 * A write answered `rate_limited` or `internal` stays pending as well. The server was busy, or failed
 * in a way that says little about the write, so the sync runner sends it again with backoff. A
 * write answered `internal` three times in a row (counted in memory, per idempotency key) becomes a
 * `rejected` conflict, so the writes behind it are sent.
 *
 * @module
 */

import type { CallPort } from "./calls.ts"
import type { SyncFlushResult } from "./sync-runner.ts"
import { isRetryable } from "./calls.ts"
import { callListener } from "./listener-guard.ts"
import { postChanged } from "./channel-post.ts"
import { RealtimeRequestError } from "./errors.ts"
import { createIndexedDbOutboxStore } from "./outbox-indexeddb.ts"
import {
  type AbandonReason,
  createOutbox,
  createPromiseLock,
  type Outbox,
  type OutboxChannel,
  type OutboxCommand,
  type OutboxEntry,
  type OutboxEntrySnapshot,
  type OutboxLock,
  type OutboxStore,
  type SendFailure,
} from "./outbox.ts"

/** An entity of a registered collection: what a child entry refers to. */
export interface EntityRef {
  /** The `name` of the collection. */
  collection: string
  /** The entity's id within that collection. */
  entityId: string
}

/** A call to make: the name and payload the calls port is given. */
export interface CollectionCall {
  /** The command or query name, such as `tag.create`. */
  name: string
  /** What the call sends. */
  payload: unknown
}

/**
 * How one aggregate becomes an offline-writable collection. `P` is the payload of a queued write,
 * `S` the server's entity (it carries the `version` the writes are based on), `Item` the row a list
 * shows (the entity itself unless the list shows something else).
 */
export interface CollectionDefinition<P, S extends { version: number }, Item = S> {
  /** Unique within the app; names the collection in {@link EntityRef} and {@link WaitingEntry}. */
  name: string
  /**
   * The IndexedDB database of the queue, for example `offline:user:7:outbox`. Used as given, so a
   * queue an app wrote earlier in the same database is read as it is. Name it for the user.
   */
  database: string
  /** A store to use instead of IndexedDB (tests, servers). `database` is then unused. */
  store?: OutboxStore<P, S>
  /** The command that sends one queued write. */
  toCall(command: OutboxCommand<P>): CollectionCall
  /** The query that reads the entity as the server has it now, for a write that was refused. */
  toQuery(entityId: string, payload: P): CollectionCall
  /** The entity in the answer to a command or a query, or `undefined` when it holds none. */
  entityFrom(answer: unknown): S | undefined
  /** Reads a failed call: retry later, or the server's refusal. See {@link classifyByCode}. */
  classify(error: unknown): SendFailure
  /** The wording of a conflict. Business wording belongs here, not in the library. */
  messages?: { version?: string; gone?: string; rejected?: string }
  /** Keeps the app's copy of server state in step with answers. */
  cache?: {
    put(server: S): Promise<void>
    remove(entityId: string): Promise<void>
  }
  /** The id of a row in a list. */
  itemId(item: Item): string
  /**
   * The row a queued create shows in a list (version `0`, as the server has not seen it); also for
   * an edit of a create the server never confirmed (`ownCreate`) while the list lacks the entity.
   */
  queuedItem(entry: OutboxEntry<P, S>): Item
  /** The row after a queued edit. */
  applyEdit(item: Item, entry: OutboxEntry<P, S>): Item
  /** Whether a queued entry belongs to a list's scope (a group, a folder). Default: all do. */
  inScope?(entry: OutboxEntry<P, S>, scope: string): boolean
  /** The parent entries this collection's entries refer to. */
  dependencies?: {
    /** Names of the collections that hold the parents; each must be registered before this one. */
    parents: readonly string[]
    /** The parent entries a queued entry refers to. A delete usually refers to none. */
    on(entry: OutboxEntry<P, S>): readonly EntityRef[]
    /**
     * The payload without the reference to a parent that will never exist. Return `payload`
     * itself when it holds no such reference. Also applied to the edits an entry has merged.
     */
    without(payload: P, parent: EntityRef): P
  }
}

/** Gives a definition its types. It returns the object it is given. */
export function defineCollection<P, S extends { version: number }, Item = S>(
  definition: CollectionDefinition<P, S, Item>,
): CollectionDefinition<P, S, Item> {
  return definition
}

/** Options of {@link classifyByCode}: the `details.code` of each refusal the server makes. */
export interface ErrorCodes {
  /** The write was based on a version the server has moved past. */
  version?: string
  /** The entity does not exist on the server. */
  notFound?: string
  /** A create hit an id that is taken. */
  alreadyExists?: string
  /**
   * What a write answered `unauthorized` becomes. `"pending"` (the default) keeps it queued, as
   * unreachable: the session ended, belongs to someone else or owes a second factor, so the server
   * never judged the write and its owner can send it after signing in. `"rejected"` files it as a
   * refusal, a conflict the person must discard.
   */
  unauthorized?: "pending" | "rejected"
}

/**
 * A `classify` for the common case: an error that is not a server answer, or that is worth a
 * retry (`isRetryable`), means unreachable; a {@link RealtimeRequestError} whose `details.code` is
 * one of `codes` is that kind of refusal; any other refusal is `rejected` with its message.
 *
 * Two answers are exceptions. A write answered `unauthorized` stays pending (`unreachable`) unless
 * `codes.unauthorized` is `"rejected"`, so unsent work is not lost when a session ends. A write
 * answered `internal` stays pending too, marked `serverError`: an unexpected server error says
 * little about the write, but the outbox files it as `rejected` after three such answers in a row,
 * so one write the server always fails cannot block the queue for good.
 */
export function classifyByCode(codes: ErrorCodes): (error: unknown) => SendFailure {
  return (error) => {
    if (!(error instanceof RealtimeRequestError) || isRetryable(error)) {
      return { kind: "unreachable" }
    }
    if (error.code === "internal") return { kind: "unreachable", serverError: true }
    if (error.code === "unauthorized" && codes.unauthorized !== "rejected") {
      return { kind: "unreachable" }
    }
    const code = (error.details as { code?: unknown } | undefined)?.code
    if (typeof code === "string") {
      if (code === codes.version) return { kind: "version" }
      if (code === codes.notFound) return { kind: "not-found" }
      if (code === codes.alreadyExists) return { kind: "already-exists" }
    }
    return { kind: "rejected", message: error.message }
  }
}

/** A collection as the app uses it. */
export interface Collection<P, S extends { version: number }, Item = S> {
  /** The definition's `name`. */
  name: string
  /** The queue: `submit`, `withdraw`, `keepMine`, `useTheirs`, `entries`, `subscribe`. */
  outbox: Outbox<P, S>
  /** Where the queue is kept. */
  store: OutboxStore<P, S>
  /** `base` with the queue applied, the queue read from the store now. */
  overlay(base: readonly Item[], scope?: string): Promise<Item[]>
  /** `base` with `entries` applied: a pure `overlay`, for a screen that holds the entries. */
  applyQueued(
    base: readonly Item[],
    entries: readonly OutboxEntry<P, S>[],
    scope?: string,
  ): Item[]
}

/** A queued entry that is not sent because a parent entry is still ahead of it. */
export interface WaitingEntry {
  /** The collection of the waiting entry. */
  collection: string
  /** The waiting entry's entity id. */
  entityId: string
  /** The parent entries in the way, queued (`pending`) or `conflict`. */
  blockedBy: readonly { collection: string; entityId: string; status: "pending" | "conflict" }[]
  /**
   * `true` while a parent is in conflict: nothing moves until the person chooses. `false` while
   * the parents are only queued and go out first.
   */
  onPerson: boolean
}

/** What the layer tells the app when it removed a reference to a parent that will never exist. */
export interface ReferenceRemoved {
  /** The create that left the queue. */
  parent: EntityRef
  /** Why the create left the queue. */
  reason: AbandonReason
  /** The queued entries that referred to it and were rewritten. */
  children: readonly EntityRef[]
}

/** Options of {@link createCollections}. */
export interface CollectionsOptions {
  /** Registered in this order, parents first. */
  // deno-lint-ignore no-explicit-any
  collections: readonly CollectionDefinition<any, any, any>[]
  /** Carries every command and query. */
  calls: CallPort
  /**
   * Whether a write may leave now: the calls port is reachable and the page is signed in as the
   * queue's user. Supplied by the app.
   */
  canSend(): boolean
  /** The one lock for every collection. Default: a lock for this tab only. */
  lock?: OutboxLock
  /**
   * The channel that tells the other tabs about changes to one collection's queue, called once per
   * collection when the layer is built: for example
   * `(name) => new BroadcastChannel("outbox:" + userId + ":" + name)`. One channel per collection, so a
   * write to notes does not reload tags. The app closes them on sign-out. See `OutboxChannel`.
   */
  channel?(collection: string): OutboxChannel
  /** The factory the queues open with. Defaults to `globalThis.indexedDB`. */
  indexedDB?: IDBFactory
  /** A fresh idempotency key. Defaults to `uuidV7`, a UUID version 7. */
  newKey?(): string
  /** The current time as an ISO string. Defaults to the system clock. */
  now?(): string
  /** Told after references were removed, so the app can tell the person. */
  onReferenceRemoved?(event: ReferenceRemoved): void
  /**
   * Told when removing the references to a create that left the queue fails (the device cannot
   * write, or `onReferenceRemoved` throws), with the collection and the create. The change that
   * dropped the create still resolves. Defaults to `console.error`.
   */
  onError?(
    error: unknown,
    abandoned: {
      collection: string
      entry: OutboxEntry<unknown, { version: number }>
      reason: AbandonReason
    },
  ): void
  /**
   * Told when updating a collection's local `cache` (`put` or `remove`) throws or rejects after a
   * send already succeeded on the server (or after a delete answered `not-found`), with the
   * collection name and the entry. It runs under the lock, so it must not wait on the outbox or
   * collections layer. The entry is still removed from the queue, `submit` still resolves `sent`,
   * and later entries still go out. Defaults to `console.error`. When `onCacheError` itself
   * throws or rejects, that is logged with `console.error` and the flush still goes on.
   */
  onCacheError?(
    error: unknown,
    failed: {
      collection: string
      entry: OutboxEntry<unknown, { version: number }>
    },
  ): void
}

/** Several collections behind one ordered flush. */
export interface Collections {
  /** The collection registered from `definition`. */
  get<P, S extends { version: number }, Item>(
    definition: CollectionDefinition<P, S, Item>,
  ): Collection<P, S, Item>
  /** Reads every queue from its store. Call it on start. */
  reload(): Promise<void>
  /** Sends every queue in registration order, parents first. */
  flush(): Promise<void>
  /**
   * A flush for `createSyncRunner` (`@spy4x/realtime/sync-runner`): sends every queue in order,
   * then answers `"unreachable"` when an entry that is not held back by a parent is still pending,
   * so the runner retries with backoff. An entry waiting for a parent, or in conflict, waits for
   * the person or for that parent and does not count.
   */
  syncFlush(): Promise<SyncFlushResult>
  /** The entries held back by a parent, as of the last change to the queues. */
  waiting(): readonly WaitingEntry[]
  /** Calls `listener` after every change to any queue. Returns the way to stop. */
  subscribe(listener: () => void): () => void
}

// The layer handles every collection through erased types; the typed API above is the contract.
type AnyDefinition = CollectionDefinition<unknown, { version: number }, unknown>
type AnyEntry = OutboxEntry<unknown, { version: number }>
interface Runtime {
  name: string
  definition: AnyDefinition
  store: OutboxStore<unknown, { version: number }>
  outbox: Outbox<unknown, { version: number }>
  channel?: OutboxChannel
  bound: Collection<unknown, { version: number }, unknown>
}

function sameRef(a: EntityRef, b: EntityRef): boolean {
  return a.collection === b.collection && a.entityId === b.entityId
}

/** The chain of merged edits with `change` applied to every payload. */
function mapChain<P>(
  snapshot: OutboxEntrySnapshot<P> | undefined,
  change: (payload: P) => P,
): OutboxEntrySnapshot<P> | undefined {
  if (!snapshot) return undefined
  return {
    ...snapshot,
    payload: change(snapshot.payload),
    before: mapChain(snapshot.before, change),
  }
}

/** Puts the collections behind one flush. See the module documentation. */
export function createCollections(options: CollectionsOptions): Collections {
  const { calls } = options
  const lock = options.lock ?? createPromiseLock()
  const definitions = options.collections as readonly unknown[] as readonly AnyDefinition[]
  const runtimes: Runtime[] = []
  const byName = new Map<string, Runtime>()
  const byDefinition = new Map<unknown, Runtime>()
  const listeners = new Set<() => void>()

  for (const definition of definitions) {
    if (byName.has(definition.name)) {
      throw new Error(`Collection "${definition.name}" is registered twice`)
    }
    for (const parent of definition.dependencies?.parents ?? []) {
      if (!byName.has(parent)) {
        throw new Error(
          `Collection "${definition.name}" depends on "${parent}", which must be registered before it`,
        )
      }
    }
    const runtime = build(definition)
    runtimes.push(runtime)
    byName.set(definition.name, runtime)
    byDefinition.set(definition, runtime)
  }

  function build(definition: AnyDefinition): Runtime {
    const onCacheError = options.onCacheError
    const store = definition.store ?? createIndexedDbOutboxStore<unknown, { version: number }>({
      name: definition.database,
      indexedDB: options.indexedDB,
    })
    const channel = options.channel?.(definition.name)
    let activeFlushes = 0
    const cachedParents = new Map<string, readonly AnyEntry[]>()
    for (const parent of definition.dependencies?.parents ?? []) {
      byName.get(parent)!.outbox.subscribe(() => {
        cachedParents.delete(parent)
      })
    }
    const readParent = async (parent: string): Promise<readonly AnyEntry[]> => {
      if (activeFlushes > 0) {
        const cached = cachedParents.get(parent)
        if (cached) return cached
        const loaded = await byName.get(parent)!.store.readOutbox()
        if (activeFlushes > 0) cachedParents.set(parent, loaded)
        return loaded
      }
      return await byName.get(parent)!.store.readOutbox()
    }
    const outbox: Outbox<unknown, { version: number }> = createOutbox({
      store,
      lock,
      channel,
      canSend: options.canSend,
      newKey: options.newKey,
      now: options.now,
      classify: definition.classify,
      messages: definition.messages,
      cache: definition.cache,
      async send(command, key) {
        const call = definition.toCall(command)
        const answer = await calls.command(call.name, call.payload, { idempotencyKey: key })
        return command.kind === "delete" ? undefined : definition.entityFrom(answer)
      },
      async fetchServer(entityId) {
        // The queue still holds the entry while the outbox asks; its payload says what to read.
        const entry = outbox.entries().find((queued) => queued.entityId === entityId) ??
          (await store.readOutbox()).find((queued) => queued.entityId === entityId)
        if (!entry) return null
        const call = definition.toQuery(entityId, entry.payload)
        try {
          return definition.entityFrom(await calls.query(call.name, call.payload)) ?? null
        } catch (error) {
          if (definition.classify(error).kind === "not-found") return null
          throw error
        }
      },
      ready: (entry) => isReady(definition, entry, readParent),
      onAbandoned: (entry, reason) => removeReferences(definition.name, entry, reason),
      onError: options.onError &&
        ((error, abandoned) =>
          options.onError!(error, { collection: definition.name, ...abandoned })),
      onCacheError: onCacheError &&
        ((error, entry) => onCacheError(error, { collection: definition.name, entry })),
      flushQueues: flush,
    })
    outbox.subscribe(() => {
      for (const listener of [...listeners]) callListener(`a collections subscribe`, listener)
    })
    const trackedOutbox: Outbox<unknown, { version: number }> = {
      ...outbox,
      async flush() {
        activeFlushes++
        try {
          await outbox.flush()
        } finally {
          activeFlushes--
          if (activeFlushes === 0) cachedParents.clear()
        }
      },
    }
    const DELETED = Symbol("deleted")
    const applyQueued = (
      base: readonly unknown[],
      entries: readonly AnyEntry[],
      scope?: string,
    ): unknown[] => {
      const items: (unknown | typeof DELETED)[] = [...base]
      const prepended: (unknown | typeof DELETED)[] = []
      const indexById = new Map<string, number>()
      let extraById: Map<string, number[]> | undefined
      for (let i = 0; i < base.length; i++) {
        const id = definition.itemId(base[i])
        if (!indexById.has(id)) {
          indexById.set(id, i)
        } else {
          if (!extraById) extraById = new Map()
          const extras = extraById.get(id)
          if (extras) extras.push(i)
          else extraById.set(id, [i])
        }
      }
      for (const entry of entries) {
        if (scope !== undefined && definition.inScope && !definition.inScope(entry, scope)) continue
        const pos = indexById.get(entry.entityId)
        if (entry.kind === "delete") {
          if (pos !== undefined) {
            if (pos >= 0) items[pos] = DELETED
            else prepended[-pos - 1] = DELETED
            indexById.delete(entry.entityId)
          }
          const extras = extraById?.get(entry.entityId)
          if (extras) {
            for (const extraPos of extras) items[extraPos] = DELETED
            extraById!.delete(entry.entityId)
          }
          continue
        }
        if (pos !== undefined) {
          if (pos >= 0) items[pos] = definition.applyEdit(items[pos], entry)
          else {
            const idx = -pos - 1
            prepended[idx] = definition.applyEdit(prepended[idx], entry)
          }
        } else if (entry.kind === "create" || entry.ownCreate) {
          const idx = prepended.length
          prepended.push(definition.queuedItem(entry))
          indexById.set(entry.entityId, -(idx + 1))
        }
      }
      const result: unknown[] = []
      for (let i = prepended.length - 1; i >= 0; i--) {
        if (prepended[i] !== DELETED) result.push(prepended[i])
      }
      for (let i = 0; i < items.length; i++) {
        if (items[i] !== DELETED) result.push(items[i])
      }
      return result
    }
    return {
      name: definition.name,
      definition,
      store,
      outbox: trackedOutbox,
      channel,
      bound: {
        name: definition.name,
        outbox: trackedOutbox,
        store,
        applyQueued,
        overlay: async (base, scope) => applyQueued(base, await store.readOutbox(), scope),
      },
    }
  }

  type Blocker = WaitingEntry["blockedBy"][number]

  /** The parent entries an entry waits for, looked up in `entriesOf`. */
  function blockersFrom(
    definition: AnyDefinition,
    entry: AnyEntry,
    entriesOf: (collection: string) => readonly AnyEntry[],
  ): Blocker[] {
    const dependencies = definition.dependencies
    if (!dependencies) return []
    const found: Blocker[] = []
    for (const ref of dependencies.on(entry)) {
      if (!dependencies.parents.includes(ref.collection)) {
        throw new Error(
          `Collection "${definition.name}" refers to "${ref.collection}", ` +
            `which is not one of its parents`,
        )
      }
      const parent = entriesOf(ref.collection).find((queued) => queued.entityId === ref.entityId)
      if (parent) found.push({ ...ref, status: parent.status })
    }
    return found
  }

  /** Whether nothing a write refers to is still queued, reading only referenced parents. */
  async function isReady(
    definition: AnyDefinition,
    entry: AnyEntry,
    readParent: (parent: string) => Promise<readonly AnyEntry[]>,
  ): Promise<boolean> {
    const dependencies = definition.dependencies
    if (!dependencies) return true
    const refs = dependencies.on(entry)
    if (refs.length === 0) return true
    const needed = new Set<string>()
    for (const ref of refs) {
      if (!dependencies.parents.includes(ref.collection)) {
        throw new Error(
          `Collection "${definition.name}" refers to "${ref.collection}", ` +
            `which is not one of its parents`,
        )
      }
      needed.add(ref.collection)
    }
    const stored = new Map<string, readonly AnyEntry[]>()
    for (const parent of needed) {
      stored.set(parent, await readParent(parent))
    }
    return blockersFrom(definition, entry, (collection) => stored.get(collection) ?? []).length ===
      0
  }

  /** Removes the reference to a create that left the queue unsent from every dependent entry. */
  async function removeReferences(
    collection: string,
    gone: AnyEntry,
    reason: AbandonReason,
  ): Promise<void> {
    const parent: EntityRef = { collection, entityId: gone.entityId }
    for (const runtime of runtimes) {
      const dependencies = runtime.definition.dependencies
      if (!dependencies?.parents.includes(collection)) continue
      const changed: EntityRef[] = []
      await lock(async () => {
        for (const queued of await runtime.store.readOutbox()) {
          if (!dependencies.on(queued).some((ref) => sameRef(ref, parent))) continue
          const payload = dependencies.without(queued.payload, parent)
          if (payload === queued.payload) continue
          await runtime.store.putEntry({
            ...queued,
            payload,
            before: mapChain(queued.before, (p) => dependencies.without(p, parent)),
            // `key` and `attempted` stay: a send of this entry may have reached the server, and the
            // outbox must go on treating the entity as possibly there (a delete is queued, a
            // withdraw refused). The server ignores ids it does not know, so a repeat of the old
            // key answers as the stripped write would.
          })
          changed.push({ collection: runtime.name, entityId: queued.entityId })
        }
      })
      if (changed.length === 0) continue
      // This write bypasses the outbox, so it tells the other tabs itself.
      postChanged(runtime.channel)
      await runtime.outbox.reload()
      options.onReferenceRemoved?.({ parent, reason, children: changed })
    }
  }

  async function flush(): Promise<void> {
    for (const runtime of runtimes) await runtime.outbox.flush()
  }

  function waiting(): WaitingEntry[] {
    const cached = (collection: string) => byName.get(collection)!.outbox.entries()
    const waiting: WaitingEntry[] = []
    for (const runtime of runtimes) {
      for (const entry of runtime.outbox.entries()) {
        if (entry.status !== "pending") continue
        const blockedBy = blockersFrom(runtime.definition, entry, cached)
        if (blockedBy.length === 0) continue
        waiting.push({
          collection: runtime.name,
          entityId: entry.entityId,
          blockedBy,
          onPerson: blockedBy.some((blocker) => blocker.status === "conflict"),
        })
      }
    }
    return waiting
  }

  async function syncFlush(): Promise<SyncFlushResult> {
    await flush()
    const held = new Set(waiting().map((w) => `${w.collection}\0${w.entityId}`))
    const stuck = runtimes.some((runtime) =>
      runtime.outbox.entries().some((entry) =>
        entry.status === "pending" && !held.has(`${runtime.name}\0${entry.entityId}`)
      )
    )
    return stuck ? "unreachable" : undefined
  }

  function get<P, S extends { version: number }, Item>(
    definition: CollectionDefinition<P, S, Item>,
  ): Collection<P, S, Item> {
    const runtime = byDefinition.get(definition)
    if (!runtime) throw new Error(`Collection "${definition.name}" is not registered`)
    return runtime.bound as unknown as Collection<P, S, Item>
  }

  return {
    get,
    async reload() {
      for (const runtime of runtimes) await runtime.outbox.reload()
    },
    flush,
    syncFlush,
    waiting,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
