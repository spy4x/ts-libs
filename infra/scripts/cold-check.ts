/**
 * Run one or more `deno task`s the way CI does: `CI=true` and an empty `DENO_DIR`.
 *
 * A warm local run is not evidence — it hides cache assumptions. This script takes the place
 * of a hand-written block (`D=$(mktemp -d …)`, run, `rm -rf -- "$D"`): an `rm` on a shell variable
 * makes an agent harness stop and ask a person, and an agent that lost the variable leaves the cache
 * behind.
 *
 * `CI=true` does not freeze the lockfiles: a task that resolves a dependency missing from
 * `deno.lock` or `bun.lock` downloads it, rewrites the file and still exits 0. So the script
 * compares both lockfiles before and after, and a run that changed either fails.
 *
 * The cache lives under `.volumes/denodir/`, which is gitignored, excluded from formatting and
 * linting by the root `exclude`, skipped by `type-check.ts`, and kept out of every test run by the
 * root `test.exclude`. `BUN_INSTALL_CACHE_DIR` is placed under `denoDir` so both caches stay inside
 * that single directory. The write grant therefore stays as narrow as the integration tier's. The
 * cache is removed in a `finally`, whether the tasks pass or fail; a run killed by a signal leaves
 * it behind, inside the gitignored folder.
 *
 * What it does not emulate: `$HOME` stays the developer's, and with several tasks named the later
 * ones see the cache the earlier ones filled, where CI gives each step a fresh container.
 *
 * Usage: `deno task check:cold` runs `check`; `deno task check:cold check:all`, or any list of
 * task names, runs each in order against the same empty cache and stops at the first failure.
 *
 * `install:frozen` and `install:frozen:bun` are the tasks retried, up to three attempts
 * (`install-retry.ts`, #392): they only download, and a dropped connection fails them. The others
 * are not retried, since a retry would hide a real failure.
 */

import { type RetryOptions, runDenoTask, withRetry } from "./install-retry.ts"

/** The Deno frozen-install task `runTasks` retries: a download, which a network blip can fail. */
export const retriedTask = "install:frozen"

/** The tasks `runTasks` retries: downloads, which a network blip can fail. */
export const retriedTasks = new Set(["install:frozen", "install:frozen:bun"])

/**
 * Runs `tasks` in order through `runTask`, stops at the first failure and returns its exit code,
 * or 0. Only tasks in `retriedTasks` go through `withRetry`.
 */
export async function runTasks(
  tasks: string[],
  runTask: (task: string) => Promise<number>,
  retry: RetryOptions = {},
): Promise<number> {
  for (const task of tasks) {
    const code = retriedTasks.has(task)
      ? await withRetry(`cold ${task}`, () => runTask(task), retry)
      : await runTask(task)
    console.log(`cold ${task}: exit=${code}`)
    if (code !== 0) return code
  }
  return 0
}

/** Lockfiles checked before and after a cold run. */
export const LOCKFILES = ["deno.lock", "bun.lock"]

/** Returns every lockfile whose contents changed compared to `before`. */
export function changedLockfiles(
  before: Record<string, string>,
  after: Record<string, string>,
): string[] {
  return LOCKFILES.filter((file) => before[file] !== after[file])
}

/** Reads every tracked lockfile's text using `readTextFile`. */
export async function readLockfiles(
  readTextFile: (path: string) => Promise<string> = Deno.readTextFile,
): Promise<Record<string, string>> {
  const result: Record<string, string> = {}
  for (const file of LOCKFILES) {
    result[file] = await readTextFile(file)
  }
  return result
}

if (import.meta.main) {
  const tasks = Deno.args.length > 0 ? Deno.args : ["check"]

  const lockfilesBefore = await readLockfiles()

  const cacheRoot = ".volumes/denodir"
  await Deno.mkdir(cacheRoot, { recursive: true })
  const cacheDirectory = await Deno.makeTempDir({ dir: cacheRoot, prefix: "cold." })
  // An absolute path, because `deno task` may change directory for a workspace member.
  const denoDir = await Deno.realPath(cacheDirectory)
  const bunCacheDir = `${denoDir}/bun-cache`

  let exitCode = 0
  try {
    exitCode = await runTasks(
      tasks,
      (task) =>
        runDenoTask(task, {
          CI: "true",
          DENO_DIR: denoDir,
          BUN_INSTALL_CACHE_DIR: bunCacheDir,
        }),
    )
  } finally {
    await Deno.remove(denoDir, { recursive: true })
  }

  if (exitCode === 0) {
    const changed = changedLockfiles(lockfilesBefore, await readLockfiles())
    if (changed.length > 0) {
      for (const file of changed) {
        console.error(
          `cold: ${file} was rewritten by the run. Commit the update or fix the import.`,
        )
      }
      exitCode = 1
    }
  }

  Deno.exit(exitCode)
}
