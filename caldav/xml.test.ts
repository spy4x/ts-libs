// Behaviour tests for the multistatus reader and the request builders. The recorded fixtures in
// `testdata/` are real responses from Stalwart 0.16 and Radicale 3.8 with the user, host and task
// text replaced.

import { assert, assertEquals, assertThrows } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import {
  APPLE_ICAL_NS,
  CALDAV_NS,
  calendarMultigetBody,
  calendarQueryBody,
  CALENDARSERVER_NS,
  childElement,
  DAV_NS,
  type DavResponse,
  getProp,
  getPropText,
  mkcalendarBody,
  parseMultistatus,
  parseXml,
  propfindBody,
  proppatchBody,
  serializeXml,
  textContent,
  type XmlElement,
  xmlElement,
  XmlErrorCode,
  type XmlResult,
} from "./xml.ts"

const fixture = (name: string) => Deno.readTextFile(new URL(`./testdata/${name}`, import.meta.url))

function output<T>(result: XmlResult<T>): T {
  assert(result.success, `expected success, got ${result.error?.message}`)
  return result.output
}

function errorCode<T>(result: XmlResult<T>): XmlErrorCode {
  assert(!result.success, "expected the document to be refused")
  return result.error.code
}

const byHref = (responses: DavResponse[], suffix: string) => {
  const found = responses.find((response) => response.href.endsWith(suffix))
  assert(found, `no response ending in ${suffix}`)
  return found
}

describe("parseMultistatus on recorded Stalwart responses", () => {
  it("reads the calendar home with A:/D: prefixes, quoted ctags and encoded hrefs", async () => {
    const responses = output(
      parseMultistatus(await fixture("stalwart-propfind-home.xml")),
    )
    assertEquals(responses.length, 6)
    const inbox = byHref(responses, "/1.0%20%2F%20Inbox/")
    assertEquals(inbox.href, "/dav/cal/user%40example.com/1.0%20%2F%20Inbox/")
    assertEquals(getPropText(inbox, DAV_NS, "displayname"), "1.0 / Inbox")
    assertEquals(getPropText(inbox, CALENDARSERVER_NS, "getctag"), `"5542"`)
    const resourcetype = getProp(inbox, DAV_NS, "resourcetype")
    assert(resourcetype && childElement(resourcetype, CALDAV_NS, "calendar"))
    const components = getProp(
      inbox,
      CALDAV_NS,
      "supported-calendar-component-set",
    )
    assertEquals(
      components?.children.map((comp) => typeof comp !== "string" && comp.attributes[0].value),
      ["VTODO", "VEVENT"],
    )
  })

  it("keeps each propstat's status and ignores properties under a 404 propstat", async () => {
    const responses = output(
      parseMultistatus(await fixture("stalwart-propfind-home.xml")),
    )
    const inbox = byHref(responses, "/1.0%20%2F%20Inbox/")
    assertEquals(inbox.propstats.map((propstat) => propstat.status), [
      200,
      404,
    ])
    assertEquals(inbox.propstats[1].props.map((prop) => prop.name), [
      "calendar-color",
      "calendar-order",
    ])
    assertEquals(getProp(inbox, APPLE_ICAL_NS, "calendar-color"), undefined)
  })

  it("decodes etags to their quoted form and CDATA calendar data byte for byte", async () => {
    const responses = output(
      parseMultistatus(await fixture("stalwart-calendar-query.xml")),
    )
    assertEquals(responses.length, 4)
    const first = responses[0]
    assertEquals(
      first.href,
      "/dav/cal/user%40example.com/1.0%20%2F%20Inbox/3715224104002452840.ics",
    )
    assertEquals(getPropText(first, DAV_NS, "getetag"), `"2636778518"`)
    const data = getPropText(first, CALDAV_NS, "calendar-data") ?? ""
    assert(data.startsWith("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n"))
    assert(data.endsWith("END:VCALENDAR\r\n"))
    const cyrillic = getPropText(responses[1], CALDAV_NS, "calendar-data") ??
      ""
    assert(cyrillic.includes("SUMMARY:🛒 Купить новые лампочки в коридор\r\n"))
  })

  it("reads a 404 propstat for a property the resource lacks", async () => {
    const [response] = output(
      parseMultistatus(await fixture("stalwart-propfind-404.xml")),
    )
    assertEquals(getPropText(response, DAV_NS, "getetag"), `"2235220860"`)
    assertEquals(response.propstats[1].status, 404)
    assertEquals(
      response.propstats[1].props[0].namespace,
      "urn:example:missing",
    )
    assertEquals(
      getProp(response, "urn:example:missing", "no-such-property"),
      undefined,
    )
  })

  it("reads the principal and the calendar home set", async () => {
    const [response] = output(
      parseMultistatus(await fixture("stalwart-propfind-principal.xml")),
    )
    const principal = getProp(response, DAV_NS, "current-user-principal")
    const home = getProp(response, CALDAV_NS, "calendar-home-set")
    assertEquals(
      principal && textContent(principal),
      "/dav/pal/user%40example.com/",
    )
    assertEquals(home && textContent(home), "/dav/cal/user%40example.com/")
  })
})

describe("parseMultistatus on recorded Radicale responses", () => {
  it("resolves the default DAV: namespace and decodes &amp; in a display name", async () => {
    const responses = output(
      parseMultistatus(await fixture("radicale-propfind-home.xml")),
    )
    const inbox = byHref(responses, "/inbox/")
    assertEquals(getPropText(inbox, DAV_NS, "displayname"), `Inbox & "Later"`)
    const home = byHref(responses, "/user%40example.com/")
    assertEquals(home.propstats.map((propstat) => propstat.status), [200, 404])
    assertEquals(getProp(home, DAV_NS, "displayname"), undefined)
  })

  it("decodes entity-escaped calendar data and keeps a file name that differs from the UID", async () => {
    const [response] = output(
      parseMultistatus(await fixture("radicale-calendar-query.xml")),
    )
    assertEquals(response.href, "/user%40example.com/inbox/task-file-name.ics")
    assertEquals(
      getPropText(response, DAV_NS, "getetag"),
      `"81aae0839f994b318c18c4acea1896b00dafa0de7cc42c881249abab455ed167"`,
    )
    const data = getPropText(response, CALDAV_NS, "calendar-data") ?? ""
    assert(data.includes("SUMMARY:Water the plants & <check> the soil\r\n"))
    assert(data.includes("UID:6c1f0e52-7a4b-4f7e-9c3d-2b8e5a1d0f43\r\n"))
  })

  it("reads a 404 propstat under a generated ns1 prefix", async () => {
    const [response] = output(
      parseMultistatus(await fixture("radicale-propfind-404.xml")),
    )
    assertEquals(response.propstats.map((propstat) => propstat.status), [
      200,
      404,
    ])
    assertEquals(
      response.propstats[1].props[0].namespace,
      "urn:example:missing",
    )
  })

  it("reads a 404 calendar-home-set next to a found principal", async () => {
    const [response] = output(
      parseMultistatus(await fixture("radicale-propfind-principal.xml")),
    )
    const principal = getProp(response, DAV_NS, "current-user-principal")
    assertEquals(principal && textContent(principal), "/user%40example.com/")
    assertEquals(getProp(response, CALDAV_NS, "calendar-home-set"), undefined)
  })
})

describe("parseMultistatus shape", () => {
  it("reads a response-level status and every href of a status-only response", () => {
    const xml = `<d:multistatus xmlns:d="DAV:"><d:response><d:href> /a.ics </d:href>` +
      `<d:href>/b.ics</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>` +
      `</d:multistatus>`
    const [response] = output(parseMultistatus(xml))
    assertEquals(response.hrefs, ["/a.ics", "/b.ics"])
    assertEquals(response.status, 404)
    assertEquals(response.propstats, [])
  })

  it("refuses a root element that is not DAV: multistatus", () => {
    const xml = `<multistatus xmlns="urn:other"/>`
    assertEquals(errorCode(parseMultistatus(xml)), XmlErrorCode.Malformed)
  })

  it("refuses a response without an href and a propstat without a status", () => {
    const noHref = `<multistatus xmlns="DAV:"><response><status>HTTP/1.1 200 OK</status>` +
      `</response></multistatus>`
    const noStatus = `<multistatus xmlns="DAV:"><response><href>/a</href><propstat><prop/>` +
      `</propstat></response></multistatus>`
    assertEquals(errorCode(parseMultistatus(noHref)), XmlErrorCode.Malformed)
    assertEquals(errorCode(parseMultistatus(noStatus)), XmlErrorCode.Malformed)
  })

  it("refuses a status line that is not an HTTP status", () => {
    const xml = `<multistatus xmlns="DAV:"><response><href>/a</href><propstat><prop/>` +
      `<status>200 OK</status></propstat></response></multistatus>`
    assertEquals(errorCode(parseMultistatus(xml)), XmlErrorCode.Malformed)
  })
})

describe("request builders", () => {
  it("round-trips any text and attribute value through serializeXml and parseXml", () => {
    // Fixed-seed generator: deterministic, covers every character the escaper handles.
    let seed = 0x2f6b1d
    const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
    const alphabet = [..."<>&\"' \t\r\nab;#x:я😀]]>"]
    for (let run = 0; run < 200; run++) {
      const value = Array.from(
        { length: 1 + Math.floor(random() * 30) },
        () => alphabet[Math.floor(random() * alphabet.length)],
      ).join("")
      const tree: XmlElement = {
        namespace: DAV_NS,
        name: "a",
        attributes: [{ namespace: "urn:x", name: "v", value }],
        children: [value],
      }
      assertEquals(
        output(parseXml(serializeXml(tree))),
        tree,
        JSON.stringify(value),
      )
    }
  })

  it("refuses element and attribute names that would inject markup", () => {
    const evil = "getetag/><D:evil/><D:x"
    assertThrows(() => propfindBody([{ namespace: DAV_NS, name: evil }]), TypeError)
    for (const name of ["a<b", "1a", "a b", "", "p:a"]) {
      assertThrows(() => serializeXml(xmlElement(DAV_NS, name)), TypeError, undefined, name)
      assertThrows(
        () => serializeXml(xmlElement(DAV_NS, "a", [], [{ namespace: "", name, value: "" }])),
        TypeError,
        undefined,
        name,
      )
    }
  })

  it("refuses an unprefixed xmlns attribute, which would redeclare the default namespace", () => {
    const tree = xmlElement(DAV_NS, "a", [xmlElement(DAV_NS, "b")], [{
      namespace: "",
      name: "xmlns",
      value: "urn:other",
    }])
    assertThrows(() => serializeXml(tree), TypeError)
  })

  it("refuses characters XML 1.0 cannot carry, in text and in attribute values", () => {
    for (const bad of ["\u0001", "\u001f", "\ufffe", "\ud800", "a\udc00b"]) {
      assertThrows(() => serializeXml(xmlElement(DAV_NS, "a", [bad])), RangeError)
      assertThrows(
        () => serializeXml(xmlElement(DAV_NS, "a", [], [{ namespace: "", name: "v", value: bad }])),
        RangeError,
      )
    }
    assertEquals(
      textContent(output(parseXml(serializeXml(xmlElement(DAV_NS, "a", ["😀\t\n"]))))),
      "😀\t\n",
    )
  })

  it("writes carriage returns, and line breaks and tabs in attributes, as references", () => {
    const tree = xmlElement(DAV_NS, "a", ["x\r\ny"], [{
      namespace: "",
      name: "v",
      value: "\r\n\t",
    }])
    const xml = serializeXml(tree)
    assert(xml.includes(`v="&#13;&#10;&#9;"`), xml)
    assert(xml.includes(`>x&#13;\ny<`), xml)
    assertEquals(output(parseXml(xml)), tree)
  })

  it("writes an xml:lang attribute without declaring the xml prefix", () => {
    const xmlNs = "http://www.w3.org/XML/1998/namespace"
    const tree = xmlElement(DAV_NS, "a", [], [{ namespace: xmlNs, name: "lang", value: "en" }])
    const xml = serializeXml(tree)
    assert(xml.includes(` xml:lang="en"`) && !xml.includes("xmlns:xml"), xml)
    assertEquals(output(parseXml(xml)), tree)
  })

  it("writes a PROPFIND that asks for each property in its namespace", () => {
    const body = propfindBody([
      { namespace: DAV_NS, name: "getetag" },
      { namespace: CALENDARSERVER_NS, name: "getctag" },
    ])
    const prop = childElement(output(parseXml(body)), DAV_NS, "prop")
    assertEquals(
      prop?.children.map((child) => typeof child !== "string" && child.namespace),
      [
        DAV_NS,
        CALENDARSERVER_NS,
      ],
    )
  })

  it("writes a calendar-query without a time range when none is given", () => {
    for (const timeRange of [undefined, {}]) {
      const body = calendarQueryBody({ component: "VTODO", timeRange })
      assert(!body.includes("time-range"), body)
      assert(body.includes(`name="VTODO"`), body)
    }
  })

  it("writes an is-not-defined prop-filter for each property the components must lack", () => {
    const body = calendarQueryBody({
      component: "VTODO",
      timeRange: { start: new Date(Date.UTC(2026, 9, 1)) },
      withoutProperties: ["COMPLETED"],
    })
    const root = output(parseXml(body))
    const outer = childElement(childElement(root, CALDAV_NS, "filter")!, CALDAV_NS, "comp-filter")!
    const inner = childElement(outer, CALDAV_NS, "comp-filter")!
    // RFC 4791 §9.7.1: time-range comes before prop-filter inside a comp-filter.
    assertEquals(
      inner.children.map((child) => typeof child === "string" ? child : child.name),
      ["time-range", "prop-filter"],
    )
    const filter = childElement(inner, CALDAV_NS, "prop-filter")!
    assertEquals(filter.attributes.map((a) => [a.name, a.value]), [["name", "COMPLETED"]])
    assert(childElement(filter, CALDAV_NS, "is-not-defined") !== undefined, body)
  })

  it("writes a calendar-query with the component and a UTC time range", () => {
    const body = calendarQueryBody({
      component: "VEVENT",
      timeRange: {
        start: new Date(Date.UTC(2026, 9, 1)),
        end: new Date(Date.UTC(2026, 10, 1)),
      },
    })
    const root = output(parseXml(body))
    assertEquals([root.namespace, root.name], [CALDAV_NS, "calendar-query"])
    const outer = childElement(
      childElement(root, CALDAV_NS, "filter")!,
      CALDAV_NS,
      "comp-filter",
    )!
    const inner = childElement(outer, CALDAV_NS, "comp-filter")!
    assertEquals(inner.attributes[0].value, "VEVENT")
    assertEquals(
      childElement(inner, CALDAV_NS, "time-range")?.attributes.map((a) => a.value),
      [
        "20261001T000000Z",
        "20261101T000000Z",
      ],
    )
  })

  it("writes multiget hrefs exactly as given, escaped", () => {
    const hrefs = ["/cal/user%40example.com/a%2Fb.ics", "/cal/x&y.ics"]
    const body = calendarMultigetBody(hrefs)
    assert(body.includes("/cal/x&amp;y.ics"))
    const root = output(parseXml(body))
    assertEquals(
      root.children.slice(1).map((href) => textContent(href as XmlElement)),
      hrefs,
    )
  })

  it("escapes a display name in MKCALENDAR and PROPPATCH bodies", () => {
    const name = `</D:displayname><D:owner>x</D:owner> & "quotes"`
    for (
      const body of [
        mkcalendarBody({ displayName: name, components: ["VTODO"] }),
        proppatchBody({ displayName: name, color: "#3366ff" }),
      ]
    ) {
      const root = output(parseXml(body))
      const prop = childElement(
        childElement(root, DAV_NS, "set")!,
        DAV_NS,
        "prop",
      )!
      assertEquals(getText(prop, DAV_NS, "displayname"), name)
      assertEquals(childElement(prop, DAV_NS, "owner"), undefined)
    }
  })
})

function getText(
  element: XmlElement,
  namespace: string,
  name: string,
): string | undefined {
  const child = childElement(element, namespace, name)
  return child && textContent(child)
}
