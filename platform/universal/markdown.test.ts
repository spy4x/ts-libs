import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"

import { type MarkdownOptions, renderMarkdown, renderMarkdownSegments } from "./markdown.ts"

/** The rendered HTML of `markdown`. */
const html = (markdown: string, options?: MarkdownOptions) => renderMarkdown(markdown, options).html

describe("renderMarkdown: raw HTML", () => {
  it("leaves empty input empty", () => {
    expect(renderMarkdown("")).toEqual({ html: "", headings: [] })
  })

  it("shows inline and block HTML literally, including entity references", () => {
    const tag = `<div title="'&copy;">`
    const escaped = "&lt;div title=&quot;&#39;&amp;copy;&quot;&gt;"
    expect(html(`See ${tag}`)).toBe(`<p>See ${escaped}</p>\n`)
    expect(html(tag)).toBe(`<p>${escaped}</p>\n`)
  })

  it("preserves entities in text but shows them literally in code spans", () => {
    expect(html("&copy; <code>&copy;</code> `&copy;`")).toBe(
      "<p>&copy; &lt;code&gt;&copy;&lt;/code&gt; <code>&amp;copy;</code></p>\n",
    )
  })

  it("shows a script block as text instead of running it", () => {
    expect(html("<script>alert(1)</script>")).toBe(
      "<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>\n",
    )
  })

  it("shows an inline img with an onerror handler as text", () => {
    const out = html("Hi <img src=x onerror=alert(1)> there")
    expect(out).toBe("<p>Hi &lt;img src=x onerror=alert(1)&gt; there</p>\n")
    expect(out).not.toContain("<img")
  })

  it("escapes the text inside an inline code tag, which marked would print raw", () => {
    // Printed raw, the unclosed `<img` would take the next real `>` (from `</p>`) as its end and
    // become a live element whose onerror runs.
    const out = html("a <code>x <img src=x onerror=alert(1)//\n\nnext</code>")
    expect(out).not.toContain("<img")
    expect(out).toContain("x &lt;img src=x onerror=alert(1)//</p>")
  })

  it("shows an HTML block as text in a paragraph", () => {
    expect(html("<div>\n<iframe src=//evil.example></iframe>\n</div>")).toBe(
      "<p>&lt;div&gt;\n&lt;iframe src=//evil.example&gt;&lt;/iframe&gt;\n&lt;/div&gt;</p>\n",
    )
  })

  it("keeps code blocks and code spans escaped", () => {
    expect(html("```html\n<script>x</script>\n```")).toContain("&lt;script&gt;x&lt;/script&gt;")
    expect(html("`<b>`")).toBe("<p><code>&lt;b&gt;</code></p>\n")
  })
})

describe("renderMarkdown: links", () => {
  it("encodes double quotes and escapes apostrophes in the address", () => {
    expect(html(`[x](/a"b'c)`)).toBe(`<p><a href="/a%22b&#39;c">x</a></p>\n`)
  })

  for (
    const href of [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "<java\tscript:alert(1)>",
      "<\u0001javascript:alert(1)>",
      "vbscript:msgbox(1)",
      "data:text/html,<script>alert(1)</script>",
    ]
  ) {
    it(`drops the address ${JSON.stringify(href)} and keeps the link text`, () => {
      const out = html(`[click](${href})`)
      expect(out).not.toContain("<a")
      expect(out).toContain("click")
    })
  }

  it("drops a javascript autolink to plain text", () => {
    expect(html("<javascript:alert(1)>")).not.toContain("<a")
  })

  it("prints an entity-spelled scheme literally, so the browser reads a relative path", () => {
    // `&amp;colon;` in the attribute decodes to the text `&colon;`, never to `:`.
    expect(html("[x](javascript&colon;alert(1))")).toBe(
      `<p><a href="javascript&amp;colon;alert(1)">x</a></p>\n`,
    )
  })

  it("keeps http, https, mailto, relative, fragment and query links", () => {
    expect(html("[a](/docs?a=1&b=2) [b](#setup) [c](mailto:hi@example.com)")).toBe(
      `<p><a href="/docs?a=1&amp;b=2">a</a> <a href="#setup">b</a> ` +
        `<a href="mailto:hi@example.com">c</a></p>\n`,
    )
    expect(html("[d](http://example.com)")).toContain(`href="http://example.com"`)
  })

  it("adds rel noopener noreferrer to external links only", () => {
    expect(html("[a](https://example.com)")).toBe(
      `<p><a href="https://example.com" rel="noopener noreferrer">a</a></p>\n`,
    )
    expect(html("[a](//example.com)")).toContain(`rel="noopener noreferrer"`)
    expect(html("www.example.com")).toContain(`rel="noopener noreferrer"`)
    expect(html("[a](/about)")).not.toContain("rel=")
  })

  it("adds rel noopener noreferrer to a backslash start a browser reads as another host", () => {
    for (const href of ["/\\\\example.com", "\\\\\\\\example.com"]) {
      expect(html(`[a](${href})`)).toContain(`rel="noopener noreferrer"`)
    }
  })

  it("escapes a title that tries to open a second attribute", () => {
    const out = html(`[a](/x "t\\" onmouseover=\\"alert(1)")`)
    expect(out).toContain(`title="t&quot; onmouseover=&quot;alert(1)"`)
  })
})

describe("renderMarkdown: httpsOnly", () => {
  const httpsOnly = { httpsOnly: true }

  for (
    const href of [
      "http://example.com",
      "HTTP://example.com",
      "<\u0001 http://example.com>",
      "<ht\ttp://example.com>",
      "//example.com",
      "<\t//example.com>",
      // A browser reads `\` as `/` in an http(s) address, so `/\host` is protocol-relative too.
      "/\\\\example.com",
    ]
  ) {
    it(`drops the address ${JSON.stringify(href)} and keeps the link text`, () => {
      expect(html(`[click](${href})`, httpsOnly)).toBe("<p>click</p>\n")
    })
  }

  it("turns an http image into its alt text", () => {
    expect(html("![a cat](http://example.com/cat.png)", httpsOnly)).toBe("<p>a cat</p>\n")
  })

  it("drops a bare www autolink, which marked links over http", () => {
    expect(html("www.example.com", httpsOnly)).toBe("<p>www.example.com</p>\n")
  })

  it("keeps https, mailto, relative and fragment links", () => {
    expect(html("[a](https://example.com) [b](mailto:hi@example.com) [c](/x) [d](#y)", httpsOnly))
      .toBe(
        `<p><a href="https://example.com" rel="noopener noreferrer">a</a> ` +
          `<a href="mailto:hi@example.com">b</a> <a href="/x">c</a> <a href="#y">d</a></p>\n`,
      )
  })
})

describe("renderMarkdown: images", () => {
  it("renders an allowed image lazily with escaped alt text", () => {
    expect(html(`![a" onerror="alert(1)](https://example.com/a.png)`)).toBe(
      `<p><img src="https://example.com/a.png" alt="a&quot; onerror=&quot;alert(1)" ` +
        `loading="lazy" decoding="async"></p>\n`,
    )
  })

  it("escapes an image title that tries to open a second attribute", () => {
    const out = html(`![a](https://example.com/a.png "t\\" onload=\\"alert(1)")`)
    expect(out).toContain(`title="t&quot; onload=&quot;alert(1)"`)
    expect(out).not.toContain(`" onload="`)
  })

  it("keeps an entity in a code span or after a backslash literal in the alt text", () => {
    expect(html("![`&eacute;` \\&amp;](/a.png)")).toContain(`alt="&amp;eacute; &amp;amp;"`)
  })

  it("escapes code inside strong image alt text without its backticks", () => {
    expect(html('![**Use `" &copy;`**](/a.png)')).toContain('alt="Use &quot; &amp;copy;"')
  })

  it("turns a data: or javascript: image into its alt text", () => {
    expect(html("![pic](data:image/svg+xml;base64,PHN2Zz4=)")).toBe("<p>pic</p>\n")
    expect(html("![pic](javascript:alert(1))")).toBe("<p>pic</p>\n")
  })
})

describe("Markdown linkImages", () => {
  const options = { linkImages: true }
  const md = "![Screen](/a.png)"
  const img = `<img src="/a.png" alt="Screen" loading="lazy" decoding="async">`
  const linked = `<a href="/a.png">${img}</a>`

  it("links a root path only when enabled, independently on each call", () => {
    expect(html(md, options)).toBe(`<p>${linked}</p>\n`)
    expect(html(md)).toBe(`<p>${img}</p>\n`)
    expect(html(md, { linkImages: false })).toBe(`<p>${img}</p>\n`)
  })

  it("links images in segments too", () => {
    expect(renderMarkdownSegments(md, options).segments).toEqual([
      { kind: "html", html: `<p>${linked}</p>\n` },
    ])
  })

  it("shares the escaped HTTPS address and protects external links", () => {
    const src = "https://example.org/a%20b?x=1&amp;y=2"
    expect(html(`![A & B](<https://example.org/a b?x=1&y=2> 'See "A"')`, options)).toBe(
      `<p><a href="${src}" rel="noopener noreferrer">` +
        `<img src="${src}" alt="A &amp; B" title="See &quot;A&quot;" ` +
        `loading="lazy" decoding="async"></a></p>\n`,
    )
  })

  for (const alt of ["", "   ", "&nbsp;&#32;"]) {
    it(`leaves decorative alt ${JSON.stringify(alt)} unlinked`, () => {
      const source = `![${alt}](/a.png)`
      expect(html(source, options)).toBe(html(source))
    })
  }

  for (const src of ["http://example.org", "//example.org", "/\\example.org", "a", "mailto:a"]) {
    it(`leaves ${src} unlinked`, () => {
      const source = `![Screen](${src})`
      expect(html(source, options)).toBe(html(source))
    })
  }

  for (const src of ["data:text/plain,a", "javascript:a", "http://example.org", "//example.org"]) {
    it(`keeps only the alt for rejected ${src}`, () => {
      expect(html(`![A & B](${src})`, { ...options, httpsOnly: true })).toBe("<p>A &amp; B</p>\n")
    })
  }

  it("skips images inside accepted and rejected links and resumes at the next sibling", () => {
    expect(html(`[see *${md}*](/docs) [${md}](javascript:a) ${md}`, options)).toBe(
      `<p><a href="/docs">see <em>${img}</em></a> ${img} ${linked}</p>\n`,
    )
  })
})

describe("renderMarkdown: headings", () => {
  it("gives every heading a slug id and returns them in page order", () => {
    const { html: out, headings } = renderMarkdown(
      "# Getting started\n\n## Why Deno? (and not Node)",
    )
    expect(out).toContain(`<h1 id="getting-started">Getting started</h1>`)
    expect(out).toContain(`<h2 id="why-deno-and-not-node">Why Deno? (and not Node)</h2>`)
    expect(headings).toEqual([
      { depth: 1, id: "getting-started", text: "Getting started" },
      { depth: 2, id: "why-deno-and-not-node", text: "Why Deno? (and not Node)" },
    ])
  })

  it("drops backticks from code inside strong heading text and keeps code entities literal", () => {
    const { html: out, headings } = renderMarkdown("## **Use `<foo> &copy;`**")
    expect(headings[0].text).toBe("Use <foo> &copy;")
    expect(out).toContain("<strong>Use <code>&lt;foo&gt; &amp;copy;</code></strong>")
  })

  it("shares the slug sequence across strong code, strong text and plain text", () => {
    const { headings } = renderMarkdown("## **Use `foo`**\n## **Use foo**\n## Use foo\n##")
    expect(headings.map(({ text, id }) => [text, id])).toEqual([
      ["Use foo", "use-foo"],
      ["Use foo", "use-foo-2"],
      ["Use foo", "use-foo-3"],
      ["", "section"],
    ])
  })

  it("checks at most two ids per repeated heading on average", () => {
    const count = 32
    let probes = 0
    const has = Set.prototype.has
    try {
      Set.prototype.has = function (id) {
        if (typeof id === "string" && /^intro(-\d+)?$/.test(id)) probes++
        return has.call(this, id)
      }
      const { headings } = renderMarkdown("# Intro\n".repeat(count))
      expect(headings.at(-1)?.id).toBe("intro-32")
    } finally {
      Set.prototype.has = has
    }
    expect(probes).toBeGreaterThan(0)
    expect(probes).toBeLessThanOrEqual(2 * count)
  })

  it("dedupes literal ids whether they precede or follow generated ids", () => {
    const { headings } = renderMarkdown("# a\n# a-2\n# a\n# a-2\n# a-3")
    expect(headings.map((h) => h.id)).toEqual(["a", "a-2", "a-3", "a-2-2", "a-3-2"])
  })

  it("dedupes repeated headings, skipping an id a literal heading already took", () => {
    const { headings } = renderMarkdown("## Intro\n## Intro-2\n## Intro\n## Intro")
    expect(headings.map((h) => h.id)).toEqual(["intro", "intro-2", "intro-3", "intro-4"])
  })

  it("keeps non-Latin headings and falls back to section for punctuation only", () => {
    const { headings } = renderMarkdown("## Привет, мир\n## !!!")
    expect(headings.map((h) => h.id)).toEqual(["привет-мир", "section"])
  })

  it("returns heading text unescaped and the heading HTML escaped", () => {
    const { html: out, headings } = renderMarkdown("## Tom & <b>Jerry</b>")
    expect(headings[0].text).toBe("Tom & <b>Jerry</b>")
    expect(out).toContain("Tom &amp; &lt;b&gt;Jerry&lt;/b&gt;</h2>")
  })

  it("decodes entities in the returned heading text", () => {
    expect(renderMarkdown("## Fish &amp; chips").headings[0].text).toBe("Fish & chips")
  })

  it("decodes named entities in the heading text and slugs the decoded text", () => {
    const { html: out, headings } = renderMarkdown("## Caf&eacute; &copy; 2026")
    expect(headings[0]).toEqual({ depth: 2, id: "cafe-2026", text: "Café © 2026" })
    expect(out).toBe(`<h2 id="cafe-2026">Caf&eacute; &copy; 2026</h2>\n`)
  })

  it("decodes an escaped ampersand only once, so the author's literal entity stays text", () => {
    const { html: out, headings } = renderMarkdown("## &amp;eacute; &amp;#60;b>")
    expect(headings[0].text).toBe("&eacute; &#60;b>")
    expect(out).toContain("&amp;eacute; &amp;#60;b&gt;</h2>")
  })

  it("reads a reference to no character as U+FFFD in the heading text, never NUL or a half pair", () => {
    const { headings } = renderMarkdown("## *a&#0;b&#xD800;c&#57343;d&#x110000;e*")
    expect(headings[0].text).toBe("a�b�c�d�e")
  })

  it("keeps entities in a code span or after a backslash as written in the heading text", () => {
    const { html: out, headings } = renderMarkdown("## `&eacute;` and \\&copy;")
    expect(headings[0].text).toBe("&eacute; and &copy;")
    expect(out).toContain("<code>&amp;eacute;</code> and &amp;copy;</h2>")
  })

  it("prefixes every heading id with idPrefix, in the HTML and in headings", () => {
    const { html: out, headings } = renderMarkdown("# location\n\n## location", {
      idPrefix: "h-",
    })
    expect(out).toContain(`<h1 id="h-location">location</h1>`)
    expect(out).toContain(`<h2 id="h-location-2">location</h2>`)
    expect(headings.map((h) => h.id)).toEqual(["h-location", "h-location-2"])
  })

  it("escapes an idPrefix that tries to open a second attribute", () => {
    const out = html("## a", { idPrefix: `x" onclick="alert(1)` })
    expect(out).toBe(`<h2 id="x&quot; onclick=&quot;alert(1)a">a</h2>\n`)
  })

  it("starts ids over on every call", () => {
    for (let i = 0; i < 2; i++) {
      expect(renderMarkdown("## A\n## A").headings.map((h) => h.id)).toEqual(["a", "a-2"])
    }
  })
})

describe("renderMarkdownSegments: component tags", () => {
  it("counts component lines without splitting every preceding line again", () => {
    const md = "<Chart />\n".repeat(32)
    const split = String.prototype.split
    let chars = 0
    try {
      String.prototype.split = new Proxy(split, {
        apply(target, text, args) {
          if (args[0] === "\n" && text.startsWith("<Chart")) chars += text.length
          return Reflect.apply(target, text, args)
        },
      })
      const { segments } = renderMarkdownSegments(md)
      expect(segments.map((s) => s.kind === "component" && s.line)).toEqual(
        Array.from({ length: 32 }, (_, i) => i + 1),
      )
    } finally {
      String.prototype.split = split
    }
    expect(chars).toBeLessThanOrEqual(md.length)
  })

  it("returns no segments for an empty document", () => {
    expect(renderMarkdownSegments("")).toEqual({ segments: [], headings: [], problems: [] })
  })

  it("splits a post with two tags into five segments with parsed props and lines", () => {
    const md = [
      "Intro paragraph.",
      "",
      `<Gauge level={10} label="first" marks={[10, 32]} opts={{"a b": "}"}} />`,
      "",
      "## Middle",
      "",
      "Between.",
      "<Gauge/>",
      "After.",
    ].join("\n")
    const { segments, headings, problems } = renderMarkdownSegments(md)
    expect(problems).toEqual([])
    expect(segments).toEqual([
      { kind: "html", html: "<p>Intro paragraph.</p>\n" },
      {
        kind: "component",
        tag: "Gauge",
        props: { level: 10, label: "first", marks: [10, 32], opts: { "a b": "}" } },
        line: 3,
      },
      { kind: "html", html: `<h2 id="middle">Middle</h2>\n<p>Between.</p>\n` },
      { kind: "component", tag: "Gauge", props: {}, line: 8 },
      { kind: "html", html: "<p>After.</p>\n" },
    ])
    expect(headings).toEqual([{ depth: 2, id: "middle", text: "Middle" }])
  })

  it("gives the same HTML and headings as renderMarkdown for a post without tags", () => {
    const md = "# A\n\n## A\n\nText [ref][r] with <kbd>Ctrl</kbd>.\n\n- one\n- two\n\n[r]: /x\n"
    const { segments, headings, problems } = renderMarkdownSegments(md)
    expect(segments).toEqual([{ kind: "html", html: renderMarkdown(md).html }])
    expect(headings).toEqual(renderMarkdown(md).headings)
    expect(problems).toEqual([])
  })

  it("applies idPrefix and httpsOnly like renderMarkdown", () => {
    const { segments, headings } = renderMarkdownSegments(
      "## location\n\n<Chart />\n\n[a](http://example.com)",
      { idPrefix: "h-", httpsOnly: true },
    )
    expect(headings.map((h) => h.id)).toEqual(["h-location"])
    expect(segments).toEqual([
      { kind: "html", html: `<h2 id="h-location">location</h2>\n` },
      { kind: "component", tag: "Chart", props: {}, line: 3 },
      { kind: "html", html: "<p>a</p>\n" },
    ])
  })

  it("keeps heading ids unique across the chunks around a tag", () => {
    const { headings } = renderMarkdownSegments("## Intro\n\n<Gauge />\n\n## Intro\n")
    expect(headings.map((h) => h.id)).toEqual(["intro", "intro-2"])
  })

  it("resolves a reference link whose definition sits in another chunk", () => {
    const { segments } = renderMarkdownSegments("See [docs][d].\n\n<Gauge />\n\n[d]: /docs\n")
    expect(segments[0]).toEqual({ kind: "html", html: `<p>See <a href="/docs">docs</a>.</p>\n` })
  })

  it("leaves a tag in a fenced code block, inline code or mid-line as escaped text", () => {
    const md = "```tsx\n<Gauge level={500} />\n```\n\n`<Gauge />` is it.\n\nA <Gauge /> here.\n"
    const { segments, problems } = renderMarkdownSegments(md)
    expect(problems).toEqual([])
    expect(segments).toEqual([{ kind: "html", html: renderMarkdown(md).html }])
    expect(segments[0]).toMatchObject({
      html: expect.stringContaining("&lt;Gauge level={500} /&gt;"),
    })
  })

  it("keeps raw HTML escaped in the chunks around a tag", () => {
    const { segments } = renderMarkdownSegments(
      "<script>alert(1)</script>\n\n<Gauge />\n\n<img src=x onerror=alert(1)>\n",
    )
    const html = segments.flatMap((s) => s.kind === "html" ? [s.html] : []).join("")
    expect(html).toBe(
      "<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>\n<p>&lt;img src=x onerror=alert(1)&gt;</p>\n",
    )
  })

  it("returns markup in a string prop as raw data and never puts it in the HTML", () => {
    const { segments } = renderMarkdownSegments(
      `<Gauge label="</div><script>alert(1)</script>" data={{"x":"<img src=x onerror=alert(1)>"}} />\n`,
    )
    expect(segments).toEqual([{
      kind: "component",
      tag: "Gauge",
      props: {
        label: "</div><script>alert(1)</script>",
        data: { x: "<img src=x onerror=alert(1)>" },
      },
      line: 1,
    }])
  })

  it("counts lines after Windows line breaks", () => {
    const md = "a\r\n\r\n<Gauge />\r\n" + "x\r\n".repeat(10)
    expect(renderMarkdownSegments(md).segments[1]).toMatchObject({ kind: "component", line: 3 })
  })
})

describe("renderMarkdownSegments: problems", () => {
  it("uses the enclosing block's line when a nested tag cannot be located", () => {
    const md = "Intro\n\n> quote\n> <Box />"
    const indexOf = String.prototype.indexOf
    try {
      String.prototype.indexOf = function (search, start) {
        if (this === md && search === "<Box />") return -1
        return indexOf.call(this, search, start)
      }
      expect(renderMarkdownSegments(md).problems).toMatchObject([{ line: 3, code: "nested" }])
    } finally {
      String.prototype.indexOf = indexOf
    }
  })

  it("counts mixed line breaks even when a nested tag matches an earlier line", () => {
    const md = "Intro\r\n<Chart />\r<Gauge>\n\n> <Box />\n> <Other />\n> <Box />"
    const { segments, problems } = renderMarkdownSegments(md)
    expect(segments[1]).toMatchObject({ kind: "component", line: 2 })
    expect(problems.map((p) => [p.line, p.code])).toEqual([
      [3, "syntax"],
      [5, "nested"],
      [6, "nested"],
      [5, "nested"],
    ])
  })

  for (
    const [line, reason] of [
      ["<Gauge level={15}>", "close itself"],
      ["<Gauge level={15} /> trailing", "alone on its line"],
      ["<Gauge level=15 />", "needs a value"],
      ["<Gauge level />", "needs a value"],
      ["<Gauge level={fifteen} />", "not a JSON literal"],
      ["<Gauge level={15 />", "unclosed {"],
      ['<Gauge label="x />', "unclosed string"],
      ["<Gauge level={1} level={2} />", "given twice"],
      ["<Gauge level={1}label={2} />", "unexpected"],
      ["<Gauge __proto__={{}} />", `"__proto__" is not allowed`],
    ]
  ) {
    it(`reports ${JSON.stringify(line)} on its line and renders nothing for it`, () => {
      const { segments, problems } = renderMarkdownSegments(`Intro.\n\n${line}\n\nAfter.\n`)
      expect(problems).toHaveLength(1)
      expect(problems[0]).toMatchObject({ line: 3, code: "syntax", tag: "Gauge" })
      expect(problems[0].message).toContain("<Gauge>: ")
      expect(problems[0].message).toContain(reason)
      expect(segments).toEqual([{ kind: "html", html: "<p>Intro.</p>\n<p>After.</p>\n" }])
    })
  }

  it("reports a tag inside a list or a quote with its line and renders nothing for it", () => {
    const md = "Intro.\n\n- item\n\n  <Gauge level={1} />\n\n> quote\n> <Gauge />\n"
    const { segments, problems } = renderMarkdownSegments(md)
    expect(problems.map((p) => [p.line, p.code, p.tag])).toEqual([
      [5, "nested", "Gauge"],
      [8, "nested", "Gauge"],
    ])
    for (const p of problems) expect(p.message).toContain("top level")
    expect(segments).toHaveLength(1)
    expect(segments[0]).toMatchObject({ kind: "html" })
    expect(JSON.stringify(segments)).not.toContain("Gauge")
  })

  it("reports every bad tag in page order and still returns the good ones", () => {
    const { segments, problems } = renderMarkdownSegments(
      "<Bad x />\n\n<Good />\n\n<Bad y={,} />\n",
    )
    expect(problems.map((p) => [p.line, p.code])).toEqual([[1, "syntax"], [5, "syntax"]])
    expect(segments).toEqual([{ kind: "component", tag: "Good", props: {}, line: 3 }])
  })
})

describe("renderMarkdown: task lists", () => {
  it("names each box by its state, so a screen reader says more than checkbox", () => {
    expect(html("- [x] Ship it\n- [ ] Write the post\n")).toBe(
      `<ul>\n` +
        `<li><input checked="" aria-label="Done" disabled="" type="checkbox"> Ship it</li>\n` +
        `<li><input aria-label="Not done" disabled="" type="checkbox"> Write the post</li>\n` +
        `</ul>\n`,
    )
  })

  it("names each box by its state in renderMarkdownSegments too", () => {
    const { segments } = renderMarkdownSegments("- [x] Ship it\n- [ ] Write the post\n")
    expect(segments).toEqual([{
      kind: "html",
      html: `<ul>\n` +
        `<li><input checked="" aria-label="Done" disabled="" type="checkbox"> Ship it</li>\n` +
        `<li><input aria-label="Not done" disabled="" type="checkbox"> Write the post</li>\n` +
        `</ul>\n`,
    }])
  })
})

describe("renderMarkdown: line breaks in CJK text", () => {
  it("joins a wrapped Japanese line without a space", () => {
    expect(html(`今日は\n晴れです。`)).toBe(`<p>今日は晴れです。</p>\n`)
  })

  it("joins a wrapped Chinese line without a space", () => {
    expect(html(`我们今天\n去公园。`)).toBe(`<p>我们今天去公园。</p>\n`)
  })

  it("joins a line that ends in CJK punctuation", () => {
    expect(html(`日本語。\n次の文`)).toBe(`<p>日本語。次の文</p>\n`)
  })

  it("joins a break whose CJK neighbour sits in another inline token", () => {
    expect(html(`**今日**\n晴れ`)).toBe(`<p><strong>今日</strong>晴れ</p>\n`)
    expect(html(`今日\n**晴れ**`)).toBe(`<p>今日<strong>晴れ</strong></p>\n`)
  })

  it("keeps the break between two English words", () => {
    expect(html(`Claude\nCode`)).toBe(`<p>Claude\nCode</p>\n`)
  })

  it("keeps the break when one side is not CJK", () => {
    expect(html(`日本\nCode`)).toBe(`<p>日本\nCode</p>\n`)
    expect(html(`Code\n日本`)).toBe(`<p>Code\n日本</p>\n`)
  })

  it("keeps the break between Hangul syllables, since Korean separates words with spaces", () => {
    expect(html(`한국\n어`)).toBe(`<p>한국\n어</p>\n`)
  })

  it("keeps a hard break written with two trailing spaces", () => {
    expect(html(`今日は  \n晴れ`)).toBe(`<p>今日は<br>晴れ</p>\n`)
  })

  it("keeps the break inside a fenced code block", () => {
    expect(html("```\n今日\n晴れ\n```")).toBe(`<pre><code>今日\n晴れ\n</code></pre>\n`)
  })

  it("keeps the break next to a code span", () => {
    expect(html("`今`\n日")).toBe(`<p><code>今</code>\n日</p>\n`)
  })

  it("joins a wrapped Japanese line in renderMarkdownSegments too", () => {
    expect(renderMarkdownSegments(`今日は\n晴れです。`).segments).toEqual([
      { kind: `html`, html: `<p>今日は晴れです。</p>\n` },
    ])
  })
})
