/**
 * Translations from flat JSON catalogs, with `Intl` doing the language work: plural forms, number
 * format, text direction and language choice. No i18n library and no build step.
 *
 * A catalog is one JSON file per language, English as the source:
 *
 * ```json
 * {
 *   "notes.empty": "No notes yet",
 *   "notes.count": { "one": "{count} note", "other": "{count} notes" },
 *   "signup.terms": "I agree to the <terms>Terms</terms>."
 * }
 * ```
 *
 * `{name}` inserts a value. A plural message is an object keyed by CLDR plural category. `<tag>…</tag>`
 * marks a span the caller renders, such as a link; tags do not nest and never become HTML.
 *
 * In a right-to-left language, each inserted value is wrapped in a first-strong isolate (U+2068 …
 * U+2069), so an English title, a duration or a negative sum keeps its own order and sign inside
 * the sentence. A value that already is one such isolate is inserted as is, so it is never wrapped
 * twice. Left-to-right languages get the value as is. A plural form is picked from the number
 * in `values.count`, never from its formatted digits.
 *
 * The checks that keep translations complete and current (`checkCatalogs`, `findUnusedKeys`,
 * `stampLocks`) are exported from here too; they live in `i18n-checks.ts`.
 *
 * One JSON file per language, English as the source. `{name}` inserts a value, a plural message is an
 * object keyed by CLDR category (`zero`, `one`, `two`, `few`, `many`, `other`), and `<tag>…</tag>`
 * marks a span the caller renders; `parts()` returns those spans, and nothing becomes HTML. A missing
 * key falls back to English and calls `onMissing`. `negotiateLanguage` only ever returns a member of
 * the supported list, so its result is safe as an import key. The loop, from catalog to lock:
 *
 * ```ts
 * import { expect } from "@std/expect"
 *
 * // i18n/app/en.json: { "notes.count": { "one": "{count} note", "other": "{count} notes" } }
 * // An app imports each one: `import en from "./i18n/app/en.json" with { type: "json" }`.
 * declare const en: Catalog<"notes.count">
 * declare const de: Catalog<"notes.count">
 * declare const header: string | null // the request's `Accept-Language`
 * const language = negotiateLanguage(parseAcceptLanguage(header), ["en", "de"], "en")
 * const { t, dir } = createTranslator<keyof typeof en>({
 *   language,
 *   catalogs: [{ source: en, translation: de }],
 * })
 * t("notes.count", { count: 3 }) // "3 Notizen"; dir is "ltr"
 *
 * // i18n.test.ts: every problem names the command that fixes it.
 * const locks = { de: await Deno.readTextFile("i18n/app/de.lock") }
 * expect(await checkCatalogs({ source: en, languages: { de }, locks })).toEqual([])
 * // The `i18n:stamp` task, once the translations match the English:
 * for (const [lang, text] of Object.entries(await stampLocks(en, { de }))) {
 *   await Deno.writeTextFile(`i18n/app/${lang}.lock`, text)
 * }
 * ```
 *
 * `checkCatalogs` reports a missing, extra or empty message, a stale one (its English changed after
 * the lock was stamped), placeholders or tags that differ from English, and plural forms that differ
 * from what `Intl.PluralRules` lists for the language. `findUnusedKeys` lists keys no source file
 * names, and `pseudoLocalize` makes the `en-XA` pseudo-language that finds text which skipped the
 * catalog. Problems name `deno task i18n:stamp` as the fix, so an app names its stamp task that.
 *
 * Whether a `.json` export of a published JSR package builds in Vite through `@deno/vite-plugin` is
 * proven in two halves only: a linked package's `.json` export resolved and built with one
 * chunk per language, and a `.json` file served by jsr.io loaded through the plugin. It holds end to
 * end once the first consumer ships one.
 *
 * @module
 */

export {
  type CatalogProblem,
  type CatalogProblemKind,
  checkCatalogs,
  type CheckCatalogsOptions,
  findUnusedKeys,
  type FindUnusedKeysOptions,
  stampLocks,
} from "./i18n-checks.ts"
export type {
  Catalog,
  CatalogPair,
  Message,
  MessagePart,
  MessageValues,
  PluralCategory,
  PluralMessage,
} from "./i18n-message.ts"
import { canonicalLocaleTag } from "./locale-tag.ts"
import {
  type Catalog,
  type CatalogPair,
  isMessage,
  type Message,
  type MessagePart,
  type MessageValues,
  PLACEHOLDER,
  TAG,
} from "./i18n-message.ts"

/** Text direction of a language. */
export type TextDirection = "ltr" | "rtl"

/** Options of {@link createTranslator}. */
export interface TranslatorOptions {
  /** The interface language, a BCP 47 tag such as `pt-BR`. It picks the plural rule. */
  readonly language: string
  /** Catalogs applied in order: a key in a later pair wins (the library's, then the app's). */
  readonly catalogs: readonly CatalogPair[]
  /** The region format for numbers in messages; defaults to `language`. */
  readonly numberLocale?: string
  /** Called when a key has no text in `language`. Tests make it throw. */
  readonly onMissing?: (key: string, language: string) => void
}

/** What {@link createTranslator} returns. */
export interface Translator<Key extends string> {
  /** The interface language the translator was made for. */
  readonly language: string
  /** The text direction of `language`, for `<html dir>`. */
  readonly dir: TextDirection
  /** The message as plain text, values inserted and tag markers removed. */
  t(key: Key, values?: MessageValues): string
  /** The message as text and tag spans, values inserted. Nothing in it is HTML. */
  parts(key: Key, values?: MessageValues): MessagePart[]
  /** True when one of the translator's catalogs defines `key`; never calls `onMissing`. */
  has?(key: string): boolean
}

/** Locales kept per cache; an app uses a handful, so the oldest is dropped past this. */
const CACHE_LIMIT = 32
const pluralRulesCache = new Map<string, Intl.PluralRules>()
const numberFormatCache = new Map<string, Intl.NumberFormat>()

/**
 * The cached value for `locale`, made by `make` on a miss. Keyed on the canonical tag, so `en-us`
 * and `en-US` share one entry; a tag `Intl` rejects keys on itself and `make` throws as before.
 */
function cached<T>(cache: Map<string, T>, locale: string, make: (locale: string) => T): T {
  const key = canonicalLocaleTag(locale) ?? locale
  let value = cache.get(key)
  if (value === undefined) {
    value = make(key)
    if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!)
    cache.set(key, value)
  }
  return value
}

function pluralRules(language: string): Intl.PluralRules {
  return cached(pluralRulesCache, language, (locale) => new Intl.PluralRules(locale))
}

function numberFormat(locale: string): Intl.NumberFormat {
  return cached(numberFormatCache, locale, (tag) => new Intl.NumberFormat(tag))
}

/**
 * Make a translator for one interface language.
 *
 * A key with no text in `language` (absent, an empty string, or a plural with an empty form) falls back to the English source, then to the key itself, and
 * calls `onMissing` in both cases. A plural message picks its form with `Intl.PluralRules` and the
 * number in `values.count`; a form the catalog lacks falls back to `other`, because older locale
 * data can pick a category the catalog does not have. When `language` is right to left, each
 * inserted value is wrapped in U+2068 … U+2069 (first-strong isolate), in `t` and `parts` alike,
 * unless it already is one such isolate with no other isolate mark inside.
 *
 * `Key` types the keys `t` and `parts` accept: `keyof typeof en`, or the union of every
 * namespace's English keys when there are several (`keyof typeof uiEn | keyof typeof appEn`).
 *
 * @example
 * ```ts
 * // In an app, `en` and `de` are JSON imports of `i18n/app/en.json` and `i18n/app/de.json`.
 * const en = { "notes.count": { one: "{count} note", other: "{count} notes" } }
 * const de = { "notes.count": { one: "{count} Notiz", other: "{count} Notizen" } }
 *
 * const { t } = createTranslator<keyof typeof en>({
 *   language: "de",
 *   catalogs: [{ source: en, translation: de }],
 * })
 * t("notes.count", { count: 3 }) // "3 Notizen"
 * ```
 */
export function createTranslator<Key extends string = string>(
  options: TranslatorOptions,
): Translator<Key> {
  const { language, catalogs, onMissing } = options
  const numberLocale = options.numberLocale ?? language

  function lookup(key: Key): Message {
    for (let index = catalogs.length - 1; index >= 0; index--) {
      const { source, translation } = catalogs[index]
      if (!Object.hasOwn(source, key)) continue
      if (!translation) return source[key]
      const translated = Object.hasOwn(translation, key) ? translation[key] : undefined
      if (hasText(translated)) return translated
      onMissing?.(key, language)
      return source[key]
    }
    onMissing?.(key, language)
    return key
  }

  function template(key: Key, values: MessageValues | undefined): string {
    const message = lookup(key)
    if (typeof message === "string") return message
    const count = values?.count
    const category = typeof count === "number" ? pluralRules(language).select(count) : "other"
    return message[category] ?? message.other ?? key
  }

  const dir = textDirection(language)

  function insert(text: string, values: MessageValues | undefined): string {
    if (!values) return text
    return text.replace(PLACEHOLDER, (whole, name: string) => {
      if (!Object.hasOwn(values, name)) return whole
      const value = values[name]
      const shown = typeof value === "number" ? numberFormat(numberLocale).format(value) : value
      const isolated = /^\u2068[^\u2066-\u2069]*\u2069$/.test(shown)
      return dir === "rtl" && !isolated ? `\u2068${shown}\u2069` : shown
    })
  }

  return {
    language,
    dir,
    has(key) {
      return catalogs.some(({ source }) => Object.hasOwn(source, key))
    },
    t(key, values) {
      return insert(template(key, values).replace(TAG, "$2"), values)
    },
    parts(key, values) {
      const parts: MessagePart[] = []
      const text = template(key, values)
      let last = 0
      for (const match of text.matchAll(TAG)) {
        if (match.index > last) parts.push(insert(text.slice(last, match.index), values))
        parts.push({ tag: match[1], text: insert(match[2], values) })
        last = match.index + match[0].length
      }
      if (last < text.length) parts.push(insert(text.slice(last), values))
      return parts
    },
  }
}

/**
 * Memoize a translator factory per language.
 *
 * Keeps up to 32 languages keyed by the exact string passed in; before inserting past that limit,
 * drops the oldest entry. If `build` throws, nothing is cached so a later call retries it.
 *
 * @example
 * ```ts
 * const en = { "notes.empty": "No notes yet" }
 * const ru = { "notes.empty": "Заметок пока нет" }
 * const translations: Record<string, typeof en> = { en, ru }
 * const getTranslator = createTranslatorCache((language: string) =>
 *   createTranslator<keyof typeof en>({
 *     language,
 *     catalogs: [{ source: en, translation: translations[language] }],
 *   })
 * )
 * getTranslator("ru") === getTranslator("ru") // true
 * ```
 */
export function createTranslatorCache<
  Lang extends string = string,
  Key extends string = string,
>(
  build: (language: Lang) => Translator<Key>,
): (language: Lang) => Translator<Key> {
  const cache = new Map<Lang, Translator<Key>>()
  return (language) => {
    let translator = cache.get(language)
    if (translator === undefined) {
      translator = build(language)
      if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!)
      cache.set(language, translator)
    }
    return translator
  }
}

/** True for a message with text in every form: an empty one falls back to English instead. */
function hasText(message: unknown): message is Message {
  if (!isMessage(message)) return false
  const forms = typeof message === "string" ? [message] : Object.values(message)
  return forms.length > 0 && forms.every((text) => text !== "")
}

const RTL_SCRIPTS = new Set(["Arab", "Hebr", "Thaa", "Syrc", "Nkoo", "Adlm"])

/**
 * `rtl` for a language written right to left (Arabic, Hebrew, Thaana, Syriac, N'Ko or Adlam
 * script), `ltr` for any other, including a tag `Intl` cannot parse.
 */
export function textDirection(language: string): TextDirection {
  try {
    const script = new Intl.Locale(language).maximize().script
    return script && RTL_SCRIPTS.has(script) ? "rtl" : "ltr"
  } catch {
    return "ltr"
  }
}

/** The most characters of an `Accept-Language` header that {@link parseAcceptLanguage} reads. */
const ACCEPT_LANGUAGE_MAX_LENGTH = 256

/** The most requested languages {@link negotiateLanguage} looks at. */
const MAX_REQUESTED = 32

const LANGUAGE_TAG = /^[A-Za-z]{1,8}(-[A-Za-z0-9]{1,8})*$/

/**
 * The language tags of an `Accept-Language` header, most preferred first. Only the first
 * 256 characters are read, cut back to the last whole entry; `*`,
 * `q=0` and malformed entries are dropped.
 */
export function parseAcceptLanguage(header: string | null | undefined): string[] {
  if (!header) return []
  let text = header
  if (text.length > ACCEPT_LANGUAGE_MAX_LENGTH) {
    text = text.slice(0, ACCEPT_LANGUAGE_MAX_LENGTH)
    const lastComma = text.lastIndexOf(",")
    text = lastComma === -1 ? "" : text.slice(0, lastComma)
  }
  const entries: { tag: string; quality: number; order: number }[] = []
  for (const [order, entry] of text.split(",").entries()) {
    const [rawTag, ...params] = entry.trim().split(";")
    const tag = rawTag.trim()
    if (!LANGUAGE_TAG.test(tag)) continue
    let quality = 1
    for (const param of params) {
      const [name, value] = param.trim().split("=")
      if (name?.trim() === "q") quality = Number(value)
    }
    if (!(quality > 0 && quality <= 1)) continue
    entries.push({ tag, quality, order })
  }
  return entries
    .sort((a, b) => b.quality - a.quality || a.order - b.order)
    .map((entry) => entry.tag)
}

/**
 * Pick the supported language that best matches the requested ones, taken in order: for each, an
 * exact tag wins, then a supported tag of the same language (`pt-PT` → `pt-BR`, `en-US` → `en`).
 * When nothing matches, `fallback`.
 *
 * The result is always a member of `supported` (or `fallback`), never the caller's input, so it is
 * safe as a file or import key. Tags are compared case-insensitively.
 */
export function negotiateLanguage<Supported extends string>(
  requested: string | readonly string[] | null | undefined,
  supported: readonly Supported[],
  fallback: Supported,
): Supported {
  const list = typeof requested === "string" ? [requested] : requested ?? []
  for (const tag of list.slice(0, MAX_REQUESTED)) {
    if (typeof tag !== "string" || tag.length > 64) continue
    const wanted = tag.toLowerCase()
    const exact = supported.find((candidate) => candidate.toLowerCase() === wanted)
    if (exact) return exact
    const base = wanted.split("-")[0]
    const sameLanguage = supported.find((candidate) => candidate.toLowerCase() === base) ??
      supported.find((candidate) => candidate.toLowerCase().split("-")[0] === base)
    if (sameLanguage) return sameLanguage
  }
  return fallback
}

/**
 * The locale an "Automatic" region format means for a person who reads `language`: the first of
 * `deviceLocales` (`navigator.languages`) in that language, else `fallback`, which defaults to the
 * language with its likely region (`de` → `de-DE`). Only a device tag with a region counts, so a
 * bare `de` never hides the `de-AT` listed after it.
 *
 * ```ts
 * automaticLocale("de", ["en-US", "de-AT"]) // "de-AT"
 * automaticLocale("de", ["en-US"]) // "de-DE"
 * automaticLocale("en", ["ru-RU"], "en-GB") // "en-GB"
 * ```
 */
export function automaticLocale(
  language: string,
  deviceLocales: readonly string[],
  fallback: string = withRegion(language),
): string {
  const regional = deviceLocales.slice(0, MAX_REQUESTED).filter((tag) => regionOf(tag) !== null)
  return negotiateLanguage(language, regional, fallback)
}

/** The region subtag of `tag`, or `null` when it has none or is no valid tag. */
function regionOf(tag: string): string | null {
  try {
    return new Intl.Locale(tag).region ?? null
  } catch {
    return null
  }
}

/** `language` with its likely region: `de` → `de-DE`. An invalid tag stays as it is. */
function withRegion(language: string): string {
  try {
    const likely = new Intl.Locale(language).maximize()
    return likely.region ? `${likely.language}-${likely.region}` : language
  } catch {
    return language
  }
}

const PSEUDO_LETTERS: Record<string, string> = {
  a: "á",
  c: "ç",
  e: "é",
  i: "í",
  n: "ñ",
  o: "ó",
  u: "ú",
  y: "ý",
  A: "Á",
  C: "Ç",
  E: "É",
  I: "Í",
  N: "Ñ",
  O: "Ó",
  U: "Ú",
  Y: "Ý",
}

/** Placeholders and tag markers, which pseudo-localization keeps as they are. */
const MARKUP = /(\{[A-Za-z_][\w]*\}|<\/?[A-Za-z][\w-]*>)/

function pseudoText(text: string): string {
  let letters = 0
  const accented = text.split(MARKUP).map((piece, index) => {
    if (index % 2 === 1) return piece
    letters += piece.length
    return piece.replace(/[A-Za-z]/g, (letter) => PSEUDO_LETTERS[letter] ?? letter)
  }).join("")
  return `⟦${accented}${"~".repeat(Math.ceil(letters * 0.4))}⟧`
}

/**
 * The `en-XA` pseudo-language of a catalog: letters accented, every message wrapped in `⟦ ⟧` and
 * about 40 % longer, placeholders and tags kept. Rendering a screen with it shows text that skipped
 * the catalog (no brackets) and layouts that break when words get longer. Generate it; never store
 * it.
 */
export function pseudoLocalize<Key extends string>(catalog: Catalog<Key>): Catalog<Key> {
  const result: Record<string, Message> = {}
  for (const [key, message] of Object.entries<Message>(catalog)) {
    result[key] = typeof message === "string" ? pseudoText(message) : Object.fromEntries(
      Object.entries(message).map(([category, text]) => [category, pseudoText(text ?? "")]),
    )
  }
  return result as Catalog<Key>
}
