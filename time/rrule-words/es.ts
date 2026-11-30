/**
 * The words of `describeRrule` in Spanish. Pass them as the `translation` of a translator:
 *
 * ```ts
 * import en from "@spy4x/time/rrule-words/en"
 * import es from "@spy4x/time/rrule-words/es"
 * import { createTranslator } from "@spy4x/platform/universal/i18n"
 *
 * const t = createTranslator({ language: "es", catalogs: [{ source: en, translation: es }] })
 * ```
 *
 * @module
 */

/** The words of `describeRrule` in es, translated from `./en.ts`, which explains every key. */
export default {
  "freq.daily": "Diariamente",
  "freq.weekly": "Semanalmente",
  "freq.monthly": "Mensualmente",
  "freq.yearly": "Anualmente",
  "interval.days": {
    "one": "Cada {count} día",
    "many": "Cada {count} días",
    "other": "Cada {count} días",
  },
  "interval.weeks": {
    "one": "Cada {count} semana",
    "many": "Cada {count} semanas",
    "other": "Cada {count} semanas",
  },
  "interval.months": {
    "one": "Cada {count} mes",
    "many": "Cada {count} meses",
    "other": "Cada {count} meses",
  },
  "interval.years": {
    "one": "Cada {count} año",
    "many": "Cada {count} años",
    "other": "Cada {count} años",
  },
  "on.weekdays": "{rule}: {days}",
  "on.everyWeekday": "{rule}, cada {days}",
  "on.nthWeekdays": "{rule}, {days}",
  "on.monthDays": "{rule}, {days}",
  "when.monthDays": "{rule}, si es {days}",
  "in.months": "{rule}, en {months}",
  "count": {
    "one": "{rule}, {count} vez",
    "many": "{rule}, {count} veces",
    "other": "{rule}, {count} veces",
  },
  "until": "{rule}, hasta el {date}",
  "monthDay": "el día {day}",
  "monthDay.inList": "el día {day}",
  "monthDays.list": "{days}",
  "monthEnd.clip": "{rule}, o el último día en los meses más cortos",
  "monthDay.last": "el último día",
  "monthDay.fromEnd": "el {nth} día contando desde el final",
  "ordinalNumber.one": "{number}.º",
  "ordinalNumber.two": "{number}.º",
  "ordinalNumber.few": "{number}.º",
  "ordinalNumber.other": "{number}.º",
  "gender.monday": "masculine",
  "gender.tuesday": "masculine",
  "gender.wednesday": "masculine",
  "gender.thursday": "masculine",
  "gender.friday": "masculine",
  "gender.saturday": "masculine",
  "gender.sunday": "masculine",
  "nth.1.masculine": "el primer {weekday}",
  "nth.2.masculine": "el segundo {weekday}",
  "nth.3.masculine": "el tercer {weekday}",
  "nth.4.masculine": "el cuarto {weekday}",
  "nth.5.masculine": "el quinto {weekday}",
  "nth.-1.masculine": "el último {weekday}",
  "nth.-2.masculine": "el penúltimo {weekday}",
  "nth.-3.masculine": "el antepenúltimo {weekday}",
  "nth.-4.masculine": "el cuarto {weekday} contando desde el final",
  "nth.-5.masculine": "el quinto {weekday} contando desde el final",
  "nth.every.masculine": "cada {weekday}",
  "nth.1.feminine": "el primer {weekday}",
  "nth.2.feminine": "el segundo {weekday}",
  "nth.3.feminine": "el tercer {weekday}",
  "nth.4.feminine": "el cuarto {weekday}",
  "nth.5.feminine": "el quinto {weekday}",
  "nth.-1.feminine": "el último {weekday}",
  "nth.-2.feminine": "el penúltimo {weekday}",
  "nth.-3.feminine": "el antepenúltimo {weekday}",
  "nth.-4.feminine": "el cuarto {weekday} contando desde el final",
  "nth.-5.feminine": "el quinto {weekday} contando desde el final",
  "nth.every.feminine": "cada {weekday}",
  "nth.1.neuter": "el primer {weekday}",
  "nth.2.neuter": "el segundo {weekday}",
  "nth.3.neuter": "el tercer {weekday}",
  "nth.4.neuter": "el cuarto {weekday}",
  "nth.5.neuter": "el quinto {weekday}",
  "nth.-1.neuter": "el último {weekday}",
  "nth.-2.neuter": "el penúltimo {weekday}",
  "nth.-3.neuter": "el antepenúltimo {weekday}",
  "nth.-4.neuter": "el cuarto {weekday} contando desde el final",
  "nth.-5.neuter": "el quinto {weekday} contando desde el final",
  "nth.every.neuter": "cada {weekday}",
}
