import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"

import { createIndex, loadIndex, type SearchEntry, type TextPart } from "./mod.ts"

const gosuslugi = { label: "ГосУслуги", detail: "Портал госуслуг", href: "/gosuslugi" }
const darkTheme = { label: "Тёмная тема", aliases: ["dark mode", "night theme"], href: "/theme" }
const entries: SearchEntry[] = [
  { label: "Combobox", href: "/combobox" },
  gosuslugi,
  darkTheme,
  { label: "Passport renewal", text: "Bring your old passport and a photo.", href: "/passport" },
]
const index = createIndex(entries)

/** The labels of the hits for `query`, best first. */
function labels(query: string): string[] {
  return index.search(query).hits.map((hit) => hit.entry.label)
}

/** Only the marked words of `parts`. */
function marked(parts: TextPart[] | undefined): string[] {
  return (parts ?? []).filter((part) => part.match).map((part) => part.text)
}

describe("search finds the cases of the issue's spike", () => {
  const cases: [query: string, label: string, correction?: string][] = [
    ["gosuslugi", "ГосУслуги"],
    ["госуслуги", "ГосУслуги"],
    ["gosuslugy", "ГосУслуги"],
    ["Gosuslugi", "ГосУслуги"],
    ["госуслу", "ГосУслуги"],
    ["ujcecke", "ГосУслуги", "layout"],
    ["темная", "Тёмная тема"],
    ["dark", "Тёмная тема"],
  ]
  for (const [query, label, correction] of cases) {
    it(`"${query}" finds ${label}${correction ? ` through the ${correction} pass` : ""}`, () => {
      const results = index.search(query)
      expect(results.hits.map((hit) => hit.entry.label)).toEqual([label])
      expect(results.correction).toBe(correction)
    })
  }
})

describe("search folds every spelling into one, so the first pass finds it", () => {
  const words = createIndex([{ label: "Хабаровск" }, { label: "Йога" }, { label: "Café" }])
  /** The labels found as typed; a typo or layout pass answering would fail the test. */
  const asTyped = (query: string) => {
    const results = words.search(query)
    expect(results.correction).toBeUndefined()
    return results.hits.map((hit) => hit.entry.label)
  }

  it("reads kh as h, so Khabarovsk and Habarovsk both find Хабаровск", () => {
    expect(asTyped("khabarovsk")).toEqual(["Хабаровск"])
    expect(asTyped("habarovsk")).toEqual(["Хабаровск"])
  })

  it("reads y and j as i, so yoga and joga find Йога", () => {
    expect(asTyped("yoga")).toEqual(["Йога"])
    expect(asTyped("joga")).toEqual(["Йога"])
  })

  it("drops accents, so cafe finds Café", () => {
    expect(asTyped("cafe")).toEqual(["Café"])
  })
})

describe("search passes", () => {
  it("every word of the query must match, each as a word prefix", () => {
    const rooms = createIndex([{ label: "Dark theme" }, { label: "Dark room" }, { label: "Room" }])
    expect(rooms.search("dar roo").hits.map((hit) => hit.entry.label)).toEqual(["Dark room"])
  })

  it("a query that matches as typed runs neither the layout nor the typo pass", () => {
    const words = createIndex([{ label: "Dork" }, { label: "Dark" }, { label: "вфкл" }])
    const results = words.search("dark")
    expect(results.hits.map((hit) => hit.entry.label)).toEqual(["Dark"])
    expect(results.correction).toBeUndefined()
  })

  it("layout pass runs before typo pass", () => {
    // "ujceckeub" is ГосУслуги typed on QWERTY keys, and one edit away from "ujceckeuz".
    const words = createIndex([{ label: "ujceckeuz" }, gosuslugi])
    const results = words.search("ujceckeub")
    expect(results.hits.map((hit) => hit.entry.label)).toEqual(["ГосУслуги"])
    expect(results.correction).toBe("layout")
  })

  it("typo pass allows one edit in words of four letters or more", () => {
    expect(index.search("pasport").correction).toBe("typo")
    expect(labels("pasport")).toEqual(["Passport renewal"])
    expect(labels("pasprt")).toEqual([])
  })

  it("typo pass keeps words of three letters exact", () => {
    const pets = createIndex([{ label: "Cat" }, { label: "Cart" }])
    expect(pets.search("cot").hits).toEqual([])
    expect(pets.search("crt").hits).toEqual([])
  })

  it("an empty query or one without letters finds nothing", () => {
    expect(index.search("").hits).toEqual([])
    expect(index.search(" ,. ").hits).toEqual([])
  })
})

describe("search ranks the exact spelling above a folded one", () => {
  const foods = [{ label: "Yam recipes" }, { label: "Jam recipes" }]

  it("jam ranks Jam recipes above Yam recipes, whatever the input order", () => {
    expect(createIndex(foods).search("jam").hits.map((hit) => hit.entry.label))
      .toEqual(["Jam recipes", "Yam recipes"])
    expect(createIndex(foods.toReversed()).search("jam").hits.map((hit) => hit.entry.label))
      .toEqual(["Jam recipes", "Yam recipes"])
  })

  it("yam ranks Yam recipes first and still finds Jam recipes", () => {
    expect(createIndex(foods.toReversed()).search("yam").hits.map((hit) => hit.entry.label))
      .toEqual(["Yam recipes", "Jam recipes"])
  })

  it("limit keeps the exact spelling as the best hit", () => {
    expect(createIndex(foods).search("jam", { limit: 1 }).hits.map((hit) => hit.entry.label))
      .toEqual(["Jam recipes"])
  })

  it("leaves the score of a hit matching only after folding as MiniSearch gave it", () => {
    const [jam, yam] = createIndex(foods.toReversed()).search("jam").hits
    expect(jam.score).toBeCloseTo(yam.score * 1.25)
  })

  it("compares a hyphenated entry word joined, so ejam ranks E-jam above E-yam", () => {
    const pair = createIndex([{ label: "E-yam" }, { label: "E-jam" }])
    expect(pair.search("ejam").hits.map((hit) => hit.entry.label)).toEqual(["E-jam", "E-yam"])
  })

  it("compares a hyphenated query word by its parts, so jam-pot ranks Jam pot first", () => {
    const pair = createIndex([{ label: "Yam pot" }, { label: "Jam pot" }])
    expect(pair.search("jam-pot").hits.map((hit) => hit.entry.label)).toEqual([
      "Jam pot",
      "Yam pot",
    ])
  })

  it("every limit returns the first hits of the unlimited list", () => {
    const menu = createIndex([
      { label: "Yam" },
      { label: "Jam recipes" },
      { label: "Jam recipes for winter" },
      { label: "Yam soup" },
    ])
    const all = menu.search("jam").hits.map((hit) => hit.entry.label)
    // "Jam recipes for winter" scores below "Yam soup" until its spelling lifts it above.
    expect(all).toEqual(["Jam recipes", "Yam", "Jam recipes for winter", "Yam soup"])
    for (let limit = 0; limit <= all.length; limit++) {
      expect(menu.search("jam", { limit }).hits.map((hit) => hit.entry.label))
        .toEqual(all.slice(0, limit))
    }
  })

  it("ten tied hits keep the late exact match first and insertion order after a typo", () => {
    const tied = createIndex(Array.from({ length: 32 }, (_, order) => ({
      order,
      label: order === 31 ? "The Settings" : "The Settyngs",
    })))
    for (
      const [query, correction, expected] of [
        ["the settings", undefined, [31, 0, 1, 2, 3, 4, 5, 6, 7, 8]],
        ["the settigns", "typo", [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]],
      ] as const
    ) {
      const limited = tied.search(query, { limit: 10 })
      expect(limited.correction).toBe(correction)
      expect(limited.hits.map((hit) => hit.entry.order)).toEqual(expected)
      expect(limited.hits).toEqual(tied.search(query).hits.slice(0, 10))
    }
  })

  it("a query word found only inside a word is not the exact spelling", () => {
    const score = (query: string) =>
      createIndex([{ label: "Yam sajam" }]).search(query).hits[0].score
    expect(score("yam")).toBeCloseTo(score("jam") * 1.25)
  })

  it("an exact prefix counts as the exact spelling", () => {
    expect(createIndex(foods).search("ja rec").hits.map((hit) => hit.entry.label))
      .toEqual(["Jam recipes", "Yam recipes"])
  })

  it("ranks an entry matching more query words as spelled above one matching fewer", () => {
    const pairs = createIndex([{ label: "Yam jelly" }, { label: "Jam jelly" }])
    expect(pairs.search("jam yelly").hits.map((hit) => hit.entry.label))
      .toEqual(["Jam jelly", "Yam jelly"])
  })
})

describe("search typo pass counts two swapped neighbouring letters as one edit", () => {
  const settings = createIndex([
    { label: "Settings" },
    { label: "Dark room" },
    { label: "Dark theme" },
    { label: "Room service" },
    { label: "Cat" },
  ])
  const found = (query: string) => settings.search(query).hits.map((hit) => hit.entry.label)

  it("settigns finds Settings through the typo pass", () => {
    expect(settings.search("settigns").correction).toBe("typo")
    expect(found("settigns")).toEqual(["Settings"])
  })

  it("finds a swap at the start of a word and in each word of the query", () => {
    expect(found("esttings")).toEqual(["Settings"])
    expect(found("drak romo")).toEqual(["Dark room"])
  })

  it("still needs every word of the query to match", () => {
    expect(found("drak romo")).toEqual(["Dark room"])
  })

  it("leaves out a query word that folds to nothing", () => {
    expect(found("setings ь")).toEqual(["Settings"])
  })

  it("does not allow a swap and another edit in one word", () => {
    expect(found("setigns")).toEqual([])
  })

  it("keeps words of three letters exact", () => {
    expect(found("cta")).toEqual([])
  })

  it("tries swaps in a word of 32 letters, and none in a longer one", () => {
    const head = "a".repeat(29)
    expect(createIndex([{ label: `${head}bcd` }]).search(`${head}bdc`).hits).toHaveLength(1)
    expect(createIndex([{ label: `${head}bcde` }]).search(`${head}bdce`).hits).toEqual([])
  })
})

describe("search reads a hyphenated word as one word too", () => {
  const hyphenated = { label: "E-mail notifications", aliases: ["E-post"], href: "/a" }
  const joined = { label: "Email notifications", href: "/b" }
  const mail = createIndex([hyphenated, joined, { label: "Wi‑Fi", href: "/c" }])
  const hrefs = (query: string) => mail.search(query).hits.map((hit) => hit.entry.href)

  it("email finds E-mail notifications, and e-mail finds Email notifications, as typed", () => {
    expect(hrefs("email").sort()).toEqual(["/a", "/b"])
    expect(hrefs("e-mail").sort()).toEqual(["/a", "/b"])
    expect(mail.search("email").correction).toBeUndefined()
    expect(mail.search("e-mail").correction).toBeUndefined()
  })

  it("each part of a hyphenated word still finds it", () => {
    expect(hrefs("mail")).toEqual(["/a"])
  })

  it("a hyphenated query word finds its parts written apart, as typed", () => {
    const apart = createIndex([{ label: "Sign up" }, { label: "E mail settings" }])
    expect(apart.search("sign-up").hits.map((hit) => hit.entry.label)).toEqual(["Sign up"])
    const results = apart.search("e-mail")
    expect(results.hits.map((hit) => hit.entry.label)).toEqual(["E mail settings"])
    expect(results.correction).toBeUndefined()
  })

  it("a hyphenated query word with a typo finds its parts written apart", () => {
    const apart = createIndex([{ label: "Sign up" }])
    expect(apart.search("sing-up").hits.map((hit) => hit.entry.label)).toEqual(["Sign up"])
  })

  it("reads a non-breaking hyphen as a hyphen", () => {
    expect(hrefs("wifi")).toEqual(["/c"])
    expect(hrefs("wi-fi")).toEqual(["/c"])
  })

  it("marks the whole hyphenated word when the query matched it as one word", () => {
    const hit = mail.search("email").hits.find((hit) => hit.entry.href === "/a")
    expect(marked(hit?.labelParts)).toEqual(["E-mail"])
    expect(hit?.labelParts.map((part) => part.text).join("")).toBe("E-mail notifications")
  })

  it("marks only the part a query word matched", () => {
    expect(createIndex([{ label: "Your e-mail" }]).search("mail").hits[0].labelParts).toEqual([
      { text: "Your e-", match: false },
      { text: "mail", match: true },
    ])
  })

  it("names a hyphenated alias that matched as one word", () => {
    expect(mail.search("epost").hits[0].alias).toBe("E-post")
  })

  it("the snippet marks a hyphenated body word the query matched as one word", () => {
    const body = createIndex([{ label: "Help", text: "Turn on E-mail alerts here." }])
    expect(marked(body.search("email").hits[0].snippet)).toEqual(["E-mail"])
  })
})

describe("search ranking", () => {
  it("weighs aliases and label over keywords over detail over text", () => {
    const fields = createIndex([
      { label: "Text", text: "beacon one two" },
      { label: "Detail", detail: "beacon one two" },
      { label: "Keywords", keywords: ["beacon", "one", "two"] },
      { label: "Alias", aliases: ["beacon one two"] },
      { label: "beacon one two" },
    ])
    const order = fields.search("beacon").hits.map((hit) => hit.entry.label)
    expect(order.slice(0, 2).sort()).toEqual(["Alias", "beacon one two"])
    expect(order.slice(2)).toEqual(["Keywords", "Detail", "Text"])
  })

  it("equal scores keep the order the entries were passed in", () => {
    const twins = [{ label: "Settings", href: "/a" }, { label: "Settings", href: "/b" }]
    expect(createIndex(twins).search("set").hits.map((hit) => hit.entry.href)).toEqual(["/a", "/b"])
    expect(createIndex(twins.toReversed()).search("set").hits.map((hit) => hit.entry.href))
      .toEqual(["/b", "/a"])
  })

  it("limit returns only the best hits", () => {
    const many = createIndex([{ label: "Note one" }, { label: "Note" }, { label: "Note two" }])
    expect(many.search("note", { limit: 1 }).hits.map((hit) => hit.entry.label)).toEqual(["Note"])
  })

  it("limit 0 returns no hits", () => {
    expect(index.search("dark", { limit: 0 }).hits).toEqual([])
  })

  it("refuses a negative or fractional limit with a RangeError", () => {
    for (const limit of [-1, 1.5, NaN]) {
      expect(() => index.search("dark", { limit })).toThrow(RangeError)
    }
  })

  it("returns the entry the caller passed, with its group, href and id", () => {
    const entry = { label: "Billing", group: "Settings", href: "/billing", id: "billing" }
    expect(createIndex([entry]).search("bill").hits[0].entry).toBe(entry)
  })
})

describe("search marks what matched", () => {
  it("returns the first alias that matched", () => {
    expect(index.search("night").hits[0].alias).toBe("night theme")
    expect(index.search("mode").hits[0].alias).toBe("dark mode")
  })

  it("returns no alias when only the label matched", () => {
    expect(index.search("тема").hits[0].alias).toBeUndefined()
  })

  it("returns no alias when the matched word sits in the label too", () => {
    const themed = createIndex([{ label: "Dark theme", aliases: ["dark mode"] }])
    expect(themed.search("dark").hits[0].alias).toBeUndefined()
    expect(themed.search("dark mode").hits[0].alias).toBe("dark mode")
  })

  it("labelParts marks whole Hindi and Thai words, combining marks included", () => {
    const labelled = createIndex([{ label: "हिन्दी भाषा" }, { label: "การตั้งค่า บัญชี" }])
    expect(labelled.search("हिन्दी").hits[0].labelParts).toEqual([
      { text: "हिन्दी", match: true },
      { text: " भाषा", match: false },
    ])
    expect(labelled.search("บัญชี").hits[0].labelParts).toEqual([
      { text: "การตั้งค่า ", match: false },
      { text: "บัญชี", match: true },
    ])
  })

  it("labelParts marks exactly the matched Latin words", () => {
    const labelled = createIndex([{ label: "Dark theme, settings" }])
    expect(labelled.search("sett dar").hits[0].labelParts).toEqual([
      { text: "Dark", match: true },
      { text: " theme, ", match: false },
      { text: "settings", match: true },
    ])
  })

  it("labelParts marks exactly the matched Cyrillic words, typed in Latin too", () => {
    const labelled = createIndex([{ label: "Тёмная тема оформления" }])
    expect(labelled.search("oformlen temnaya").hits[0].labelParts).toEqual([
      { text: "Тёмная", match: true },
      { text: " тема ", match: false },
      { text: "оформления", match: true },
    ])
  })

  it("detailParts marks exactly the matched words, Latin and Cyrillic", () => {
    const detailed = createIndex([{ label: "Help", detail: "Портал госуслуг and passports" }])
    expect(marked(detailed.search("gosuslug pass").hits[0].detailParts))
      .toEqual(["госуслуг", "passports"])
    expect(createIndex([{ label: "Help" }]).search("help").hits[0].detailParts).toEqual([])
  })

  it("the snippet is about 90 characters around the first body hit, cut at spaces", () => {
    const filler = "lorem ipsum dolor sit amet ".repeat(8)
    const body = `${filler}Renew your passport at the office.\n\n${filler}Another passport here.`
    const hit = createIndex([{ label: "Help", text: body }]).search("passport").hits[0]
    const snippet = hit.snippet!.map((part) => part.text).join("")
    expect(marked(hit.snippet)).toEqual(["passport"])
    expect(snippet).toMatch(/^…(\w+ )+Renew your passport at the office\. lorem( \w+)+…$/)
    expect(snippet.length).toBeLessThanOrEqual(92)
    expect(snippet.length).toBeGreaterThan(70)
  })

  it("the snippet marks Cyrillic words and keeps a short body whole", () => {
    const hit = createIndex([{ label: "Help", text: "Войдите на Госуслуги с паролем." }])
      .search("gosuslugi").hits[0]
    expect(hit.snippet).toEqual([
      { text: "Войдите на ", match: false },
      { text: "Госуслуги", match: true },
      { text: " с паролем.", match: false },
    ])
  })

  it("has no snippet when the body did not match", () => {
    expect(index.search("renewal").hits[0].snippet).toBeUndefined()
  })
})

describe("a serialised index", () => {
  it("loads from its JSON text and answers like the index it came from", () => {
    const loaded = loadIndex(JSON.stringify(index))
    for (const query of ["gosuslugy", "ujcecke", "pasport", "dark"]) {
      expect(loaded.search(query)).toEqual(index.search(query))
    }
  })

  it("loads from the parsed object", () => {
    const loaded = loadIndex(JSON.parse(JSON.stringify(index)))
    expect(loaded.search("dark").hits[0].entry).toEqual(darkTheme)
  })

  it("refuses data that is not a serialised index", () => {
    expect(() => loadIndex("{}")).toThrow("Not a serialised search index")
    expect(() => loadIndex("null")).toThrow("Not a serialised search index")
  })

  it("refuses an index whose entries do not match its document count", () => {
    const { index: built } = index.toJSON()
    expect(() => loadIndex({ entries: [], index: built })).toThrow(
      "Not a serialised search index: 0 entries for 4 indexed documents",
    )
    expect(() => loadIndex({ entries: [...entries, { label: "Extra" }], index: built })).toThrow(
      "5 entries for 4 indexed documents",
    )
  })

  it("refuses an entry without a label", () => {
    const { index: built } = index.toJSON()
    const broken = [entries[0], {} as SearchEntry, entries[2], entries[3]]
    expect(() => loadIndex({ entries: broken, index: built })).toThrow("entry 1 has no label")
  })
})

describe("createIndex", () => {
  it("refuses an entry without a label", () => {
    expect(() => createIndex([{ label: "Ok" }, {} as SearchEntry])).toThrow("entry 1 has no label")
  })
})

/** A seeded generator, so every run indexes and queries the same words. */
function random(seed: number): () => number {
  return () => (seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32
}

/**
 * How many times slower the search answers than a plain lowercase scan of the same entries for
 * the same queries, both at the 95th percentile. Each round times the scan and the search back
 * to back, so a busy moment on a loaded CI machine slows both, and each keeps its best of five
 * rounds. The ratio, not milliseconds, stays steady across machines while a slow engine fails.
 */
function slowdown(count: number): number {
  const next = random(count)
  const syllables = "ka lo mi ser ta von dra pel ni gu ros te bal fi mun zo kre ast ul ve".split(
    " ",
  )
  const vocabulary = Array.from(
    { length: 3000 },
    () =>
      Array.from(
        { length: 2 + Math.floor(next() * 3) },
        () => syllables[Math.floor(next() * syllables.length)],
      ).join(""),
  )
  const word = () => vocabulary[Math.floor(next() * vocabulary.length)]
  const words = (n: number) => Array.from({ length: n }, word).join(" ")
  const generated = Array.from({ length: count }, (_, i) => ({
    label: words(3),
    aliases: [words(2)],
    keywords: [word(), word()],
    detail: words(8),
    text: words(150),
    href: `/page/${i}`,
  }))
  const built = createIndex(generated)
  const scanned = generated.map((entry) =>
    [entry.label, ...entry.aliases, ...entry.keywords, entry.detail, entry.text].join(` `)
  )
  // Prefixes, two words, typos and whole words, as a person types them.
  const queries = Array.from({ length: 200 }, (_, i) => {
    const typed = word()
    return [typed.slice(0, 3), `${typed} ${word().slice(0, 4)}`, `${typed.slice(0, -1)}q`, typed][
      i % 4
    ]
  })
  /** The 95th-percentile time of `run` over the queries. */
  const p95 = (run: (query: string) => unknown) => {
    const times = queries.map((query) => {
      const start = performance.now()
      run(query)
      return performance.now() - start
    }).sort((a, b) => a - b)
    return times[Math.floor(times.length * 0.95)]
  }
  let scan = Infinity
  let search = Infinity
  for (let round = 0; round < 5; round++) {
    scan = Math.min(
      scan,
      p95((query) => scanned.filter((text) => text.toLowerCase().includes(query.toLowerCase()))),
    )
    search = Math.min(search, p95((query) => built.search(query, { limit: 20 })))
  }
  return search / scan
}

describe("search speed, 150-word bodies, 20 hits drawn", () => {
  it("300 entries answer within 15x a plain scan of them at the 95th percentile", () => {
    expect(slowdown(300)).toBeLessThan(15)
  })

  it("2,000 entries answer within 7x a plain scan of them at the 95th percentile", () => {
    expect(slowdown(2000)).toBeLessThan(7)
  })
})

describe("search with marks: false skips marking and keeps the rest", () => {
  const passes: [pass: string, query: string][] = [
    ["prefix", "dark"],
    ["layout", "ujcecke"],
    ["typo", "pasport"],
  ]
  for (const [pass, query] of passes) {
    it(`the ${pass} pass finds the same entries, unmarked`, () => {
      const marked = index.search(query)
      const plain = index.search(query, { marks: false })
      expect(plain.hits.length).toBeGreaterThan(0)
      expect(new Set(plain.hits.map((hit) => hit.entry))).toEqual(
        new Set(marked.hits.map((hit) => hit.entry)),
      )
      expect(plain.correction).toBe(marked.correction)
      for (const hit of plain.hits) {
        expect(hit.labelParts).toEqual([])
        expect(hit.detailParts).toEqual([])
        expect(hit.snippet).toBeUndefined()
        expect(hit.alias).toBeUndefined()
      }
    })
  }

  it("the default still marks", () => {
    expect(marked(index.search("dark").hits[0].labelParts)).toEqual([])
    expect(index.search("dark").hits[0].alias).toBe("dark mode")
    expect(marked(index.search("passport").hits[0].labelParts)).toEqual(["Passport"])
  })

  it("limit keeps at most that many hits", () => {
    const many = createIndex([{ label: "Note one" }, { label: "Note" }, { label: "Note two" }])
    expect(many.search("note", { marks: false }).hits.length).toBe(3)
    expect(many.search("note", { marks: false, limit: 2 }).hits.length).toBe(2)
    expect(many.search("note", { marks: false, limit: 0 }).hits).toEqual([])
  })

  it("refuses a negative or fractional limit with a RangeError", () => {
    for (const limit of [-1, 1.5, NaN]) {
      expect(() => index.search("dark", { marks: false, limit })).toThrow(RangeError)
    }
  })

  it("an empty query finds nothing", () => {
    expect(index.search("", { marks: false }).hits).toEqual([])
    expect(index.search("   ", { marks: false }).hits).toEqual([])
  })
})
