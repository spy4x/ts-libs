/**
 * Runs `deno task install:frozen` up to three times, ten seconds apart (#392).
 *
 * Every Deno step in `.woodpecker.yml` starts in a fresh container and downloads every dependency
 * itself, and one dropped connection fails the step: tag build 2491 (v1.133.0) died in
 * `integration-postgres-17` on "Failed caching npm package 'sql.js@1.16.0' … error reading a body
 * from connection", so `publish` was skipped. Each step runs this task first, so its own command
 * finds the cache filled. `cold-check.ts` retries its `install:frozen` task through the same
 * `withRetry`.
 *
 * Usage: `deno task install:retry`. Exits with the last attempt's code.
 */

/** Options of `withRetry`; the defaults are the ones CI uses. */
export interface RetryOptions {
  /** How many times to run, the first run included. */
  attempts?: number
  /** Pause between two attempts, in milliseconds. */
  pauseMs?: number
  /** Waits `ms` milliseconds; a test passes a fake. */
  sleep?: (ms: number) => Promise<void>
  /** Prints one line; a test passes a fake. */
  log?: (line: string) => void
}

/**
 * Calls `run` until it returns exit code 0 or the attempts run out, pausing between attempts and
 * logging each attempt's exit code under `label`.
 *
 * @returns 0 on the first success, else the last attempt's non-zero exit code.
 */
export async function withRetry(
  label: string,
  run: () => Promise<number>,
  {
    attempts = 3,
    pauseMs = 10_000,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log = console.log,
  }: RetryOptions = {},
): Promise<number> {
  let code = 1
  for (let attempt = 1; attempt <= attempts; attempt++) {
    code = await run()
    log(`${label} attempt ${attempt}/${attempts}: exit=${code}`)
    if (code === 0) return 0
    if (attempt < attempts) await sleep(pauseMs)
  }
  return code
}

/** Runs one `deno task` with inherited output and returns its exit code. */
export async function runDenoTask(task: string, env?: Record<string, string>): Promise<number> {
  const command = new Deno.Command("deno", {
    args: ["task", task],
    env,
    stdin: "null",
    stdout: "inherit",
    stderr: "inherit",
  })
  const status = await command.spawn().status
  return status.success ? 0 : status.code === 0 ? 1 : status.code
}

if (import.meta.main) {
  Deno.exit(await withRetry("install:frozen", () => runDenoTask("install:frozen")))
}
