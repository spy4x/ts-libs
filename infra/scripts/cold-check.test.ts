import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"

import { withProperties } from "@integration-testing"
import { changedLockfiles, runTasks } from "./cold-check.ts"

/** A task runner that returns each task's scripted codes in order, and records every call. */
function scripted(codes: Record<string, number[]>) {
  const calls: string[] = []
  const runTask = (task: string) => {
    calls.push(task)
    return Promise.resolve(codes[task].shift() ?? 0)
  }
  return { runTask, calls }
}

const retry = { sleep: () => Promise.resolve(), log: () => {} }

/** Runs `runTasks` with `console.log` recorded instead of printed. */
async function run(tasks: string[], runTask: (task: string) => Promise<number>) {
  const lines: string[] = []
  const code = await withProperties(
    console,
    { log: (line: string) => lines.push(line) },
    () => runTasks(tasks, runTask, retry),
  )
  return { code, lines }
}

describe("runTasks", () => {
  it("retries a failed install:frozen and goes on to the next task", async () => {
    const s = scripted({ "install:frozen": [1, 0], check: [0] })
    const { code, lines } = await run(["install:frozen", "check"], s.runTask)
    expect(code).toBe(0)
    expect(s.calls).toEqual(["install:frozen", "install:frozen", "check"])
    expect(lines).toEqual(["cold install:frozen: exit=0", "cold check: exit=0"])
  })

  it("retries a failed install:frozen:bun and goes on to the next task", async () => {
    const s = scripted({ "install:frozen:bun": [1, 0], check: [0] })
    const { code, lines } = await run(["install:frozen:bun", "check"], s.runTask)
    expect(code).toBe(0)
    expect(s.calls).toEqual(["install:frozen:bun", "install:frozen:bun", "check"])
    expect(lines).toEqual(["cold install:frozen:bun: exit=0", "cold check: exit=0"])
  })

  it("does not retry a failed check and stops with its exit code", async () => {
    const s = scripted({ check: [5, 0], "publish:dry": [0] })
    const { code, lines } = await run(["check", "publish:dry"], s.runTask)
    expect(code).toBe(5)
    expect(s.calls).toEqual(["check"])
    expect(lines).toEqual(["cold check: exit=5"])
  })
})

describe("changedLockfiles", () => {
  it("returns empty when neither lockfile changes", () => {
    const state = { "deno.lock": "d1", "bun.lock": "b1" }
    expect(changedLockfiles(state, { ...state })).toEqual([])
  })

  it("reports deno.lock when it changes", () => {
    expect(
      changedLockfiles(
        { "deno.lock": "d1", "bun.lock": "b1" },
        { "deno.lock": "d2", "bun.lock": "b1" },
      ),
    ).toEqual(["deno.lock"])
  })

  it("reports bun.lock when it changes", () => {
    expect(
      changedLockfiles(
        { "deno.lock": "d1", "bun.lock": "b1" },
        { "deno.lock": "d1", "bun.lock": "b2" },
      ),
    ).toEqual(["bun.lock"])
  })
})
