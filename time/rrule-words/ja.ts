/**
 * The words of `describeRrule` in Japanese. Pass them as the `translation` of a translator:
 *
 * ```ts
 * import en from "@spy4x/time/rrule-words/en"
 * import ja from "@spy4x/time/rrule-words/ja"
 * import { createTranslator } from "@spy4x/platform/universal/i18n"
 *
 * const t = createTranslator({ language: "ja", catalogs: [{ source: en, translation: ja }] })
 * ```
 *
 * @module
 */

/** The words of `describeRrule` in ja, translated from `./en.ts`, which explains every key. */
export default {
  "freq.daily": "毎日",
  "freq.weekly": "毎週",
  "freq.monthly": "毎月",
  "freq.yearly": "毎年",
  "interval.days": {
    "other": "{count}日ごと",
  },
  "interval.weeks": {
    "other": "{count}週間ごと",
  },
  "interval.months": {
    "other": "{count}か月ごと",
  },
  "interval.years": {
    "other": "{count}年ごと",
  },
  "on.weekdays": "{rule}（{days}）",
  "on.everyWeekday": "{rule}、毎週{days}曜日",
  "on.nthWeekdays": "{rule}、{days}",
  "on.monthDays": "{rule}、{days}",
  "when.monthDays": "{rule}（{days}の場合のみ）",
  "in.months": "{rule}（{months}）",
  "count": {
    "other": "{rule}、{count}回",
  },
  "until": "{rule}、{date}まで",
  "monthDay": "{day}日",
  "monthDay.inList": "{day}日",
  "monthDays.list": "{days}",
  "monthEnd.clip": "{rule}（その日がない月は末日）",
  "monthDay.last": "末日",
  "monthDay.fromEnd": "末日から数えて{nth}日目",
  "ordinalNumber.one": "{number}",
  "ordinalNumber.two": "{number}",
  "ordinalNumber.few": "{number}",
  "ordinalNumber.other": "{number}",
  "gender.monday": "masculine",
  "gender.tuesday": "masculine",
  "gender.wednesday": "masculine",
  "gender.thursday": "masculine",
  "gender.friday": "masculine",
  "gender.saturday": "masculine",
  "gender.sunday": "masculine",
  "nth.1.masculine": "第1{weekday}",
  "nth.2.masculine": "第2{weekday}",
  "nth.3.masculine": "第3{weekday}",
  "nth.4.masculine": "第4{weekday}",
  "nth.5.masculine": "第5{weekday}",
  "nth.-1.masculine": "最終{weekday}",
  "nth.-2.masculine": "最後から2番目の{weekday}",
  "nth.-3.masculine": "最後から3番目の{weekday}",
  "nth.-4.masculine": "最後から4番目の{weekday}",
  "nth.-5.masculine": "最後から5番目の{weekday}",
  "nth.every.masculine": "毎週{weekday}",
  "nth.1.feminine": "第1{weekday}",
  "nth.2.feminine": "第2{weekday}",
  "nth.3.feminine": "第3{weekday}",
  "nth.4.feminine": "第4{weekday}",
  "nth.5.feminine": "第5{weekday}",
  "nth.-1.feminine": "最終{weekday}",
  "nth.-2.feminine": "最後から2番目の{weekday}",
  "nth.-3.feminine": "最後から3番目の{weekday}",
  "nth.-4.feminine": "最後から4番目の{weekday}",
  "nth.-5.feminine": "最後から5番目の{weekday}",
  "nth.every.feminine": "毎週{weekday}",
  "nth.1.neuter": "第1{weekday}",
  "nth.2.neuter": "第2{weekday}",
  "nth.3.neuter": "第3{weekday}",
  "nth.4.neuter": "第4{weekday}",
  "nth.5.neuter": "第5{weekday}",
  "nth.-1.neuter": "最終{weekday}",
  "nth.-2.neuter": "最後から2番目の{weekday}",
  "nth.-3.neuter": "最後から3番目の{weekday}",
  "nth.-4.neuter": "最後から4番目の{weekday}",
  "nth.-5.neuter": "最後から5番目の{weekday}",
  "nth.every.neuter": "毎週{weekday}",
}
