/**
 * Check SVG text for script and outside references before a site serves it from its own origin.
 *
 * A deny-list over the text, not a parser: it refuses `<script>`, `on…` event attributes,
 * `<foreignObject>`, `<image>`, `javascript:`, any `href` or `url(` that does not point inside
 * the file, an animated `href`, `image-set(`, `@import`, `<meta>`, `<!DOCTYPE` (an internal
 * entity can hide an attribute name), namespaces other than SVG and xlink, character references
 * and backslash escapes. An element may carry a namespace prefix (`<h:script>`). Every pattern
 * runs in linear time. This deny-list is one layer only: SVGs served from a site's own origin
 * should also be sent with a `Content-Security-Policy` that forbids script.
 *
 * ```ts
 * import { unsafeSvgRule } from "@spy4x/platform/universal/svg-safety"
 *
 * const rule = unsafeSvgRule(`<svg><script>alert(1)</script></svg>`)
 * if (rule) console.log(`unsafe SVG: ${rule}`) // unsafe SVG: no <script
 * ```
 *
 * @module
 */

/** What an SVG served from a site's own origin must not hold, with the rule's name. */
const FORBIDDEN: [RegExp, string][] = [
  [/<([^ \t\r\n<>/:"'=:]+:)?script/i, "no <script"],
  [/[\s"'/:]on[a-z]+\s*=/i, "no on… event attribute"],
  [/<([^ \t\r\n<>/:"'=:]+:)?foreignObject/i, "no <foreignObject"],
  [/<([^ \t\r\n<>/:"'=:]+:)?image/i, "no <image"],
  [/javascript:/i, "no javascript:"],
  [/href\s*=(?!\s*["']?#)/i, "no href that does not start with #"],
  [/url\((?!\s*["']?#)/i, "no url( that does not point to #…"],
  // CSS `image-set("x.png" 1x)` loads an outside image without `url(`.
  [/image-set\(/i, "no image-set("],
  // `<set attributeName="href" to="https://…">` swaps in an outside file.
  [/attributeName[ \t\r\n]*=[ \t\r\n]*["']?([^ \t\r\n<>/:"'=:]+:)?href/i, "no animated href"],
  [/@import/i, "no @import"],
  [/<([^ \t\r\n<>/:"'=:]+:)?meta\b/i, "no <meta"],
  // `<!DOCTYPE svg [<!ENTITY h "href">]>` lets `attributeName="&h;"` animate an `href`.
  [/<!DOCTYPE/i, "no <!DOCTYPE"],
  [
    new RegExp(
      "xmlns(:[^ \\t\\r\\n<>/:\"'=:]+)?[ \\t\\r\\n]*=[ \\t\\r\\n]*" +
        "(?![\"']http://www\\.w3\\.org/(2000/svg|1999/xlink)[\"'])",
      "i",
    ),
    "no xmlns but the SVG and xlink namespaces",
  ],
  [/&#/, "no &# character reference"],
  [/\\/, "no backslash escape"],
]

/**
 * The name of the first rule `svg` breaks (`"no <script"`, `"no href that does not start with
 * #"`, …), or `undefined` when the text holds no script and no outside reference.
 */
export function unsafeSvgRule(svg: string): string | undefined {
  return FORBIDDEN.find(([pattern]) => pattern.test(svg))?.[1]
}
