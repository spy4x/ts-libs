/**
 * Throws a `RangeError` unless `firstWeekday` is a whole number from `1` (Monday) to `7` (Sunday).
 *
 * Internal to `@spy4x/time`: shared by `period.ts` and `locale.ts`, exported by neither entry.
 */
export function checkFirstWeekday(firstWeekday: number): void {
  if (!Number.isInteger(firstWeekday) || firstWeekday < 1 || firstWeekday > 7) {
    throw new RangeError(`firstWeekday must be a whole number from 1 to 7, got ${firstWeekday}`)
  }
}
