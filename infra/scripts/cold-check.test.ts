import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"

import { runTasks } from "./cold-check.ts"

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

describe("runTasks", () => {
  it("retries a failed install:frozen and goes on to the next task", async () => {
    const s = scripted({ "install:frozen": [1, 0], check: [0] })
    expect(await runTasks(["install:frozen", "check"], s.runTask, retry)).toBe(0)
    expect(s.calls).toEqual(["install:frozen", "install:frozen", "check"])
  })

  it("does not retry a failed check and stops with its exit code", async () => {
    const s = scripted({ check: [5, 0], "publish:dry": [0] })
    expect(await runTasks(["check", "publish:dry"], s.runTask, retry)).toBe(5)
    expect(s.calls).toEqual(["check"])
  })
})
