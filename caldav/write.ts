/**
 * Sends an offline queue's writes to a CalDAV server, and reads the server's answers the way the
 * queue needs them: a create is guarded by `If-None-Match: *`, an update and a delete by
 * `If-Match: <etag>`, and every refusal becomes a failure the queue can act on.
 *
 * The result plugs into the outbox of `@spy4x/realtime/outbox`: `send`, `fetchServer` and
 * `classify` are three of its ports. This module does not import the outbox; its types are
 * structurally the same (a compile-time test keeps them so).
 *
 * The writer is the four object calls of a {@link CalDavClient}, so a server uses the client
 * itself and a browser app behind a relay passes an adapter that answers with the same results
 * and error codes.
 *
 * Retrying a create is safe: the object is named after the entity (`<entityId>.ics`), so a repeat
 * after a lost answer finds its own object, known by its UID. It counts as done only when that
 * object holds the same content lines as the text being sent, in any order (Radicale stores the
 * properties reordered). Other text means an edit the queue merged into the waiting create, an
 * edit another device made after the create arrived, or both; nothing tells them apart, so nothing
 * is written and the failure is `version`: the queue fetches the server's copy and the person
 * chooses, with both texts kept.
 *
 * Deleting or editing an entity whose create was never confirmed has no etag to go by. The outbox
 * names the texts that create was sent with (`ownCreates`), so the object is read first: gone means
 * the create never arrived (a delete is done; an update is `not-found`, so the outbox sends the
 * latest text as the create); the same content lines as one of those texts (so the same UID too)
 * means the object is this device's own create, and it is deleted or updated with the etag just
 * read; anything else may be another device's write, or a copy the server stored with other lines,
 * so nothing is written and the failure is `version`.
 *
 * A 401 is not a refusal of the write: the session may need signing in again, so the write stays
 * queued (`unreachable`). A 403 that names a condition (`need-privileges`,
 * `supported-calendar-component`, `valid-calendar-data`) is the server's refusal for good, so it
 * is `rejected` and the writes queued behind it go on.
 *
 * A 403 that names no condition can be either: Stalwart answers one, with no body, to a write into
 * a calendar shared read-only, and a proxy whose session ended answers one too. So after such a
 * 403 the transport asks the writer what this user may do at the address (`getPrivileges`: the
 * calendar for a create, the object for an update or delete). The write is `rejected` only when
 * the server answers with a list that holds no privilege to write (`all`, `write`,
 * `write-content`, `bind`, `unbind`). A question that fails, a server that gives no list, a list
 * that allows writing, or a writer without `getPrivileges` all leave the write queued. The
 * question is asked once per write that met such a 403; a flush stops at the first write that
 * stays queued, so that is at most once per flush. A created entity's
 * id must be a plain file name (see {@link isSafeEntityId}); an update or delete goes to the
 * address `urlOf` gives, whatever the id.
 *
 * `caldav/write` fills the `send`, `fetchServer` and `classify` ports of the outbox in
 * `@spy4x/realtime/outbox`, so a queue of offline edits reaches a CalDAV server without overwriting
 * anyone's change. A create is `PUT` with `If-None-Match: *` to `<entityId>.ics`; an update is `PUT`
 * with `If-Match: <etag>`; a delete is `DELETE` with `If-Match`. Only a create
 * needs the entity id to be a plain file name: an update or delete goes to the address `urlOf` gives.
 * The app supplies the calendar, the object's address, the etag a write is based on, the iCalendar
 * text, and how to turn an object into its entity.
 *
 * A repeat of a create after a lost answer finds its own object, by its UID. When that object holds
 * the same content lines as the text being sent, in any order (Radicale stores the properties
 * reordered), the create is done. When the lines differ, the repeat may carry an edit made since the
 * first try (the outbox merges an edit into a create that is still queued), or another device may have
 * changed the task after the create arrived. Nothing tells the two apart, so nothing is written and
 * the queue sees `version`: the outbox fetches the server's copy, keeps the local text in the entry,
 * and the person chooses.
 *
 * A repeat of an update after a lost answer meets the etag its own first try gave the object, so
 * the server answers 412. The object is read then: when it holds the same content lines as the
 * text being sent, the update is done and nothing is written again. Other text (another device's
 * edit), a copy that cannot be read, no object at all, or a refused read is `version`, as before;
 * a read that does not get through (a lost connection, a timeout, a 5xx) leaves it `unreachable`.
 *
 * An update or delete whose `etagOf` gives no etag sends nothing and answers `version`: the queue then
 * fetches the server's copy and the person chooses, so a change made on another device is never
 * overwritten unseen.
 *
 * A delete or an update finishes without an etag when the task was created on this device and never
 * seen confirmed (the create's answer was lost or never came, then the person deleted or edited the
 * task). The outbox hands such a write the texts the create was sent with, as `ownCreates` on the
 * command, and the transport reads the object first:
 *
 * - The address answers "not found": the create never reached the server. A delete is done, and
 *   no request that changes the server is sent. An update is `not-found`, and the outbox then sends
 *   the latest text as the create.
 * - The update's own text is already there (a repeat after the update's answer was lost): the
 *   update is done and nothing is written again.
 * - The object has the content lines of one of those texts, in any order, and so its UID too: it is
 *   this device's own create. It is deleted or updated with the etag just read, so a change another
 *   device makes between the read and the write is refused by the server and becomes `version`
 *   (an update first reads again, as after any 412).
 * - Anything else (another device edited the task, or another object sits at the address): nothing
 *   is written and the queue sees `version`, as for any write without an etag.
 *
 * The outbox lists the texts of the sends it still remembers: a task edited more than 20 times
 * while its create waited has lost the oldest ones. A text that is missing from the list can only
 * turn "mine" into "not mine", which is the conflict card of before.
 *
 * The comparison is the one a repeated create uses, and it answers "not mine" whenever the server
 * stores other lines than it was sent. Radicale adds a `VTIMEZONE` to a task whose date has a `TZID`,
 * and both Radicale and Stalwart rewrite a lower-case property name in capitals; such a task costs
 * the person one tap on the conflict, and is never deleted unseen. `etagOf` must answer no etag for
 * this delete, which it does when the app only knows etags the server gave it. `toIcs` must give the
 * same text for the same payload each time it is called: a text that changes between calls (a fresh
 * `DTSTAMP`, say) never matches what was sent.
 *
 * The calendar address may be path-only (`/dav/cal/me/tasks/`) for a browser app behind a relay:
 * `objectUrl` then returns a path, and the writer receives paths only. An address that dot segments,
 * backslashes or encoded dots would turn into another host or a `//` prefix throws a `RangeError`.
 *
 * | Server answer                                                                       | The queue sees                                 |
 * | ----------------------------------------------------------------------------------- | ---------------------------------------------- |
 * | 412 on an update or delete                                                          | `version`; the outbox then calls `fetchServer` |
 * | 412 on a create, when the follow-up read finds no object (it was deleted meanwhile) | `already-exists`                               |
 * | 404 or 410 on an update                                                             | `not-found`                                    |
 * | 404 or 410 on a delete                                                              | success                                        |
 * | network error, timeout, 5xx, 401, 408, 429                                          | `unreachable`: keep the entry, retry later     |
 * | a 403 without a `DAV:error` condition, and the server lists no privilege to write   | `rejected`: the writes behind it are sent      |
 * | a 403 without a `DAV:error` condition, and anything else (see below)                | `unreachable`: keep the entry, retry later     |
 * | a 403 with a `DAV:error` condition (no privilege, data the calendar does not take)  | `rejected`: the writes behind it are sent      |
 * | other 4xx (not 401, 403, 408, 429), a bad entity id on a create                     | `rejected`, with the message                   |
 * | 412 on a create, and the object there has the same UID and the same content lines   | success, nothing written                       |
 * | 412 on a create, and the object there has the same UID and other content            | `version`, nothing written                     |
 * | 412 on a create, and the object there has another UID (or none)                     | `rejected`: no "Keep mine" can overwrite it    |
 * | an update or delete with no etag known (`etagOf`)                                   | `version`, no request sent                     |
 * | a delete with `ownCreates` and no etag: the read answers 404 or 410                 | success, nothing sent that changes the server  |
 * | a delete with `ownCreates` and no etag: the object is one of the texts sent         | deleted with the etag just read                |
 * | a delete with `ownCreates` and no etag: the object is anything else                 | `version`, nothing deleted                     |
 * | cross-origin redirect, 303 on a write, or redirect to HTML | `unreachable` |
 *
 * An update with `ownCreates` and no etag is read the same way. A read that answers 404 or 410 is
 * `not-found`, so the outbox sends the text as a create; an object that is one of the texts sent
 * is updated with the etag just read; an object that already holds this update's text is success,
 * nothing written; anything else is `version`, nothing written.
 *
 * A 412 on an update is `version` only after the read described above: an object with the same
 * content lines settles the update, and a read that does not get through is `unreachable`.
 *
 * A 403 that names no condition does not say who refused. Stalwart 0.16 answers one, with no body
 * and no header but `Date`, to a write into a calendar shared read-only; a proxy or a single sign-on
 * whose session ended answers a 403 as well. So after such a 403 the transport asks the server what
 * this user may do at that address, with the writer's `getPrivileges` (one `PROPFIND` of depth 0 for
 * `current-user-privilege-set`, on the calendar for a create and on the object for an update or
 * delete):
 *
 * - The server lists the user's privileges, and none of them allows writing (`all`, `write`,
 *   `write-content`, `bind`, `unbind`): the refusal is final. The queue sees `rejected`, the person
 *   sees the conflict, and the writes behind it are sent.
 * - Anything else leaves the write queued as `unreachable`: the question fails (the proxy answers it
 *   with a 403 or a sign-in page too, or the network is gone), the server gives no such list, the
 *   list allows writing, or the writer has no `getPrivileges`.
 *
 * The question is asked once for each write that met such a 403, never on a timer. A flush stops at
 * the first write that stays queued, so a signed-out session costs one question per flush; a final
 * refusal takes the write out of the queue, so it is never asked about again. A relay adapter must
 * pass on the 403 (as `Forbidden`, or as `Server` with `status: 403`) and implement `getPrivileges`
 * for this to work; without them the write stays queued as before. A 507 (the account is out of
 * space) stays `unreachable` like every 5xx: no question tells a full account from a proxy that is
 * out of space, and the write succeeds once room is made.
 *
 * A redirect to another origin (`CrossOriginRedirect`), a same-origin `303` on a write, or a
 * same-origin redirect to an HTML sign-in page also stays `unreachable`, so a single sign-on
 * proxy that redirects writes to its login page does not drop queued edits or deletes. Trade-off:
 * if the CalDAV server itself moved permanently to another origin, the queue stays blocked until
 * the app shows the error.
 *
 * ```ts
 * import { createCalDavClient } from "@spy4x/caldav"
 * import { createOutbox, type OutboxLock, type OutboxStore } from "@spy4x/realtime/outbox"
 *
 * interface Task { id: string; title: string; version: number }
 * type TaskPatch = Partial<Task>
 * declare const serverUrl: string, auth: { username: string; password: string }
 * declare const options: Omit<CalDavWriteOptions<TaskPatch, Task>, "writer"> // the app's mapping
 * declare const store: OutboxStore<TaskPatch, Task>, lock: OutboxLock
 *
 * const writer = createCalDavClient({ serverUrl, auth }) // or an adapter with the same results
 * const transport = createCalDavWriteTransport({ writer, ...options })
 * const outbox = createOutbox({ store, ...transport, lock, canSend: () => navigator.onLine })
 * ```
 *
 * @module
 */

import {
  type CalDavClient,
  type CalDavError,
  CalDavErrorCode,
  type CalDavObject,
} from "./client.ts"
import { isSafeEntityId } from "./_entity-id.ts"
import { childUrl } from "./url.ts"
import { getProperty, type IcalComponent, parseIcal } from "@spy4x/time/ical"

export { isSafeEntityId }

/** The object calls a write transport needs. A {@link CalDavClient} satisfies it. */
export type CalDavWriter = Pick<
  CalDavClient,
  "createObject" | "updateObject" | "deleteObject" | "getObject" | "getPrivileges"
>

/** What the queue sends for one entry. Same shape as the outbox's `OutboxCommand`. */
export interface CalDavWriteCommand<P> {
  /** Whether the write makes, changes or removes the object. */
  kind: "create" | "update" | "delete"
  /** The app's id of the entity the object holds. */
  entityId: string
  /** The app's data for the write. */
  payload: P
  /** The version the write is based on; `0` for a create. */
  baseVersion: number
  /**
   * Only on a delete or an update of an entity that was created on this device and never
   * confirmed by the server: the payloads that create was sent with, as far as the outbox
   * remembers them (it forgets sends older than its last 20 steps). The outbox fills it. With it,
   * a write that has no etag can still finish when the server holds this device's own create; a
   * text missing from it only leads to the conflict such a write raised before.
   */
  ownCreates?: P[]
}

/**
 * How the queue reads a failed send. Same shape as the outbox's `SendFailure`:
 * `unreachable` keeps the entry and retries later; `version` means the object changed on the
 * server; `not-found` means it is gone; `already-exists` means a create found its address taken;
 * `rejected` is a refusal for good.
 */
export type CalDavSendFailure =
  | { kind: "unreachable" }
  | { kind: "version" }
  | { kind: "not-found" }
  | { kind: "already-exists" }
  | { kind: "rejected"; message: string }

/** The error {@link CalDavWriteTransport.send} throws; carries what the server answered. */
export class CalDavWriteError extends Error {
  /** Makes the error from how the queue reads the failure and the client's own error. */
  constructor(readonly failure: CalDavSendFailure, readonly caused: CalDavError) {
    super(caused.message)
    this.name = "CalDavWriteError"
  }
}

/** What an app supplies to turn a queue entry into a CalDAV request. */
export interface CalDavWriteOptions<P, S> {
  /** What sends the requests: a CalDAV client, or a relay adapter with the same results. */
  writer: CalDavWriter
  /**
   * The calendar a new object goes into. May be path-only (`/dav/cal/me/tasks/`) when the writer
   * is a relay adapter; the addresses given to the writer then stay path-only.
   */
  calendarUrl(command: CalDavWriteCommand<P>): string
  /**
   * The address of an entity's object. For an entity created on this device it is
   * `objectUrl(calendarUrl, entityId)`; for one read from the server, the address the server gave.
   */
  urlOf(entityId: string): string
  /**
   * The etag the write is based on, from the app's copy of the server's state at
   * `command.baseVersion`. Without one nothing is sent: the write is a `version` conflict, so the
   * queue fetches the server's copy and the person chooses, and nothing is overwritten unseen.
   * The one exception is a delete or an update that carries `ownCreates`: answer no etag for it,
   * and the object is deleted or updated when it is still this device's own create.
   */
  etagOf(command: CalDavWriteCommand<P>): string | null | undefined
  /** The iCalendar text of a create or an update. */
  toIcs(command: CalDavWriteCommand<P>): string
  /** The app's entity for an object the server holds. Its `version` must move with the etag. */
  toEntity(object: CalDavObject, entityId: string): S
}

/** The three outbox ports this module fills. */
export interface CalDavWriteTransport<P, S> {
  /**
   * Sends one command. Throws {@link CalDavWriteError}. A delete of a missing object succeeds,
   * also when the object is missing because the create never reached the server.
   */
  send(command: CalDavWriteCommand<P>, idempotencyKey: string): Promise<S | undefined>
  /** The server's object as it is now, or `null` when it is gone. Rejects when unreachable. */
  fetchServer(entityId: string): Promise<S | null>
  /** Reads what `send` threw; anything else is an unknown outcome, so `unreachable`. */
  classify(error: unknown): CalDavSendFailure
}

/** Every iCalendar component in a tree, the root first. */
function componentsOf(root: IcalComponent): IcalComponent[] {
  return [root, ...root.components.flatMap(componentsOf)]
}

/** The UID of an iCalendar text (parameters ignored), or `null` when it has none or is unreadable. */
function uidOf(ics: string): string | null {
  const parsed = parseIcal(ics)
  if (!parsed.success) return null
  for (const component of componentsOf(parsed.output)) {
    const uid = getProperty(component, "UID")
    if (uid) return uid.value.trim()
  }
  return null
}

/** The content lines of an iCalendar text as comparable keys, sorted; `null` when unreadable. */
function contentKeys(ics: string): string[] | null {
  const parsed = parseIcal(ics)
  if (!parsed.success) return null
  return componentsOf(parsed.output).flatMap((component) => [
    `BEGIN:${component.name}`,
    `END:${component.name}`,
    ...component.properties.map(({ name, params, value }) => JSON.stringify([name, params, value])),
  ]).sort()
}

/**
 * Whether two iCalendar texts hold the same components and content lines, in any order. An
 * unreadable text matches nothing.
 */
function sameLines(a: string, b: string): boolean {
  const left = contentKeys(a)
  const right = contentKeys(b)
  return left !== null && right !== null && left.length === right.length &&
    left.every((key, index) => key === right[index])
}

const PLACEHOLDER = "http://path.invalid"

/** The address {@link createCalDavWriteTransport} gives a created entity's object. */
export function objectUrl(calendarUrl: string | URL, entityId: string): string {
  // A path-only address (`/dav/cal/me/tasks/`) stays path-only, for apps whose server relay owns
  // the origin. The address is resolved against a placeholder origin to normalise dot segments,
  // backslashes and percent-encoded dots; anything that leaves the placeholder host or turns into a
  // `//` prefix (a protocol-relative address) is refused. `//host/...` itself is not a path and is
  // handled as before.
  if (typeof calendarUrl === "string" && /^\/(?!\/)/.test(calendarUrl)) {
    const base = new URL(calendarUrl, PLACEHOLDER)
    const child = childUrl(base, `${entityId}.ics`)
    const origin = new URL(PLACEHOLDER).origin
    if (base.origin !== origin || child.origin !== origin || child.pathname.startsWith("//")) {
      throw new RangeError("the calendar address is not a plain path")
    }
    return child.pathname
  }
  return childUrl(calendarUrl, `${entityId}.ics`).href
}

/** Reads a failed CalDAV call as the queue needs it. See the table in this module's doc. */
export function classifyCalDavError(error: CalDavError): CalDavSendFailure {
  switch (error.code) {
    case CalDavErrorCode.Conflict:
      return { kind: "version" }
    case CalDavErrorCode.NotFound:
      return { kind: "not-found" }
    case CalDavErrorCode.AlreadyExists:
      return { kind: "already-exists" }
    case CalDavErrorCode.Forbidden:
      // A 403 that names a condition is a refusal no retry changes (RFC 4791 answers a missing
      // privilege or unacceptable data this way); kept as `unreachable` it would block the queue.
      // One that names nothing may come from a proxy; `send` asks the server before it gives up.
      return error.condition === undefined
        ? { kind: "unreachable" }
        : { kind: "rejected", message: error.message }
    // The session may need signing in again; the write waits and nothing is lost.
    case CalDavErrorCode.Unauthorized:
    case CalDavErrorCode.Network:
    case CalDavErrorCode.Timeout:
    case CalDavErrorCode.TooManyRedirects:
    case CalDavErrorCode.CrossOriginRedirect:
      return { kind: "unreachable" }
    case CalDavErrorCode.Server: {
      // 401, 408, 429 and a 403 without a condition ask for a later try; any other 4xx is a
      // refusal, a 5xx a busy server.
      const status = error.status
      const refused = status !== undefined && status >= 400 && status < 500 &&
        status !== 401 && status !== 408 && status !== 429 &&
        (status !== 403 || error.condition !== undefined)
      return refused ? { kind: "rejected", message: error.message } : { kind: "unreachable" }
    }
    default:
      return { kind: "rejected", message: error.message }
  }
}

/** The privileges of which one is needed to add, change or delete an object (RFC 3744 §3). */
const WRITE_PRIVILEGES = new Set(["all", "write", "write-content", "bind", "unbind"])

/** A 403 that names no `DAV:error` condition, as the client or a relay adapter reports it. */
function isBareForbidden(error: CalDavError): boolean {
  if (error.condition !== undefined) return false
  return error.code === CalDavErrorCode.Forbidden ||
    (error.code === CalDavErrorCode.Server && error.status === 403)
}

/** The entity for a write that succeeded; the etag is read back when the server sent none. */
async function settled<P, S>(
  options: CalDavWriteOptions<P, S>,
  url: string,
  etag: string | null,
  ics: string,
  entityId: string,
): Promise<S> {
  let object: CalDavObject = { url, etag, data: ics }
  if (etag === null) {
    // The write is done: a failed read-back must not make the queue repeat it.
    const read = await options.writer.getObject(url)
    if (read.success) object = read.output
  }
  return options.toEntity(object, entityId)
}

/**
 * The error for a write the server refused. A 403 without a condition does not say who refused:
 * the server for good, or a proxy whose session ended. So the server is asked what this user may
 * do at `url`. Only an answer that lists no write privilege makes the refusal final; a failed
 * question, a server that does not say, or a user who may write leaves the write queued.
 */
async function refused(
  writer: CalDavWriter,
  error: CalDavError,
  url: string,
): Promise<CalDavWriteError> {
  if (isBareForbidden(error) && writer.getPrivileges) {
    const asked = await writer.getPrivileges(url)
    const held = asked.success ? asked.output : null
    if (held !== null && !held.some((privilege) => WRITE_PRIVILEGES.has(privilege))) {
      return new CalDavWriteError({
        kind: "rejected",
        message: "This account may read this calendar but not change it.",
      }, error)
    }
  }
  return new CalDavWriteError(classifyCalDavError(error), error)
}

/** Sends a create; see {@link CalDavWriteTransport.send}. */
async function sendCreate<P, S>(
  options: CalDavWriteOptions<P, S>,
  command: CalDavWriteCommand<P>,
): Promise<S> {
  const { writer } = options
  // Only a create turns the id into a file name; an update or delete goes to `urlOf`.
  if (!isSafeEntityId(command.entityId)) {
    const error: CalDavError = {
      code: CalDavErrorCode.InvalidArgument,
      message: "the entity id is not a plain file name",
    }
    throw new CalDavWriteError(classifyCalDavError(error), error)
  }
  const ics = options.toIcs(command)
  const calendar = options.calendarUrl(command)
  const name = `${command.entityId}.ics`
  // Checked before any request: an address that is not a plain path (or not a URL) is a
  // refusal for good, never `unreachable`, which would keep the queue retrying in silence.
  let objectAddress: string
  try {
    objectAddress = objectUrl(calendar, command.entityId)
  } catch {
    const error: CalDavError = {
      code: CalDavErrorCode.InvalidArgument,
      message: "The calendar address is not valid, so this item cannot be saved.",
    }
    throw new CalDavWriteError(classifyCalDavError(error), error)
  }
  const created = await writer.createObject(calendar, ics, { name })
  if (created.success) {
    return await settled(options, created.output.url, created.output.etag, ics, command.entityId)
  }
  if (created.error.code === CalDavErrorCode.AlreadyExists) {
    // A repeat of a create whose answer was lost finds its own object, known by its UID.
    const existing = await writer.getObject(objectAddress)
    if (existing.success) {
      const uid = uidOf(ics)
      const theirUid = uidOf(existing.output.data)
      if (uid !== null && uid === theirUid) {
        // Only the same content means the create arrived as it is now.
        if (sameLines(existing.output.data, ics)) {
          return options.toEntity(existing.output, command.entityId)
        }
        // The texts differ: an edit made here since the first try, one made on another
        // device since the create arrived, or both. No etag says which, so nothing is
        // written: the queue fetches the server's copy and the person chooses.
        const error: CalDavError = {
          code: CalDavErrorCode.Conflict,
          message: "This item is already on the server with other text.",
        }
        throw new CalDavWriteError(classifyCalDavError(error), error)
      }
      // Another task holds the name. `already-exists` would let the outbox offer "Keep
      // mine" as an update with the etag of that task, overwriting it; a refusal cannot be
      // turned into one. A fresh file name is not used: a repeat after a lost answer
      // would take the name again and leave a duplicate. A copy that cannot be parsed is
      // refused the same way, but its message says the copy could not be read; one that
      // parses without a UID is another object, like one with another UID.
      const error: CalDavError = {
        code: CalDavErrorCode.InvalidArgument,
        message: !parseIcal(existing.output.data).success
          ? "This task cannot be saved: the server's copy at its file name cannot be read."
          : "This task cannot be saved: its file name is already used by a different task.",
      }
      throw new CalDavWriteError(classifyCalDavError(error), error)
    } else if (existing.error.code !== CalDavErrorCode.NotFound) {
      // The answer is unknown, not a taken address: try again later.
      throw new CalDavWriteError(classifyCalDavError(existing.error), existing.error)
    }
  }
  throw await refused(writer, created.error, calendar)
}

/** Builds the `send`, `fetchServer` and `classify` ports of an outbox over CalDAV. */
export function createCalDavWriteTransport<P, S>(
  options: CalDavWriteOptions<P, S>,
): CalDavWriteTransport<P, S> {
  const { writer } = options

  return {
    async send(command) {
      if (command.kind === "create") return await sendCreate(options, command)
      const url = options.urlOf(command.entityId)
      let etag = options.etagOf(command)
      if (!etag && command.ownCreates?.length) {
        // The create was never confirmed, so no etag is known; the server's copy says what to do.
        const existing = await writer.getObject(url)
        if (!existing.success) {
          // The create never arrived: a delete is done, and nothing was changed on the server. An
          // update fails as `not-found`, so the outbox sends its latest text as the create.
          if (command.kind === "delete" && existing.error.code === CalDavErrorCode.NotFound) {
            return undefined
          }
          throw new CalDavWriteError(classifyCalDavError(existing.error), existing.error)
        }
        const theirs = existing.output
        // A repeat of an update whose answer was lost: the server already holds this text.
        if (command.kind === "update" && sameLines(theirs.data, options.toIcs(command))) {
          return options.toEntity(theirs, command.entityId)
        }
        // The same content lines include the same UID line.
        const own = command.ownCreates.some((payload) =>
          sameLines(
            options.toIcs({ ...command, kind: "create", payload, baseVersion: 0 }),
            theirs.data,
          )
        )
        // Only the copy just read counts, and it is deleted with its own etag: a change made
        // between this read and the delete is refused by the server (`If-Match`). A copy that is
        // not this device's create, or that came without an etag, falls through to the conflict.
        if (own) etag = theirs.etag
      }
      if (!etag) {
        // Nothing says which version of the object the person edited. Writing with an etag read
        // now would overwrite what another device changed since, so no request goes out: the
        // queue sees a version conflict, fetches the server's copy and lets the person choose.
        const error: CalDavError = {
          code: CalDavErrorCode.Conflict,
          message: "This item may have changed on the server, and the app cannot tell how.",
        }
        throw new CalDavWriteError(classifyCalDavError(error), error)
      }
      if (command.kind === "delete") {
        const deleted = await writer.deleteObject(url, etag)
        // Already gone is the state the person asked for.
        if (!deleted.success && deleted.error.code !== CalDavErrorCode.NotFound) {
          throw await refused(writer, deleted.error, url)
        }
        return undefined
      }
      const ics = options.toIcs(command)
      const updated = await writer.updateObject(url, ics, etag)
      if (!updated.success) {
        if (updated.error.code === CalDavErrorCode.Conflict) {
          // A repeat of an update whose answer was lost meets its own write's new etag. Only the
          // same content means the server holds this edit; other text is another device's edit.
          const existing = await writer.getObject(url)
          if (existing.success) {
            if (sameLines(existing.output.data, ics)) {
              return options.toEntity(existing.output, command.entityId)
            }
          } else {
            // A read that did not get through says nothing: try again later. A refused read, or
            // no object, leaves the 412 as it is.
            const failure = classifyCalDavError(existing.error)
            if (failure.kind === "unreachable") throw new CalDavWriteError(failure, existing.error)
          }
        }
        throw await refused(writer, updated.error, url)
      }
      return await settled(options, updated.output.url, updated.output.etag, ics, command.entityId)
    },

    async fetchServer(entityId) {
      const read = await writer.getObject(options.urlOf(entityId))
      if (read.success) return options.toEntity(read.output, entityId)
      if (read.error.code === CalDavErrorCode.NotFound) return null
      throw new CalDavWriteError(classifyCalDavError(read.error), read.error)
    },

    classify(error) {
      return error instanceof CalDavWriteError ? error.failure : { kind: "unreachable" }
    },
  }
}
