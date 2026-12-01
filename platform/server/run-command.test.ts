// `runCommand` against a fake spawner: the root test task has no `--allow-run`.

import { describe, it } from "@std/testing/bdd"
import { FakeTime } from "@std/testing/time"
import { expect } from "@std/expect"

import type { OsSignal } from "./process.ts"
import {
  type CommandSpawner,
  denoGroupSpawner,
  type DenoProcesses,
  KILL_GRACE_MS,
  type NodeChildProcess,
  nodeSpawner,
  runCommand,
  type RunCommandOutput,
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

/**
 * A fake `node:child_process` whose child, pid 7, ends as `finish` says, recording the spawn call
 * and each `kill`, after which it calls `onKill`.
 */
function fakeNode(
  finish: (child: {
    out(text: string): void
    err(text: string): void
    emit(event: "error" | "close", ...args: unknown[]): void
  }) => void,
  onKill = () => {},
) {
  const calls: { command: string; args: string[]; options: Record<string, unknown> }[] = []
  const kills: [number, OsSignal][] = []
  const node: NodeChildProcess = {
    signals: { SIGTERM: 15, SIGKILL: 9 },
    kill(pid, signal) {
      kills.push([pid, signal])
      onKill()
    },
    spawn(command, args, options) {
      calls.push({ command, args, options })
      const listeners: Record<string, ((...args: never[]) => void)[]> = {}
      const on = (event: string) => (listener: (...args: never[]) => void) =>
        void (listeners[event] ??= []).push(listener)
      const child = {
        pid: 7,
        stdout: { on: (_: string, listener: (chunk: Uint8Array) => void) => on("out")(listener) },
        stderr: { on: (_: string, listener: (chunk: Uint8Array) => void) => on("err")(listener) },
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
  return { calls, kills, spawn: nodeSpawner(() => Promise.resolve(node)) }
}

/**
 * A fake Deno whose child, pid 42, dies on the first signal in `diesOn` or on `finish()`,
 * recording the spawn options and each kill. A group kill throws `groupError` when given; the
 * child's own kill is recorded with its positive pid.
 */
function fakeDeno(diesOn: OsSignal[], groupError?: Error) {
  const spawned: Record<string, unknown>[] = []
  const kills: [number, OsSignal][] = []
  let exit: (signal: OsSignal | null) => void = () => {}
  const deno: DenoProcesses = {
    spawn(_program, options) {
      spawned.push(options)
      const output = new Promise<RunCommandOutput>((resolve) => {
        exit = (signal) =>
          resolve({ success: signal === null, code: signal ? 143 : 0, signal, ...bytes("", "") })
      })
      return {
        pid: 42,
        output: () => output,
        kill(signal: OsSignal) {
          kills.push([42, signal])
          if (diesOn.includes(signal)) exit(signal)
        },
      }
    },
    kill(pid, signal) {
      if (groupError) throw groupError
      kills.push([pid, signal])
      if (diesOn.includes(signal)) exit(signal)
    },
  }
  return { spawned, kills, spawn: denoGroupSpawner(deno), finish: () => exit(null) }
}

describe("killGroup", () => {
  it("starts a detached child on Deno and sends SIGTERM to its whole group on abort", async () => {
    const { spawned, kills, spawn } = fakeDeno(["SIGTERM"])
    const controller = new AbortController()
    const pending = runCommand(["bash", "-c", "sleep 60 | cat"], {
      spawn,
      killGroup: true,
      signal: controller.signal,
    })
    controller.abort()
    expect((await pending).signal).toBe("SIGTERM")
    expect(spawned[0]).toMatchObject({ args: ["-c", "sleep 60 | cat"], detached: true })
    expect(spawned[0].signal).toBeUndefined()
    // The last SIGKILL reaches any member that ignored SIGTERM and closed its pipes.
    expect(kills).toEqual([[-42, "SIGTERM"], [-42, "SIGKILL"]])
  })

  it("sends SIGKILL to a group that ignores SIGTERM once the grace period ends", async () => {
    using time = new FakeTime()
    const { kills, spawn } = fakeDeno(["SIGKILL"])
    const controller = new AbortController()
    const pending = runCommand(["stubborn"], { spawn, killGroup: true, signal: controller.signal })
    controller.abort()
    await time.tickAsync(KILL_GRACE_MS - 1)
    expect(kills).toEqual([[-42, "SIGTERM"]])
    await time.tickAsync(1)
    expect((await pending).signal).toBe("SIGKILL")
    expect(kills.slice(0, 2)).toEqual([[-42, "SIGTERM"], [-42, "SIGKILL"]])
  })

  it("stops the leader itself when the group kill is not allowed", async () => {
    const notCapable = new Deno.errors.NotCapable("Requires run access")
    const { kills, spawn } = fakeDeno(["SIGTERM"], notCapable)
    const controller = new AbortController()
    const pending = runCommand(["sleep", "60"], {
      spawn,
      killGroup: true,
      signal: controller.signal,
    })
    controller.abort()
    expect((await pending).signal).toBe("SIGTERM")
    expect(kills[0]).toEqual([42, "SIGTERM"])
  })

  it("sends no late SIGKILL once the group is gone", async () => {
    using time = new FakeTime()
    const { kills, spawn } = fakeDeno(["SIGTERM"])
    const controller = new AbortController()
    const pending = runCommand(["sleep"], { spawn, killGroup: true, signal: controller.signal })
    controller.abort()
    await pending
    await time.tickAsync(KILL_GRACE_MS)
    expect(kills).toEqual([[-42, "SIGTERM"], [-42, "SIGKILL"]])
  })

  it("starts a detached child through Deno.Command when no spawner is given", async () => {
    const real = Deno.Command
    const seen: unknown[] = []
    Object.defineProperty(Deno, "Command", {
      value: function (_program: string, options: unknown) {
        seen.push(options)
        return { pid: 999999, kill() {}, output: () => Promise.resolve({ success: true, code: 0 }) }
      },
    })
    try {
      await runCommand(["true"], { killGroup: true })
    } finally {
      Object.defineProperty(Deno, "Command", { value: real })
    }
    expect(seen).toMatchObject([{ detached: true }])
  })

  it("signals nothing when the child ends on its own", async () => {
    const { kills, spawn, finish } = fakeDeno([])
    const pending = runCommand(["true"], {
      spawn,
      killGroup: true,
      signal: AbortSignal.timeout(60_000),
    })
    finish()
    expect((await pending).success).toBe(true)
    expect(kills).toEqual([])
  })

  it("starts a detached child on Node and signals its group instead of node's own kill", async () => {
    let close = () => {}
    const { calls, kills, spawn } = fakeNode(
      (child) => (close = () => child.emit("close", null, "SIGTERM")),
      () => close(),
    )
    const controller = new AbortController()
    const pending = runCommand(["bash"], { spawn, killGroup: true, signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 0))
    controller.abort()
    expect((await pending).signal).toBe("SIGTERM")
    expect(calls[0].options.detached).toBe(true)
    expect(calls[0].options.signal).toBeUndefined()
    expect(kills[0]).toEqual([-7, "SIGTERM"])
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

  it("gives the child no standard input by default", async () => {
    const { calls, spawn } = fakeNode((child) => child.emit("close", 0, null))
    await runCommand(["tool"], { spawn })
    expect(calls[0].options.stdio).toEqual(["ignore", "pipe", "pipe"])
  })

  it("reports a killed child as Deno does: the signal, and 128 plus its number", async () => {
    const { spawn } = fakeNode((child) => {
      child.emit("error", Object.assign(new Error("aborted"), { name: "AbortError" }))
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

  it("hands the abort signal to node's spawn", async () => {
    const { calls, spawn } = fakeNode((child) => child.emit("close", 0, null))
    const signal = new AbortController().signal
    await runCommand(["tool"], { spawn, signal })
    expect(calls[0].options.signal).toBe(signal)
  })
})

describe("runCommand without an injected spawner", () => {
  // Only the Deno side is tested: the Node side loads the real `node:child_process`, and
  // `run-command.ts` has no seam to fake that loader for the default spawner.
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
    const saved = Object.getOwnPropertyDescriptor(Deno, "Command")!
    Object.defineProperty(Deno, "Command", { value: FakeCommand, configurable: true })
    let result
    try {
      result = runCommand(["tool", "a"])
    } finally {
      Object.defineProperty(Deno, "Command", saved)
    }
    expect(await result).toMatchObject({ success: true, stdout: "from deno" })
    expect(built).toEqual([{ command: "tool", args: ["a"] }])
  })
})
