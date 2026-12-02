import { assertEquals, AssertionError, assertRejects } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import { assertLinearGrowth } from "./growth.ts"

/** A clock that moves only when the code under test "works": by `cost(size)` per run. */
function fakeWork(cost: (size: number) => number, spikes: number[] = []) {
  let clock = 0
  let calls = 0
  return {
    now: () => clock,
    run: (size: number) => void (clock += cost(size) + (spikes[calls++] ?? 0)),
  }
}

describe("assertLinearGrowth", () => {
  it("passes linear code", async () => {
    const work = fakeWork((size) => size)
    await assertLinearGrowth(work.run, { small: 100, large: 1000, now: work.now })
  })

  it("passes n log n code", async () => {
    const work = fakeWork((size) => size * Math.log2(size))
    await assertLinearGrowth(work.run, { small: 1000, large: 10_000, now: work.now })
  })

  it("fails quadratic code", async () => {
    const work = fakeWork((size) => size * size)
    await assertRejects(
      () => assertLinearGrowth(work.run, { small: 100, large: 1000, now: work.now }),
      AssertionError,
      "one run on 1000 took 1000000.0 ms, 10 runs on 100 took 100000.0 ms",
    )
  })

  it("keeps the fastest round, so a slow moment in one round does not fail linear code", async () => {
    // The first large run (the 11th call) is held up 50,000 ms by a busy machine.
    const spikes = Array(11).fill(0)
    spikes[10] = 50_000
    const work = fakeWork((size) => size, spikes)
    await assertLinearGrowth(work.run, { small: 100, large: 1000, now: work.now })
  })

  it("stops after the first round within the ratio, and measures every round otherwise", async () => {
    const sizes: number[] = []
    const linear = fakeWork((size) => size)
    await assertLinearGrowth((size) => (sizes.push(size), linear.run(size)), {
      small: 100,
      large: 1000,
      now: linear.now,
    })
    assertEquals(sizes.length, 11)
    sizes.length = 0
    const quadratic = fakeWork((size) => size * size)
    await assertRejects(() =>
      assertLinearGrowth((size) => (sizes.push(size), quadratic.run(size)), {
        small: 100,
        large: 1000,
        rounds: 3,
        now: quadratic.now,
      })
    )
    assertEquals(sizes.length, 33)
  })

  it("with a ratio under 1, passes capped code and fails code whose time keeps growing", async () => {
    const capped = fakeWork((size) => Math.min(size, 100))
    await assertLinearGrowth(capped.run, {
      small: 100,
      large: 1000,
      maxRatio: 0.5,
      now: capped.now,
    })
    const linear = fakeWork((size) => size)
    await assertRejects(
      () =>
        assertLinearGrowth(linear.run, { small: 100, large: 1000, maxRatio: 0.5, now: linear.now }),
      AssertionError,
    )
  })

  it("names the input in the failure", async () => {
    const work = fakeWork((size) => size * size)
    await assertRejects(
      () => assertLinearGrowth(work.run, { small: 100, large: 1000, label: "tabs", now: work.now }),
      AssertionError,
      "tabs: one run",
    )
  })

  it("refuses sizes too close to tell linear from quadratic code", async () => {
    await assertRejects(() => assertLinearGrowth(() => {}, { small: 100, large: 400 }), Error)
    await assertRejects(() => assertLinearGrowth(() => {}, { small: 100, large: 550 }), Error)
  })
})
