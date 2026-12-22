// Builds the text of `llms.txt` at the repository root, for an agent working in another
// repository that uses this library. `deno task release:bump` writes it in the release PR
// (`buildLlms`); between releases the file lists the last release's exports.
//
// `llms.txt` lists what every published entry point exports, one line each, as four fields
// separated by tabs: name, kind, import specifier and the first sentence of its JSDoc
// (`exportLine`). Agents in other repositories search it with `grep`, so every line stands alone;
// the header lines, which are not exports, start with `#`. A type named after a function or class
// whose parameters it describes is left out (`describesParameters`). The names, kinds and JSDoc
// come from `deno doc --json`; the entry points come from the same `exports` maps `contract.ts`
// reads. Usage lives in each module's `@module` doc, which `deno doc` and JSR show.
//
// Run directly (`deno task llms:check`, part of `deno task check`), it builds the text at the
// current version and writes nothing: it fails on a blank summary or on a missed search
// (`SEARCHES`), so a PR finds out before the release does. `deno doc` needs `--allow-run`, which
// the unit tier does not have, so this check is a task of its own.

import { join, toFileUrl } from "@std/path"
import { denoDoc, type Entry, loadEntries, resolveEntry } from "./contract.ts"

/** One exported name, as `llms.txt` lists it. */
export interface ExportedName {
  name: string
  /** `function`, `class`, `interface`, `type`, `enum` or `constant`. */
  kind: string
  /**
   * First sentence of the JSDoc; empty when the export has none. A deprecated export's starts with
   * `Deprecated: ` and the first sentence of its `@deprecated` text.
   */
  summary: string
  /** True when its own JSDoc or its module's carries `@deprecated`; `homeEntries` ranks by it. */
  deprecated?: boolean
  /**
   * Where the export is declared, as `file:line:col`, with the file relative to the repository
   * root. Two entry points that list the same place under the same name list one export, which
   * gets one line (`exportKey`); a re-export under another name keeps its own line.
   */
  declaredAt?: string
}

/** One entry point with everything it exports. */
export interface EntryExports {
  entry: Entry
  /** The entry point's own file, relative to the repository root, as `resolveEntry` gives it. */
  file?: string
  /** The first sentence of the entry point's module doc: the summary of its `module` line. */
  summary: string
  exports: ExportedName[]
}

const KINDS: Record<string, string> = {
  variable: "constant",
  typeAlias: "type",
}

/**
 * The first sentence of a JSDoc text, on one line. A `{@link X}` reads as `X`. Empty when there is
 * no text: a summary is never invented.
 */
export function firstSentence(doc: string | undefined): string {
  const paragraph = (doc ?? "").trim().split(/\n\s*\n/)[0]
  const flat = paragraph.replace(/\{@link(?:code|plain)?\s+([^}\s|]+)(?:[\s|][^}]*)?\}/g, "$1")
    .replace(/\s+/g, " ").trim()
  let end = -1
  for (const match of flat.matchAll(/[.!?](?:\s|$)/g)) {
    // "e.g." and "i.e." do not end a sentence.
    if (/(?:^|\s)(?:e\.g|i\.e)$/i.test(flat.slice(0, match.index))) continue
    end = match.index
    break
  }
  return end === -1 ? flat : flat.slice(0, end + 1)
}

interface DocTag {
  kind: string
  doc?: string
}

interface DocJson {
  nodes: Record<string, {
    /** The module's own JSDoc; a `@deprecated` tag here covers every export of the module. */
    module_doc?: { doc?: string; tags?: DocTag[] }
    symbols: {
      name: string
      declarations: {
        kind: string
        location?: { filename: string; line: number; col: number }
        jsDoc?: { doc?: string; tags?: DocTag[] }
      }[]
    }[]
  }>
}

/**
 * The first sentence of the module doc of the entry point `deno doc --json` was given. `fileUrl` is
 * that entry point's file as a `file:` URL: the node of a re-exported file may come first. A
 * deprecated module's starts as `deprecatedSummary` writes it. Empty when no node has that URL,
 * which `renderLlms` refuses.
 */
export function moduleSummary(json: DocJson, fileUrl: string): string {
  const doc = json.nodes[fileUrl]?.module_doc
  return doc === undefined ? `` : deprecatedSummary(firstSentence(doc.doc), doc.tags)
}

/**
 * The summary of an export whose JSDoc, or whose module's JSDoc, carries `@deprecated`: the
 * word, the first sentence of the tag's text (which names the replacement), then the summary.
 * Without the tag the summary comes back unchanged.
 */
export function deprecatedSummary(summary: string, tags: DocTag[] | undefined): string {
  const tag = tags?.find((item) => item.kind === `deprecated`)
  if (tag === undefined) return summary
  const reason = firstSentence(tag.doc)
  const stop = /[.!?]$/.test(reason) ? `` : `.`
  return `${reason === `` ? `Deprecated.` : `Deprecated: ${reason}${stop}`} ${summary}`.trim()
}

/**
 * The exports in `deno doc --json` output, sorted by name (code-unit order, locale-free).
 * `rootUrl` is the repository root as a `file:` URL ending in `/`; `declaredAt` drops it.
 */
export function exportsFromDocJson(json: DocJson, rootUrl = ``): ExportedName[] {
  const found: ExportedName[] = []
  for (const node of Object.values(json.nodes)) {
    for (const symbol of node.symbols) {
      const first = symbol.declarations[0]
      if (first === undefined) continue
      // Overloads share a name; the first declaration that has a JSDoc carries the summary.
      const documented = symbol.declarations.find((declaration) => declaration.jsDoc?.doc)
      // A deprecated old overload never marks the new form beside it: the export is deprecated by
      // its own tag only when every documented declaration carries one.
      const docs = symbol.declarations.filter((declaration) => declaration.jsDoc)
      const all = docs.every((declaration) =>
        declaration.jsDoc?.tags?.some((tag) => tag.kind === `deprecated`)
      )
      const own = all ? docs[0] : undefined
      const at = first.location
      const tags = own?.jsDoc?.tags ?? node.module_doc?.tags
      found.push({
        name: symbol.name,
        kind: KINDS[first.kind] ?? first.kind,
        summary: deprecatedSummary(firstSentence(documented?.jsDoc?.doc), tags),
        ...(tags?.some((tag) => tag.kind === `deprecated`) && { deprecated: true }),
        ...(at && {
          declaredAt: `${at.filename.replace(rootUrl, ``)}:${at.line}:${at.col}`,
        }),
      })
    }
  }
  return found.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/** The endings of a type that describes the parameters of the function or class it is named after. */
export const PARAMETER_SUFFIXES = [`Props`, `Labels`, `Options`, `Config`, `Deps`, `Input`]

/**
 * The exports of one entry point that `llms.txt` leaves out: a `type` or `interface` named after
 * a function or class of the same entry point plus one of `PARAMETER_SUFFIXES`. For `FooOptions`
 * that owner is `Foo`, `foo` or `createFoo`. An interface or a type is never an owner: a type named
 * after one (`AlarmInput` next to the interface `Alarm`) is a shape of its own, not a parameter.
 */
export function describesParameters(exports: ExportedName[]): Set<string> {
  const kinds = new Map(exports.map((item) => [item.name, item.kind]))
  const takesParameters = (name: string) =>
    kinds.get(name) === `function` || kinds.get(name) === `class`
  const dropped = new Set<string>()
  for (const { name, kind } of exports) {
    if (kind !== `type` && kind !== `interface`) continue
    const suffix = PARAMETER_SUFFIXES.find((item) => name.endsWith(item) && name !== item)
    if (suffix === undefined) continue
    const base = name.slice(0, -suffix.length)
    const owners = [base, base[0].toLowerCase() + base.slice(1), `create${base}`]
    if (owners.some(takesParameters)) dropped.add(name)
  }
  return dropped
}

/**
 * One line of `llms.txt`: name, kind, import specifier and summary, separated by one tab each.
 * Any run of whitespace inside a field becomes one space, so a line always has exactly three
 * tabs; an empty summary leaves the fourth field empty.
 */
export function exportLine(item: ExportedName, specifier: string): string {
  return [item.name, item.kind, specifier, item.summary]
    .map((field) => field.replace(/\s+/g, ` `).trim()).join(`\t`)
}

/**
 * The first lines of `llms.txt`, for the packages at `version`. Each starts with `#`, as every
 * line that is not an export does.
 */
export function header(version: string): string[] {
  return [
    `# ts-libs ${version}: the exports of the @spy4x/* packages on JSR, one per line.`,
    `# Columns, separated by one tab: name, kind, import specifier, summary.`,
    `# Each entry point has a line of kind module, named by its import specifier, saying what it is for.`,
    `# Search: git grep -n -i '<word>' origin/main -- llms.txt`,
    `# Use: deno add jsr:<package>, then import { <name> } from "<import specifier>".`,
    `# Signature: NO_COLOR=1 deno doc --filter <name> jsr:<import specifier with @${version} after the package>, e.g. jsr:@spy4x/net@${version}/ip`,
    `# Left out: a type or interface that describes the parameters of a listed function or class Foo, foo or createFoo and is named Foo plus ${
      PARAMETER_SUFFIXES.join(`, `)
    }. Its signature: https://jsr.io/<package>/doc`,
    `# Usage: each entry point's module doc, https://jsr.io/<package>/doc/<entry>`,
  ]
}

/** True when a summary says nothing: empty, or the name again (case, backticks and stop aside). */
export function isBlankSummary(summary: string, name: string): boolean {
  const bare = (text: string) => text.replace(/[`.]/g, ``).trim().toLowerCase()
  return bare(summary) === `` || bare(summary) === bare(name)
}

/** What makes two lines one export: the declaration place and the name it is exported under. */
export function exportKey(item: ExportedName): string | undefined {
  return item.declaredAt === undefined ? undefined : `${item.declaredAt} ${item.name}`
}

/**
 * The entry point whose line names each export that several entry points list, keyed by
 * `exportKey`. In order: one where it carries no `@deprecated` tag (a module kept only until 2.0
 * loses to its new home), one whose own file declares it, the one with the fewest exports, and on a tie
 * the first by specifier.
 */
export function homeEntries(entries: EntryExports[]): Map<string, string> {
  const homes = new Map<string, { specifier: string; rank: number[] }>()
  for (const { entry, file, exports } of entries) {
    for (const item of exports) {
      const key = exportKey(item)
      if (key === undefined) continue
      const rank = [
        item.deprecated ? 1 : 0,
        file !== undefined && item.declaredAt?.startsWith(`${file}:`) ? 0 : 1,
        exports.length,
      ]
      const home = homes.get(key)
      const differs = home ? rank.findIndex((value, index) => value !== home.rank[index]) : -1
      if (home === undefined || (differs !== -1 && rank[differs] < home.rank[differs])) {
        homes.set(key, { specifier: entry.specifier, rank })
      }
    }
  }
  return new Map([...homes].map(([key, home]) => [key, home.specifier]))
}

/**
 * The text of `llms.txt`. Deterministic: no dates, sorted entries and names. Each entry point gets
 * a `module` line, then one line per export it is the home of (`homeEntries`). A parameter type
 * left out in one entry point (`describesParameters`) is left out in every one. Throws on an
 * export or an entry point whose summary is blank (`isBlankSummary`), naming its file.
 */
export function renderLlms(entries: EntryExports[], version: string): string {
  const homes = homeEntries(entries)
  const droppedAt = new Set<string>()
  const dropped = entries.map(({ exports }) => {
    const names = describesParameters(exports)
    for (const item of exports) {
      const key = exportKey(item)
      if (names.has(item.name) && key) droppedAt.add(key)
    }
    return names
  })
  const blank: string[] = []
  const lines = header(version)
  entries.forEach(({ entry, summary, exports }, index) => {
    if (isBlankSummary(summary, ``)) blank.push(`${entry.specifier} (its module doc)`)
    lines.push(exportLine({ name: entry.specifier, kind: `module`, summary }, entry.specifier))
    for (const item of exports) {
      if (dropped[index].has(item.name)) continue
      const key = exportKey(item)
      if (key && droppedAt.has(key)) continue
      if (key && homes.get(key) !== entry.specifier) continue
      if (isBlankSummary(item.summary, item.name)) {
        blank.push(`${item.name} (${item.declaredAt ?? entry.specifier})`)
      }
      lines.push(exportLine(item, entry.specifier))
    }
  })
  if (blank.length > 0) {
    throw new Error(`llms.txt: write a one-sentence JSDoc summary for: ${blank.join(`, `)}`)
  }
  lines.push(``)
  return lines.join("\n")
}

/**
 * Real searches an agent in another repository runs before writing code, each with the entry
 * point whose module line must answer it. A miss means the agent writes a second copy.
 */
export const SEARCHES: [search: string, module: string][] = [
  ["rate limit", "@spy4x/platform/rate-limit"],
  ["send email", "@spy4x/email/sender"],
  ["csrf", "@spy4x/server/http/same-origin"],
  ["time zone", "@spy4x/time/tz"],
  ["retry", "@spy4x/integrations"],
  ["uuid", "@spy4x/platform/universal/uuid"],
  ["markdown", "@spy4x/platform/universal/markdown"],
  ["push notification", "@spy4x/integrations/push"],
  ["idempotency", "@spy4x/server/idempotency"],
  ["sitemap", "@spy4x/platform/universal/seo"],
  ["slug", "@spy4x/platform/universal/text"],
  ["money", "@spy4x/platform/universal/money"],
  ["cron", "@spy4x/time/cron"],
  ["webhook", "@spy4x/integrations/webhooks"],
  ["structured logger", "@spy4x/platform/universal/logger"],
]

/**
 * The searches that a case-insensitive `grep` of `text` does not answer: only a hit on the line
 * that starts with `<module>\tmodule\t` counts.
 */
export function missedSearches(
  text: string,
  searches: [string, string][],
): [string, string][] {
  const lines = text.split("\n")
  return searches.filter(([search, module]) =>
    !lines.some((line) =>
      line.startsWith(`${module}\tmodule\t`) && line.toLowerCase().includes(search.toLowerCase())
    )
  )
}

/** The version every package carries, read from the first entry point's `deno.json`. */
export async function packageVersion(root: string, entries: Entry[]): Promise<string> {
  const pkg = entries[0]?.pkg
  if (pkg === undefined) throw new Error(`no entry points to read a version from`)
  const { version } = JSON.parse(await Deno.readTextFile(join(root, pkg, `deno.json`)))
  if (typeof version !== `string`) throw new Error(`${pkg}/deno.json has no version`)
  return version
}

/**
 * The whole text of `llms.txt` with its header at `version`, from `deno doc` of every entry point
 * in the working directory's workspace. Throws as `renderLlms` does on a blank summary.
 */
export async function buildLlms(version: string): Promise<string> {
  const entries = await loadEntries()
  const rootUrl = `${toFileUrl(Deno.cwd()).href}/`
  const withExports: EntryExports[] = []
  for (const entry of entries) {
    const file = await resolveEntry(entry.specifier)
    const json = JSON.parse(await denoDoc(["--json", file]))
    withExports.push({
      entry,
      file,
      summary: moduleSummary(json, toFileUrl(join(Deno.cwd(), file)).href),
      exports: exportsFromDocJson(json, rootUrl),
    })
  }
  return renderLlms(withExports, version)
}

async function main() {
  const text = await buildLlms(await packageVersion(".", await loadEntries()))
  const missed = missedSearches(text, SEARCHES)
  if (missed.length > 0) {
    for (const [search, module] of missed) {
      const fix = `put the words in the first sentence of its module doc`
      console.error(`llms.txt: grep -i '${search}' misses the module line of ${module}: ${fix}.`)
    }
    Deno.exit(1)
  }
  const lines = text.split("\n").filter((line) => line !== `` && !line.startsWith(`#`)).length
  console.log(`llms.txt would build: ${lines} lines, no blank summary, every search found.`)
}

if (import.meta.main) await main()
