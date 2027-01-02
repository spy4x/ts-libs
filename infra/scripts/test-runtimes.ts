/**
 * Runs the unit tier of the packages that claim Node and Bun on Node and on Bun (#1052).
 *
 * `deno bundle` turns each chosen test file into one JavaScript file, and `node --test` and
 * `bun test` run those files. Neither runtime has `Deno.test`, which both the tests and
 * `@std/testing/bdd` call, so each bundle gets a small `Deno.test` built on the host's own `test`
 * (`createDenoTest`). Only the name `Deno.test` is replaced: `globalThis.Deno` stays undefined,
 * so the code under test takes its Node or Bun branch, as it does in an app.
 *
 * The bundles go to a temporary folder under the gitignored `.volumes/`, removed in a `finally`.
 *
 * Usage: `deno task test:runtimes` runs both; `deno task test:runtimes node` or `bun` runs one.
 */

import { workspaceDirs } from "./contract.ts"

/** A runtime the task runs the bundles on. */
export type Runtime = "node" | "bun"

const RUNTIMES: Runtime[] = ["node", "bun"]

/**
 * The folders, and single test files, whose unit tests run on Node and Bun. A file that is gone
 * fails the run.
 */
export const RUNTIME_TEST_ROOTS = [
  "bank-statements",
  "net",
  "platform/rate-limit",
  "platform/server",
  "platform/universal",
  "search",
  "server/db/migrate-reader-runtime.test.ts",
  "server/db/sqlite-runtime.test.ts",
  "server/subscribers/file-store-runtime.test.ts",
  "time",
  "validation",
]

/**
 * Integration test files that also run on Node and Bun: they need no container and no `Deno.*`,
 * and prove what a unit test's fakes cannot.
 */
export const RUNTIME_INTEGRATION_TESTS = [
  "platform/server/serve-message-limit.integration.test.ts",
  "server/static-runtime.integration.test.ts",
]

/**
 * Workspace packages and `platform/` subfolders with no root in {@link RUNTIME_TEST_ROOTS}, each
 * with the reason. One that is in neither list fails the run, so a new package or subfolder is
 * run on Node and Bun or named here, never left out unseen.
 */
export const RUNTIME_DENO_ONLY: Record<string, string> = {
  billing: "its tests have not been moved onto Node and Bun yet",
  caldav: "its tests have not been moved onto Node and Bun yet",
  email: "its tests have not been moved onto Node and Bun yet",
  integrations: "its tests have not been moved onto Node and Bun yet",
  "platform/api": "its tests have not been moved onto Node and Bun yet",
  "platform/browser": "it is browser code, and its embed test uses Deno.*",
  "platform/cache": "its tests have not been moved onto Node and Bun yet",
  "platform/cqrs": "its tests have not been moved onto Node and Bun yet",
  "platform/model": "its tests have not been moved onto Node and Bun yet",
  "platform/request-info": "its tests have not been moved onto Node and Bun yet",
  "platform/validation": "its tests have not been moved onto Node and Bun yet",
  realtime: "its tests have not been moved onto Node and Bun yet",
  tasks: "its tests have not been moved onto Node and Bun yet",
}

/** The `platform/<name>` path of each folder directly under `root`, sorted. */
export async function platformParts(root = "platform"): Promise<string[]> {
  const parts: string[] = []
  for await (const entry of Deno.readDir(root)) {
    if (entry.isDirectory) parts.push(`${root}/${entry.name}`)
  }
  return parts.sort()
}

/**
 * Throws on a workspace package or `platform/` subfolder that neither has a folder in `roots` nor
 * is named in `denoOnly`, and on a `denoOnly` name that is not in `packages` or that a root covers
 * after all.
 */
export function assertPackagesListed(
  packages: string[],
  roots: string[] = RUNTIME_TEST_ROOTS,
  denoOnly: Record<string, string> = RUNTIME_DENO_ONLY,
): void {
  const covered = (dir: string) => roots.some((root) => root === dir || root.startsWith(`${dir}/`))
  const missing = packages.filter((dir) => !covered(dir) && !(dir in denoOnly))
  if (missing.length > 0) {
    throw new Error(
      `Packages neither run on Node and Bun nor in RUNTIME_DENO_ONLY: ${missing.join(", ")}`,
    )
  }
  const stale = Object.keys(denoOnly).filter((dir) => !packages.includes(dir) || covered(dir))
  if (stale.length > 0) {
    throw new Error(`RUNTIME_DENO_ONLY names no Deno-only package: ${stale.join(", ")}`)
  }
}

const FIXTURES = "reads its fixtures with Deno.readTextFile or Deno.readFile"

/**
 * Test files under those folders that stay on Deno, each with the reason. A file that cannot run
 * yet goes here, never silently out of the run: an entry whose file is gone fails the run.
 */
export const RUNTIME_TEST_EXCLUDED: Record<string, string> = {
  "bank-statements/formats.test.ts": FIXTURES,
  "bank-statements/infer.test.ts": FIXTURES,
  "bank-statements/pdf.test.ts": FIXTURES,
  "bank-statements/profiles.test.ts": FIXTURES,
  "platform/rate-limit/kv-deno.test.ts": "opens a Deno KV database with Deno.openKv",
  "platform/server/deno-fs.test.ts": "tests the Deno file system adapter",
  "platform/server/runtime-fs.test.ts": "reads Deno.errors while it registers its tests",
  "platform/universal/core-bundle.test.ts": "runs `deno bundle`; `deno task test:bundle` on Deno",
  "platform/universal/ical-tasks-view-days.test.ts": FIXTURES,
  "platform/universal/ical-tasks-view-reorder.test.ts": FIXTURES,
  "platform/universal/ical-tasks-view-search.test.ts": FIXTURES,
  "platform/universal/ical-tasks-view-sort.test.ts": FIXTURES,
  "platform/universal/ical-tasks-view-tree.test.ts": FIXTURES,
  "time/ical-tasks-complete.test.ts": FIXTURES,
  "time/ical-tasks-edit-complete.test.ts": FIXTURES,
  "time/ical-tasks-edit-create.test.ts": FIXTURES,
  "time/ical-tasks-edit-keep-mine.test.ts": FIXTURES,
  "time/ical-tasks-edit-patch.test.ts": FIXTURES,
  "time/ical-tasks-edit-rebase.test.ts": FIXTURES,
  "time/ical-tasks-edit-repeat.test.ts": FIXTURES,
  "time/ical-tasks-model.test.ts": FIXTURES,
  "time/ical-tasks-repeat-due.test.ts": FIXTURES,
  "time/ical-tasks-repeat-from.test.ts": FIXTURES,
  "time/ical-tasks.test.ts": FIXTURES,
  "time/ical.test.ts": FIXTURES,
}

/** Why one test or step stays on Deno, and on which runtimes; both when `runtimes` is left out. */
export interface RuntimeSkip {
  reason: string
  runtimes?: Runtime[]
}

/**
 * Tests and steps, by their exact name, that are skipped in a file that otherwise runs. A name
 * that no test or step of its file has fails the run, so the list cannot outlive a rename.
 */
export const RUNTIME_TEST_SKIPPED: Record<string, Record<string, RuntimeSkip>> = {
  "bank-statements/actual-budget.test.ts": {
    "the main entry imports no sql.js and no Actual Budget reader, and app-exports loads sql.js only when called":
      { reason: "walks the module graph with Deno.readTextFile" },
  },
  "bank-statements/ynab.test.ts": {
    "a zip bomb is refused after a few kilobytes of it are inflated, not all of it": {
      reason: "Node's DecompressionStream takes about 64 KB of input before the cap stops it",
      runtimes: ["node"],
    },
  },
  "net/bounded-body.test.ts": Object.fromEntries(
    [
      "rejects a streamed request body past the cap",
      "applies the stall budget to a request body too",
      "rejects a cap that is not a positive finite number and cancels the body",
    ].map((name) => [name, {
      reason: "builds a Request with a stream body and no `duplex`, which Node refuses",
      runtimes: ["node"],
    }]),
  ),
  "net/url-policy.test.ts": {
    defaultResolver: { reason: "replaces Deno.resolveDns" },
  },
  "platform/server/_write-chunks.test.ts": {
    "rejects with WriteZero when a write lands no bytes, instead of looping forever": {
      reason: "expects Deno.errors.WriteZero",
    },
  },
  "platform/server/process.test.ts": {
    "read this process's environment and id": { reason: "compares with Deno.env and Deno.pid" },
    "run on this Deno process without throwing": { reason: "compares with Deno.args" },
  },
  "platform/server/run-command.test.ts": {
    "returns a readable error instead of throwing when the binary is missing": {
      reason: "its fake throws Deno.errors.NotFound",
    },
    "adds env to the inherited environment and passes cwd, stdin and the arguments": {
      reason: "compares with Deno.env",
    },
    "runs the command through Deno.Command on Deno": { reason: "Deno only" },
  },
  "platform/server/reminder-runner.test.ts": {
    "reminder runner: ticks that take time": {
      reason: "a timing bound that a loaded machine missed on Bun",
      runtimes: ["bun"],
    },
  },
  "platform/server/serve.test.ts": {
    "writes the app's refusal of an upgrade to the raw socket": {
      reason:
        "Bun's Response gives a text body no content-type; the Node adapter's test expects one",
      runtimes: ["bun"],
    },
    "destroys the raw socket and logs why when a refused upgrade's response cannot be read": {
      reason: "Bun reports the test's errored stream as an unhandled error",
      runtimes: ["bun"],
    },
  },
  "platform/server/throttled-saver.test.ts": {
    "rethrows an error that onFlushError throws instead of swallowing it": {
      reason: "listens with globalThis.addEventListener, which Node and Bun lack",
    },
    "names the temp file after this process's id when no pid is given": {
      reason: "compares with Deno.pid",
    },
  },
  "search/mod.test.ts": {
    "search speed, 150-word bodies, 20 hits drawn": {
      reason: "a timing bound that takes seconds; Deno runs it",
    },
  },
  "time/ical-tasks-reminders.test.ts": {
    "dueReminders: how Tasks.org writes reminders and snoozes": { reason: FIXTURES },
  },
  "time/rrule.test.ts": {
    "the owner's 18 Tasks.org rules all parse, step and describe": { reason: FIXTURES },
    "time/rrule, its catalogs and their local imports use web-platform APIs only": {
      reason: FIXTURES,
    },
    "formatRrule gives back a rule parseRrule reads as the same rule": { reason: FIXTURES },
    "formatRrule leaves a rule Tasks.org wrote as it is": { reason: FIXTURES },
  },
}

/** Whether a path names a unit-tier test file: not the integration or the vips tier. */
export const isUnitTestFile = (path: string): boolean =>
  path.endsWith(".test.ts") && !path.endsWith(".integration.test.ts") &&
  !path.endsWith(".vips.test.ts")

/**
 * Picks the unit test files to run off Deno from every file under the roots, sorted. Throws when
 * an excluded or skipped-in file is not among the unit test files, so neither list keeps a file
 * that was moved or deleted.
 */
export const selectRuntimeTestFiles = (
  files: string[],
  excluded: Record<string, string> = RUNTIME_TEST_EXCLUDED,
  skipped: Record<string, unknown> = RUNTIME_TEST_SKIPPED,
): string[] => {
  const tests = files.filter(isUnitTestFile)
  const listed = [...Object.keys(excluded), ...Object.keys(skipped)]
  const stale = listed.filter((path) => !tests.includes(path))
  if (stale.length > 0) throw new Error(`Listed test files that do not exist: ${stale.join(", ")}`)
  return tests.filter((path) => !(path in excluded)).sort()
}

/** The host runner's `test`, from `node:test` or `bun:test`. */
interface HostTest {
  (name: string, fn: () => Promise<void>): unknown
  skip: (name: string, fn: () => Promise<void>) => unknown
}

/**
 * Builds a `Deno.test` on top of the host's `test` (`node:test` or `bun:test`). It takes every
 * call shape of `Deno.test` and honours `ignore`. `t.step` runs in place, as on Deno: a failing
 * step returns `false`, the next step still runs, and the test fails at its end naming the steps
 * that failed. A test or step whose name is in `skip` is skipped; `unused` lists the names in
 * `skip` that no test or step had, leaving out those in `written`: names the file's source spells
 * out, which a step inside a skipped test has although it never runs. Sanitizer and permission
 * options have no meaning off Deno and are dropped.
 *
 * Its source is copied into each bundle with `Function.prototype.toString`, so it may refer to
 * nothing outside its own body.
 */
export function createDenoTest(hostTest: HostTest, skip: string[], written: string[] = []) {
  interface Definition {
    name: string
    fn: (t: unknown) => unknown
    ignore?: boolean
  }
  const unseen = new Set(skip.filter((name) => !written.includes(name)))
  const skipped = (name: string) => skip.includes(name) && (unseen.delete(name) || true)
  const toDefinition = (first: unknown, second?: unknown, third?: unknown): Definition => {
    if (typeof first === "function") return { name: first.name, fn: first as Definition["fn"] }
    if (typeof first === "string") {
      const fn = (typeof second === "function" ? second : third) as Definition["fn"]
      const options = typeof second === "object" && second !== null ? second : {}
      return { ...options, name: first, fn }
    }
    const definition = first as Definition
    return typeof second === "function"
      ? { ...definition, fn: second as Definition["fn"] }
      : definition
  }
  const runWithSteps = async (definition: Definition) => {
    const failures: { name: string; error: unknown }[] = []
    const context = (name: string): unknown => ({
      name,
      origin: "",
      step: async (first: unknown, second?: unknown, third?: unknown) => {
        const step = toDefinition(first, second, third)
        if (step.ignore || skipped(step.name)) return false
        try {
          await step.fn(context(step.name))
          return true
        } catch (error) {
          failures.push({ name: step.name, error })
          return false
        }
      },
    })
    await definition.fn(context(definition.name))
    if (failures.length === 1) {
      throw new Error(`step "${failures[0].name}" failed`, { cause: failures[0].error })
    }
    if (failures.length > 1) {
      throw new AggregateError(
        failures.map((failure) => failure.error),
        `steps failed: ${failures.map((failure) => `"${failure.name}"`).join(", ")}`,
      )
    }
  }
  const test = (first: unknown, second?: unknown, third?: unknown) => {
    const definition = toDefinition(first, second, third)
    const run = () => runWithSteps(definition)
    if (definition.ignore || skipped(definition.name)) hostTest.skip(definition.name, run)
    else hostTest(definition.name, run)
  }
  return { test, unused: () => [...unseen] }
}

const HOST_TEST = "__runtimeDenoTest"

/** The bundle's line that loads the host's `test`; the tests swap it for a fake host. */
export const HOST_IMPORT = `const { test: __hostTest } = await import(\`\${__hostRuntime}:test\`)`

/** Whether `source` holds `name` as a string literal, in any of the three quotes. */
const spellsOut = (source: string, name: string): boolean =>
  [JSON.stringify(name), `'${name}'`, `\`${name}\``].some((literal) => source.includes(literal))

/**
 * Makes one bundle runnable on Node or Bun: every `Deno.test` becomes the host-backed one, which a
 * header defines from the runtime's own test module, and a last test fails when a name in `skips`
 * matched no test or step of the file and the bundle does not spell it out either. The second
 * condition keeps a skipped step of a skipped test, which never runs, from failing the file.
 */
export const prepareBundle = (bundle: string, skips: Record<string, RuntimeSkip> = {}): string => {
  const names = (runtime: Runtime) =>
    Object.entries(skips)
      .filter(([, skip]) => (skip.runtimes ?? RUNTIMES).includes(runtime))
      .map(([name]) => name)
  const written = Object.keys(skips).filter((name) => spellsOut(bundle, name))
  const header = [
    `const __hostRuntime = globalThis.Bun ? "bun" : "node"`,
    HOST_IMPORT,
    `const __runtimeSkips = ${JSON.stringify({ node: names("node"), bun: names("bun") })}`,
    `const __runtime = (${createDenoTest.toString()})(`,
    `  __hostTest, __runtimeSkips[__hostRuntime], ${JSON.stringify(written)})`,
    `const ${HOST_TEST} = __runtime.test`,
  ].join("\n")
  const footer = [
    `__hostTest("every skipped name names a test or step of this file", () => {`,
    `  const unused = __runtime.unused()`,
    `  if (unused.length > 0) throw new Error(\`Skipped names not found: \${unused.join(", ")}\`)`,
    `})`,
  ].join("\n")
  return `${header}\n${bundle.replaceAll(/\bDeno\.test\b/g, HOST_TEST)}\n${footer}\n`
}

/** Every file under `root`, or `root` itself when it is a file, relative to the working folder. */
export async function listFiles(root: string): Promise<string[]> {
  if ((await Deno.stat(root)).isFile) return [root]
  const files: string[] = []
  for await (const entry of Deno.readDir(root)) {
    const path = `${root}/${entry.name}`
    if (entry.isDirectory) files.push(...await listFiles(path))
    else if (entry.isFile) files.push(path)
  }
  return files
}

/** Runs a command with inherited output and returns whether it passed. */
async function run(command: string, args: string[]): Promise<boolean> {
  const child = new Deno.Command(command, {
    args,
    stdin: "null",
    stdout: "inherit",
    stderr: "inherit",
  })
  return (await child.spawn().status).success
}

/** Bundles the chosen test files, runs them on each runtime asked for, and returns the exit code. */
async function main(args: string[]): Promise<number> {
  const unknown = args.filter((arg) => !RUNTIMES.includes(arg as Runtime))
  if (unknown.length > 0) throw new Error(`Unknown runtime: ${unknown.join(", ")}`)
  const runtimes = args.length > 0 ? args as Runtime[] : RUNTIMES

  assertPackagesListed([
    ...workspaceDirs(await Deno.readTextFile("deno.jsonc")),
    ...await platformParts(),
  ])
  const files = (await Promise.all(RUNTIME_TEST_ROOTS.map(listFiles))).flat()
  const tests = [...selectRuntimeTestFiles(files), ...RUNTIME_INTEGRATION_TESTS]

  await Deno.mkdir(".volumes", { recursive: true })
  const outdir = await Deno.makeTempDir({ dir: ".volumes", prefix: "runtimes." })
  try {
    const bundled = await run("deno", [
      "bundle",
      "--quiet",
      "--platform",
      "deno",
      "--outdir",
      outdir,
      ...tests,
    ])
    if (!bundled) return 1
    // `deno bundle` names each output after its entry, relative to the entries' common folder.
    const bundles = (await listFiles(outdir)).filter((path) => path.endsWith(".test.js"))
    const runnable: string[] = []
    for (const test of tests) {
      const bundle = bundles.find((path) => `${path.slice(0, -3)}.ts`.endsWith(`/${test}`))
      if (!bundle) throw new Error(`No bundle for ${test}`)
      const path = `${bundle.slice(0, -3)}.mjs`
      const source = await Deno.readTextFile(bundle)
      await Deno.writeTextFile(path, prepareBundle(source, RUNTIME_TEST_SKIPPED[test]))
      runnable.push(`./${path}`)
    }
    console.log(`${runnable.length} test files on ${runtimes.join(" and ")}`)

    const failed: Runtime[] = []
    for (const runtime of runtimes) {
      const passed = runtime === "node"
        ? await run("node", ["--test", ...runnable])
        // Deno and Node give a test no time limit; Bun's default 5 s failed a slow test on a
        // loaded CI machine (#1113). 30 s keeps a hang visible.
        : await run("bun", ["test", "--timeout", "30000", ...runnable])
      if (!passed) failed.push(runtime)
    }
    for (const runtime of runtimes) {
      console.log(`test:runtimes ${runtime}: ${failed.includes(runtime) ? "failed" : "passed"}`)
    }
    return failed.length > 0 ? 1 : 0
  } finally {
    await Deno.remove(outdir, { recursive: true })
  }
}

if (import.meta.main) Deno.exit(await main(Deno.args))
