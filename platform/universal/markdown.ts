/**
 * Markdown to safe HTML for public pages, with `linkImages` to link images to their files.
 *
 * - **Raw HTML is shown, never run.** An HTML block or inline tag in the source (`<script>`,
 *   `<img onerror>`, `<iframe>`) is escaped and appears as text.
 * - **Link and image addresses are allowed only for `http`, `https`, `mailto` and relative
 *   paths.** Anything else (`javascript:`, `data:`, `vbscript:`) is dropped: a link keeps its text
 *   without the link, an image becomes its alt text. The scheme is read the way a browser reads it,
 *   after removing the tabs, line breaks and outer control characters a browser ignores. With
 *   the `httpsOnly` option, `http` and protocol-relative `//host` addresses are dropped the same
 *   way.
 * - **Every attribute value is escaped** for the double-quoted attribute it goes into.
 * - **An external link** (`http`, `https` or protocol-relative `//host`) gets
 *   `rel="noopener noreferrer"`, and every image `loading="lazy" decoding="async"`. A link that
 *   starts `/\host` or `\\host` gets it too, as a safety net: the printed address encodes `\` as
 *   `%5C`, so it stays on the site, and `httpsOnly` drops it all the same.
 * - **Every heading gets a stable `id`** from its text ({@link slugify}); a repeat gets `-2`,
 *   `-3`. The headings come back in page order for an "On this page" list, their text with every
 *   entity decoded (`&eacute;` reads `é`), except inside a code span or after a backslash, where
 *   the author asked for the characters as written. A reference to no character (`&#0;`, a lone
 *   surrogate, past U+10FFFF) reads `�`, as a browser shows it. Image alt text follows the same
 *   rules. The `idPrefix` option puts a prefix such as `h-`
 *   before every id, so a heading named `location` cannot share its id with a browser global.
 * - **A line break inside a paragraph is dropped between two CJK characters** (Chinese,
 *   Japanese, their punctuation), so wrapped CJK text shows no stray space; next to anything
 *   else, Korean Hangul included, it stays a break that reads as a space.
 *
 * Both functions take the same optional {@link MarkdownOptions}; with none, the output is as
 * described above.
 *
 * {@link renderMarkdownSegments} renders the same HTML and also splits it around component tags,
 * lines such as `<Chart year={2026} />`, so a page can put an interactive component between the
 * chunks.
 *
 * Parsing is `marked` with GitHub-flavoured Markdown (tables, task lists, strikethrough, bare
 * `www.` and e-mail autolinks). Kept out of the `@spy4x/platform` root export so that importing
 * the package does not load `marked`. A task-list box is disabled and named by its state, in
 * English: "Done" when checked, "Not done" otherwise.
 *
 * `renderMarkdownSegments` renders like `renderMarkdown` and splits the HTML around component tags: a
 * self-closing tag alone on a top-level line, its name starting with a capital, its props JSON in
 * braces or text in double quotes. The library has no list of components and checks no props; the
 * page maps each tag to its component and validates the props with that component's schema. A tag in
 * a code block stays code. A line that starts like a tag but does not read as one, or a tag in a list
 * or a quote, renders as nothing and comes back in `problems` with its line, its tag, an English
 * `message` and a `code` an editor can translate: `nested` for a tag in a list or a quote, `syntax`
 * for a line that does not read:
 *
 * ```tsx ignore
 * import { renderMarkdownSegments } from "@spy4x/platform/universal/markdown"
 *
 * const { segments, problems } = renderMarkdownSegments(post.body)
 * if (problems.length) throw new Error(problems.map((p) => `line ${p.line}: ${p.message}`).join("\n"))
 * // "<RunsCalculator saving={15} />" on its own line becomes
 * // { kind: "component", tag: "RunsCalculator", props: { saving: 15 }, line: 7 }
 * const body = segments.map((s) =>
 *   s.kind === "html"
 *     ? <div dangerouslySetInnerHTML={{ __html: s.html }} />
 *     : <Figure tag={s.tag} props={s.props} /> // looks the tag up and validates the props
 * )
 * ```
 *
 * Props are data, never HTML: a string prop comes back as written, so render it as text or an
 * attribute, which Preact escapes.
 *
 * @module
 */

import { Marked, Parser, TextRenderer, type Token, type Tokens } from "marked"
import { unescape } from "@std/html/entities"
import entityList from "@std/html/named-entity-list.json" with { type: "json" }
import { escapeHtml } from "@spy4x/email/html"
import { slugify } from "./text.ts"

/** `unescape`'s options with the HTML spec's full named entity list. */
const entities = { entityList }

/** How {@link renderMarkdown} and {@link renderMarkdownSegments} render. Every field is optional. */
export interface MarkdownOptions {
  /**
   * Put before every heading id, in the HTML and in `headings`, such as `"h-"`: a heading named
   * `location` then gets `h-location`, which no page script can mistake for the browser global
   * `window.location`. A repeat still gets `-2`, `-3` after the prefixed id. Default: none.
   */
  idPrefix?: string
  /**
   * Drop plain `http:` and protocol-relative `//host` addresses like a disallowed scheme: the
   * link keeps its text, the image becomes its alt text. A bare `www.` autolink, which `marked`
   * links over `http`, stays text too. Default: `false`, so `http` links render.
   */
  httpsOnly?: boolean
  /**
   * Link images to their own root-relative or HTTPS address unless the alt text is blank
   * or the image is already in a Markdown link. Defaults to false.
   */
  linkImages?: boolean
}

/** One heading of a rendered document, for its table of contents. */
export interface MarkdownHeading {
  /** 1 for `#`, 2 for `##`, and so on. */
  depth: number
  /** The heading's `id` in the HTML, without `#`. */
  id: string
  /** The heading's plain text, not escaped: escape it once where you print it. */
  text: string
}

/** What {@link renderMarkdown} returns. */
export interface RenderedMarkdown {
  /** The document as HTML, with no raw HTML and no unsafe address in it. */
  html: string
  /** Every heading in page order, with the `id` its element carries. */
  headings: MarkdownHeading[]
}

/** The schemes a link or image may use; any other scheme drops the address. */
const ALLOWED_SCHEMES = new Set(["http", "https", "mailto"])
/** A URL scheme as the URL parser reads it: a letter, then letters, digits, `+`, `-` or `.`. */
const SCHEME = /^([a-z][a-z0-9+.-]*):/i
/** Characters the URL parser removes anywhere in an address. */
const URL_REMOVED = /[\t\n\r]/g
/** C0 controls and spaces the URL parser trims from both ends of an address. */
// deno-lint-ignore no-control-regex
const URL_TRIMMED = /^[\u0000- ]+|[\u0000- ]+$/g

const HTML_ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}

/**
 * `value` with `<>"'` escaped, and `&` too unless it starts an entity reference, so text the
 * author wrote as `&copy;` still shows `©`. Safe in element text and a quoted attribute.
 */
function escapeText(value: string): string {
  return value.replace(
    /[<>"']|&(?!#\d{1,7};|#[Xx][a-fA-F0-9]{1,6};|\w+;)/g,
    (char) => HTML_ENTITIES[char],
  )
}

/** A character reference with its `;`: named, decimal or hexadecimal. */
const ENTITY_REFERENCE = /&(?:[A-Za-z][A-Za-z0-9]{1,31}|#\d{1,7}|#[Xx][0-9A-Fa-f]{1,6});/g

/**
 * Turns the entity references `marked`'s plain-text renderer leaves (`&amp;`, `&eacute;`,
 * `&#233;`) into characters, in one pass: `&amp;eacute;` becomes the text `&eacute;`, never `é`.
 * An unknown name stays as written. The result is plain text, never HTML.
 */
function decodeText(value: string): string {
  return value.replace(ENTITY_REFERENCE, (ref) => {
    if (ref[1] !== "#") return unescape(ref, entities)
    const hex = ref[2] === "x" || ref[2] === "X"
    const code = parseInt(ref.slice(hex ? 3 : 2, -1), hex ? 16 : 10)
    // NUL, a lone surrogate half or a code past Unicode is no character: the HTML spec reads it
    // as U+FFFD, and a raw NUL or half pair must not reach the heading text a caller stores.
    if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "�"
    return String.fromCodePoint(code)
  })
}

/**
 * `marked`'s plain-text renderer, except that a code span and a backslash escape come out with
 * `&` as `&amp;`, so {@link decodeText} gives back the characters the author wrote there:
 * `` `&eacute;` `` and `\&eacute;` read `&eacute;`, never `é`.
 */
class PlainTextRenderer extends TextRenderer {
  readonly #parser = new Parser()

  override strong({ tokens }: Tokens.Strong): string {
    // The default renderer returns the source between the markers, including code backticks.
    return this.#parser.parseInline(tokens, this)
  }
  override codespan({ text }: Tokens.Codespan): string {
    return text.replaceAll("&", "&amp;")
  }
  override text(token: Tokens.Text | Tokens.Escape | Tokens.Tag): string {
    return token.type === "escape" ? token.text.replaceAll("&", "&amp;") : token.text
  }
}
const plainText = new PlainTextRenderer()

/** A link or image address that passed the scheme check, ready for an attribute. */
interface SafeUrl {
  /** Escaped for a double-quoted attribute. */
  attribute: string
  /**
   * Gets `rel`: `http`, `https` or protocol-relative (`//`). A `/\` or `\\` start counts too, as a
   * safety net, though its printed `%5C` keeps it on the site.
   */
  external: boolean
}

/**
 * The address a browser would follow for `href`, or `null` when its scheme is not allowed.
 *
 * The check runs on the address a browser would see — tabs and line breaks removed, control
 * characters and spaces trimmed — and that same address is what gets printed, fully escaped, so
 * no entity in the source can turn into a scheme after the check. With `httpsOnly`, `http` and a
 * protocol-relative start (two slashes, a browser counting `\` as `/`) are refused too.
 */
function safeUrl(href: string, httpsOnly: boolean): SafeUrl | null {
  const cleaned = href.replace(URL_REMOVED, "").replace(URL_TRIMMED, "")
  const scheme = SCHEME.exec(cleaned)?.[1].toLowerCase()
  if (scheme !== undefined && !ALLOWED_SCHEMES.has(scheme)) return null
  const protocolRelative = /^[/\\]{2}/.test(cleaned)
  if (httpsOnly && (scheme === "http" || protocolRelative)) return null
  let encoded: string
  try {
    // Percent-encodes spaces and non-ASCII like `marked` does, keeping existing `%XX` escapes.
    encoded = encodeURI(cleaned).replace(/%25([0-9a-fA-F]{2})/g, "%$1")
  } catch {
    return null // A lone surrogate: not an address anything can follow.
  }
  return {
    attribute: escapeHtml(encoded),
    external: scheme === "http" || scheme === "https" || protocolRelative,
  }
}

/**
 * A character that takes no space before a line break in CJK text: Han, Hiragana, Katakana and
 * Bopomofo (with the marks they share, such as `ー`), CJK punctuation and full-width forms. Hangul
 * is left out: Korean separates words with spaces, so a break there still reads as one.
 */
const CJK = `[\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}\\p{scx=Bopomofo}\\u3000-\\u303F` +
  `\\uFF00-\\uFF9F\\uFFE0-\\uFFEF]`
/** A soft line break with a CJK character on both sides. Each lookaround reads one character. */
const CJK_BREAK = new RegExp(`(?<=${CJK})\\n(?=${CJK})`, `gu`)

/** The first or last character of the text `token` renders, or `""` for a code span, an image. */
function edgeChar(token: Token | undefined, last: boolean): string {
  if (token === undefined) return ``
  if (token.type === `text` && !(`tokens` in token && token.tokens)) {
    const text: string = token.text
    const chars = Array.from(last ? text.slice(-2) : text.slice(0, 2))
    return (last ? chars.at(-1) : chars[0]) ?? ``
  }
  if (`tokens` in token && token.tokens) {
    const children = token.tokens
    return edgeChar(last ? children.at(-1) : children[0], last)
  }
  return ``
}

/**
 * Drops each soft line break in `tokens` (one inline run) that has a CJK character on both sides,
 * looking into the neighbouring token when the break is at the edge of a text token, so
 * `**今日**\n晴れ` joins too. Browsers other than Firefox show such a break as a space.
 */
function joinCjkBreaks(tokens: Token[]): void {
  tokens.forEach((token, i) => {
    if (token.type !== `text` || (`tokens` in token && token.tokens)) return
    if (!token.text.includes(`\n`)) return
    const before = edgeChar(tokens[i - 1], true)
    const after = edgeChar(tokens[i + 1], false)
    const joined = (before + token.text + after).replace(CJK_BREAK, ``)
    token.text = joined.slice(before.length, joined.length - after.length)
  })
}

/**
 * {@link joinCjkBreaks} on the children of `token`. `parse` runs it on every token as a
 * `walkTokens` hook; a caller that runs `lexer` and `parser` itself calls it in its own walk.
 */
function joinCjkBreaksBelow(token: Token): void {
  if (`tokens` in token && token.tokens) joinCjkBreaks(token.tokens)
}

function anchor(url: SafeUrl, inner: string, titleAttr = ""): string {
  const rel = url.external ? ` rel="noopener noreferrer"` : ""
  return `<a href="${url.attribute}"${titleAttr}${rel}>${inner}</a>`
}

/**
 * A `Marked` instance with the safe renderer, which pushes each heading it renders onto
 * `headings`. Heading ids are unique within one instance, so each render makes its own.
 */
function safeMarked(headings: MarkdownHeading[], options: MarkdownOptions): Marked {
  const { idPrefix = "", httpsOnly = false } = options
  let linkDepth = 0
  const usedIds = new Set<string>()
  const nextSuffix = new Map<string, number>()

  /** `base`, or the first of `base-2`, `base-3`, … no earlier heading took. */
  const uniqueId = (base: string): string => {
    let id = base
    if (usedIds.has(base)) {
      let n = nextSuffix.get(base) ?? 2
      do id = `${base}-${n++}`
      while (usedIds.has(id))
      nextSuffix.set(base, n)
    }
    usedIds.add(id)
    return id
  }

  const marked = new Marked({ gfm: true, async: false })
  marked.use({
    walkTokens: joinCjkBreaksBelow,
    renderer: {
      html({ text, block }: Tokens.HTML | Tokens.Tag) {
        return block ? `<p>${escapeHtml(text.trimEnd())}</p>\n` : escapeHtml(text)
      },
      text(token: Tokens.Text | Tokens.Escape) {
        // After an inline tag such as `<code>`, `marked` flags the following text as already
        // escaped and would print it raw. The tag itself is escaped above, so that text is plain
        // text and is escaped like any other.
        if ("escaped" in token && token.escaped && !token.tokens) return escapeText(token.text)
        return false
      },
      link({ href, title, tokens }: Tokens.Link) {
        linkDepth++
        const inner = this.parser.parseInline(tokens)
        linkDepth--
        const url = safeUrl(href, httpsOnly)
        if (url === null) return inner
        const titleAttr = title ? ` title="${escapeText(title)}"` : ""
        return anchor(url, inner, titleAttr)
      },
      image({ href, title, text, tokens }: Tokens.Image) {
        const alt = escapeText(
          tokens ? this.parser.parseInline(tokens, plainText) : text,
        )
        const url = safeUrl(href, httpsOnly)
        if (url === null) return alt
        const titleAttr = title ? ` title="${escapeText(title)}"` : ""
        const img = `<img src="${url.attribute}" alt="${alt}"${titleAttr}` +
          ` loading="lazy" decoding="async">`
        if (!options.linkImages || linkDepth || !decodeText(alt).trim()) return img
        const eligible = url.external
          ? /^https:\/\//i.test(url.attribute)
          : url.attribute.startsWith("/")
        return eligible ? anchor(url, img) : img
      },
      checkbox({ checked }: Tokens.Checkbox) {
        // `marked` writes the task-list box with no name, so a screen reader says only
        // "checkbox" and axe flags it. The box is disabled, so its name says the item's state.
        const state = checked ? `checked="" aria-label="Done"` : `aria-label="Not done"`
        return `<input ${state} disabled="" type="checkbox"> `
      },
      heading({ tokens, depth }: Tokens.Heading) {
        const text = decodeText(this.parser.parseInline(tokens, plainText))
          .replace(/\s+/g, " ").trim()
        const id = uniqueId(idPrefix + (slugify(text) || "section"))
        headings.push({ depth, id, text })
        const body = this.parser.parseInline(tokens)
        return `<h${depth} id="${escapeHtml(id)}">${body}</h${depth}>\n`
      },
    },
  })
  return marked
}

/**
 * Render Markdown to HTML that is safe to put on a public page, plus its headings.
 *
 * See the module documentation for what is escaped, dropped and added. Each call is independent:
 * heading ids start over, so the same Markdown always gives the same HTML.
 *
 * ```ts
 * const { html, headings } = renderMarkdown("## Setup\n\nRun it.")
 * // html: '<h2 id="setup">Setup</h2>\n<p>Run it.</p>\n'
 * // headings: [{ depth: 2, id: "setup", text: "Setup" }]
 *
 * renderMarkdown("## location", { idPrefix: "h-" }).headings[0].id // "h-location"
 * renderMarkdown("[a](http://example.com)", { httpsOnly: true }).html // "<p>a</p>\n"
 * ```
 */
export function renderMarkdown(
  markdown: string,
  options: MarkdownOptions = {},
): RenderedMarkdown {
  const headings: MarkdownHeading[] = []
  const html = safeMarked(headings, options).parse(markdown, { async: false })
  return { html, headings }
}

/** A component tag as written in the Markdown: its name, its props and where it is. */
export interface MarkdownComponent {
  /** The tag's name, such as `Chart`: a capital, then letters and digits. */
  tag: string
  /**
   * The props as written, not checked against any schema: validate them before use. String
   * values are raw text, not escaped; render them as text or attributes (Preact escapes both),
   * never as HTML.
   */
  props: Record<string, unknown>
  /** The 1-based line of the tag in the Markdown. */
  line: number
}

/** A piece of a rendered document: a chunk of HTML, or a component tag between two chunks. */
export type MarkdownSegment =
  | { kind: "html"; html: string }
  | ({ kind: "component" } & MarkdownComponent)

/**
 * What kind of problem a {@link MarkdownProblem} is, so an editor can word it in its own language:
 * `nested` for a tag inside a list or a quote, `syntax` for a tag line that does not read.
 */
export type MarkdownProblemCode = "nested" | "syntax"

/** A component tag line that could not be read. The line renders as nothing. */
export interface MarkdownProblem {
  /** The 1-based line in the Markdown. */
  line: number
  /** The kind of problem, for a translated message; `message` keeps the English detail. */
  code: MarkdownProblemCode
  /** The tag's name as written, such as `Chart`. */
  tag: string
  /** What is wrong, starting with the tag, such as `<Chart>: prop "year" is given twice`. */
  message: string
}

/** What {@link renderMarkdownSegments} returns. */
export interface RenderedMarkdownSegments {
  /** The document in page order: HTML chunks, with the component tags between them. */
  segments: MarkdownSegment[]
  /** Every heading in page order, with the `id` its element carries, as {@link renderMarkdown}. */
  headings: MarkdownHeading[]
  /** Every component tag line that could not be read, in page order. Empty when all are fine. */
  problems: MarkdownProblem[]
}

/** A line that opens a component tag: up to three spaces, `<` and a capital letter. */
const TAG_START = /^ {0,3}<[A-Z]/
const TAG_OPEN = /^ {0,3}<([A-Z][A-Za-z0-9]*)/
const PROP_NAME = /[A-Za-z_][A-Za-z0-9_]*/y
const SPACE = /\s*/y

/** The token a component tag line becomes: the tag when it reads, a problem when it does not. */
interface ComponentToken {
  type: "markdownComponent"
  raw: string
  component?: MarkdownComponent
  problem?: MarkdownProblem
}

/**
 * Reads one self-closing tag, `<Name prop={json} other="text" />`, from a single line. Throws
 * with the reason when the line is anything else: a tag that does not close itself, an unquoted
 * value, invalid JSON, a repeated prop or text after the tag.
 */
function parseComponentTag(line: string): Omit<MarkdownComponent, "line"> {
  const open = TAG_OPEN.exec(line)!
  const tag = open[1]
  const props: Record<string, unknown> = {}
  let i = open[0].length
  for (;;) {
    SPACE.lastIndex = i
    const spaced = SPACE.exec(line)![0].length > 0
    i = SPACE.lastIndex
    if (line.startsWith("/>", i)) {
      if (line.slice(i + 2).trim() !== "") throw new Error("the tag must be alone on its line")
      return { tag, props }
    }
    if (i >= line.length || line[i] === ">") {
      throw new Error("the tag must close itself with `/>` on the same line")
    }
    PROP_NAME.lastIndex = i
    const name = spaced ? PROP_NAME.exec(line)?.[0] : undefined
    if (!name) throw new Error(`unexpected "${line.slice(i, i + 12)}"`)
    // Assigned, `__proto__` would replace the object's prototype instead of adding a prop.
    if (name === "__proto__") throw new Error(`prop "__proto__" is not allowed`)
    i += name.length
    if (line[i] !== "=") throw new Error(`prop "${name}" needs a value: {json} or "text"`)
    i++
    let value: unknown
    if (line[i] === '"') {
      const end = line.indexOf('"', i + 1)
      if (end < 0) throw new Error(`prop "${name}": unclosed string`)
      value = line.slice(i + 1, end)
      i = end + 1
    } else if (line[i] === "{") {
      const end = closingBrace(line, i)
      if (end < 0) throw new Error(`prop "${name}": unclosed {`)
      try {
        value = JSON.parse(line.slice(i + 1, end))
      } catch {
        throw new Error(`prop "${name}": ${line.slice(i, end + 1)} is not a JSON literal`)
      }
      i = end + 1
    } else {
      throw new Error(`prop "${name}" needs a value: {json} or "text"`)
    }
    if (Object.hasOwn(props, name)) throw new Error(`prop "${name}" is given twice`)
    props[name] = value
  }
}

/** The index of the `}` that closes the `{` at `start`, skipping braces in JSON strings, or -1. */
function closingBrace(text: string, start: number): number {
  let depth = 0
  let inString = false
  for (let j = start; j < text.length; j++) {
    const c = text[j]
    if (inString) {
      if (c === "\\") j++
      else if (c === '"') inString = false
    } else if (c === '"') inString = true
    else if (c === "{") depth++
    else if (c === "}" && --depth === 0) return j
  }
  return -1
}

/**
 * Render Markdown like {@link renderMarkdown}, split into HTML chunks around component tags.
 *
 * A component tag is a self-closing, JSX-like tag alone on a line at the top level of the
 * document, its name starting with a capital: `<Chart year={2026} label="Sales" />`. A prop is a
 * JSON literal in braces or text in double quotes. The library keeps no list of components and
 * checks no props: map `tag` to a component and validate `props` with its schema. A tag in a code
 * block stays code.
 *
 * A line that starts like a tag (`<` and a capital) but does not read as one, or a tag inside a
 * list or a quote, renders as nothing and comes back in `problems` with its line. Show them in an
 * editor, or throw on a non-empty list to fail a build. Each HTML chunk holds whole top-level
 * blocks, with the same escaping and heading ids {@link renderMarkdown} gives.
 *
 * ```ts
 * const { segments, problems } = renderMarkdownSegments("Intro.\n\n<Chart year={2026} />\n")
 * // segments: [
 * //   { kind: "html", html: "<p>Intro.</p>\n" },
 * //   { kind: "component", tag: "Chart", props: { year: 2026 }, line: 3 },
 * // ]
 * // problems: []
 * ```
 */
export function renderMarkdownSegments(
  markdown: string,
  options: MarkdownOptions = {},
): RenderedMarkdownSegments {
  const headings: MarkdownHeading[] = []
  const marked = safeMarked(headings, options)
  // `marked` reads the source with its line breaks normalized; offsets below index this string.
  const source = markdown.replace(/\r\n|\r/g, "\n")
  /** Where the top-level block being read starts, for a tag found inside it. */
  let blockStart = 0
  // Nested tags can match earlier text, so look up each offset independently.
  const lineStarts = [0]
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "\n") lineStarts.push(i + 1)
  }
  const lineAt = (offset: number) => {
    let low = 0
    let high = lineStarts.length
    while (low < high) {
      const mid = Math.floor((low + high) / 2)
      if (lineStarts[mid] <= offset) low = mid + 1
      else high = mid
    }
    return low
  }

  marked.use({
    extensions: [{
      name: "markdownComponent",
      level: "block",
      // `marked` passes the paragraph without its first character, so only a match after a line
      // break is a line start. This lets a tag line end the paragraph above it.
      start: (src: string) => /\n {0,3}<[A-Z]/.exec(src)?.index,
      tokenizer(src: string, tokens: unknown[]): ComponentToken | undefined {
        const topLevel = tokens === this.lexer.tokens
        if (topLevel) blockStart = source.length - src.length
        if (!TAG_START.test(src)) return undefined
        const raw = /^[^\n]*(?:\n|$)/.exec(src)![0]
        // A nested tag's `src` is its block's inner text (a quote's `> ` removed), so its offset is
        // found by its text, searched from where the enclosing top-level block starts.
        const found = topLevel ? blockStart : source.indexOf(raw.trim(), blockStart)
        const line = lineAt(found < 0 ? blockStart : found)
        const name = TAG_OPEN.exec(raw)![1]
        if (!topLevel) {
          const message =
            `<${name}>: a component tag must sit at the top level, not in a list or a quote`
          return {
            type: "markdownComponent",
            raw,
            problem: { line, code: "nested", tag: name, message },
          }
        }
        try {
          return { type: "markdownComponent", raw, component: { ...parseComponentTag(raw), line } }
        } catch (error) {
          const message = `<${name}>: ${(error as Error).message}`
          return {
            type: "markdownComponent",
            raw,
            problem: { line, code: "syntax", tag: name, message },
          }
        }
      },
      // Reached only for a tag nested in a list or a quote, which is a problem: it shows nothing.
      renderer: () => "",
    }],
  })

  const tokens = marked.lexer(markdown)
  const segments: MarkdownSegment[] = []
  const problems: MarkdownProblem[] = []
  // `lexer` and `parser` skip the `walkTokens` hook that `parse` runs, so it runs here. Problems
  // come in source order, nested tags included, since every problem token is in the tree.
  marked.walkTokens(tokens, (token) => {
    joinCjkBreaksBelow(token)
    const { problem } = token as ComponentToken
    if (token.type === "markdownComponent" && problem) problems.push(problem)
  })
  let run: Token[] = []
  const flush = () => {
    if (run.length === 0) return
    // The lexer already resolved reference-style links over the whole document, so a chunk's
    // links work wherever their definitions sit.
    const html = marked.parser(run)
    if (html.trim()) segments.push({ kind: "html", html })
    run = []
  }
  for (const token of tokens) {
    if (token.type !== "markdownComponent") {
      run.push(token)
      continue
    }
    const { component } = token as ComponentToken
    if (component) {
      flush()
      segments.push({ kind: "component", ...component })
    }
  }
  flush()
  return { segments, headings, problems }
}
