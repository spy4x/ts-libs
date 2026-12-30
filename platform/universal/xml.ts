/**
 * XML reader and text escaper: a namespace-aware parser for untrusted documents, with size and
 * depth limits, and an escaper for text and attribute values.
 *
 * The reader is a single forward pass over the text: no regular expression runs over the whole
 * document, so its time is linear in the input. It refuses a DTD and any entity other than the
 * five predefined ones and numeric references, so a document cannot expand itself, and it refuses
 * input over a size limit and elements nested deeper than a depth limit.
 *
 * Text is returned exactly as decoded, line breaks included: the reader does not apply XML's
 * CRLF-to-LF normalisation, so a payload whose wire format is CRLF keeps it.
 *
 * ```ts
 * import {
 *   childElement,
 *   escapeXml,
 *   parseXml,
 *   textContent,
 * } from "@spy4x/platform/universal/xml"
 *
 * const title = `Tom & "Jerry"`
 * const parsed = parseXml(`<feed xmlns="urn:example"><title>${escapeXml(title)}</title></feed>`)
 * if (!parsed.success) throw new Error(parsed.error.message)
 *
 * const element = childElement(parsed.output, "urn:example", "title")
 * if (element === undefined || textContent(element) !== title) throw new Error("title lost")
 * ```
 *
 * What the reader guarantees:
 *
 * - **Namespaces, not prefixes.** `<D:a xmlns:D="DAV:">` and `<a xmlns="DAV:">` both resolve to
 *   `{ namespace: "DAV:", name: "a" }`.
 * - **Decoded text.** The five predefined entities, numeric references and CDATA are decoded. Line
 *   breaks are kept as sent.
 * - **Refuses what it should.** A `<!DOCTYPE`, any other entity, a document over `maxBytes`
 *   (default 10 MiB) or nested deeper than `maxDepth` (default 64) is refused with an
 *   `XmlErrorCode`.
 *
 * @module
 */

const XML_NS = "http://www.w3.org/XML/1998/namespace"

/** Default size limit of {@link parseXml}: 10 MiB of UTF-8. */
export const DEFAULT_MAX_XML_BYTES: number = 10 * 1024 * 1024
/** Default nesting limit of {@link parseXml}. */
export const DEFAULT_MAX_XML_DEPTH: number = 64

/** Why a document was refused. */
export enum XmlErrorCode {
  /** The document is larger than `maxBytes` or nested deeper than `maxDepth`. */
  TooLarge = 1,
  /** The document declares a DTD or uses an entity other than the predefined ones. */
  Forbidden,
  /** The document is not well-formed, or not the expected shape. */
  Malformed,
}

/** A refused document: the code to branch on and a message for logs. */
export interface XmlError {
  /** Why the document was refused. */
  code: XmlErrorCode
  /** What was wrong, for the log. */
  message: string
}

/** The outcome of a parse: the value, or why the document was refused. */
export type XmlResult<T> =
  | { success: true; output: T; error: null }
  | { success: false; output: null; error: XmlError }

/** A namespace-qualified name. `namespace` is `""` for a name in no namespace. */
export interface XmlName {
  /** The namespace URI, such as `DAV:`; `""` for none. */
  namespace: string
  /** The local name, without a prefix. */
  name: string
}

/** An attribute with its namespace resolved. `xmlns` declarations are not listed. */
export interface XmlAttribute extends XmlName {
  /** The attribute's decoded value. */
  value: string
}

/** An element with its namespace resolved. Adjacent text and CDATA are merged into one string. */
export interface XmlElement extends XmlName {
  /** The element's attributes, in document order. */
  attributes: XmlAttribute[]
  /** The element's child elements and text, in document order. */
  children: XmlNode[]
}

/** A child of an element: another element, or decoded text. */
export type XmlNode = XmlElement | string

/** Limits for {@link parseXml}. */
export interface XmlParseOptions {
  /** Refuse a document longer than this many UTF-8 bytes. Default {@link DEFAULT_MAX_XML_BYTES}. */
  maxBytes?: number
  /** Refuse elements nested deeper than this. Default {@link DEFAULT_MAX_XML_DEPTH}. */
  maxDepth?: number
}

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

const PREDEFINED: Record<string, string> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: `"`,
  apos: "'",
}

/** Decode the five predefined entities and numeric character references in `raw`. */
function decodeEntities(raw: string): string {
  let at = raw.indexOf("&")
  if (at === -1) return raw
  let out = ""
  let from = 0
  while (at !== -1) {
    const end = raw.indexOf(";", at)
    if (end === -1) {
      fail(XmlErrorCode.Malformed, "an `&` is not followed by an entity")
    }
    const entity = raw.slice(at + 1, end)
    out += raw.slice(from, at)
    if (entity.startsWith("#")) {
      const hex = entity[1] === "x"
      const digits = entity.slice(hex ? 2 : 1)
      const valid = hex ? /^[0-9a-fA-F]{1,6}$/.test(digits) : /^[0-9]{1,7}$/.test(digits)
      const code = valid ? parseInt(digits, hex ? 16 : 10) : -1
      const allowed = code === 0x9 || code === 0xa || code === 0xd ||
        (code >= 0x20 && code <= 0xd7ff) ||
        (code >= 0xe000 && code <= 0xfffd) ||
        (code >= 0x10000 && code <= 0x10ffff)
      if (!allowed) {
        fail(XmlErrorCode.Malformed, `invalid character reference &${clip(entity)};`)
      }
      out += String.fromCodePoint(code)
    } else if (Object.hasOwn(PREDEFINED, entity)) {
      out += PREDEFINED[entity]
    } else {
      fail(
        XmlErrorCode.Forbidden,
        `entity &${clip(entity)}; is not one of the predefined five`,
      )
    }
    from = end + 1
    at = raw.indexOf("&", from)
  }
  return out + raw.slice(from)
}

/** The UTF-8 length of `text`, without allocating an encoded copy. */
function utf8Length(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i)
    if (unit < 0x80) bytes += 1
    else if (unit < 0x800) bytes += 2
    else if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
      bytes += 4
      i++
    } else bytes += 3
  }
  return bytes
}

const isSpace = (char: string) => char === " " || char === "\t" || char === "\n" || char === "\r"

const XMLNS_NS = "http://www.w3.org/2000/xmlns/"

/**
 * An XML name without a colon (an NCName), simplified to the ranges that matter here: a letter,
 * `_` or any non-ASCII character first, then also digits, `-` and `.`. Run on one name at a time.
 */
const NC_NAME = /^[A-Za-z_\u00C0-\uFFFF][A-Za-z0-9_.\-\u00B7\u00C0-\uFFFF]*$/

/** A namespace URI paired with a per-document numeric ID so attribute dedup keys stay short. */
interface NamespaceBinding {
  uri: string
  id: number
}

const NO_NAMESPACE: NamespaceBinding = { uri: "", id: 0 }
const XML_NAMESPACE: NamespaceBinding = { uri: XML_NS, id: 1 }

/**
 * An open element and the namespaces it declares itself. Scopes are not copied: a prefix is
 * resolved by walking up the open elements, at most `maxDepth` of them, so the cost per name is
 * bounded however many declarations the document makes.
 */
interface OpenElement {
  qname: string
  element: XmlElement
  declared: Map<string, NamespaceBinding> | null
}

/** Split `prefix:local`, refusing anything that is not a valid qualified name. */
function splitQName(qname: string): [string, string] {
  const colon = qname.indexOf(":")
  const prefix = colon === -1 ? "" : qname.slice(0, colon)
  const local = colon === -1 ? qname : qname.slice(colon + 1)
  if ((colon !== -1 && !NC_NAME.test(prefix)) || !NC_NAME.test(local)) {
    fail(XmlErrorCode.Malformed, `invalid name "${clip(qname)}"`)
  }
  return [prefix, local]
}

/** The namespace bound to `prefix` ("" for the default) by `own` or the open elements. */
function lookupPrefix(
  stack: OpenElement[],
  own: Map<string, NamespaceBinding> | null,
  prefix: string,
): NamespaceBinding | undefined {
  const mine = own?.get(prefix)
  if (mine !== undefined) return mine
  for (let i = stack.length - 1; i >= 0; i--) {
    const found = stack[i].declared?.get(prefix)
    if (found !== undefined) return found
  }
  if (prefix === "xml") return XML_NAMESPACE
  return prefix === "" ? NO_NAMESPACE : undefined
}

function resolvePrefix(
  stack: OpenElement[],
  own: Map<string, NamespaceBinding> | null,
  prefix: string,
  qname: string,
): NamespaceBinding {
  const namespace = lookupPrefix(stack, own, prefix)
  if (namespace === undefined) {
    fail(XmlErrorCode.Malformed, `unbound prefix in "${clip(qname)}"`)
  }
  return namespace as NamespaceBinding
}

/** Refuse the declarations the Namespaces spec forbids: rebinding `xml` or `xmlns`. */
function checkDeclaration(prefix: string, namespace: string): void {
  const reserved = prefix === "xml" ? namespace !== XML_NS : prefix === "xmlns" ||
    namespace === XMLNS_NS || (namespace === XML_NS && prefix !== "xml")
  if (reserved) fail(XmlErrorCode.Malformed, `reserved namespace binding for "${clip(prefix)}"`)
  if (prefix !== "" && namespace === "") {
    fail(XmlErrorCode.Malformed, `empty namespace for xmlns:${clip(prefix)}`)
  }
}

/**
 * Parse an XML document into a tree of elements with resolved namespaces.
 *
 * Accepts the XML declaration, processing instructions and comments (all skipped), CDATA sections,
 * the five predefined entities and numeric references. Refuses a `<!DOCTYPE`, any other entity, a
 * document over `maxBytes` and nesting deeper than `maxDepth`.
 */
export function parseXml(
  text: string,
  options: XmlParseOptions = {},
): XmlResult<XmlElement> {
  try {
    return { success: true, output: tokenize(text, options), error: null }
  } catch (error) {
    if (!(error instanceof XmlFailure)) throw error
    return {
      success: false,
      output: null,
      error: { code: error.code, message: error.message },
    }
  }
}

function tokenize(text: string, options: XmlParseOptions): XmlElement {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_XML_BYTES
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_XML_DEPTH
  // A UTF-16 code unit is never more than its UTF-8 bytes, so the cheap check can only refuse.
  if (text.length > maxBytes || utf8Length(text) > maxBytes) {
    fail(XmlErrorCode.TooLarge, `document is larger than ${maxBytes} bytes`)
  }
  const stack: OpenElement[] = []
  const namespaceIds = new Map<string, number>([["", 0], [XML_NS, 1]])
  let nextNamespaceId = 2
  let root: XmlElement | null = null
  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0

  const internNamespace = (uri: string): NamespaceBinding => {
    let id = namespaceIds.get(uri)
    if (id === undefined) {
      id = nextNamespaceId++
      namespaceIds.set(uri, id)
    }
    return { uri, id }
  }

  const addText = (value: string) => {
    const top = stack.at(-1)
    if (top === undefined) {
      for (const char of value) {
        if (!isSpace(char)) {
          fail(XmlErrorCode.Malformed, "text outside the root element")
        }
      }
      return
    }
    if (value === "") return
    const children = top.element.children
    const last = children.length - 1
    if (typeof children[last] === "string") children[last] += value
    else children.push(value)
  }

  const skipTo = (marker: string, what: string): number => {
    const end = text.indexOf(marker, pos)
    if (end === -1) fail(XmlErrorCode.Malformed, `unterminated ${what}`)
    return end + marker.length
  }

  while (pos < text.length) {
    const lt = text.indexOf("<", pos)
    if (lt === -1) {
      addText(decodeEntities(text.slice(pos)))
      break
    }
    if (lt > pos) addText(decodeEntities(text.slice(pos, lt)))
    pos = lt
    if (text.startsWith("<?", pos)) {
      pos = skipTo("?>", "processing instruction")
    } else if (text.startsWith("<!--", pos)) {
      pos = skipTo("-->", "comment")
    } else if (text.startsWith("<![CDATA[", pos)) {
      if (stack.length === 0) {
        fail(XmlErrorCode.Malformed, "CDATA outside the root element")
      }
      const start = pos + 9
      pos = skipTo("]]>", "CDATA section")
      addText(text.slice(start, pos - 3))
    } else if (text.startsWith("<!", pos)) {
      fail(
        XmlErrorCode.Forbidden,
        "a DTD or markup declaration is not accepted",
      )
    } else if (text.startsWith("</", pos)) {
      const end = skipTo(">", "end tag")
      const qname = text.slice(pos + 2, end - 1).trimEnd()
      const open = stack.pop()
      if (open === undefined || open.qname !== qname) {
        fail(XmlErrorCode.Malformed, `unexpected end tag </${clip(qname)}>`)
      }
      pos = end
    } else {
      pos = readStartTag(pos + 1)
    }
  }
  if (root === null) fail(XmlErrorCode.Malformed, "no root element")
  if (stack.length > 0) {
    fail(XmlErrorCode.Malformed, `unclosed element <${clip(stack.at(-1)?.qname ?? "")}>`)
  }
  return root as unknown as XmlElement

  /** Scan through the closing bracket, decoding values before resolving any names. */
  function scanStartTag(from: number) {
    let at = from
    while (
      at < text.length && !isSpace(text[at]) && text[at] !== ">" &&
      text[at] !== "/"
    ) at++
    const qname = text.slice(from, at)
    if (qname === "") fail(XmlErrorCode.Malformed, "an element has no name")
    const rawAttributes: [string, string][] = []
    let selfClosing = false
    for (;;) {
      while (at < text.length && isSpace(text[at])) at++
      if (at >= text.length) {
        fail(XmlErrorCode.Malformed, `unterminated start tag <${clip(qname)}`)
      }
      if (text[at] === ">") break
      if (text.startsWith("/>", at)) {
        selfClosing = true
        at++
        break
      }
      const nameStart = at
      while (
        at < text.length && !isSpace(text[at]) && !"=/>".includes(text[at])
      ) at++
      const name = text.slice(nameStart, at)
      while (at < text.length && isSpace(text[at])) at++
      if (name === "" || text[at] !== "=") {
        fail(XmlErrorCode.Malformed, `bad attribute in <${clip(qname)}`)
      }
      at++
      while (at < text.length && isSpace(text[at])) at++
      const quote = text[at]
      if (quote !== `"` && quote !== "'") {
        fail(XmlErrorCode.Malformed, `unquoted attribute ${clip(name)}`)
      }
      const close = text.indexOf(quote, at + 1)
      if (close === -1) {
        fail(XmlErrorCode.Malformed, `unterminated attribute ${clip(name)}`)
      }
      const raw = text.slice(at + 1, close)
      if (raw.includes("<")) {
        fail(XmlErrorCode.Malformed, `"<" in attribute ${clip(name)}`)
      }
      rawAttributes.push([name, decodeEntities(raw)])
      at = close + 1
    }
    return { qname, rawAttributes, selfClosing, end: at + 1 }
  }

  /** Check raw names for duplicates and collect declarations for the entire tag. */
  function collectDeclarations(rawAttributes: [string, string][]) {
    let declared: Map<string, NamespaceBinding> | null = null
    const seen = new Set<string>()
    for (const [name, value] of rawAttributes) {
      if (seen.has(name)) {
        fail(XmlErrorCode.Malformed, `duplicate attribute ${clip(name)}`)
      }
      seen.add(name)
      if (name !== "xmlns" && !name.startsWith("xmlns:")) continue
      const declaredPrefix = name === "xmlns" ? "" : splitQName(name)[1]
      checkDeclaration(declaredPrefix, value)
      declared ??= new Map()
      declared.set(declaredPrefix, internNamespace(value))
    }
    return declared
  }

  /** Resolve attribute names without applying the default namespace. */
  function resolveAttributes(
    rawAttributes: [string, string][],
    declared: Map<string, NamespaceBinding> | null,
  ): XmlAttribute[] {
    const attributes: XmlAttribute[] = []
    const attributeNames = new Set<string>()
    for (const [name, value] of rawAttributes) {
      if (name === "xmlns" || name.startsWith("xmlns:")) continue
      const [attributePrefix, attributeLocal] = splitQName(name)
      const binding = attributePrefix === ""
        ? NO_NAMESPACE
        : resolvePrefix(stack, declared, attributePrefix, name)
      // Two prefixes bound to one namespace still name the same attribute.
      const key = `${binding.id} ${attributeLocal}`
      if (attributeNames.has(key)) fail(XmlErrorCode.Malformed, `duplicate attribute ${clip(name)}`)
      attributeNames.add(key)
      attributes.push({ namespace: binding.uri, name: attributeLocal, value })
    }
    return attributes
  }

  /** Attach the element and keep its scope open unless the tag closes itself. */
  function readStartTag(from: number): number {
    const { qname, rawAttributes, selfClosing, end } = scanStartTag(from)
    if (stack.length === 0 && root !== null) {
      fail(XmlErrorCode.Malformed, "more than one root element")
    }
    if (stack.length >= maxDepth) {
      fail(XmlErrorCode.TooLarge, `elements nested deeper than ${maxDepth}`)
    }
    const declared = collectDeclarations(rawAttributes)
    const [prefix, local] = splitQName(qname)
    const element: XmlElement = {
      namespace: resolvePrefix(stack, declared, prefix, qname).uri,
      name: local,
      attributes: resolveAttributes(rawAttributes, declared),
      children: [],
    }
    const parent = stack.at(-1)
    if (parent === undefined) root = element
    else parent.element.children.push(element)
    if (!selfClosing) stack.push({ qname, element, declared })
    return end
  }
}

/** The child elements of `element` named `namespace`/`name`, in document order. */
export function childElements(
  element: XmlElement,
  namespace: string,
  name: string,
): XmlElement[] {
  return element.children.filter((child): child is XmlElement =>
    typeof child !== "string" && child.namespace === namespace &&
    child.name === name
  )
}

/** The first child element of `element` named `namespace`/`name`. */
export function childElement(
  element: XmlElement,
  namespace: string,
  name: string,
): XmlElement | undefined {
  return childElements(element, namespace, name)[0]
}

/** All text under `element`, in document order, with nothing trimmed. */
export function textContent(element: XmlElement): string {
  let out = ""
  for (const child of element.children) {
    out += typeof child === "string" ? child : textContent(child)
  }
  return out
}

/** Characters XML 1.0 cannot carry at all, not even as a reference, and lone surrogates. */
const NOT_XML_CHAR = new RegExp(
  [
    // deno-lint-ignore no-control-regex -- matching control characters is the point
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/,
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/, // a high surrogate without its low half
    /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/, // a low surrogate without its high half
  ].map((part) => part.source).join("|"),
)

const ESCAPE_FOR: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
  "\r": "&#13;",
}

/**
 * Escape text for an XML element body or a double-quoted attribute value. A carriage return is
 * written as `&#13;` so that a reader's line-ending normalisation cannot drop it. Throws a
 * `RangeError` on a character XML 1.0 cannot carry, such as U+0001 or a lone surrogate.
 */
export function escapeXml(value: string): string {
  const bad = NOT_XML_CHAR.exec(value)
  if (bad !== null) {
    const code = bad[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")
    throw new RangeError(`U+${code} cannot be written in XML`)
  }
  return value.replace(/[&<>"'\r]/g, (char) => ESCAPE_FOR[char])
}
