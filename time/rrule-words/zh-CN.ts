/**
 * The words of `describeRrule` in Simplified Chinese. Pass them as the `translation` of a translator:
 *
 * ```ts
 * import en from "@spy4x/time/rrule-words/en"
 * import zhCN from "@spy4x/time/rrule-words/zh-CN"
 * import { createTranslator } from "@spy4x/platform/universal/i18n"
 *
 * const t = createTranslator({ language: "zh-CN", catalogs: [{ source: en, translation: zhCN }] })
 * ```
 *
 * @module
 */

/** The words of `describeRrule` in zh-CN, translated from `./en.ts`, which explains every key. */
export default {
  "freq.daily": "每天",
  "freq.weekly": "每周",
  "freq.monthly": "每月",
  "freq.yearly": "每年",
  "interval.days": {
    "other": "每{count}天",
  },
  "interval.weeks": {
    "other": "每{count}周",
  },
  "interval.months": {
    "other": "每{count}个月",
  },
  "interval.years": {
    "other": "每{count}年",
  },
  "on.weekdays": "{rule}的{days}",
  "on.everyWeekday": "{rule}的每个{days}",
  "on.nthWeekdays": "{rule}的{days}",
  "on.monthDays": "{rule}的{days}",
  "when.monthDays": "{rule}（仅限{days}）",
  "in.months": "{rule}，仅限{months}",
  "count": {
    "other": "{rule}，共{count}次",
  },
  "until": "{rule}，直到{date}",
  "monthDay": "{day}日",
  "monthDay.inList": "{day}日",
  "monthDays.list": "{days}",
  "monthEnd.clip": "{rule}（当月没有这一天时为最后一天）",
  "monthDay.last": "最后一天",
  "monthDay.fromEnd": "倒数第{nth}天",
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
  "nth.1.masculine": "第一个{weekday}",
  "nth.2.masculine": "第二个{weekday}",
  "nth.3.masculine": "第三个{weekday}",
  "nth.4.masculine": "第四个{weekday}",
  "nth.5.masculine": "第五个{weekday}",
  "nth.-1.masculine": "最后一个{weekday}",
  "nth.-2.masculine": "倒数第二个{weekday}",
  "nth.-3.masculine": "倒数第三个{weekday}",
  "nth.-4.masculine": "倒数第四个{weekday}",
  "nth.-5.masculine": "倒数第五个{weekday}",
  "nth.every.masculine": "每个{weekday}",
  "nth.1.feminine": "第一个{weekday}",
  "nth.2.feminine": "第二个{weekday}",
  "nth.3.feminine": "第三个{weekday}",
  "nth.4.feminine": "第四个{weekday}",
  "nth.5.feminine": "第五个{weekday}",
  "nth.-1.feminine": "最后一个{weekday}",
  "nth.-2.feminine": "倒数第二个{weekday}",
  "nth.-3.feminine": "倒数第三个{weekday}",
  "nth.-4.feminine": "倒数第四个{weekday}",
  "nth.-5.feminine": "倒数第五个{weekday}",
  "nth.every.feminine": "每个{weekday}",
  "nth.1.neuter": "第一个{weekday}",
  "nth.2.neuter": "第二个{weekday}",
  "nth.3.neuter": "第三个{weekday}",
  "nth.4.neuter": "第四个{weekday}",
  "nth.5.neuter": "第五个{weekday}",
  "nth.-1.neuter": "最后一个{weekday}",
  "nth.-2.neuter": "倒数第二个{weekday}",
  "nth.-3.neuter": "倒数第三个{weekday}",
  "nth.-4.neuter": "倒数第四个{weekday}",
  "nth.-5.neuter": "倒数第五个{weekday}",
  "nth.every.neuter": "每个{weekday}",
}
