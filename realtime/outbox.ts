/**
 * An offline outbox for client commands: an ordered queue of writes made while the connection was
 * down, sent later with idempotency keys. It knows nothing about what an entity is: the payload is
 * a type parameter, the entity id is a string the caller chooses, and the transport, the cache of
 * server state, the lock and the storage are ports.
 *
 * The rules, each found as a lost edit in a product that copied the queue by hand:
 *
 * - **One entry per entity.** A later edit of an entity that has not been sent replaces the earlier
 *   one, so the queue holds what the person wants and nothing to replay in between.
 * - **A fresh key after an unknown outcome.** Every send carries the entry's idempotency key. An
 *   entry whose send may have reached the server (`attempted`) gets a new key when it is changed
 *   again, because the server would answer the old key with the first result and drop the new
 *   text. If the first send had in fact been applied, the result is a visible conflict. An edit of
 *   a create that may have arrived is sent as an update on version 1 instead, and as the create
 *   again when the server answers `not-found`.
 * - **Clear only while the key still matches.** After a send, the entry is removed or marked a
 *   conflict only if the queue still holds it with the key that was sent. An edit another tab made
 *   meanwhile has a new key and stays queued.
 * - **One writer at a time.** Every step on the queue runs under a {@link OutboxLock}: a promise
 *   chain in one tab, Web Locks across the tabs of one browser.
 * - **Conflicts wait for a person.** A write the server refuses as stale or for another reason is
 *   marked, never applied over the other side. The person chooses `keepMine` or `useTheirs`. A
 *   refusal seen by `submit` drops only a write that holds nothing queued before it and did not
 *   wait on an earlier send of the same entity. Deleting an entity whose create the server refused
 *   drops the create, as `useTheirs` does, and sends nothing.
 * - **A second edit made during a send.** An unguarded update or delete waiting on this outbox's
 *   send of the same entity moves its `baseVersion` forward when that send succeeds on the same
 *   base version (including chained edits and a `create` at `0` followed by an edit). A guarded
 *   update keeps its submitted version if the queue is then empty, so the server can detect a
 *   conflict with an edit the guard never saw, even one sent by this tab. If a write
 *   arrives while another tab holds the lock with the entity queued, or if the server moved again
 *   in between, a refusal is kept as a conflict instead of being dropped.
 * - **Cache failures do not wedge the queue.** Once `send` succeeds (or a delete answers
 *   `not-found`), a failing `cache.put` or `cache.remove` is reported through `onCacheError`
 *   (default `console.error`), the entry is still removed, `submit` still answers `sent`, and later
 *   entries still go out.
 *
 * Not the server's job outbox: that is `@spy4x/server/outbox`, which drains an outbox table and
 * publishes its events.
 *
 * A client queue for commands written while the connection was down, sent in order when it is back.
 * It knows nothing about what an entity is: the payload is a type parameter, the entity id a string
 * the caller picks, and everything else is a port.
 *
 * ```ts
 * import { createMemoryOutboxStore, createOutbox, createWebLock } from "@spy4x/realtime/outbox"
 *
 * interface Note {
 *   id: string
 *   version: number
 *   title: string
 * }
 * interface NotePayload {
 *   title: string
 * }
 * declare const userId: string, id: string, payload: NotePayload
 * declare function socketIsOpen(): boolean
 * declare function pageUserIs(userId: string): boolean
 * declare function callOverSocket(command: OutboxCommand<NotePayload>, key: string): Promise<Note>
 * declare function readEntity(id: string): Promise<Note | null>
 * declare function saveToLocalCache(note: Note): Promise<void>
 * declare function removeFromLocalCache(id: string): Promise<void>
 *
 * const outbox = createOutbox<NotePayload, Note>({
 *   store: createMemoryOutboxStore(), // tests; browsers use createIndexedDbOutboxStore, one per user
 *   lock: createWebLock(navigator.locks, `outbox:${userId}`),
 *   canSend: () => socketIsOpen() && pageUserIs(userId),
 *   send: (command, key) => callOverSocket(command, key), // resolves the server's entity
 *   fetchServer: (id) => readEntity(id), // null when it is gone
 *   classify: (error) => ({ kind: "unreachable" }), // map your errors to a SendFailure
 *   cache: { put: saveToLocalCache, remove: removeFromLocalCache },
 * })
 * await outbox.submit({ kind: "update", entityId: id, payload, version: 3 })
 * await outbox.flush() // after a reconnect and after a pushed hint
 * ```
 *
 * The rules it keeps, each one a lost edit found in a product that wrote the queue by hand:
 *
 * - **One entry per entity.** A later edit replaces the waiting one; create then delete before any
 *   send sends nothing. Once a send of the create was started, even before a later edit, the delete
 *   is sent.
 * - **A fresh key after an unknown outcome.** An entry whose send may have reached the server gets a
 *   new idempotency key when it is edited again, so the server does not answer the old key and drop
 *   the new text. An edit of such a create is sent as an update on version 1, so the server does not
 *   refuse a second create of the id; if the server has no such entity, the edit goes out as the
 *   create.
 * - **Clear only while the key matches.** After a send, an entry is removed, or marked a conflict,
 *   only if the queue still holds it under the key that was sent. An edit another tab made in the
 *   meantime stays queued.
 * - **One writer at a time.** Every step runs under the lock: `createPromiseLock()` for one tab,
 *   `createWebLock(navigator.locks, name)` for every tab of one browser. Name the lock for the user.
 * - **Every tab sees the queue.** With a `channel` (a `BroadcastChannel` the app opens per user and
 *   closes on sign-out), a write in one tab makes the others reload, so a conflict settled in one
 *   tab leaves every tab's screen. Without one, a tab hears only its own writes.
 * - **Never as someone else.** `canSend()` is checked before each write and conflict read so the
 *   queue stays on the device while the page is signed in as another user.
 * - **Conflicts wait for a person.** A stale, gone or refused write is marked, never applied over
 *   the other side; `keepMine(entry)` sends it again on the server's version (only for a stale
 *   write: a gone or refused one has no server version), `useTheirs(entry)` drops it. Both take the
 *   entry the person saw and do nothing once the queue holds a different one, so a stale screen in
 *   another tab cannot delete a newer edit. `keepMine(entry, payload)` sends `payload` instead of the
 *   entry's own: pass the person's change merged into `entry.conflict.server`, so what the other
 *   side changed elsewhere in the entity is kept. The payload is stored in the same locked step that
 *   checks the entry, so a stale screen stores and sends nothing; never `submit` the merged payload
 *   first, because `submit` queues a new write when the entry is gone. Deleting an entity whose
 *   create the server refused (its id is taken, or the server refused it for another reason) drops
 *   the create, as `useTheirs` does, and sends nothing: the entity that holds the id is never deleted.
 *
 * A created entity starts at version one: after an attempted create, an edit or a delete is sent
 * against that version. The server never confirmed that create, so the command also carries
 * `ownCreates`: the payload of every send of the create that was started, oldest first. A transport
 * that has no version to write against (CalDAV has only the etag the server never gave) compares
 * the server's copy with them, and so tells this device's own create from a write made elsewhere. No
 * other command has the field. `send` runs under the lock, so it must settle or time out.
 *
 * `submit` answers how the change ended: `sent` (with the server's entity), `queued` (it goes out
 * later), `dropped` (created and deleted before any attempt, deleted after the server refused the
 * create, or withdrawn before any attempt), `failed` or `conflict`. When a create and its delete
 * cancel out, both submits answer `dropped`, even if the create was still waiting. A refusal of a
 * change that stands alone answers `failed` and queues nothing, because the person is looking at the
 * screen and the app shows the refusal itself. A change that joined a write still queued from earlier
 * (an edit made offline, then another made right after the connection came back) is never dropped
 * with it: the refused entry stays queued as a conflict, exactly as a refusal found by `flush` would,
 * and `submit` answers `{ kind: "conflict", reason }`. Show the conflict from `entries()` and let the
 * person settle it with `keepMine` or `useTheirs`.
 *
 * `withdraw(entityId)` takes back the latest change to an entity, for example the "Undo" of a delete
 * made offline. When that change was merged into an earlier waiting write (an edit, then a delete),
 * only the delete is taken back: the edit stays queued, with its key and its `attempted` flag as they
 * were, so a send that may already have happened is repeated idempotently. Each withdraw takes back
 * one more change (edit, edit, delete, then two withdraws leave the first edit queued), and a write
 * marked `attempted` is never taken back. Only the last 20 changes can be taken back: an entity
 * edited offline more often keeps a bounded entry, and a withdraw past the 20th answers `false` (a
 * forgotten step marked `attempted` still counts as possibly on the server). Otherwise the entry
 * is removed and never sent. It answers `false`, changing nothing, when there is nothing to take back or
 * it cannot be: the entry is marked `attempted` (the server may have it, so only an online
 * restore is safe) or in conflict (use `keepMine` or `useTheirs`). Switching accounts while the
 * outbox saves the attempt leaves the entry pending with `attempted: true`. Even though nothing was
 * sent, `withdraw` returns `false`. The retry uses the same key. A submit of a removed entry still
 * waiting (made without awaiting) answers `dropped`. A withdraw asked during a send waits for it.
 * A create deleted before any attempt leaves nothing queued to withdraw. Submit the create again.
 *
 * @module
 */

import { callListener } from "./listener-guard.ts"
import { postChanged } from "./channel-post.ts"
import { uuidV7 } from "@spy4x/platform/universal/uuid"

/** What an outgoing write does to an entity. */
export type OutboxKind = "create" | "update" | "delete"

/**
 * Why a write stopped the queue for its entity and now waits for a person:
 * - `version`: the entity changed on the server since this write was based on it;
 * - `gone`: the entity was deleted on the server;
 * - `rejected`: the server refused the write (for example the role no longer allows it).
 */
export type ConflictReason = "version" | "gone" | "rejected"

/**
 * The parts of an {@link OutboxEntry} that an edit merged into it changes, as they were just before
 * that edit was merged.
 */
export interface OutboxEntrySnapshot<P> {
  /** The entry's idempotency key before the edit was merged. */
  key: string
  /** The entry's kind before the edit was merged. */
  kind: OutboxKind
  /** The entry's content before the edit was merged. */
  payload: P
  /** The version the write was based on before the edit was merged. */
  baseVersion: number
  /** Whether the entry was marked `attempted` before the edit was merged. */
  attempted: boolean
  /** Original update sent without an answer, even if a dependency was later removed locally. */
  unanswered?: { payload: P }
  /** Whether the entry was an update of the person's own create before the edit was merged. */
  ownCreate?: boolean
  /** The snapshot's own step back, so `withdraw` walks back one merged edit at a time. */
  before?: OutboxEntrySnapshot<P>
  /** Older steps were forgotten (beyond `UNDO_STEPS`), so `withdraw` stops here. */
  truncated?: boolean
}

/**
 * How many merged edits `withdraw` can take back. Older steps are forgotten, so an entity edited
 * offline thousands of times keeps a bounded entry; whether a forgotten step was sent is kept.
 */
const UNDO_STEPS = 20

/** Limit on internal errors per key, counted separately for sends and conflict reads. */
const SERVER_ERROR_LIMIT = 3

/** The chain cut to {@link UNDO_STEPS} steps; the last kept step remembers a forgotten send. */
function capped<P>(snapshot: OutboxEntrySnapshot<P>): OutboxEntrySnapshot<P> {
  const steps: OutboxEntrySnapshot<P>[] = []
  for (let step: OutboxEntrySnapshot<P> | undefined = snapshot; step; step = step.before) {
    steps.push(step)
  }
  if (steps.length <= UNDO_STEPS) return snapshot
  const last = steps[UNDO_STEPS - 1]
  let chain: OutboxEntrySnapshot<P> = {
    ...last,
    attempted: mayHaveReachedServer(last),
    truncated: true,
    before: undefined,
  }
  for (let i = UNDO_STEPS - 2; i >= 0; i--) chain = { ...steps[i], before: chain }
  return chain
}

/** Whether a send of this write, or of any write merged into it, was started. */
function mayHaveReachedServer<P>(entry: OutboxEntrySnapshot<P>): boolean {
  for (let step: OutboxEntrySnapshot<P> | undefined = entry; step; step = step.before) {
    if (step.attempted) return true
  }
  return false
}

/**
 * The payloads of the create sends started before `entry` became an update or a delete, oldest
 * first.
 */
function startedCreates<P>(entry: OutboxEntrySnapshot<P>): P[] {
  const payloads: P[] = []
  for (let step = entry.before; step; step = step.before) {
    // A truncated step is marked attempted for a send it forgot, with a payload that was not sent.
    if (step.kind === "create" && step.attempted && !step.truncated) payloads.unshift(step.payload)
  }
  return payloads
}

/**
 * One write made while offline, waiting to be sent. `P` is the caller's payload (what the person
 * wrote), `S` the server's snapshot of the entity.
 */
export interface OutboxEntry<P, S> {
  /** Send order. Assigned by the store when the entry is first saved. */
  seq?: number
  /** The idempotency key the write is sent with, so a send that is repeated runs once. */
  key: string
  /** The id of the entity the write is about. */
  entityId: string
  /** Whether the write creates, updates or deletes the entity. */
  kind: OutboxKind
  /** The entity's content as this person wrote it; for a delete, what it had when deleted. */
  payload: P
  /** The version the write was made on top of; `0` for a create. */
  baseVersion: number
  /** Set before the last `canSend` check. Retries keep the key in case the server has the write. */
  attempted: boolean
  /** Original update sent without an answer. Unlike `attempted`, excludes a cancelled send. */
  unanswered?: { payload: P }
  /** `pending` while the write waits to be sent; `conflict` once the server refused it. */
  status: "pending" | "conflict"
  /**
   * What the entry was just before the latest edit was merged into it, so `withdraw` can take that
   * edit back and keep the write before it. Each snapshot carries its own `before`, a chain back to
   * the first write. Absent on an entry no edit was merged into.
   */
  before?: OutboxEntrySnapshot<P>
  /** Older steps were forgotten, so `withdraw` cannot take this write back. */
  truncated?: boolean
  /**
   * On an `update`: the entity was created on this device and the server never confirmed the
   * create, so the edit goes out as the create when the server does not have the entity.
   */
  ownCreate?: boolean
  /** Present on a conflict: why, the server's message, and the server's copy if it still has one. */
  conflict?: { reason: ConflictReason; message: string; server: S | null }
  /** When the write was queued, as an ISO string. */
  queuedAt: string
}

/**
 * Where the queue is kept. Browsers back it with IndexedDB; {@link createMemoryOutboxStore} serves
 * tests and servers. A store belongs to one signed-in user: never share one across users.
 */
export interface OutboxStore<P, S> {
  /** Every waiting write, in send order. */
  readOutbox(): Promise<OutboxEntry<P, S>[]>
  /** Saves an entry; one without `seq` goes to the end of the queue. Resolves the saved entry. */
  putEntry(entry: OutboxEntry<P, S>): Promise<OutboxEntry<P, S>>
  /** Removes the entry with that `seq`; a missing one is ignored. */
  removeEntry(seq: number): Promise<void>
  /** Reads the entry with that `seq`, or `undefined` when it is not there. */
  getEntry?(seq: number): Promise<OutboxEntry<P, S> | undefined>
  /** Whether an entry for that `entityId` is in the store. */
  hasEntity?(entityId: string): Promise<boolean>
}

/** Runs `work` while no other caller holds the queue. */
export type OutboxLock = <T>(work: () => Promise<T>) => Promise<T>

/** The part of a browser's `LockManager` the outbox uses. `navigator.locks` fits it. */
export interface LockManagerLike {
  /** Runs `callback` while holding the lock named `name`. */
  request<T>(name: string, callback: () => Promise<T>): Promise<T>
}

/**
 * How the outbox reads a failed send:
 * - `unreachable`: the outcome is unknown or the server was busy; keep the entry and stop. With
 *   `serverError` the server answered with an unexpected error (`internal`): the write is kept,
 *   but after `SERVER_ERROR_LIMIT` such answers on a send or a conflict read it becomes
 *   `rejected`. Sends and reads count separately. Lost connections and rate limits do not count;
 * - `version`: the write was based on a version the server has moved past;
 * - `not-found`: the entity does not exist on the server;
 * - `already-exists`: a create hit an id that is taken;
 * - `rejected`: the server refused it for good; `message` says why.
 */
export type SendFailure =
  | { kind: "unreachable"; serverError?: true }
  | { kind: "version" }
  | { kind: "not-found" }
  | { kind: "already-exists" }
  | { kind: "rejected"; message: string }

/** The conflict a person was shown: an {@link OutboxEntry} from `entries()` fits. */
export interface ConflictRef {
  /** Saved entries have one; an entry without it matches nothing. */
  seq?: number
  /** The entry's idempotency key when the conflict was shown. */
  key: string
}

/** The command the app sends for one entry. */
export interface OutboxCommand<P> {
  /** Whether the command creates, updates or deletes the entity. */
  kind: OutboxKind
  /** The id of the entity the command is about. */
  entityId: string
  /** The content to write. */
  payload: P
  /** The version the write is based on; `0` for a create. */
  baseVersion: number
  /**
   * Only on an update or a delete of an entity that was created on this device and never confirmed
   * by the server: the payload of every send of that create that was started, oldest first. The
   * entity is on the server only if one of those sends arrived, so a transport that has no version
   * to write against can tell this device's own create from a write made elsewhere. A payload whose
   * send fell out of the last 20 steps is not listed.
   */
  ownCreates?: P[]
}

/** What a person did to an entity. A change to an existing entity names the version it saw. */
export type Change<P> =
  | { kind: "create"; entityId: string; payload: P }
  | { kind: "update" | "delete"; entityId: string; payload: P; version: number }

/** How a change ended for the person who made it. */
export type Outcome<S> =
  /** The server took it. `server` is its answer (none for a delete). */
  | { kind: "sent"; server?: S }
  /** It is saved on this device and goes out when the connection is back. */
  | { kind: "queued" }
  /**
   * It never reached the server: created and deleted before any attempt, deleted after the server
   * refused the create, refused by the update guard, or taken back with `withdraw` while its
   * submit was still waiting.
   */
  | { kind: "dropped" }
  /** The server refused it. Nothing is queued; `error` is what the send threw. */
  | { kind: "failed"; error: unknown }
  /**
   * The server refused it, and the write also held changes queued on this device before it, so
   * nothing was dropped: the entry waits in the queue as a conflict for the person to settle with
   * `keepMine` or `useTheirs`.
   */
  | { kind: "conflict"; reason: ConflictReason }

/** What the outbox needs from the outside. Injected so tests need no network or IndexedDB. */
export interface OutboxPorts<P, S extends { version: number }> {
  /** Where the queue is kept. */
  store: OutboxStore<P, S>
  /**
   * Sends one command over the connection with the idempotency key. One try; the outbox retries.
   * Resolves the server's entity as it is after the write, or nothing (a delete has none).
   * It runs under the lock, so it must settle or time out: one that never does blocks every
   * `submit` in every tab that shares the lock.
   */
  send(command: OutboxCommand<P>, idempotencyKey: string): Promise<S | undefined | void>
  /**
   * The server's entity as it is now, or `null` when it is gone. An unreachable server leaves the
   * entry pending and stops the flush. A final refusal or a third internal read error makes the
   * entry a `rejected` conflict (`gone` for `not-found`), and the flush goes on.
   */
  fetchServer(entityId: string): Promise<S | null>
  /**
   * Opt in to retrying a merged update when the server is exactly one version ahead and
   * matches an earlier update whose reply was lost. Compare every editable field.
   */
  matchesUpdate?(payload: P, server: S): boolean
  /** Reads a thrown error: retry later, or the server's refusal. */
  classify(error: unknown): SendFailure
  /** See {@link OutboxLock}. */
  lock: OutboxLock
  /**
   * Whether a write or conflict read may start now: the connection is open and the page is
   * signed in as the queue's user.
   */
  canSend(): boolean
  /**
   * Keeps the app's cache of server state in step with answers: `put` after a send returns the
   * entity or after a conflict choice, `remove` after a delete or discarding a gone edit.
   * The queued payload lets the cache scope removal when groups share an entity id.
   */
  cache?: {
    put(server: S): Promise<void>
    remove(entityId: string, payload: P): Promise<void>
  }
  /** A fresh idempotency key. Defaults to `uuidV7`, a UUID version 7. */
  newKey?(): string
  /** The current time as an ISO string. Defaults to the system clock. */
  now?(): string
  /** Replaces the default English wording of a conflict. */
  messages?: Partial<Record<ConflictReason, string>>
  /**
   * Whether a waiting write may be sent now. A write for which it answers `false` is skipped, not
   * failed: it keeps its place, nothing is marked, and the writes after it are still sent. It runs
   * under the lock, so it must not wait on the outbox. A group of outboxes uses it to hold back a
   * write until the writes it depends on have gone (see `@spy4x/realtime/collections`).
   */
  ready?(entry: OutboxEntry<P, S>): boolean | Promise<boolean>
  /**
   * Told, after the lock is released, that a queued create is gone without having been sent, so
   * the entity will never exist on the server. The caller removes what refers to it.
   */
  onAbandoned?(entry: OutboxEntry<P, S>, reason: AbandonReason): void | Promise<void>
  /**
   * Told when `onAbandoned` throws or rejects, with the create it was told about. The caller's
   * own change still resolves: the queue is consistent, but what refers to the create may not
   * have been removed. Defaults to `console.error`. When `onError` itself throws or rejects, that
   * is logged with `console.error` and the change still resolves.
   */
  onError?(
    error: unknown,
    abandoned: { entry: OutboxEntry<P, S>; reason: AbandonReason },
  ): void
  /**
   * Told when updating the local `cache` (`put` or `remove`) throws or rejects after a send
   * already succeeded on the server (or after a delete answered `not-found`). It runs under the
   * lock, so it must not wait on the outbox. The entry is still removed from the queue, `submit`
   * still resolves `sent`, and later entries still go out. Defaults to `console.error`. When
   * `onCacheError` itself throws or rejects, that is logged with `console.error` and the flush
   * still goes on.
   */
  onCacheError?(error: unknown, entry: OutboxEntry<P, S>): void
  /**
   * What `submit` and `keepMine` run to send after queuing. Defaults to this outbox's `flush`. A
   * group of outboxes sets it to flush the whole group in order, so a write made online goes
   * through the same flush as the queue.
   */
  flushQueues?(): Promise<void>
  /** Tells the other tabs that share the store about every change: see {@link OutboxChannel}. */
  channel?: OutboxChannel
}

/**
 * Tells the other tabs of a browser that the outbox queue they share changed: the part of a
 * `BroadcastChannel` the outbox uses, so a real one fits as it is,
 * `new BroadcastChannel("outbox:" + userId)`. After every write to the store the outbox posts one
 * message; any message from another tab makes it run `reload`, which waits for the lock the
 * writing tab holds, reads the settled queue and tells the subscribers. A reload never posts, so
 * two tabs cannot ping-pong. The message's content is ignored: whatever arrives costs one read of
 * the store and nothing else. A reload that fails is logged with `console.error`.
 *
 * The app owns the channel: it opens one per queue (per user and collection) and closes it on
 * sign-out. Without it, each tab's subscribers hear only that tab's writes. A post to a closed
 * channel (the `InvalidStateError` a `BroadcastChannel` throws) is ignored, so the app may close it
 * while a send is still in flight; any other error from `postMessage` fails the write.
 */
export interface OutboxChannel {
  /** Called with no meaningful content after every write to the store. */
  postMessage(message: unknown): void
  /** The outbox registers one `message` listener when it is created. */
  addEventListener(type: "message", listener: () => void): void
}

/**
 * How a queued create left the queue unsent:
 * - `withdrawn`: the person took it back (`withdraw`);
 * - `dropped`: the entity was deleted before any attempt, so the two cancelled out;
 * - `discarded`: the server refused it and the person chose the server's side (`useTheirs`) or
 *   deleted the entity while the server holds no such entity, or a change that stood alone was
 *   refused (`submit` answered `failed`). When the refusal carried the server's entity (the id is
 *   taken), the entity exists and nothing is reported.
 */
export type AbandonReason = "withdrawn" | "dropped" | "discarded"

const DEFAULT_MESSAGES: Record<ConflictReason, string> = {
  version: "This item changed on the server while you were offline.",
  gone: "This item was deleted on the server while you were offline.",
  rejected: "The server did not accept this change.",
}

/** A lock for one tab: runs the work one piece at a time, in the order asked. */
export function createPromiseLock(): OutboxLock {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(work: () => Promise<T>) => {
    const run = tail.then(work)
    tail = run.catch(() => {})
    return run
  }
}

/**
 * A lock shared by every tab of one browser, through Web Locks. Name it for the user, so two users
 * of one browser do not wait for each other: `createWebLock(navigator.locks, `outbox:${userId}`)`.
 */
export function createWebLock(locks: LockManagerLike, name: string): OutboxLock {
  return <T>(work: () => Promise<T>) => locks.request(name, work)
}

/** A store in memory, with the behaviour of the IndexedDB one that the queue relies on. */
export function createMemoryOutboxStore<P, S>(): OutboxStore<P, S> {
  let outbox: OutboxEntry<P, S>[] = []
  let nextSeq = 1
  return {
    readOutbox: () => Promise.resolve(structuredClone(outbox)),
    getEntry(seq) {
      const entry = outbox.find((existing) => existing.seq === seq)
      return Promise.resolve(entry ? structuredClone(entry) : undefined)
    },
    hasEntity(entityId) {
      return Promise.resolve(outbox.some((entry) => entry.entityId === entityId))
    },
    putEntry(entry) {
      const saved = structuredClone({ ...entry, seq: entry.seq ?? nextSeq++ })
      const at = outbox.findIndex((existing) => existing.seq === saved.seq)
      if (at === -1) outbox.push(saved)
      else outbox[at] = saved
      return Promise.resolve(structuredClone(saved))
    },
    removeEntry(seq) {
      outbox = outbox.filter((entry) => entry.seq !== seq)
      return Promise.resolve()
    },
  }
}

/** The outbox as the app uses it. */
export interface Outbox<P, S extends { version: number }> {
  /** The waiting writes as of the last change to the queue. */
  entries(): readonly OutboxEntry<P, S>[]
  /** Calls `listener` after every change to the queue. Returns the way to stop. */
  subscribe(listener: (entries: readonly OutboxEntry<P, S>[]) => void): () => void
  /** Reads the queue from the store, for example after a restart. */
  reload(): Promise<OutboxEntry<P, S>[]>
  /**
   * Records a change and sends it when the connection allows. A refusal of a change that stands
   * alone answers `failed` and queues nothing. A change merged into a write still queued from
   * earlier is never dropped with it: a refusal keeps the entry as a conflict and answers
   * `conflict`.
   *
   * For updates only, `guard` runs synchronously under the queue lock before merging. It sees
   * this entity's stored entry or `undefined` if absent. Compare the draft itself, since a merged
   * edit can keep its key. Only `true` allows the write. Otherwise nothing is queued or sent and
   * the result is `dropped`. Record a mismatch inside the guard to distinguish it from withdrawal.
   * A thrown error rejects the submit without changing the queue.
   */
  submit(
    change: Change<P>,
    guard?: (current: Readonly<OutboxEntry<P, S>> | undefined) => boolean,
  ): Promise<Outcome<S>>
  /**
   * Sends every waiting write in order, stopping at the first that cannot reach the server.
   * Call it after a change, after a reconnect and after every push that is news.
   */
  flush(): Promise<void>
  /**
   * Takes back the waiting write of an entity, for example an "Undo" of a delete made offline.
   * Takes back the latest change and resolves `true`. When that change was merged into an earlier
   * waiting write (an edit, then a delete), only the delete is taken back and the edit stays
   * queued, as it was, key included. Each call takes back one more merged change. Otherwise the
   * entry is removed and will never be sent, and a `submit` of it still waiting (made without
   * awaiting) resolves `dropped`.
   * Resolves `false` without changes if the entry is missing, marked `attempted`, in conflict
   * (settle it with `keepMine` or `useTheirs`) or past the 20 retained undo steps.
   * If the user switches accounts while the outbox saves the attempt, the entry stays pending
   * with `attempted: true`. Undo still returns `false` even though no request went out. The outbox
   * retries the unchanged write with the same key. A create deleted before any attempt
   * leaves nothing queued: submit the create again. The caller otherwise falls back to asking the
   * server, for example an online restore.
   */
  withdraw(entityId: string): Promise<boolean>
  /**
   * Sends the person's version again on the server's: see `ConflictRef`. Stale cards do nothing.
   * `payload`, when given, replaces what the entry sends: for example the person's change merged
   * into the server's entity (`conflict.server`), so the other side's other fields are kept. It is
   * stored in the same step that checks the card is not stale, so a stale card stores and sends
   * nothing.
   */
  keepMine(shown: ConflictRef, payload?: P): Promise<void>
  /** Drops the person's version and shows the server's. Stale cards do nothing. */
  useTheirs(shown: ConflictRef): Promise<void>
}

/** The queue: see the module documentation for the rules it keeps. */
export function createOutbox<P, S extends { version: number }>(
  ports: OutboxPorts<P, S>,
): Outbox<P, S> {
  const { store, cache } = ports
  const newKey = ports.newKey ?? uuidV7
  const now = ports.now ?? (() => new Date().toISOString())
  const messages = { ...DEFAULT_MESSAGES, ...ports.messages }
  const locked = ports.lock
  const reportError = ports.onError ??
    ((error: unknown) => console.error(`realtime: an outbox onAbandoned listener threw`, error))
  const reportCacheError = ports.onCacheError ??
    ((error: unknown) => console.error("realtime: an outbox cache update failed", error))
  type Entry = OutboxEntry<P, S>
  let current: readonly Entry[] = []
  const listeners = new Set<(entries: readonly Entry[]) => void>()
  /**
   * Entries a person is watching through `submit`. The value is `true` when the entry held no
   * earlier write and did not wait on an earlier send of the same entity when the submit queued
   * it, so a refusal may drop it with nothing else lost.
   */
  const interactive = new Map<number, boolean>()
  /** Internal errors by idempotency key. A reload restarts both counts. */
  const sendErrors = new Map<string, number>()
  const readErrors = new Map<string, number>()
  /** Entity ids currently inside `sendOne` on this outbox instance. */
  const inFlight = new Set<string>()
  /** Number of `submit` calls waiting on this outbox's own in-flight send, by entity id. */
  const waitingForSend = new Map<string, number>()
  /** Maps `sentBaseVersion -> serverVersion` per entity while same-tab `submit` waiters exist. */
  const sentVersions = new Map<string, Map<number, number>>()
  /** The `submit` calls waiting on each entry; a send settles all of them with its outcome. */
  const waiters = new Map<number, Set<{ outcome?: Outcome<S> }>>()
  /** Creates that left the queue unsent during the current step; announced after the lock. */
  const abandoned: { entry: Entry; reason: AbandonReason }[] = []

  async function updateCache(
    entry: Entry,
    work: () => Promise<void> | undefined,
  ): Promise<void> {
    try {
      await work()
    } catch (error) {
      callListener("the outbox onCacheError", reportCacheError, error, entry)
    }
  }

  /** `locked`, then the news of creates that left the queue, which the caller may act on. */
  async function stepped<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await locked(work)
    } finally {
      for (let next = abandoned.shift(); next; next = abandoned.shift()) {
        // The caller's own change is done: a failing listener must not turn it into a rejection.
        try {
          await ports.onAbandoned?.(next.entry, next.reason)
        } catch (error) {
          callListener(`the outbox onError`, reportError, error, next)
        }
      }
    }
  }

  const sendQueued = () => ports.flushQueues ? ports.flushQueues() : flush()

  function settle(seq: number, outcome: Outcome<S>): void {
    for (const waiter of waiters.get(seq) ?? []) waiter.outcome = outcome
  }

  async function find(seq: number): Promise<Entry | undefined> {
    if (store.getEntry) return await store.getEntry(seq)
    return (await store.readOutbox()).find((entry) => entry.seq === seq)
  }

  /** The entry, only while it is still the conflict the caller was shown. */
  async function findConflict(shown: ConflictRef): Promise<Entry | undefined> {
    if (shown.seq === undefined) return undefined
    const entry = await find(shown.seq)
    return entry?.status === "conflict" && entry.key === shown.key ? entry : undefined
  }

  /** Whether the queue still holds the entry as it was sent: same entry, same idempotency key. */
  async function unchanged(sent: Entry): Promise<boolean> {
    return (await find(sent.seq!))?.key === sent.key
  }

  function notify(next: readonly Entry[]): void {
    current = next
    for (const listener of listeners) callListener(`an outbox subscribe`, listener, next)
  }

  async function reload(): Promise<Entry[]> {
    const all = await store.readOutbox()
    notify(all)
    return all
  }

  // Another tab wrote to the shared store. The message itself is ignored (any one costs one read),
  // and this reload never posts, so tabs cannot answer each other forever.
  ports.channel?.addEventListener("message", () => {
    stepped(reload).catch((error) =>
      console.error("realtime: an outbox reload after another tab's change failed", error)
    )
  })

  async function save(entry: Entry): Promise<Entry> {
    const saved = await store.putEntry(entry)
    postChanged(ports.channel)
    const at = current.findIndex((existing) => existing.seq === saved.seq)
    let next: Entry[]
    if (at !== -1) {
      next = [...current]
      next[at] = saved
    } else if (current.length === 0 || saved.seq! > current[current.length - 1].seq!) {
      next = [...current, saved]
    } else {
      const insertAt = current.findIndex((existing) => existing.seq! > saved.seq!)
      next = [...current]
      next.splice(insertAt === -1 ? next.length : insertAt, 0, saved)
    }
    notify(next)
    return saved
  }

  async function drop(seq: number): Promise<void> {
    await store.removeEntry(seq)
    postChanged(ports.channel)
    notify(current.filter((entry) => entry.seq !== seq))
  }

  /** Records a change in the queue, merging it with the entity's waiting entry. */
  async function enqueue(
    change: Change<P>,
    existing?: Entry,
  ): Promise<Entry | null> {
    if (!existing) {
      return await save({
        key: newKey(),
        entityId: change.entityId,
        kind: change.kind,
        payload: change.payload,
        baseVersion: change.kind === "create" ? 0 : change.version,
        attempted: false,
        status: "pending",
        queuedAt: now(),
      })
    }
    // A deleted entity is not edited again.
    if (existing.kind === "delete" || change.kind === "create") return existing
    const before = capped<P>({
      key: existing.key,
      kind: existing.kind,
      payload: existing.payload,
      baseVersion: existing.baseVersion,
      attempted: existing.attempted,
      unanswered: existing.unanswered,
      ownCreate: existing.ownCreate,
      before: existing.before,
      truncated: existing.truncated,
    })
    // A new edit replaces the write a conflict was about, so the merged entry is sent again: the
    // server answers it, and a refusal becomes a new conflict about what the person wrote last.
    const renewed = {
      key: existing.attempted ? newKey() : existing.key,
      unanswered: undefined,
      attempted: false,
      status: "pending" as const,
      conflict: undefined,
    }
    if (change.kind === "update") {
      if (existing.kind === "create" && existing.status === "conflict") {
        // The server refused this create, so it did not land: an update on version 1 would write
        // over the entity that holds the id. Send the edit as the create again, to be refused again.
        return await save({ ...existing, ...renewed, payload: change.payload, before })
      }
      if (existing.kind === "create" && mayHaveReachedServer(existing)) {
        // The create may be on the server, where a second create is refused as `already-exists`:
        // send the edit on top of version 1. A `not-found` answer sends the create again (`refuse`).
        return await save({
          ...existing,
          ...renewed,
          payload: change.payload,
          kind: "update",
          baseVersion: 1,
          key: newKey(),
          ownCreate: true,
          before,
        })
      }
      return await save({ ...existing, payload: change.payload, ...renewed, before })
    }
    if (existing.kind === "create" && existing.status === "conflict") {
      // The server refused this create, so it did not land: a delete of version 1 would remove the
      // entity that holds the id. Deleting it means dropping the create, as `useTheirs` does.
      await takeTheirs(existing)
      return null
    }
    if (existing.kind === "create") {
      // A create is on the server only if a send of it, before or after a merged edit, was started.
      if (!mayHaveReachedServer(existing)) {
        await drop(existing.seq!)
        abandoned.push({ entry: existing, reason: "dropped" })
        // A submit of the create still waiting (made without awaiting) is told it was dropped too.
        settle(existing.seq!, { kind: "dropped" })
        return null
      }
      // The create may have reached the server, so the entity may exist there: delete version 1.
      return await save({
        ...existing,
        ...renewed,
        payload: change.payload,
        kind: "delete",
        baseVersion: 1,
        key: newKey(),
        before,
      })
    }
    // `ownCreate` belongs to an update: a delete is never sent as the create.
    return await save({
      ...existing,
      payload: change.payload,
      kind: "delete",
      ...renewed,
      ownCreate: undefined,
      before,
    })
  }

  /** Marks an entry as waiting for a person's decision. */
  async function markConflict(
    entry: Entry,
    reason: ConflictReason,
    server: S | null,
    message = messages[reason],
  ): Promise<void> {
    await save({ ...entry, status: "conflict", conflict: { reason, message, server } })
  }

  /** A repeated internal error must not block every later write in the queue. */
  function classify(error: unknown, key: string, counts: Map<string, number>): SendFailure {
    const failure = ports.classify(error)
    if (failure.kind !== "unreachable") {
      counts.delete(key)
      return failure
    }
    if (!failure.serverError) return failure
    const count = (counts.get(key) ?? 0) + 1
    if (count < SERVER_ERROR_LIMIT) {
      counts.set(key, count)
      return failure
    }
    counts.delete(key)
    return { kind: "rejected", message: error instanceof Error ? error.message : String(error) }
  }

  /** Sends one entry. Resolves `false` when the queue must stop here. */
  async function sendOne(seq: number, priorBase?: number): Promise<boolean> {
    const entry = await find(seq)
    if (!entry) {
      if (current.some((existing) => existing.seq === seq)) {
        notify(current.filter((existing) => existing.seq !== seq))
      }
      return true
    }
    if (entry.status !== "pending") {
      const at = current.findIndex((existing) => existing.seq === seq)
      if (at !== -1 && (current[at].status !== entry.status || current[at].key !== entry.key)) {
        const next = [...current]
        next[at] = entry
        notify(next)
      }
      return true
    }
    if (!ports.canSend()) return false
    if (ports.ready) {
      if (!await ports.ready(entry)) return true
      if (!ports.canSend()) return false
    }
    const watched = interactive.get(seq)
    const wants = watched !== undefined
    // An edit merged in after the submit (another tab) also counts as more than the watched write.
    const alone = watched === true && !entry.before && priorBase === undefined
    inFlight.add(entry.entityId)
    try {
      // Saved before the send: a page closed mid-send must not repeat it under a new key.
      const sending = await save({ ...entry, attempted: true })
      if (!ports.canSend()) return false
      const ownCreates = sending.kind === "delete" || sending.ownCreate
        ? startedCreates(sending)
        : []
      let server: S | undefined
      try {
        server = await ports.send({
          kind: sending.kind,
          entityId: sending.entityId,
          payload: sending.payload,
          baseVersion: sending.baseVersion,
          ...(ownCreates.length > 0 ? { ownCreates } : {}),
        }, sending.key) ?? undefined
      } catch (error) {
        const failure = classify(error, sending.key, sendErrors)
        if (failure.kind === "unreachable") {
          if (
            ports.matchesUpdate && sending.kind === "update" && !sending.ownCreate &&
            !sending.unanswered && await unchanged(sending)
          ) {
            await save({ ...sending, unanswered: { payload: sending.payload } })
          }
          return false
        }
        const goOn = await refuse(sending, error, failure, wants, alone)
        if (goOn) readErrors.delete(sending.key)
        return goOn
      }
      sendErrors.delete(sending.key)
      readErrors.delete(sending.key)
      if (sending.kind === "delete") {
        await updateCache(sending, () => cache?.remove(sending.entityId, sending.payload))
      } else if (server) {
        await updateCache(sending, () => cache?.put(server))
      }
      // Another tab may have replaced the entry with a newer edit while this send ran: that edit
      // has its own key and must stay queued.
      if (await unchanged(sending)) await drop(seq)
      if (wants) {
        settle(seq, { kind: "sent", server: sending.kind === "delete" ? undefined : server })
      }
      if (sending.kind === "delete") {
        sentVersions.delete(sending.entityId)
      } else if (server && (waitingForSend.get(sending.entityId) ?? 0) > 0) {
        const map = sentVersions.get(sending.entityId) ?? new Map<number, number>()
        if (priorBase !== undefined) map.set(priorBase, sending.baseVersion)
        for (const [from, to] of map) {
          if (to === sending.baseVersion) map.set(from, server.version)
        }
        map.set(sending.baseVersion, server.version)
        sentVersions.set(sending.entityId, map)
      }
      return true
    } finally {
      inFlight.delete(entry.entityId)
    }
  }

  /**
   * Handles a refusal by the server. Resolves `false` when the server could not be asked more.
   * `wants`: a person is watching through `submit`. `alone`: the entry holds only that person's
   * write, so it may be dropped; one that also holds earlier queued changes becomes a conflict.
   */
  async function refuse(
    entry: Entry,
    error: unknown,
    failure: Exclude<SendFailure, { kind: "unreachable" }>,
    wants: boolean,
    alone: boolean,
  ): Promise<boolean> {
    if (!await unchanged(entry)) return true
    if (failure.kind === "not-found" && entry.kind === "delete") {
      await updateCache(entry, () => cache?.remove(entry.entityId, entry.payload))
      await drop(entry.seq!)
      if (wants) settle(entry.seq!, { kind: "sent" })
      sentVersions.delete(entry.entityId)
      return true
    }
    if (failure.kind === "not-found" && entry.kind === "update" && entry.ownCreate) {
      // The create this edit was merged into never arrived: send the latest text as the create.
      await save({
        ...entry,
        kind: "create",
        baseVersion: 0,
        key: newKey(),
        attempted: false,
        ownCreate: undefined,
      })
      return await sendOne(entry.seq!)
    }
    if (wants && alone) {
      // The person is looking at the screen: the app shows the refusal itself.
      await drop(entry.seq!)
      if (entry.kind === "create") abandoned.push({ entry, reason: "discarded" })
      settle(entry.seq!, { kind: "failed", error })
      return true
    }
    let reason: ConflictReason = "rejected"
    let server: S | null = null
    // The refusal whose message a `rejected` conflict shows: the write's, or the read's below.
    let refusal: SendFailure = failure
    const stale = failure.kind === "version" ||
      (failure.kind === "already-exists" && entry.kind === "create")
    if (stale || failure.kind === "not-found") {
      if (!ports.canSend()) return false
      try {
        server = await ports.fetchServer(entry.entityId)
        reason = server ? "version" : "gone"
      } catch (readError) {
        refusal = classify(readError, entry.key, readErrors)
        if (refusal.kind === "unreachable") return false
        // A read the server refuses for good would be refused on every flush and block every
        // later write of the queue: the entry waits as a conflict instead.
        reason = refusal.kind === "not-found" ? "gone" : "rejected"
      }
      // The answer took a round trip: an edit made meanwhile has a new key and must stay queued.
      if (!await unchanged(entry)) return true
      if (
        failure.kind === "version" && entry.kind === "update" && !entry.ownCreate &&
        server && server.version === entry.baseVersion + 1 && ports.matchesUpdate
      ) {
        for (let step = entry.before; step; step = step.before) {
          if (
            step.kind === "update" && !step.truncated && step.baseVersion === entry.baseVersion &&
            step.unanswered && ports.matchesUpdate(step.unanswered.payload, server)
          ) {
            // Forget the old base and its undo chain before retrying, even across a restart.
            await save({
              ...entry,
              baseVersion: server.version,
              key: newKey(),
              attempted: false,
              unanswered: undefined,
              before: undefined,
              truncated: undefined,
            })
            return await sendOne(entry.seq!, entry.baseVersion)
          }
        }
      }
    }
    await markConflict(
      entry,
      reason,
      server,
      reason === "rejected" && refusal.kind === "rejected" ? refusal.message : undefined,
    )
    if (wants) settle(entry.seq!, { kind: "conflict", reason })
    return true
  }

  /**
   * Sends every waiting write in order, stopping at the first that cannot reach the server.
   * Call it after a change, after a reconnect and after every push that is news.
   */
  async function flush(): Promise<void> {
    // `sendOne` skips an entry that is not pending, as the queue stands when its turn comes.
    for (const entry of await stepped(reload)) {
      const goOn = await stepped(() => sendOne(entry.seq!))
      if (!goOn) return
    }
  }

  /** Records a change and sends it when the connection allows. */
  async function submit(
    change: Change<P>,
    guard?: (current: Readonly<Entry> | undefined) => boolean,
  ): Promise<Outcome<S>> {
    const waiter: { outcome?: Outcome<S> } = {}
    const waitedForOwnSend = inFlight.has(change.entityId)
    if (waitedForOwnSend) {
      waitingForSend.set(change.entityId, (waitingForSend.get(change.entityId) ?? 0) + 1)
    }
    // Started before acquiring the lock so another tab's in-flight entry is seen while it still
    // holds the lock, without yielding before `stepped` queues this submit on the lock.
    const seenBeforeLockPromise = waitedForOwnSend
      ? Promise.resolve(true)
      : store.readOutbox().then(
        (entries) => entries.some((e) => e.entityId === change.entityId),
        () => false,
      )
    let entry: Entry | null
    try {
      entry = await stepped(async () => {
        const seenBeforeLock = await seenBeforeLockPromise
        const all = await store.readOutbox()
        const existing = all.find((e) => e.entityId === change.entityId)
        if (change.kind === "update" && guard && guard(existing) !== true) return null
        current = all
        const earlier = existing !== undefined
        let toQueue = change
        const canAdvance = change.kind === "delete" || (change.kind === "update" && !guard)
        if (!earlier && waitedForOwnSend && canAdvance) {
          const advanced = sentVersions.get(change.entityId)?.get(change.version)
          if (advanced !== undefined) toQueue = { ...change, version: advanced }
        }
        const queued = await enqueue(toQueue, existing)
        // Marked inside the same step, so no send can settle the entry before it is watched.
        if (queued) {
          interactive.set(queued.seq!, !earlier && !seenBeforeLock)
          const set = waiters.get(queued.seq!) ?? new Set()
          set.add(waiter)
          waiters.set(queued.seq!, set)
        }
        return queued
      })
    } finally {
      if (waitedForOwnSend) {
        const remaining = (waitingForSend.get(change.entityId) ?? 1) - 1
        if (remaining <= 0) {
          waitingForSend.delete(change.entityId)
          sentVersions.delete(change.entityId)
        } else {
          waitingForSend.set(change.entityId, remaining)
        }
      }
    }
    if (!entry) return { kind: "dropped" }
    try {
      await sendQueued()
      return waiter.outcome ?? { kind: "queued" }
    } finally {
      // Callers that merged into one entry share it: the last one to leave clears the marks.
      const set = waiters.get(entry.seq!)
      set?.delete(waiter)
      if (!set?.size) {
        waiters.delete(entry.seq!)
        interactive.delete(entry.seq!)
      }
    }
  }

  /**
   * Sends the person's version again, on top of the server's current one. `shown` is the conflict
   * the person saw; nothing happens unless the queue still holds that conflict under that key
   * (another tab may have settled it, or the person edited again). Does nothing for a `gone` or
   * `rejected` conflict, which has no server entity to build on: use `useTheirs` there. `payload`
   * replaces the entry's payload in the same step, so it is never stored for a stale card.
   */
  async function keepMine(shown: ConflictRef, payload?: P): Promise<void> {
    await stepped(async () => {
      const entry = await findConflict(shown)
      const server = entry?.conflict?.server
      if (!entry || !server) return
      await cache?.put(server)
      await save({
        ...entry,
        ...(payload === undefined ? {} : { payload }),
        kind: entry.kind === "delete" ? "delete" : "update",
        baseVersion: server.version,
        unanswered: undefined,
        key: newKey(),
        attempted: false,
        status: "pending",
        conflict: undefined,
        before: undefined,
        truncated: undefined,
        ownCreate: undefined,
      })
    })
    await sendQueued()
  }

  /**
   * Drops the person's version and shows the server's. `shown` is the conflict the person saw;
   * nothing happens unless the queue still holds that conflict under that key, so a stale screen
   * cannot delete a newer edit.
   */
  async function useTheirs(shown: ConflictRef): Promise<void> {
    await stepped(async () => {
      const entry = await findConflict(shown)
      if (entry) await takeTheirs(entry)
    })
  }

  /** Drops a conflicted entry and keeps the server's side, under the caller's lock. */
  async function takeTheirs(entry: Entry): Promise<void> {
    const server = entry.conflict?.server
    if (server) await cache?.put(server)
    else if (entry.conflict?.reason === "gone") await cache?.remove(entry.entityId, entry.payload)
    await drop(entry.seq!)
    const created = entry.kind === "create" || (entry.kind === "update" && entry.ownCreate)
    if (created && !server) {
      abandoned.push({ entry, reason: "discarded" })
    }
  }

  async function withdraw(entityId: string): Promise<boolean> {
    return await stepped(async () => {
      const all = await store.readOutbox()
      current = all
      const entry = all.find((e) => e.entityId === entityId)
      if (!entry || entry.attempted || entry.status !== "pending") return false
      if (!entry.before) {
        if (entry.truncated) return false
        await drop(entry.seq!)
        if (entry.kind === "create") abandoned.push({ entry, reason: "withdrawn" })
        // A submit of this change still waiting (made without awaiting) is told it was dropped.
        settle(entry.seq!, { kind: "dropped" })
        return true
      }
      // An edit was merged into the entry: take back that edit only, and keep the write before it
      // (with its key and `attempted`, so a send that may have happened is repeated idempotently).
      // The restored write keeps its own step back, so the next withdraw takes back one more edit.
      await save({ ...entry, ...entry.before, before: entry.before.before })
      return true
    })
  }

  return {
    /** The waiting writes as of the last change to the queue. */
    entries: (): readonly Entry[] => current,
    /** Calls `listener` after every change to the queue. Returns the way to stop. */
    subscribe(listener: (entries: readonly Entry[]) => void): () => void {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    /** Reads the queue from the store, for example after a restart. */
    reload: () => stepped(reload),
    submit,
    flush,
    withdraw,
    keepMine,
    useTheirs,
  }
}
