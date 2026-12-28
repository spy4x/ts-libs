// Behaviour tests for the XML reader and the text escaper.

import { assert, assertEquals, assertThrows } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import {
  childElement,
  childElements,
  escapeXml,
  parseXml,
  textContent,
  type XmlElement,
  XmlErrorCode,
  type XmlResult,
} from "./xml.ts"

function output<T>(result: XmlResult<T>): T {
  assert(result.success, `expected success, got ${result.error?.message}`)
  return result.output
}

function errorCode<T>(result: XmlResult<T>): XmlErrorCode {
  assert(!result.success, "expected the document to be refused")
  return result.error.code
}

describe("parseXml", () => {
  it("decodes the five predefined entities, numeric references and CDATA", () => {
    const xml = `<a>&lt;&gt;&amp;&quot;&apos;&#65;&#x1F600;<![CDATA[<b>&amp;</b>]]></a>`
    assertEquals(textContent(output(parseXml(xml))), `<>&"'A😀<b>&amp;</b>`)
  })

  it("decodes entities in attribute values", () => {
    const root = output(parseXml(`<c name='a &amp; &quot;b&quot;'/>`))
    assertEquals(root.attributes, [{
      namespace: "",
      name: "name",
      value: `a & "b"`,
    }])
  })

  it("resolves prefixes per scope; a redeclared default namespace ends with its element", () => {
    const root = output(parseXml(
      `<p:a xmlns:p="urn:p" xmlns="urn:d"><b/><c xmlns="urn:e"><p:d/></c>` +
        `<q:e xmlns:q="urn:q"/><f/></p:a>`,
    ))
    const names = (element: XmlElement): string[] => [
      `${element.namespace} ${element.name}`,
      ...element.children.flatMap((child) => typeof child === "string" ? [] : names(child)),
    ]
    assertEquals(names(root), [
      "urn:p a",
      "urn:d b",
      "urn:e c",
      "urn:p d",
      "urn:q e",
      "urn:d f",
    ])
  })

  it("puts an unprefixed attribute in no namespace and a prefixed one in its namespace", () => {
    const root = output(
      parseXml(`<a xmlns="urn:d" xmlns:x="urn:x" k="1" x:k="2"/>`),
    )
    assertEquals(root.attributes, [
      { namespace: "", name: "k", value: "1" },
      { namespace: "urn:x", name: "k", value: "2" },
    ])
  })

  it("skips the declaration, comments, processing instructions and a byte order mark", () => {
    const xml = `\uFEFF<?xml version="1.0"?><!-- c --><a><?pi x?>t<!-- c -->u</a><!-- c -->\n`
    assertEquals(output(parseXml(xml)).children, ["tu"])
  })

  it("keeps carriage returns in text as sent", () => {
    assertEquals(textContent(output(parseXml(`<a>x\r\ny</a>`))), "x\r\ny")
  })

  it("refuses a DTD, even an empty one", () => {
    const xml = `<!DOCTYPE a [<!ENTITY e "boom">]><a>&e;</a>`
    assertEquals(errorCode(parseXml(xml)), XmlErrorCode.Forbidden)
    assertEquals(
      errorCode(parseXml(`<!DOCTYPE a><a/>`)),
      XmlErrorCode.Forbidden,
    )
  })

  it("refuses an entity that is not predefined", () => {
    assertEquals(errorCode(parseXml(`<a>&nbsp;</a>`)), XmlErrorCode.Forbidden)
    assertEquals(errorCode(parseXml(`<a b="&e;"/>`)), XmlErrorCode.Forbidden)
  })

  it("refuses a character reference to a character XML does not allow", () => {
    for (
      const reference of ["&#0;", "&#xD800;", "&#x110000;", "&#;", "&#xZZ;"]
    ) {
      assertEquals(
        errorCode(parseXml(`<a>${reference}</a>`)),
        XmlErrorCode.Malformed,
        reference,
      )
    }
  })

  it("refuses a document over the byte limit, counting UTF-8 bytes", () => {
    const xml = `<a>${"я".repeat(10)}</a>` // 7 + 20 bytes, 17 code units
    assertEquals(
      errorCode(parseXml(xml, { maxBytes: 26 })),
      XmlErrorCode.TooLarge,
    )
    assert(parseXml(xml, { maxBytes: 27 }).success)
  })

  it("refuses nesting deeper than the depth limit", () => {
    const xml = "<a>".repeat(5) + "</a>".repeat(5)
    assertEquals(
      errorCode(parseXml(xml, { maxDepth: 4 })),
      XmlErrorCode.TooLarge,
    )
    assert(parseXml(xml, { maxDepth: 5 }).success)
  })

  it("refuses documents that are not well-formed", () => {
    const cases = [
      "",
      "text",
      "<a>",
      "<a></b>",
      "<a/><b/>",
      "<a/>trailing",
      "<a b=c/>",
      `<a b="1" b="2"/>`,
      `<a b="<"/>`,
      "<p:a/>",
      "<a><![CDATA[x</a>",
      "<a><!-- x</a>",
      "<a>&amp</a>",
      "<:a/>",
      "</a>",
    ]
    for (const xml of cases) {
      assertEquals(
        errorCode(parseXml(xml)),
        XmlErrorCode.Malformed,
        JSON.stringify(xml),
      )
    }
  })

  it("refuses element and attribute names that are not XML names", () => {
    for (const xml of [`<a<b/>`, `<1a/>`, `<a\u0000b/>`, `<a 1b="v"/>`, `<p:/>`, `<:a/>`]) {
      assertEquals(errorCode(parseXml(xml)), XmlErrorCode.Malformed, JSON.stringify(xml))
    }
  })

  it("quotes at most 64 characters of the document in an error", () => {
    const result = parseXml(`<${"a".repeat(10_000)}<b/>`)
    assert(!result.success)
    assertEquals(result.error.message, `invalid name "${"a".repeat(64)}…"`)
  })

  it("refuses declarations that rebind the reserved xml and xmlns prefixes", () => {
    for (
      const declaration of [
        `xmlns:xml="urn:x"`,
        `xmlns:xmlns="urn:x"`,
        `xmlns:p="http://www.w3.org/2000/xmlns/"`,
        `xmlns="http://www.w3.org/2000/xmlns/"`,
        `xmlns:p="http://www.w3.org/XML/1998/namespace"`,
        `xmlns:p=""`,
      ]
    ) {
      assertEquals(errorCode(parseXml(`<a ${declaration}/>`)), XmlErrorCode.Malformed, declaration)
    }
  })

  it("resolves the xml prefix without a declaration", () => {
    const root = output(
      parseXml(`<a xml:lang="en"/>`),
    )
    assertEquals(root.attributes, [{
      namespace: "http://www.w3.org/XML/1998/namespace",
      name: "lang",
      value: "en",
    }])
  })

  it("refuses the same attribute written through two prefixes bound to one namespace", () => {
    const longUri = `urn:${"a".repeat(200_000)}`
    const cases = [
      `<a xmlns:p="urn:x" xmlns:q="urn:x" p:v="1" q:v="2"/>`,
      `<a xmlns:p="${longUri}" xmlns:q="${longUri}" p:v="1" q:v="2"/>`,
      `<a xmlns:p="urn:x"><b xmlns:q="urn:x" p:v="1" q:v="2"/></a>`,
      `<a xmlns:p="urn:x" xmlns:q="urn:y"><b xmlns:q="urn:x" p:v="1" q:v="2"/></a>`,
      `<a xmlns:p="urn:a&amp;b" xmlns:q="urn:a&amp;b" p:v="1" q:v="2"/>`,
    ]
    for (const xml of cases) {
      assertEquals(errorCode(parseXml(xml)), XmlErrorCode.Malformed, xml.slice(0, 80))
    }
  })

  it("allows attributes with the same local name after redeclaring an outer prefix", () => {
    const root = output(parseXml(
      `<a xmlns:p="urn:x" xmlns:q="urn:x"><b xmlns:q="urn:y" p:v="1" q:v="2"/></a>`,
    ))
    const child = childElement(root, "", "b")
    assert(child !== undefined)
    assertEquals(child.attributes, [
      { namespace: "urn:x", name: "v", value: "1" },
      { namespace: "urn:y", name: "v", value: "2" },
    ])
  })

  it("resolves explicit xml namespace declarations and rejects duplicate xml:lang", () => {
    const xmlNs = "http://www.w3.org/XML/1998/namespace"
    const root = output(parseXml(`<a xmlns:xml="${xmlNs}" xml:lang="en"/>`))
    assertEquals(root.attributes, [{ namespace: xmlNs, name: "lang", value: "en" }])
    assertEquals(
      errorCode(parseXml(`<a xmlns:xml="${xmlNs}" xml:lang="en" xml:lang="fr"/>`)),
      XmlErrorCode.Malformed,
    )
  })

  // Fixed budgets on large hostile inputs. Linear code parses each in well under a second; the
  // quadratic variants these tests guard against took six minutes or more (see the mutation lines
  // of the PR that added the reader to `@spy4x/caldav`), so the ten-second budget leaves room for
  // a loaded machine and is still far from them.
  const budgetMs = 10_000
  const maxBytes = 64 * 1024 * 1024
  const assertParsesWithin = (xml: string): XmlElement => {
    const start = performance.now()
    const root = output(parseXml(xml, { maxBytes }))
    const elapsed = performance.now() - start
    assert(elapsed < budgetMs, `parsing took ${elapsed.toFixed(0)} ms, budget ${budgetMs} ms`)
    return root
  }
  const declarations = (count: number, uri: (i: number) => string) =>
    Array.from({ length: count }, (_, i) => ` xmlns:p${i}="${uri(i)}"`).join("")

  it("parses a 10 MB flat document within its time budget", () => {
    const item = `<d:response><d:href>/a&amp;b.ics</d:href></d:response>`
    assertParsesWithin(`<d:multistatus xmlns:d="DAV:">${item.repeat(200_000)}</d:multistatus>`)
  })

  it("parses 80,000 root declarations over 80,000 children within its time budget", () => {
    assertParsesWithin(`<a${declarations(80_000, (i) => `urn:${i}`)}>${"<b/>".repeat(80_000)}</a>`)
  })

  it("parses 80,000 root declarations over 80,000 declaring children within its budget", () => {
    assertParsesWithin(
      `<r${declarations(80_000, () => "u")}>${`<a xmlns="u"/>`.repeat(80_000)}</r>`,
    )
  })

  it("parses 10,000 attributes on a 200 KB namespace URI within its time budget", () => {
    const uri = `urn:${"a".repeat(200_000)}`
    const attrs = Array.from({ length: 10_000 }, (_, i) => ` p:a${i}="1"`).join("")
    const root = assertParsesWithin(`<r xmlns:p="${uri}"${attrs}/>`)
    assertEquals(root.attributes.length, 10_000)
    assertEquals(root.attributes[0], { namespace: uri, name: "a0", value: "1" })
    assertEquals(root.attributes[9_999], { namespace: uri, name: "a9999", value: "1" })
  })
})

describe("childElements, childElement and textContent", () => {
  const root = output(parseXml(
    `<a xmlns="urn:a" xmlns:o="urn:o"><b>1</b><o:b>x</o:b>t<b>2<c>3</c></b></a>`,
  ))

  it("lists the children with the given namespace and name, in document order", () => {
    assertEquals(childElements(root, "urn:a", "b").map(textContent), ["1", "23"])
    assertEquals(childElements(root, "urn:o", "b").map(textContent), ["x"])
    assertEquals(childElements(root, "urn:a", "c"), [], "a grandchild is not a child")
  })

  it("returns the first matching child, or undefined when none matches", () => {
    assertEquals(childElement(root, "urn:a", "b")?.children, ["1"])
    assertEquals(childElement(root, "urn:a", "missing"), undefined)
    assertEquals(childElement(root, "", "b"), undefined, "the namespace must match")
  })

  it("joins all text under an element, nested elements included, untrimmed", () => {
    assertEquals(textContent(root), "1xt23")
    assertEquals(textContent(output(parseXml(`<a> x <b/> </a>`))), " x  ")
  })
})

describe("escapeXml", () => {
  it("escapes markup characters and carriage returns, and leaves other text as is", () => {
    assertEquals(
      escapeXml(`<a href="x">Tom & 'Jerry'</a>\r\n\t😀`),
      "&lt;a href=&quot;x&quot;&gt;Tom &amp; &apos;Jerry&apos;&lt;/a&gt;&#13;\n\t😀",
    )
  })

  it("round-trips any text and attribute value through parseXml", () => {
    const value = `<]]>&amp; "'\r\n\t😀`
    const root = output(parseXml(`<a v="${escapeXml(value)}">${escapeXml(value)}</a>`))
    assertEquals(textContent(root), value)
    assertEquals(root.attributes[0].value, value)
  })

  it("throws a RangeError on characters XML 1.0 cannot carry", () => {
    for (const bad of ["\u0001", "\u001f", "\ufffe", "\ud800", "a\udc00b"]) {
      assertThrows(() => escapeXml(bad), RangeError, undefined, JSON.stringify(bad))
    }
    assertThrows(() => escapeXml("a\u0001"), RangeError, "U+0001 cannot be written in XML")
    assertEquals(escapeXml("\ud83d\ude00"), "😀", "a surrogate pair is one valid character")
  })
})
