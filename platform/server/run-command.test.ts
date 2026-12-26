// `runCommand` against a fake spawner: the root test task has no `--allow-run`.

import { describe, it } from "@std/testing/bdd"
import { FakeTime } from "@std/testing/time"
import { expect } from "@std/expect"
import { withProperties } from "@integration-testing"

import type { OsSignal } from "./process.ts"
import {
  type CommandSpawner,
  KILL_GRACE_MS,
  type NodeChildProcess,
  nodeSpawner,
  runCommand,
  type RunCommandOptions,
  type SpawnOptions,
} from "./run-command.ts"

const encode = (text: string) => new TextEncoder().encode(text)

function finishing(code: number, stdout: string, stderr: string): CommandSpawner {
  return () => ({
    output: () => Promise.resolve({ success: code === 0, code, ...bytes(stdout, stderr) }),
  })
}

function bytes(stdout: string, stderr: string) {
  return { stdout: encode(stdout), stderr: encode(stderr) }
}

describe("runCommand", () => {
  it("returns success, code 0 and the decoded output of a command that succeeds", async () => {
    const result = await runCommand(["echo", "héllo"], { spawn: finishing(0, "héllo\n", "") })
    expect(result).toEqual({ success: true, code: 0, stdout: "héllo\n", stderr: "" })
  })

  it("returns success false with the exit code, stdout and stderr on a non-zero exit", async () => {
    const result = await runCommand(["false"], { spawn: finishing(3, "partial", "boom") })
    expect(result).toEqual({ success: false, code: 3, stdout: "partial", stderr: "boom" })
    expect(result.error).toBeUndefined()
  })

  it("returns a readable error instead of throwing when the binary is missing", async () => {
    const spawn: CommandSpawner = () => {
      throw new Deno.errors.NotFound("No such file or directory (os error 2): no-such-binary")
    }
    const result = await runCommand(["no-such-binary"], { spawn })
    expect(result.success).toBe(false)
    expect(result.code).toBe(-1)
    expect(result.stdout).toBe("")
    expect(result.error).toContain("no-such-binary")
    expect(result.stderr).toBe(result.error!)
  })

  it("returns the error when the spawned process rejects while running", async () => {
    const spawn: CommandSpawner = () => ({ output: () => Promise.reject("denied") })
    const result = await runCommand(["x"], { spawn })
    expect(result).toEqual({
      success: false,
      code: -1,
      stdout: "",
      stderr: "denied",
      error: "denied",
    })
  })

  it("refuses an empty command without calling the spawner", async () => {
    let called = false
    const spawn: CommandSpawner = () => {
      called = true
      throw new Error("must not run")
    }
    for (const command of [[], [""]]) {
      const result = await runCommand(command, { spawn })
      expect(result.success).toBe(false)
      expect(result.error).toBe("no command given")
    }
    expect(called).toBe(false)
  })

  it("passes the program, its arguments, cwd and env to the spawner without a shell", async () => {
    const seen: { command: string; options: SpawnOptions }[] = []
    const spawn: CommandSpawner = (command, options) => {
      seen.push({ command, options })
      return { output: () => Promise.resolve({ success: true, code: 0, ...bytes("", "") }) }
    }
    await runCommand(["git", "log", "a b; rm"], { spawn, cwd: "/repo", env: { A: "1" } })
    expect(seen).toEqual([{
      command: "git",
      options: {
        args: ["log", "a b; rm"],
        cwd: "/repo",
        env: { A: "1" },
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      },
    }])
  })

  it("returns success false and the killing signal, never a throw, when the signal aborts", async () => {
    // Like `Deno.Command`, this fake runs until its signal aborts, then reports a SIGTERM death.
    const spawn: CommandSpawner = (_command, options) => ({
      output: () =>
        new Promise((resolve) => {
          options.signal?.addEventListener("abort", () =>
            resolve({ success: false, code: 143, signal: "SIGTERM", ...bytes("partial", "") }))
        }),
    })
    const controller = new AbortController()
    const pending = runCommand(["sleep", "60"], { spawn, signal: controller.signal })
    controller.abort()
    expect(await pending).toEqual({
      success: false,
      code: 143,
      stdout: "partial",
      stderr: "",
      signal: "SIGTERM",
    })
  })

  it("never starts the process when the signal is already aborted", async () => {
    let called = false
    const spawn: CommandSpawner = () => {
      called = true
      throw new Error("must not run")
    }
    const result = await runCommand(["rm", "-rf", "cache"], {
      spawn,
      signal: AbortSignal.abort(new Error("shutting down")),
    })
    expect(called).toBe(false)
    expect(result.success).toBe(false)
    expect(result.code).toBe(-1)
    expect(result.error).toBe("aborted before start: shutting down")
  })

  it("leaves signal out of the result of a process that exited on its own", async () => {
    const spawn: CommandSpawner = () => ({
      output: () => Promise.resolve({ success: false, code: 1, signal: null, ...bytes("", "") }),
    })
    const result = await runCommand(["false"], { spawn })
    expect("signal" in result).toBe(false)
  })

  it("gives the child no standard input when stdin is not set", async () => {
    const seen: SpawnOptions[] = []
    const spawn: CommandSpawner = (_command, options) => {
      seen.push(options)
      return { output: () => Promise.resolve({ success: true, code: 0, ...bytes("", "") }) }
    }
    await runCommand(["cat"], { spawn })
    expect(seen[0].stdin).toBe("null")
  })

  it("asks the spawner to kill the group only when killGroup is set", async () => {
    const seen: SpawnOptions[] = []
    const spawn: CommandSpawner = (_command, options) => {
      seen.push(options)
      return { output: () => Promise.resolve({ success: true, code: 0, ...bytes("", "") }) }
    }
    await runCommand(["cat"], { spawn, killGroup: true })
    await runCommand(["cat"], { spawn, killGroup: false })
    expect(seen.map((options) => options.killGroup)).toEqual([true, undefined])
  })

  it("asks the spawner to clear the environment only when clearEnv is set", async () => {
    const seen: SpawnOptions[] = []
    const spawn: CommandSpawner = (_command, options) => {
      seen.push(options)
      return { output: () => Promise.resolve({ success: true, code: 0, ...bytes("", "") }) }
    }
    await runCommand(["cat"], { spawn, clearEnv: true, env: { A: "1" } })
    await runCommand(["cat"], { spawn, clearEnv: false, env: { A: "1" } })
    await runCommand(["cat"], { spawn, env: { A: "1" } })
    expect(seen.map(({ clearEnv, env }) => ({ clearEnv, env }))).toEqual([
      { clearEnv: true, env: { A: "1" } },
      { clearEnv: undefined, env: { A: "1" } },
      { clearEnv: undefined, env: { A: "1" } },
    ])
  })

  it("passes stdin and the abort signal to the spawner when given", async () => {
    const seen: SpawnOptions[] = []
    const spawn: CommandSpawner = (_command, options) => {
      seen.push(options)
      return { output: () => Promise.resolve({ success: true, code: 0, ...bytes("", "") }) }
    }
    const signal = new AbortController().signal
    await runCommand(["cat"], { spawn, stdin: "inherit", signal })
    expect(seen[0].stdin).toBe("inherit")
    expect(seen[0].signal).toBe(signal)
  })
})

/** The handle `fakeNode` gives a test to drive its child. */
interface FakeNodeChild {
  out(text: string): void
  err(text: string): void
  emit(event: "error" | "exit" | "close", ...args: unknown[]): void
}

/**
 * A fake `node:child_process` whose child, pid 7, ends as `finish` says, recording the spawn call,
 * each `kill`, after which it calls `onKill`, and each stream the spawner destroys.
 */
function fakeNode(
  finish: (child: FakeNodeChild) => void,
  onKill: (signal: OsSignal) => void = () => {},
) {
  const calls: { command: string; args: string[]; options: Record<string, unknown> }[] = []
  const kills: [number, OsSignal][] = []
  const destroyed: string[] = []
  const node: NodeChildProcess = {
    signals: { SIGTERM: 15, SIGKILL: 9 },
    kill(pid, signal) {
      kills.push([pid, signal])
      onKill(signal)
    },
    spawn(command, args, options) {
      calls.push({ command, args, options })
      const listeners: Record<string, ((...args: never[]) => void)[]> = {}
      const on = (event: string) => (listener: (...args: never[]) => void) =>
        void (listeners[event] ??= []).push(listener)
      const child = {
        pid: 7,
        kill: (signal: OsSignal) => {
          kills.push([7, signal])
          onKill(signal)
        },
        stdout: {
          on: (_: string, listener: (chunk: Uint8Array) => void) => on("out")(listener),
          destroy: () => destroyed.push("stdout"),
        },
        stderr: {
          on: (_: string, listener: (chunk: Uint8Array) => void) => on("err")(listener),
          destroy: () => destroyed.push("stderr"),
        },
        on: (event: string, listener: (...args: never[]) => void) => on(event)(listener),
      }
      queueMicrotask(() =>
        finish({
          out: (text) =>
            listeners.out?.forEach((l) => (l as (c: Uint8Array) => void)(encode(text))),
          err: (text) =>
            listeners.err?.forEach((l) => (l as (c: Uint8Array) => void)(encode(text))),
          emit: (event, ...args) =>
            listeners[event]?.forEach((l) => (l as (...a: unknown[]) => void)(...args)),
        })
      )
      return child as ReturnType<NodeChildProcess["spawn"]>
    },
  }
  return { calls, kills, destroyed, spawn: nodeSpawner(() => Promise.resolve(node)) }
}

/**
 * A fake Deno whose child, pid 42, dies on the first signal in `diesOn` or on `finish()`,
 * recording the spawn options, each kill and each output stream the spawner cancels. A group
 * kill throws `groupError` when given; the child's own kill is recorded with its positive pid.
 * With `holdPipes`, the output streams stay open after the child dies, as when a grandchild holds
 * them. `run` is `runCommand` with `killGroup` (unless the test sets it) while the fake stands in
 * for the global, so it works on Node and Bun too.
 */
function fakeDeno(diesOn: OsSignal[], { groupError, holdPipes = false }: {
  groupError?: Error
  holdPipes?: boolean
} = {}) {
  const spawned: Record<string, unknown>[] = []
  const kills: [number, OsSignal][] = []
  const cancelled: string[] = []
  let exit: (signal: OsSignal | null) => void = () => {}
  let out: (text: string) => void = () => {}
  const record = (pid: number, signal: OsSignal) => {
    kills.push([pid, signal])
    if (diesOn.includes(signal)) exit(signal)
  }
  const pipe = (name: string) => {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({
      start: (c) => void (controller = c),
      cancel: () => void cancelled.push(name),
    })
    return { stream, write: (text: string) => controller.enqueue(encode(text)), controller }
  }
  class Command {
    constructor(_program: string, readonly options: Record<string, unknown>) {}
    spawn() {
      spawned.push(this.options)
      const [stdout, stderr] = [pipe("stdout"), pipe("stderr")]
      out = stdout.write
      const status = new Promise<{ success: boolean; code: number; signal: OsSignal | null }>(
        (resolve) => {
          exit = (signal) => {
            resolve({ success: signal === null, code: signal ? 143 : 0, signal })
            if (holdPipes) return
            stdout.controller.close()
            stderr.controller.close()
          }
        },
      )
      return {
        pid: 42,
        status,
        stdout: stdout.stream,
        stderr: stderr.stream,
        kill: (signal: OsSignal) => record(42, signal),
      }
    }
  }
  const kill = (pid: number, signal: OsSignal) => {
    if (groupError) throw groupError
    record(pid, signal)
  }
  const run = (command: string[], options: RunCommandOptions) =>
    withProperties(
      globalThis,
      { Deno: { Command, kill } as unknown as typeof Deno },
      () => runCommand(command, { killGroup: true, ...options }),
    )
  return {
    spawned,
    kills,
    cancelled,
    run,
    finish: () => exit(null),
    out: (text: string) => out(text),
  }
}

/** Answers the result, or "still waiting" when it is not there once every pending callback ran. */
function settled<T>(promise: Promise<T>): Promise<T | "still waiting"> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const waiting = new Promise<"still waiting">((resolve) => {
    timer = setTimeout(() => resolve("still waiting"), 0)
  })
  return Promise.race([promise, waiting]).finally(() => clearTimeout(timer))
}

/** Lets every pending callback run, such as the spawner starting the child. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("killGroup", () => {
  it("starts a detached child on Deno and sends SIGTERM to its whole group on abort", async () => {
    const { spawned, kills, run } = fakeDeno(["SIGTERM"])
    const controller = new AbortController()
    const pending = run(["bash", "-c", "sleep 60 | cat"], {
      signal: controller.signal,
    })
    controller.abort()
    expect((await pending).signal).toBe("SIGTERM")
    expect(spawned[0]).toMatchObject({ args: ["-c", "sleep 60 | cat"], detached: true })
    expect(spawned[0].signal).toBeUndefined()
    // The last SIGKILL reaches any member that ignored SIGTERM and closed its pipes.
    expect(kills).toEqual([[-42, "SIGTERM"], [-42, "SIGKILL"]])
  })

  it("clears the environment of the detached child on Deno when clearEnv is set", async () => {
    const { spawned, run, finish } = fakeDeno([])
    const pending = run(["tool"], { clearEnv: true, env: { A: "1" } })
    finish()
    await pending
    expect(spawned[0]).toMatchObject({ clearEnv: true, env: { A: "1" }, detached: true })
  })

  it("sends SIGKILL to a group that ignores SIGTERM once the grace period ends", async () => {
    using time = new FakeTime()
    const { kills, run } = fakeDeno(["SIGKILL"])
    const controller = new AbortController()
    const pending = run(["stubborn"], { signal: controller.signal })
    controller.abort()
    await time.tickAsync(KILL_GRACE_MS - 1)
    expect(kills).toEqual([[-42, "SIGTERM"]])
    await time.tickAsync(1)
    expect((await pending).signal).toBe("SIGKILL")
    expect(kills.slice(0, 2)).toEqual([[-42, "SIGTERM"], [-42, "SIGKILL"]])
  })

  it("stops the leader itself when the group kill is not allowed", async () => {
    const notCapable = Object.assign(new Error("Requires run access"), { name: "NotCapable" })
    const { kills, run } = fakeDeno(["SIGTERM"], { groupError: notCapable })
    const controller = new AbortController()
    const pending = run(["sleep", "60"], {
      signal: controller.signal,
    })
    controller.abort()
    expect((await pending).signal).toBe("SIGTERM")
    expect(kills[0]).toEqual([42, "SIGTERM"])
  })

  it("sends no late SIGKILL once the group is gone", async () => {
    using time = new FakeTime()
    const { kills, run } = fakeDeno(["SIGTERM"])
    const controller = new AbortController()
    const pending = run(["sleep"], { signal: controller.signal })
    controller.abort()
    await pending
    await time.tickAsync(KILL_GRACE_MS)
    expect(kills).toEqual([[-42, "SIGTERM"], [-42, "SIGKILL"]])
  })

  it("leaves the leader alone when its group is gone already", async () => {
    const gone = Object.assign(new Error("No such process"), { name: "NotFound" })
    const { kills, run, finish } = fakeDeno([], { groupError: gone })
    const controller = new AbortController()
    const pending = run(["true"], { signal: controller.signal })
    controller.abort()
    finish()
    await pending
    expect(kills).toEqual([])
  })

  it("signals nothing when the child ends on its own", async () => {
    const { kills, run, finish } = fakeDeno([])
    const controller = new AbortController()
    const pending = run(["true"], { signal: controller.signal })
    finish()
    expect((await pending).success).toBe(true)
    controller.abort()
    expect(kills).toEqual([])
  })

  it("starts a detached child on Node and signals its group instead of node's own kill", async () => {
    let close = () => {}
    const { calls, kills, spawn } = fakeNode(
      (child) => (close = () => {
        child.emit("exit", null, "SIGTERM")
        child.emit("close", null, "SIGTERM")
      }),
      () => close(),
    )
    const controller = new AbortController()
    const pending = runCommand(["bash"], { spawn, killGroup: true, signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 0))
    controller.abort()
    expect((await pending).signal).toBe("SIGTERM")
    expect(calls[0].options.detached).toBe(true)
    expect(calls[0].options.signal).toBeUndefined()
    expect(kills).toEqual([[-7, "SIGTERM"], [-7, "SIGKILL"]])
  })

  it("kills the group when the abort comes while Node's modules load", async () => {
    let close = () => {}
    const { kills, spawn } = fakeNode(
      (child) => (close = () => {
        child.emit("exit", null, "SIGTERM")
        child.emit("close", null, "SIGTERM")
      }),
    )
    const controller = new AbortController()
    const pending = runCommand(["sleep"], { spawn, killGroup: true, signal: controller.signal })
    controller.abort()
    await new Promise((resolve) => setTimeout(resolve, 0))
    close()
    expect((await pending).signal).toBe("SIGTERM")
    expect(kills).toEqual([[-7, "SIGTERM"], [-7, "SIGKILL"]])
  })
})

// spy4x/ts-libs#1104: a grandchild that keeps the output pipes open must not hold an aborted call.
describe("an abort returns at once while a grandchild holds the output", () => {
  it("Node: returns the output so far once the aborted child exits", async () => {
    let child!: FakeNodeChild
    const { destroyed, spawn } = fakeNode((c) => (child = c))
    const controller = new AbortController()
    const pending = runCommand(["bash"], { spawn, signal: controller.signal })
    await tick()
    child.out("before\n")
    controller.abort()
    child.emit("exit", null, "SIGTERM")
    expect(await settled(pending)).toEqual({
      success: false,
      code: 143,
      stdout: "before\n",
      stderr: "",
      signal: "SIGTERM",
    })
    expect(destroyed).toEqual(["stdout", "stderr"])
  })

  it("Node: returns the child's own exit when the abort comes after it", async () => {
    let child!: FakeNodeChild
    const { destroyed, spawn } = fakeNode((c) => (child = c))
    const controller = new AbortController()
    const pending = runCommand(["bash"], { spawn, signal: controller.signal })
    await tick()
    child.out("before\n")
    child.emit("exit", 0, null)
    await tick()
    controller.abort()
    expect(await settled(pending)).toEqual({
      success: true,
      code: 0,
      stdout: "before\n",
      stderr: "",
    })
    expect(destroyed).toEqual(["stdout", "stderr"])
  })

  it("Node: waits for the pipes to close when nothing aborts", async () => {
    let child!: FakeNodeChild
    const { destroyed, spawn } = fakeNode((c) => (child = c))
    const pending = runCommand(["bash"], { spawn, signal: new AbortController().signal })
    await tick()
    child.emit("exit", 0, null)
    expect(await settled(pending)).toBe("still waiting")
    child.out("after\n")
    child.emit("close", 0, null)
    expect(await pending).toEqual({ success: true, code: 0, stdout: "after\n", stderr: "" })
    expect(destroyed).toEqual([])
  })

  it("Node: kills the group and returns once the aborted leader exits", async () => {
    let child!: FakeNodeChild
    const { kills, spawn } = fakeNode((c) => (child = c))
    const controller = new AbortController()
    const pending = runCommand(["bash"], { spawn, killGroup: true, signal: controller.signal })
    await tick()
    controller.abort()
    child.emit("exit", null, "SIGTERM")
    expect(await settled(pending)).toMatchObject({ success: false, signal: "SIGTERM" })
    expect(kills).toEqual([[-7, "SIGTERM"], [-7, "SIGKILL"]])
  })

  it("Node: signals no group when the abort comes after the leader exited", async () => {
    let child!: FakeNodeChild
    const { kills, spawn } = fakeNode((c) => (child = c))
    const controller = new AbortController()
    const pending = runCommand(["bash"], { spawn, killGroup: true, signal: controller.signal })
    await tick()
    child.emit("exit", 0, null)
    await tick()
    controller.abort()
    expect(await settled(pending)).toMatchObject({ success: true, code: 0 })
    expect(kills).toEqual([])
  })

  it("Deno: cancels both streams and returns once the aborted child dies", async () => {
    const { kills, cancelled, run, out } = fakeDeno(["SIGTERM"], { holdPipes: true })
    const controller = new AbortController()
    const pending = run(["bash"], { killGroup: false, signal: controller.signal })
    await tick()
    out("before\n")
    await tick()
    controller.abort()
    expect(await settled(pending)).toEqual({
      success: false,
      code: 143,
      stdout: "before\n",
      stderr: "",
      signal: "SIGTERM",
    })
    expect(kills).toEqual([[42, "SIGTERM"]])
    expect(cancelled.toSorted()).toEqual(["stderr", "stdout"])
  })

  it("Deno: signals no group when the abort comes after the leader exited", async () => {
    const { kills, run, finish } = fakeDeno([], { holdPipes: true })
    const controller = new AbortController()
    const pending = run(["bash"], { signal: controller.signal })
    await tick()
    finish()
    await tick()
    controller.abort()
    expect(await settled(pending)).toMatchObject({ success: true, code: 0 })
    expect(kills).toEqual([])
  })

  it("Deno: kills the group and returns once the aborted leader exits", async () => {
    const { kills, run } = fakeDeno(["SIGTERM"], { holdPipes: true })
    const controller = new AbortController()
    const pending = run(["bash"], { signal: controller.signal })
    await tick()
    controller.abort()
    expect(await settled(pending)).toMatchObject({ success: false, signal: "SIGTERM" })
    expect(kills).toEqual([[-42, "SIGTERM"], [-42, "SIGKILL"]])
  })
})

/**
 * A child run without `killGroup` on the fake Deno (pid 42) or the fake Node (pid 7), dying on the
 * first signal in `diesOn`. `exit` is the child ending on its own with code 0.
 */
function leaderRig(runtime: "Deno" | "Node", diesOn: OsSignal[]) {
  if (runtime === "Deno") {
    const fake = fakeDeno(diesOn)
    return {
      pid: 42,
      kills: fake.kills,
      run: (signal: AbortSignal) => fake.run(["x"], { killGroup: false, signal }),
      exit: fake.finish,
    }
  }
  let child!: FakeNodeChild
  const end = (signal: OsSignal | null, code: number | null) => {
    child.emit("exit", code, signal)
    child.emit("close", code, signal)
  }
  const fake = fakeNode(
    (c) => (child = c),
    // A real child exits after `kill` returns, never inside it.
    (signal) => diesOn.includes(signal) && queueMicrotask(() => end(signal, null)),
  )
  return {
    pid: 7,
    kills: fake.kills,
    run: (signal: AbortSignal) => runCommand(["x"], { spawn: fake.spawn, signal }),
    exit: () => end(null, 0),
  }
}

// spy4x/ts-libs#1349: without `killGroup` the abort used to send SIGTERM only.
describe("an abort without killGroup", () => {
  for (const runtime of ["Deno", "Node"] as const) {
    it(`${runtime}: sends SIGTERM to a child that dies on it, and no SIGKILL after`, async () => {
      using time = new FakeTime()
      const { pid, kills, run } = leaderRig(runtime, ["SIGTERM"])
      const controller = new AbortController()
      const pending = run(controller.signal)
      await time.tickAsync(0)
      controller.abort()
      expect(await pending).toMatchObject({ success: false, signal: "SIGTERM" })
      await time.tickAsync(KILL_GRACE_MS)
      expect(kills).toEqual([[pid, "SIGTERM"]])
    })

    it(`${runtime}: sends SIGKILL after the grace to a child that ignores SIGTERM`, async () => {
      using time = new FakeTime()
      const { pid, kills, run } = leaderRig(runtime, ["SIGKILL"])
      const controller = new AbortController()
      const pending = run(controller.signal)
      await time.tickAsync(0)
      controller.abort()
      await time.tickAsync(KILL_GRACE_MS - 1)
      expect(kills).toEqual([[pid, "SIGTERM"]])
      await time.tickAsync(1)
      expect(await pending).toMatchObject({ success: false, signal: "SIGKILL" })
      expect(kills).toEqual([[pid, "SIGTERM"], [pid, "SIGKILL"]])
    })

    it(`${runtime}: reports failure for a child that ignores SIGTERM and exits 0`, async () => {
      using time = new FakeTime()
      const { pid, kills, run, exit } = leaderRig(runtime, [])
      const controller = new AbortController()
      const pending = run(controller.signal)
      await time.tickAsync(0)
      controller.abort()
      await time.tickAsync(1_000)
      exit()
      expect(await pending).toMatchObject({ success: false, code: 0 })
      await time.tickAsync(KILL_GRACE_MS)
      expect(kills).toEqual([[pid, "SIGTERM"]])
    })

    it(`${runtime}: keeps the exit and signals nothing on an abort after it`, async () => {
      using time = new FakeTime()
      const { kills, run, exit } = leaderRig(runtime, [])
      const controller = new AbortController()
      const pending = run(controller.signal)
      await time.tickAsync(0)
      exit()
      expect(await pending).toMatchObject({ success: true, code: 0 })
      controller.abort()
      await time.tickAsync(KILL_GRACE_MS)
      expect(kills).toEqual([])
    })
  }

  it("Node: signals nothing when no signal is given", async () => {
    let child!: FakeNodeChild
    const { kills, spawn } = fakeNode((c) => (child = c))
    const pending = runCommand(["x"], { spawn })
    await tick()
    child.emit("exit", 0, null)
    child.emit("close", 0, null)
    expect(await pending).toMatchObject({ success: true, code: 0 })
    expect(kills).toEqual([])
  })
})

describe("nodeSpawner", () => {
  it("collects both streams and the exit code of a child that exits", async () => {
    const { spawn } = fakeNode((child) => {
      child.out("hel")
      child.out("lo")
      child.err("warn")
      child.emit("close", 3, null)
    })
    expect(await runCommand(["tool", "a"], { spawn })).toEqual({
      success: false,
      code: 3,
      stdout: "hello",
      stderr: "warn",
    })
  })

  it("adds env to the inherited environment and passes cwd, stdin and the arguments", async () => {
    const { calls, spawn } = fakeNode((child) => child.emit("close", 0, null))
    await runCommand(["tool", "a", "b"], {
      spawn,
      cwd: "/work",
      env: { EXTRA: "1" },
      stdin: "inherit",
    })
    const [call] = calls
    expect(call.command).toBe("tool")
    expect(call.args).toEqual(["a", "b"])
    expect(call.options.cwd).toBe("/work")
    expect(call.options.stdio).toEqual(["inherit", "pipe", "pipe"])
    const env = call.options.env as Record<string, string>
    expect(env.EXTRA).toBe("1")
    expect(env.PATH).toBe(Deno.env.get("PATH"))
  })

  it("gives the child exactly env, nothing inherited, when clearEnv is set", async () => {
    const { calls, spawn } = fakeNode((child) => child.emit("close", 0, null))
    await runCommand(["tool"], { spawn, clearEnv: true, env: { EXTRA: "1" } })
    expect(calls[0].options.env).toEqual({ EXTRA: "1" })
  })

  it("gives the child an empty environment when clearEnv is set without env", async () => {
    const { calls, spawn } = fakeNode((child) => child.emit("close", 0, null))
    await runCommand(["tool"], { spawn, clearEnv: true })
    expect(calls[0].options.env).toEqual({})
  })

  it("gives the child no standard input by default", async () => {
    const { calls, spawn } = fakeNode((child) => child.emit("close", 0, null))
    await runCommand(["tool"], { spawn })
    expect(calls[0].options.stdio).toEqual(["ignore", "pipe", "pipe"])
  })

  it("reports a killed child as Deno does: the signal, and 128 plus its number", async () => {
    const { spawn } = fakeNode((child) => {
      child.emit("close", null, "SIGTERM")
    })
    const result = await runCommand(["tool"], { spawn })
    expect(result).toMatchObject({ success: false, code: 143, signal: "SIGTERM" })
    expect(result.error).toBeUndefined()
  })

  it("turns a start-up failure into the could-not-start result", async () => {
    const { spawn } = fakeNode((child) => {
      child.emit("error", new Error("spawn tool ENOENT"))
      child.emit("close", -2, null)
    })
    expect(await runCommand(["tool"], { spawn })).toMatchObject({
      success: false,
      code: -1,
      error: "spawn tool ENOENT",
    })
  })

  it("keeps the abort signal from node's spawn, whose own kill has no SIGKILL", async () => {
    const { calls, spawn } = fakeNode((child) => child.emit("close", 0, null))
    await runCommand(["tool"], { spawn, signal: new AbortController().signal })
    expect(calls[0].options.signal).toBeUndefined()
  })

  it("rejects with the spawn error when pipes are null", async () => {
    let unhandledError: unknown
    const listeners: Record<string, ((...args: unknown[]) => void)[]> = {}
    const order: string[] = []
    const node: NodeChildProcess = {
      signals: { SIGTERM: 15, SIGKILL: 9 },
      spawn() {
        queueMicrotask(() => {
          const error = new Error("spawn tool EMFILE")
          if (!listeners.error?.length) {
            unhandledError = error
            return
          }
          for (const listener of listeners.error) listener(error)
        })
        return {
          pid: undefined,
          get stdout() {
            order.push("stdout")
            return null
          },
          get stderr() {
            order.push("stderr")
            return null
          },
          on(event: string, listener: (...args: never[]) => void) {
            if (event === "error") order.push("error")
            ;(listeners[event] ??= []).push(listener as (...args: unknown[]) => void)
          },
        } as ReturnType<NodeChildProcess["spawn"]>
      },
    }
    const spawn = nodeSpawner(() => Promise.resolve(node))
    await expect(spawn("tool", { args: [], stdout: "piped", stderr: "piped" }).output()).rejects
      .toThrow("spawn tool EMFILE")
    expect(unhandledError).toBeUndefined()
    expect(order[0]).toBe("error")
  })

  it("handles undefined stdout and stderr, including abort cutShort", async () => {
    const listeners: Record<string, ((...args: unknown[]) => void)[]> = {}
    const node: NodeChildProcess = {
      signals: { SIGTERM: 15, SIGKILL: 9 },
      spawn() {
        return {
          pid: 9,
          stdout: undefined,
          stderr: undefined,
          kill: () => {},
          on(event: string, listener: (...args: never[]) => void) {
            ;(listeners[event] ??= []).push(listener as (...args: unknown[]) => void)
          },
        } as ReturnType<NodeChildProcess["spawn"]>
      },
    }
    const spawn = nodeSpawner(() => Promise.resolve(node))
    const controller = new AbortController()
    const pending = runCommand(["tool"], { spawn, signal: controller.signal })
    await tick()
    controller.abort()
    for (const listener of listeners.exit ?? []) listener(null, "SIGTERM")
    expect(await settled(pending)).toEqual({
      success: false,
      code: 143,
      stdout: "",
      stderr: "",
      signal: "SIGTERM",
    })
  })
})

describe("runCommand without an injected spawner", () => {
  if (!("Deno" in globalThis)) {
    it("runs a real child through the default Node spawner", async () => {
      const result = await runCommand(["node", "-p", "'node-spawn'"])
      expect(result).toMatchObject({ success: true, code: 0, stdout: "node-spawn\n", stderr: "" })
    })
  }

  it("runs the command through Deno.Command on Deno", async () => {
    const built: { command: string; args: string[] }[] = []
    class FakeCommand {
      constructor(command: string, options: SpawnOptions) {
        built.push({ command, args: options.args })
      }
      output() {
        return Promise.resolve({ success: true, code: 0, ...bytes("from deno", "") })
      }
    }
    // The fake stays in place until the run settles, not only until `runCommand` returns.
    const result = await withProperties(
      Deno,
      { Command: FakeCommand as unknown as typeof Deno.Command },
      () => runCommand(["tool", "a"]),
    )
    expect(result).toMatchObject({ success: true, stdout: "from deno" })
    expect(built).toEqual([{ command: "tool", args: ["a"] }])
  })
})
