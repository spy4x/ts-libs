/**
 * Small, dependency-free text helpers: accent and case folding (`fold`), a list filter
 * (`searchWords`, `search`, `filterRows`), a naive English pluraliser (`pluralize`), a
 * kebab-case converter (`convertToKebabCase`), URL slugs (`slugify`, `asciiSlug`), edit distance
 * and a normalised similarity score (`levenshtein`, `similarity`), a forgiving ranked search over
 * labels and aliases that allows
 * any word order, prefixes, one typo, the wrong keyboard layout and Cyrillic or Latin spelling
 * (`searchEntries`, `matchEntry`) that also says which label characters matched and how the
 * query was read, its two building blocks on their own, the wrong-layout swap
 * (`swapLayout`) and Cyrillic spelled in Latin letters (`cyrillicToLatin`), a UTF-8 byte-length
 * count (`utf8ByteLength`), a name's initials in any script (`initials`), a check for control and
 * invisible characters in typed text (`hasUnsafeTextCharacters`), and a check for the characters
 * no database text column can store (`hasUnstorableTextCharacters`).
 *
 * @module
 */

/**
 * Combining marks after a Latin, Greek or Cyrillic letter, where they are accents, or after an
 * Arabic or Hebrew letter, where they are vowel marks most people do not type. In Devanagari, Thai
 * and similar scripts the marks are vowel signs and part of the spelling, so they stay.
 */
const ACCENTS = /([\p{sc=Latin}\p{sc=Greek}\p{sc=Cyrillic}\p{sc=Arabic}\p{sc=Hebrew}])\p{M}+/gu
/** Common letters whose stroke is not a combining mark, so `NFD` leaves them whole. */
const STROKED: Record<string, string> = { "đ": "d", "ł": "l", "ø": "o", "ħ": "h", "ŧ": "t" }
const ASCII = /^[ -~]*$/

/**
 * Fold text for matching: accents removed and lower-cased.
 *
 * `"Đà Nẵng"` and `"da nang"` fold to the same `"da nang"`, and `"ÉCU"` to `"ecu"`. Accents go
 * through `NFD` and lose the marks that follow a Latin, Greek, Cyrillic, Arabic or Hebrew letter,
 * so `"كتب"` finds `"كَتَبَ"`; marks in other scripts are vowel signs and stay, so Hindi `"का"` and
 * `"कि"` still differ. A few common letters
 * whose stroke is part of the letter (`đ`, `ł`, `ø`, `ħ`, `ŧ`) are mapped by hand; rarer ones such
 * as `ǥ` stay as they are. Case folding is `toLowerCase()`, not `toLocaleLowerCase()`, so a match
 * never depends on the host locale. Printable ASCII skips normalisation, so the common case stays
 * cheap. Like `ñ` to `n`, some letters fold into a neighbour: Cyrillic `й` matches `и`. Folding
 * only ever adds matches.
 */
export function fold(value: string): string {
  if (ASCII.test(value)) return value.toLowerCase()
  return value.normalize("NFD").replace(ACCENTS, "$1").normalize("NFC").toLowerCase().replace(
    /[đłøħŧ]/g,
    (letter) => STROKED[letter],
  )
}

/** Maximum number of words a query is split into; the rest are ignored. */
const MAX_SEARCH_WORDS = 16

/**
 * Split a search box's value into words.
 *
 * Runs of whitespace collapse, so `"  north  gate "` is `["north", "gate"]`, and an empty box is an
 * empty list, which {@link filterRows} reads as "no filter". Only the first 16 words count.
 */
export function searchWords(query: string): string[] {
  return query.trim().split(/\s+/).filter(Boolean).slice(0, MAX_SEARCH_WORDS)
}

/**
 * Whether one search word occurs in one value.
 *
 * A string matches on a substring after {@link fold}, so case and accents are ignored: `"cafe"`
 * finds `"Café"`, and `"Đà"` finds `"da"`. A number matches by equality, so
 * `search(12, "12")` is true and `search(120, "12")` is false. Anything else, including `null`,
 * `undefined`, an empty string and an object, matches nothing, so a field a row does not have
 * cannot make every word match. `condition: false` makes the match fail outright.
 */
export function search(value: unknown, word: string, condition = true): boolean {
  if (!condition || value === "") return false
  if (typeof value === "string") return fold(value).includes(fold(word))
  if (typeof value === "number") return value === Number(word)
  return false
}

/**
 * Keep the rows that every word of the query matches.
 *
 * Words are ANDed, so `"north gate"` keeps only the rows that match both. An empty query keeps
 * every row and returns the input array itself, which keeps a signal's identity stable.
 *
 * @example
 * ```ts
 * declare const rows: { name: string }[]
 * declare const query: string
 * const visible = filterRows(rows, query, (row, word) => search(row.name, word))
 * ```
 */
export function filterRows<M>(
  rows: M[],
  query: string,
  match: (row: M, word: string) => boolean,
): M[] {
  const words = searchWords(query)
  if (words.length === 0) return rows
  return rows.filter((row) => words.every((word) => match(row, word)))
}

/**
 * Naive English pluraliser for UI copy.
 *
 * Deliberately not an inflection library: it covers the endings that appear in labels
 * (`category` → `categories`, `box` → `boxes`, `hero` → `heroes`). Irregulars such as
 * `child` → `children` are not handled and would need a lookup table.
 */
export function pluralize(word: string): string {
  if (word.endsWith("y") && !/[aeiou]y$/.test(word)) return `${word.slice(0, -1)}ies`
  if (/(s|sh|ch|x|z)$/.test(word)) return `${word}es`
  if (word.endsWith("o")) return `${word}es`
  return `${word}s`
}

/**
 * Convert a free-form identifier to kebab-case.
 *
 * `camelCase`, `snake_case`, `slash/separated` and surrounding punctuation all collapse to
 * single dashes. Runs of whitespace or underscores become one dash; other non-word characters
 * are dropped rather than replaced, so `"A/B"` is `"a-b"` but `"a.b"` is `"ab"`.
 */
export function convertToKebabCase(str: string): string {
  return str
    .replace(/([a-z])([A-Z])/g, "$1-$2")
    .replace(/[\s_]+/g, "-")
    .replace(/\//g, "-")
    .replace(/[^\w-]/g, "")
    .toLowerCase()
}

/**
 * Cyrillic letters written with a mark that is part of the letter, which a slug keeps whole, and
 * any further marks after one, which a slug drops. Matched on lower-cased text.
 */
const OWN_LETTERS = /([йўїѓќӣӯ])\p{M}*/u

/**
 * A URL- and `id`-safe slug of a title or heading, in any script.
 *
 * `"Why Deno? (and not Node)"` is `"why-deno-and-not-node"` and `"Привет, мир"` is
 * `"привет-мир"`. The text is folded like {@link fold} (accents off, lower case), then every run of
 * characters that is not a letter, a combining mark or a digit becomes one dash, and dashes at
 * either end are dropped. Text with no letter or digit gives `""`; the caller picks a fallback.
 * Arabic and Hebrew lose their vowel marks and the hamza, so `"كَتَبَ"` is `"كتب"` and `"أحمد"` is
 * `"احمد"`.
 * Unlike {@link fold}, the Cyrillic letters `й`, `ў`, `ї`, Macedonian `ѓ` and `ќ` and Tajik `ӣ`
 * and `ӯ` stay, because a reader sees the bare letter in their place as a misspelling:
 * `"Офлайн"` is `"офлайн"`; a stray mark typed after one of them is dropped. `ё` still becomes
 * `е`. The whole text is lower-cased before it is split around those letters, so a Greek `Σ`
 * takes its final form `ς` only at the end of a word.
 */
export function slugify(text: string): string {
  const folded = text.normalize("NFC").toLowerCase().split(OWN_LETTERS)
    .map((part, index) => index % 2 ? part : fold(part)).join("")
  return folded.replace(/[^\p{L}\p{M}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "")
}

// Han, Hiragana and Katakana, with the marks and punctuation they share (ー, 、, 。, 「」).
const CJK_CHARACTER = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}]/gu
const KANA = /[\p{sc=Hiragana}\p{sc=Katakana}]/u
// Characters read in the time 230 English words take, measured on the 22 Japanese and Chinese
// posts of spy4x/seed against their English originals (spy4x/seed#806).
const JAPANESE_CHARACTERS_PER_230_WORDS = 650
const CHINESE_CHARACTERS_PER_230_WORDS = 450

/** Letters that neither {@link fold} nor {@link cyrillicToLatin} turn into `a-z`. */
const SLUG_SPELLINGS: Record<string, string> = {
  "ß": "ss",
  "æ": "ae",
  "œ": "oe",
  "þ": "th",
  "ð": "d",
  "ђ": "dj",
  "ј": "j",
  "љ": "lj",
  "њ": "nj",
  "ћ": "c",
  "џ": "dz",
  "ѕ": "dz",
  "ѓ": "gj",
  "ќ": "kj",
  "ӣ": "i",
  "ӯ": "u",
  "й": "i",
  "ў": "u",
  "ї": "i",
  "ҷ": "j",
}
const SPELLED_IN_SLUG = /[ßæœþðђјљњћџѕѓќӣӯйўїҷ]/g

/**
 * A slug of only `a-z`, digits and single dashes, for an address that refuses other scripts.
 *
 * The text goes through {@link slugify}, then {@link cyrillicToLatin}, so `"Футболка"` is
 * `"futbolka"`. Latin letters without an `a-z` form are spelled out (`ß` is `ss`, `æ` is `ae`),
 * and so are the Serbian and Macedonian Cyrillic letters (`љ` is `lj`, `ѓ` is `gj`), Tajik
 * `ӣ`, `ӯ` and `ҷ` (`i`, `u`, `j`), and `й`, `ў` and `ї`, which {@link slugify} keeps whole
 * (`i`, `u`, `i`, so `"Офлайн"` is `"oflain"`). Letters of any other script
 * are dropped, and so is a word made only of them. Dashes at either end are dropped before the
 * slug is cut to `maxLength`, and a dash the cut leaves at the end is dropped too. The result
 * matches `^[a-z0-9]+(?:-[a-z0-9]+)*$`, or is `""` when nothing is left; the caller picks a
 * fallback. Every step is a linear scan, so a long untrusted text costs time in proportion to its
 * length.
 *
 * @example
 * ```ts
 * asciiSlug("Привет, мир") // "privet-mir"
 * asciiSlug("Футболка 你好 2") // "futbolka-2"
 * asciiSlug("Café déjà vu", 9) // "cafe-deja"
 * ```
 *
 * @throws {RangeError} When `maxLength` is given and is not a positive integer.
 */
export function asciiSlug(text: string, maxLength?: number): string {
  if (maxLength !== undefined && (!Number.isInteger(maxLength) || maxLength <= 0)) {
    throw new RangeError(`maxLength must be a positive integer, received: ${maxLength}`)
  }
  const slug = cyrillicToLatin(slugify(text))
    .replace(SPELLED_IN_SLUG, (letter) => SLUG_SPELLINGS[letter])
    .replace(/[^a-z0-9-]+/g, "")
    .replace(/-{2,}/g, "-")
  return slug.replace(/^-+|-+$/g, "").slice(0, maxLength).replace(/-+$/, "")
}

/**
 * Counts the words and the Chinese or Japanese characters of `text`.
 *
 * `cjkCharacters` is the number of Han, Hiragana and Katakana characters, with the marks and
 * punctuation they share (`、`, `。`, `ー`, `「`, `」`). `words` is the number of runs of
 * non-whitespace left once those characters are taken out.
 *
 * Chinese and Japanese put no spaces between words, so each of their characters is counted alone,
 * in `cjkCharacters`. Korean is spaced, so it counts by words. `readingMinutes` uses this count.
 */
export function countWords(text: string): { words: number; cjkCharacters: number } {
  return {
    words: text.replace(CJK_CHARACTER, " ").match(/\S+/g)?.length ?? 0,
    cjkCharacters: text.match(CJK_CHARACTER)?.length ?? 0,
  }
}

/**
 * Whole minutes a reader needs for `text`, at least 1.
 *
 * Words are runs of non-whitespace, so Markdown syntax (`##`, `-`, a link's address) counts the
 * same as a word; that error is small next to how much reading speeds differ. The count is
 * rounded to the nearest minute, as "5 min read" labels are.
 *
 * Chinese and Japanese put no spaces between words, so their characters are counted one by one
 * instead: in the time 230 English words take, about 650 characters of Japanese (its kana make a
 * text longer) or 450 of Chinese. A text with any kana is read as Japanese.
 *
 * @param wordsPerMinute Reading speed; 230 is the usual figure for adults reading on a screen.
 *   The character rates scale with it.
 * @throws When `wordsPerMinute` is not a positive finite number.
 */
export function readingMinutes(text: string, wordsPerMinute = 230): number {
  if (!Number.isFinite(wordsPerMinute) || wordsPerMinute <= 0) {
    throw new Error(`wordsPerMinute must be a positive number, received: ${wordsPerMinute}`)
  }
  const { words, cjkCharacters: characters } = countWords(text)
  const charactersPer230Words = KANA.test(text)
    ? JAPANESE_CHARACTERS_PER_230_WORDS
    : CHINESE_CHARACTERS_PER_230_WORDS
  const wordsRead = words + characters * 230 / charactersPer230Words
  return Math.max(1, Math.round(wordsRead / wordsPerMinute))
}

/** Levenshtein edit distance between two strings, computed over code points. */
export function levenshtein(a: string, b: string): number {
  const left = Array.from(a)
  const right = Array.from(b)
  if (left.length === 0) return right.length
  if (right.length === 0) return left.length

  let previous = new Array<number>(right.length + 1)
  let current = new Array<number>(right.length + 1)
  for (let j = 0; j <= right.length; j++) previous[j] = j

  for (let i = 1; i <= left.length; i++) {
    current[0] = i
    for (let j = 1; j <= right.length; j++) {
      const substitution = previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1)
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, substitution)
    }
    const swap = previous
    previous = current
    current = swap
  }
  return previous[right.length]
}

/**
 * Similarity of two strings in `[0, 1]`, derived from {@link levenshtein}.
 *
 * `1` means identical. Two empty strings are identical (`1`); one empty and one non-empty
 * string are maximally dissimilar (`0`).
 */
export function similarity(a: string, b: string): number {
  if (a === b) return 1
  const longest = Math.max(Array.from(a).length, Array.from(b).length)
  if (longest === 0) return 1
  return 1 - levenshtein(a, b) / longest
}

/** UTF-8 byte length, i.e. what a `Content-Length` or a storage quota counts. */
export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength
}

/**
 * The character classes that are a whole word on their own: ideographs, kana and hangul syllables.
 *
 * Latin names are written with spaces between words, CJK names are not, so the two need different
 * word boundaries. Without this split `"王小明"` is one word and an avatar shows `"王"`, which is
 * one letter of a three-letter name; with it the name has three words and the usual rule gives two
 * of them.
 */
const cjk = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}"

/**
 * The words of a name: every CJK character alone, every other run of non-space characters whole.
 *
 * A hyphen or an apostrophe is part of the word, so `"Anne-Marie Dupont"` is
 * `["Anne-Marie", "Dupont"]` — two words, `"AD"` — and `"O'Brien"` is one word. Global, but only
 * ever used through `String.prototype.match`, which aims it at the start of the string first, so
 * `lastIndex` left over from an earlier call cannot skip a name.
 */
const wordPattern = new RegExp(`[${cjk}]|[^\\s${cjk}]+`, "gu")

/** One code point that can stand as an initial: a letter or a digit, never punctuation or emoji. */
const letterOrDigit = /^[\p{L}\p{N}]$/u

/**
 * First usable code point of one word, or `""` when the word has none.
 *
 * Iterates code points rather than UTF-16 units, so an astral letter or a single-code-point emoji
 * comes back whole instead of as half a surrogate pair. Leading punctuation is skipped rather than
 * used, and a word of nothing but symbols contributes nothing.
 */
function initialOf(word: string): string {
  for (const character of word) {
    if (letterOrDigit.test(character)) return character
  }

  return ""
}

/**
 * Reduce a name to one or two initials, e.g. for an avatar's fallback face.
 *
 * The rule, exactly:
 *
 * 1. The name is normalised to NFC first. A decomposed Hangul syllable is two or three jamo, and
 *    each jamo is `Script=Hangul`, so without normalisation one syllable counts as two or three
 *    words: the decomposed spelling of `"깁철"` returns its first two jamo rather than its first two
 *    syllables. NFC composes each jamo run in place, leaving the space between words alone. Latin
 *    decomposes the same way — `"E\u0301mile Zola"` is `"EZ"` where the precomposed `"Émile Zola"`
 *    is `"ÉZ"` — but there the base letter is the initial either way, so Hangul is the visible one.
 * 2. A word is a maximal run of non-space characters, except that each CJK character is a word of
 *    its own — `"王小明"` is three words, `"Anne-Marie"` is one.
 * 3. A word's initial is its first code point that is a letter or a digit. Leading punctuation is
 *    skipped (`"-John"` is `"J"`); a word with neither (an emoji, a symbol) contributes nothing.
 * 4. The result is the first initial plus the second when there is one, so a name of three or more
 *    words still yields two characters — `"John Paul Smith"` is `"JP"`, never `"JPS"`.
 * 5. The result is uppercased, so `initials("js")` is `"JS"`. A character that uppercases to more
 *    than one — the German `"ß"` — expands, and the result is then longer than two characters.
 * 6. A name with nothing usable — `""`, `"   "`, `null`, `undefined`, `"!!!"`, `"😀"` — returns
 *    `""`, which a caller reads as "no initials to show".
 *
 * Two tradeoffs worth stating. The CJK rule gives two characters (`"王小明"` → `"王小"`) rather than
 * the surname alone, because that is one rule for every script; a design that wants `"王"` has to
 * say so. And there is deliberately no `Intl.Segmenter`: code-point iteration is already enough for
 * the scripts this rule splits, astral ideographs (Extension B, `"𠀀"`) and single-code-point emoji
 * included, so Segmenter would buy only the whole grapheme of a name that starts with a ZWJ emoji
 * sequence, and it would cost a platform probe for a runtime without it plus a type assertion for
 * the `Intl` typings. Availability is *not* the reason: `deno.jsonc` compiles against
 * `["ES2020", "DOM", "DOM.Iterable", "deno.ns"]`, and `deno.ns` supplies esnext `Intl`, so
 * `new Intl.Segmenter(...)` type-checks clean here.
 *
 * @param name Full name, in any script. `null` and `undefined` are treated as empty.
 * @returns One or two upper-case characters, or `""` when the name has no usable initial.
 */
export function initials(name?: string | null): string {
  if (typeof name !== "string") return ""

  const found: string[] = []

  for (const word of name.normalize("NFC").match(wordPattern) ?? []) {
    const initial = initialOf(word)
    if (initial) found.push(initial)
    if (found.length === 2) break
  }

  return found.join("").toUpperCase()
}

/**
 * The characters {@link hasUnsafeTextCharacters} refuses besides tab, line feed and carriage
 * return, as the inside of a character class:
 *
 * - `\u0000-\u0008`, `\u000b`, `\u000c`, `\u000e-\u001f`: the C0 controls, NUL among them, which
 *   Postgres `text` cannot store;
 * - `\u007f-\u009f`: DEL and the C1 controls (NEL, U+0085, is a line break to some readers);
 * - `\u00ad`: the soft hyphen, invisible inside a word;
 * - `\u061c`, `\u200e`, `\u200f`, `\u202a-\u202e`, `\u2066-\u2069`: the bidirectional controls,
 *   which can make text render in another order than it is stored;
 * - `\u2028`, `\u2029`: the line and paragraph separators (one range with the five after them);
 * - `\u200b`, `\u2060`, `\ufeff`: zero-width space, word joiner and the byte-order mark;
 * - `\p{Cs}`: a lone surrogate, which is all a `u`-flag pattern can match there, since a valid
 *   pair is read as one character.
 */
const UNSAFE_IN_ANY_TEXT =
  "\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f-\\u009f\\u00ad\\u061c\\u200b\\u200e\\u200f" +
  "\\u2028-\\u202e\\u2060\\u2066-\\u2069\\ufeff\\p{Cs}"
const UNSAFE_IN_MULTILINE_TEXT = new RegExp(`[${UNSAFE_IN_ANY_TEXT}]`, "u")
const UNSAFE_IN_SINGLE_LINE_TEXT = new RegExp(`[\\t\\n\\r${UNSAFE_IN_ANY_TEXT}]`, "u")

/** Options of {@link hasUnsafeTextCharacters}. */
export interface UnsafeTextOptions {
  /**
   * Allow tab, line feed and carriage return, for text typed into a multi-line field such as a
   * note body. Default `false`: a name or a title is one line.
   */
  multiline?: boolean
}

/**
 * Whether text a person typed holds one of a fixed list of characters that a display name must
 * not: control characters, which a database may refuse, and the common invisible and
 * text-direction characters.
 *
 * True for a control character (C0 with NUL, tab and the line breaks, DEL, C1), the line and
 * paragraph separators U+2028 and U+2029, a bidirectional control (U+061C, U+200E, U+200F, U+202A
 * to U+202E, U+2066 to U+2069), an invisible character (zero-width space U+200B, word joiner
 * U+2060, U+FEFF, soft hyphen U+00AD) and a lone surrogate. Check a name with it before storing
 * it, and answer a validation error instead of letting the database fail.
 *
 * The zero-width non-joiner and joiner (U+200C, U+200D) are allowed. Persian, Arabic and the Indic
 * scripts need them inside ordinary words, and an emoji family or a profession is several emoji
 * held together by U+200D. Variation selectors and emoji tag characters are allowed for the same
 * reason.
 *
 * The list is closed, so a `false` does not mean that two names cannot look the same. Other
 * characters with no visible glyph pass: the invisible operators U+2061 to U+2064, the Hangul
 * fillers U+115F, U+1160, U+3164 and U+FFA0, the combining grapheme joiner U+034F, the Mongolian
 * vowel separator U+180E, and an emoji tag character or a variation selector placed outside an
 * emoji. Letters of two scripts that look alike (Latin `a`, Cyrillic `а`) pass too. So does every
 * kind of space, the no-break space among them, and a name made only of spaces: trim, collapse and
 * require a visible character separately.
 *
 * It never throws for a string and never repeats the value, so its answer is safe to log.
 *
 * Use it for a one-line name shown in lists and mails. It is too strict for prose, even with
 * `multiline`: pasted text holds soft hyphens and zero-width spaces, and Hebrew or Arabic text
 * holds direction marks. For anything a person writes as prose, use
 * {@link hasUnstorableTextCharacters}.
 *
 * @example
 * ```ts
 * hasUnsafeTextCharacters("Zoë's notes") // false
 * hasUnsafeTextCharacters("work\u0000") // true: NUL
 * hasUnsafeTextCharacters("line one\nline two") // true: a name is one line
 * hasUnsafeTextCharacters("line one\nline two", { multiline: true }) // false
 * ```
 */
export function hasUnsafeTextCharacters(value: string, options?: UnsafeTextOptions): boolean {
  const pattern = options?.multiline ? UNSAFE_IN_MULTILINE_TEXT : UNSAFE_IN_SINGLE_LINE_TEXT
  return pattern.test(value)
}

const ALL_UNSAFE_IN_SINGLE_LINE_TEXT = new RegExp(UNSAFE_IN_SINGLE_LINE_TEXT.source, "gu")
/**
 * Match lone surrogates without the `u` flag. With `\p{Cs}`, Bun 1.3.6 missed some next to
 * characters in U+F800–U+FFFF. Bun 1.4.4 matched the two cases checked.
 */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g

/**
 * `value` without every character {@link hasUnsafeTextCharacters} refuses in one-line text:
 * control characters (tab and the line breaks among them), the line and paragraph separators, the
 * bidirectional controls, the listed invisible characters and lone surrogates. Nothing is put in
 * their place, and nothing else changes: no trimming, no cut. So a label made only of such
 * characters, or of them and spaces, comes back `""` or blank: trim the result and treat an empty
 * one as missing before you store or show it.
 *
 * Use it for a one-line label that comes from someone else and is shown or stored as it is, such
 * as a name an OAuth provider sends or a device name: a refused label would fail a sign-in, and a
 * right-to-left override left in would reorder the text around it on screen. For text a person
 * types into a form, refuse with {@link hasUnsafeTextCharacters} instead, so they see why.
 *
 * @example
 * ```ts
 * removeUnsafeTextCharacters("Ann‮ Lee\u0000") // "Ann Lee"
 * removeUnsafeTextCharacters("Zoë \u{1F680}") // "Zoë 🚀": an emoji is a whole surrogate pair
 * ```
 */
export function removeUnsafeTextCharacters(value: string): string {
  // Lone surrogates first: removing a character between two halves must not join them into a pair.
  return value.replace(LONE_SURROGATE, "").replace(ALL_UNSAFE_IN_SINGLE_LINE_TEXT, "")
}

/**
 * Whether text holds a character that no database text column can store and give back unchanged:
 * NUL (U+0000) or a lone surrogate, which is half of a surrogate pair without its other half.
 *
 * Postgres refuses a NUL in `text` and in `jsonb` with an error. A lone surrogate cannot be written
 * as UTF-8: a `text` column stores U+FFFD in its place without an error, and `jsonb` refuses it.
 * Check a value with it before storing it, and answer a validation error instead of letting the
 * database fail.
 *
 * Everything else passes: tab and the line breaks, every other control character, the soft
 * hyphen, the zero-width characters, the byte-order mark, the direction marks, and an emoji, which
 * is a complete surrogate pair. So a `false` says nothing about how the text looks.
 *
 * Use it for anything a person writes as prose: a note body, a description, a comment, pasted
 * text. For a one-line name shown in lists and mails, use the strict
 * {@link hasUnsafeTextCharacters}, which also refuses invisible and text-direction characters.
 *
 * It never throws for a string and never repeats the value, so its answer is safe to log.
 *
 * @example
 * ```ts
 * hasUnstorableTextCharacters("line one\n\tline two") // false
 * hasUnstorableTextCharacters("soft\u00adhyphen, \u200fשלום") // false
 * hasUnstorableTextCharacters("notes \u{1F4DD}") // false: a whole surrogate pair
 * hasUnstorableTextCharacters("work\u0000") // true: NUL
 * hasUnstorableTextCharacters("half \ud83d") // true: a lone surrogate
 * ```
 */
export function hasUnstorableTextCharacters(value: string): boolean {
  // Use `isWellFormed` because Bun 1.3.6 missed some lone surrogates with `\p{Cs}`.
  // Bun 1.4.4 matched the two cases checked next to characters in U+F800–U+FFFF.
  return value.includes("\u0000") || !value.isWellFormed()
}

/** What {@link maskEmail} writes in place of the hidden part of an address, whatever its length. */
const EMAIL_MASK = "***"
/** Longest domain {@link maskEmail} returns: the limit of a DNS name in text form. */
const MAX_MASKED_DOMAIN_LENGTH = 253

/**
 * Longest text {@link maskEmail} returns, in UTF-16 code units: one code point (at most two units),
 * the three stars, `@`, and a domain of at most 253.
 */
export const MAX_MASKED_EMAIL_LENGTH = 259

/**
 * An email address with its local part hidden behind its first character, for showing a person
 * which address they used without spelling it out: `jane.doe@example.com` gives
 * `j***@example.com`. The domain is returned as it was given.
 *
 * - The mask is always three stars, so the result does not tell how long the local part is. A
 *   one-letter local part reads the same way: `j@example.com` gives `j***@example.com`.
 * - The address is split at its last `@`. An empty local part gives `***@example.com`.
 * - A value with no `@`, an empty one, or one that is not a string gives `***`: it is not an
 *   address, so nothing of it is shown.
 * - A domain longer than 253 characters, the limit of a DNS name, gives `***` too. The result is
 *   therefore never longer than {@link MAX_MASKED_EMAIL_LENGTH}, whatever the input's length.
 * - Surrounding white space is dropped first.
 * - Non-ASCII input is kept: the first character is one whole code point, so an emoji or a letter
 *   outside the basic plane is never cut in half (`Ünal@пример.рф` gives `Ü***@пример.рф`). A first
 *   letter written as a base letter plus a combining accent keeps only the base letter.
 *
 * Never returns more of the local part than its first code point, with one exception that follows
 * from the next rule: a local part that is exactly `***` is returned as it is.
 *
 * Masking is stable: `maskEmail(maskEmail(x))` equals `maskEmail(x)` for every `x`. A local part
 * that is exactly `***` is read as already masked, so `***@example.com` stays as it is.
 *
 * With `{ domain: true }` the domain is masked too, for a record that must not tell which
 * organisation an address belongs to: see {@link MaskEmailOptions.domain}.
 */
export function maskEmail(email: string, options?: MaskEmailOptions): string {
  if (typeof email !== "string") return EMAIL_MASK
  const text = email.trim()
  const at = text.lastIndexOf("@")
  if (at < 0) return EMAIL_MASK
  if (text.length - at - 1 > MAX_MASKED_DOMAIN_LENGTH) return EMAIL_MASK
  const local = maskLabel(text.slice(0, at))
  if (options?.domain !== true) return `${local}${text.slice(at)}`
  return `${local}@${maskDomain(text.slice(at + 1))}`
}

/** Options of {@link maskEmail}. */
export interface MaskEmailOptions {
  /**
   * Mask the domain as well: its first label keeps only its first character, and only its last
   * label is kept whole, so `jane@example.com` gives `j***@e***.com`.
   *
   * - Every label between the first and the last is dropped: `a@mail.example.co.uk` gives
   *   `a***@m***.uk`. Telling `co.uk` apart from `example.com` needs a list of public suffixes,
   *   which this function does not carry, so it keeps the one label that is always public.
   * - A domain with one label keeps only its first character: `a@localhost` gives `a***@l***`.
   * - A last label longer than 63 characters, the limit of a DNS label, is not a real ending, so
   *   the whole domain becomes `***`. The result therefore stays within
   *   {@link MAX_MASKED_EMAIL_LENGTH}.
   * - An empty domain stays empty, and masking stays stable: `j***@e***.com` is returned as it is.
   *
   * Off by default: the default result keeps the domain exactly as it was given.
   */
  domain?: boolean
}

/** Longest last label {@link maskEmail} keeps when it masks a domain: the limit of a DNS label. */
const MAX_KEPT_DOMAIN_LABEL_LENGTH = 63

/** The first code point of `label` and the mask; `***` alone when `label` is empty or `***`. */
function maskLabel(label: string): string {
  const first = label === EMAIL_MASK ? undefined : label.codePointAt(0)
  return `${first === undefined ? "" : String.fromCodePoint(first)}${EMAIL_MASK}`
}

/** A domain with its first label masked by {@link maskLabel} and only its last label kept. */
function maskDomain(domain: string): string {
  if (domain === "") return ""
  const firstDot = domain.indexOf(".")
  if (firstDot < 0) return maskLabel(domain)
  const ending = domain.slice(domain.lastIndexOf(".") + 1)
  if (ending.length > MAX_KEPT_DOMAIN_LABEL_LENGTH) return EMAIL_MASK
  return `${maskLabel(domain.slice(0, firstDot))}.${ending}`
}

/** Something {@link searchEntries} can find: a label and, optionally, other names for it. */
export interface SearchEntry {
  /** The name a person sees, such as `"Date picker"`. */
  label: string
  /** Other names that should find the entry, such as `["calendar", "календарь"]`. */
  aliases?: readonly string[]
}

/**
 * How a query matched an entry, from the strongest to the weakest:
 *
 * - `exact`: the label, ignoring case, accents, spaces and punctuation.
 * - `prefix`: the start of the label.
 * - `words`: every query word starts a word of the label, in any order.
 * - `alias`: one of the aliases, by any of the three above.
 * - `layout`: the query was typed in the other keyboard layout (ЙЦУКЕН and QWERTY).
 * - `translit`: the query and the entry are in different scripts (Cyrillic and Latin).
 * - `typo`: a query word needed one typo fixed.
 */
export type SearchMatchKind =
  | "exact"
  | "prefix"
  | "words"
  | "alias"
  | "layout"
  | "translit"
  | "typo"

/** How well a query matched one entry. */
export interface EntryMatch {
  /** The weakest step the match needed (see {@link SearchMatchKind}). */
  how: SearchMatchKind
  /** Higher is better. Compare scores only between matches of the same query. */
  score: number
  /**
   * The entry's `label` split into runs, each marked matched or not, to highlight the match. The
   * texts join back to the label exactly, no run is empty, and neighbours differ in `matched`.
   * Matched runs are the original characters (accents and case kept) that the query covered: the
   * start of each label word a query word starts, the start of the label up to the length of the
   * query without its spaces for an `exact` or `prefix` match, and the whole word for a word with a
   * typo or one in another script. Absent when an alias matched and for an empty query.
   */
  labelParts?: LabelPart[]
  /**
   * The query as it was read, set only when `how` is `layout` or `typo`: its words in lower case,
   * one space apart, as typed or as meant in the other keyboard layout, with each word that needed
   * a typo fixed replaced by the label or alias word it nearly matched, folded (no accents).
   */
  corrected?: string
}

/** One run of a label in {@link EntryMatch.labelParts}. */
export interface LabelPart {
  /** Characters of the label, as written there. */
  text: string
  /** Whether the query matched these characters. */
  matched: boolean
}

/** One result of {@link searchEntries}. */
export interface SearchMatch<E extends SearchEntry> extends EntryMatch {
  /** The entry that matched. */
  entry: E
}

/** Options for {@link searchEntries}. */
export interface SearchEntriesOptions {
  /** Return at most this many matches, the best first; zero or more. Default: all of them. */
  limit?: number
}

const KIND_SCORE: Record<SearchMatchKind, number> = {
  exact: 70,
  prefix: 60,
  words: 50,
  alias: 40,
  layout: 30,
  translit: 30,
  typo: 10,
}
/** Bonus inside a tier for the shape of the match, so an exact alias beats a word-start one. */
const SHAPE_BONUS = { exact: 3, prefix: 2, words: 1, typo: 0 } as const
type Shape = keyof typeof SHAPE_BONUS

/** Keys of the same physical keyboard position, QWERTY then ЙЦУКЕН. */
const LATIN_KEYS = "qwertyuiop[]asdfghjkl;'zxcvbnm,.`"
const CYRILLIC_KEYS = "йцукенгшщзхъфывапролджэячсмитьбюё"
let layoutSwap: Map<string, string> | undefined

/**
 * The text a person meant when they typed `value` in the other keyboard layout, QWERTY and
 * ЙЦУКЕН both ways. Each key's character becomes the character on the same key in the other
 * layout; characters on no swapped key stay. The result is lower case.
 *
 * @example
 * ```ts
 * swapLayout("ujceckeub") // "госуслуги"
 * swapLayout("госуслуги") // "ujceckeub"
 * ```
 */
export function swapLayout(value: string): string {
  if (!layoutSwap) {
    layoutSwap = new Map()
    for (let i = 0; i < LATIN_KEYS.length; i++) {
      layoutSwap.set(LATIN_KEYS[i], CYRILLIC_KEYS[i])
      layoutSwap.set(CYRILLIC_KEYS[i], LATIN_KEYS[i])
    }
  }
  let swapped = ""
  for (const char of value.toLowerCase()) swapped += layoutSwap.get(char) ?? char
  return swapped
}

/**
 * Cyrillic letters that {@link fold} leaves (`й` and `ё` fold to `и` and `е`) and their Latin
 * spelling.
 */
const CYRILLIC_LETTERS = "абвгґдеєжзиіклмнопрстуфхцчшщъыьэюя"
const LATIN_SPELLINGS =
  "a b v g g d e e zh z i i k l m n o p r s t u f h ts ch sh shch _ y _ e yu ya"
    .replaceAll("_", "").split(" ")
const CYRILLIC_LETTER = /[а-яґєі]/g

/**
 * Folded text with each Russian, Ukrainian and Belarusian letter spelled in Latin letters: `ж`
 * becomes `zh`, `щ` becomes `shch`, and `ь` and `ъ` disappear. Everything else stays as it is,
 * the Serbian and Macedonian letters `ђ ј љ њ ћ џ ѕ` included; `asciiSlug` spells those.
 *
 * It expects text that {@link fold} has already folded: lower case, with `й` and `ё` turned into
 * `и` and `е`. Capital and unfolded letters pass through unchanged.
 *
 * @example
 * ```ts
 * cyrillicToLatin(fold("ГосУслуги")) // "gosuslugi"
 * ```
 */
export function cyrillicToLatin(value: string): string {
  return value.replace(
    CYRILLIC_LETTER,
    (letter) => LATIN_SPELLINGS[CYRILLIC_LETTERS.indexOf(letter)] ?? letter,
  )
}

/** A query or a name, folded and split into words. */
interface Prepared {
  words: string[]
  /** The original words joined, before adding the joined form as a word for matching. */
  compact: string
}

// A mark after a letter stays in the word: `fold` already dropped the optional ones (Latin, Greek,
// Cyrillic accents, Arabic and Hebrew vowel marks), and in Devanagari and other Brahmic scripts a
// mark is a vowel, so "का" and "कि" are different words. A mark after anything else, such as the
// U+FE0F that colours an emoji, separates words like the emoji itself.
const NON_WORD = /[^\p{L}\p{M}\p{N}]+/u
const LOOSE_MARKS = /(?<![\p{L}\p{M}])\p{M}+/gu

function prepare(folded: string, maxWords = Infinity): Prepared {
  const words = folded.replace(LOOSE_MARKS, " ").split(NON_WORD).filter(Boolean).slice(
    0,
    maxWords,
  )
  return { words, compact: words.join("") }
}

/** The same words in Latin letters, or `undefined` when there was nothing to transliterate. */
function latinOf(prepared: Prepared): Prepared | undefined {
  if (!/[а-яґєі]/.test(prepared.compact)) return undefined
  // `ь` and `ъ` have no Latin spelling, so a word of only those letters disappears.
  const words = prepared.words.map(cyrillicToLatin).filter(Boolean)
  return { words, compact: cyrillicToLatin(prepared.compact) }
}

/** A name ready to match: `"DatePicker"` gives the words `date`, `picker` and `datepicker`. */
function prepareName(name: string): Prepared {
  const prepared = prepare(fold(name.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")))
  if (prepared.words.length > 1) prepared.words.push(prepared.compact)
  return prepared
}

/** Whether `query` from index `q` on is a prefix of `word` from index `w` on. */
function restMatches(query: string, q: number, word: string, w: number): boolean {
  for (; q < query.length; q++, w++) if (query[q] !== word[w]) return false
  return true
}

/** Whether `query` is one edit (insert, delete, substitute, transpose) from a prefix of `word`. */
function nearPrefix(query: string, word: string): boolean {
  let i = 0
  while (i < query.length && query[i] === word[i]) i++
  return i === query.length ||
    restMatches(query, i + 1, word, i + 1) || // a wrong letter
    restMatches(query, i + 1, word, i) || // a letter too many
    restMatches(query, i, word, i + 1) || // a letter missing
    (query[i] === word[i + 1] && query[i + 1] === word[i] && restMatches(query, i + 2, word, i + 2))
}

/** The strongest shape in which `query` matches `name`, or `undefined`. */
function shapeOf(query: Prepared, name: Prepared): Shape | undefined {
  if (query.words.length === 0) return undefined
  if (query.compact === name.compact) return "exact"
  if (name.compact.startsWith(query.compact)) return "prefix"
  let shape: Shape = "words"
  for (const word of query.words) {
    if (startsSome(name.words, word)) continue
    if (word.length < 4 || !nearSome(name.words, word)) return undefined
    shape = "typo"
  }
  return shape
}

function startsSome(words: string[], query: string): boolean {
  for (const word of words) if (word.startsWith(query)) return true
  return false
}

function nearSome(words: string[], query: string): boolean {
  for (const word of words) if (nearPrefix(query, word)) return true
  return false
}

/** A query or a name, with its Latin spelling when it has Cyrillic letters. */
interface Spelling {
  plain: Prepared
  latin: Prepared | undefined
  /** Whether this is the query read in the other keyboard layout. */
  layout?: boolean
  /** The layout reading's words before folding, so `й` stays `й`; one per word of `plain`. */
  shown?: string[]
}

function spell(prepared: Prepared): Spelling {
  return { plain: prepared, latin: latinOf(prepared) }
}

/** Letters a query in the other layout needs before it is transliterated as well. */
const MIN_LAYOUT_TRANSLIT_LETTERS = 3

/**
 * The query as typed, then as meant in the other keyboard layout when that differs, leaving out a
 * spelling with no words. An empty list means the query is empty. Punctuation typed in the wrong
 * layout, such as `"[];'"` for `"хъжэ"`, is read as that layout's word.
 */
function querySpellings(query: string): Spelling[] {
  const typed = prepare(fold(query), MAX_SEARCH_WORDS)
  const meant = swapLayout(query)
  const swapped = prepare(fold(meant), MAX_SEARCH_WORDS)
  const spellings = typed.words.length > 0 ? [spell(typed)] : []
  if (swapped.words.length > 0 && swapped.compact !== typed.compact) {
    // A short query read in the other layout and then transliterated matches too much: "q" is
    // "й", which spells "i" and would find every word starting with it.
    const latin = swapped.compact.length >= MIN_LAYOUT_TRANSLIT_LETTERS
      ? latinOf(swapped)
      : undefined
    const shown = prepare(meant, MAX_SEARCH_WORDS).words
    spellings.push({
      plain: swapped,
      latin,
      layout: true,
      shown: shown.length === swapped.words.length ? shown : undefined,
    })
  }
  return spellings
}

/** Each entry's names, prepared once and reused while its label and aliases stay the same. */
const nameCache = new WeakMap<SearchEntry, PreparedNames>()

interface PreparedNames {
  label: string
  aliases: string[]
  /** The label's spelling first, then each alias's. */
  spellings: Spelling[]
  /** Where the label's words came from, built on the first match that needs it. */
  labelMap?: LabelMap
}

function preparedNames(entry: SearchEntry): PreparedNames {
  const aliases = entry.aliases ?? []
  const cached = nameCache.get(entry)
  if (
    cached?.label === entry.label && cached.aliases.length === aliases.length &&
    cached.aliases.every((alias, i) => alias === aliases[i])
  ) return cached
  const spellings = [entry.label, ...aliases].map((name) => spell(prepareName(name)))
  const names = { label: entry.label, aliases: [...aliases], spellings }
  nameCache.set(entry, names)
  return names
}

/**
 * A label's characters and, for each of its words as {@link prepareName} reads them, where each
 * folded letter came from.
 */
interface LabelMap {
  /** The label split into grapheme clusters (a letter with its accents, a whole emoji). */
  graphemes: string[]
  /** For each word (without the joined one), the index in `graphemes` of each folded letter. */
  letters: number[][]
}

let graphemeSegmenter: Intl.Segmenter | undefined
const WORD = /[\p{L}\p{M}\p{N}]+/gu
const ENDS_LOWER = /\p{Ll}$/u
const STARTS_UPPER = /^\p{Lu}/u

/**
 * Repeats {@link prepareName} one grapheme at a time, so every folded letter knows the grapheme it
 * came from even when folding drops an accent or splits a camel-case word.
 */
function mapLabel(label: string): LabelMap {
  graphemeSegmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" })
  const graphemes = Array.from(graphemeSegmenter.segment(label), (part) => part.segment)
  let folded = ""
  const from: number[] = []
  graphemes.forEach((grapheme, i) => {
    // The space `prepareName` puts between a lower-case and an upper-case letter.
    if (i > 0 && ENDS_LOWER.test(graphemes[i - 1]) && STARTS_UPPER.test(grapheme)) {
      folded += " "
      from.push(-1)
    }
    const letters = fold(grapheme)
    folded += letters
    for (let k = 0; k < letters.length; k++) from.push(i)
  })
  // Loose marks become separators of the same length, so indices still line up with `from`.
  const spaced = folded.replace(LOOSE_MARKS, (marks) => " ".repeat(marks.length))
  const letters = Array.from(
    spaced.matchAll(WORD),
    (word) => from.slice(word.index, word.index + word[0].length),
  )
  return { graphemes, letters }
}

/** The weakest of the steps a match needed. */
function weakest(a: SearchMatchKind, b: SearchMatchKind): SearchMatchKind {
  return KIND_SCORE[b] < KIND_SCORE[a] ? b : a
}

/** The query and the name, read one way, that gave a match. */
interface Reading {
  query: Spelling
  name: Spelling
  /** Whether both were compared in Latin letters. */
  translit: boolean
  shape: Shape
  /** Set when the name is the label. */
  label?: LabelMap
}

function same(word: string): string {
  return word
}

/**
 * Adds `labelParts` and `corrected` to the best match, redoing the comparison of {@link shapeOf}
 * for its reading only, word by word, to learn which name word each query word met.
 */
function explain(match: EntryMatch, reading: Reading): EntryMatch {
  const { query, name, shape, label } = reading
  const queryWord = reading.translit && query.latin ? cyrillicToLatin : same
  const nameWord = reading.translit && name.latin ? cyrillicToLatin : same
  const words = name.plain.words.map(nameWord)
  // `prepareName` adds the words joined together as a last word when there are several.
  const count = words.length > 1 ? words.length - 1 : words.length
  /** Letters matched from the start of each label word, `Infinity` for the whole word. */
  const covered: number[] = Array(count).fill(0)
  /** Marks `letters` letters from the start of word `w`; the joined word spans all of them. */
  const mark = (w: number, letters: number, whole = false) => {
    const [first, end] = w < count ? [w, w + 1] : [0, count]
    for (let k = first; k < end && letters > 0; k++) {
      if (words[k]) covered[k] = whole ? Infinity : Math.max(covered[k], letters)
      letters -= words[k].length
    }
  }
  const read = [...(query.shown ?? query.plain.words)]
  if (shape === "exact" || shape === "prefix") {
    mark(count, query.plain.words.map(queryWord).join("").length)
  } else {
    query.plain.words.forEach((typed, i) => {
      const word = queryWord(typed)
      if (!word) return
      let started = false
      words.forEach((candidate, w) => {
        if (!candidate.startsWith(word)) return
        mark(w, word.length)
        started = true
      })
      if (started) return
      // `shapeOf` found a typo, so some name word is one edit away.
      const near = words.findIndex((candidate) => nearPrefix(word, candidate))
      mark(near, word.length, true)
      read[i] = name.plain.words[near]
    })
  }
  if (match.how === "layout" || match.how === "typo") match.corrected = read.join(" ")
  if (!label) return match
  const matched: boolean[] = []
  covered.forEach((letters, w) => {
    // Transliteration changes how many letters a word has, so it marks whole words.
    const end = nameWord === same || letters === 0 ? letters : Infinity
    for (const g of (label.letters[w] ?? []).slice(0, end)) matched[g] = true
  })
  const parts: LabelPart[] = []
  label.graphemes.forEach((text, g) => {
    const last = parts.at(-1)
    if (last?.matched === !!matched[g]) last.text += text
    else parts.push({ text, matched: !!matched[g] })
  })
  match.labelParts = parts
  return match
}

function bestMatch(queries: Spelling[], entry: SearchEntry): EntryMatch | null {
  let best: EntryMatch | null = null
  let reading: Reading | undefined
  const prepared = preparedNames(entry)
  const names = prepared.spellings
  for (let n = 0; n < names.length; n++) {
    const name = names[n]
    for (let q = 0; q < queries.length; q++) {
      const query = queries[q]
      // Transliterate only across scripts: two Cyrillic spellings already met as typed.
      const across = !name.latin !== !query.latin
      for (let t = 0; t < (across ? 2 : 1); t++) {
        const shape = t === 0
          ? shapeOf(query.plain, name.plain)
          : shapeOf(query.latin ?? query.plain, name.latin ?? name.plain)
        if (!shape) continue
        let how: SearchMatchKind = shape
        if (n > 0) how = weakest(how, "alias")
        if (query.layout) how = weakest(how, "layout")
        if (t > 0) how = weakest(how, "translit")
        const score = KIND_SCORE[how] + (how === shape ? 0 : SHAPE_BONUS[shape])
        if (!best || score > best.score) {
          best = { how, score }
          reading = { query, name, translit: t > 0, shape }
        }
      }
    }
  }
  if (!best || !reading) return null
  if (reading.name === names[0]) reading.label = prepared.labelMap ??= mapLabel(entry.label)
  return explain(best, reading)
}

/**
 * How well `query` matches one entry, or `null` when it does not.
 *
 * The match forgives what people get wrong in a search box. Case and accents are ignored
 * ({@link fold}). Words count in any order, and each query word only has to start a word of the
 * label or of an alias, so `"picker date"` finds `"Date picker"`; a name written as `"DatePicker"`
 * has the words `date` and `picker`. A query word of four letters or more may carry one typo (a
 * letter added, missing, wrong or two swapped): `"combobx"` finds `"Combobox"`. A query typed in
 * the other keyboard layout is read in both directions, so `"ещфые"` finds `"Toast"` and `"njcn"`
 * finds `"Тост"`. Cyrillic and Latin are compared through a Latin transliteration, so
 * `"GosUslugi"` finds `"ГосУслуги"`, and `"тост"` finds `"Toast"` through `"tost"` and one typo.
 *
 * A label match also says which characters of the label matched (`labelParts`), and a match in
 * the other layout or with a typo fixed says how the query was read (`corrected`), so a search box
 * can highlight the match and show "Showing results for …".
 *
 * An empty query matches every entry with score `0` and `how: "prefix"`, with no `labelParts`.
 *
 * @example
 * ```ts
 * matchEntry("date pi", { label: "Date picker" })?.labelParts
 * // [{ text: "Date", matched: true }, { text: " ", matched: false },
 * //  { text: "pi", matched: true }, { text: "cker", matched: false }]
 * matchEntry("ujcecke", { label: "ГосУслуги" })?.corrected // "госуслу"
 * ```
 */
export function matchEntry(query: string, entry: SearchEntry): EntryMatch | null {
  const queries = querySpellings(query)
  if (queries.length === 0) return { how: "prefix", score: 0 }
  return bestMatch(queries, entry)
}

interface IndexedTerm {
  text: string
  words: number[]
  compacts: number[]
}

// A single edit leaves at least two of the first three code units in order, even when it
// moves one across the boundary. Only index this fixed window, even for book-length names.
function pairs(text: string): string[] {
  return [text[0] + text[1], text[0] + text[2], text[1] + text[2]]
}

/** Postings refer to individual names so two aliases cannot satisfy one query together. */
class NameIndex {
  terms = new Map<string, IndexedTerm>()
  buckets = new Map<string, IndexedTerm[]>()

  add(name: Prepared, id: number) {
    for (const text of new Set([...name.words, name.compact])) {
      if (!text) continue
      let term = this.terms.get(text)
      if (!term) {
        term = { text, words: [], compacts: [] }
        this.terms.set(text, term)
        const keys = new Set([text[0]])
        if (text.length === 2) keys.add(text)
        if (text.length >= 3) {
          for (const key of pairs(text)) keys.add(key)
        }
        for (const key of keys) {
          const bucket = this.buckets.get(key)
          if (bucket) bucket.push(term)
          else this.buckets.set(key, [term])
        }
      }
      if (text === name.compact) term.compacts.push(id)
      if (text !== name.compact || name.words.includes(text)) term.words.push(id)
    }
  }

  find(query: Prepared): Set<number> {
    const hits = new Set<number>()
    if (!query.words.length) return hits
    // As in shapeOf, a compact prefix is sufficient even across word boundaries.
    for (const term of this.buckets.get(query.compact.slice(0, 2)) ?? []) {
      if (!term.text.startsWith(query.compact)) continue
      for (const id of term.compacts) hits.add(id)
    }
    let names: Set<number> | undefined
    for (const word of query.words) {
      const matching = new Set<number>()
      const typo = word.length >= 4
      for (const key of typo ? new Set(pairs(word)) : [word.slice(0, 2)]) {
        for (const term of this.buckets.get(key) ?? []) {
          if (typo ? !nearPrefix(word, term.text) : !term.text.startsWith(word)) continue
          for (const id of term.words) {
            if (!names || names.has(id)) matching.add(id)
          }
        }
      }
      if (!matching.size) return hits
      names = matching
    }
    for (const id of names ?? []) hits.add(id)
    return hits
  }
}

/**
 * Index labels and aliases once for repeated filters with the same matches as {@link matchEntry}.
 * The returned function keeps input order and duplicates. Rebuild after changing entries or names.
 *
 * @example
 * ```ts
 * const filter = indexEntryMatches([{ label: "Toast" }, { label: "Toad" }])
 * filter("toad").length // 2
 * ```
 */
export function indexEntryMatches<E extends SearchEntry>(
  entries: readonly E[],
): (query: string) => E[] {
  const items = [...entries]
  const owners: number[] = []
  const cyrillic = new NameIndex()
  const latin = new NameIndex()
  const transliterated = new NameIndex()
  items.forEach((entry, position) => {
    for (const text of [entry.label, ...entry.aliases ?? []]) {
      const name = spell(prepareName(text))
      const id = owners.push(position) - 1
      if (name.latin) {
        cyrillic.add(name.plain, id)
        transliterated.add(name.latin, id)
      } else latin.add(name.plain, id)
    }
  })
  return (query) => {
    const readings = querySpellings(query)
    if (!readings.length) return items.slice()
    const hits = new Set<number>()
    for (const reading of readings) {
      for (const id of cyrillic.find(reading.plain)) hits.add(owners[id])
      for (const id of latin.find(reading.plain)) hits.add(owners[id])
      // As in bestMatch, transliterate only when exactly one spelling has Cyrillic.
      const across = reading.latin ? latin.find(reading.latin) : transliterated.find(reading.plain)
      for (const id of across) hits.add(owners[id])
    }
    return [...hits].sort((a, b) => a - b).map((position) => items[position])
  }
}

/**
 * The entries that `query` matches, the best first (see {@link matchEntry} for what matches).
 *
 * The order is exact, then prefix, then words in any order, then alias, then the other layout or
 * script, then a typo; equal scores keep the order of `entries`. An empty query returns every
 * entry in its order. Only the first 16 query words count. Each entry's label and aliases are
 * prepared once and reused while they stay the same, so a list of a few hundred entries can be
 * ranked on every keystroke. Each result carries the same `labelParts` and `corrected` as
 * {@link matchEntry} gives.
 *
 * @throws {RangeError} When `limit` is negative or not a number.
 *
 * @example
 * ```ts
 * const commands = [{ label: "Toast" }, { label: "Date picker", aliases: ["calendar"] }]
 * searchEntries("picker date", commands)[0].entry.label // "Date picker"
 * searchEntries("ещфые", commands)[0].how // "layout"
 * searchEntries("ещфые", commands)[0].corrected // "toast"
 * ```
 */
export function searchEntries<E extends SearchEntry>(
  query: string,
  entries: readonly E[],
  options?: SearchEntriesOptions,
): SearchMatch<E>[] {
  const limit = options?.limit
  if (limit !== undefined && !(limit >= 0)) {
    throw new RangeError(`limit must be zero or more, got ${limit}`)
  }
  const queries = querySpellings(query)
  const matches: SearchMatch<E>[] = []
  if (queries.length === 0) {
    for (const entry of entries) matches.push({ entry, how: "prefix", score: 0 })
  } else {
    for (const entry of entries) {
      const match = bestMatch(queries, entry)
      if (match) matches.push({ entry, ...match })
    }
    matches.sort((a, b) => b.score - a.score)
  }
  return limit === undefined ? matches : matches.slice(0, limit)
}
