/**
 * A CalDAV client: find the user's calendars, list and fetch their tasks and events, and create,
 * update and delete them without overwriting a change made elsewhere.
 *
 * Every method returns `{ success, output, error }` and never throws for a server or network
 * failure; the error carries a {@link CalDavErrorCode}. Safety rules the client holds:
 *
 * - **Credentials stay on the server.** `Authorization` is attached only to a request whose origin
 *   equals the configured server's, and an `http:` server is refused unless `allowHttp` is set, so
 *   the password never travels unencrypted by accident. A URL argument or a server href on another origin is refused
 *   before any request, and a redirect to another origin is reported, never followed.
 * - **No blind writes.** A new object is sent with `If-None-Match: *`; an update or delete needs
 *   the etag it was read with, sent without a weak `W/` prefix, and is refused without one.
 * - **Bounded.** One `timeoutMs` covers a whole call, redirects and body reads included, and no
 *   response body is read past `maxResponseBytes`.
 *
 * Runs on the server and in a browser: pass the platform `fetch` or a wrapper as `fetch`. A browser
 * hides redirect targets from script, so a redirect there fails with `CalDavErrorCode.Server`.
 *
 * ```ts
 * import { CalDavErrorCode, createCalDavClient } from "@spy4x/caldav"
 *
 * declare const ics: string, changed: string // iCalendar text, such as from `@spy4x/time/ics`
 * const client = createCalDavClient({
 *   serverUrl: "https://dav.example.com/", // the bare host or `…/dav/cal/` both work
 *   auth: { username: "user@example.com", password: "…" },
 * })
 *
 * const found = await client.discover() // .well-known → current-user-principal → calendar-home-set
 * if (!found.success) throw new Error(found.error.message)
 * const calendars = await client.listCalendars(found.output.homeUrls[0])
 * // Each: url, displayName, components, color?, ctag?, syncToken?
 * const withFeeds = await client.listCalendars(found.output.homeUrls[0], { subscriptions: true })
 * // A subscription also has `subscribed: true`; read it with `client.readSubscription?.(url)`.
 *
 * const inbox = "https://dav.example.com/dav/cal/user%40example.com/inbox/"
 * const open = await client.listObjects(inbox, { component: "VTODO" }) // completed tasks left out
 * const all = await client.listObjects(inbox, { component: "VTODO", includeCompleted: true })
 *
 * const created = await client.createObject(inbox, ics) // a UUID name, `If-None-Match: *`
 * if (!created.success) throw new Error(created.error.message)
 * // A server may answer a PUT without an ETag (`etag: null`); then read the object to get one.
 * const current = await client.getObject(created.output.url)
 * if (!current.success || current.output.etag === null) throw new Error("no etag to update with")
 * const updated = await client.updateObject(current.output.url, changed, current.output.etag)
 * if (!updated.success && updated.error.code === CalDavErrorCode.Conflict) {
 *   // Someone changed it since it was read: read it again, merge, retry with the new etag.
 * }
 * ```
 *
 * What the client guarantees:
 *
 * - **No password over plain `http:` by accident.** `createCalDavClient` throws a `TypeError` for an
 *   `http:` `serverUrl` before any request is sent, because HTTP Basic would send the password
 *   unencrypted to anyone on the path. Pass `allowHttp: true` to accept it, and only when nobody else
 *   can read that path, such as a container network or `localhost`. A redirect from `https:` to
 *   `http:` counts as another origin and is never followed.
 * - **Credentials stay on the server.** `Authorization` goes only to the configured origin. A URL
 *   argument or a server href on another host, port or scheme is refused with `OutsideServer` before
 *   any request. Redirects are followed by hand: on the same origin up to `maxRedirects` (default 5),
 *   to another origin never, failing with `CrossOriginRedirect` and the target in `error.target`.
 *   A same-origin `303` is followed only for `GET`; other methods fail with `Server` and
 *   `status: 303`. After any same-origin redirect, a `2xx` HTML response also fails with `Server`
 *   so a sign-in page is never taken for a saved write or returned as iCalendar data.
 * - **No blind writes.** `createObject` sends `If-None-Match: *` and names the object with a UUID,
 *   never the UID. `updateObject` and `deleteObject` need the etag, and without one are refused
 *   with `InvalidArgument` before any request. The etag must be one quoted entity tag: `*` or a
 *   list would match any version, so both are refused, and a server etag of that kind reads as
 *   `null`. A weak etag (`W/"abc"`, as a compressing proxy rewrites it) is sent without its
 *   `W/`, since `If-Match` compares strongly and would never match it. A stale etag fails with
 *   `Conflict`, a code no other failure uses; a UID clash fails with `UidConflict`.
 * - **Failures are not empty lists.** A missing calendar is `NotFound`, never `[]`. Stalwart
 *   answers a `calendar-query` on an empty calendar, and on a calendar that does not exist, with 207
 *   and only the calendar's own entry at 404; `listObjects` then asks the calendar's `resourcetype`
 *   (`PROPFIND`, depth 0) and returns `[]` for a calendar, `NotFound` for anything else. The same
 *   holds after a same-origin redirect: a calendar or home that moved is recognised under the address
 *   the answer came from, so its own 404 is `NotFound` too. An object the server reports inside a
 *   listing with an error other than 404 or 410 fails `listObjects` with the code of that status,
 *   instead of being left out as if it were deleted; a 404 or 410 entry is left out.
 *   `deleteCalendar` checks the collection is a calendar first, so it cannot delete the home.
 * - **What the user may do.** `getPrivileges` returns the names of the `DAV:` privileges the server
 *   lists for the signed-in user on a calendar or an object (`read`, `write`, `write-content`, `bind`,
 *   `unbind`, `all`), or `null` when the server gives no such list. A calendar shared read-only
 *   lists `read` and no privilege to write.
 * - **Subscriptions are read-only.** A calendar subscription (a server-side copy of an external
 *   iCalendar feed, `resourcetype` `{http://calendarserver.org/ns/}subscribed` on Nextcloud and
 *   other sabre/dav servers) is listed only with `listCalendars(home, { subscriptions: true })`, and
 *   then carries `subscribed: true`. Nextcloud answers `PROPFIND` and `REPORT` on one with no
 *   objects, so `readSubscription(url)` reads the feed with `GET <url>?export` and returns one entry
 *   per UID: the master, its `RECURRENCE-ID` overrides and the `VTIMEZONE`s they name, in one
 *   `VCALENDAR`. A component without a `UID` is left out; an answer that is not one `VCALENDAR`
 *   fails with `Malformed`. Because each entry repeats the time zones it references, the entries
 *   together may hold at most four times `maxResponseBytes`; past that the call fails with
 *   `TooLarge`. Each entry's `url` is `<calendar URL>#<encodeURIComponent(uid)>`, stable
 *   while the feed keeps the UID, and its `etag` is `null`. `createObject`, `updateObject`,
 *   `deleteObject`, `updateCalendar` and `deleteCalendar` refuse a URL with a fragment, a bare `#`
 *   included, with `InvalidArgument`, and `deleteCalendar` also refuses a subscription. The feed's
 *   own source URL is never fetched.
 * - **Bounded.** One `timeoutMs` (default 30 s) covers a whole call; no body is read past
 *   `maxResponseBytes` (default 10 MiB).
 *
 * Every method returns `{ success, output, error }` and never throws for a server or network failure.
 * In a browser, `fetch` hides redirect targets, so a redirect fails with `Server`.
 *
 * @module
 */

export {
  type CalDavCalendar,
  type CalDavClient,
  type CalDavClientOptions,
  type CalDavDiscovery,
  type CalDavError,
  CalDavErrorCode,
  type CalDavMultiget,
  type CalDavObject,
  type CalDavResult,
  type CalDavSubscriptionEvent,
  type CalDavWrite,
  type CallOptions,
  type CreateObjectOptions,
  type ListCalendarsOptions,
  type ListObjectsOptions,
  type NewCalendar,
} from "./_client-types.ts"

import { calendarMultigetBody, DAV_NS, getProp, mkcalendarBody, proppatchBody } from "./xml.ts"
import { childUrl } from "./url.ts"
import { uuidV7 } from "@spy4x/platform/universal/uuid"
import {
  type CalDavClient,
  type CalDavClientOptions,
  CalDavErrorCode,
  type CallOptions,
} from "./_client-types.ts"
import {
  bodyFrom,
  type Call,
  entityTag,
  expectStatus,
  fail,
  ICS_TYPE,
  multistatus,
  own,
  propfind,
  report,
  requireEtag,
  requireIcs,
  requireName,
  run,
  send,
  settingsOf,
  XML_TYPE,
} from "./_client-http.ts"
import {
  CALENDAR_PROPS,
  discover,
  failIfPropertyRefused,
  isCalendar,
  listCalendars,
  listObjects,
  PRIVILEGE_PROPS,
  privilegeNames,
  readSubscription,
  requireNoFragment,
  selfOf,
  toObjects,
} from "./_client-reads.ts"

/**
 * Create a client for one CalDAV server and one user.
 *
 * Throws a `TypeError` when `serverUrl` is not an `http:` or `https:` URL, when it is `http:` and
 * `allowHttp` is not `true`, or when the username contains `:`. Nothing is sent before that check.
 * Every other failure is returned, never thrown.
 */
export function createCalDavClient(options: CalDavClientOptions): CalDavClient {
  const settings = settingsOf(options)
  const { server, maxBytes } = settings
  const call = <T>(options: CallOptions | undefined, work: (call: Call) => Promise<T>) =>
    run(settings.timeoutMs, work, options?.signal)
  const put = async (call: Call, target: URL, headers: Record<string, string>, body: string) =>
    await send(settings, call, {
      method: "PUT",
      url: target,
      headers: { "Content-Type": ICS_TYPE, ...headers },
      body,
    })

  return {
    discover: (options) => call(options, (c) => discover(settings, c)),

    listCalendars: (homeUrl, listOptions) =>
      call(listOptions, (c) =>
        listCalendars(
          settings,
          c,
          own(server, homeUrl, "homeUrl"),
          listOptions?.subscriptions === true,
        )),

    listObjects: (calendarUrl, listOptions) =>
      call(
        listOptions,
        (c) => listObjects(settings, c, own(server, calendarUrl, "calendarUrl"), listOptions),
      ),

    getObjects: (calendarUrl, urls, options) =>
      call(options, async (c) => {
        const calendar = own(server, calendarUrl, "calendarUrl")
        const targets = urls.map((url) => own(server, url, "an object URL"))
        if (targets.length === 0) return { objects: [], missing: [] }
        const body = calendarMultigetBody(targets.map((url) => `${url.pathname}${url.search}`))
        const { reply, responses } = await report(settings, c, calendar, body)
        const { objects, missing } = toObjects(server, responses, reply.url, calendar)
        return { objects, missing }
      }),

    getObject: (url, options) =>
      call(options, async (c) => {
        const target = own(server, url, "url")
        const reply = expectStatus(
          await send(settings, c, {
            method: "GET",
            url: target,
            headers: { Accept: "text/calendar" },
          }),
          [200],
        )
        return { url: reply.url.href, etag: entityTag(reply.headers.get("ETag")), data: reply.text }
      }),

    createObject: (calendarUrl, ics, createOptions) =>
      call(createOptions, async (c) => {
        const calendar = requireNoFragment(own(server, calendarUrl, "calendarUrl"), "calendarUrl")
        const body = requireIcs(ics)
        const name = createOptions?.name
        if (name !== undefined) requireName(name)
        // A fresh name, never the UID: Tasks.org and DAVx5 name resources unlike their UIDs.
        const target = childUrl(calendar, name ?? `${uuidV7()}.ics`)
        const reply = await put(c, target, { "If-None-Match": "*" }, body)
        expectStatus(reply, [200, 201, 204], CalDavErrorCode.AlreadyExists)
        return { url: reply.url.href, etag: entityTag(reply.headers.get("ETag")) }
      }),

    updateObject: (url, ics, etag, options) =>
      call(options, async (c) => {
        const target = requireNoFragment(own(server, url, "url"), "url")
        const ifMatch = requireEtag(etag)
        const body = requireIcs(ics)
        const reply = await put(c, target, { "If-Match": ifMatch }, body)
        expectStatus(reply, [200, 201, 204], CalDavErrorCode.Conflict)
        return { url: reply.url.href, etag: entityTag(reply.headers.get("ETag")) }
      }),

    deleteObject: (url, etag, options) =>
      call(options, async (c) => {
        const target = requireNoFragment(own(server, url, "url"), "url")
        const ifMatch = requireEtag(etag)
        const reply = await send(settings, c, {
          method: "DELETE",
          url: target,
          headers: { "If-Match": ifMatch },
        })
        expectStatus(reply, [200, 204], CalDavErrorCode.Conflict)
        return null
      }),

    makeCalendar: (homeUrl, calendar, options) =>
      call(options, async (c) => {
        const home = own(server, homeUrl, "homeUrl")
        const target = childUrl(home, uuidV7())
        target.pathname += "/"
        const body = bodyFrom(() => mkcalendarBody(calendar))
        const reply = await send(settings, c, {
          method: "MKCALENDAR",
          url: target,
          headers: { "Content-Type": XML_TYPE },
          body,
        })
        expectStatus(reply, [200, 201])
        return { url: target.href }
      }),

    updateCalendar: (url, changes, options) =>
      call(options, async (c) => {
        const target = requireNoFragment(own(server, url, "url"), "url")
        const body = bodyFrom(() => proppatchBody(changes))
        const reply = await send(settings, c, {
          method: "PROPPATCH",
          url: target,
          headers: { "Content-Type": XML_TYPE },
          body,
        })
        if (reply.status === 200 || reply.status === 204) return null
        failIfPropertyRefused(multistatus(expectStatus(reply, [207]), maxBytes))
        return null
      }),

    deleteCalendar: (url, options) =>
      call(options, async (c) => {
        const target = requireNoFragment(own(server, url, "url"), "url")
        const { responses } = await propfind(settings, c, target, "0", [CALENDAR_PROPS[0]])
        const self = selfOf(server, responses, target)
        if (self === undefined || !isCalendar(self)) {
          fail(CalDavErrorCode.InvalidArgument, "refusing to delete what is not a calendar")
        }
        expectStatus(await send(settings, c, { method: "DELETE", url: target }), [200, 204])
        return null
      }),

    getPrivileges: (url, options) =>
      call(options, async (c) => {
        const target = own(server, url, "url")
        const { responses } = await propfind(settings, c, target, "0", PRIVILEGE_PROPS)
        const self = selfOf(server, responses, target)
        const set = self && getProp(self, DAV_NS, "current-user-privilege-set")
        return set === undefined ? null : privilegeNames(set)
      }),

    readSubscription: (calendarUrl, options) =>
      call(options, (c) => readSubscription(settings, c, own(server, calendarUrl, "calendarUrl"))),
  }
}
