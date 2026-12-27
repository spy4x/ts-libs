/**
 * The cursor pull: a device that holds a copy of a group's lists asks only for what
 * changed after the sequence it holds, instead of reading every list again on every start,
 * reconnect and hint. Generic over the list kinds: an app names its kinds (notes, tags, members,
 * transactions) and how to check and identify a row of each.
 *
 * - **The wire.** {@link changesAnswerSchema} is the answer to "changes of this group after `after`":
 *   either a {@link ChangesPage} (rows created or changed, {@link Tombstone tombstones} of rows
 *   deleted or gone from the group, the sequence the page is complete through, the group's current
 *   sequence and whether more pages follow), or a {@link CursorTooOld} answer when the server can no
 *   longer say what changed after that cursor (its deletion log was cut, the database was restored).
 * - **The server.** {@link changesAfterSchema} reads the `after` a request carries;
 *   {@link planChangesPage} decides which sequences one page covers. The queries stay in the app.
 * - **The device.** {@link createChangesCopy} keeps each group's rows and the sequence they are
 *   complete through in one IndexedDB database, written together. {@link createChangesPull} pulls
 *   `after=<cursor>`, applies each page and pages until done. It reads in full (from `0`) when the
 *   device has no copy of the group, holds it at cursor `0` (rows an app put before its first
 *   pull), or the server answers {@link CursorTooOld}, and then replaces the copy once the last
 *   page is in.
 *
 * Sequences are the group's change sequence (1-based; `0` means "from the beginning"), as numbers:
 * a safe integer is far beyond what one group reaches.
 *
 * The cursor pull. A device that keeps a copy of a group's lists asks only for what
 * changed after the sequence it holds, so a reconnect on a group of 10,000 rows with one change
 * downloads one row. One pull covers every list of the group (notes, tags, members, transactions);
 * the app names its kinds.
 *
 * ## The wire
 *
 * `GET …/groups/:groupId/changes?after=<sequence>` (or the same as a socket call) answers one of:
 *
 * ```ts ignore
 * { status: "changes", after, through, current, more, upserts: { notes: [...], tags: [...] },
 *   tombstones: [{ kind: "notes", id: "…" }] }
 * { status: "too-old", current } // the server cannot say what changed after `after`: read in full
 * ```
 *
 * - The page holds every change in `(after, through]`: the current state of each row created or
 *   changed, and a tombstone (kind and id, nothing else) for each row deleted or gone from the group.
 *   A row deleted and then restored within the range may come as both: the device removes the
 *   tombstoned rows before it puts the upserts, so the live row stays.
 *   `through` is the cursor to store, and the next page's `after` while `more` is true.
 * - `changesAnswerSchema` is the arktype type of the answer. `changesAfterSchema` reads the `after`
 *   query parameter: a non-negative safe integer in plain digits, anything else a bad request.
 *
 * ## The server
 *
 * The queries stay in the app; `planChangesPage` decides what one page covers:
 *
 * ```ts
 * import { type ChangesAnswer, planChangesPage, type Tombstone } from "@spy4x/realtime/changes"
 *
 * // Read in one snapshot; `after` is the query parameter, parsed with `changesAfterSchema`.
 * // `fullReadSince` is the `current` page 1 of a full read reported, omitted on page 1 and on
 * // incremental pulls.
 * declare const after: number, current: number, oldest: number, boundary: number | null
 * declare const fullReadSince: number | undefined
 * declare function readPage(through: number): { upserts: Record<string, unknown[]>; tombstones: Tombstone[] }
 *
 * function answer(): ChangesAnswer {
 *   const plan = planChangesPage({ after, current, oldest, boundary, fullReadSince })
 *   if (plan.status === "too-old") return { status: "too-old", current }
 *   // read rows and tombstones with after < change_sequence <= plan.through
 *   const { upserts, tombstones } = readPage(plan.through)
 *   return {
 *     status: "changes",
 *     after,
 *     through: plan.through,
 *     current,
 *     more: plan.more,
 *     upserts,
 *     tombstones,
 *   }
 * }
 * ```
 *
 * - Read `current`, `oldest` and the rows in one snapshot (a repeatable-read transaction), and
 *   bound every query by `through`, so a change committed meanwhile waits for the next pull.
 * - `boundary` is the sequence of the change after the first `limit` ones (across every kind and the
 *   tombstones), or `null` when there are fewer. A page never splits a sequence, so a sequence with
 *   more than `limit` changes (one large import) comes whole on one page.
 * - `oldest` is the lowest cursor the server can still answer: tombstones older than it were cut by a
 *   retention window. A cursor above `0` and below it, or above `current` (after a restore), is too
 *   old. `planChangesPage` always answers `after=0`, whatever `oldest` is: answer it with the live
 *   rows and no tombstones, since a device with no copy needs none. A server that raises `oldest`
 *   must pass `fullReadSince` on to `planChangesPage`: without it, page 2 of a full read (`after`
 *   below `oldest`) is answered `too-old` and the full read can never finish.
 * - Answer only a member of the group, as its list reads do.
 *
 * ## The device
 *
 * ```ts
 * import { createChangesCopy, createChangesPull } from "@spy4x/realtime/changes"
 * import type { CallPort } from "@spy4x/realtime/calls"
 * import { createWebLock } from "@spy4x/realtime/outbox"
 * import type { Type } from "arktype"
 *
 * interface Note {
 *   id: string
 *   title: string
 * }
 * interface Tag {
 *   id: string
 *   name: string
 * }
 * declare const noteSchema: Type<Note>, tagSchema: Type<Tag>
 * declare const userId: string, groupId: string, calls: CallPort
 *
 * const kinds = {
 *   notes: { row: noteSchema, id: (note: Note) => note.id }, // an arktype type checks each row
 *   tags: { row: tagSchema, id: (tag: Tag) => tag.id },
 * }
 * const copy = createChangesCopy({ name: `offline:user:${userId}:changes`, kinds })
 * const pull = createChangesPull({
 *   kinds,
 *   copy,
 *   fetch: (groupId, after) => calls.query(`groups.changes`, { groupId, after }),
 *   lock: createWebLock(navigator.locks, `changes:${userId}`), // tabs share the copy
 * })
 *
 * await pull(groupId) // start, reconnect, a hint with a gap
 * const notes = await copy.read(`notes`, groupId)
 * ```
 *
 * - With a stored cursor, the pull asks `after=<cursor>` and applies each page as it comes:
 *   tombstoned rows removed, rows put and the cursor stored in one IndexedDB transaction, so a
 *   crash never leaves the cursor ahead of the rows.
 * - With no copy, a copy at cursor `0`, or when the server answers `too-old`, it reads from `0`,
 *   keeps every page in memory and replaces the group's copy once the last page is in: a full read
 *   interrupted halfway leaves the old copy in place. Cursor `0` is where an app keeps rows a write
 *   answered with before the group's first pull; a page from `0` carries no tombstones, so only
 *   replacing the copy drops the ones deleted on the server meanwhile.
 * - An answer that does not match the wire shape, a row its kind's type rejects, or a page that does
 *   not move forward rejects the pull and applies nothing of that page. Rows and tombstones of a kind
 *   the app does not know are ignored.
 * - The copy stores its kinds beside the cursor. A copy kept for other kinds (the app added or
 *   removed one since) has no cursor, so the next pull reads the group in full once and gets the
 *   rows of a new kind that earlier pulls skipped.
 * - One pull at a time under `lock` (default: one lock for this tab). Two tabs that share the copy
 *   without a shared `lock` (`createWebLock`) can pull the same group at once.
 * - A row an app puts into the copy while a full read runs can be dropped when that read replaces
 *   the copy; the next pull brings it back from the server, where nothing was lost.
 * - A server restored from a backup whose sequence climbs back to a device's cursor with different
 *   rows is not detected: the device keeps the rows it held.
 * - `fetch` gets `{ full, fullReadSince }` as its third argument: `full` is `true` on every page
 *   of a full read and `false` on an incremental pull; `fullReadSince` is the `current` page 1 of
 *   the current full-read attempt reported, omitted on page 1 and on incremental pulls. A server
 *   may answer a full read with fewer rows than the group holds (a window of the newest); the copy
 *   then holds that as its whole state.
 * - `fetch` rejecting (a refusal, no network) rejects the pull. When the person may no longer read
 *   the group, `copy.drop(groupId)` removes its rows and cursor; `copy.clear()` at sign-out removes
 *   every copy and finishes the instance.
 * - The copy's cursor is not the hint cursor of `PersistentCursorStore`: a hint or a groups list
 *   moving that one says nothing about which rows the device holds.
 * - Rows read back in a full read's order, then the rows added since. Sort when you show them.
 *
 * @module
 */

import { type Out, type Type, type } from "arktype"
import { createDataCache } from "@spy4x/platform/browser/data-cache"
import { createPromiseLock, type OutboxLock } from "./outbox.ts"

/** A row that was deleted, or left the group, after the cursor: its kind and id, nothing else. */
export interface Tombstone {
  /** The row's kind, as named in `upserts`. */
  kind: string
  /** The row's id. */
  id: string
}

/** One page of the changes of a group after a sequence. */
export interface ChangesPage {
  /** Always `changes`. */
  status: "changes"
  /** The `after` this page answers. */
  after: number
  /**
   * The page holds every change in `(after, through]`: the cursor to store once it is applied, and
   * the `after` of the next page.
   */
  through: number
  /** The group's current change sequence when the page was read. */
  current: number
  /** Whether changes after `through` remain: ask again with `after=through`. */
  more: boolean
  /** The current state of each row created or changed in the window, by kind. */
  upserts: Record<string, unknown[]>
  /** The rows deleted, or gone from the group, in the window. */
  tombstones: Tombstone[]
}

/** The server cannot say what changed after this cursor: read the group in full. */
export interface CursorTooOld {
  /** Always `too-old`. */
  status: "too-old"
  /** The group's current change sequence. */
  current: number
}

/** The answer to a changes request. */
export type ChangesAnswer = ChangesPage | CursorTooOld

const sequence = "number.safe >= 0"

/**
 * The wire shape of {@link ChangesAnswer}. A server checks its own answer with it in tests; the
 * client checks every answer with it before applying anything. Rows are checked by each kind's own
 * type ({@link ChangesKind.row}), since only the app knows them.
 */
export const changesAnswerSchema: Type<ChangesAnswer> = type({
  status: "'changes'",
  after: sequence,
  through: sequence,
  current: sequence,
  more: "boolean",
  upserts: "Record<string, unknown[]>",
  tombstones: type({ kind: "string > 0", id: "string > 0" }).array(),
}).or({ status: "'too-old'", current: sequence })

/**
 * Reads the `after` of a request (a query parameter): a non-negative safe integer written in plain
 * digits, without a sign, a fraction, an exponent or a leading zero. Anything else is an error, and
 * the server answers it with a bad request.
 */
export const changesAfterSchema: Type<(In: string) => Out<number>> = type(/^(0|[1-9]\d{0,15})$/)
  .pipe((digits) => Number(digits))
  .to(sequence)

/** What {@link planChangesPage} is given: the values the app reads in one snapshot. */
export interface ChangesPagePlanInput {
  /** The cursor the device sent. */
  after: number
  /** The group's current change sequence (the last one taken, not the next free one). */
  current: number
  /**
   * The lowest `after` above `0` the server can still answer: below it, deletions were forgotten.
   * `0` while nothing was ever forgotten. `after=0` is always answered, whatever `oldest` is: a
   * device with no copy needs no tombstones.
   */
  oldest: number
  /**
   * The change sequence of the change after the first `limit` ones in `(after, current]`, across
   * every kind and tombstone, in sequence order; `null` when there are at most `limit`.
   */
  boundary: number | null
  /**
   * The `current` that page 1 of this full read reported, omitted on page 1 and on incremental
   * pulls. When set, `oldest` is checked against it instead of `after`, so a full read finishes
   * even when `after < oldest` as long as `oldest <= fullReadSince`. A value above `current` is
   * too old (the server was restored from an older backup).
   */
  fullReadSince?: number
}

/** What one page covers, or that the cursor cannot be answered. */
export type ChangesPagePlan =
  | { status: "changes"; through: number; more: boolean }
  | { status: "too-old" }

/**
 * Decides the window of one page: `(after, through]`. A page never splits one sequence, so its
 * cursor is exact; the price is that a sequence with more than `limit` changes (one large import)
 * comes on one page, whatever its size. A cursor above `0` and below `oldest` (checked against
 * `fullReadSince` when set, so page 2+ of a full read finishes when `oldest <= fullReadSince`),
 * above `current`, or with `fullReadSince` above `current` (the server was restored from an older
 * backup), is too old.
 *
 * The app then reads every row and tombstone with `after < change_sequence <= through`, in the same
 * snapshot as `current` and `boundary` (a repeatable-read transaction), and answers
 * `{ status: "changes", after, through, current, more, upserts, tombstones }`.
 */
export function planChangesPage(input: ChangesPagePlanInput): ChangesPagePlan {
  const { after, current, oldest, boundary, fullReadSince } = input
  const floor = fullReadSince ?? after
  if (
    (after > 0 && floor < oldest) ||
    after > current ||
    (fullReadSince !== undefined && fullReadSince > current)
  ) {
    return { status: "too-old" }
  }
  if (boundary === null) return { status: "changes", through: current, more: false }
  const through = boundary - 1 > after ? boundary - 1 : boundary
  return { status: "changes", through, more: through < current }
}

/** How the device reads one kind of row. */
export interface ChangesKind<Row> {
  /** Checks a row of the answer; an arktype type fits. Throws when the row does not match. */
  row: { assert(value: unknown): Row }
  /** The row's id, unique within its kind and group. */
  id(row: Row): string
}

/** Every kind an app pulls, by name: the names the server uses in `upserts` and tombstones. */
export type ChangesKinds<Rows> = { readonly [K in keyof Rows]: ChangesKind<Rows[K]> }

/** Rows by kind. */
export type RowsByKind<Rows> = { [K in keyof Rows]: Rows[K][] }

/** One checked page, as the copy applies it. */
export interface ChangesApply<Rows> {
  /** The rows to put, by kind. */
  upserts: RowsByKind<Rows>
  /** Tombstones of the kinds the app knows. */
  tombstones: { kind: keyof Rows & string; id: string }[]
  /** The cursor the copy is complete through once this is applied. */
  through: number
}

/** The device's copy of each group's rows and the sequence they are complete through. */
export interface ChangesCopy<Rows> {
  /** All saved group IDs in any order, including empty groups and copies for other kinds. */
  groupIds?(): Promise<string[]>
  /**
   * The sequence the copy of the group is complete through, or `undefined` when there is none. A
   * copy kept for a different set of kinds counts as none.
   */
  cursor(groupId: string): Promise<number | undefined>
  /** Every row of one kind of the group. Order: a full read's, then rows added since. */
  read<K extends keyof Rows & string>(kind: K, groupId: string): Promise<Rows[K][]>
  /** One row of one kind of the group by id, or `undefined`. Optional: older copies lack it. */
  get?<K extends keyof Rows & string>(
    kind: K,
    groupId: string,
    id: string,
  ): Promise<Rows[K] | undefined>
  /** Removes the tombstoned rows, puts the upserts and stores `through`, all or nothing. */
  apply(groupId: string, change: ChangesApply<Rows>): Promise<void>
  /** Makes the group's copy hold exactly `rows` at `through`, all or nothing. */
  replace(groupId: string, rows: RowsByKind<Rows>, through: number): Promise<void>
  /** Removes the group's copy and cursor, for a group the person may no longer read. */
  drop(groupId: string): Promise<void>
  /** Removes every copy and finishes the instance, for sign-out (`DataCache.finish`). */
  clear(): Promise<void>
}

/** Options of {@link createChangesCopy}. */
export interface ChangesCopyOptions<Rows> {
  /** The database name, for example `offline:user:7:changes`. One database per user. */
  name: string
  /** Every kind the copy holds, with its row check and id. */
  kinds: ChangesKinds<Rows>
  /** The factory to open with. Defaults to `globalThis.indexedDB`. */
  indexedDB?: IDBFactory
}

interface Stored {
  key: string
  value: unknown
}

const CURSORS = "cursors"

interface ActiveGroup {
  write: OutboxLock
  pulls: AbortController
  users: number
}

// Reopened copies share only active work. A drop must not wait for a network request.
const active = new WeakMap<object, Map<string, ActiveGroup>>()
type WithGroup = <T>(id: string, work: (group: ActiveGroup) => Promise<T>) => Promise<T>
const groups = new WeakMap<object, WithGroup>()

/**
 * A {@link ChangesCopy} over IndexedDB (`createDataCache`): one scope per kind and group, and the
 * cursors in a scope of their own, so rows and cursor land in one transaction. A crash can never
 * leave a cursor ahead of its rows.
 */
export function createChangesCopy<Rows>(options: ChangesCopyOptions<Rows>): ChangesCopy<Rows> {
  const kinds = Object.keys(options.kinds) as (keyof Rows & string)[]
  const store = createDataCache<Stored>({
    name: options.name,
    getId: (stored) => stored.key,
    indexedDB: options.indexedDB,
  })
  const scope = (kind: string, groupId: string) => JSON.stringify([kind, groupId])
  const idOf = (kind: keyof Rows, row: unknown) =>
    (options.kinds[kind] as ChangesKind<unknown>).id(row)
  // The cursor is stored with the kinds it covers: a copy kept for other kinds counts as none.
  const sorted = [...kinds].sort()
  const putCursor = (groupId: string, through: number) => ({
    op: "put" as const,
    scope: CURSORS,
    item: { key: groupId, value: { through, kinds: sorted } },
  })

  const withGroup: WithGroup = async (id, work) => {
    const factory = options.indexedDB ?? globalThis.indexedDB ?? globalThis
    const device = active.get(factory) ?? new Map<string, ActiveGroup>()
    active.set(factory, device)
    const key = JSON.stringify([options.name, id])
    const group = device.get(key) ?? {
      write: createPromiseLock(),
      pulls: new AbortController(),
      users: 0,
    }
    device.set(key, group)
    group.users++
    try {
      return await work(group)
    } finally {
      if (--group.users === 0) device.delete(key)
    }
  }

  // The cursor can predate kind tracking or omit scopes left by earlier app versions.
  async function clearRows(groupId: string, replacing = new Set<string>()) {
    const suffix = `,${JSON.stringify(groupId)}]`
    return (await store.scopes()).filter((key) => key.endsWith(suffix) && !replacing.has(key))
      .map((scope) => ({ op: "clear" as const, scope }))
  }

  const copy: ChangesCopy<Rows> = {
    async groupIds() {
      return (await store.read(CURSORS)).map((stored) => stored.key)
    },
    async cursor(groupId) {
      const value = (await store.get(CURSORS, groupId))?.value as
        | { through?: unknown; kinds?: unknown }
        | null
        | undefined
      const held = value?.kinds
      if (typeof value?.through !== "number" || !Array.isArray(held)) return undefined
      const same = held.length === sorted.length &&
        [...held].sort().every((kind, i) => kind === sorted[i])
      return same ? value.through : undefined
    },
    async read(kind, groupId) {
      return (await store.read(scope(kind, groupId))).map((stored) => stored.value) as never
    },
    async get(kind, groupId, id) {
      return (await store.get(scope(kind, groupId), id))?.value as never
    },
    apply(groupId, change) {
      // Tombstones first: a row among the upserts is live, so its tombstone is the older change.
      const ops = [
        ...change.tombstones.map((gone) => ({
          op: "delete" as const,
          scope: scope(gone.kind, groupId),
          id: gone.id,
        })),
        ...kinds.flatMap((kind) =>
          (change.upserts[kind] ?? []).map((row) => ({
            op: "put" as const,
            scope: scope(kind, groupId),
            item: { key: idOf(kind, row), value: row },
          }))
        ),
        putCursor(groupId, change.through),
      ]
      return withGroup(groupId, ({ write }) => write(() => store.batch(ops)))
    },
    replace(groupId, rows, through) {
      const ops = kinds.map((kind) => ({
        op: "replace" as const,
        scope: scope(kind, groupId),
        items: (rows[kind] ?? []).map((row) => ({ key: idOf(kind, row), value: row })),
      }))
      const replacing = new Set(ops.map((op) => op.scope))
      return withGroup(groupId, ({ write }) =>
        write(async () => {
          const clear = await clearRows(groupId, replacing)
          await store.batch([...clear, ...ops, putCursor(groupId, through)])
        }))
    },
    drop(groupId) {
      return withGroup(groupId, (group) => {
        group.pulls.abort()
        group.pulls = new AbortController()
        return group.write(async () => {
          const clear = await clearRows(groupId)
          await store.batch([...clear, { op: "delete", scope: CURSORS, id: groupId }])
        })
      })
    },
    clear: () => store.finish(),
  }
  groups.set(copy, withGroup)
  return copy
}

/** Options of {@link createChangesPull}. */
export interface ChangesPullOptions<Rows> {
  /** Every kind the pull checks the answer's rows with; the same as the copy's. */
  kinds: ChangesKinds<Rows>
  /** The copy the pull applies each page to. */
  copy: ChangesCopy<Rows>
  /**
   * Asks the server for the changes of `groupId` after `after` and resolves with its answer as
   * received, over REST or the socket. A refusal rejects, and reaches the caller of the pull.
   *
   * `read.full` is `true` on every page of a full read (no copy, cursor `0`, after `too-old`, and
   * the one restart after a cut) and `false` on every page of an incremental pull.
   * `read.fullReadSince` is the `current` page 1 of the current full-read attempt reported, omitted
   * on page 1 and on incremental pulls. A server may answer a full read with fewer rows than the
   * group holds (a window of the newest); the copy then holds that as its whole state.
   */
  fetch(
    groupId: string,
    after: number,
    read: { full: boolean; fullReadSince?: number },
  ): Promise<unknown>
  /**
   * Runs one pull at a time, so two pulls never apply pages out of order. Default: one lock for
   * this tab. Tabs that share the copy share a Web Lock (`createWebLock` of `./outbox`).
   */
  lock?: OutboxLock
}

/** What one pull did. */
export interface ChangesPullResult {
  /** `incremental` from the stored cursor, or `full` from `0` (no copy, cursor `0`, or too old). */
  mode: "incremental" | "full"
  /** The cursor the copy is complete through now. */
  cursor: number
  /** Answers read. */
  pages: number
  /** Rows put (in a full read, every row the copy now holds). */
  upserts: number
  /** Tombstones applied. */
  tombstones: number
}

/** A full read restarts once when the server cuts its log meanwhile; a second cut is an error. */
const FULL_READ_ATTEMPTS = 2

/**
 * The client side of the cursor pull: see the module documentation. The returned function pulls
 * one group and resolves when its copy is complete through the group's current sequence. It
 * rejects, leaving the copy as it was after the last page applied, when `fetch` rejects or an answer
 * does not match the wire shape, a row does not match its kind, or a page does not move forward.
 * With {@link createChangesCopy}, dropping a group rejects queued pulls and discards successful
 * late answers with AbortError. A fetch already in flight can still fail, and a write already
 * queued can finish before removal. A fresh pull waits for removal before reading the cursor.
 * This covers handles in this module instance. Coordinate drops separately across tabs and
 * with custom copies.
 */
export function createChangesPull<Rows>(
  options: ChangesPullOptions<Rows>,
): (groupId: string) => Promise<ChangesPullResult> {
  const { copy } = options
  const lock = options.lock ?? createPromiseLock()
  const kinds = Object.keys(options.kinds) as (keyof Rows & string)[]

  async function page(
    groupId: string,
    after: number,
    full: boolean,
    fullReadSince?: number,
  ): Promise<ChangesApply<Rows> & ChangesPage> {
    const read = fullReadSince === undefined ? { full } : { full, fullReadSince }
    const answer = changesAnswerSchema.assert(await options.fetch(groupId, after, read))
    if (answer.status === "too-old") throw new CursorTooOldSignal()
    if (
      answer.after !== after || answer.through < after || answer.through > answer.current ||
      (answer.more && answer.through === after) ||
      (!answer.more && answer.through !== answer.current)
    ) {
      throw new Error(
        `The changes of group ${groupId} after ${after} do not move forward: through ${answer.through}, current ${answer.current}, more ${answer.more}`,
      )
    }
    const upserts = {} as RowsByKind<Rows>
    for (const kind of kinds) {
      const check = options.kinds[kind] as ChangesKind<unknown>
      upserts[kind] = (answer.upserts[kind] ?? []).map((row) => check.row.assert(row)) as never
    }
    // A kind this app does not know (a newer server) is left out, rows and tombstones alike.
    const tombstones = answer.tombstones.filter((gone) =>
      (kinds as string[]).includes(gone.kind)
    ) as ChangesApply<Rows>["tombstones"]
    return { ...answer, upserts, tombstones }
  }

  async function full(
    groupId: string,
    signal?: AbortSignal,
    attempt = 1,
  ): Promise<ChangesPullResult> {
    const rows = new Map(kinds.map((kind) => [kind, new Map<string, unknown>()]))
    let after = 0
    let pages = 0
    let fullReadSince: number | undefined
    try {
      for (;;) {
        signal?.throwIfAborted()
        const next = await page(groupId, after, true, fullReadSince)
        pages++
        if (fullReadSince === undefined) fullReadSince = next.current
        // Tombstones first, as in `apply`: a row among the upserts outlives its tombstone.
        for (const gone of next.tombstones) rows.get(gone.kind)!.delete(gone.id)
        for (const kind of kinds) {
          const id = (options.kinds[kind] as ChangesKind<unknown>).id
          for (const row of next.upserts[kind]) rows.get(kind)!.set(id(row), row)
        }
        after = next.through
        if (!next.more) break
      }
    } catch (error) {
      if (error instanceof CursorTooOldSignal && attempt < FULL_READ_ATTEMPTS) {
        return await full(groupId, signal, attempt + 1)
      }
      if (error instanceof CursorTooOldSignal) {
        throw new Error(`The server answered "too old" to a full read of group ${groupId}`)
      }
      throw error
    }
    const result = {} as RowsByKind<Rows>
    let upserts = 0
    for (const kind of kinds) {
      result[kind] = [...rows.get(kind)!.values()] as never
      upserts += result[kind].length
    }
    signal?.throwIfAborted()
    await copy.replace(groupId, result, after)
    return { mode: "full", cursor: after, pages, upserts, tombstones: 0 }
  }

  async function incremental(
    groupId: string,
    held: number,
    signal?: AbortSignal,
  ): Promise<ChangesPullResult> {
    let after = held
    let pages = 0
    let upserts = 0
    let tombstones = 0
    try {
      for (;;) {
        signal?.throwIfAborted()
        const next = await page(groupId, after, false)
        signal?.throwIfAborted()
        pages++
        await copy.apply(groupId, next)
        upserts += kinds.reduce((sum, kind) => sum + next.upserts[kind].length, 0)
        tombstones += next.tombstones.length
        after = next.through
        if (!next.more) return { mode: "incremental", cursor: after, pages, upserts, tombstones }
      }
    } catch (error) {
      if (error instanceof CursorTooOldSignal) return await full(groupId, signal)
      throw error
    }
  }

  const withGroup = groups.get(copy)
  return (groupId) => {
    const run = (group?: ActiveGroup) => {
      const signal = group?.pulls.signal
      return lock(async () => {
        signal?.throwIfAborted()
        // A copy at cursor 0 holds only rows a write answered with: a page from 0 carries no
        // tombstones, so only a full read drops the rows deleted before it.
        const read = () => copy.cursor(groupId)
        const held = await (group ? group.write(read) : read())
        return held === undefined || held === 0
          ? await full(groupId, signal)
          : await incremental(groupId, held, signal)
      })
    }
    return withGroup ? withGroup(groupId, run) : run()
  }
}

/** Internal: the server answered {@link CursorTooOld}. Never leaves this module. */
class CursorTooOldSignal extends Error {}
