/**
 * The words of `describeRrule` in Brazilian Portuguese. Pass them as the `translation` of a translator:
 *
 * ```ts
 * import en from "@spy4x/time/rrule-words/en"
 * import ptBR from "@spy4x/time/rrule-words/pt-BR"
 * import { createTranslator } from "@spy4x/platform/universal/i18n"
 *
 * const t = createTranslator({ language: "pt-BR", catalogs: [{ source: en, translation: ptBR }] })
 * ```
 *
 * @module
 */

/** The words of `describeRrule` in pt-BR, translated from `./en.ts`, which explains every key. */
export default {
  "freq.daily": "Diariamente",
  "freq.weekly": "Semanalmente",
  "freq.monthly": "Mensalmente",
  "freq.yearly": "Anualmente",
  "interval.days": {
    "one": "A cada {count} dia",
    "many": "A cada {count} dias",
    "other": "A cada {count} dias",
  },
  "interval.weeks": {
    "one": "A cada {count} semana",
    "many": "A cada {count} semanas",
    "other": "A cada {count} semanas",
  },
  "interval.months": {
    "one": "A cada {count} mês",
    "many": "A cada {count} meses",
    "other": "A cada {count} meses",
  },
  "interval.years": {
    "one": "A cada {count} ano",
    "many": "A cada {count} anos",
    "other": "A cada {count} anos",
  },
  "on.weekdays": "{rule}: {days}",
  "on.everyWeekday": "{rule}, dias da semana: {days}",
  "on.nthWeekdays": "{rule} {days}",
  "on.monthDays": "{rule} {days}",
  "when.monthDays": "{rule}, quando cair {days}",
  "in.months": "{rule}, em {months}",
  "count": {
    "one": "{rule}, {count} vez",
    "many": "{rule}, {count} vezes",
    "other": "{rule}, {count} vezes",
  },
  "until": "{rule}, até {date}",
  "monthDay": "no dia {day}",
  "monthDay.inList": "no dia {day}",
  "monthDays.list": "{days}",
  "monthEnd.clip": "{rule}, ou no último dia nos meses mais curtos",
  "monthDay.last": "no último dia",
  "monthDay.fromEnd": "no {nth} dia a contar do fim do mês",
  "ordinalNumber.one": "{number}º",
  "ordinalNumber.two": "{number}º",
  "ordinalNumber.few": "{number}º",
  "ordinalNumber.other": "{number}º",
  "gender.monday": "feminine",
  "gender.tuesday": "feminine",
  "gender.wednesday": "feminine",
  "gender.thursday": "feminine",
  "gender.friday": "feminine",
  "gender.saturday": "masculine",
  "gender.sunday": "masculine",
  "nth.1.masculine": "no primeiro {weekday}",
  "nth.2.masculine": "no segundo {weekday}",
  "nth.3.masculine": "no terceiro {weekday}",
  "nth.4.masculine": "no quarto {weekday}",
  "nth.5.masculine": "no quinto {weekday}",
  "nth.-1.masculine": "no último {weekday}",
  "nth.-2.masculine": "no penúltimo {weekday}",
  "nth.-3.masculine": "no antepenúltimo {weekday}",
  "nth.-4.masculine": "no quarto {weekday} a contar do fim",
  "nth.-5.masculine": "no quinto {weekday} a contar do fim",
  "nth.every.masculine": "todo {weekday}",
  "nth.1.feminine": "na primeira {weekday}",
  "nth.2.feminine": "na segunda {weekday}",
  "nth.3.feminine": "na terceira {weekday}",
  "nth.4.feminine": "na quarta {weekday}",
  "nth.5.feminine": "na quinta {weekday}",
  "nth.-1.feminine": "na última {weekday}",
  "nth.-2.feminine": "na penúltima {weekday}",
  "nth.-3.feminine": "na antepenúltima {weekday}",
  "nth.-4.feminine": "na quarta {weekday} a contar do fim",
  "nth.-5.feminine": "na quinta {weekday} a contar do fim",
  "nth.every.feminine": "toda {weekday}",
  "nth.1.neuter": "no primeiro {weekday}",
  "nth.2.neuter": "no segundo {weekday}",
  "nth.3.neuter": "no terceiro {weekday}",
  "nth.4.neuter": "no quarto {weekday}",
  "nth.5.neuter": "no quinto {weekday}",
  "nth.-1.neuter": "no último {weekday}",
  "nth.-2.neuter": "no penúltimo {weekday}",
  "nth.-3.neuter": "no antepenúltimo {weekday}",
  "nth.-4.neuter": "no quarto {weekday} a contar do fim",
  "nth.-5.neuter": "no quinto {weekday} a contar do fim",
  "nth.every.neuter": "todo {weekday}",
}
