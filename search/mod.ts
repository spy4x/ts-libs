/**
 * A forgiving full-text search for site and app search boxes, on the server and in the browser.
 *
 * Built on MiniSearch: it ranks, tokenises and finds prefixes and typos. This module adds what a
 * person expects of a search box:
 *
 * - **One spelling for every word.** Index and query words are folded the same way: lower case,
 *   accents removed, `ё` read as `е`, Cyrillic spelled in Latin letters, and `kh` read as `h` and
 *   `y` and `j` as `i`. So `gosuslugi`, `gosuslugy` and `госуслуги` all find `ГосУслуги`.
 * - **The spelling typed first.** A hit whose label, aliases, keywords or detail match the query as
 *   spelled (only case and accents ignored) scores up to a quarter more, so it ranks above an
 *   otherwise equal hit that matches only after folding: `jam` lists "Jam recipes" before "Yam
 *   recipes".
 * - **Hyphenated words.** "E-mail" is indexed as `e`, `mail` and `email`, and a hyphenated query
 *   word matches joined or as all its parts, so `email` and `e-mail` find both "E-mail" and
 *   "Email", and `sign-up` finds "Sign up".
 * - **Aliases.** An entry's other names weigh as much as its label, and a hit says which alias
 *   matched, so the UI can show why it was found. Field weights: aliases = label > keywords >
 *   detail > text.
 * - **Three passes**, stopping at the first that finds anything: every word as a word prefix; the
 *   same query read in the other keyboard layout (ЙЦУКЕН and QWERTY); then one typo allowed in
 *   words of four letters or more, a swap of two neighbouring letters counting as one. `correction`
 *   says which pass answered.
 * - **Marked text without HTML.** `labelParts`, `detailParts` and a snippet of about 90 characters
 *   around the first body hit are runs of text, each marked as matched or not.
 *   A search that only needs the entries passes `marks: false` and gets none of them, which is
 *   several times faster for a query that matches many entries.
 * - **A prebuilt index.** A server calls `createIndex` and serves `JSON.stringify(index)`; the
 *   browser calls `loadIndex` on it, which is several times faster than indexing again.
 *
 * @example An entry with aliases
 * ```ts
 * import { createIndex, loadIndex } from "@spy4x/search"
 *
 * const index = createIndex([
 *   { label: "Тёмная тема", aliases: ["dark mode", "night theme"], href: "/settings/theme" },
 *   { label: "ГосУслуги", detail: "Public services portal", href: "/gosuslugi" },
 * ])
 *
 * index.search("dark").hits[0].alias // "dark mode"
 * index.search("gosuslugy").hits[0].entry.href // "/gosuslugi"
 * index.search("ujceckeub").correction // "layout": typed in the wrong layout
 *
 * // On the server: write the index to `/search.json`. In the browser: load it as it is.
 * const json = JSON.stringify(index)
 * loadIndex(json).search("темная").hits[0].labelParts
 * // [{ text: "Тёмная", match: true }, { text: " тема", match: false }]
 * ```
 *
 * @module
 */

import MiniSearch, {
  type AsPlainObject,
  type Options,
  type Query,
  type SearchResult,
} from "minisearch"
import { cyrillicToLatin, fold, swapLayout } from "@spy4x/platform/universal/text"

/** One thing a person can find: a page, a section, a setting, an action. */
export interface SearchEntry {
  /** The name the UI shows. */
  label: string
  /** Other names for the same thing; they weigh as much as the label. */
  aliases?: string[]
  /** Words a person may search for that the UI does not show. */
  keywords?: string[]
  /** A short line under the label. */
  detail?: string
  /** The body text, searched and used for the snippet. */
  text?: string
  /** The section the UI lists the entry under. */
  group?: string
  /** Where the entry leads. */
  href?: string
  /** The caller's own id of the entry. */
  id?: string
}

/** A run of text, marked when it is a word the query matched. */
export interface TextPart {
  /** The run's text, as the entry writes it. */
  text: string
  /** Whether the run is a word the query matched, to draw highlighted. */
  match: boolean
}

/** One entry the query found, with its text ready to draw. */
export interface SearchHit<E extends SearchEntry = SearchEntry> {
  /** The entry as it was passed to {@link createIndex}. */
  entry: E
  /**
   * MiniSearch's relevance score, raised by up to a quarter for the share of query words the
   * entry's label, aliases, keywords or detail match as spelled; hits are sorted by it, highest
   * first.
   */
  score: number
  /** The label in runs, the matched words marked. */
  labelParts: TextPart[]
  /** The detail in runs, the matched words marked; empty when the entry has no detail. */
  detailParts: TextPart[]
  /** About 90 characters of the body around its first matched word, when the body matched. */
  snippet?: TextPart[]
  /** The first alias that matched a query word the label does not hold, when one did. */
  alias?: string
}

/** What {@link SearchIndex.search} returns. */
export interface SearchResults<E extends SearchEntry = SearchEntry> {
  /** Best first; equal scores keep the order the entries were passed in. */
  hits: SearchHit<E>[]
  /**
   * Which pass answered: `"layout"` when the query was read in the other keyboard layout,
   * `"typo"` when one typo was allowed, absent when the query matched as typed.
   */
  correction?: "layout" | "typo"
}

/** The plain object {@link SearchIndex.toJSON} returns and {@link loadIndex} reads. */
export interface SearchIndexJSON<E extends SearchEntry = SearchEntry> {
  /** The entries the index was built from. */
  entries: E[]
  /** MiniSearch's own serialised index. */
  index: AsPlainObject
}

/** Options of {@link SearchIndex.search}. */
export interface SearchOptions {
  /**
   * The most hits to return, best first; all of them by default. Marking text costs more than
   * finding it, so a search box passes the number of rows it shows. Anything but a whole number
   * of zero or more throws a `RangeError`.
   */
  limit?: number
  /**
   * Whether to mark the text of each hit; `true` by default. `false` skips the spelling bonus and
   * the marking, which is most of the time of a query that matches many entries: hits come in
   * MiniSearch's score order with its score, `labelParts` and `detailParts` are empty, and there is
   * no `snippet` or `alias`. For a caller that only needs to know which entries match.
   */
  marks?: boolean
}

/** A built or loaded index. */
export interface SearchIndex<E extends SearchEntry = SearchEntry> {
  /** Finds the entries that match `query`; an empty query finds nothing. */
  search(query: string, options?: SearchOptions): SearchResults<E>
  /** The index as a plain object, for `JSON.stringify` and {@link loadIndex}. */
  toJSON(): SearchIndexJSON<E>
}

const FIELDS = ["label", "aliases", "keywords", "detail", "text"]
const BOOST = { label: 3, aliases: 3, keywords: 2, detail: 1.5, text: 1 }
/** The shortest folded word the typo pass lets differ by one edit. */
const MIN_TYPO_LENGTH = 4
const SNIPPET_LENGTH = 90
/** How much of the snippet comes before its first matched word. */
const SNIPPET_LEAD = 30
/** Letters, digits and the combining marks inside them, so Hindi or Thai words stay whole. */
const WORD = /[\p{L}\p{M}\p{N}]+/gu
/**
 * Words joined by hyphens, a lone word included: the ASCII hyphen, the hyphen sign or the
 * non-breaking hyphen.
 */
const COMPOUND = /[\p{L}\p{M}\p{N}]+(?:[-\u2010\u2011][\p{L}\p{M}\p{N}]+)*/gu
/** A word character at the end of a string. */
const WORD_END = /[\p{L}\p{M}\p{N}]$/u
/** One of the hyphens {@link COMPOUND} joins words with. */
const HYPHEN = /[-\u2010\u2011]/
/** A hyphen between two word characters. */
const INNER_HYPHEN = /(?<=[\p{L}\p{M}\p{N}])[-\u2010\u2011](?=[\p{L}\p{M}\p{N}])/gu
/**
 * How much a hit's score grows when every query word matches the entry as spelled; a share of the
 * words grows it by that share. It only reorders hits that fold to near-equal scores.
 */
const EXACT_BONUS = 0.25
/** The fields checked for the query as spelled: the body is left out, as reading it costs most. */
const SPELLED_FIELDS = ["label", "aliases", "keywords", "detail"] as const
type SpelledField = typeof SPELLED_FIELDS[number]
/** The longest query word the typo pass tries with neighbouring letters swapped. */
const MAX_SWAP_LENGTH = 32

/** What MiniSearch indexes: the entry and its position in the input, which is its id. */
interface Indexed {
  order: number
  entry: SearchEntry
}

/**
 * Folds one word so that every spelling of it meets in one form: {@link fold}, then
 * {@link cyrillicToLatin}, then `kh` as `h` and `y` and `j` as `i`.
 */
function foldWord(word: string): string {
  return cyrillicToLatin(fold(word)).replaceAll("kh", "h").replace(/[yj]/g, "i")
}

function wordsOf(text: string): string[] {
  return text.match(WORD) ?? []
}

/** Whether `word` occurs in `text` at the start of one of its words. */
function startsAWord(text: string, word: string): boolean {
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1)) {
    if (!WORD_END.test(text.slice(Math.max(0, at - 2), at))) return true
  }
  return false
}

function joinHyphens(text: string): string {
  return text.replace(INNER_HYPHEN, "")
}

/**
 * The words of indexed text: every word, and each hyphenated one joined, so "E-mail" is also
 * "Email".
 */
function indexWordsOf(text: string): string[] {
  const words = wordsOf(text)
  for (const compound of text.match(COMPOUND) ?? []) {
    const word = joinHyphens(compound)
    if (word !== compound) words.push(word)
  }
  return words
}

/**
 * The words of a query, each as the parts a hyphenated one is written in (one part for a plain
 * word), leaving out parts that fold to nothing, such as a lone `ь`.
 */
function queryWordsOf(text: string): string[][] {
  return (text.match(COMPOUND) ?? [])
    .map((compound) => wordsOf(compound).filter((part) => foldWord(part)))
    .filter((parts) => parts.length)
}

/**
 * `query` as MiniSearch reads it: every word must match, each through `match`, and a hyphenated
 * word matches joined or as all its parts, so `e-mail` finds "Email" and `sign-up` "Sign up".
 */
function queryOf(query: string, match: (word: string) => Query = (word) => word): Query {
  return {
    combineWith: "AND",
    queries: queryWordsOf(query).map((parts) =>
      parts.length === 1 ? match(parts[0]) : {
        combineWith: "OR",
        queries: [match(parts.join("")), { combineWith: "AND", queries: parts.map(match) }],
      }
    ),
  }
}

/** `word` with each pair of neighbouring letters swapped in turn, without repeats or `word`. */
function swapsOf(word: string): string[] {
  const letters = [...word]
  if (letters.length < MIN_TYPO_LENGTH || letters.length > MAX_SWAP_LENGTH) return []
  const swaps = new Set<string>()
  for (let i = 0; i < letters.length - 1; i++) {
    if (letters[i] === letters[i + 1]) continue
    const swapped = letters.slice()
    ;[swapped[i], swapped[i + 1]] = [swapped[i + 1], swapped[i]]
    swaps.add(swapped.join(""))
  }
  return [...swaps]
}

const OPTIONS: Options<Indexed> = {
  idField: "order",
  fields: FIELDS,
  extractField: (doc, field) =>
    field === "order" ? doc.order : doc.entry[field as keyof SearchEntry],
  stringifyField: (value) => Array.isArray(value) ? value.join(" ") : String(value),
  tokenize: indexWordsOf,
  processTerm: (term) => foldWord(term) || null,
  searchOptions: { boost: BOOST, prefix: true, combineWith: "AND", tokenize: wordsOf },
}

const TYPO = {
  fuzzy: (term: string) => term.length >= MIN_TYPO_LENGTH ? 1 : false,
}

/**
 * The typo pass's query: each word as typed with one edit allowed, or with two neighbouring letters
 * swapped and no other edit; a plain edit distance counts a swap as two edits.
 */
function typoQuery(query: string): Query {
  return queryOf(query, (word) => ({
    combineWith: "OR",
    queries: [{ ...TYPO, queries: [word] }, { fuzzy: false, queries: swapsOf(word) }],
  }))
}

/**
 * Builds an index over `entries`. Each entry needs a `label`.
 *
 * @throws When an entry has no `label` string.
 */
export function createIndex<E extends SearchEntry>(entries: E[]): SearchIndex<E> {
  requireLabels(entries)
  const mini = new MiniSearch<Indexed>(OPTIONS)
  mini.addAll(entries.map((entry, order) => ({ order, entry })))
  return new Index(entries, mini)
}

/**
 * Loads an index that {@link createIndex} built, from its JSON text or the parsed object.
 *
 * @throws When `json` is not a serialised index, when its entries and its index disagree on how
 * many documents there are (a stale or mismatched file), or when an entry has no `label` string.
 */
export function loadIndex<E extends SearchEntry = SearchEntry>(
  json: string | SearchIndexJSON<E>,
): SearchIndex<E> {
  const data: SearchIndexJSON<E> = typeof json === "string" ? JSON.parse(json) : json
  if (!Array.isArray(data?.entries) || typeof data.index !== "object" || data.index === null) {
    throw new Error("Not a serialised search index: expected { entries, index }")
  }
  if (data.entries.length !== data.index.documentCount) {
    throw new Error(
      `Not a serialised search index: ${data.entries.length} entries for ${data.index.documentCount} indexed documents`,
    )
  }
  requireLabels(data.entries)
  return new Index(data.entries, MiniSearch.loadJS<Indexed>(data.index, OPTIONS))
}

/** Throws when an entry has no `label` string, naming its position. */
function requireLabels(entries: SearchEntry[]): void {
  entries.forEach((entry, order) => {
    if (typeof entry?.label !== "string") throw new Error(`Search entry ${order} has no label`)
  })
}

class Index<E extends SearchEntry> implements SearchIndex<E> {
  /** {@link Index.spelledTexts} of each entry that has been a hit, by its position. */
  private readonly folded = new Map<number, Partial<Record<SpelledField, string>>>()

  constructor(private readonly entries: E[], private readonly mini: MiniSearch<Indexed>) {}

  search(query: string, options?: SearchOptions): SearchResults<E> {
    const limit = options?.limit ?? Infinity
    if (limit !== Infinity && !(Number.isInteger(limit) && limit >= 0)) {
      throw new RangeError(`Search limit ${limit} is not a whole number of zero or more`)
    }
    const marks = options?.marks ?? true
    let found = this.mini.search(queryOf(query))
    if (found.length) return { hits: this.hits(found, query, limit, marks) }
    const swapped = swapLayout(query)
    found = this.mini.search(queryOf(swapped))
    if (found.length) return { hits: this.hits(found, swapped, limit, marks), correction: "layout" }
    found = this.mini.search(typoQuery(query))
    if (found.length) return { hits: this.hits(found, query, limit, marks), correction: "typo" }
    return { hits: [] }
  }

  toJSON(): SearchIndexJSON<E> {
    return { entries: this.entries, index: this.mini.toJSON() }
  }

  private hits(
    found: SearchResult[],
    query: string,
    limit: number,
    marks: boolean,
  ): SearchHit<E>[] {
    if (!marks) {
      return found.slice(0, limit).map(({ id, score }) => ({
        entry: this.entries[id],
        score,
        labelParts: [],
        detailParts: [],
      }))
    }
    const spelled = queryWordsOf(query).map((parts) => parts.map(fold))
    // A hit whose score, raised by the whole bonus, stays below the limit-th score is left out
    // whatever its spelling, so its spelling is not read.
    const cutoff = limit < found.length
      ? found.map((result) => result.score).sort((a, b) => b - a)[limit - 1] ?? 0
      : 0
    return found
      .map((result) => {
        const share = result.score * (1 + EXACT_BONUS) < cutoff
          ? 0
          : this.spelledShare(result, spelled)
        return { result, score: result.score * (1 + EXACT_BONUS * share) }
      })
      .sort((a, b) => b.score - a.score || a.result.id - b.result.id)
      .slice(0, limit)
      .map(({ result, score }) => {
        const entry = this.entries[result.id]
        const terms = new Set(result.terms)
        const hit: SearchHit<E> = {
          entry,
          score,
          labelParts: markWords(entry.label, terms),
          detailParts: entry.detail ? markWords(entry.detail, terms) : [],
        }
        const snippet = entry.text && snippetOf(entry.text, terms)
        if (snippet) hit.snippet = snippet
        // A term the label holds already explains the hit; name an alias only for the others.
        const aliasTerms = new Set(
          Object.entries(result.match)
            .filter(([, fields]) => fields.includes("aliases") && !fields.includes("label"))
            .map(([term]) => term),
        )
        const alias = entry.aliases?.find((alias) =>
          indexWordsOf(alias).some((word) => aliasTerms.has(foldWord(word)))
        )
        if (alias) hit.alias = alias
        return hit
      })
  }

  /**
   * The share of `spelled` query words that start a word of the short fields `result` matched in,
   * both compared after {@link fold} only, so `jam` matches "Jam" as spelled and "Yam" only folded.
   * A hyphenated query word counts when it starts a word joined, or each of its parts does.
   */
  private spelledShare(result: SearchResult, spelled: string[][]): number {
    if (!spelled.length) return 0
    const texts = this.spelledTexts(result.id)
    const fields = new Set(Object.values(result.match).flat())
    const matched = SPELLED_FIELDS.flatMap((field) => fields.has(field) ? texts[field] ?? [] : [])
    const starts = (word: string) => matched.some((text) => startsAWord(text, word))
    const found = spelled.filter((parts) => starts(parts.join("")) || parts.every(starts))
    return found.length / spelled.length
  }

  /**
   * The short fields of the entry at `id` after {@link fold} only, each hyphenated word also
   * joined; worked out on the entry's first hit and kept, as folding costs more than the search.
   */
  private spelledTexts(id: number): Partial<Record<SpelledField, string>> {
    let texts = this.folded.get(id)
    if (texts) return texts
    const entry = this.entries[id]
    texts = {}
    for (const field of SPELLED_FIELDS) {
      const value = entry[field]
      if (value === undefined) continue
      const text = fold(Array.isArray(value) ? value.join(" ") : value)
      const joined = joinHyphens(text)
      texts[field] = joined === text ? text : `${text} ${joined}`
    }
    this.folded.set(id, texts)
    return texts
  }
}

/**
 * The words of `text` whose folded form is in `terms`, in order: a hyphenated word whole when its
 * joined form is in `terms`, else each of its parts that is.
 */
function* matchedWords(
  text: string,
  terms: Set<string>,
): Generator<{ index: number; word: string }> {
  for (const compound of text.matchAll(COMPOUND)) {
    const hyphenated = HYPHEN.test(compound[0])
    if (terms.has(foldWord(hyphenated ? joinHyphens(compound[0]) : compound[0]))) {
      yield { index: compound.index, word: compound[0] }
      continue
    }
    if (!hyphenated) continue
    for (const part of compound[0].matchAll(WORD)) {
      if (terms.has(foldWord(part[0]))) yield { index: compound.index + part.index, word: part[0] }
    }
  }
}

/** `text` in runs, each word whose folded form is in `terms` marked. */
function markWords(text: string, terms: Set<string>): TextPart[] {
  const parts: TextPart[] = []
  let rest = 0
  for (const { index, word } of matchedWords(text, terms)) {
    if (index > rest) parts.push({ text: text.slice(rest, index), match: false })
    parts.push({ text: word, match: true })
    rest = index + word.length
  }
  if (rest < text.length) parts.push({ text: text.slice(rest), match: false })
  return parts
}

/**
 * About {@link SNIPPET_LENGTH} characters of `text` around its first word in `terms`, cut at
 * spaces, with `…` where text was cut off, and the matched words marked.
 */
function snippetOf(text: string, terms: Set<string>): TextPart[] | undefined {
  text = text.replace(/\s+/g, " ").trim()
  const hit = matchedWords(text, terms).next().value
  if (!hit) return undefined
  let start = Math.max(0, Math.min(hit.index - SNIPPET_LEAD, text.length - SNIPPET_LENGTH))
  if (start > 0) {
    const space = text.indexOf(" ", start - 1)
    start = space >= 0 && space < hit.index ? space + 1 : hit.index
  }
  let end = Math.min(text.length, start + SNIPPET_LENGTH)
  if (end < text.length) {
    const space = text.lastIndexOf(" ", end)
    end = Math.max(space, hit.index + hit.word.length)
  }
  const parts = markWords(text.slice(start, end), terms)
  if (start > 0) prepend(parts, "…")
  if (end < text.length) append(parts, "…")
  return parts
}

function prepend(parts: TextPart[], text: string): void {
  if (parts[0]?.match === false) parts[0] = { text: text + parts[0].text, match: false }
  else parts.unshift({ text, match: false })
}

function append(parts: TextPart[], text: string): void {
  const last = parts.at(-1)
  if (last?.match === false) parts[parts.length - 1] = { text: last.text + text, match: false }
  else parts.push({ text, match: false })
}
