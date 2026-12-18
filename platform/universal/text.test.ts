import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"

import {
  asciiSlug,
  convertToKebabCase,
  countWords,
  filterRows,
  fold,
  hasUnsafeTextCharacters,
  hasUnstorableTextCharacters,
  initials,
  levenshtein,
  maskEmail,
  MAX_MASKED_EMAIL_LENGTH,
  pluralize,
  readingMinutes,
  removeUnsafeTextCharacters,
  search,
  searchWords,
  similarity,
  slugify,
  utf8ByteLength,
} from "./text.ts"

describe("searchWords", () => {
  it("splits on whitespace and drops the empties", () => {
    expect(searchWords("  north   gate ")).toEqual(["north", "gate"])
  })

  it("reads an empty box as no filter", () => {
    expect(searchWords("   ")).toEqual([])
  })

  it("keeps only the first 16 words", () => {
    const words = Array.from({ length: 20 }, (_, i) => `w${i}`)
    expect(searchWords(words.join(" "))).toEqual(words.slice(0, 16))
  })
})

describe("fold", () => {
  it("removes accents and case, stroked letters included", () => {
    expect(fold("Đà Nẵng")).toBe("da nang")
    expect(fold("ÉCU")).toBe("ecu")
    expect(fold("Łódź Øre Ħamrun Ŧ")).toBe("lodz ore hamrun t")
    expect(fold("Ёлка Άλφα")).toBe("елка αλφα")
  })

  it("folds the Arabic letters with a hamza into their bare letter", () => {
    expect(fold("أ إ آ ؤ ئ")).toBe("ا ا ا و ي")
    expect(search("أحمد", "احمد")).toBe(true)
  })

  it("keeps vowel signs in scripts where they are spelling, and keeps syllables whole", () => {
    expect(fold("किताब")).toBe("किताब")
    expect(fold("가")).toBe("가")
  })
})

describe("search", () => {
  it("matches a substring case-insensitively", () => {
    expect(search("Hello World", "wor")).toBe(true)
    expect(search("Hello World", "xyz")).toBe(false)
  })

  it("tells Hindi words apart by their vowel signs", () => {
    expect(search("का", "कि")).toBe(false)
  })

  it("matches nothing for a word of bare combining marks", () => {
    expect(search("Café", "\u0301")).toBe(false)
  })

  it("ignores accents on either side", () => {
    expect(search("Café Đà Nẵng", "cafe")).toBe(true)
    expect(search("cafe da nang", "Đà")).toBe(true)
    expect(filterRows(["Mua sữa", "Gọi điện"], "sua", (row, word) => search(row, word))).toEqual([
      "Mua sữa",
    ])
  })

  it("matches a number by exact numeric equality, not by substring", () => {
    expect(search(42, "42")).toBe(true)
    expect(search(442, "42")).toBe(false)
  })

  it("returns false for null, undefined, empty string and a false condition", () => {
    expect(search(null, "a")).toBe(false)
    expect(search(undefined, "a")).toBe(false)
    expect(search("", "a")).toBe(false)
    expect(search("", "")).toBe(false)
    expect(search("a", "", false)).toBe(false)
  })

  it("treats zero as a matcher, not as an absent value", () => {
    expect(search(0, "0")).toBe(true)
  })

  it("matches nothing for a value that is neither a string nor a number", () => {
    expect(search({ id: 1 }, "1")).toBe(false)
    expect(search(true, "1")).toBe(false)
    expect(search(1n, "1")).toBe(false)
  })
})

describe("filterRows", () => {
  const rows = [{ name: "North Gate" }, { name: "South Gate" }, { name: "River" }]
  const match = (row: { name: string }, word: string) => search(row.name, word)

  it("returns the input array itself for an empty query", () => {
    expect(filterRows(rows, "  ", match)).toBe(rows)
  })

  it("keeps the rows every word matches", () => {
    expect(filterRows(rows, "north gate", match).map((row) => row.name)).toEqual(["North Gate"])
  })

  it("drops the rows a later word excludes", () => {
    expect(filterRows(rows, "gate river", match)).toEqual([])
  })
})

describe("pluralize", () => {
  it("appends s to a regular noun", () => {
    expect(pluralize("cat")).toBe("cats")
  })

  it("turns a consonant-y ending into ies", () => {
    expect(pluralize("category")).toBe("categories")
    // A vowel before the y keeps the y: "key" is not "kies".
    expect(pluralize("key")).toBe("keys")
  })

  it("appends es after a sibilant", () => {
    expect(pluralize("box")).toBe("boxes")
    expect(pluralize("dish")).toBe("dishes")
    expect(pluralize("class")).toBe("classes")
  })

  it("appends es after a trailing o", () => {
    expect(pluralize("hero")).toBe("heroes")
  })
})

describe("slugify", () => {
  it("lower-cases, drops punctuation and joins words with one dash", () => {
    expect(slugify("Why Deno? (and not Node)")).toBe("why-deno-and-not-node")
    expect(slugify("  --Hello__World--  ")).toBe("hello-world")
  })

  it("removes accents and keeps letters of other scripts", () => {
    expect(slugify("Café déjà vu")).toBe("cafe-deja-vu")
    expect(slugify("Привет, мир")).toBe("привет-мир")
    expect(slugify("नमस्ते दुनिया")).toBe("नमस्ते-दुनिया")
  })

  it("drops Arabic and Hebrew vowel marks, as fold does", () => {
    expect(slugify("كَتَبَ الدرس")).toBe("كتب-الدرس")
    expect(slugify("أحمد")).toBe("احمد")
    expect(slugify("שָׁלוֹם עולם")).toBe("שלום-עולם")
  })

  it("keeps the Cyrillic letters й, ў and ї, which are letters of their own, not accented ones", () => {
    expect(slugify("Офлайн и реалтайм")).toBe("офлайн-и-реалтайм")
    expect(slugify("ЙОД")).toBe("йод")
    expect(slugify("Беларусь ў")).toBe("беларусь-ў")
    expect(slugify("Україна Її")).toBe("україна-її")
    expect(slugify("и\u0306")).toBe("й")
    expect(slugify("Ёлка")).toBe("елка")
  })

  it("keeps Macedonian ѓ and ќ and Tajik ӣ and ӯ, in either case", () => {
    expect(slugify("Ѓорѓе Ќерка")).toBe("ѓорѓе-ќерка")
    expect(slugify("Тоҷикӣ Рӯз ӢӮ")).toBe("тоҷикӣ-рӯз-ӣӯ")
  })

  it("drops a stray mark typed after a letter it keeps", () => {
    expect(slugify("й́")).toBe("й")
  })

  it("lower-cases Greek sigma by its place in the word, not by where a kept letter splits it", () => {
    expect(slugify("ΑΣй")).toBe("ασй") // σ inside the word
    expect(slugify("ΟΔΟΣ")).toBe("οδος") // ς at its end
  })

  it("returns an empty string for text with no letter or digit", () => {
    expect(slugify("!!! ???")).toBe("")
  })
})

describe("asciiSlug", () => {
  const ADDRESS = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

  it("spells Cyrillic in Latin letters", () => {
    expect(asciiSlug("Футболка")).toBe("futbolka")
    expect(asciiSlug("Привет, мир")).toBe("privet-mir")
    expect(asciiSlug("Щука и ёж")).toBe("shchuka-i-ezh")
  })

  it("spells Latin letters that have no a-z form instead of dropping them", () => {
    expect(asciiSlug("Straße")).toBe("strasse")
    expect(asciiSlug("Ærø Œuvre")).toBe("aero-oeuvre")
    expect(asciiSlug("Þór")).toBe("thor")
  })

  it("spells Serbian and Macedonian Cyrillic letters in Latin", () => {
    expect(asciiSlug("Љубљана Ђорђе")).toBe("ljubljana-djordje")
    expect(asciiSlug("Ѓорѓе Ќерка")).toBe("gjorgje-kjerka")
    expect(asciiSlug("Рӯзӣ")).toBe("ruzi")
    expect(asciiSlug("Њујорк џеп ћуп")).toBe("njujork-dzep-cup")
  })

  it("spells й, ў, ї and Tajik ҷ, which slugify keeps whole, in either case", () => {
    expect(asciiSlug("Офлайн")).toBe("oflain")
    expect(asciiSlug("Україна")).toBe("ukraina")
    expect(asciiSlug("Йога")).toBe("ioga")
    expect(asciiSlug("ўзбек Ў")).toBe("uzbek-u")
    expect(asciiSlug("ЇЖАК")).toBe("izhak")
    expect(asciiSlug("Тоҷикӣ Ҷ")).toBe("tojiki-j")
  })

  it("removes accents from Latin letters", () => {
    expect(asciiSlug("Café déjà vu")).toBe("cafe-deja-vu")
  })

  it("returns an empty string for text in other scripts only", () => {
    expect(asciiSlug("قميص")).toBe("")
    expect(asciiSlug("नमस्ते")).toBe("")
    expect(asciiSlug("你好")).toBe("")
  })

  it("drops a word of other scripts and the dash it leaves", () => {
    expect(asciiSlug("Футболка 你好 2")).toBe("futbolka-2")
    expect(asciiSlug("你好 world")).toBe("world")
  })

  it("drops a word made only of soft and hard signs", () => {
    expect(asciiSlug("ь мир ъ")).toBe("mir")
  })

  it("returns an empty string for empty or punctuation-only text", () => {
    expect(asciiSlug("")).toBe("")
    expect(asciiSlug("!!! --- ???")).toBe("")
  })

  it("cuts to maxLength without leaving a dash at the end", () => {
    expect(asciiSlug("Café déjà vu", 9)).toBe("cafe-deja")
    expect(asciiSlug("Café déjà vu", 5)).toBe("cafe")
    expect(asciiSlug("Café déjà vu", 100)).toBe("cafe-deja-vu")
  })

  it("drops a leading dash before it cuts, so the cut keeps maxLength letters", () => {
    expect(asciiSlug("你好 world", 3)).toBe("wor")
    expect(asciiSlug("-- ab cd", 4)).toBe("ab-c")
  })

  it("refuses a maxLength that is not a positive integer", () => {
    for (const maxLength of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => asciiSlug("x", maxLength)).toThrow(RangeError)
    }
  })

  it("always gives an address of a-z, digits and single dashes, or nothing", () => {
    const inputs = [
      "  --Hello__World--  ",
      "Ёлка — 2024 年 «новая»",
      "ab 你 cd ь ef",
      "Łódź / Ærø / Straße",
      "١٢٣ abc ٤٥٦",
      "x\u0301\u200b-y",
      "Ґанок і Єва",
    ]
    for (const input of inputs) {
      const slug = asciiSlug(input)
      expect(slug === "" || ADDRESS.test(slug), `${input} gave ${slug}`).toBe(true)
      for (const maxLength of [1, 2, 3, 7]) {
        const cut = asciiSlug(input, maxLength)
        expect(cut.length).toBeLessThanOrEqual(maxLength)
        expect(cut === "" || ADDRESS.test(cut), `${input} cut to ${maxLength} gave ${cut}`)
          .toBe(true)
      }
    }
  })

  it("handles a 600,000-character untrusted text in linear time", () => {
    const text = "Ъ-!你a".repeat(120_000)
    const started = performance.now()
    const slug = asciiSlug(text)
    // A generous bound, so a loaded machine passes. A quadratic scan took 16 s on half this text
    // under load, so on this text it takes about a minute.
    expect(performance.now() - started).toBeLessThan(10_000)
    expect(slug).toBe(Array(120_000).fill("a").join("-"))
  })
})

describe("countWords", () => {
  it("counts nothing in an empty text", () => {
    expect(countWords("")).toEqual({ words: 0, cjkCharacters: 0 })
  })

  it("counts runs of non-whitespace as words in English", () => {
    expect(countWords("one two  three\n")).toEqual({ words: 3, cjkCharacters: 0 })
  })

  it("counts every Chinese character alone", () => {
    expect(countWords("中文的句子在词语之间不加空格。")).toEqual({ words: 0, cjkCharacters: 15 })
  })

  it("counts every Japanese character alone", () => {
    expect(countWords("日本語の文章は単語の間に空白を入れない。")).toEqual({
      words: 0,
      cjkCharacters: 20,
    })
  })

  it("counts spaced words and CJK characters separately in a mixed text", () => {
    expect(countWords("Deno 2 は速い。")).toEqual({ words: 2, cjkCharacters: 4 })
  })

  it("counts Korean by its spaced words", () => {
    expect(countWords("안녕하세요 세계")).toEqual({ words: 2, cjkCharacters: 0 })
  })
})

describe("readingMinutes", () => {
  it("rounds words at 230 a minute to the nearest whole minute", () => {
    expect(readingMinutes("word ".repeat(690))).toBe(3)
    expect(readingMinutes("word ".repeat(805))).toBe(4)
  })

  it("is at least one minute, even for an empty text", () => {
    expect(readingMinutes("")).toBe(1)
    expect(readingMinutes("one two")).toBe(1)
  })

  it("takes another reading speed", () => {
    expect(readingMinutes("word ".repeat(1000), 100)).toBe(10)
  })

  it("counts Japanese by its characters, 650 for 230 words", () => {
    expect(readingMinutes("あ".repeat(1950))).toBe(3)
    // 20 characters, the full stop included: 2000 characters, not 100 words
    expect(readingMinutes("日本語の文章は単語の間に空白を入れない。".repeat(100))).toBe(3)
  })

  it("counts Chinese by its characters, 450 for 230 words", () => {
    expect(readingMinutes("字".repeat(1350))).toBe(3)
    // 15 characters, the full stop included: 1500 characters, not 100 words
    expect(readingMinutes("中文的句子在词语之间不加空格。".repeat(100))).toBe(3)
  })

  it("adds the words around Chinese or Japanese characters", () => {
    expect(readingMinutes(`${"Deno ".repeat(230)}${"あ".repeat(650)}`)).toBe(2)
    expect(readingMinutes(`${"Deno ".repeat(230)}${"字".repeat(450)}`)).toBe(2)
  })

  it("counts Korean by its words, which are spaced", () => {
    expect(readingMinutes("안녕하세요 세계 ".repeat(345))).toBe(3)
  })

  it("scales the character rates with the reading speed", () => {
    expect(readingMinutes("あ".repeat(6500), 100)).toBe(23)
  })

  it("refuses a speed that is not a positive number", () => {
    expect(() => readingMinutes("x", 0)).toThrow("wordsPerMinute must be a positive number")
    expect(() => readingMinutes("x", Number.NaN)).toThrow(
      "wordsPerMinute must be a positive number",
    )
  })
})

describe("convertToKebabCase", () => {
  it("splits camelCase and PascalCase", () => {
    expect(convertToKebabCase("getUserName")).toBe("get-user-name")
    expect(convertToKebabCase("UserName")).toBe("user-name")
  })

  it("collapses whitespace, underscores and slashes to single dashes", () => {
    expect(convertToKebabCase("Hello   World")).toBe("hello-world")
    expect(convertToKebabCase("a_b__c")).toBe("a-b-c")
    expect(convertToKebabCase("a/b/c")).toBe("a-b-c")
  })

  it("drops characters that are neither word characters nor dashes", () => {
    expect(convertToKebabCase("a.b!c")).toBe("abc")
  })
})

describe("levenshtein", () => {
  it("returns 0 for identical strings", () => {
    expect(levenshtein("kitten", "kitten")).toBe(0)
  })

  it("counts substitutions, insertions and deletions", () => {
    expect(levenshtein("kitten", "sitting")).toBe(3)
    expect(levenshtein("flaw", "lawn")).toBe(2)
  })

  it("returns the other string's length when one side is empty", () => {
    expect(levenshtein("", "abc")).toBe(3)
    expect(levenshtein("abc", "")).toBe(3)
    expect(levenshtein("", "")).toBe(0)
  })

  it("counts code points, so an astral character is one edit", () => {
    expect(levenshtein("a", "😀")).toBe(1)
    expect(levenshtein("😀😀", "😀")).toBe(1)
  })

  it("is symmetric", () => {
    expect(levenshtein("abc", "xyzzy")).toBe(levenshtein("xyzzy", "abc"))
  })
})

describe("similarity", () => {
  it("returns 1 for identical strings and for two empty strings", () => {
    expect(similarity("abc", "abc")).toBe(1)
    expect(similarity("", "")).toBe(1)
  })

  it("returns 0 when exactly one side is empty", () => {
    expect(similarity("abc", "")).toBe(0)
    expect(similarity("", "abc")).toBe(0)
  })

  it("normalises distance by the longer string", () => {
    expect(similarity("kitten", "sitting")).toBeCloseTo(1 - 3 / 7, 10)
  })
})

describe("utf8ByteLength", () => {
  it("counts one byte per ASCII character", () => {
    expect(utf8ByteLength("hello")).toBe(5)
    expect(utf8ByteLength("")).toBe(0)
  })

  it("counts two bytes for a two-byte character", () => {
    expect(utf8ByteLength("é")).toBe(2)
    expect(utf8ByteLength("héllo")).toBe(6)
  })

  it("counts four bytes for an astral character that a .length would call two", () => {
    expect("😀".length).toBe(2)
    expect(utf8ByteLength("😀")).toBe(4)
  })
})

/**
 * A decomposed Hangul name — `"깁 철수"` written as jamo, one syllable per two or three code points.
 *
 * Built from explicit escapes with no literal jamo in the source, so no editor, formatter or
 * file-encoding round-trip can quietly normalise the input and make {@link initials} look correct
 * for the wrong reason. Every syllable is an LVT run of three jamo — `깁` is U+1100 U+1175 U+11B8,
 * `철` is U+110E U+1165 U+11AF, `수` is U+1109 U+116E — so the name is 9 code points (8 jamo and a
 * space) against 4 precomposed, and NFC composes each run in place without touching the space.
 * `NFC_FOLDED_INITIALS` is the two composed syllables the correct answer is made of.
 */
const NFD_JAMO_NAME = "\u1100\u1175\u11B8 \u110E\u1165\u11AF\u1109\u116E"
const NFC_JAMO_NAME = "\uAE41 \uCCA0\uC218"
const NFC_FOLDED_INITIALS = "\uAE41\uCCA0"

/** `"E"` + U+0301 COMBINING ACUTE ACCENT + `"mile Zola"` — decomposed Latin, never precomposed. */
const NFD_ACCENT_NAME = "E\u0301mile Zola"

/** The same name precomposed: U+00C9 LATIN CAPITAL LETTER E WITH ACUTE + `"mile Zola"`. */
const NFC_ACCENT_NAME = "\u00C9mile Zola"

describe("initials", () => {
  it("takes the first letter of the first two words", () => {
    expect(initials("John Smith")).toBe("JS")
  })

  it("stops at two letters for a three-word name", () => {
    expect(initials("John Paul Smith")).toBe("JP")
  })

  it("takes the first letter of a single-word name", () => {
    expect(initials("Cher")).toBe("C")
  })

  it("ignores leading, trailing and repeated whitespace", () => {
    expect(initials("  John   Smith  ")).toBe("JS")
    expect(initials("\tJohn\nSmith ")).toBe("JS")
  })

  it("keeps a hyphenated word as one word", () => {
    expect(initials("Anne-Marie Dupont")).toBe("AD")
    expect(initials("Mary-Jane")).toBe("M")
  })

  it("keeps an apostrophe inside the word", () => {
    expect(initials("O'Brien")).toBe("O")
    expect(initials("D'Angelo Smith")).toBe("DS")
  })

  it("uppercases a lower-case name", () => {
    expect(initials("john smith")).toBe("JS")
  })

  it("keeps a precomposed accented letter whole as the initial", () => {
    expect(initials("Émile Zola")).toBe("ÉZ")
  })

  it("reads a decomposed accent as the letter, not as an accent after it", () => {
    expect(initials(NFD_ACCENT_NAME)).toBe("ÉZ")
    expect(initials(NFD_ACCENT_NAME)).toBe(initials(NFC_ACCENT_NAME))
  })

  it("composes every decomposed letter of a name, not just the first", () => {
    expect(initials("A\u030Angela O\u0308ztu\u0308rk")).toBe("\u00C5\u00D6")
    expect(initials("A\u030Angela O\u0308ztu\u0308rk")).toBe(
      initials("\u00C5ngela \u00D6zt\u00FCrk"),
    )
  })

  it("takes a digit as an initial", () => {
    expect(initials("7 of 9")).toBe("7O")
  })
})

describe("initials for CJK names", () => {
  it("treats every CJK character as its own word", () => {
    // The bug this guards: with a space-only word split, "王小明" is one word and the avatar shows
    // "王" — one letter of a three-letter name.
    expect(initials("王小明")).toBe("王小")
    expect(initials("欧阳修文")).toBe("欧阳")
  })

  it("returns two characters, not the whole name", () => {
    expect(initials("王小明").length).toBe(2)
    expect(initials("王小明")).not.toBe("王小明")
  })

  it("returns the single character of a one-character name", () => {
    expect(initials("李")).toBe("李")
  })

  it("reads a spaced CJK name as the same two characters", () => {
    expect(initials("李 明")).toBe("李明")
  })

  it("handles kana and hangul as well as ideographs", () => {
    expect(initials("山田太郎")).toBe("山田")
    expect(initials("김철수")).toBe("김철")
  })

  it("mixes scripts by the same rule", () => {
    // Two Han words fill both initials, so the Latin word after them is not reached; one Han word
    // is followed by the Latin one.
    expect(initials("李明 John")).toBe("李明")
    expect(initials("李 John")).toBe("李J")
  })
})

describe("initials with decomposed Unicode", () => {
  it("has a decomposed fixture that composes to the precomposed name", () => {
    expect(NFD_JAMO_NAME.normalize("NFC")).toBe(NFC_JAMO_NAME)
  })

  it("keeps the decomposed jamo in the fixture, so the input is really NFD", () => {
    // 9 code points (3 + 3 + 2 jamo and a space) against 4 composed. A source encoding that quietly
    // normalised the literal, or a jamo dropped from a syllable, would leave the input partly
    // composed and make the next tests pass for the wrong reason, so both are pinned here first.
    expect([...NFD_JAMO_NAME].length).toBe(9)
    expect([...NFC_JAMO_NAME].length).toBe(4)
    expect(NFD_JAMO_NAME).not.toBe(NFC_JAMO_NAME)
    expect([...NFD_JAMO_NAME].every((c) => !/[\uAC00-\uD7A3]/.test(c))).toBe(true)
    expect([...NFD_JAMO_NAME].some((c) => /[\u1100-\u11FF]/.test(c))).toBe(true)
  })

  it("counts a decomposed syllable as one word, not as two or three", () => {
    // The bug: each jamo is Script=Hangul, so without normalisation every jamo is its own word and
    // the answer is the first jamo pair — U+1100 U+1175 — rather than the first two syllables.
    expect(initials(NFD_JAMO_NAME)).toBe(NFC_FOLDED_INITIALS)
    expect(initials(NFD_JAMO_NAME)).not.toBe("\u1100\u1175")
  })

  it("reads a decomposed syllable the same as the precomposed one", () => {
    expect(initials(NFD_JAMO_NAME)).toBe(initials(NFC_JAMO_NAME))
    expect([...initials(NFD_JAMO_NAME)].length).toBe(2)
    expect([...initials("\u1100\u1175\u11B8")].length).toBe(1)
    expect(initials("\u1100\u1175\u11B8")).toBe(NFC_FOLDED_INITIALS.slice(0, 1))
    expect(initials("\u110E\u1165\u11AF\u1109\u116E")).toBe("\uCCA0\uC218")
  })

  it("reads a mixed NFC/NFD name as its composed form", () => {
    // U+AE41 (NFC) first, then the same syllable written as decomposed jamo: two words either way,
    // and both characters in the result are Hangul Syllables rather than jamo.
    const mixed = initials("\uAE41 \u1100\u1175\u11B8")

    expect(mixed).toBe(`${NFC_FOLDED_INITIALS.slice(0, 1)}${NFC_FOLDED_INITIALS.slice(0, 1)}`)
    expect(mixed).toBe(initials(initials(NFD_JAMO_NAME).slice(0, 1) + " \u1100\u1175\u11B8"))
    expect(/^[\uAC00-\uD7A3]{2}$/.test(mixed)).toBe(true)
    // A decomposed Latin word beside a decomposed Hangul one: two words, one initial each.
    expect(initials("\u1100\u1175\u11B8 E\u0301mile")).toBe(
      `${NFC_FOLDED_INITIALS.slice(0, 1)}\u00C9`,
    )
  })

  it("keeps a Hangul syllable whole rather than half of a jamo pair", () => {
    expect([...initials(NFD_JAMO_NAME)[0]].length).toBe(1)
    expect(initials(NFD_JAMO_NAME)).not.toContain("\u1100")
    expect(initials("\u1100\u1175\u11B8 \u11AF")).toBe("\uAE41\u11AF")
  })
})

describe("initials with nothing usable", () => {
  it("returns an empty string for an empty name", () => {
    expect(initials("")).toBe("")
  })

  it("returns an empty string for a whitespace-only name", () => {
    expect(initials("   ")).toBe("")
    expect(initials("\n\t")).toBe("")
  })

  it("returns an empty string for null and undefined", () => {
    expect(initials(null)).toBe("")
    expect(initials(undefined)).toBe("")
    expect(initials()).toBe("")
  })

  it("returns an empty string for a name of punctuation only", () => {
    expect(initials("!!!")).toBe("")
    expect(initials("--")).toBe("")
  })

  it("returns an empty string for an emoji-only name", () => {
    expect(initials("😀")).toBe("")
    expect(initials("👩💻")).toBe("")
  })

  it("skips an emoji word rather than half of it", () => {
    expect(initials("Ada 😀 Lovelace")).toBe("AL")
    expect(initials("😀 Ada")).toBe("A")
  })

  it("skips leading punctuation instead of using it", () => {
    expect(initials("-John Smith")).toBe("JS")
    expect(initials("(Ada) Lovelace")).toBe("AL")
  })
})

describe("hasUnsafeTextCharacters", () => {
  /** `U+0041` style label, so a failing case names its character without printing it. */
  const label = (codePoint: number) => `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`
  const range = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, index) => from + index)
  const refusesEach = (codePoints: number[]) => {
    for (const codePoint of codePoints) {
      const text = `ab${String.fromCharCode(codePoint)}cd`
      expect([label(codePoint), hasUnsafeTextCharacters(text)]).toEqual([label(codePoint), true])
    }
  }

  it("refuses every C0 control character, NUL, tab and the line breaks included", () => {
    refusesEach(range(0x00, 0x1f))
  })

  it("refuses DEL and every C1 control character", () => {
    refusesEach(range(0x7f, 0x9f))
  })

  it("refuses the line and paragraph separators", () => {
    refusesEach([0x2028, 0x2029])
  })

  it("refuses every bidirectional control", () => {
    refusesEach([0x061c, 0x200e, 0x200f, ...range(0x202a, 0x202e), ...range(0x2066, 0x2069)])
  })

  it("refuses the zero-width space, the word joiner, U+FEFF and the soft hyphen", () => {
    refusesEach([0x200b, 0x2060, 0xfeff, 0x00ad])
  })

  it("refuses a lone surrogate, high or low", () => {
    refusesEach([0xd83d, 0xdc68, 0xd800, 0xdfff])
  })

  it("refuses an unsafe character at the start and at the end of the text", () => {
    expect(hasUnsafeTextCharacters("\u0000work")).toBe(true)
    expect(hasUnsafeTextCharacters("work\u202e")).toBe(true)
  })

  it("accepts plain names, punctuation and the empty string", () => {
    for (const text of ["", "Work", "Q3 plans (draft) #2", "it's 100% done, ok?", "a  b"]) {
      expect([text, hasUnsafeTextCharacters(text)]).toEqual([text, false])
    }
  })

  it("accepts the character just past a refused range: U+00A0, U+202F and U+206A", () => {
    // The no-break space, the narrow no-break space of French punctuation, and the first
    // character after the isolates.
    for (const codePoint of [0x00a0, 0x202f, 0x206a]) {
      const text = `a${String.fromCharCode(codePoint)}b`
      expect([label(codePoint), hasUnsafeTextCharacters(text)]).toEqual([label(codePoint), false])
      expect([label(codePoint), hasUnsafeTextCharacters(text, { multiline: true })])
        .toEqual([label(codePoint), false])
    }
  })

  it("accepts accented letters, composed or with combining marks", () => {
    for (const text of ["Zoë", "Đà Nẵng", "cafe\u0301", "Ångström", "naïve façade"]) {
      expect([text, hasUnsafeTextCharacters(text)]).toEqual([text, false])
    }
  })

  it("accepts Chinese, Japanese, Korean, Cyrillic, Hebrew and Hindi", () => {
    for (
      const text of ["工作笔记", "しごと メモ", "업무 노트", "Рабочие заметки", "עבודה", "काम"]
    ) {
      expect([text, hasUnsafeTextCharacters(text)]).toEqual([text, false])
    }
  })

  it("accepts the zero-width non-joiner and joiner that Persian and Indic words need", () => {
    // Persian "mi-khaham" with U+200C, and Sinhala "Sri" with U+200D.
    for (const text of ["می\u200cخواهم", "ශ්\u200dරී"]) {
      expect([text, hasUnsafeTextCharacters(text)]).toEqual([text, false])
    }
  })

  it("accepts an emoji family, a flag, a subdivision flag and a variation selector", () => {
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}"
    const flag = "\u{1F1FA}\u{1F1E6}"
    const scotland = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}"
    for (const text of [family, flag, scotland, "\u2764\uFE0F", "notes \u{1F4DD}"]) {
      expect([text, hasUnsafeTextCharacters(text)]).toEqual([text, false])
    }
  })

  it("accepts tab, line feed and carriage return only when multiline is set", () => {
    for (const text of ["a\tb", "a\nb", "a\r\nb"]) {
      expect([text, hasUnsafeTextCharacters(text, { multiline: true })]).toEqual([text, false])
      expect([text, hasUnsafeTextCharacters(text, { multiline: false })]).toEqual([text, true])
    }
  })

  it("still refuses every other class when multiline is set", () => {
    for (
      const codePoint of [0x00, 0x08, 0x0b, 0x0c, 0x0e, 0x1b, 0x7f, 0x85, 0xad, 0x2028, 0x2029]
        .concat([0x202e, 0x2066, 0x200b, 0x2060, 0xfeff, 0xd83d])
    ) {
      const text = `a\n${String.fromCharCode(codePoint)}b`
      expect([label(codePoint), hasUnsafeTextCharacters(text, { multiline: true })])
        .toEqual([label(codePoint), true])
    }
  })
})

describe("removeUnsafeTextCharacters", () => {
  it("removes every character hasUnsafeTextCharacters refuses, so the rest passes it", () => {
    const unsafe = [
      ...Array.from({ length: 0x20 }, (_, index) => index),
      ...Array.from({ length: 0x21 }, (_, index) => 0x7f + index),
      0x00ad,
      0x061c,
      0x200b,
      0x200e,
      0x200f,
      ...Array.from({ length: 7 }, (_, index) => 0x2028 + index),
      0x2060,
      0x2066,
      0x2067,
      0x2068,
      0x2069,
      0xfeff,
    ]
    const text = unsafe.map((codePoint) => `a${String.fromCharCode(codePoint)}`).join("")
    expect(hasUnsafeTextCharacters(text)).toBe(true)
    expect(removeUnsafeTextCharacters(text)).toBe("a".repeat(unsafe.length))
  })

  it("removes a right-to-left override and the isolates around a name", () => {
    expect(removeUnsafeTextCharacters("⁧Ann‮ Lee⁩")).toBe("Ann Lee")
  })

  it("removes lone surrogates, also two halves with an unsafe character between them", () => {
    expect(removeUnsafeTextCharacters("a\ud83d b\ude00 \ud83d‮\ude00")).toBe("a b ")
    expect(removeUnsafeTextCharacters("😀")).toBe("\u{1F600}")
  })

  it("keeps names in every script, emoji families, ZWJ and ZWNJ, spaces and the empty string", () => {
    const family = "\u{1F468}‍\u{1F469}‍\u{1F467}"
    for (const text of ["", "  Zoë  ", "工作笔记", "עבודה", "می‌خواهم", family, "a b"]) {
      expect([text, removeUnsafeTextCharacters(text)]).toEqual([text, text])
    }
  })
})

describe("hasUnstorableTextCharacters", () => {
  const acceptsEach = (texts: string[]) => {
    for (const text of texts) {
      expect([JSON.stringify(text), hasUnstorableTextCharacters(text)])
        .toEqual([JSON.stringify(text), false])
    }
  }

  it("refuses a NUL at the start, in the middle and at the end of the text", () => {
    for (const text of ["\u0000work", "wo\u0000rk", "work\u0000", "\u0000"]) {
      expect([JSON.stringify(text), hasUnstorableTextCharacters(text)])
        .toEqual([JSON.stringify(text), true])
    }
  })

  it("refuses a lone high surrogate", () => {
    for (const text of ["ab\ud83dcd", "ab\ud800", "\udbffab"]) {
      expect([JSON.stringify(text), hasUnstorableTextCharacters(text)])
        .toEqual([JSON.stringify(text), true])
    }
  })

  it("refuses a lone low surrogate", () => {
    for (const text of ["ab\udc68cd", "ab\udfff", "\udc00ab"]) {
      expect([JSON.stringify(text), hasUnstorableTextCharacters(text)])
        .toEqual([JSON.stringify(text), true])
    }
  })

  it("refuses a surrogate pair in the wrong order, and a lone surrogate after a whole pair", () => {
    expect(hasUnstorableTextCharacters("ab\udcdd\ud83dcd")).toBe(true)
    expect(hasUnstorableTextCharacters("\u{1F4DD}\ud83d")).toBe(true)
  })

  // Deno and Node agree on these with a `\p{Cs}` pattern too; Bun 1.3.6 missed them with one.
  it("refuses a lone surrogate next to a character from U+F800 to U+FFFF", () => {
    for (const text of ["a\ud83d\ufffd", "a\ud83d\ufeff", "\ufb1d\udc68", "\uf900\udc00"]) {
      expect([JSON.stringify(text), hasUnstorableTextCharacters(text)])
        .toEqual([JSON.stringify(text), true])
    }
  })

  it("accepts the empty string and plain text", () => {
    acceptsEach(["", "Work", "it's 100% done, ok?"])
  })

  it("accepts a tab and the line breaks", () => {
    acceptsEach(["a\tb", "a\nb", "a\r\nb", "a\u2028b", "a\u2029b"])
  })

  it("accepts every control character except NUL", () => {
    for (let codePoint = 0x01; codePoint <= 0x9f; codePoint++) {
      const text = `ab${String.fromCharCode(codePoint)}cd`
      expect([codePoint, hasUnstorableTextCharacters(text)]).toEqual([codePoint, false])
    }
  })

  it("accepts a soft hyphen, a zero-width space, a zero-width joiner and a byte-order mark", () => {
    acceptsEach(["co\u00adoperate", "a\u200bb", "ශ්\u200dරී", "\ufeffpasted", "a\u2060b"])
  })

  it("accepts the left-to-right and right-to-left marks and the other direction controls", () => {
    acceptsEach(["a\u200eb", "a\u200fb", "a\u061cb", "a\u202eb\u202c", "a\u2066b\u2069"])
  })

  it("accepts an emoji made of a surrogate pair, alone or joined into a family", () => {
    acceptsEach(["notes \ud83d\udcdd", "\u{1F4DD}", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}"])
  })

  it("accepts ordinary Hebrew and Arabic text", () => {
    acceptsEach(["שלום עולם", "مرحبا بالعالم", "\u200fשלום (draft)", "می\u200cخواهم"])
  })
})

describe("maskEmail", () => {
  it("keeps the first character of the local part and the whole domain", () => {
    expect(maskEmail("jane.doe@example.com")).toBe("j***@example.com")
  })

  it("never returns more of the local part than its first character", () => {
    for (const local of ["jane.doe", "ab", "a.b+tag", "jane@doe", "j***", "  spaced"]) {
      const masked = maskEmail(`${local}@example.com`)
      expect(masked).toBe(`${local.trim()[0]}***@example.com`)
    }
  })

  it("masks a one-letter local part like a longer one, so the length does not show", () => {
    expect(maskEmail("j@example.com")).toBe("j***@example.com")
    expect(maskEmail("jo@example.com")).toBe(maskEmail("j@example.com"))
  })

  it("returns a masked address unchanged", () => {
    expect(maskEmail(maskEmail("jane.doe@example.com"))).toBe("j***@example.com")
  })

  it("returns its own output unchanged for every kind of input", () => {
    const inputs = [
      "@example.com",
      "@",
      "***@example.com",
      "**@example.com",
      "*@example.com",
      "j@example.com",
      "jane@doe@example.com",
      "  spaced @ example.com ",
      "no at sign",
      "",
      "\u{1F600}smile@example.com",
      `a@${"d".repeat(253)}`,
      `a@${"d".repeat(254)}`,
    ]
    for (const input of inputs) {
      const once = maskEmail(input)
      expect(maskEmail(once)).toBe(once)
    }
    expect(maskEmail("@example.com")).toBe("***@example.com")
    expect(maskEmail("***@example.com")).toBe("***@example.com")
  })

  it("shows nothing of an address whose domain is longer than 253 characters", () => {
    expect(maskEmail(`jane@${"d".repeat(253)}`)).toBe(`j***@${"d".repeat(253)}`)
    expect(maskEmail(`jane@${"d".repeat(254)}`)).toBe("***")
    expect(maskEmail(`jane@${"d".repeat(2_000_000)}`)).toBe("***")
  })

  it("never returns more than MAX_MASKED_EMAIL_LENGTH code units", () => {
    const longest = maskEmail(`\u{1F600}${"x".repeat(1000)}@${"d".repeat(253)}`)
    expect(longest).toHaveLength(MAX_MASKED_EMAIL_LENGTH)
    expect(maskEmail(`${"x".repeat(100_000)}@example.com`)).toBe("x***@example.com")
    for (const domainLength of [254, 300, 1000]) {
      const masked = maskEmail(`\u{1F600}jane@${"d".repeat(domainLength)}`)
      expect(masked.length).toBeLessThanOrEqual(MAX_MASKED_EMAIL_LENGTH)
    }
  })

  it("shows nothing of a value with no @", () => {
    expect(maskEmail("jane.doe")).toBe("***")
    expect(maskEmail("")).toBe("***")
    expect(maskEmail("   ")).toBe("***")
    expect(maskEmail(undefined as unknown as string)).toBe("***")
  })

  it("masks an empty local part and keeps an empty domain empty", () => {
    expect(maskEmail("@example.com")).toBe("***@example.com")
    expect(maskEmail("jane@")).toBe("j***@")
  })

  it("splits at the last @", () => {
    expect(maskEmail("jane@doe@example.com")).toBe("j***@example.com")
  })

  it("drops surrounding white space and keeps the domain's case", () => {
    expect(maskEmail("  Jane@Example.COM \n")).toBe("J***@Example.COM")
  })

  it("keeps a non-ASCII first letter and a non-ASCII domain", () => {
    expect(maskEmail("Ünal@пример.рф")).toBe("Ü***@пример.рф")
  })

  it("keeps a first character outside the basic plane whole", () => {
    expect(maskEmail("\u{1F600}smile@example.com")).toBe("\u{1F600}***@example.com")
  })

  it("keeps only the base letter of a first letter written with a combining accent", () => {
    expect(maskEmail("e\u0301ric@example.com")).toBe("e***@example.com")
  })
})

describe("maskEmail with { domain: true }", () => {
  const domain = { domain: true }

  it("masks the domain's first label behind its first character and keeps its ending", () => {
    expect(maskEmail("jane@example.com", domain)).toBe("j***@e***.com")
  })

  it("keeps only the last label of a domain with several labels", () => {
    expect(maskEmail("a@mail.example.co.uk", domain)).toBe("a***@m***.uk")
    expect(maskEmail("jane@corp.example.com", domain)).toBe("j***@c***.com")
  })

  it("masks a one-label domain like a longer label, so its length does not show", () => {
    expect(maskEmail("a@localhost", domain)).toBe("a***@l***")
    expect(maskEmail("a@l", domain)).toBe("a***@l***")
  })

  it("shows nothing of a domain whose last label is longer than a DNS label", () => {
    expect(maskEmail(`a@example.${"d".repeat(63)}`, domain)).toBe(`a***@e***.${"d".repeat(63)}`)
    expect(maskEmail(`a@example.${"d".repeat(64)}`, domain)).toBe("a***@***")
    expect(maskEmail(`a@.${"d".repeat(252)}`, domain)).toBe("a***@***")
  })

  it("keeps an empty domain empty and shows nothing of a value with no @", () => {
    expect(maskEmail("jane@", domain)).toBe("j***@")
    expect(maskEmail("jane.doe", domain)).toBe("***")
    expect(maskEmail(`jane@${"d".repeat(254)}`, domain)).toBe("***")
  })

  it("keeps a non-ASCII first letter of the domain whole", () => {
    expect(maskEmail("Ünal@пример.рф", domain)).toBe("Ü***@п***.рф")
    expect(maskEmail("a@\u{1F600}mail.example", domain)).toBe("a***@\u{1F600}***.example")
  })

  it("returns its own output unchanged for every kind of input", () => {
    const inputs = [
      "jane@example.com",
      "a@mail.example.co.uk",
      "a@localhost",
      "***@***.com",
      "a@.com",
      "a@example.com.",
      "a@...",
      "jane@",
      "@",
      "no at sign",
      `a@example.${"d".repeat(64)}`,
      "a@\u{1F600}mail.example",
    ]
    for (const input of inputs) {
      const once = maskEmail(input, domain)
      expect(maskEmail(once, domain)).toBe(once)
    }
  })

  it("never returns more than MAX_MASKED_EMAIL_LENGTH code units", () => {
    for (const host of [`x.${"d".repeat(63)}`, `.${"d".repeat(252)}`, "d".repeat(253)]) {
      const masked = maskEmail(`\u{1F600}jane@${host}`, domain)
      expect(masked.length).toBeLessThanOrEqual(MAX_MASKED_EMAIL_LENGTH)
    }
  })

  it("keeps the whole domain when the option is off or missing", () => {
    expect(maskEmail("jane@example.com", { domain: false })).toBe("j***@example.com")
    expect(maskEmail("jane@example.com", {})).toBe("j***@example.com")
  })
})
