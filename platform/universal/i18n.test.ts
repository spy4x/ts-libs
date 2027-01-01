import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"
import { withProperties } from "../../infra/testing/+lib.ts"

import {
  automaticLocale,
  type CatalogPair,
  createTranslator,
  createTranslatorCache,
  negotiateLanguage,
  parseAcceptLanguage,
  pseudoLocalize,
  textDirection,
  type Translator,
} from "./i18n.ts"

/** Shaped like a JSON import: plain `string` values, no literal types. */
const en = {
  "notes.empty": "No notes yet",
  "notes.count": { one: "{count} note", other: "{count} notes" },
  "notes.by": "Written by {name}",
  "signup.terms": "I agree to the <terms>Terms</terms> as {name}.",
}

const ru = {
  "notes.empty": "Заметок пока нет",
  "notes.count": {
    one: "{count} заметка",
    few: "{count} заметки",
    many: "{count} заметок",
    other: "{count} заметки",
  },
}

const ar = {
  "notes.count": {
    zero: "لا ملاحظات",
    one: "ملاحظة واحدة",
    two: "ملاحظتان",
    few: "{count} ملاحظات",
    many: "{count} ملاحظة",
    other: "{count} ملاحظة.",
  },
}

function translator(
  language: string,
  translation?: CatalogPair["translation"],
  numberLocale?: string,
) {
  const missing: string[] = []
  const translate = createTranslator<keyof typeof en>({
    language,
    numberLocale,
    catalogs: [{ source: en, translation }],
    onMissing: (key, lang) => missing.push(`${lang}:${key}`),
  })
  return { ...translate, missing }
}

/** Run `body` and list the locale of every `Intl.PluralRules` and `Intl.NumberFormat` it built. */
function countIntl(body: () => void): { plural: string[]; number: string[] } {
  const made = { plural: [] as string[], number: [] as string[] }
  const { PluralRules, NumberFormat } = Intl
  const intl = Intl as { PluralRules: unknown; NumberFormat: unknown }
  intl.PluralRules = class extends PluralRules {
    constructor(locales?: string, options?: Intl.PluralRulesOptions) {
      super(locales, options)
      made.plural.push(String(locales))
    }
  }
  intl.NumberFormat = class extends NumberFormat {
    constructor(locales?: string, options?: Intl.NumberFormatOptions) {
      super(locales, options)
      made.number.push(String(locales))
    }
  }
  try {
    body()
  } finally {
    intl.PluralRules = PluralRules
    intl.NumberFormat = NumberFormat
  }
  return made
}

describe("createTranslator", () => {
  it("returns English text and English plurals with grouped numbers", () => {
    const { t, missing } = translator("en")
    expect(t("notes.empty")).toBe("No notes yet")
    expect(t("notes.count", { count: 1 })).toBe("1 note")
    expect(t("notes.count", { count: 1234 })).toBe("1,234 notes")
    expect(missing).toEqual([])
  })

  it("picks Russian one, few and many forms", () => {
    const { t } = translator("ru", ru)
    expect(t("notes.count", { count: 1 })).toBe("1 заметка")
    expect(t("notes.count", { count: 3 })).toBe("3 заметки")
    expect(t("notes.count", { count: 5 })).toBe("5 заметок")
    expect(t("notes.count", { count: 21 })).toBe("21 заметка")
  })

  it("picks all six Arabic plural forms", () => {
    // Latin digits: whether `ar` alone formats with Arabic-Indic digits depends on the ICU version.
    const { t } = translator("ar", ar, "ar-u-nu-latn")
    expect([0, 1, 2, 3, 11, 100].map((count) => t("notes.count", { count }))).toEqual([
      "لا ملاحظات",
      "ملاحظة واحدة",
      "ملاحظتان",
      "\u20683\u2069 ملاحظات",
      "\u206811\u2069 ملاحظة",
      "\u2068100\u2069 ملاحظة.",
    ])
  })

  it("uses the many form in Spanish and Brazilian Portuguese for a million", () => {
    const many = { one: "{count} nota", many: "{count} de notas", other: "{count} notas" }
    const es = translator("es", { "notes.count": many })
    const pt = translator("pt-BR", { "notes.count": many })
    expect(es.t("notes.count", { count: 1_000_000 })).toBe("1.000.000 de notas")
    expect(pt.t("notes.count", { count: 1_000_000 })).toBe("1.000.000 de notas")
    expect(es.t("notes.count", { count: 2 })).toBe("2 notas")
  })

  it("falls back to the other form when the catalog lacks the chosen one", () => {
    const { t } = translator("ru", {
      "notes.count": { one: "{count} заметка", other: "{count} шт." },
    })
    expect(t("notes.count", { count: 5 })).toBe("5 шт.")
  })

  it("formats numbers for the region format and plurals for the language", () => {
    const de = { "notes.count": { one: "{count} Notiz", other: "{count} Notizen" } }
    expect(translator("de", de).t("notes.count", { count: 1234 })).toBe("1.234 Notizen")
    expect(translator("de", de, "en-US").t("notes.count", { count: 1234 })).toBe("1,234 Notizen")
  })

  it("falls back to English and reports a key the translation lacks", () => {
    const { t, missing } = translator("de", { "notes.empty": "Noch keine Notizen" })
    expect(t("notes.by", { name: "Ana" })).toBe("Written by Ana")
    expect(missing).toEqual(["de:notes.by"])
  })

  it("falls back to English for an empty translation", () => {
    const { t, missing } = translator("de", { "notes.empty": "" })
    expect(t("notes.empty")).toBe("No notes yet")
    expect(missing).toEqual(["de:notes.empty"])
  })

  it("falls back to English for a plural translation with an empty form", () => {
    const { t, missing } = translator("ru", { "notes.count": { ...ru["notes.count"], many: "" } })
    expect(t("notes.count", { count: 5 })).toBe("5 notes")
    expect(missing).toEqual(["ru:notes.count"])
  })

  it("falls back to English for a plural translation with no forms", () => {
    const { t, missing } = translator("ru", { "notes.count": {} })
    expect(t("notes.count", { count: 5 })).toBe("5 notes")
    expect(missing).toEqual(["ru:notes.count"])
  })

  it("builds one plural rule and one number format for a locale in any letter case", () => {
    const made = countIntl(() => {
      translator("it-CH").t("notes.count", { count: 2 })
      translator("it-ch").t("notes.count", { count: 2 })
      translator("IT-ch").t("notes.count", { count: 2 })
    })
    expect(made).toEqual({ plural: ["it-CH"], number: ["it-CH"] })
  })

  it("reuses both formatters with the original locale when canonicalization throws", () => {
    const locale = "EN-nz"
    const made = countIntl(() => {
      withProperties(Intl, {
        getCanonicalLocales() {
          throw new RangeError("Cannot canonicalize locale")
        },
      }, () => {
        expect(translator(locale).t("notes.count", { count: 1 })).toBe("1 note")
        expect(translator(locale).t("notes.count", { count: 2 })).toBe("2 notes")
      })
    })
    expect(made).toEqual({ plural: [locale], number: [locale] })
  })

  it("forgets the oldest locale once many locales have been used", () => {
    const locales = Array.from({ length: 100 }, (_, index) => `en-x-cache${index}`)
    const made = countIntl(() => {
      for (const locale of [...locales, locales[0]]) {
        translator(locale).t("notes.count", { count: 2 })
      }
    })
    expect(made.plural).toEqual([...locales, locales[0]])
    expect(made.number).toEqual([...locales, locales[0]])
  })

  it("treats prototype names as unknown keys and unknown values", () => {
    const missing: string[] = []
    const { t } = createTranslator<string>({
      language: "de",
      catalogs: [{
        source: { hi: "Hi {constructor}" },
        translation: { hi: "Hallo {constructor}" },
      }],
      onMissing: (key) => missing.push(key),
    })
    expect(t("constructor")).toBe("constructor")
    expect(t("toString")).toBe("toString")
    expect(t("hi", {})).toBe("Hallo {constructor}")
    expect(missing).toEqual(["constructor", "toString"])
    // English has no translation to miss, so only a key absent from the catalog itself is reported.
    const english = translator("en")
    // @ts-expect-error: not a catalog key.
    expect(english.t("constructor")).toBe("constructor")
    expect(english.missing).toEqual(["en:constructor"])
  })

  it("falls back to the key and reports a key no catalog has", () => {
    const { t, missing } = translator("en")
    // @ts-expect-error: the key type is `keyof typeof en`, so an unknown key does not compile.
    expect(t("notes.nope")).toBe("notes.nope")
    expect(missing).toEqual(["en:notes.nope"])
  })

  it("lets a later catalog override a key of an earlier one", () => {
    const library = { "ui.save": "Save", "ui.cancel": "Cancel" }
    const app = { "ui.save": "Save note" }
    const { t } = createTranslator<"ui.save" | "ui.cancel">({
      language: "en",
      catalogs: [{ source: library }, { source: app }],
    })
    expect(t("ui.save")).toBe("Save note")
    expect(t("ui.cancel")).toBe("Cancel")
  })

  it("leaves a placeholder without a value as it is", () => {
    expect(translator("en").t("notes.by")).toBe("Written by {name}")
    expect(translator("en").t("notes.by", { count: 1 })).toBe("Written by {name}")
  })

  it("drops tag markers from plain text", () => {
    expect(translator("en").t("signup.terms", { name: "Ana" })).toBe(
      "I agree to the Terms as Ana.",
    )
  })

  it("keeps a value that looks like a tag as text in plain text", () => {
    expect(translator("en").t("signup.terms", { name: "<terms>x</terms>" })).toBe(
      "I agree to the Terms as <terms>x</terms>.",
    )
  })

  it("fills a placeholder inside a tag span", () => {
    const { parts } = createTranslator<"link">({
      language: "en",
      catalogs: [{ source: { link: "See <terms>the terms of {name}</terms>" } }],
    })
    expect(parts("link", { name: "Ana" })).toEqual([
      "See ",
      { tag: "terms", text: "the terms of Ana" },
    ])
  })

  it("returns tag spans as parts and never turns a value into a tag", () => {
    const { parts } = translator("en")
    expect(parts("signup.terms", { name: "<terms>x</terms>" })).toEqual([
      "I agree to the ",
      { tag: "terms", text: "Terms" },
      " as <terms>x</terms>.",
    ])
  })

  it("isolates each inserted value in Arabic, in t and parts", () => {
    const source = { by: "Written by {name}, {sum}", link: "See <a>{name}</a> now" }
    const translation = { by: "كتبه {name}، {sum}", link: "انظر <a>{name}</a> الآن" }
    const { t, parts } = createTranslator<keyof typeof source>({
      language: "ar",
      numberLocale: "ar-u-nu-latn",
      catalogs: [{ source, translation }],
    })
    // ICU versions differ on the direction mark before the minus, so `Intl` gives the digits.
    const sum = new Intl.NumberFormat("ar-u-nu-latn").format(-1250)
    expect(t("by", { name: "Weekly report", sum: -1250 })).toBe(
      `كتبه \u2068Weekly report\u2069، \u2068${sum}\u2069`,
    )
    expect(parts("link", { name: "Q3 plan" })).toEqual([
      "انظر ",
      { tag: "a", text: "\u2068Q3 plan\u2069" },
      " الآن",
    ])
  })

  it("wraps a value the caller already isolated only once, in Arabic", () => {
    const { t } = createTranslator<"by">({
      language: "ar",
      catalogs: [{ source: { by: "By {name}" }, translation: { by: "كتبه {name}" } }],
    })
    expect(t("by", { name: "\u2068Team (EU)\u2069" })).toBe("كتبه \u2068Team (EU)\u2069")
    expect(t("by", { name: "\u2068a\u2069b\u2069" })).toBe("كتبه \u2068\u2068a\u2069b\u2069\u2069")
    expect(t("by", { name: "\u2068\u2067a\u2069" })).toBe("كتبه \u2068\u2068\u2067a\u2069\u2069")
  })

  it("leaves inserted values unwrapped in English", () => {
    const { t, parts } = translator("en")
    expect(t("notes.by", { name: "Ana" })).toBe("Written by Ana")
    expect(t("notes.count", { count: -3 })).toBe("-3 notes")
    expect(parts("signup.terms", { name: "Ana" }).at(-1)).toBe(" as Ana.")
  })

  it("picks the Arabic plural from the number when digits are Arabic-Indic", () => {
    const { t } = translator("ar", ar, "ar-u-nu-arab")
    expect(t("notes.count", { count: 0 })).toBe("لا ملاحظات")
    expect(t("notes.count", { count: 3 })).toBe("\u2068٣\u2069 ملاحظات")
    expect(t("notes.count", { count: 11 })).toBe("\u2068١١\u2069 ملاحظة")
  })

  it("gives the text direction of its language", () => {
    expect(translator("ar", ar).dir).toBe("rtl")
    expect(translator("ru", ru).dir).toBe("ltr")
  })

  it("reports whether a catalog source defines a key without calling onMissing", () => {
    const withTranslation = translator("de", { "notes.empty": "Noch keine Notizen" })
    expect(withTranslation.has?.("notes.empty")).toBe(true)
    expect(withTranslation.has?.("notes.by")).toBe(true)
    expect(withTranslation.has?.("notes.nope")).toBe(false)
    expect(withTranslation.missing).toEqual([])

    const withoutTranslation = translator("en")
    expect(withoutTranslation.has?.("notes.empty")).toBe(true)
    expect(withoutTranslation.has?.("notes.nope")).toBe(false)
    expect(withoutTranslation.missing).toEqual([])
  })

  it("reports true when a message text equals its key", () => {
    const missing: string[] = []
    const tr = createTranslator<string>({
      language: "de",
      catalogs: [{ source: { foo: "foo", bar: "bar" }, translation: { foo: "foo" } }],
      onMissing: (key) => missing.push(key),
    })
    expect(tr.has?.("foo")).toBe(true)
    expect(tr.has?.("bar")).toBe(true)
    expect(missing).toEqual([])
  })

  it("reports false for a key present only in translation without calling onMissing", () => {
    const missing: string[] = []
    const tr = createTranslator<string>({
      language: "de",
      catalogs: [{ source: { known: "Known" }, translation: { extra: "Extra" } }],
      onMissing: (key) => missing.push(key),
    })
    expect(tr.has?.("extra")).toBe(false)
    expect(tr.has?.("known")).toBe(true)
    expect(missing).toEqual([])
  })

  it("reports true when a source key has an empty or empty-object translation", () => {
    const missing: string[] = []
    const tr = createTranslator<string>({
      language: "de",
      catalogs: [{
        source: { empty: "Empty", plural: { one: "{count} item", other: "{count} items" } },
        translation: { empty: "", plural: {} },
      }],
      onMissing: (key) => missing.push(key),
    })
    expect(tr.has?.("empty")).toBe(true)
    expect(tr.has?.("plural")).toBe(true)
    expect(missing).toEqual([])
  })

  it("checks all catalogs and returns false for empty catalogs", () => {
    const missing: string[] = []
    const layered = createTranslator<string>({
      language: "en",
      catalogs: [{ source: { "ui.a": "A" } }, { source: { "ui.b": "B" } }],
      onMissing: (key) => missing.push(key),
    })
    expect(layered.has?.("ui.a")).toBe(true)
    expect(layered.has?.("ui.b")).toBe(true)
    expect(layered.has?.("ui.c")).toBe(false)

    const empty = createTranslator<string>({
      language: "en",
      catalogs: [],
      onMissing: (key) => missing.push(key),
    })
    expect(empty.has?.("ui.a")).toBe(false)
    expect(missing).toEqual([])
  })

  it("reports false for prototype property names without calling onMissing", () => {
    const missing: string[] = []
    const tr = createTranslator<string>({
      language: "en",
      catalogs: [{ source: { hi: "Hi" } }],
      onMissing: (key) => missing.push(key),
    })
    expect(tr.has?.("constructor")).toBe(false)
    expect(tr.has?.("toString")).toBe(false)
    expect(tr.has?.("__proto__")).toBe(false)
    expect(missing).toEqual([])
  })

  it("keeps has optional for custom Translator implementations", () => {
    const custom: Translator<"ok"> = {
      language: "en",
      dir: "ltr",
      t: (key) => key,
      parts: (key) => [key],
    }
    expect(custom.has).toBeUndefined()
  })
})

describe("textDirection", () => {
  it("is rtl for Arabic, Hebrew, Persian and Dhivehi, ltr for others", () => {
    expect(["ar", "he", "fa", "dv", "ar-EG"].map(textDirection)).toEqual(Array(5).fill("rtl"))
    expect(["en", "ru", "de", "pt-BR", "en-XA"].map(textDirection)).toEqual(Array(5).fill("ltr"))
  })

  it("is ltr for a tag Intl cannot parse", () => {
    expect(textDirection("not a tag!")).toBe("ltr")
  })
})

describe("negotiateLanguage", () => {
  const supported = ["en", "ru", "es", "de", "pt-BR", "ar"] as const

  it("prefers an exact tag, compared without case", () => {
    expect(negotiateLanguage(["PT-br"], supported, "en")).toBe("pt-BR")
  })

  it("matches the same language with another region", () => {
    expect(negotiateLanguage("pt-PT", supported, "en")).toBe("pt-BR")
    expect(negotiateLanguage("de-AT", supported, "en")).toBe("de")
  })

  it("takes the requested languages in order", () => {
    expect(negotiateLanguage(["fr", "de-CH", "ru"], supported, "en")).toBe("de")
  })

  it("prefers the bare language over a regional one for a regional request", () => {
    expect(negotiateLanguage("en-US", ["en-GB", "en"], "en-GB")).toBe("en")
  })

  it("looks at no more than the first 32 requested languages", () => {
    expect(negotiateLanguage([...Array(32).fill("fr"), "de"], supported, "en")).toBe("en")
    expect(negotiateLanguage([...Array(31).fill("fr"), "de"], supported, "en")).toBe("de")
  })

  it("returns the fallback when nothing matches", () => {
    expect(negotiateLanguage(["fr", "ja"], supported, "en")).toBe("en")
    expect(negotiateLanguage(null, supported, "en")).toBe("en")
  })

  it("never returns a tag outside the supported list for hostile input", () => {
    const hostile = [
      "../../etc/passwd",
      "__proto__",
      "constructor",
      "x".repeat(100_000),
      "ar".padEnd(10_000, "-a"),
      "",
      "-",
      "*",
      ...Array(1000).fill("fr"),
    ]
    for (const tag of hostile) {
      expect(supported).toContain(negotiateLanguage(tag, supported, "en"))
    }
    expect(negotiateLanguage(hostile, supported, "en")).toBe("en")
    // A non-string sneaked in through an untyped JSON value.
    expect(negotiateLanguage([42, {}] as unknown as string[], supported, "en")).toBe("en")
  })
})

describe("parseAcceptLanguage", () => {
  it("orders tags by quality, then by position", () => {
    expect(parseAcceptLanguage("de;q=0.5, ru, pt-BR;q=0.9, es;q=0.5")).toEqual([
      "ru",
      "pt-BR",
      "de",
      "es",
    ])
  })

  it("drops the wildcard, a zero quality and malformed entries", () => {
    expect(parseAcceptLanguage("*, de;q=0, en-US;q=abc, <script>, ru;q=0.1")).toEqual(["ru"])
  })

  it("returns nothing for a missing header", () => {
    expect(parseAcceptLanguage(undefined)).toEqual([])
    expect(parseAcceptLanguage("")).toEqual([])
  })

  it("reads only the first 256 characters, cut back to the last whole entry", () => {
    const header = `${"fr,".repeat(83)} zh-Hant-TW, ru`
    // The cap falls inside the Chinese tag, and its cut-off start is a valid tag of its own.
    expect(header.slice(0, 256).endsWith(" zh-Han")).toBe(true)
    expect(parseAcceptLanguage(header)).toEqual(Array(83).fill("fr"))
  })
})

describe("pseudoLocalize", () => {
  it("accents, brackets and lengthens text, keeping placeholders and tags", () => {
    const pseudo = pseudoLocalize(en)
    const terms = pseudo["signup.terms"] as string
    expect(terms.startsWith("⟦")).toBe(true)
    expect(terms.endsWith("⟧")).toBe(true)
    expect(terms).toContain("<terms>")
    expect(terms).toContain("</terms>")
    expect(terms).toContain("{name}")
    expect(terms).toContain("Í ágréé")
    // "I agree to the ", "Terms", " as " and "." are 25 characters; 40 % of them is 10.
    expect(terms.match(/~/g)?.length).toBe(10)
  })

  it("keeps every plural form and its placeholder", () => {
    const count = pseudoLocalize(en)["notes.count"]
    expect(count).toEqual({ one: "⟦{count} ñóté~~⟧", other: "⟦{count} ñótés~~~⟧" })
  })

  it("renders through a translator with the placeholders still filled", () => {
    const { t } = createTranslator<keyof typeof en>({
      language: "en-XA",
      catalogs: [{ source: en, translation: pseudoLocalize(en) }],
    })
    expect(t("notes.by", { name: "Ana" })).toBe("⟦Wríttéñ bý Ana~~~~~⟧")
  })
})

describe("automaticLocale", () => {
  it("takes the first device locale in the chosen language", () => {
    expect(automaticLocale("de", ["en-US", "de-AT", "de-DE"])).toBe("de-AT")
    expect(automaticLocale("en", ["ru-RU", "en-US"])).toBe("en-US")
  })

  it("skips a device locale without a region, and an invalid one", () => {
    expect(automaticLocale("de", ["en-US", "de", "not a tag", "de-CH"])).toBe("de-CH")
  })

  it("falls back to the language with its likely region when nothing matches", () => {
    expect(automaticLocale("de", ["en-US"])).toBe("de-DE")
    expect(automaticLocale("ar", ["en-US", "ar"])).toBe("ar-EG")
    expect(automaticLocale("pt-BR", [])).toBe("pt-BR")
  })

  it("keeps an invalid language as its own fallback", () => {
    expect(automaticLocale("not a tag", ["en-US"])).toBe("not a tag")
  })

  it("uses the caller's fallback when nothing matches", () => {
    expect(automaticLocale("en", ["ru-RU", "en"], "en-GB")).toBe("en-GB")
    expect(automaticLocale("en", ["en-US"], "en-GB")).toBe("en-US")
  })
})

describe("createTranslatorCache", () => {
  it("builds once and returns the translator on first call for a language", () => {
    const calls: string[] = []
    const get = createTranslatorCache((language: string) => {
      calls.push(language)
      return translator(language)
    })
    const enTranslator = get("en")
    expect(calls).toEqual(["en"])
    expect(enTranslator.language).toBe("en")
    expect(enTranslator.t("notes.empty")).toBe("No notes yet")
  })

  it("returns the exact same instance on repeat calls without rebuilding", () => {
    let builds = 0
    const get = createTranslatorCache((language: string) => {
      builds++
      return translator(language)
    })
    const first = get("en")
    const second = get("en")
    expect(second).toBe(first)
    expect(builds).toBe(1)
  })

  it("caches multiple languages independently", () => {
    const calls: string[] = []
    const translations: Record<string, CatalogPair["translation"]> = { en, ru, ar }
    const get = createTranslatorCache((language: string) => {
      calls.push(language)
      return translator(language, translations[language])
    })
    const tEn = get("en")
    const tRu = get("ru")
    const tAr = get("ar")
    expect(get("en")).toBe(tEn)
    expect(get("ru")).toBe(tRu)
    expect(get("ar")).toBe(tAr)
    expect(calls).toEqual(["en", "ru", "ar"])
    expect(tRu.t("notes.empty")).toBe("Заметок пока нет")
    expect(tAr.dir).toBe("rtl")
  })

  it("caches caller-defined fallback under the requested key", () => {
    const calls: string[] = []
    const get = createTranslatorCache((language: string) => {
      calls.push(language)
      return translator(language === "ru" ? "ru" : "en", language === "ru" ? ru : en)
    })
    const first = get("xx")
    const second = get("xx")
    expect(first.language).toBe("en")
    expect(second).toBe(first)
    expect(calls).toEqual(["xx"])
  })

  it("propagates errors from build without caching them and retries next call", () => {
    let attempts = 0
    const get = createTranslatorCache((language: string) => {
      attempts++
      if (attempts === 1) throw new Error("catalog load failed")
      return translator(language)
    })
    expect(() => get("en")).toThrow("catalog load failed")
    const recovered = get("en")
    expect(recovered.language).toBe("en")
    expect(get("en")).toBe(recovered)
    expect(attempts).toBe(2)
  })

  it("drops the oldest entry past 32 distinct keys so the cache stays bounded", () => {
    const built: string[] = []
    const get = createTranslatorCache((language: string) => {
      built.push(language)
      return translator("en")
    })
    const first = get("lang-0")
    for (let i = 1; i < 32; i++) get(`lang-${i}`)
    expect(get("lang-0")).toBe(first)
    expect(built.length).toBe(32)

    // Inserting a 33rd key evicts the oldest ("lang-0").
    get("lang-32")
    expect(get("lang-0")).not.toBe(first)
    expect(built.length).toBe(34)

    // Flood with 1,000 untrusted distinct keys; the last 32 stay cached.
    const seen = new Map<string, Translator<keyof typeof en>>()
    for (let i = 0; i < 1000; i++) {
      const key = `untrusted-${i}`
      seen.set(key, get(key))
    }
    const buildsAfterFlood = built.length
    for (let i = 968; i < 1000; i++) {
      const key = `untrusted-${i}`
      expect(get(key)).toBe(seen.get(key))
    }
    expect(built.length).toBe(buildsAfterFlood)
    expect(get("untrusted-0")).not.toBe(seen.get("untrusted-0"))
  })

  it("keys empty and differently cased tags strictly without throwing", () => {
    const calls: string[] = []
    const get = createTranslatorCache((language: string) => {
      calls.push(language)
      return translator(language)
    })
    const empty = get("")
    const lower = get("en-us")
    const upper = get("en-US")
    expect(empty).not.toBe(lower)
    expect(lower).not.toBe(upper)
    expect(get("")).toBe(empty)
    expect(get("en-us")).toBe(lower)
    expect(get("en-US")).toBe(upper)
    expect(calls).toEqual(["", "en-us", "en-US"])
  })
})
