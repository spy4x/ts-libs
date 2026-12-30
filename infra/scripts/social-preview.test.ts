import { assertStringIncludes } from "@std/assert"
import { cardHtml } from "./social-preview.ts"

Deno.test("the preview escapes the repository name, description, import name and specifier", () => {
  const special = `&<>"'`
  const escaped = "&amp;&lt;&gt;&quot;&#39;"
  const html = cardHtml(`repo${special}`, `description${special}`, [
    { name: `export${special}`, specifier: `module${special}` },
  ])

  assertStringIncludes(html, `<div class="name">repo${escaped}</div>`)
  assertStringIncludes(html, `<div class="line">description${escaped}</div>`)
  assertStringIncludes(html, `<span class="id">export${escaped}</span>`)
  assertStringIncludes(html, `<span class="str">"module${escaped}"</span>`)
})
