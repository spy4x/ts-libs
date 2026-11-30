/**
 * The words of `describeRrule` in German. Pass them as the `translation` of a translator:
 *
 * ```ts
 * import en from "@spy4x/time/rrule-words/en"
 * import de from "@spy4x/time/rrule-words/de"
 * import { createTranslator } from "@spy4x/platform/universal/i18n"
 *
 * const t = createTranslator({ language: "de", catalogs: [{ source: en, translation: de }] })
 * ```
 *
 * @module
 */

/** The words of `describeRrule` in de, translated from `./en.ts`, which explains every key. */
export default {
  "freq.daily": "Täglich",
  "freq.weekly": "Wöchentlich",
  "freq.monthly": "Monatlich",
  "freq.yearly": "Jährlich",
  "interval.days": {
    "one": "Jeden {count}. Tag",
    "other": "Alle {count} Tage",
  },
  "interval.weeks": {
    "one": "Jede {count}. Woche",
    "other": "Alle {count} Wochen",
  },
  "interval.months": {
    "one": "Jeden {count}. Monat",
    "other": "Alle {count} Monate",
  },
  "interval.years": {
    "one": "Jedes {count}. Jahr",
    "other": "Alle {count} Jahre",
  },
  "on.weekdays": "{rule} am {days}",
  "on.everyWeekday": "{rule}, jeden {days}",
  "on.nthWeekdays": "{rule} {days}",
  "on.monthDays": "{rule} {days}",
  "when.monthDays": "{rule}, nur {days}",
  "in.months": "{rule} im {months}",
  "count": {
    "one": "{rule}, {count}-mal",
    "other": "{rule}, {count}-mal",
  },
  "until": "{rule}, bis zum {date}",
  "monthDay": "am {day}.",
  "monthDay.inList": "am {day}.",
  "monthDays.list": "{days}",
  "monthEnd.clip": "{rule}, in kürzeren Monaten am letzten Tag",
  "monthDay.last": "am letzten Tag",
  "monthDay.fromEnd": "am {nth} Tag vom Monatsende aus gezählt",
  "ordinalNumber.one": "{number}.",
  "ordinalNumber.two": "{number}.",
  "ordinalNumber.few": "{number}.",
  "ordinalNumber.other": "{number}.",
  "gender.monday": "masculine",
  "gender.tuesday": "masculine",
  "gender.wednesday": "masculine",
  "gender.thursday": "masculine",
  "gender.friday": "masculine",
  "gender.saturday": "masculine",
  "gender.sunday": "masculine",
  "nth.1.masculine": "am ersten {weekday}",
  "nth.2.masculine": "am zweiten {weekday}",
  "nth.3.masculine": "am dritten {weekday}",
  "nth.4.masculine": "am vierten {weekday}",
  "nth.5.masculine": "am fünften {weekday}",
  "nth.-1.masculine": "am letzten {weekday}",
  "nth.-2.masculine": "am vorletzten {weekday}",
  "nth.-3.masculine": "am drittletzten {weekday}",
  "nth.-4.masculine": "am viertletzten {weekday}",
  "nth.-5.masculine": "am fünftletzten {weekday}",
  "nth.every.masculine": "jeden {weekday}",
  "nth.1.feminine": "am ersten {weekday}",
  "nth.2.feminine": "am zweiten {weekday}",
  "nth.3.feminine": "am dritten {weekday}",
  "nth.4.feminine": "am vierten {weekday}",
  "nth.5.feminine": "am fünften {weekday}",
  "nth.-1.feminine": "am letzten {weekday}",
  "nth.-2.feminine": "am vorletzten {weekday}",
  "nth.-3.feminine": "am drittletzten {weekday}",
  "nth.-4.feminine": "am viertletzten {weekday}",
  "nth.-5.feminine": "am fünftletzten {weekday}",
  "nth.every.feminine": "jeden {weekday}",
  "nth.1.neuter": "am ersten {weekday}",
  "nth.2.neuter": "am zweiten {weekday}",
  "nth.3.neuter": "am dritten {weekday}",
  "nth.4.neuter": "am vierten {weekday}",
  "nth.5.neuter": "am fünften {weekday}",
  "nth.-1.neuter": "am letzten {weekday}",
  "nth.-2.neuter": "am vorletzten {weekday}",
  "nth.-3.neuter": "am drittletzten {weekday}",
  "nth.-4.neuter": "am viertletzten {weekday}",
  "nth.-5.neuter": "am fünftletzten {weekday}",
  "nth.every.neuter": "jeden {weekday}",
}
