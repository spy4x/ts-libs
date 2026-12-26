import { expect } from "@std/expect"
import { FORMATTER_CACHE_LIMIT } from "./formatter-cache.ts"
import { isValidTimeZone } from "./tz.ts"

Deno.test("zone validation probes each spelling once until a miss clears the full cache", () => {
  const original = Intl.DateTimeFormat
  let probes = 0
  Intl.DateTimeFormat = new Proxy(original, {
    construct(target, args) {
      probes++
      return Reflect.construct(target, args)
    },
  })
  try {
    // @ts-expect-error Untyped input must never reach Intl.
    expect(isValidTimeZone(undefined)).toBe(false)
    expect(probes).toBe(0)

    const cases = [["UTC", true], ["utc", true], ["No/Such", false], ["", false]] as const
    for (const [zone, valid] of cases) {
      const before = probes
      expect(isValidTimeZone(zone)).toBe(valid)
      expect(probes).toBe(before + 1)
      expect(isValidTimeZone(zone)).toBe(valid)
      expect(probes).toBe(before + 1)
    }

    for (let i = cases.length; i < FORMATTER_CACHE_LIMIT; i++) {
      expect(isValidTimeZone(`Invalid/${i}`)).toBe(false)
    }
    expect(isValidTimeZone("UTC")).toBe(true)
    expect(probes).toBe(FORMATTER_CACHE_LIMIT)
    expect(isValidTimeZone("Europe/Berlin")).toBe(true)
    expect(probes).toBe(FORMATTER_CACHE_LIMIT + 1)
    expect(isValidTimeZone("UTC")).toBe(true)
    expect(probes).toBe(FORMATTER_CACHE_LIMIT + 2)
    expect(isValidTimeZone("Europe/Berlin")).toBe(true)
    expect(probes).toBe(FORMATTER_CACHE_LIMIT + 2)
    const before = probes
    for (const length of [128, 128, 129, 129]) {
      expect(isValidTimeZone("x".repeat(length))).toBe(false)
    }
    expect(probes).toBe(before + 3)
  } finally {
    Intl.DateTimeFormat = original
  }
})
