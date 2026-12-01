/**
 * `deno task doc:examples` and `deno task doc:lint`: the published docs, checked.
 *
 * - `examples` type-checks the code blocks in the JSDoc of every entry point and in every
 *   README (`deno check --doc-only`), so an example an agent copies still compiles.
 * - `lint` runs `deno doc --lint` over every entry point at once: each export has JSDoc and
 *   explicit types, and names no type the package keeps private. All entry points go in one run,
 *   because a type one entry exports is public for every other entry that names it.
 *
 * Every file is checked unless `doc-check-pending.ts` lists it, so a new file is covered from
 * its first commit. A listed file that passes fails the lint run until it leaves the list, so
 * the list only shrinks. Issue #1056 tracks emptying it.
 */

import { loadEntries, resolveEntry, workspaceDirs } from "./contract.ts"
import { PENDING_EXAMPLES, PENDING_LINT } from "./doc-check-pending.ts"

/**
 * The files to type-check: `files` without the `pending` ones, deduplicated and sorted. Throws
 * when `pending` names a file that is not among `files`, so a renamed or removed file cannot stay
 * on the list.
 */
export function filesToCheck(files: string[], pending: string[]): string[] {
  const stale = pending.filter((file) => !files.includes(file))
  if (stale.length > 0) {
    throw new Error(`doc-check-pending.ts lists files that are not checked: ${stale.join(", ")}`)
  }
  const checked = [...new Set(files)].filter((file) => !pending.includes(file)).sort()
  if (checked.length === 0) throw new Error(`no files left to check`)
  return checked
}

/** What {@link lintFindings} makes of a `deno doc --lint` run. */
export interface LintFindings {
  /** The error blocks in files that are not pending, as `deno doc` printed them. */
  errors: string[]
  /** Pending files with no error left: they must leave the list. */
  passing: string[]
}

/**
 * Splits `deno doc --lint` output into its error blocks and keeps those in files not listed in
 * `pending`. `root` is the absolute path the output's file paths start with. Throws on an error
 * block with no file location, since it could not be told apart from a pending one.
 */
export function lintFindings(output: string, root: string, pending: string[]): LintFindings {
  const blocks = output.split(/^(?=error\[)/m).filter((block) => block.startsWith("error["))
  const errors: string[] = []
  const failing = new Set<string>()
  for (const block of blocks) {
    const location = block.match(/^\s*--> (.+):\d+:\d+$/m)
    if (location === null) throw new Error(`deno doc --lint error without a location:\n${block}`)
    const file = location[1].startsWith(`${root}/`)
      ? location[1].slice(root.length + 1)
      : location[1]
    failing.add(file)
    if (!pending.includes(file)) errors.push(block.trimEnd())
  }
  return { errors, passing: pending.filter((file) => !failing.has(file)) }
}

async function exists(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false
    throw error
  }
}

async function entryFiles(): Promise<string[]> {
  const entries = await loadEntries()
  return [...new Set(await Promise.all(entries.map(({ specifier }) => resolveEntry(specifier))))]
}

async function readmes(): Promise<string[]> {
  const dirs = workspaceDirs(await Deno.readTextFile("deno.jsonc"))
  const found: string[] = []
  for (const path of ["README.md", ...dirs.map((dir) => `${dir}/README.md`)]) {
    if (await exists(path)) found.push(path)
  }
  return found
}

async function examples(): Promise<number> {
  const files = filesToCheck([...await entryFiles(), ...await readmes()], PENDING_EXAMPLES)
  const command = new Deno.Command("deno", {
    args: ["check", "--doc-only", "--quiet", ...files],
    stdin: "null",
  })
  return (await command.spawn().status).code
}

async function lint(): Promise<number> {
  const { code, stdout, stderr } = await new Deno.Command("deno", {
    args: ["doc", "--lint", ...await entryFiles()],
    env: { NO_COLOR: "1" },
    stdin: "null",
  }).output()
  const decoder = new TextDecoder()
  const output = decoder.decode(stdout) + decoder.decode(stderr)
  const { errors, passing } = lintFindings(output, Deno.cwd(), PENDING_LINT)
  if (code !== 0 && errors.length === 0 && !/^error: Found \d+ documentation lint/m.test(output)) {
    console.error(output)
    return code
  }
  for (const error of errors) console.error(`${error}\n`)
  if (errors.length > 0) console.error(`${errors.length} documentation lint error(s).`)
  if (passing.length > 0) {
    console.error(`These files pass now; remove them from PENDING_LINT in doc-check-pending.ts:`)
    for (const file of passing) console.error(`  ${file}`)
  }
  return errors.length === 0 && passing.length === 0 ? 0 : 1
}

if (import.meta.main) {
  const mode = Deno.args[0]
  if (mode === "examples") Deno.exit(await examples())
  if (mode === "lint") Deno.exit(await lint())
  throw new Error(`usage: doc-check.ts examples|lint (got ${mode})`)
}
