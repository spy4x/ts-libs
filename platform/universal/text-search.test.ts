import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"

import {
  cyrillicToLatin,
  fold,
  indexEntryMatches,
  matchEntry,
  searchEntries,
  type SearchEntry,
  swapLayout,
} from "./text.ts"

const entries: SearchEntry[] = [
  { label: "Combobox" },
  { label: "Date picker", aliases: ["calendar"] },
  { label: "Toast", aliases: ["notification"] },
  { label: "ГосУслуги" },
  { label: "Тост" },
]

function labels(query: string): string[] {
  return searchEntries(query, entries).map((match) => match.entry.label)
}

describe("indexEntryMatches", () => {
  const items = [
    ...entries,
    { label: "RésuméBuilder", aliases: ["amber", "violet"] },
    { label: "ink" },
    { label: "йод" },
    { label: "хъжэ" },
    { label: "Гос Portal" },
    { label: "аб в" },
    { label: "go" },
    { label: "Combobx" },
    entries[0],
  ]
  const matches = indexEntryMatches(items)

  it("keeps typo hits alongside exact hits in input order, including duplicates", () => {
    expect(matches("combobx")).toEqual([entries[0], { label: "Combobx" }, entries[0]])
  })

  for (
    const query of [
      "",
      "  ",
      "!!!",
      "[];'",
      "combobbox",
      "combox",
      "xombobox",
      "ocmbobox",
      "cmbobox",
      "cXombobox",
      "combo",
      "com",
      "cox",
      "go",
      "comx",
      "résumé",
      "builder res",
      "res umeb",
      "pick date",
      "calendar",
      "amber violet",
      "builder violet",
      "ещфые",
      "njcn",
      "тост",
      "gosuslugi",
      "gos portal",
      "гос portal",
      "abvabv",
      "абв абв",
      "q",
      "qe",
      "ь",
      "absent",
      "date ".repeat(16) + "absent",
    ]
  ) {
    it(`agrees with matchEntry for ${JSON.stringify(query)}`, () => {
      expect(matches(query)).toEqual(items.filter((item) => matchEntry(query, item)))
    })
  }

  it("never rereads labels or aliases after indexing", () => {
    let reads = 0
    const item = {
      get label() {
        reads++
        return "alpha"
      },
      get aliases() {
        reads++
        return ["beta"]
      },
    }
    const find = indexEntryMatches([item, ...entries])
    reads = 0
    expect(find("bet")[0]).toBe(item)
    expect(find("absent")).toEqual([])
    expect(reads).toBe(0)
  })
})

describe("matchEntry", () => {
  it("matches the label exactly, ignoring case and accents", () => {
    expect(matchEntry("COMBOBÖX", { label: "Combobox" })?.how).toBe("exact")
  })

  it("matches the start of the label", () => {
    expect(matchEntry("comb", { label: "Combobox" })?.how).toBe("prefix")
  })

  it("matches words in any order, each a word's start", () => {
    expect(matchEntry("picker date", { label: "Date picker" })?.how).toBe("words")
    expect(matchEntry("pick", { label: "DatePicker" })?.how).toBe("words")
  })

  it("matches an alias", () => {
    expect(matchEntry("calen", { label: "Date picker", aliases: ["calendar"] })?.how).toBe("alias")
  })

  it("forgives one typo of each kind in a word of four letters or more", () => {
    for (const query of ["cmbobox", "combobbox", "combpbox", "combboox"]) {
      expect(matchEntry(query, { label: "Combobox" })?.how).toBe("typo")
    }
  })

  it("forgives no typo in a word shorter than four letters", () => {
    expect(matchEntry("cpm", { label: "Combobox" })).toBeNull()
  })

  it("forgives only one typo per word", () => {
    expect(matchEntry("cmbobx", { label: "Combobox" })).toBeNull()
  })

  it("reads a query typed in the Russian layout as English", () => {
    expect(matchEntry("ещфые", { label: "Toast" })?.how).toBe("layout")
  })

  it("reads a query typed in the English layout as Russian", () => {
    expect(matchEntry("njcn", { label: "Тост" })?.how).toBe("layout")
  })

  it("transliterates Latin to Cyrillic and back", () => {
    expect(matchEntry("GosUslugi", { label: "ГосУслуги" })?.how).toBe("translit")
    expect(matchEntry("ГосУслуги", { label: "GosUslugi" })?.how).toBe("translit")
    expect(matchEntry("tost", { label: "Тост" })?.how).toBe("translit")
  })

  it("rejects a glued Latin repetition of a Cyrillic label (#1119)", () => {
    expect(matchEntry("gosuslugigosuslugi", { label: "Гос Услуги" })).toBeNull()
  })

  it("rejects a glued Latin prefix that repeats part of a Cyrillic label (#1119)", () => {
    expect(matchEntry("gosuslugigosus", { label: "Гос Услуги" })).toBeNull()
  })

  it("matches a Cyrillic label's Latin spelling and its prefix across the space", () => {
    const entry = { label: "Гос Услуги" }
    expect(matchEntry("gosuslugi", entry)?.how).toBe("translit")
    expect(matchEntry("gosusl", entry)?.how).toBe("translit")
  })

  it("matches the joined Latin spelling as a word in a Cyrillic label", () => {
    const entry = { label: "Гос Услуги" }
    expect(matchEntry("usl gosusl", entry)?.how).toBe("translit")
  })

  it("ranks a spaced Latin repeat below a genuine Cyrillic label prefix (#1119)", () => {
    const query = "gosuslugi gosuslugi"
    const repeat = matchEntry(query, { label: "Гос Услуги" })
    const prefix = matchEntry(query, { label: "Гос Услуги Гос Услуги Онлайн" })
    expect(repeat?.how).toBe("translit")
    expect(prefix?.how).toBe("translit")
    expect(repeat?.score).toBeLessThan(prefix!.score)
  })

  it("matches a Cyrillic query to its English look-alike through one typo", () => {
    expect(matchEntry("тост", { label: "Toast" })?.how).toBe("typo")
  })

  it("matches no Latin entry for a letter with no Latin spelling, typed or from the layout", () => {
    for (const query of ["m", "mmmm", "ь", "]"]) {
      for (const label of ["Toast", "Dialog", "Settings"]) {
        expect(matchEntry(query, { label })).toBeNull()
      }
    }
  })

  it("does not transliterate a query of one or two letters read in the other layout", () => {
    expect(matchEntry("x", { label: "Checkbox" })).toBeNull()
    expect(matchEntry("q", { label: "Invoices" })).toBeNull()
    expect(matchEntry("xt", { label: "Checkbox" })).toBeNull()
    expect(matchEntry("ytw", { label: "Nets" })?.how).toBe("layout")
  })

  it("reads punctuation typed in the English layout as a Russian word", () => {
    expect(matchEntry("[];'", { label: "хъжэ" })?.how).toBe("layout")
    expect(matchEntry("[];'", { label: "Toast" })).toBeNull()
  })

  it("matches every entry on an empty query", () => {
    expect(matchEntry("  ", { label: "Toast" })).toEqual({ how: "prefix", score: 0 })
  })

  it("matches nothing for an unrelated query", () => {
    for (const entry of entries) expect(matchEntry("xylophone", entry)).toBeNull()
  })
})

describe("searchEntries", () => {
  it("finds every example of the issue", () => {
    expect(labels("combobx")[0]).toBe("Combobox")
    expect(labels("picker date")[0]).toBe("Date picker")
    expect(labels("ещфые")[0]).toBe("Toast")
    expect(labels("тост")).toEqual(["Тост", "Toast"])
    expect(labels("GosUslugi")).toEqual(["ГосУслуги"])
  })

  it("ranks exact, prefix, words, alias, layout and translit, then typo", () => {
    // Listed weakest first, so the order of the result comes from the ranking alone.
    const ranked: SearchEntry[] = [
      { label: "Nobe" },
      { label: "тщеу" },
      { label: "Ноте" },
      { label: "Other", aliases: ["note"] },
      { label: "Pinned note" },
      { label: "Notebook" },
      { label: "Note" },
    ]
    const matches = searchEntries("note", ranked)
    expect(matches.map((match) => match.how)).toEqual([
      "exact",
      "prefix",
      "words",
      "alias",
      "layout",
      "translit",
      "typo",
    ])
    expect(matches[4].score).toBe(matches[5].score)
  })

  it("returns every entry in its order on an empty query", () => {
    expect(labels("")).toEqual(entries.map((entry) => entry.label))
  })

  it("keeps the order of entries with equal scores", () => {
    const twins = [{ label: "Alpha one" }, { label: "Alpha two" }]
    expect(searchEntries("alpha", twins).map((match) => match.entry)).toEqual(twins)
  })

  it("sees a label or an alias changed in place", () => {
    const entry = { label: "Toast", aliases: ["notification"] }
    expect(searchEntries("toast", [entry])).toHaveLength(1)
    entry.label = "Dialog"
    expect(searchEntries("toast", [entry])).toEqual([])
    entry.aliases[0] = "popup"
    expect(searchEntries("notif", [entry])).toEqual([])
  })

  it("returns at most limit matches", () => {
    expect(searchEntries("", entries, { limit: 2 })).toHaveLength(2)
  })

  it("refuses a negative limit", () => {
    expect(() => searchEntries("toast", entries, { limit: -1 })).toThrow(RangeError)
  })

  it("returns nothing for an unrelated query", () => {
    expect(searchEntries("xylophone", entries)).toEqual([])
  })

  it("keeps the vowel signs of Devanagari words, so different words do not match", () => {
    const entries = [{ label: "कि" }, { label: "का" }, { label: "काम" }]
    expect(searchEntries("का", entries).map((m) => [m.entry.label, m.how])).toEqual([
      ["का", "exact"],
      ["काम", "prefix"],
    ])
    expect(searchEntries("कि", entries).map((m) => m.entry.label)).toEqual(["कि"])
  })

  it("finds Arabic and Hebrew labels written with vowel marks from a query without them", () => {
    expect(searchEntries("كتب", [{ label: "كَتَبَ" }]).map((m) => m.how)).toEqual(["exact"])
    expect(searchEntries("שלום", [{ label: "שָׁלוֹם" }]).map((m) => m.how)).toEqual(["exact"])
  })

  it("reads a mark after an emoji, a digit or a space as a separator", () => {
    expect(searchEntries("❤️ cats", [{ label: "cats" }]).map((m) => m.how)).toEqual(["exact"])
    expect(searchEntries("favourites", [{ label: "❤️ Favourites" }]).map((m) => m.how))
      .toEqual(["exact"])
    expect(searchEntries("1\u0301", [{ label: "1" }]).map((m) => m.how)).toEqual(["exact"])
  })
})

/** The label's runs as `[text, matched]` pairs, so a failure shows them at a glance. */
function runs(query: string, entry: SearchEntry): [string, boolean][] | undefined {
  return matchEntry(query, entry)?.labelParts?.map((part) => [part.text, part.matched])
}

describe("matchEntry labelParts and corrected", () => {
  it("marks the compact prefix across words, never the space between them", () => {
    // Mutation: join the query words with a space before measuring the prefix → `pic` marked.
    const match = matchEntry("date pi", { label: "Date picker" })
    expect(match?.how).toBe("prefix")
    expect(runs("date pi", { label: "Date picker" })).toEqual([
      ["Date", true],
      [" ", false],
      ["pi", true],
      ["cker", false],
    ])
    expect(match).not.toHaveProperty("corrected")
  })

  it("marks the start of each label word a query word starts, in any order", () => {
    // Mutation: mark only the first query word → `picker` stays unmarked.
    expect(matchEntry("picker date", { label: "Date picker" })?.how).toBe("words")
    expect(runs("picker date", { label: "Date picker" })).toEqual([
      ["Date", true],
      [" ", false],
      ["picker", true],
    ])
  })

  it("reads a query in the other layout and marks what it covers", () => {
    // Mutation: set `corrected` only for a typo → no `corrected` for a layout match.
    const match = matchEntry("ujcecke", { label: "ГосУслуги" })
    expect(match?.how).toBe("layout")
    expect(match?.corrected).toBe("госуслу")
    expect(runs("ujcecke", { label: "ГосУслуги" })).toEqual([["ГосУслу", true], ["ги", false]])
  })

  it("keeps й in a query read in the other layout", () => {
    // Mutation: build `corrected` from the folded words → "мои".
    expect(matchEntry("vjq", { label: "Мой" })?.corrected).toBe("мой")
  })

  it("puts the label word a typo nearly matched into corrected and marks it whole", () => {
    // Mutation: mark only as many letters as the typo word has → `Combobo` and `x` split.
    const match = matchEntry("combobx", { label: "Combobox" })
    expect(match?.how).toBe("typo")
    expect(match?.corrected).toBe("combobox")
    expect(runs("combobx", { label: "Combobox" })).toEqual([["Combobox", true]])
  })

  it("applies both the other layout and a typo fix to the corrected query", () => {
    // Mutation: leave the typo word as read → "toast test".
    const match = matchEntry("ещфые еуые", { label: "Toast tesst" })
    expect(match?.how).toBe("typo")
    expect(match?.corrected).toBe("toast tesst")
  })

  it("keeps the label's original accents in the runs", () => {
    // Mutation: map code points instead of graphemes → a lone accent splits `brûlée` in two.
    expect(runs("creme", { label: "Crème brûlée" })).toEqual([
      ["Crème", true],
      [" brûlée", false],
    ])
    expect(runs("brule", { label: "Crème brûlée" })).toEqual([
      ["Crème ", false],
      ["brûlé", true],
      ["e", false],
    ])
  })

  it("maps a camel-case word back to its letters in the label", () => {
    // Mutation: drop the space between camel-case words → nothing is marked.
    expect(runs("pick", { label: "DatePicker" })).toEqual([
      ["Date", false],
      ["Pick", true],
      ["er", false],
    ])
  })

  it("marks the whole label word for a transliterated match", () => {
    // Mutation: mark transliterated words by their Latin letter count → `ГосУсл` and `уги` split.
    const match = matchEntry("gosusl", { label: "ГосУслуги жалоба" })
    expect(match?.how).toBe("translit")
    expect(match).not.toHaveProperty("corrected")
    expect(runs("gosusl", { label: "ГосУслуги жалоба" })).toEqual([
      ["ГосУслуги", true],
      [" жалоба", false],
    ])
    expect(matchEntry("gosuslugi", { label: "ГосУслуги" })?.how).toBe("translit")
    expect(runs("gosuslugi", { label: "ГосУслуги" })).toEqual([["ГосУслуги", true]])
  })

  it("marks the letters of a Latin label a Cyrillic query covers", () => {
    // Mutation: mark every transliterated match whole → `Gosuslugi` is marked.
    expect(runs("гос", { label: "Gosuslugi" })).toEqual([["Gos", true], ["uslugi", false]])
  })

  it("leaves out labelParts when an alias matched", () => {
    // Mutation: map the label for any name → an alias match carries labelParts.
    const match = matchEntry("calendar", { label: "Date picker", aliases: ["calendar"] })
    expect(match?.how).toBe("alias")
    expect(match).not.toHaveProperty("labelParts")
  })

  it("corrects a typo against the alias it nearly matched", () => {
    // Mutation: return before setting `corrected` when an alias matched → no `corrected`.
    expect(matchEntry("calendr", { label: "Date picker", aliases: ["calendar"] })?.corrected)
      .toBe("calendar")
  })

  it("gives the matches of an empty query no labelParts", () => {
    // Mutation: give every entry one unmatched run on an empty query → labelParts present.
    expect(matchEntry("", { label: "Toast" })).toEqual({ how: "prefix", score: 0 })
    expect(searchEntries(" ", [{ label: "Toast" }])[0]).not.toHaveProperty("labelParts")
  })

  it("splits every label into runs that join back to it exactly", () => {
    // Mutation: start a new run for every grapheme → two neighbours share `matched`.
    const labels = [
      "❤️ Favourites",
      "C++ compiler",
      "काम करो",
      "ГосУслуги",
      "Crème brûlée",
      "👩‍👩‍👧 Family",
      "iPhone XR",
      "ΟΔΟΣ οδός",
      "İstanbul",
      "",
      "a",
    ]
    const queries = ["c", "fav", "का", "gos", "creme b", "family", "phone", "οδος", "ist", "x"]
    let described = 0
    for (const label of labels) {
      for (const query of queries) {
        const parts = matchEntry(query, { label })?.labelParts
        if (!parts) continue
        described++
        expect(parts.map((part) => part.text).join("")).toBe(label)
        for (const [i, part] of parts.entries()) {
          expect(part.text).not.toBe("")
          if (i > 0) expect(part.matched).not.toBe(parts[i - 1].matched)
        }
        expect(parts.some((part) => part.matched)).toBe(true)
      }
    }
    expect(described).toBeGreaterThan(10)
  })
})

describe("searchEntries labelParts and corrected", () => {
  it("returns the same labelParts and corrected as matchEntry", () => {
    // Mutation: drop the extra members when copying a match into a result.
    for (const query of ["date pi", "combobx", "ujcecke", "calendar", "gosuslugi"]) {
      for (const result of searchEntries(query, entries)) {
        expect(result).toEqual({ entry: result.entry, ...matchEntry(query, result.entry) })
      }
    }
    expect(searchEntries("combobx", entries)[0].corrected).toBe("combobox")
  })

  it("explains a 16-word query against a 10 000-character label quickly", () => {
    // Mutation: map the label again for every label word instead of once → seconds per match.
    const label = "abcdefghij ".repeat(910).slice(0, 10_000)
    const started = performance.now()
    for (const query of ["abcdefghij ".repeat(16), "abcdefghjj ".repeat(16)]) {
      const match = matchEntry(query, { label })
      expect(match?.labelParts?.map((part) => part.text).join("")).toBe(label)
    }
    expect(performance.now() - started).toBeLessThan(1_000)
  })
})

describe("swapLayout", () => {
  it("reads QWERTY keys as the ЙЦУКЕН text meant", () => {
    expect(swapLayout("ujceckeub")).toBe("госуслуги")
  })

  it("reads ЙЦУКЕН keys as the QWERTY text meant", () => {
    expect(swapLayout("госуслуги")).toBe("ujceckeub")
  })

  it("leaves digits and spaces on no swapped key as they are", () => {
    expect(swapLayout("2 ujceckeub 24")).toBe("2 госуслуги 24")
  })
})

describe("cyrillicToLatin", () => {
  it("spells folded Cyrillic in Latin letters", () => {
    expect(cyrillicToLatin(fold("ГосУслуги"))).toBe("gosuslugi")
  })

  it("spells one letter as several and drops the soft and hard signs", () => {
    expect(cyrillicToLatin("щука жизнь объезд")).toBe("shchuka zhizn obezd")
  })

  it("passes Latin letters and digits through unchanged", () => {
    expect(cyrillicToLatin("gosuslugi 2024")).toBe("gosuslugi 2024")
  })

  it("leaves the Serbian and Macedonian letters, which only asciiSlug spells", () => {
    expect(cyrillicToLatin("ђак јеж љубав њива ћерка џеп ѕвезда")).toBe(
      "ђak јezh љubav њiva ћerka џep ѕvezda",
    )
  })

  it("passes unfolded й and ё through unchanged", () => {
    expect(cyrillicToLatin("йод ёж")).toBe("йod ёzh")
  })
})
