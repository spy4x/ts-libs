/** The read calls of the CalDAV client: discovery, calendars, objects and subscriptions. @module */

import {
  APPLE_ICAL_NS,
  CALDAV_NS,
  calendarQueryBody,
  CALENDARSERVER_NS,
  childElements,
  DAV_NS,
  type DavResponse,
  getProp,
  getPropText,
  type XmlElement,
  type XmlName,
} from "./xml.ts"
import { sameResource } from "./url.ts"
import {
  getParameter,
  getProperty,
  type IcalComponent,
  parseIcal,
  serializeIcal,
} from "@spy4x/time/ical"
import {
  type CalDavCalendar,
  type CalDavDiscovery,
  type CalDavError,
  CalDavErrorCode,
  type CalDavObject,
  type CalDavSubscriptionEvent,
  type ListObjectsOptions,
} from "./_client-types.ts"
import {
  bodyFrom,
  type Call,
  CallFailure,
  entityTag,
  expectStatus,
  fail,
  failForStatus,
  failIfSelfFailed,
  isEither,
  isGone,
  lastSegment,
  ownHref,
  propfind,
  report,
  send,
  type Settings,
  textOf,
} from "./_client-http.ts"

/**
 * How many times `maxResponseBytes` the entries of `readSubscription` may hold together. Each
 * entry repeats the feed's calendar properties and the time zones it references, so a feed with
 * many events in one zone grows when split; four times leaves room for that (a few KiB of zone per
 * event in a feed under the limit), while a hostile feed that makes every event reference one huge
 * VTIMEZONE fails instead of making the consumer hold gigabytes.
 */
export const SUBSCRIPTION_OUTPUT_FACTOR = 4

export const PRINCIPAL_PROPS: XmlName[] = [{ namespace: DAV_NS, name: "current-user-principal" }]
export const HOME_PROPS: XmlName[] = [{ namespace: CALDAV_NS, name: "calendar-home-set" }]
export const PRIVILEGE_PROPS: XmlName[] = [{
  namespace: DAV_NS,
  name: "current-user-privilege-set",
}]
export const RESOURCE_TYPE_PROPS: XmlName[] = [{ namespace: DAV_NS, name: "resourcetype" }]
export const CALENDAR_PROPS: XmlName[] = [
  { namespace: DAV_NS, name: "resourcetype" },
  { namespace: DAV_NS, name: "displayname" },
  { namespace: CALDAV_NS, name: "supported-calendar-component-set" },
  { namespace: APPLE_ICAL_NS, name: "calendar-color" },
  { namespace: CALENDARSERVER_NS, name: "getctag" },
  { namespace: DAV_NS, name: "sync-token" },
]

/**
 * Whether a `calendar-query` answer means "an existing calendar with no matching objects".
 *
 * Stalwart answers an empty calendar with 207 holding one response, the collection itself at
 * 404 ("No resources found"), and answers a calendar that does not exist the same way, so the
 * REPORT cannot tell them apart. A `PROPFIND` of depth 0 can: it gives 404 for an address that
 * names nothing, which fails with `NotFound`, and a `calendar` resource type for a calendar.
 * An answer with any other shape is left to {@link toObjects}.
 *
 * `base` is the address the answer came from. After a redirect it differs from `calendar`, the
 * address asked for, and the entry may name either.
 */
export async function isEmptyCalendarAnswer(
  settings: Settings,
  call: Call,
  responses: DavResponse[],
  base: URL,
  calendar: URL,
): Promise<boolean> {
  const [only] = responses
  if (responses.length !== 1 || only.status === undefined || !isGone(only.status)) return false
  if (!isEither(ownHref(settings.server, only.href, base), calendar, base)) return false
  const probe = await propfind(settings, call, base, "0", RESOURCE_TYPE_PROPS)
  for (const response of probe.responses) {
    const url = ownHref(settings.server, response.href, probe.reply.url)
    if (!isEither(url, base, probe.reply.url)) continue
    failIfSelfFailed(response)
    if (isCalendar(response)) return true
  }
  fail(CalDavErrorCode.NotFound, "the address is not a calendar", { status: 404 })
}

/**
 * Turn calendar-data responses into objects; refuse a foreign href or a missing body. An entry
 * for the collection itself, under the address asked for or the one the answer came from
 * (`base`), fails the call when it is an error. `failed` is the status of the first other entry
 * the server reported as an error that does not mean "gone".
 */
export function toObjects(server: URL, responses: DavResponse[], base: URL, collection: URL) {
  const objects: CalDavObject[] = []
  const missing: string[] = []
  let failed: number | undefined
  for (const response of responses) {
    const url = ownHref(server, response.href, base)
    if (isEither(url, collection, base)) {
      failIfSelfFailed(response)
      continue
    }
    if (response.status !== undefined && response.status >= 400) {
      if (!isGone(response.status)) failed ??= response.status
      for (const href of response.hrefs) missing.push(ownHref(server, href, base).href)
      continue
    }
    const data = getPropText(response, CALDAV_NS, "calendar-data")
    if (data === undefined) {
      fail(CalDavErrorCode.Malformed, "a calendar object came without calendar-data")
    }
    // Whitespace around the element text is XML formatting, not part of the etag.
    const etag = entityTag(getPropText(response, DAV_NS, "getetag"))
    objects.push({ url: url.href, etag, data })
  }
  return { objects, missing, failed }
}

/** PROPFIND the principal from one starting point; fails when it does not answer as CalDAV. */
export async function principalFrom(settings: Settings, call: Call, start: URL): Promise<URL> {
  const { reply, responses } = await propfind(settings, call, start, "0", PRINCIPAL_PROPS)
  for (const response of responses) {
    const prop = getProp(response, DAV_NS, "current-user-principal")
    const href = prop && childElements(prop, DAV_NS, "href")[0]
    if (href) return ownHref(settings.server, textOf(href), reply.url)
  }
  fail(CalDavErrorCode.NotFound, "the server named no current-user-principal")
}

/** Find the principal, from the server URL or `/.well-known/caldav`, and its calendar homes. */
export async function discover(settings: Settings, call: Call): Promise<CalDavDiscovery> {
  const { server } = settings
  const wellKnown = new URL("/.well-known/caldav", server)
  const starts = server.pathname === "/" ? [wellKnown, server] : [server, wellKnown]
  let principal: URL | undefined
  let firstError: CalDavError | undefined
  for (const start of starts) {
    try {
      principal = await principalFrom(settings, call, start)
      break
    } catch (cause) {
      if (!(cause instanceof CallFailure)) throw cause
      const code = cause.error.code
      // Wrong credentials or a spent budget fail the same way from every starting point.
      if (code === CalDavErrorCode.Unauthorized || code === CalDavErrorCode.Timeout) {
        throw cause
      }
      if (firstError === undefined || code === CalDavErrorCode.CrossOriginRedirect) {
        firstError = cause.error
      }
    }
  }
  if (principal === undefined) throw new CallFailure(firstError!)
  const { reply, responses } = await propfind(settings, call, principal, "0", HOME_PROPS)
  const homeUrls: string[] = []
  for (const response of responses) {
    const prop = getProp(response, CALDAV_NS, "calendar-home-set")
    if (prop === undefined) continue
    for (const href of childElements(prop, DAV_NS, "href")) {
      homeUrls.push(ownHref(server, textOf(href), reply.url).href)
    }
  }
  if (homeUrls.length === 0) {
    fail(CalDavErrorCode.NotFound, "the principal names no calendar-home-set")
  }
  return { principalUrl: principal.href, homeUrls }
}

/** The calendar a PROPFIND response describes, at `url`. */
export function calendarOf(response: DavResponse, url: URL): CalDavCalendar {
  const components = getProp(response, CALDAV_NS, "supported-calendar-component-set")
  const calendar: CalDavCalendar = {
    url: url.href,
    displayName: getPropText(response, DAV_NS, "displayname")?.trim() || lastSegment(url),
    components: components === undefined ? [] : childElements(components, CALDAV_NS, "comp")
      .map((comp) => comp.attributes.find((a) => a.name === "name")?.value ?? "")
      .filter((name) => name !== ""),
  }
  const color = getPropText(response, APPLE_ICAL_NS, "calendar-color")?.trim()
  if (color) calendar.color = color
  const ctag = getPropText(response, CALENDARSERVER_NS, "getctag")?.trim()
  if (ctag) calendar.ctag = ctag
  const syncToken = getPropText(response, DAV_NS, "sync-token")?.trim()
  if (syncToken) calendar.syncToken = syncToken
  return calendar
}

/** The calendars in one calendar home, and its subscriptions when `subscriptions` is set. */
export async function listCalendars(
  settings: Settings,
  call: Call,
  home: URL,
  subscriptions: boolean,
): Promise<CalDavCalendar[]> {
  const { reply, responses } = await propfind(settings, call, home, "1", CALENDAR_PROPS)
  const calendars: CalDavCalendar[] = []
  for (const response of responses) {
    const url = ownHref(settings.server, response.href, reply.url)
    if (isEither(url, home, reply.url)) failIfSelfFailed(response)
    if (isCalendar(response)) calendars.push(calendarOf(response, url))
    else if (subscriptions && isSubscription(response)) {
      calendars.push({ ...calendarOf(response, url), subscribed: true })
    }
  }
  return calendars
}

/** Read a subscription's feed with `GET <calendar>?export` and split it per UID. */
export async function readSubscription(
  settings: Settings,
  call: Call,
  calendar: URL,
): Promise<CalDavSubscriptionEvent[]> {
  const base = new URL(calendar)
  base.search = ""
  base.hash = ""
  const target = new URL(base)
  target.search = "export"
  const reply = expectStatus(
    await send(settings, call, {
      method: "GET",
      url: target,
      headers: { Accept: "text/calendar" },
    }),
    [200],
  )
  const parsed = parseIcal(reply.text, { maxBytes: settings.maxBytes })
  if (!parsed.success) {
    fail(CalDavErrorCode.Malformed, `the export is not iCalendar: ${parsed.error.message}`)
  }
  if (parsed.output.name !== "VCALENDAR") {
    fail(CalDavErrorCode.Malformed, "the export is not a VCALENDAR")
  }
  return eventsByUid(parsed.output, base, settings.maxBytes * SUBSCRIPTION_OUTPUT_FACTOR)
}

/**
 * Split a feed into one `VCALENDAR` per UID: its components in feed order, after the `VTIMEZONE`s
 * they name. The feed's own calendar properties are kept on each.
 */
export function eventsByUid(
  feed: IcalComponent,
  base: URL,
  maxBytes: number,
): CalDavSubscriptionEvent[] {
  const zones = new Map<string, IcalComponent>()
  const groups = new Map<string, IcalComponent[]>()
  for (const child of feed.components) {
    if (child.name === "VTIMEZONE") {
      const tzid = getProperty(child, "TZID")?.value.trim()
      if (tzid) zones.set(tzid, child)
      continue
    }
    const uid = getProperty(child, "UID")?.value.trim()
    if (!uid) continue
    const group = groups.get(uid)
    if (group) group.push(child)
    else groups.set(uid, [child])
  }
  const events: CalDavSubscriptionEvent[] = []
  const encoder = new TextEncoder()
  let total = 0
  for (const [uid, components] of groups) {
    const named = new Set(components.flatMap(tzidsOf))
    const used = [...named].flatMap((tzid) => zones.get(tzid) ?? [])
    // `before` points into the feed's properties; dropped so each child follows them.
    const children = [...used, ...components].map((child) => ({ ...child, before: undefined }))
    const data = serializeIcal({ ...feed, components: children })
    // Checked after each entry, so at most one entry (no larger than the feed) is built past it.
    total += encoder.encode(data).byteLength
    if (total > maxBytes) {
      fail(CalDavErrorCode.TooLarge, `the split export would be over ${maxBytes} bytes`)
    }
    events.push({ url: `${base.href}#${encodeURIComponent(uid)}`, uid, etag: null, data })
  }
  return events
}

/** Every `TZID` parameter value in a component and the components inside it. */
export function tzidsOf(component: IcalComponent): string[] {
  return [
    ...component.properties.flatMap((property) => getParameter(property, "TZID")?.values ?? []),
    ...component.components.flatMap(tzidsOf),
  ]
}

/**
 * Refuse a write URL with a fragment: it names part of a document, never a resource to write, and
 * never reaches the server, so the write would land on the URL without it. `href` is tested, not
 * `hash`, because a bare `#` leaves `hash` empty; a `#` anywhere else in `href` is percent-encoded.
 */
export function requireNoFragment(url: URL, what: string): URL {
  if (url.href.includes("#")) {
    fail(CalDavErrorCode.InvalidArgument, `${what} has a fragment, so it names nothing to write`)
  }
  return url
}

/** The objects of one calendar that match the listing options. */
export async function listObjects(
  settings: Settings,
  call: Call,
  calendar: URL,
  listOptions: ListObjectsOptions,
): Promise<CalDavObject[]> {
  const openOnly = listOptions.component.toUpperCase() === "VTODO" &&
    listOptions.includeCompleted !== true
  const body = bodyFrom(() =>
    calendarQueryBody({
      component: listOptions.component,
      timeRange: listOptions.timeRange,
      withoutProperties: openOnly ? ["COMPLETED"] : [],
    })
  )
  const { reply, responses } = await report(settings, call, calendar, body)
  if (await isEmptyCalendarAnswer(settings, call, responses, reply.url, calendar)) return []
  const listed = toObjects(settings.server, responses, reply.url, calendar)
  // A stored copy of an object the server could not read must not look deleted.
  if (listed.failed !== undefined) {
    failForStatus(listed.failed, "the server reported an error for an object of the listing")
  }
  return listed.objects
}

/** Fail when a PROPPATCH multistatus refuses any property. */
export function failIfPropertyRefused(responses: DavResponse[]): void {
  for (const response of responses) {
    for (const propstat of response.propstats) {
      if (propstat.status < 200 || propstat.status > 299) {
        failForStatus(propstat.status, "the server refused a calendar property")
      }
    }
  }
}

/** The response that describes `target` itself, among a PROPFIND's answers. */
export function selfOf(
  server: URL,
  responses: DavResponse[],
  target: URL,
): DavResponse | undefined {
  return responses.find((response) => sameResource(ownHref(server, response.href, target), target))
}

/** The names of the `DAV:` privileges in a `current-user-privilege-set`. */
export function privilegeNames(set: XmlElement): string[] {
  return childElements(set, DAV_NS, "privilege").flatMap((privilege) =>
    privilege.children.flatMap((child) =>
      typeof child !== "string" && child.namespace === DAV_NS ? [child.name] : []
    )
  )
}

/** Whether a response's `resourcetype` marks a CalDAV calendar collection. */
export function isCalendar(response: DavResponse): boolean {
  const type = getProp(response, DAV_NS, "resourcetype")
  return type !== undefined && childElements(type, CALDAV_NS, "calendar").length > 0
}

/** Whether a response's `resourcetype` marks a CalendarServer subscription (`cs:subscribed`). */
export function isSubscription(response: DavResponse): boolean {
  const type = getProp(response, DAV_NS, "resourcetype")
  return type !== undefined && childElements(type, CALENDARSERVER_NS, "subscribed").length > 0
}
