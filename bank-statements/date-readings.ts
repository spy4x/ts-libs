/**
 * Telling date patterns that read the same cells differently from those that agree.
 *
 * @module
 */

import { type DatePattern, parseDateWithPattern } from "@spy4x/time/date"

/** The first of `patterns` for each different way they read all of `dates`, in their order. */
export function differentReadings(dates: string[], patterns: DatePattern[]): DatePattern[] {
  const readings = new Set<string>()
  return patterns.filter((pattern) => {
    const reading = JSON.stringify(dates.map((date) => parseDateWithPattern(date, pattern)))
    if (readings.has(reading)) return false
    readings.add(reading)
    return true
  })
}
