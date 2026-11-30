// Behaviour tests for `describeRrule` in the nine languages its catalogs ship. Expected labels are
// written as a native speaker reads the rule, not copied from the implementation.
//
// `@spy4x/platform` already depends on this package, so only this test imports it: the module
// itself takes any translator of the same shape.

import { assert, assertEquals } from "@std/assert"
import { checkCatalogs, createTranslator, stampLocks } from "@spy4x/platform/universal/i18n"
import { describeRrule, parseRrule, type Rrule, RruleMonthEnd, type RruleWords } from "./rrule.ts"
import ar from "./rrule-words/ar.ts"
import de from "./rrule-words/de.ts"
import en from "./rrule-words/en.ts"
import es from "./rrule-words/es.ts"
import fr from "./rrule-words/fr.ts"
import ja from "./rrule-words/ja.ts"
import ptBR from "./rrule-words/pt-BR.ts"
import ru from "./rrule-words/ru.ts"
import zhCN from "./rrule-words/zh-CN.ts"

const TRANSLATIONS = { ar, de, es, fr, ja, "pt-BR": ptBR, ru, "zh-CN": zhCN }
const LANGUAGES = [`en`, ...Object.keys(TRANSLATIONS)]

function rule(text: string): Rrule {
  const result = parseRrule(text)
  if (!result.success) throw new Error(`${text}: ${result.error.message}`)
  return result.output
}

/** A translator for `language` that fails the test on any key its catalog lacks. */
function words(language: string): RruleWords {
  const translation = TRANSLATIONS[language as keyof typeof TRANSLATIONS]
  return createTranslator({
    language,
    catalogs: [translation ? { source: en, translation } : { source: en }],
    onMissing: (key) => {
      throw new Error(`${language} has no text for ${key}`)
    },
  })
}

const say = (text: string, language: string) => describeRrule(rule(text), words(language))

/** `FREQ=MONTHLY;BYMONTHDAY=31` as a series that moves to a shorter month's last day. */
const CLIPPED: Record<string, string> = {
  en: `Monthly on day 31, or the last day of shorter months`,
  ru: `Ежемесячно, 31-го числа, а если в месяце меньше дней — в последний день`,
  es: `Mensualmente, el día 31, o el último día en los meses más cortos`,
  de: `Monatlich am 31., in kürzeren Monaten am letzten Tag`,
  "pt-BR": `Mensalmente no dia 31, ou no último dia nos meses mais curtos`,
  ar: `⁨⁨شهريًا⁩ في ⁨اليوم ⁨31⁩⁩⁩، أو في اليوم الأخير من الأشهر الأقصر`,
  fr: `Tous les mois, le jour 31, ou le dernier jour des mois plus courts`,
  ja: `毎月、31日（その日がない月は末日）`,
  "zh-CN": `每月的31日（当月没有这一天时为最后一天）`,
}

/** `FREQ=MONTHLY;BYMONTHDAY=31` as a series that skips a shorter month. */
const PLAIN_31: Record<string, string> = {
  en: `Monthly on day 31`,
  ru: `Ежемесячно, 31-го числа`,
  es: `Mensualmente, el día 31`,
  de: `Monatlich am 31.`,
  "pt-BR": `Mensalmente no dia 31`,
  ar: `⁨شهريًا⁩ في ⁨اليوم ⁨31⁩⁩`,
  fr: `Tous les mois, le jour 31`,
  ja: `毎月、31日`,
  "zh-CN": `每月的31日`,
}

/** Every rule form the English label table covers, and the rest of the catalog's keys. */
const TABLE = [
  `FREQ=DAILY`,
  `FREQ=DAILY;INTERVAL=3`,
  `FREQ=WEEKLY`,
  `FREQ=WEEKLY;INTERVAL=2;BYDAY=TH,MO`,
  `FREQ=WEEKLY;INTERVAL=21`,
  `FREQ=MONTHLY`,
  `FREQ=MONTHLY;INTERVAL=6`,
  `FREQ=MONTHLY;BYDAY=-1FR`,
  `FREQ=MONTHLY;BYDAY=2MO`,
  `FREQ=MONTHLY;BYDAY=1FR,-1FR`,
  `FREQ=MONTHLY;BYDAY=-2SU`,
  `FREQ=MONTHLY;BYDAY=3WE,-3SA,4TU,-4TH,5SU,-5MO,FR`,
  `FREQ=MONTHLY;BYMONTHDAY=15`,
  `FREQ=MONTHLY;BYMONTHDAY=-1`,
  `FREQ=MONTHLY;BYMONTHDAY=-3`,
  `FREQ=MONTHLY;BYMONTHDAY=-2,-21,-22,-23`,
  `FREQ=MONTHLY;BYMONTHDAY=15,1,-1`,
  `FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13`,
  `FREQ=MONTHLY;BYMONTH=9,3`,
  `FREQ=YEARLY`,
  `FREQ=YEARLY;INTERVAL=2`,
  `FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29`,
  `FREQ=DAILY;COUNT=5`,
  `FREQ=DAILY;COUNT=1`,
  `FREQ=DAILY;COUNT=2`,
  `FREQ=DAILY;COUNT=11`,
  `FREQ=WEEKLY;UNTIL=20261231T235959Z`,
]

Deno.test(`the rrule catalogs translate every English key with matching placeholders and plurals`, async () => {
  const languages = TRANSLATIONS as Record<string, (typeof TRANSLATIONS)[keyof typeof TRANSLATIONS]>
  const problems = await checkCatalogs({
    source: en,
    languages,
    // Stamped here, so a stale translation is not reported: these catalogs change in one PR.
    locks: await stampLocks(en, languages),
  })
  assertEquals(problems.map((problem) => problem.message), [])
  assertEquals(LANGUAGES.sort(), [`ar`, `de`, `en`, `es`, `fr`, `ja`, `pt-BR`, `ru`, `zh-CN`])
})

Deno.test(`describeRrule gives a whole sentence in each of the nine languages for every rule`, () => {
  for (const language of LANGUAGES) {
    const seen = new Set<string>()
    for (const text of TABLE) {
      const label = say(text, language)
      assert(label.length > 0, `${language} ${text}`)
      assert(!/[{}]/.test(label), `${language} ${text} left a placeholder: ${label}`)
      assert(!/\b(nth|gender|freq|interval|ordinalNumber)\./.test(label), `${language} ${label}`)
      assert(!seen.has(label), `${language} says "${label}" for two rules`)
      seen.add(label)
    }
  }
})

Deno.test(`describeRrule with the English catalog reads like the default label`, () => {
  const english = words(`en`)
  for (const text of TABLE) {
    const plain = describeRrule(rule(text))
    const translated = describeRrule(rule(text), english)
    // A translator follows `en`'s own conventions: a serial comma, a written-out date.
    if (/, until /.test(plain) || /, [^,]* and /.test(plain)) continue
    assertEquals(translated, plain, text)
  }
  assertEquals(
    say(`FREQ=MONTHLY;BYMONTHDAY=15,1,-1`, `en`),
    `Monthly on day 1, day 15, and the last day`,
  )
  assertEquals(say(`FREQ=WEEKLY;UNTIL=20261231T235959Z`, `en`), `Weekly, until December 31, 2026`)
})

Deno.test(`describeRrule says "the last Friday of the month" in every language`, () => {
  const expected: Record<string, string> = {
    en: `Monthly on the last Friday`,
    ru: `Ежемесячно: последняя пятница`,
    es: `Mensualmente, el último viernes`,
    de: `Monatlich am letzten Freitag`,
    "pt-BR": `Mensalmente na última sexta-feira`,
    ar: `\u2068شهريًا\u2069 في \u2068يوم \u2068الجمعة\u2069 الأخير\u2069`,
    fr: `Tous les mois, le dernier vendredi`,
    ja: `毎月、最終金曜日`,
    "zh-CN": `每月的最后一个星期五`,
  }
  // Arabic wraps each inserted value in U+2068 … U+2069 (platform i18n, right-to-left).
  for (const language of LANGUAGES) {
    assertEquals(say(`FREQ=MONTHLY;BYDAY=-1FR`, language), expected[language], language)
  }
})

Deno.test(`describeRrule says which of day 31 and the last day a monthly rule is`, () => {
  const cases: [string, string, string][] = [
    [`en`, CLIPPED.en!, `Monthly on the last day`],
    [`ru`, CLIPPED.ru!, `Ежемесячно, в последний день месяца`],
    [`de`, CLIPPED.de!, `Monatlich am letzten Tag`],
    [`ja`, CLIPPED.ja!, `毎月、末日`],
  ]
  for (const [language, day31, last] of cases) {
    assertEquals(say(`FREQ=MONTHLY;BYMONTHDAY=31`, language), day31, language)
    assertEquals(say(`FREQ=MONTHLY;BYMONTHDAY=-1`, language), last, language)
  }
  assertEquals(say(`FREQ=MONTHLY;BYMONTHDAY=1`, `ru`), `Ежемесячно, 1-го числа`)
})

const sayEnd = (text: string, language: string, monthEnd?: RruleMonthEnd) =>
  describeRrule(rule(text), words(language), monthEnd === undefined ? undefined : { monthEnd })

Deno.test(`describeRrule says day 31 moves to a shorter month's last day by default, in every language`, () => {
  for (const language of LANGUAGES) {
    assertEquals(sayEnd(`FREQ=MONTHLY;BYMONTHDAY=31`, language), CLIPPED[language], language)
  }
  assertEquals(describeRrule(rule(`FREQ=MONTHLY;BYMONTHDAY=31`)), CLIPPED.en)
})

Deno.test(`describeRrule says day 31 moves to a shorter month's last day with Clip, in every language`, () => {
  for (const language of LANGUAGES) {
    assertEquals(
      sayEnd(`FREQ=MONTHLY;BYMONTHDAY=31`, language, RruleMonthEnd.Clip),
      CLIPPED[language],
      language,
    )
  }
})

Deno.test(`describeRrule names only day 31 with Skip, in every language`, () => {
  for (const language of LANGUAGES) {
    assertEquals(
      sayEnd(`FREQ=MONTHLY;BYMONTHDAY=31`, language, RruleMonthEnd.Skip),
      PLAIN_31[language],
      language,
    )
  }
  assertEquals(
    describeRrule(rule(`FREQ=MONTHLY;BYMONTHDAY=31`), undefined, { monthEnd: RruleMonthEnd.Skip }),
    `Monthly on day 31`,
  )
})

Deno.test(`describeRrule says days 29 and 30 move to a shorter month's last day with Clip`, () => {
  for (const day of [29, 30]) {
    assertEquals(
      sayEnd(`FREQ=MONTHLY;BYMONTHDAY=${day}`, `en`, RruleMonthEnd.Clip),
      `Monthly on day ${day}, or the last day of shorter months`,
    )
    assertEquals(
      sayEnd(`FREQ=MONTHLY;BYMONTHDAY=${day}`, `ru`, RruleMonthEnd.Clip),
      `Ежемесячно, ${day}-го числа, а если в месяце меньше дней — в последний день`,
    )
  }
})

Deno.test(`describeRrule adds no month-end words for day 28, which every month has`, () => {
  assertEquals(sayEnd(`FREQ=MONTHLY;BYMONTHDAY=28`, `en`, RruleMonthEnd.Clip), `Monthly on day 28`)
  assertEquals(
    sayEnd(`FREQ=MONTHLY;BYMONTHDAY=28`, `ru`, RruleMonthEnd.Clip),
    `Ежемесячно, 28-го числа`,
  )
})

Deno.test(`describeRrule adds no month-end words for the last day`, () => {
  assertEquals(
    sayEnd(`FREQ=MONTHLY;BYMONTHDAY=-1`, `en`, RruleMonthEnd.Clip),
    `Monthly on the last day`,
  )
  assertEquals(
    sayEnd(`FREQ=MONTHLY;BYMONTHDAY=-1`, `ru`, RruleMonthEnd.Clip),
    `Ежемесячно, в последний день месяца`,
  )
})

Deno.test(`describeRrule adds no month-end words to several month days, which skip a missing day`, () => {
  assertEquals(
    sayEnd(`FREQ=MONTHLY;BYMONTHDAY=1,31`, `en`, RruleMonthEnd.Clip),
    `Monthly on day 1 and day 31`,
  )
  assertEquals(
    sayEnd(`FREQ=MONTHLY;BYMONTHDAY=1,31`, `ru`, RruleMonthEnd.Clip),
    `Ежемесячно, 1-го и 31-го числа`,
  )
})

Deno.test(`describeRrule adds no month-end words when a weekday narrows day 31`, () => {
  assertEquals(
    sayEnd(`FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=31`, `en`, RruleMonthEnd.Clip),
    `Monthly on every Fri when it is day 31`,
  )
  assertEquals(
    sayEnd(`FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=31`, `ru`, RruleMonthEnd.Clip),
    `Ежемесячно, дни недели: пт, только 31-го числа`,
  )
})

Deno.test(`describeRrule adds no month-end words to a yearly rule on 30 February`, () => {
  assertEquals(
    sayEnd(`FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30`, `en`, RruleMonthEnd.Clip),
    `Yearly on day 30 in Feb`,
  )
  assertEquals(
    sayEnd(`FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30`, `ru`, RruleMonthEnd.Clip),
    `Ежегодно, 30-го числа, месяцы: февр.`,
  )
})

Deno.test(`describeRrule adds no month-end words to a monthly rule that names no day`, () => {
  assertEquals(sayEnd(`FREQ=MONTHLY`, `en`, RruleMonthEnd.Clip), `Monthly`)
  assertEquals(sayEnd(`FREQ=MONTHLY`, `ru`, RruleMonthEnd.Clip), `Ежемесячно`)
})

Deno.test(`describeRrule puts the month-end words after the day and before the count`, () => {
  assertEquals(
    sayEnd(`FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=31;COUNT=5`, `en`, RruleMonthEnd.Clip),
    `Every 2 months on day 31, or the last day of shorter months, 5 times`,
  )
  assertEquals(
    sayEnd(`FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=31;COUNT=5`, `ru`, RruleMonthEnd.Clip),
    `Каждые 2 месяца, 31-го числа, а если в месяце меньше дней — в последний день, 5 раз`,
  )
})

Deno.test(`describeRrule in Russian says "числа" once for a list of month days`, () => {
  assertEquals(say(`FREQ=MONTHLY;BYMONTHDAY=1,15`, `ru`), `Ежемесячно, 1-го и 15-го числа`)
  assertEquals(
    say(`FREQ=MONTHLY;BYMONTHDAY=1,15,-1`, `ru`),
    `Ежемесячно, 1-го и 15-го числа и в последний день месяца`,
  )
  assertEquals(say(`FREQ=MONTHLY;BYMONTHDAY=1`, `ru`), `Ежемесячно, 1-го числа`)
  // Other languages keep a day's words on every day of the list.
  assertEquals(
    describeRrule(rule(`FREQ=MONTHLY;BYMONTHDAY=1,15,-1`)),
    `Monthly on day 1, day 15 and the last day`,
  )
  assertEquals(say(`FREQ=MONTHLY;BYMONTHDAY=1,15`, `de`), `Monatlich am 1. und am 15.`)
})

Deno.test(`describeRrule makes the ordinal agree with the weekday's gender`, () => {
  assertEquals(say(`FREQ=MONTHLY;BYDAY=1MO`, `ru`), `Ежемесячно: первый понедельник`)
  assertEquals(say(`FREQ=MONTHLY;BYDAY=1WE`, `ru`), `Ежемесячно: первая среда`)
  assertEquals(say(`FREQ=MONTHLY;BYDAY=-1SU`, `ru`), `Ежемесячно: последнее воскресенье`)
  assertEquals(
    say(`FREQ=MONTHLY;BYDAY=-1SA,2TU`, `pt-BR`),
    `Mensalmente no último sábado e na segunda terça-feira`,
  )
})

Deno.test(`describeRrule picks each language's plural form for intervals and counts`, () => {
  const cases: [string, string, string][] = [
    [`ru`, `FREQ=WEEKLY;INTERVAL=2`, `Каждые 2 недели`],
    [`ru`, `FREQ=WEEKLY;INTERVAL=5`, `Каждые 5 недель`],
    [`ru`, `FREQ=WEEKLY;INTERVAL=21`, `Каждую 21 неделю`],
    [`ru`, `FREQ=DAILY;COUNT=3`, `Ежедневно, 3 раза`],
    [`ru`, `FREQ=DAILY;COUNT=5`, `Ежедневно, 5 раз`],
    [`ar`, `FREQ=WEEKLY;INTERVAL=2`, `كل أسبوعين`],
    [`ar`, `FREQ=WEEKLY;INTERVAL=3`, `كل \u20683\u2069 أسابيع`],
    [`ar`, `FREQ=WEEKLY;INTERVAL=11`, `كل \u206811\u2069 أسبوعًا`],
    [`ar`, `FREQ=DAILY;COUNT=1`, `\u2068يوميًا\u2069، مرة واحدة`],
    [`ar`, `FREQ=DAILY;COUNT=2`, `\u2068يوميًا\u2069، مرتين`],
    [`ar`, `FREQ=DAILY;COUNT=3`, `\u2068يوميًا\u2069، \u20683\u2069 مرات`],
    [`ar`, `FREQ=DAILY;COUNT=100`, `\u2068يوميًا\u2069، \u2068100\u2069 مرة`],
    [`es`, `FREQ=DAILY;COUNT=1`, `Diariamente, 1 vez`],
    [`es`, `FREQ=DAILY;COUNT=2`, `Diariamente, 2 veces`],
    [`zh-CN`, `FREQ=MONTHLY;INTERVAL=3`, `每3个月`],
  ]
  for (const [language, text, label] of cases) {
    assertEquals(say(text, language), label, `${language} ${text}`)
  }
})

Deno.test(`describeRrule writes weekdays, months, lists, ordinals and dates the language's way`, () => {
  const cases: [string, string, string][] = [
    [`de`, `FREQ=WEEKLY;INTERVAL=2;BYDAY=TH,MO`, `Alle 2 Wochen am Mo und Do`],
    [`fr`, `FREQ=WEEKLY;INTERVAL=2;BYDAY=TH,MO`, `Toutes les 2 semaines (lun., jeu.)`],
    [`ja`, `FREQ=WEEKLY;INTERVAL=2;BYDAY=TH,MO`, `2週間ごと（月、木）`],
    [`zh-CN`, `FREQ=WEEKLY;INTERVAL=2;BYDAY=TH,MO`, `每2周的周一、周四`],
    [`es`, `FREQ=MONTHLY;BYMONTHDAY=15,1,-1`, `Mensualmente, el día 1, el día 15 y el último día`],
    [`en`, `FREQ=MONTHLY;BYMONTHDAY=-21`, `Monthly on the 21st to last day`],
    [`fr`, `FREQ=MONTHLY;BYMONTHDAY=-3`, `Tous les mois, le 3e jour en partant de la fin du mois`],
    [`ru`, `FREQ=MONTHLY;BYMONTHDAY=-3`, `Ежемесячно, в 3-й день с конца месяца`],
    [`de`, `FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13`, `Monatlich, jeden Fr, nur am 13.`],
    [`pt-BR`, `FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29`, `Anualmente no dia 29, em fev.`],
    [`ru`, `FREQ=MONTHLY;BYMONTH=9,3`, `Ежемесячно, месяцы: март, сент.`],
    [`de`, `FREQ=WEEKLY;UNTIL=20261231T235959Z`, `Wöchentlich, bis zum 31. Dezember 2026`],
    [`ja`, `FREQ=WEEKLY;UNTIL=20261231T235959Z`, `毎週、2026年12月31日まで`],
  ]
  for (const [language, text, label] of cases) {
    assertEquals(say(text, language), label, `${language} ${text}`)
  }
})
