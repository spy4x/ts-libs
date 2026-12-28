/**
 * Run a child process and get its outcome back as a value, never as a throw.
 *
 * A script that shells out to `git`, `df` or `restic` wants to branch on "did it work, and what did
 * it print", not to wrap every call in `try`/`catch`. {@link runCommand} returns
 * `{ success, code, stdout, stderr }` for a process that ran, whatever its exit code, and the same
 * shape with `success: false` and `code: -1` for one that could not start (a missing binary, a
 * missing permission, a bad working directory), with the reason in both `stderr` and `error`.
 *
 * The shape follows the process, not the house `{ success, output, error }` result: a command has
 * two output streams and an exit code, and folding them into one `output` string would lose the
 * distinction callers branch on. `error` is set only when the process could not be started, so a
 * caller can tell "ran and failed" from "never ran".
 *
 * A caller that must not wait forever passes `signal`, such as `AbortSignal.timeout(30_000)`:
 * aborting it kills the child (`SIGTERM`, then `SIGKILL` after {@link KILL_GRACE_MS} if it is
 * still running), and the result comes back with `success: false` and the killing `signal` rather
 * than a throw. A child that traps `SIGTERM` and exits 0 still gives `success: false`, with no
 * `signal`. A signal that is already aborted never starts the
 * process. `stdin` defaults to `"null"`, so a child that reads standard input sees end-of-file at
 * once. That is what `Deno.Command(...).output()` already gave the child before the option existed
 * (despite Deno's docs saying `"inherit"`); it is passed explicitly so a Deno release cannot change
 * it. Pass `"inherit"` to hand the child the caller's own standard input, such as data piped into
 * `restic backup --stdin`.
 *
 * The abort kills only the child, so `bash -c 'sleep 60 | cat'` leaves `sleep` running. Pass
 * `killGroup: true` to start the child as the leader of a new process group and signal the whole
 * group on abort, with the same `SIGTERM` then `SIGKILL`, and `SIGKILL` again once the child is
 * gone, for a member that closed its pipes. A grandchild
 * that starts a session of its own leaves the group and is not reached. POSIX only. On Deno the
 * group kill needs the whole `--allow-run`; under a scoped one the abort kills only the child, as
 * without `killGroup`.
 *
 * `env` adds to the caller's environment. Pass `clearEnv: true` to give the child only `env`, so a
 * tool that reads untrusted input cannot see the caller's secrets; the child then gets no `PATH`
 * or `HOME` unless `env` names them.
 *
 * Once the signal is aborted and the child has exited, the call returns at once with the child's
 * exit status and the output read so far, even when a process the child started still holds the
 * output pipes; that process keeps running. An abort that comes after the child exited on its own
 * signals nothing, since the group may be empty and its id reused, and the result is the child's
 * own exit, such as `success: true, code: 0`. An abort while the child ran gives `success: false`
 * whatever its exit code. Without an abort, the call waits for the pipes to
 * close, so it gets all the output.
 *
 * The spawner is injected. The root `test` task grants no `--allow-run`, so the tests pass a fake
 * shaped like `Deno.Command`. The default spawner is `new Deno.Command(...)` on Deno, read through
 * `spawn()` when a `signal` or `killGroup` is set, and {@link nodeSpawner} (`node:child_process`)
 * on Node and Bun.
 *
 * @module
 */

import type { OsSignal } from "./process.ts"

/** What a finished child process reports; the subset of `Deno.CommandOutput` this module reads. */
export interface RunCommandOutput {
  /** Whether the process exited with code `0`; `false` when aborted before it exited. */
  success: boolean
  /** The exit code. */
  code: number
  /** Everything the process wrote to standard output. */
  stdout: Uint8Array
  /** Everything the process wrote to standard error. */
  stderr: Uint8Array
  /** The signal that killed the process, or `null` when it exited on its own. */
  signal?: OsSignal | null
}

/** The subset of `Deno.CommandOptions` {@link runCommand} passes to its spawner. */
export interface SpawnOptions {
  /** The arguments after the command. */
  args: string[]
  /** The directory the child runs in; the parent's when unset. */
  cwd?: string
  /** Variables added to the parent's environment, or the whole environment with `clearEnv`. */
  env?: Record<string, string>
  /** The child inherits nothing and gets only `env`; passed only when the caller asked. */
  clearEnv?: true
  /** Standard output is always captured. */
  stdout: "piped"
  /** Standard error is always captured. */
  stderr: "piped"
  /** Standard input of the child: always passed, `"null"` unless the caller set another. */
  stdin?: RunCommandStdin
  /** The spawner kills the child when it aborts; passed only when the caller set one. */
  signal?: AbortSignal
  /** The abort kills the child's whole process group; passed only when the caller asked. */
  killGroup?: true
}

/**
 * Where the child's standard input comes from: the caller's own (`"inherit"`) or nothing
 * (`"null"`, so a read gets end-of-file at once).
 */
export type RunCommandStdin = "inherit" | "null"

/** A `Deno.Command`-shaped factory: builds a command whose `output()` runs it to completion. */
export type CommandSpawner = (
  command: string,
  options: SpawnOptions,
) => { output(): Promise<RunCommandOutput> }

/** Options for {@link runCommand}. */
export interface RunCommandOptions {
  /** Working directory of the child. Defaults to the caller's. */
  cwd?: string
  /** Extra environment variables, added to the inherited ones; the only ones with `clearEnv`. */
  env?: Record<string, string>
  /**
   * The child inherits none of the caller's environment and gets only `env` (nothing when `env`
   * is unset): no secret of the caller reaches it, and no `PATH` either unless `env` passes one.
   * Off by default.
   */
  clearEnv?: boolean
  /**
   * Standard input of the child. Defaults to `"null"`: a read gets end-of-file at once, which is
   * what the child got before this option existed. `"inherit"` hands it the caller's own input.
   */
  stdin?: RunCommandStdin
  /**
   * Aborting it kills the child with `SIGTERM`, then `SIGKILL` after {@link KILL_GRACE_MS} if it is
   * still running; the result then has `success: false`, even if the child trapped the signal and
   * exited 0. Already aborted: the process never starts, and the result has `code: -1` and `error`.
   * `AbortSignal.timeout(ms)` bounds a command in time. Once the child has exited, an abort returns
   * at once even if a process it started still holds the output; that process keeps running, and
   * an abort after the child exited on its own signals nothing and returns that exit. The kill is
   * the spawner's job: the
   * default spawner does it, but a custom `spawn` that ignores the signal makes the call
   * wait for the child to exit by itself.
   */
  signal?: AbortSignal
  /**
   * Start the child as the leader of a new process group, so the abort reaches everything it
   * started, such as both sides of a pipe in `bash -c`. POSIX only. Off by default. On Deno the
   * group kill needs the whole `--allow-run`; under a scoped one the abort kills only the child. A
   * member that started a session of its own is not reached, and an abort after the child exited
   * signals no group.
   */
  killGroup?: boolean
  /** Spawner override, for tests. Defaults to `new Deno.Command(...)`, or {@link nodeSpawner}. */
  spawn?: CommandSpawner
}

/** The outcome of {@link runCommand}. */
export interface RunCommandResult {
  /** True when the process ran and exited with code 0, and was not aborted before it exited. */
  success: boolean
  /** The exit code, or `-1` when the process could not be started. */
  code: number
  /** Everything the process wrote to standard output, decoded as UTF-8. */
  stdout: string
  /** Everything the process wrote to standard error; the start-up failure's message if it never ran. */
  stderr: string
  /** Set only when the process could not be started: why. Absent when it ran, even if it failed. */
  error?: string
  /** The signal that killed the process (`"SIGTERM"` or `"SIGKILL"` on abort); absent if none. */
  signal?: OsSignal
}

/** The subset of `node:child_process` and `node:os` that {@link nodeSpawner} uses. */
export interface NodeChildProcess {
  /** Starts `command` with `args`, as `child_process.spawn` does. */
  spawn(command: string, args: string[], options: {
    cwd?: string
    env: Record<string, string | undefined>
    stdio: ["inherit" | "ignore", "pipe", "pipe"]
    signal?: AbortSignal
    detached?: boolean
  }): {
    pid?: number
    /** The child's own kill: the abort without `killGroup`, and when the group kill is refused. */
    kill?(signal: OsSignal): void
    /** `destroy` closes our end, used when an abort stops the wait for the pipes. */
    stdout?: {
      on(event: "data", listener: (chunk: Uint8Array) => void): void
      destroy?(): void
    } | null
    stderr?: {
      on(event: "data", listener: (chunk: Uint8Array) => void): void
      destroy?(): void
    } | null
    on(event: "error", listener: (error: Error) => void): void
    on(
      event: "exit" | "close",
      listener: (code: number | null, signal: string | null) => void,
    ): void
  }
  /** Signal numbers by name, as `os.constants.signals`. */
  signals: Record<string, number>
  /** `process.kill`; a negative pid signals a process group. Needed only for `killGroup`. */
  kill?(pid: number, signal: OsSignal): void
}

async function loadNodeChildProcess(): Promise<NodeChildProcess> {
  // Computed specifiers keep `deno check` from pulling in `@types/node`. `deno publish` warns that
  // it cannot analyze these imports; that is expected and harmless, since a `node:` specifier needs
  // no rewriting, and Deno has no comment that silences the warning.
  const [childProcess, os] = await Promise.all([
    import(["node", "child_process"].join(":")),
    import(["node", "os"].join(":")),
  ])
  const process = (globalThis as { process?: { kill(pid: number, signal: string): void } })
    .process
  return {
    spawn: childProcess.spawn,
    signals: os.constants.signals,
    kill: (pid, signal) => process!.kill(pid, signal),
  }
}

/** How long a child (its group with `killGroup`) has after `SIGTERM` before it gets `SIGKILL`. */
export const KILL_GRACE_MS = 5_000

/** Whether `error` says the process is gone: `NotFound` on Deno, `ESRCH` on Node. */
function isGone(error: unknown): boolean {
  return error instanceof Error &&
    (error.name === "NotFound" || (error as { code?: unknown }).code === "ESRCH")
}

/**
 * A `send` for {@link killOnAbort} that signals the group `pid` leads. `killLeader` is the child's
 * own kill, used when the group kill is refused.
 */
function sendToGroup(
  pid: number,
  kill: (pid: number, signal: OsSignal) => void,
  killLeader: (signal: OsSignal) => void,
): (signal: OsSignal) => void {
  return (name) => {
    try {
      kill(-pid, name)
    } catch (error) {
      if (isGone(error)) return
      // Refused, such as Deno's `NotCapable` under a scoped `--allow-run`: stop the leader at
      // least, so the abort still ends the command.
      killLeader(name)
    }
  }
}

/**
 * Arms `signal` to `send` `SIGTERM`, then `SIGKILL` after {@link KILL_GRACE_MS}, as `signal` and
 * `killGroup` describe; answers the function to call once the child is gone. `again` sends one
 * more `SIGKILL` then, for a group member that closed its pipes; a lone child that is gone is
 * never signalled, since its pid may be reused.
 */
function killOnAbort(
  signal: AbortSignal | undefined,
  send: (signal: OsSignal) => void,
  again: boolean,
): () => void {
  let late: ReturnType<typeof setTimeout> | undefined
  let armed = true
  const onAbort = () => {
    send("SIGTERM")
    late = setTimeout(() => send("SIGKILL"), KILL_GRACE_MS)
  }
  // On Node and Bun the abort can come while the modules load, before this point.
  if (signal?.aborted) onAbort()
  else signal?.addEventListener("abort", onAbort, { once: true })
  return () => {
    if (!armed) return
    armed = false
    signal?.removeEventListener("abort", onAbort)
    clearTimeout(late)
    if (again && signal?.aborted) send("SIGKILL")
  }
}

/**
 * Waits for `closed` (the output pipes) unless `signal` is or gets aborted first; answers whether
 * the abort came first. Called once the child has exited, so an abort then ends the wait at once
 * even when a grandchild still holds the pipes.
 */
async function closedUnlessAborted(
  closed: Promise<unknown>,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (signal?.aborted) return true
  if (!signal) return (await closed, false)
  let onAbort = () => {}
  const aborted = new Promise<true>((resolve) => {
    onAbort = () => resolve(true)
    signal.addEventListener("abort", onAbort, { once: true })
  })
  try {
    return await Promise.race([closed.then(() => false), aborted])
  } finally {
    signal.removeEventListener("abort", onAbort)
  }
}

/**
 * A {@link CommandSpawner} over `node:child_process`, for Node and Bun. It behaves like
 * `Deno.Command`: `env` adds to the inherited environment (with `clearEnv`, it is the whole
 * environment), a child killed by a signal reports
 * `128 +` the signal's number as its code, and a start-up failure (a missing binary) rejects.
 * After an abort it resolves as soon as the child exits, closing its ends of the pipes, rather
 * than waiting for a grandchild that still holds them.
 */
export function nodeSpawner(load = loadNodeChildProcess): CommandSpawner {
  return (command, options) => ({
    async output() {
      const node = await load()
      const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process
        ?.env
      if (options.killGroup && !node.kill) throw new Error("killGroup needs node.kill")
      let done = () => {}
      let cutShort = () => {}
      const output = new Promise<RunCommandOutput>((resolve, reject) => {
        const child = node.spawn(command, options.args, {
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          env: options.clearEnv ? options.env ?? {} : { ...env, ...options.env },
          stdio: [options.stdin === "inherit" ? "inherit" : "ignore", "pipe", "pipe"],
          // Node's own `signal` option sends `SIGTERM` only, so `killOnAbort` takes the signal.
          ...(options.killGroup ? { detached: true } : {}),
        })
        // Attach before touching pipes or arming abort so an early error never goes unhandled.
        child.on("error", reject)
        const killLeader = (name: OsSignal) => {
          try {
            child.kill?.(name)
          } catch {
            // The child has exited already.
          }
        }
        if (!options.killGroup) done = killOnAbort(options.signal, killLeader, false)
        else if (child.pid !== undefined) {
          done = killOnAbort(
            options.signal,
            sendToGroup(child.pid, node.kill!, killLeader),
            true,
          )
        }
        const stdout: Uint8Array[] = []
        const stderr: Uint8Array[] = []
        child.stdout?.on("data", (chunk) => stdout.push(chunk))
        child.stderr?.on("data", (chunk) => stderr.push(chunk))
        // An abort while the child ran is a failure, even when it trapped the signal and exited 0.
        let abortedAtExit = false
        const result = (code: number | null, signal: string | null): RunCommandOutput => ({
          success: code === 0 && !abortedAtExit,
          code: code ?? 128 + (node.signals[signal ?? ""] ?? 0),
          stdout: concat(stdout),
          stderr: concat(stderr),
          signal: signal as OsSignal | null,
        })
        // `exit` fires when the child ends, `close` once its pipes close too, which a grandchild
        // can put off for as long as it runs. After an abort, the child's end is enough.
        let exited: [number | null, string | null] | undefined
        cutShort = () => {
          if (!exited || !options.signal?.aborted) return
          child.stdout?.destroy?.()
          child.stderr?.destroy?.()
          resolve(result(...exited))
        }
        options.signal?.addEventListener("abort", cutShort)
        child.on("exit", (code, signal) => {
          exited = [code, signal]
          abortedAtExit = options.signal?.aborted === true
          done()
          cutShort()
        })
        child.on("close", (code, signal) => resolve(result(code, signal)))
      })
      try {
        return await output
      } finally {
        options.signal?.removeEventListener("abort", cutShort)
        done()
      }
    },
  })
}

/**
 * The {@link CommandSpawner} `runCommand` uses on Deno with `signal` or `killGroup`. It reads the
 * pipes itself, so an abort can stop waiting for them once the child has exited. The abort kills
 * the child, `SIGTERM` then `SIGKILL`; Deno's own `signal` option sends `SIGTERM` only. With
 * `killGroup`, the child starts with `detached: true`, which makes it lead a new session and
 * process group, and the abort kills that group. Deno allows the group kill only with the whole
 * `--allow-run`; under a scoped one, the abort kills only the child, as without `killGroup`.
 */
const denoSpawner: CommandSpawner = (command, { signal, killGroup, ...options }) => ({
  async output() {
    const child = new Deno.Command(command, killGroup ? { ...options, detached: true } : options)
      .spawn()
    const killLeader = (name: OsSignal) => {
      try {
        child.kill(name as Deno.Signal)
      } catch {
        // The child has exited already.
      }
    }
    const done = killOnAbort(
      signal,
      killGroup
        ? sendToGroup(child.pid, (pid, name) => Deno.kill(pid, name as Deno.Signal), killLeader)
        : killLeader,
      !!killGroup,
    )
    const stdout: Uint8Array[] = []
    const stderr: Uint8Array[] = []
    const readers = [child.stdout.getReader(), child.stderr.getReader()]
    const closed = Promise.all(readers.map(async (reader, index) => {
      for (let read = await reader.read(); !read.done; read = await reader.read()) {
        ;(index === 0 ? stdout : stderr).push(read.value)
      }
    }))
    // A read error surfaces through the await below; this only keeps it from going unhandled first.
    closed.catch(() => {})
    let status: Deno.CommandStatus
    let aborted = false
    try {
      status = await child.status
      // An abort while the child ran is a failure, even when it trapped the signal and exited 0.
      aborted = signal?.aborted === true
    } finally {
      done()
    }
    if (await closedUnlessAborted(closed, signal)) {
      await Promise.all(readers.map((reader) => reader.cancel()))
    }
    return {
      success: status.success && !aborted,
      code: status.code,
      stdout: concat(stdout),
      stderr: concat(stderr),
      signal: status.signal as OsSignal | null,
    }
  },
})

function concat(chunks: Uint8Array[]): Uint8Array {
  const all = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.length, 0))
  let offset = 0
  for (const chunk of chunks) {
    all.set(chunk, offset)
    offset += chunk.length
  }
  return all
}

const defaultSpawner: CommandSpawner = (command, options) =>
  !("Deno" in globalThis)
    ? nodeSpawner()(command, options)
    : options.signal || options.killGroup
    ? denoSpawner(command, options)
    : new Deno.Command(command, options)

/**
 * Run `command` (the program, then its arguments) and resolve with its outcome. Never rejects.
 *
 * No shell is involved: arguments are passed as given, so nothing needs quoting or escaping. To run
 * a shell line, pass `["bash", "-c", line]` yourself.
 */
export async function runCommand(
  command: readonly string[],
  options: RunCommandOptions = {},
): Promise<RunCommandResult> {
  const [program, ...args] = command
  if (program === undefined || program === "") {
    return failedToStart("no command given")
  }
  if (options.signal?.aborted) {
    return failedToStart(`aborted before start: ${abortReason(options.signal)}`)
  }
  try {
    const spawn = options.spawn ?? defaultSpawner
    const output = await spawn(program, {
      args,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.env === undefined ? {} : { env: options.env }),
      stdin: options.stdin ?? "null",
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.killGroup ? { killGroup: true as const } : {}),
      ...(options.clearEnv ? { clearEnv: true as const } : {}),
      stdout: "piped",
      stderr: "piped",
    }).output()
    const decoder = new TextDecoder()
    return {
      success: output.success,
      code: output.code,
      stdout: decoder.decode(output.stdout),
      stderr: decoder.decode(output.stderr),
      ...(output.signal ? { signal: output.signal } : {}),
    }
  } catch (error) {
    return failedToStart(error instanceof Error ? error.message : String(error))
  }
}

function abortReason(signal: AbortSignal): string {
  const reason: unknown = signal.reason
  return reason instanceof Error ? reason.message : String(reason)
}

function failedToStart(message: string): RunCommandResult {
  return { success: false, code: -1, stdout: "", stderr: message, error: message }
}
