/**
 * Speed checks that a loaded machine cannot fail (#1053).
 *
 * A fixed time budget fails when the machine is busy, although nothing is slow. Growth does not
 * depend on load: linear code takes about as long for one input of size `large` as for
 * `large / small` inputs of size `small`, while quadratic code takes `large / small` times longer.
 */

import { AssertionError } from "@std/assert"

/** Options of {@link assertLinearGrowth}. */
export interface GrowthOptions {
  /** The small input size. */
  small: number
  /** The large input size: a whole multiple of `small`, and more than `maxRatio` times it. */
  large: number
  /**
   * How much slower the large run may be than the same work in small runs. Defaults to 4. Under
   * 1, it checks that a cap stops the time from growing at all.
   */
  maxRatio?: number
  /** Most rounds of measurements; each side's fastest one counts. Defaults to 5. */
  rounds?: number
  /** Names the input in the failure message. */
  label?: string
  /** The clock, in milliseconds. Defaults to `performance.now`. */
  now?: () => number
}

/** The small runs' time is rounded up to this, below which a timer's noise dominates. */
const FLOOR_MS = 5

/**
 * Asserts that `run` grows about linearly with its input size. Each round times
 * `large / small` runs on `small`, then one run on `large`; each side keeps its fastest round,
 * so one slow moment does not fail the check, and the first round within the ratio passes it.
 * Throws when after every round the large run still takes more than `maxRatio` times as long as
 * the small runs: about 1 for linear code, `large / small` for quadratic code. The small runs
 * count as at least 5 ms, so a large run under `maxRatio` × 5 ms passes whatever its growth:
 * choose `large` so that quadratic code would take well over that.
 */
export async function assertLinearGrowth(
  run: (size: number) => unknown,
  { small, large, maxRatio = 4, rounds = 5, label, now = () => performance.now() }: GrowthOptions,
): Promise<void> {
  const times = large / small
  if (!Number.isInteger(times) || times <= maxRatio) {
    throw new Error(`large (${large}) must be a whole multiple of small (${small}) over maxRatio`)
  }
  let smallBest = Infinity
  let largeBest = Infinity
  for (let round = 0; round < rounds; round++) {
    const start = now()
    for (let i = 0; i < times; i++) await run(small)
    const middle = now()
    await run(large)
    smallBest = Math.min(smallBest, middle - start)
    largeBest = Math.min(largeBest, now() - middle)
    if (largeBest <= maxRatio * Math.max(smallBest, FLOOR_MS)) return
  }
  throw new AssertionError(
    `${label ? `${label}: ` : ""}one run on ${large} took ${largeBest.toFixed(1)} ms, ` +
      `${times} runs on ${small} took ${smallBest.toFixed(1)} ms; at most ${maxRatio}x allowed`,
  )
}
