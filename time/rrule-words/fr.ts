/**
 * The words of `describeRrule` in French. Pass them as the `translation` of a translator:
 *
 * ```ts
 * import en from "@spy4x/time/rrule-words/en"
 * import fr from "@spy4x/time/rrule-words/fr"
 * import { createTranslator } from "@spy4x/platform/universal/i18n"
 *
 * const t = createTranslator({ language: "fr", catalogs: [{ source: en, translation: fr }] })
 * ```
 *
 * @module
 */

/** The words of `describeRrule` in fr, translated from `./en.ts`, which explains every key. */
export default {
  "freq.daily": "Tous les jours",
  "freq.weekly": "Toutes les semaines",
  "freq.monthly": "Tous les mois",
  "freq.yearly": "Tous les ans",
  "interval.days": {
    "one": "Tous les {count} jours",
    "many": "Tous les {count} jours",
    "other": "Tous les {count} jours",
  },
  "interval.weeks": {
    "one": "Toutes les {count} semaines",
    "many": "Toutes les {count} semaines",
    "other": "Toutes les {count} semaines",
  },
  "interval.months": {
    "one": "Tous les {count} mois",
    "many": "Tous les {count} mois",
    "other": "Tous les {count} mois",
  },
  "interval.years": {
    "one": "Tous les {count} ans",
    "many": "Tous les {count} ans",
    "other": "Tous les {count} ans",
  },
  "on.weekdays": "{rule} ({days})",
  "on.everyWeekday": "{rule}, chaque {days}",
  "on.nthWeekdays": "{rule}, {days}",
  "on.monthDays": "{rule}, {days}",
  "when.monthDays": "{rule}, si c’est {days}",
  "in.months": "{rule}, en {months}",
  "count": {
    "one": "{rule}, {count} fois",
    "many": "{rule}, {count} fois",
    "other": "{rule}, {count} fois",
  },
  "until": "{rule}, jusqu’au {date}",
  "monthDay": "le jour {day}",
  "monthDay.inList": "le jour {day}",
  "monthDays.list": "{days}",
  "monthEnd.clip": "{rule}, ou le dernier jour des mois plus courts",
  "monthDay.last": "le dernier jour",
  "monthDay.fromEnd": "le {nth} jour en partant de la fin du mois",
  "ordinalNumber.one": "{number}er",
  "ordinalNumber.two": "{number}e",
  "ordinalNumber.few": "{number}e",
  "ordinalNumber.other": "{number}e",
  "gender.monday": "masculine",
  "gender.tuesday": "masculine",
  "gender.wednesday": "masculine",
  "gender.thursday": "masculine",
  "gender.friday": "masculine",
  "gender.saturday": "masculine",
  "gender.sunday": "masculine",
  "nth.1.masculine": "le premier {weekday}",
  "nth.2.masculine": "le deuxième {weekday}",
  "nth.3.masculine": "le troisième {weekday}",
  "nth.4.masculine": "le quatrième {weekday}",
  "nth.5.masculine": "le cinquième {weekday}",
  "nth.-1.masculine": "le dernier {weekday}",
  "nth.-2.masculine": "l’avant-dernier {weekday}",
  "nth.-3.masculine": "le troisième {weekday} en partant de la fin",
  "nth.-4.masculine": "le quatrième {weekday} en partant de la fin",
  "nth.-5.masculine": "le cinquième {weekday} en partant de la fin",
  "nth.every.masculine": "chaque {weekday}",
  "nth.1.feminine": "le premier {weekday}",
  "nth.2.feminine": "le deuxième {weekday}",
  "nth.3.feminine": "le troisième {weekday}",
  "nth.4.feminine": "le quatrième {weekday}",
  "nth.5.feminine": "le cinquième {weekday}",
  "nth.-1.feminine": "le dernier {weekday}",
  "nth.-2.feminine": "l’avant-dernier {weekday}",
  "nth.-3.feminine": "le troisième {weekday} en partant de la fin",
  "nth.-4.feminine": "le quatrième {weekday} en partant de la fin",
  "nth.-5.feminine": "le cinquième {weekday} en partant de la fin",
  "nth.every.feminine": "chaque {weekday}",
  "nth.1.neuter": "le premier {weekday}",
  "nth.2.neuter": "le deuxième {weekday}",
  "nth.3.neuter": "le troisième {weekday}",
  "nth.4.neuter": "le quatrième {weekday}",
  "nth.5.neuter": "le cinquième {weekday}",
  "nth.-1.neuter": "le dernier {weekday}",
  "nth.-2.neuter": "l’avant-dernier {weekday}",
  "nth.-3.neuter": "le troisième {weekday} en partant de la fin",
  "nth.-4.neuter": "le quatrième {weekday} en partant de la fin",
  "nth.-5.neuter": "le cinquième {weekday} en partant de la fin",
  "nth.every.neuter": "chaque {weekday}",
}
