import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { durationMs, readDuration } from "./ical-duration-read.ts"

describe("readDuration", () => {
  it("splits a duration into weeks, days, hours, minutes and seconds", () => {
    expect(readDuration("P1DT2H3M4S")).toEqual({
      negative: false,
      units: [undefined, 1, 2, 3, 4],
    })
  })

  it("reads any case and ignores surrounding space", () => {
    expect(readDuration("  p1dt2h ")).toEqual({
      negative: false,
      units: [undefined, 1, 2, undefined, undefined],
    })
  })

  it("reads weeks next to days", () => {
    expect(readDuration("P1W2D")).toEqual({
      negative: false,
      units: [1, 2, undefined, undefined, undefined],
    })
  })

  it("reads a time that skips a unit", () => {
    expect(readDuration("PT1H1S")?.units).toEqual([undefined, undefined, 1, undefined, 1])
  })

  it("reads the sign", () => {
    expect(readDuration("-PT15M")?.negative).toBe(true)
    expect(readDuration("+PT15M")?.negative).toBe(false)
  })

  it("refuses a T with no time after it", () => {
    expect(readDuration("P1DT")).toBeUndefined()
    expect(readDuration("p1dt")).toBeUndefined()
  })

  it("refuses a duration with no unit", () => {
    expect(readDuration("P")).toBeUndefined()
    expect(readDuration("PT")).toBeUndefined()
  })

  it("refuses text outside the grammar", () => {
    expect(readDuration("")).toBeUndefined()
    expect(readDuration("1D")).toBeUndefined()
    expect(readDuration("P1H")).toBeUndefined()
    expect(readDuration("PT1.5H")).toBeUndefined()
  })
})

describe("durationMs", () => {
  it("adds hours, minutes and seconds", () => {
    expect(durationMs(readDuration("PT1H2M3S")!)).toBe(3_723_000)
  })

  it("counts a day as 24 hours and a week as 168 hours", () => {
    expect(durationMs(readDuration("P1D")!)).toBe(24 * 3_600_000)
    expect(durationMs(readDuration("P1W")!)).toBe(168 * 3_600_000)
  })

  it("is negative for a negative duration", () => {
    expect(durationMs(readDuration("-P1DT1H")!)).toBe(-25 * 3_600_000)
  })

  it("is zero for a duration of zero", () => {
    expect(durationMs(readDuration("PT0S")!)).toBe(0)
  })
})
