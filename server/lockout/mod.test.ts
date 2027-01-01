import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { MemoryLockoutStore } from "./memory-store.ts"
import {
  beginCheck,
  createLockout,
  DEFAULT_LOCKOUT_POLICY,
  lockDelayMs,
  type LockoutPolicy,
  resolveLockoutPolicy,
} from "./mod.ts"

const { freeFailures, firstLockMs, maxLockMs } = DEFAULT_LOCKOUT_POLICY
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const NOW = Date.UTC(2001, 0, 1)

describe("lockDelayMs", () => {
  it("lets the first five wrong guesses through with no wait", () => {
    for (let failures = 0; failures <= freeFailures; failures++) {
      expect(lockDelayMs(failures)).toBe(0)
    }
  })

  it("waits 15 minutes after the sixth wrong guess and doubles for each one after", () => {
    expect([6, 7, 8, 9].map((failures) => lockDelayMs(failures))).toEqual([
      15 * MINUTE,
      30 * MINUTE,
      60 * MINUTE,
      120 * MINUTE,
    ])
  })

  it("never waits longer than one day, however many guesses were wrong", () => {
    expect(lockDelayMs(12)).toBe(16 * HOUR)
    expect(lockDelayMs(13)).toBe(24 * HOUR)
    expect(lockDelayMs(1_000_000)).toBe(maxLockMs)
    expect(lockDelayMs(Number.MAX_SAFE_INTEGER)).toBe(maxLockMs)
  })

  it("keeps the best burst-then-wait guesser under 600 guesses and a 1% chance a year", () => {
    // A guesser either tries again the moment each lock ends, or makes `burst` guesses that way and
    // then waits out the quiet reset, so the count starts again from 0. Try every burst length.
    const year = 365 * 24 * HOUR
    const guessesInAYear = (burst: number): number => {
      let now = 0
      let guesses = 0
      let streak = 0
      while (now < year) {
        guesses += 1
        streak += 1
        if (streak === burst) {
          now += DEFAULT_LOCKOUT_POLICY.quietResetMs
          streak = 0
        } else {
          now += lockDelayMs(streak)
        }
      }
      return guesses
    }
    const best = Math.max(
      guessesInAYear(Infinity),
      ...Array.from({ length: 40 }, (_, index) => guessesInAYear(index + 1)),
    )
    expect(best).toBeGreaterThan(guessesInAYear(Infinity))
    expect(best).toBeLessThan(600)
    expect(1 - (1 - 3 / 1_000_000) ** best).toBeLessThan(0.01)
  })

  it("follows a custom policy's budget, first lock and cap", () => {
    const policy: LockoutPolicy = {
      freeFailures: 0,
      firstLockMs: 1000,
      maxLockMs: 3000,
      quietResetMs: HOUR,
    }
    expect([0, 1, 2, 3, 4].map((failures) => lockDelayMs(failures, policy))).toEqual([
      0,
      1000,
      2000,
      3000,
      3000,
    ])
  })

  it("reaches a maximum lock more than 30 doublings above the first", () => {
    const policy = { freeFailures: 0, firstLockMs: 1, maxLockMs: 2 ** 40, quietResetMs: HOUR }
    expect(lockDelayMs(36, policy)).toBe(2 ** 35)
    expect(lockDelayMs(41, policy)).toBe(2 ** 40)
    expect(lockDelayMs(5000, policy)).toBe(2 ** 40)
  })
})

describe("resolveLockoutPolicy", () => {
  it("fills every number the caller left out from the defaults", () => {
    expect(resolveLockoutPolicy()).toEqual(DEFAULT_LOCKOUT_POLICY)
    expect(resolveLockoutPolicy({ freeFailures: 3, maxLockMs: undefined })).toEqual({
      ...DEFAULT_LOCKOUT_POLICY,
      freeFailures: 3,
    })
  })

  it("accepts a maximum lock of exactly one year", () => {
    expect(resolveLockoutPolicy({ maxLockMs: 365 * 24 * HOUR }).maxLockMs).toBe(365 * 24 * HOUR)
  })

  it("refuses a negative, fractional or zero number, a maximum below the first lock or over a year", () => {
    for (
      const overrides of [
        { maxLockMs: 365 * 24 * HOUR + 1 },
        { freeFailures: -1 },
        { freeFailures: 1.5 },
        { firstLockMs: 0 },
        { quietResetMs: Number.NaN },
        { firstLockMs: 2 * HOUR, maxLockMs: HOUR },
      ]
    ) {
      expect(() => resolveLockoutPolicy(overrides)).toThrow(TypeError)
    }
  })
})

describe("beginCheck", () => {
  it("stamps the first counted check, so the quiet reset can forget one whose fail never ran", () => {
    const step = beginCheck({ failures: 0, lockedUntil: null, lastFailureAt: null }, NOW)
    expect(step).toEqual({
      next: { failures: 1, lockedUntil: null, lastFailureAt: NOW },
      waitMs: 0,
    })
    const later = NOW + DEFAULT_LOCKOUT_POLICY.quietResetMs
    expect(beginCheck({ failures: 4, lockedUntil: null, lastFailureAt: NOW }, later).next)
      .toEqual({ failures: 1, lockedUntil: null, lastFailureAt: later })
  })

  it("keeps the stamp of the last wrong guess while the count grows", () => {
    const step = beginCheck({ failures: 2, lockedUntil: null, lastFailureAt: NOW - HOUR }, NOW)
    expect(step.next).toEqual({ failures: 3, lockedUntil: null, lastFailureAt: NOW - HOUR })
  })

  it("sets the lock in advance when the counted check is past the budget", () => {
    const state = { failures: freeFailures, lockedUntil: null, lastFailureAt: NOW }
    expect(beginCheck(state, NOW).next?.lockedUntil).toBe(NOW + firstLockMs)
  })

  it("writes nothing and returns the time left while a lock runs", () => {
    const state = { failures: 9, lockedUntil: NOW + MINUTE, lastFailureAt: NOW }
    expect(beginCheck(state, NOW)).toEqual({ next: undefined, waitMs: MINUTE })
  })
})

describe("createLockout", () => {
  it("refuses an invalid policy when it is built", () => {
    expect(() => createLockout({ store: new MemoryLockoutStore(), firstLockMs: -1 })).toThrow(
      TypeError,
    )
  })

  it("rejects an empty, overlong or non-integer subject without touching the store", async () => {
    const store = new MemoryLockoutStore()
    const lockout = createLockout({ store })
    for (const subject of ["", Number.NaN, 1.5, 2 ** 60, "x".repeat(256)]) {
      await expect(lockout.begin(subject)).rejects.toThrow(TypeError)
      await expect(lockout.fail(subject)).rejects.toThrow(TypeError)
      await expect(lockout.refund(subject)).rejects.toThrow(TypeError)
      expect(store.get(subject)).toBeUndefined()
    }
  })

  it("applies a policy passed as options", async () => {
    const store = new MemoryLockoutStore()
    const lockout = createLockout({
      store,
      clock: { now: () => NOW },
      freeFailures: 0,
      firstLockMs: 1000,
    })
    expect(await lockout.begin(7)).toBe(0)
    expect(await lockout.begin(7)).toBe(1000)
  })
})

describe("createLockout with devices", () => {
  const SECRET = "test-device-secret-at-least-32-characters"
  const DAY = 24 * HOUR

  /** A lockout keyed by names, with a device store, over a clock the test moves. */
  const setUp = () => {
    const clock = { at: NOW, now: () => clock.at }
    const store = new MemoryLockoutStore()
    const deviceStore = new MemoryLockoutStore()
    const lockout = createLockout({ store, clock, devices: { secret: SECRET, store: deviceStore } })
    return { clock, store, deviceStore, lockout }
  }

  /** Wrong secrets for `subject`, with `check`, until the first lock is set. */
  const guessPastBudget = async (
    lockout: ReturnType<typeof setUp>["lockout"],
    subject: string,
    check?: { device: string },
  ) => {
    for (let guess = 0; guess <= freeFailures; guess++) {
      expect(await lockout.begin(subject, check)).toBe(0)
      await lockout.fail(subject, check)
    }
  }

  /**
   * 30 days of a stranger sending one wrong secret for `ann` the moment each lock ends. When
   * `ownerToken` is given, the owner tries the right secret with it one minute after each stranger
   * request. Returns the stranger's wrong guesses and how often the owner was let in and refused.
   */
  const playAttack = async (
    ownerToken?: (lockout: ReturnType<typeof setUp>["lockout"]) => Promise<string>,
  ) => {
    const { clock, store, lockout } = setUp()
    const device = ownerToken && await ownerToken(lockout)
    let guesses = 0
    let ownerIn = 0
    let ownerRefused = 0
    while (clock.at < NOW + 30 * DAY) {
      const started = clock.at
      expect(await lockout.begin("ann")).toBe(0)
      await lockout.fail("ann")
      guesses += 1
      if (device !== undefined) {
        clock.at = started + MINUTE
        if ((await lockout.begin("ann", { device })) === 0) {
          await lockout.refund("ann", { device })
          ownerIn += 1
        } else ownerRefused += 1
      }
      clock.at = Math.max(store.get("ann")?.lockedUntil ?? 0, started + 2 * MINUTE)
    }
    return { guesses, ownerIn, ownerRefused }
  }

  it("lets the owner's known device in all 30 days of a stranger re-locking the name", async () => {
    const withOwner = await playAttack(async (lockout) => {
      expect(await lockout.begin("ann")).toBe(0)
      await lockout.refund("ann")
      return await lockout.rememberDevice("ann")
    })
    const strangerAlone = await playAttack()
    expect(withOwner.ownerRefused).toBe(0)
    expect(withOwner.ownerIn).toBe(withOwner.guesses)
    expect(withOwner.guesses).toBe(strangerAlone.guesses)
    expect(withOwner.guesses).toBeGreaterThan(30)
    expect(withOwner.guesses).toBeLessThan(45)
  })

  it("gives a token made for one subject no exemption on another", async () => {
    const { lockout } = setUp()
    const annToken = await lockout.rememberDevice("ann")
    await guessPastBudget(lockout, "ann")
    await guessPastBudget(lockout, "bob")
    expect(await lockout.begin("ann", { device: annToken })).toBe(0)
    expect(await lockout.begin("bob", { device: annToken })).toBe(firstLockMs)
  })

  it("locks a device that guesses wrong on its own counter, apart from the subject's", async () => {
    const { clock, store, lockout } = setUp()
    const device = await lockout.rememberDevice("ann")
    await guessPastBudget(lockout, "ann", { device })
    expect(await lockout.begin("ann", { device })).toBe(firstLockMs)
    expect(store.get("ann")).toBeUndefined()

    // A stranger still gets the subject's whole budget, and their lock does not reach the device.
    await guessPastBudget(lockout, "ann")
    clock.at += firstLockMs
    expect(await lockout.begin("ann")).toBe(0)
    await lockout.fail("ann")
    expect(await lockout.begin("ann")).toBe(2 * firstLockMs)
    expect(await lockout.begin("ann", { device })).toBe(0)
  })

  it("keeps a check with a garbage or tampered token on the subject's lock", async () => {
    const { lockout } = setUp()
    const token = await lockout.rememberDevice("ann")
    // A character in the middle of the signature, where every bit counts.
    const at = token.length - 20
    const tampered = token.slice(0, at) + (token[at] === "A" ? "B" : "A") + token.slice(at + 1)
    await guessPastBudget(lockout, "ann")
    for (const device of ["", "garbage", tampered, `${token}.extra`]) {
      expect(await lockout.begin("ann", { device })).toBe(firstLockMs)
    }
  })

  it("ignores a device token when the devices option is missing, and refuses to make one", async () => {
    const { lockout } = setUp()
    const token = await lockout.rememberDevice("ann")
    const plain = createLockout({ store: new MemoryLockoutStore(), clock: { now: () => NOW } })
    await guessPastBudget(plain, "ann")
    expect(await plain.begin("ann", { device: token })).toBe(firstLockMs)
    await expect(plain.rememberDevice("ann")).rejects.toThrow("devices option")
  })
})

describe("createLockout with normalizeSubject", () => {
  const SECRET = "test-device-secret-at-least-32-characters"
  const normalize = (subject: string | number) =>
    typeof subject === "string" ? subject.trim().toLowerCase() : subject

  const setUp = (normalizeSubject = normalize) => {
    const clock = { at: NOW, now: () => clock.at }
    const store = new MemoryLockoutStore()
    const deviceStore = new MemoryLockoutStore()
    const lockout = createLockout({
      store,
      clock,
      normalizeSubject,
      devices: { secret: SECRET, store: deviceStore },
    })
    return { clock, store, deviceStore, lockout }
  }

  it("shares one counter across casing/whitespace in begin, fail and refund", async () => {
    const clock = { at: NOW, now: () => clock.at }
    const store = new MemoryLockoutStore()
    const lockout = createLockout({
      store,
      clock,
      freeFailures: 1,
      firstLockMs: 1000,
      normalizeSubject: normalize,
    })

    expect(await lockout.begin("Ann@Example.com")).toBe(0)
    clock.at = NOW + 500
    await lockout.fail("  ANN@example.com  ")
    expect(store.get("ann@example.com")?.lastFailureAt).toBe(NOW + 500)
    expect(await lockout.begin(" ann@EXAMPLE.com ")).toBe(0)
    expect(await lockout.begin("ann@example.com")).toBe(1000)
    expect(store.get("Ann@Example.com")).toBeUndefined()

    await lockout.refund("  ANN@EXAMPLE.COM\t")
    expect(store.get("ann@example.com")?.failures).toBe(1)
    expect(await lockout.begin("ann@example.com")).toBe(0)
  })

  it("binds and verifies device tokens across normalised subject variants", async () => {
    const { store, deviceStore, lockout } = setUp()
    const annToken = await lockout.rememberDevice("Ann@Example.com")
    for (const subject of ["ann@example.com", "bob@example.com"]) {
      for (let guess = 0; guess <= freeFailures; guess++) {
        expect(await lockout.begin(subject)).toBe(0)
        await lockout.fail(subject)
      }
    }
    let deviceUpdates = 0
    const origDeviceUpdate = deviceStore.update.bind(deviceStore)
    deviceStore.update = (subject, change) => {
      deviceUpdates += 1
      return origDeviceUpdate(subject, change)
    }
    expect(await lockout.begin("ann@example.com", { device: annToken })).toBe(0)
    expect(await lockout.begin("  ann@EXAMPLE.com  ", { device: annToken })).toBe(0)
    expect(deviceUpdates).toBe(2)
    expect(store.get("  ann@EXAMPLE.com  ")).toBeUndefined()
    expect(await lockout.begin("bob@example.com", { device: annToken })).toBe(firstLockMs)
  })

  it("accepts a padded string over 255 characters once normalisation bounds it", async () => {
    const { store, lockout } = setUp()
    const padded = `${" ".repeat(100)}${"A".repeat(200)}${" ".repeat(100)}`
    const normalized = "a".repeat(200)
    expect(await lockout.begin(padded)).toBe(0)
    await lockout.fail(padded)
    await lockout.refund(padded)
    const token = await lockout.rememberDevice(padded)
    expect(typeof token).toBe("string")
    expect(store.get(normalized)?.failures).toBe(0)
  })

  it("rejects subjects normalising to invalid values without touching stores", async () => {
    const invalid = new Map<string | number, string | number>([
      ["empty", ""],
      ["overlong", "x".repeat(256)],
      ["nan", Number.NaN],
      ["float", 1.5],
      ["big", 2 ** 60],
    ])
    const { store, deviceStore, lockout } = setUp((subject) => invalid.get(subject) ?? subject)
    const seedToken = await lockout.rememberDevice("seed")
    let storeUpdates = 0
    let deviceUpdates = 0
    const origStoreUpdate = store.update.bind(store)
    const origDeviceUpdate = deviceStore.update.bind(deviceStore)
    store.update = (subject, change) => {
      storeUpdates += 1
      return origStoreUpdate(subject, change)
    }
    deviceStore.update = (subject, change) => {
      deviceUpdates += 1
      return origDeviceUpdate(subject, change)
    }

    for (const subject of invalid.keys()) {
      await expect(lockout.begin(subject, { device: seedToken })).rejects.toThrow(TypeError)
      await expect(lockout.fail(subject, { device: seedToken })).rejects.toThrow(TypeError)
      await expect(lockout.refund(subject, { device: seedToken })).rejects.toThrow(TypeError)
      await expect(lockout.rememberDevice(subject)).rejects.toThrow(TypeError)
      expect(store.get(subject)).toBeUndefined()
    }
    expect(storeUpdates).toBe(0)
    expect(deviceUpdates).toBe(0)
  })

  it("passes numeric subjects through when normalizeSubject preserves them", async () => {
    const seen: Array<string | number> = []
    const { store, lockout } = setUp((subject) => {
      seen.push(subject)
      return normalize(subject)
    })
    expect(await lockout.begin(42)).toBe(0)
    await lockout.fail(42)
    await lockout.refund(42)
    const token = await lockout.rememberDevice(42)
    expect(seen).toEqual([42, 42, 42, 42])
    expect(store.get(42)?.failures).toBe(0)
    for (let guess = 0; guess <= freeFailures; guess++) {
      expect(await lockout.begin(42)).toBe(0)
      await lockout.fail(42)
    }
    expect(await lockout.begin(42, { device: token })).toBe(0)
  })

  it("keeps distinct casings separate when normalizeSubject is omitted", async () => {
    const store = new MemoryLockoutStore()
    const deviceStore = new MemoryLockoutStore()
    const lockout = createLockout({
      store,
      clock: { now: () => NOW },
      freeFailures: 0,
      firstLockMs: 1000,
      devices: { secret: SECRET, store: deviceStore },
    })
    expect(await lockout.begin("Ann@Example.com")).toBe(0)
    expect(await lockout.begin("Ann@Example.com")).toBe(1000)
    expect(await lockout.begin("ann@example.com")).toBe(0)
    const token = await lockout.rememberDevice("Ann@Example.com")
    expect(await lockout.begin("ann@example.com")).toBe(1000)
    expect(await lockout.begin("Ann@Example.com", { device: token })).toBe(0)
    expect(await lockout.begin("ann@example.com", { device: token })).toBe(1000)
  })
})
