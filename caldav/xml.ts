/**
 * WebDAV XML: a namespace-aware reader for the subset CalDAV servers send (multistatus), and
 * request builders that escape every value they write. The XML reader and text escaper underneath
 * come from `@spy4x/platform/universal/xml` and are re-exported here.
 *
 * The reader is a single forward pass over the text: no regular expression runs over the whole
 * document, so its time is linear in the input. It refuses a DTD and any entity other than the
 * five predefined ones and numeric references, so a document cannot expand itself, and it refuses
 * input over a size limit and elements nested deeper than a depth limit.
 *
 * Text is returned exactly as decoded, line breaks included: `calendar-data` is iCalendar, whose
 * wire format is CRLF, so the reader does not apply XML's CRLF-to-LF normalisation.
 *
 * ## Reading a multistatus response
 *
 * ```ts
 * import {
 *   CALDAV_NS,
 *   calendarQueryBody,
 *   DAV_NS,
 *   getPropText,
 *   parseMultistatus,
 * } from "@spy4x/caldav/xml"
 * import { resolveHref } from "@spy4x/caldav/url"
 *
 * const calendarUrl = "https://dav.example.com/dav/cal/user%40example.com/inbox/"
 * const response = await fetch(calendarUrl, {
 *   method: "REPORT",
 *   headers: { Depth: "1", "Content-Type": "application/xml; charset=utf-8" },
 *   body: calendarQueryBody({ component: "VTODO" }),
 * })
 * const parsed = parseMultistatus(await response.text())
 * if (!parsed.success) throw new Error(parsed.error.message)
 *
 * for (const item of parsed.output) {
 *   const url = resolveHref(item.href, calendarUrl) // `%40` and `%2F` kept as sent
 *   const etag = getPropText(item, DAV_NS, "getetag") // `"123"`, never `&quot;123&quot;`
 *   const ics = getPropText(item, CALDAV_NS, "calendar-data")
 * }
 * ```
 *
 * What the reader guarantees:
 *
 * - **Namespaces, not prefixes.** Stalwart writes `D:` and `A:`, Radicale a default namespace; both
 *   resolve to the same `{ namespace, name }`.
 * - **Decoded text.** The five predefined entities, numeric references and CDATA are decoded, so an
 *   etag arrives as `"…"`. Line breaks are kept as sent, so `calendar-data` keeps its CRLF.
 * - **Per-propstat status.** Each `propstat` keeps its own status. `getProp` and `getPropText` read
 *   only 2xx propstats, so a property listed under a 404 propstat reads as missing.
 * - **Refuses what it should.** A `<!DOCTYPE`, any other entity, a document over `maxBytes` (default
 *   10 MiB) or nested deeper than `maxDepth` (default 64) is refused with an `XmlErrorCode`. The
 *   reader is one forward pass, so its time is linear in the input.
 *
 * ## Building requests
 *
 * `propfindBody`, `calendarQueryBody`, `calendarMultigetBody`, `mkcalendarBody` and `proppatchBody`
 * return a complete XML document. Every value they write — a display name, an href, a component name
 * — is escaped, so a display name cannot inject an element.
 *
 * @module
 */

import {
  childElement,
  childElements,
  escapeXml,
  parseXml,
  textContent,
  type XmlAttribute,
  type XmlElement,
  XmlErrorCode,
  type XmlName,
  type XmlNode,
  type XmlParseOptions,
  type XmlResult,
} from "@spy4x/platform/universal/xml"
import { formatIcsUtc } from "@spy4x/time/ics-core"

// The reader and the text escaper live in `@spy4x/platform/universal/xml`; re-exported so every
// import of `@spy4x/caldav/xml` keeps working.
export {
  childElement,
  childElements,
  DEFAULT_MAX_XML_BYTES,
  DEFAULT_MAX_XML_DEPTH,
  escapeXml,
  parseXml,
  textContent,
  XmlErrorCode,
} from "@spy4x/platform/universal/xml"
export type {
  XmlAttribute,
  XmlElement,
  XmlError,
  XmlName,
  XmlNode,
  XmlParseOptions,
  XmlResult,
} from "@spy4x/platform/universal/xml"

/** The WebDAV namespace (RFC 4918). */
export const DAV_NS = "DAV:"
/** The CalDAV namespace (RFC 4791). */
export const CALDAV_NS = "urn:ietf:params:xml:ns:caldav"
/** The CalendarServer namespace, home of `getctag`. */
export const CALENDARSERVER_NS = "http://calendarserver.org/ns/"
/** Apple's iCal namespace, home of `calendar-color` and `calendar-order`. */
export const APPLE_ICAL_NS = "http://apple.com/ns/ical/"

const XML_NS = "http://www.w3.org/XML/1998/namespace"

/** A refusal raised inside {@link parseMultistatus} and returned as its result. */
class XmlFailure extends Error {
  constructor(readonly code: XmlErrorCode, message: string) {
    super(message)
  }
}

/** Shorten document text quoted in an error message, so a hostile document cannot make it huge. */
const clip = (text: string) => text.length > 64 ? `${text.slice(0, 64)}…` : text

const fail = (code: XmlErrorCode, message: string): never => {
  throw new XmlFailure(code, message)
}

const XMLNS_NS = "http://www.w3.org/2000/xmlns/"

/**
 * An XML name without a colon (an NCName), simplified to the ranges that matter here: a letter,
 * `_` or any non-ASCII character first, then also digits, `-` and `.`. Run on one name at a time.
 */
const NC_NAME = /^[A-Za-z_\u00C0-\uFFFF][A-Za-z0-9_.\-\u00B7\u00C0-\uFFFF]*$/

/** One `propstat` of a `response`: its HTTP status and the property elements under it. */
export interface DavPropstat {
  /** The HTTP status code the server gave these properties, such as `200` or `404`. */
  status: number
  /** The property elements under this status. */
  props: XmlElement[]
}

/** One `response` of a multistatus. */
export interface DavResponse {
  /** The first `href`, exactly as the server sent it (percent-encoding kept). */
  href: string
  /** Every `href` of the response; a status-only response may name several. */
  hrefs: string[]
  /** The response-level status (a resource-wide result such as 404), when the server sent one. */
  status?: number
  /** Each `propstat` with its own status. A 404 propstat names properties the resource lacks. */
  propstats: DavPropstat[]
}

/** The status code from a WebDAV status line such as `HTTP/1.1 404 Not Found`. */
function parseStatusLine(line: string): number {
  const match = /^HTTP\/\d+(?:\.\d+)?\s+(\d{3})(?:\s|$)/.exec(line.trim())
  if (match === null) {
    fail(XmlErrorCode.Malformed, `invalid status line "${clip(line.trim())}"`)
  }
  return Number((match as RegExpExecArray)[1])
}

/**
 * Parse a `207 Multi-Status` body into its responses.
 *
 * Every `propstat` keeps its own status; read properties through {@link getProp} or
 * {@link getPropText}, which look only at 2xx propstats, so a value under a 404 propstat is never
 * mistaken for a real one. Hrefs and status lines are trimmed of surrounding whitespace; property
 * text is not.
 */
export function parseMultistatus(
  text: string,
  options: XmlParseOptions = {},
): XmlResult<DavResponse[]> {
  const parsed = parseXml(text, options)
  if (!parsed.success) return parsed
  try {
    const root = parsed.output
    if (root.namespace !== DAV_NS || root.name !== "multistatus") {
      fail(
        XmlErrorCode.Malformed,
        `root element is {${clip(root.namespace)}}${clip(root.name)}, not multistatus`,
      )
    }
    const responses = childElements(root, DAV_NS, "response").map(
      (response) => {
        const hrefs = childElements(response, DAV_NS, "href").map((href) =>
          textContent(href).trim()
        )
        if (hrefs.length === 0 || hrefs.includes("")) {
          fail(XmlErrorCode.Malformed, "response has no href")
        }
        const statusElement = childElement(response, DAV_NS, "status")
        const propstats = childElements(response, DAV_NS, "propstat").map(
          (propstat) => {
            const status = childElement(propstat, DAV_NS, "status")
            if (status === undefined) {
              fail(XmlErrorCode.Malformed, "propstat has no status")
            }
            const prop = childElement(propstat, DAV_NS, "prop")
            return {
              status: parseStatusLine(textContent(status as XmlElement)),
              props: prop === undefined
                ? []
                : prop.children.filter((child): child is XmlElement => typeof child !== "string"),
            }
          },
        )
        const result: DavResponse = { href: hrefs[0], hrefs, propstats }
        if (statusElement !== undefined) {
          result.status = parseStatusLine(textContent(statusElement))
        }
        return result
      },
    )
    return { success: true, output: responses, error: null }
  } catch (error) {
    if (!(error instanceof XmlFailure)) throw error
    return {
      success: false,
      output: null,
      error: { code: error.code, message: error.message },
    }
  }
}

/** The property `namespace`/`name` from a 2xx propstat of `response`; never from a 404 one. */
export function getProp(
  response: DavResponse,
  namespace: string,
  name: string,
): XmlElement | undefined {
  for (const propstat of response.propstats) {
    if (propstat.status < 200 || propstat.status > 299) continue
    const found = propstat.props.find((prop) => prop.namespace === namespace && prop.name === name)
    if (found !== undefined) return found
  }
  return undefined
}

/** The text of {@link getProp}, untrimmed, or `undefined` when the property is not there. */
export function getPropText(
  response: DavResponse,
  namespace: string,
  name: string,
): string | undefined {
  const prop = getProp(response, namespace, name)
  return prop === undefined ? undefined : textContent(prop)
}

/** {@link escapeXml}, plus line feeds and tabs, which a reader would turn into spaces in an attribute. */
function escapeAttribute(value: string): string {
  return escapeXml(value).replace(/[\n\t]/g, (char) => char === "\n" ? "&#10;" : "&#9;")
}

/** Throw a `TypeError` unless `name` is a valid XML name without a prefix. */
function assertXmlName(name: string): void {
  if (!NC_NAME.test(name)) throw new TypeError(`"${clip(name)}" is not a valid XML name`)
}

/**
 * Serialise an element tree as an XML document. Every namespace gets a generated prefix declared
 * on the root, and every text and attribute value is escaped, so `parseXml(serializeXml(e))`
 * gives back an equal tree. Throws a `TypeError` on a name that is not a valid XML name, so a
 * property name cannot inject markup, and a `RangeError` on text XML cannot carry.
 */
export function serializeXml(root: XmlElement): string {
  // The `xml` prefix is bound by definition and may not be declared again.
  const prefixes = new Map<string, string>([[XML_NS, "xml"]])
  const collect = (element: XmlElement) => {
    for (const attribute of element.attributes) {
      // An unprefixed `xmlns` attribute would be read as a default namespace declaration.
      if (attribute.namespace === "" && attribute.name === "xmlns") {
        throw new TypeError("namespace declarations are written by serializeXml itself")
      }
    }
    for (const name of [element, ...element.attributes]) {
      assertXmlName(name.name)
      if (name.namespace === XMLNS_NS) {
        throw new TypeError("namespace declarations are written by serializeXml itself")
      }
      if (name.namespace !== "" && !prefixes.has(name.namespace)) {
        prefixes.set(
          name.namespace,
          name.namespace === DAV_NS ? "D" : `N${prefixes.size - 1}`,
        )
      }
    }
    for (const child of element.children) {
      if (typeof child !== "string") collect(child)
    }
  }
  collect(root)
  const qualify = (name: XmlName) =>
    name.namespace === "" ? name.name : `${prefixes.get(name.namespace)}:${name.name}`
  const write = (element: XmlElement, declarations: string): string => {
    const attributes = element.attributes
      .map((attribute) => ` ${qualify(attribute)}="${escapeAttribute(attribute.value)}"`)
      .join("")
    const open = `${qualify(element)}${declarations}${attributes}`
    if (element.children.length === 0) return `<${open}/>`
    const body = element.children
      .map((child) => typeof child === "string" ? escapeXml(child) : write(child, ""))
      .join("")
    return `<${open}>${body}</${qualify(element)}>`
  }
  const declarations = [...prefixes]
    .filter(([namespace]) => namespace !== XML_NS)
    .map(([namespace, prefix]) => ` xmlns:${prefix}="${escapeAttribute(namespace)}"`)
    .join("")
  return `<?xml version="1.0" encoding="utf-8"?>\n${write(root, declarations)}`
}

/** Build an element. A shorthand for request bodies. */
export function xmlElement(
  namespace: string,
  name: string,
  children: XmlNode[] = [],
  attributes: XmlAttribute[] = [],
): XmlElement {
  return { namespace, name, attributes, children }
}

const propElement = (props: XmlName[]) =>
  xmlElement(
    DAV_NS,
    "prop",
    props.map((prop) => xmlElement(prop.namespace, prop.name)),
  )

/** A `PROPFIND` body asking for `props`. */
export function propfindBody(props: XmlName[]): string {
  return serializeXml(xmlElement(DAV_NS, "propfind", [propElement(props)]))
}

/** Options of {@link calendarQueryBody}. */
export interface CalendarQueryOptions {
  /** The component to match inside `VCALENDAR`, such as `VTODO` or `VEVENT`. */
  component: string
  /** Properties to return. Default: `getetag` and `calendar-data`. */
  props?: XmlName[]
  /** Only components overlapping this range (RFC 4791 §9.9), sent as UTC. */
  timeRange?: { start?: Date; end?: Date }
  /**
   * Only components that have none of these properties (RFC 4791 §9.7.1 `is-not-defined`), such
   * as `["COMPLETED"]` for open tasks.
   */
  withoutProperties?: string[]
}

const OBJECT_PROPS: XmlName[] = [
  { namespace: DAV_NS, name: "getetag" },
  { namespace: CALDAV_NS, name: "calendar-data" },
]

/**
 * A `calendar-query` REPORT body (RFC 4791 §7.8).
 *
 * @throws {RangeError} When a `timeRange` bound falls outside the years 0000-9999, which iCalendar
 * cannot write.
 * @throws {TypeError} When a `timeRange` bound is an invalid `Date`.
 */
export function calendarQueryBody(options: CalendarQueryOptions): string {
  const range = options.timeRange
  const rangeAttributes: XmlAttribute[] = []
  if (range?.start) {
    rangeAttributes.push({
      namespace: "",
      name: "start",
      value: formatIcsUtc(range.start),
    })
  }
  if (range?.end) {
    rangeAttributes.push({
      namespace: "",
      name: "end",
      value: formatIcsUtc(range.end),
    })
  }
  const conditions: XmlElement[] = []
  if (rangeAttributes.length > 0) {
    conditions.push(xmlElement(CALDAV_NS, "time-range", [], rangeAttributes))
  }
  for (const property of options.withoutProperties ?? []) {
    conditions.push(
      xmlElement(CALDAV_NS, "prop-filter", [xmlElement(CALDAV_NS, "is-not-defined")], [
        { namespace: "", name: "name", value: property },
      ]),
    )
  }
  const inner = xmlElement(
    CALDAV_NS,
    "comp-filter",
    conditions,
    [{ namespace: "", name: "name", value: options.component }],
  )
  const filter = xmlElement(CALDAV_NS, "filter", [
    xmlElement(CALDAV_NS, "comp-filter", [inner], [{
      namespace: "",
      name: "name",
      value: "VCALENDAR",
    }]),
  ])
  return serializeXml(
    xmlElement(CALDAV_NS, "calendar-query", [
      propElement(options.props ?? OBJECT_PROPS),
      filter,
    ]),
  )
}

/** A `calendar-multiget` REPORT body (RFC 4791 §7.9) for `hrefs`, written as given. */
export function calendarMultigetBody(
  hrefs: string[],
  props: XmlName[] = OBJECT_PROPS,
): string {
  return serializeXml(xmlElement(CALDAV_NS, "calendar-multiget", [
    propElement(props),
    ...hrefs.map((href) => xmlElement(DAV_NS, "href", [href])),
  ]))
}

/** Calendar collection properties written by {@link mkcalendarBody} and {@link proppatchBody}. */
export interface CalendarProps {
  /** The calendar's name as a person sees it. */
  displayName?: string
  /** Component names the calendar accepts, such as `["VTODO"]`. Only `MKCALENDAR` may set it. */
  components?: string[]
  /** A CSS colour such as `#3366ff`, stored in Apple's `calendar-color`. */
  color?: string
}

function calendarPropElements(props: CalendarProps): XmlElement[] {
  const out: XmlElement[] = []
  if (props.displayName !== undefined) {
    out.push(xmlElement(DAV_NS, "displayname", [props.displayName]))
  }
  if (props.components !== undefined) {
    out.push(xmlElement(
      CALDAV_NS,
      "supported-calendar-component-set",
      props.components.map((name) =>
        xmlElement(CALDAV_NS, "comp", [], [{
          namespace: "",
          name: "name",
          value: name,
        }])
      ),
    ))
  }
  if (props.color !== undefined) {
    out.push(xmlElement(APPLE_ICAL_NS, "calendar-color", [props.color]))
  }
  return out
}

/** A `MKCALENDAR` body (RFC 4791 §5.3.1). */
export function mkcalendarBody(props: CalendarProps): string {
  const prop = xmlElement(DAV_NS, "prop", calendarPropElements(props))
  return serializeXml(
    xmlElement(CALDAV_NS, "mkcalendar", [xmlElement(DAV_NS, "set", [prop])]),
  )
}

/** A `PROPPATCH` body that sets the given calendar properties (RFC 4918 §9.2). */
export function proppatchBody(
  props: Omit<CalendarProps, "components">,
): string {
  const prop = xmlElement(DAV_NS, "prop", calendarPropElements(props))
  return serializeXml(
    xmlElement(DAV_NS, "propertyupdate", [xmlElement(DAV_NS, "set", [prop])]),
  )
}
