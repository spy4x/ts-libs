import { assertEquals } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import { unsafeSvgRule } from "./svg-safety.ts"

describe("unsafeSvgRule", () => {
  const bad: [string, string][] = [
    ["<svg><script>alert(1)</script></svg>", "no <script"],
    ["<svg><h:script>alert(1)</h:script></svg>", "no <script"],
    ['<svg><rect onclick="alert(1)"/></svg>', "no on… event attribute"],
    ['<svg><rect/onload ="alert(1)"/></svg>', "no on… event attribute"],
    ["<svg><foreignObject/></svg>", "no <foreignObject"],
    ['<svg><image width="1"/></svg>', "no <image"],
    ['<svg><a href="javascript:alert(1)"/></svg>', "no javascript:"],
    ['<svg><use href="https://example.com/x.svg"/></svg>', "no href that does not start with #"],
    ['<svg><use xlink:href="x.svg#a"/></svg>', "no href that does not start with #"],
    ['<svg><rect fill="url(https://example.com/g)"/></svg>', "no url( that does not point to #…"],
    ['<svg><style>a{fill:image-set("x.png" 1x)}</style></svg>', "no image-set("],
    ['<svg><use><set attributeName="xlink:href" to="x.svg#a"/></use></svg>', "no animated href"],
    ["<svg><style>@import 'x.css';</style></svg>", "no @import"],
    ["<svg><meta/></svg>", "no <meta"],
    [
      '<!DOCTYPE svg [<!ENTITY h "href">]><svg><use><set attributeName="&h;" ' +
      'to="https://example.com/x.svg#a"/></use></svg>',
      "no <!DOCTYPE",
    ],
    ['<svg xmlns:h="http://www.w3.org/1999/xhtml"/>', "no xmlns but the SVG and xlink namespaces"],
    ["<svg><desc>&#60;</desc></svg>", "no &# character reference"],
    ["<svg><style>a{b:\\75 rl}</style></svg>", "no backslash escape"],
  ]
  for (const [svg, rule] of bad) {
    it(`names "${rule}" for ${svg}`, () => {
      assertEquals(unsafeSvgRule(svg), rule)
    })
  }

  const good = [
    '<svg><use href="#a"/></svg>',
    '<svg><use xlink:href="#a"/></svg>',
    '<svg><rect fill="url(#g)"/></svg>',
    '<?xml version="1.0"?><svg/>',
    '<svg><text font-family="Geist" opacity="0.5">words</text></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"/>',
  ]
  for (const svg of good) {
    it(`passes ${svg}`, () => {
      assertEquals(unsafeSvgRule(svg), undefined)
    })
  }
})
