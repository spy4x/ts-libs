/** Types of the CalDAV client: options, results, errors and the client interface. @module */

/** Why a call failed. A code is stable; the message is for logs. */
export enum CalDavErrorCode {
  /**
   * The object changed on the server since it was read: an `If-Match` precondition failed (412)
   * on an update or delete. Fetch the object again, re-apply the edit and retry.
   */
  Conflict = 1,
  /** The address names nothing (404 or 410), or the server lacks a resource discovery needs. */
  NotFound,
  /** The server refused the credentials (401). */
  Unauthorized,
  /** The credentials are valid but the server forbids this (403). */
  Forbidden,
  /** The server redirected to another origin; `error.target` names it and nothing was sent. */
  CrossOriginRedirect,
  /** A URL argument, or an href the server sent, is not on the server's origin. Nothing was sent. */
  OutsideServer,
  /** A new object's address is already taken: the `If-None-Match: *` precondition failed. */
  AlreadyExists,
  /**
   * The server refused the write because another object of the calendar has the same UID, or
   * because the write changes the object's UID (RFC 4791 `no-uid-conflict`). Retrying will not help.
   */
  UidConflict,
  /** The call was refused before any request: a missing etag, an empty body, a bad header value. */
  InvalidArgument,
  /** The response is larger than `maxResponseBytes`, or the server refused a request as too large. */
  TooLarge,
  /** The response is not the WebDAV or CalDAV shape the call expects. */
  Malformed,
  /** The request did not reach the server, or the connection broke. */
  Network,
  /** The call took longer than `timeoutMs`. */
  Timeout,
  /** More same-origin redirects than `maxRedirects`. */
  TooManyRedirects,
  /** Any other unexpected status, such as a 5xx; `error.status` has it. */
  Server,
}

/** A failed call: the code to branch on, a message for logs and, when there was one, the status. */
export interface CalDavError {
  /** What went wrong; branch on this, never on `message`. */
  code: CalDavErrorCode
  /** A human-readable description, for logs. */
  message: string
  /** The HTTP status that caused the failure, when a response caused it. */
  status?: number
  /** The redirect target of a {@link CalDavErrorCode.CrossOriginRedirect}, never requested. */
  target?: string
  /** The condition a `DAV:error` body named, such as `valid-calendar-data`. */
  condition?: string
}

/** The outcome of a call: the value, or why it failed. */
export type CalDavResult<T> =
  | { success: true; output: T; error: null }
  | { success: false; output: null; error: CalDavError }

/** Options of {@link createCalDavClient}. */
export interface CalDavClientOptions {
  /**
   * Where the server is: the bare host (`https://dav.example.com`) or a CalDAV address on it
   * (`https://dav.example.com/dav/cal/`). Its origin is the only one that receives credentials.
   * An `http:` address is refused unless {@link CalDavClientOptions.allowHttp} is `true`.
   *
   * An app that takes this address from a user checks it first with `validatePublicUrl` from
   * `@spy4x/net/url-policy`: the client sends requests to any host, a private or loopback one too.
   */
  serverUrl: string | URL
  /**
   * When `true`, an `http:` `serverUrl` is accepted and the password travels unencrypted. Set it
   * only when nobody else can read the path to the server, such as a container network or
   * `localhost`. Default: `false`.
   */
  allowHttp?: boolean
  /** HTTP Basic credentials. The username may not contain `:` (RFC 7617). */
  auth: { username: string; password: string }
  /** The `fetch` to use. Default: the global `fetch`. */
  fetch?: typeof fetch
  /** Largest response body read, in bytes. Default: 10 MiB. */
  maxResponseBytes?: number
  /** Time budget of one whole call, redirects and body reads included, in ms. Default: 30 000. */
  timeoutMs?: number
  /** Same-origin redirects followed per request. Default: 5. */
  maxRedirects?: number
}

/** Where the user's calendars live, found by {@link CalDavClient.discover}. */
export interface CalDavDiscovery {
  /** The user's principal URL. */
  principalUrl: string
  /** Each calendar home of the user: pass one to `listCalendars` or `makeCalendar`. */
  homeUrls: string[]
}

/** A calendar collection. */
export interface CalDavCalendar {
  /** Absolute URL, with the server's percent-encoding kept. */
  url: string
  /** The display name, or the decoded last path segment when the server sends none. */
  displayName: string
  /**
   * Component names the calendar accepts, such as `["VTODO"]`. Empty when the server does not say,
   * which per RFC 4791 means it accepts any.
   */
  components: string[]
  /** Apple's `calendar-color`, such as `#3366FFFF`, when set. */
  color?: string
  /** The CalendarServer `getctag`: unchanged ctag, unchanged calendar. */
  ctag?: string
  /** The WebDAV `sync-token` (RFC 6578): unchanged token, unchanged calendar. */
  syncToken?: string
  /**
   * Set only on a calendar subscription, listed with `subscriptions: true`: a read-only copy of an
   * external iCalendar feed. Read its events with {@link CalDavClient.readSubscription}; the
   * object calls (`listObjects`, `getObjects`) find nothing in it on Nextcloud.
   */
  subscribed?: true
}

/** One calendar object resource: an iCalendar document and the etag it was read with. */
export interface CalDavObject {
  /** Absolute URL, with the server's percent-encoding kept. Never derived from the UID. */
  url: string
  /**
   * The etag exactly as the server sent it (quotes and `W/` included). `null` when it sent none, or
   * sent something other than one quoted entity tag (`*`, a list, an unquoted value).
   */
  etag: string | null
  /** The iCalendar text as received. */
  data: string
}

/** The outcome of a write: where the object is and its new etag. */
export interface CalDavWrite {
  /** The object's URL. */
  url: string
  /** The new etag, or `null` when the server did not send one (RFC 4791 §5.3.4). Read it again. */
  etag: string | null
}

/** Options every method of {@link CalDavClient} takes. */
export interface CallOptions {
  /**
   * Ends this call early. The client's `timeoutMs` still applies; whichever comes first ends the
   * call. When this signal aborts, before or during the call, the call rejects with its reason
   * instead of returning a result; the client's own timeout still returns `Timeout`.
   */
  signal?: AbortSignal
}

/** Options of {@link CalDavClient.listObjects}. */
export interface ListObjectsOptions extends CallOptions {
  /** The component to list, such as `VTODO` or `VEVENT`. */
  component: string
  /** Only objects overlapping this range. */
  timeRange?: { start?: Date; end?: Date }
  /**
   * For `VTODO` only: also list completed tasks, those with a `COMPLETED` property. Default:
   * `false`, so only open tasks are listed; a task store keeps completed tasks forever.
   */
  includeCompleted?: boolean
}

/** The outcome of {@link CalDavClient.getObjects}. */
export interface CalDavMultiget {
  /** The objects the server returned. */
  objects: CalDavObject[]
  /** Requested URLs the server reported as missing. */
  missing: string[]
}

/** Properties of a new calendar. */
export interface NewCalendar {
  /** The name a calendar app shows for it. */
  displayName: string
  /** Component names it accepts, such as `["VTODO"]`. */
  components: string[]
  /** A CSS colour such as `#3366ff`. */
  color?: string
}

/** Options of {@link CalDavClient.createObject}. */
export interface CreateObjectOptions extends CallOptions {
  /**
   * The object's file name, such as `<uuid>.ics`: letters, digits, `.`, `_`, `~` and `-` only,
   * else the call fails with `InvalidArgument`. Never the display name. Default: a fresh UUID.
   */
  name?: string
}

/** Options of {@link CalDavClient.listCalendars}. */
export interface ListCalendarsOptions extends CallOptions {
  /**
   * Also list calendar subscriptions: collections whose `resourcetype` is
   * `{http://calendarserver.org/ns/}subscribed`, as Nextcloud and other sabre/dav servers and
   * Apple's CalendarServer report a subscribed iCalendar feed. Each carries `subscribed: true`.
   * Default: `false`, so only calendar collections are listed.
   */
  subscriptions?: boolean
}

/**
 * One event of a calendar subscription, as {@link CalDavClient.readSubscription} returns it: every
 * component of the feed with this UID (the master and its `RECURRENCE-ID` overrides) in one
 * `VCALENDAR`, with the `VTIMEZONE`s they name. Read-only: there is nothing on the server to write
 * it back to.
 */
export interface CalDavSubscriptionEvent {
  /**
   * The subscription's URL with the percent-encoded UID as its fragment:
   * `<calendar URL>#<encodeURIComponent(uid)>`. It identifies the event inside the feed and stays
   * the same across reads while the feed keeps the UID, so a consumer can find the event again by
   * it. It is no address of a resource: a fragment never reaches the server, and `createObject`,
   * `updateObject`, `deleteObject`, `updateCalendar` and `deleteCalendar` refuse a URL that
   * carries one.
   */
  url: string
  /** The `UID` of the event, as written in the feed. */
  uid: string
  /** Always `null`: the feed has no per-event etag, and no write can use one. */
  etag: null
  /** A `VCALENDAR` holding this UID's components and the time zones they reference. */
  data: string
}

/**
 * A CalDAV client bound to one server and one user. See {@link createCalDavClient}. Every method
 * takes {@link CallOptions} last, so a caller can end one call early with its own `signal`.
 */
export interface CalDavClient {
  /** Find the principal and calendar homes: `.well-known/caldav`, the server URL, then the principal. */
  discover(options?: CallOptions): Promise<CalDavResult<CalDavDiscovery>>
  /**
   * The calendar collections directly under a calendar home, and its calendar subscriptions when
   * `options.subscriptions` is `true`.
   */
  listCalendars(
    homeUrl: string | URL,
    options?: ListCalendarsOptions,
  ): Promise<CalDavResult<CalDavCalendar[]>>
  /**
   * The objects of a calendar matching a `calendar-query`. Fails, instead of leaving the object
   * out, when the server reports one with an error other than 404 or 410.
   */
  listObjects(
    calendarUrl: string | URL,
    options: ListObjectsOptions,
  ): Promise<CalDavResult<CalDavObject[]>>
  /** Several objects of one calendar in one `calendar-multiget`. */
  getObjects(
    calendarUrl: string | URL,
    urls: (string | URL)[],
    options?: CallOptions,
  ): Promise<CalDavResult<CalDavMultiget>>
  /** One object. */
  getObject(url: string | URL, options?: CallOptions): Promise<CalDavResult<CalDavObject>>
  /**
   * Add an object under a new random name, or under `options.name` when given; fails with
   * `AlreadyExists` rather than overwrite. A caller that may repeat the call (an offline queue)
   * passes a stable name, so a repeat cannot create a second object.
   */
  createObject(
    calendarUrl: string | URL,
    ics: string,
    options?: CreateObjectOptions,
  ): Promise<CalDavResult<CalDavWrite>>
  /** Replace an object if it still has `etag`; a stale etag fails with `Conflict`. */
  updateObject(
    url: string | URL,
    ics: string,
    etag: string,
    options?: CallOptions,
  ): Promise<CalDavResult<CalDavWrite>>
  /** Delete an object if it still has `etag`; a stale etag fails with `Conflict`. */
  deleteObject(url: string | URL, etag: string, options?: CallOptions): Promise<CalDavResult<null>>
  /** Create a calendar under a calendar home, named by a random UUID. */
  makeCalendar(
    homeUrl: string | URL,
    calendar: NewCalendar,
    options?: CallOptions,
  ): Promise<CalDavResult<{ url: string }>>
  /** Change a calendar's display name or colour. */
  updateCalendar(
    url: string | URL,
    changes: { displayName?: string; color?: string },
    options?: CallOptions,
  ): Promise<CalDavResult<null>>
  /** Delete a calendar and everything in it. Refuses anything that is not a calendar collection. */
  deleteCalendar(url: string | URL, options?: CallOptions): Promise<CalDavResult<null>>
  /**
   * What the signed-in user may do with a calendar or an object: the names of the `DAV:`
   * privileges in its `current-user-privilege-set` (RFC 3744), such as `read`, `write`,
   * `write-content`, `bind` and `unbind`. `null` when the server does not give the property. One
   * `PROPFIND` of depth 0. The client {@link createCalDavClient} returns always has it; it is
   * optional so that a hand-written stand-in for the client stays valid.
   */
  getPrivileges?(url: string | URL, options?: CallOptions): Promise<CalDavResult<string[] | null>>
  /**
   * The events of a calendar subscription, one entry per UID. A sabre/dav server such as Nextcloud
   * answers `PROPFIND` and `REPORT` on a subscription with no objects, so this reads the whole feed
   * with one `GET <calendar>?export` and splits it. A component without a `UID` is left out; an
   * answer that is not one iCalendar `VCALENDAR` fails with `Malformed`. Fails with `TooLarge`
   * when the entries together would pass four times `maxResponseBytes`, since each entry repeats
   * the time zones it references. Never fetches the feed's own source URL. Optional for the same
   * reason as `getPrivileges`.
   */
  readSubscription?(
    calendarUrl: string | URL,
    options?: CallOptions,
  ): Promise<CalDavResult<CalDavSubscriptionEvent[]>>
}
