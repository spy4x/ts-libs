import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"

import { withRetry } from "./install-retry.ts"

/** A runner that returns `codes` in order, and records its calls and the sleeps between them. */
function scripted(codes: number[]) {
  const calls: number[] = []
  const sleeps: number[] = []
  const lines: string[] = []
  const run = () => {
    calls.push(calls.length + 1)
    return Promise.resolve(codes[calls.length - 1])
  }
  const options = {
    sleep: (ms: number) => {
      sleeps.push(ms)
      return Promise.resolve()
    },
    log: (line: string) => {
      lines.push(line)
    },
  }
  return { run, options, calls, sleeps, lines }
}

describe("withRetry", () => {
  it("runs once and never sleeps when the first attempt passes", async () => {
    const s = scripted([0])
    expect(await withRetry("install", s.run, s.options)).toBe(0)
    expect(s.calls.length).toBe(1)
    expect(s.sleeps).toEqual([])
    expect(s.lines).toEqual(["install attempt 1/3: exit=0"])
  })

  it("passes on the second attempt after one pause of ten seconds", async () => {
    const s = scripted([1, 0])
    expect(await withRetry("install", s.run, s.options)).toBe(0)
    expect(s.calls.length).toBe(2)
    expect(s.sleeps).toEqual([10_000])
  })

  it("passes on the third attempt after two failures", async () => {
    const s = scripted([1, 1, 0])
    expect(await withRetry("install", s.run, s.options)).toBe(0)
    expect(s.calls.length).toBe(3)
  })

  it("stops after three failures and returns the last exit code", async () => {
    const s = scripted([1, 2, 3, 0])
    expect(await withRetry("install", s.run, s.options)).toBe(3)
    expect(s.calls.length).toBe(3)
    expect(s.sleeps).toEqual([10_000, 10_000])
    expect(s.lines).toEqual([
      "install attempt 1/3: exit=1",
      "install attempt 2/3: exit=2",
      "install attempt 3/3: exit=3",
    ])
  })
})
