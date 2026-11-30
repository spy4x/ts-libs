/**
 * The words of `describeRrule` in Russian. Pass them as the `translation` of a translator:
 *
 * ```ts
 * import en from "@spy4x/time/rrule-words/en"
 * import ru from "@spy4x/time/rrule-words/ru"
 * import { createTranslator } from "@spy4x/platform/universal/i18n"
 *
 * const t = createTranslator({ language: "ru", catalogs: [{ source: en, translation: ru }] })
 * ```
 *
 * @module
 */

/** The words of `describeRrule` in ru, translated from `./en.ts`, which explains every key. */
export default {
  "freq.daily": "Ежедневно",
  "freq.weekly": "Еженедельно",
  "freq.monthly": "Ежемесячно",
  "freq.yearly": "Ежегодно",
  "interval.days": {
    "one": "Каждый {count} день",
    "few": "Каждые {count} дня",
    "many": "Каждые {count} дней",
    "other": "Каждые {count} дня",
  },
  "interval.weeks": {
    "one": "Каждую {count} неделю",
    "few": "Каждые {count} недели",
    "many": "Каждые {count} недель",
    "other": "Каждые {count} недели",
  },
  "interval.months": {
    "one": "Каждый {count} месяц",
    "few": "Каждые {count} месяца",
    "many": "Каждые {count} месяцев",
    "other": "Каждые {count} месяца",
  },
  "interval.years": {
    "one": "Каждый {count} год",
    "few": "Каждые {count} года",
    "many": "Каждые {count} лет",
    "other": "Каждые {count} года",
  },
  "on.weekdays": "{rule}: {days}",
  "on.everyWeekday": "{rule}, дни недели: {days}",
  "on.nthWeekdays": "{rule}: {days}",
  "on.monthDays": "{rule}, {days}",
  "when.monthDays": "{rule}, только {days}",
  "in.months": "{rule}, месяцы: {months}",
  "count": {
    "one": "{rule}, {count} раз",
    "few": "{rule}, {count} раза",
    "many": "{rule}, {count} раз",
    "other": "{rule}, {count} раза",
  },
  "until": "{rule}, до {date}",
  "monthDay": "{day}-го числа",
  "monthDay.inList": "{day}-го",
  "monthDays.list": "{days} числа",
  "monthEnd.clip": "{rule}, а если в месяце меньше дней — в последний день",
  "monthDay.last": "в последний день месяца",
  "monthDay.fromEnd": "в {nth} день с конца месяца",
  "ordinalNumber.one": "{number}-й",
  "ordinalNumber.two": "{number}-й",
  "ordinalNumber.few": "{number}-й",
  "ordinalNumber.other": "{number}-й",
  "gender.monday": "masculine",
  "gender.tuesday": "masculine",
  "gender.wednesday": "feminine",
  "gender.thursday": "masculine",
  "gender.friday": "feminine",
  "gender.saturday": "feminine",
  "gender.sunday": "neuter",
  "nth.1.masculine": "первый {weekday}",
  "nth.2.masculine": "второй {weekday}",
  "nth.3.masculine": "третий {weekday}",
  "nth.4.masculine": "четвёртый {weekday}",
  "nth.5.masculine": "пятый {weekday}",
  "nth.-1.masculine": "последний {weekday}",
  "nth.-2.masculine": "предпоследний {weekday}",
  "nth.-3.masculine": "третий {weekday} с конца",
  "nth.-4.masculine": "четвёртый {weekday} с конца",
  "nth.-5.masculine": "пятый {weekday} с конца",
  "nth.every.masculine": "каждый {weekday}",
  "nth.1.feminine": "первая {weekday}",
  "nth.2.feminine": "вторая {weekday}",
  "nth.3.feminine": "третья {weekday}",
  "nth.4.feminine": "четвёртая {weekday}",
  "nth.5.feminine": "пятая {weekday}",
  "nth.-1.feminine": "последняя {weekday}",
  "nth.-2.feminine": "предпоследняя {weekday}",
  "nth.-3.feminine": "третья {weekday} с конца",
  "nth.-4.feminine": "четвёртая {weekday} с конца",
  "nth.-5.feminine": "пятая {weekday} с конца",
  "nth.every.feminine": "каждая {weekday}",
  "nth.1.neuter": "первое {weekday}",
  "nth.2.neuter": "второе {weekday}",
  "nth.3.neuter": "третье {weekday}",
  "nth.4.neuter": "четвёртое {weekday}",
  "nth.5.neuter": "пятое {weekday}",
  "nth.-1.neuter": "последнее {weekday}",
  "nth.-2.neuter": "предпоследнее {weekday}",
  "nth.-3.neuter": "третье {weekday} с конца",
  "nth.-4.neuter": "четвёртое {weekday} с конца",
  "nth.-5.neuter": "пятое {weekday} с конца",
  "nth.every.neuter": "каждое {weekday}",
}
