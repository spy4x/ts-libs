import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"
import { fromFileUrl } from "@std/path"

import { loadEntries } from "./contract.ts"
import {
  deprecatedSummary,
  describesParameters,
  exportLine,
  exportsFromDocJson,
  firstSentence,
  header,
  missedSearches,
  moduleSummary,
  packageVersion,
  renderLlms,
  SEARCHES,
} from "./llms.ts"

describe("firstSentence", () => {
  it("takes the text up to the first full stop and joins wrapped lines", () => {
    expect(firstSentence("Parse an address\nand return it. Second sentence.")).toBe(
      "Parse an address and return it.",
    )
  })

  it("reads a link tag as the name it points at", () => {
    expect(firstSentence("Outcome of {@link parseIp}.")).toBe("Outcome of parseIp.")
  })

  it("stays blank when there is no JSDoc rather than inventing a summary", () => {
    expect(firstSentence(undefined)).toBe("")
    expect(firstSentence("  ")).toBe("")
  })

  it("does not end a sentence at e.g. or i.e.", () => {
    expect(firstSentence("Fetch a URL, e.g. a feed, safely. More.")).toBe(
      "Fetch a URL, e.g. a feed, safely.",
    )
    expect(firstSentence("Small, i.e. bounded. More.")).toBe("Small, i.e. bounded.")
  })

  it("does not end a sentence at a dot inside a name", () => {
    expect(firstSentence("Reads `Deno.env` once")).toBe("Reads `Deno.env` once")
  })
})

describe("exportsFromDocJson", () => {
  it("names each export's kind in library terms and sorts by name", () => {
    const json = {
      nodes: {
        "file:///a.ts": {
          symbols: [
            { name: "zed", declarations: [{ kind: "function", jsDoc: { doc: "Does Z." } }] },
            { name: "LIMIT", declarations: [{ kind: "variable" }] },
            { name: "Shape", declarations: [{ kind: "typeAlias", jsDoc: { doc: "A shape." } }] },
          ],
        },
      },
    }
    expect(exportsFromDocJson(json)).toEqual([
      { name: "LIMIT", kind: "constant", summary: "" },
      { name: "Shape", kind: "type", summary: "A shape." },
      { name: "zed", kind: "function", summary: "Does Z." },
    ])
  })

  it("takes an overloaded function's summary from the declaration that has one", () => {
    const json = {
      nodes: {
        "file:///a.ts": {
          symbols: [{
            name: "f",
            declarations: [{ kind: "function" }, { kind: "function", jsDoc: { doc: "Docs." } }],
          }],
        },
      },
    }
    expect(exportsFromDocJson(json)[0].summary).toBe("Docs.")
  })

  it("marks an export deprecated by its own tag or by its module's, the own tag first", () => {
    const deprecated = (doc: string) => ({
      tags: [{ kind: "deprecated", doc }, { kind: "module" }],
    })
    const json = {
      nodes: {
        "file:///old.ts": {
          module_doc: deprecated("Import from `@spy4x/tasks/model`. It stays until 2.0."),
          symbols: [
            { name: "a", declarations: [{ kind: "function", jsDoc: { doc: "Does A." } }] },
            {
              name: "b",
              declarations: [{
                kind: "function",
                jsDoc: { doc: "Does B.", ...deprecated("Use `c`") },
              }],
            },
          ],
        },
        "file:///new.ts": {
          module_doc: { tags: [{ kind: "module" }] },
          symbols: [{ name: "c", declarations: [{ kind: "function", jsDoc: { doc: "Does C." } }] }],
        },
      },
    }
    expect(exportsFromDocJson(json).map((item) => item.summary)).toEqual([
      "Deprecated: Import from `@spy4x/tasks/model`. Does A.",
      "Deprecated: Use `c`. Does B.",
      "Does C.",
    ])
    expect(exportsFromDocJson(json).map((item) => item.deprecated)).toEqual([true, true, undefined])
  })

  it("marks an overloaded function deprecated only when every documented overload is", () => {
    const overload = (doc: string, deprecated?: string) => ({
      kind: "function",
      jsDoc: { doc, ...(deprecated && { tags: [{ kind: "deprecated", doc: deprecated }] }) },
    })
    const json = {
      nodes: {
        "file:///a.ts": {
          symbols: [
            { name: "mixed", declarations: [overload("New form."), overload("Old.", "Use new")] },
            {
              name: "old",
              declarations: [overload("Old A.", "Use x"), overload("Old B.", "Use y")],
            },
            { name: "reversed", declarations: [overload("Old.", "Use new"), overload("New.")] },
            { name: "undocumented", declarations: [{ kind: "function" }, overload("B.", "Use z")] },
          ],
        },
      },
    }
    expect(exportsFromDocJson(json).map(({ summary, deprecated }) => [summary, deprecated]))
      .toEqual([
        ["New form.", undefined],
        ["Deprecated: Use x. Old A.", true],
        ["Old.", undefined],
        ["Deprecated: Use z. B.", true],
      ])
  })
})

describe("deprecatedSummary", () => {
  it("says only Deprecated when the tag has no text and the export no summary", () => {
    expect(deprecatedSummary("", [{ kind: "deprecated" }])).toBe("Deprecated.")
  })

  it("leaves the summary alone without the tag", () => {
    expect(deprecatedSummary("Does A.", [{ kind: "example", doc: "a()" }])).toBe("Does A.")
    expect(deprecatedSummary("Does A.", undefined)).toBe("Does A.")
  })
})

describe("describesParameters", () => {
  const named = (name: string, kind: string) => ({ name, kind, summary: "" })
  const dropped = (...exports: { name: string; kind: string; summary: string }[]) =>
    [...describesParameters(exports)].sort()

  it("leaves out a type named after a listed export plus a parameter suffix", () => {
    expect(dropped(
      named("Notice", "function"),
      named("NoticeProps", "interface"),
      named("NoticeLabels", "type"),
      named("NoticeOptions", "interface"),
      named("NoticeConfig", "interface"),
      named("NoticeDeps", "interface"),
      named("NoticeInput", "type"),
    )).toEqual([
      "NoticeConfig",
      "NoticeDeps",
      "NoticeInput",
      "NoticeLabels",
      "NoticeOptions",
      "NoticeProps",
    ])
  })

  it("matches a function that starts in lower case or with create", () => {
    expect(dropped(
      named("safeFetch", "function"),
      named("SafeFetchOptions", "interface"),
      named("createStorage", "function"),
      named("StorageConfig", "type"),
    )).toEqual(["SafeFetchOptions", "StorageConfig"])
  })

  it("keeps a type whose name follows no listed export", () => {
    expect(dropped(named("parseIcal", "function"), named("IcalParseOptions", "interface")))
      .toEqual([])
    expect(dropped(named("Options", "interface"), named("Props", "type"))).toEqual([])
  })

  it("keeps a type with another ending, such as a result or a store", () => {
    expect(dropped(
      named("safeFetch", "function"),
      named("SafeFetchResult", "type"),
      named("Billing", "interface"),
      named("BillingProvider", "interface"),
      named("BillingStore", "interface"),
    )).toEqual([])
  })

  it("keeps a function, class, constant or enum whatever its name", () => {
    expect(dropped(
      named("Notice", "function"),
      named("NoticeOptions", "function"),
      named("NoticeConfig", "class"),
      named("NoticeInput", "constant"),
      named("NoticeLabels", "enum"),
    )).toEqual([])
  })

  it("keeps a type named after an interface, a type, an enum or a constant", () => {
    expect(dropped(
      named("Alarm", "interface"),
      named("AlarmInput", "interface"),
      named("AlarmTrigger", "type"),
      named("AlarmTriggerInput", "type"),
      named("Status", "enum"),
      named("StatusLabels", "type"),
      named("LIMIT", "constant"),
      named("LIMITOptions", "interface"),
    )).toEqual([])
  })

  it("leaves out a type named after a class", () => {
    expect(dropped(named("NtfyClient", "class"), named("NtfyClientConfig", "interface")))
      .toEqual(["NtfyClientConfig"])
  })
})

describe("exportLine", () => {
  it("joins name, kind, import specifier and summary with one tab each", () => {
    const item = { name: "parseIp", kind: "function", summary: "Parse one address." }
    expect(exportLine(item, "@spy4x/net/ip")).toBe(
      "parseIp\tfunction\t@spy4x/net/ip\tParse one address.",
    )
  })

  it("keeps three tabs when there is no summary", () => {
    expect(exportLine({ name: "Bare", kind: "interface", summary: "" }, "@spy4x/net/ip")).toBe(
      "Bare\tinterface\t@spy4x/net/ip\t",
    )
  })

  it("turns a tab or a line break inside a summary into one space", () => {
    const item = { name: "f", kind: "function", summary: "One\ttwo\r\nthree. " }
    expect(exportLine(item, "@spy4x/net")).toBe("f\tfunction\t@spy4x/net\tOne two three.")
  })
})

describe("renderLlms", () => {
  const entry = { specifier: "@spy4x/net/ip", pkg: "net" }
  const summary = "IP address parsing."
  const exports = [
    { name: "ParseIpOptions", kind: "interface", summary: "What parseIp takes." },
    { name: "ParseIpResult", kind: "type", summary: "What parseIp returns." },
    { name: "parseIp", kind: "function", summary: "Parse one address." },
  ]

  it("writes the header, a module line and one line per export, and nothing else", () => {
    expect(renderLlms([{ entry, summary, exports }], "1.2.3").split("\n")).toEqual([
      ...header("1.2.3"),
      "@spy4x/net/ip\tmodule\t@spy4x/net/ip\tIP address parsing.",
      "ParseIpResult\ttype\t@spy4x/net/ip\tWhat parseIp returns.",
      "parseIp\tfunction\t@spy4x/net/ip\tParse one address.",
      "",
    ])
  })

  it("starts every header line with #, so none reads as an export", () => {
    for (const line of header("1.2.3")) {
      expect(line.startsWith("# ")).toBe(true)
      expect(line).not.toContain("\t")
    }
  })

  it("names the version and the deno doc command for a signature in the header", () => {
    const text = header("1.2.3").join("\n")
    expect(text).toContain("# ts-libs 1.2.3:")
    expect(text).toContain("NO_COLOR=1 deno doc --filter <name> jsr:")
    expect(text).toContain("jsr:@spy4x/net@1.2.3/ip")
  })

  it("leaves a parameter type out only in the entry point that lists its namesake", () => {
    const other = { specifier: "@spy4x/net/types", pkg: "net" }
    const text = renderLlms(
      [
        { entry, summary, exports },
        { entry: other, summary: "Shared types.", exports: [exports[0]] },
      ],
      "1.2.3",
    )
    expect(text).not.toContain("ParseIpOptions\tinterface\t@spy4x/net/ip\t")
    expect(text).toContain("ParseIpOptions\tinterface\t@spy4x/net/types\tWhat parseIp takes.\n")
  })

  it("lists a declaration two entry points reach once, under the one with fewer exports", () => {
    const at = (declaredAt: string, name: string) => ({
      name,
      kind: "function",
      summary: `Does ${name}.`,
      declaredAt,
    })
    const barrel = { specifier: "@spy4x/net", pkg: "net" }
    const text = renderLlms(
      [
        {
          entry: barrel,
          summary: "Everything.",
          exports: [at("net/ip.ts:1:0", "parseIp"), at("net/url.ts:1:0", "parseUrl")],
        },
        { entry, summary, exports: [at("net/ip.ts:1:0", "parseIp")] },
      ],
      "1.2.3",
    )
    const rows = text.split("\n").filter((line) => line.startsWith("parseIp\t"))
    expect(rows).toEqual(["parseIp\tfunction\t@spy4x/net/ip\tDoes parseIp."])
    expect(text).toContain("parseUrl\tfunction\t@spy4x/net\tDoes parseUrl.")
  })

  it("leaves a parameter type out everywhere once one entry point lists its namesake", () => {
    const options = { ...exports[0], declaredAt: "net/ip.ts:9:0" }
    const types = { specifier: "@spy4x/net/types", pkg: "net" }
    const text = renderLlms(
      [
        { entry, summary, exports: [options, exports[2]] },
        { entry: types, summary: "Shared types.", exports: [options] },
      ],
      "1.2.3",
    )
    expect(text).not.toContain("ParseIpOptions")
  })

  it("keeps a line for each name one declaration is exported under", () => {
    const named = (name: string) => ({
      name,
      kind: "type",
      summary: "A to-do status.",
      declaredAt: "time/todo.ts:33:0",
    })
    const model = { specifier: "@spy4x/time/model", pkg: "time" }
    const text = renderLlms(
      [
        { entry, summary, exports: [named("TodoStatus")] },
        {
          entry: model,
          summary: "The model.",
          exports: [named("TaskStatus"), named("TodoStatus")],
        },
      ],
      "1.2.3",
    )
    expect(text).toContain("\nTodoStatus\ttype\t@spy4x/net/ip\t")
    expect(text).toContain("\nTaskStatus\ttype\t@spy4x/time/model\t")
  })

  it("homes an export where it is not deprecated, then where its own file declares it", () => {
    const item = (summary: string, deprecated?: boolean) => ({
      name: "parseIp",
      kind: "function",
      summary,
      declaredAt: "net/ip.ts:1:0",
      ...(deprecated && { deprecated }),
    })
    const barrel = { specifier: "@spy4x/net", pkg: "net" }
    const old = { specifier: "@spy4x/old/ip", pkg: "old" }
    const other = { name: "x", kind: "function", summary: "Does x.", declaredAt: "net/x.ts:1:0" }
    const text = renderLlms(
      [
        { entry: barrel, summary: "Everything.", exports: [item("Parses."), other] },
        {
          entry,
          file: "net/ip.ts",
          summary,
          exports: [item("Deprecated: Use `@spy4x/net`.", true)],
        },
        { entry: old, summary: "Old.", exports: [item("Parses.")] },
      ],
      "1.2.3",
    )
    expect(text).toContain("\nparseIp\tfunction\t@spy4x/old/ip\tParses.")
    const own = renderLlms(
      [
        { entry: barrel, summary: "Everything.", exports: [item("Parses.")] },
        { entry, file: "net/ip.ts", summary, exports: [item("Parses."), other] },
      ],
      "1.2.3",
    )
    expect(own).toContain("\nparseIp\tfunction\t@spy4x/net/ip\tParses.")
  })

  it("ranks by the @deprecated tag, not by a summary that starts with the word", () => {
    const item = { name: "drop", kind: "function", declaredAt: "net/ip.ts:1:0" }
    const barrel = { specifier: "@spy4x/net", pkg: "net" }
    const other = { name: "x", kind: "function", summary: "Does x.", declaredAt: "net/x.ts:1:0" }
    const text = renderLlms(
      [
        { entry: barrel, summary: "Everything.", exports: [{ ...item, summary: "Drops." }, other] },
        {
          entry,
          file: "net/ip.ts",
          summary,
          exports: [{ ...item, summary: "Deprecated flags are dropped." }],
        },
      ],
      "1.2.3",
    )
    expect(text).toContain("\ndrop\tfunction\t@spy4x/net/ip\tDeprecated flags are dropped.")
  })

  it("keeps one line each for different declarations that share a name", () => {
    const other = { specifier: "@spy4x/clock", pkg: "clock" }
    const clock = (declaredAt: string) => ({
      name: "Clock",
      kind: "type",
      summary: "A clock.",
      declaredAt,
    })
    const text = renderLlms(
      [
        { entry: other, summary: "Clocks.", exports: [clock("clock/a.ts:1:0")] },
        { entry, summary, exports: [clock("net/b.ts:1:0")] },
      ],
      "1.2.3",
    )
    expect(text.split("\n").filter((line) => line.startsWith("Clock\t")).length).toBe(2)
  })

  it("refuses an export whose summary is empty or only its name, naming it and its file", () => {
    const render =
      (item: { name: string; kind: string; summary: string; declaredAt: string }) => () =>
        renderLlms([{ entry, summary, exports: [item] }], "1.2.3")
    expect(render({ name: "Bare", kind: "type", summary: "", declaredAt: "net/a.ts:3:0" }))
      .toThrow("Bare (net/a.ts:3:0)")
    expect(render({ name: "Bare", kind: "type", summary: "`Bare`.", declaredAt: "net/a.ts:3:0" }))
      .toThrow("Bare (net/a.ts:3:0)")
  })

  it("refuses an entry point without a module doc", () => {
    expect(() => renderLlms([{ entry, summary: "", exports }], "1.2.3"))
      .toThrow("@spy4x/net/ip (its module doc)")
  })
})

describe("moduleSummary", () => {
  it("takes the first sentence of the entry point's module doc", () => {
    const json = {
      nodes: { "file:///a.ts": { module_doc: { doc: "Rate limits. More." }, symbols: [] } },
    }
    expect(moduleSummary(json, "file:///a.ts")).toBe("Rate limits.")
  })

  it("reads the entry point's own module doc when a re-exported file comes first", () => {
    const json = {
      nodes: {
        "file:///old.ts": { module_doc: { doc: "The old module. More." }, symbols: [] },
        "file:///new.ts": { module_doc: { doc: "The new module. More." }, symbols: [] },
      },
    }
    expect(moduleSummary(json, "file:///new.ts")).toBe("The new module.")
  })

  it("says a deprecated module is deprecated and names its replacement", () => {
    const json = {
      nodes: {
        "file:///old.ts": {
          module_doc: {
            doc: "The old module.",
            tags: [{ kind: "deprecated", doc: "Import from `@spy4x/tasks/edit`." }],
          },
          symbols: [],
        },
      },
    }
    expect(moduleSummary(json, "file:///old.ts"))
      .toBe("Deprecated: Import from `@spy4x/tasks/edit`. The old module.")
  })

  it("is empty when the entry point's file is not among the nodes", () => {
    const json = {
      nodes: { "file:///old.ts": { module_doc: { doc: "The old module." }, symbols: [] } },
    }
    expect(moduleSummary(json, "file:///new.ts")).toBe("")
  })
})

describe("exportsFromDocJson declaredAt", () => {
  it("records where an export is declared, relative to the repository root", () => {
    const json = {
      nodes: {
        "file:///repo/net/mod.ts": {
          symbols: [{
            name: "parseIp",
            declarations: [{
              kind: "function",
              location: { filename: "file:///repo/net/ip.ts", line: 4, col: 0 },
            }],
          }],
        },
      },
    }
    expect(exportsFromDocJson(json, "file:///repo/")[0].declaredAt).toBe("net/ip.ts:4:0")
  })
})

describe("missedSearches", () => {
  const text = [
    ...header("1.2.3"),
    "@spy4x/time/cron\tmodule\t@spy4x/time/cron\tParses CRON expressions.",
    "@spy4x/net/ip\tmodule\t@spy4x/net/ip\tIP address parsing.",
    "slugify\tfunction\t@spy4x/net/ip\tMakes a slug.",
    "",
  ].join("\n")

  it("finds nothing missed when the module line holds the words, in any case", () => {
    expect(missedSearches(text, [["cron", "@spy4x/time/cron"]])).toEqual([])
  })

  it("returns a search whose words its module line lacks", () => {
    expect(missedSearches(text, [["rate limit", "@spy4x/net/ip"]]))
      .toEqual([["rate limit", "@spy4x/net/ip"]])
  })

  it("does not count a hit on a line that is not the module's own line", () => {
    expect(missedSearches(text, [["slug", "@spy4x/net/ip"]])).toEqual([["slug", "@spy4x/net/ip"]])
  })

  it("returns a search whose module has no line at all", () => {
    expect(missedSearches(text, [["cron", "@spy4x/time/tz"]])).toEqual([["cron", "@spy4x/time/tz"]])
  })

  it("misses every real search in a text with no module line", () => {
    expect(SEARCHES.length).toBeGreaterThan(0)
    expect(missedSearches(``, SEARCHES)).toEqual(SEARCHES)
  })
})

// `llms.txt` is regenerated only by `deno task release:bump`, so between releases it lists the
// last release's exports. These checks hold for it all the same.
describe("generated files", () => {
  const root = fromFileUrl(import.meta.resolve("../../"))
  const fix = "Restore it with `git checkout origin/main -- llms.txt`; only a release rewrites it."

  it("llms.txt has four tab-separated fields on every line that is not a # line", async () => {
    const text = await Deno.readTextFile(`${root}/llms.txt`)
    const lines = text.split("\n").filter((line) => line !== "" && !line.startsWith("#"))
    expect(lines.length).toBeGreaterThan(0)
    for (const line of lines) {
      if (line.split("\t").length !== 4) {
        throw new Error(`llms.txt: not four fields: ${line}. ${fix}`)
      }
    }
  })

  it("llms.txt starts with the header at the packages' version", async () => {
    const text = await Deno.readTextFile(`${root}/llms.txt`)
    const version = await packageVersion(root, await loadEntries(root))
    if (!text.startsWith(`${header(version).join("\n")}\n`)) {
      throw new Error(`llms.txt: the header is not at ${version}. ${fix}`)
    }
  })
})
