/**
 * `deno task doc:examples` and `deno task doc:lint`: the published docs, checked.
 *
 * - `examples` type-checks the code blocks in the JSDoc of every entry point, of every file an
 *   entry point re-exports from, and in every README (`deno check --doc-only`), so an example an
 *   agent copies still compiles.
 * - `lint` runs `deno doc --lint` over every entry point at once: each export has JSDoc and
 *   explicit types, and names no type the package keeps private. All entry points go in one run,
 *   because a type one entry exports is public for every other entry that names it. A private
 *   type that a dependency declares (arktype's `Type`, postgres.js's `Sql`) is no finding, since
 *   only that dependency could make it public; one that a file of this repository declares is.
 *
 * Every file is checked, so a new file is covered from its first commit.
 */

import { loadEntries, reexportedFiles, resolveEntry, workspaceDirs } from "./contract.ts"

/** The files to type-check: `files` deduplicated and sorted. Throws when there is none. */
export function filesToCheck(files: string[]): string[] {
  const checked = [...new Set(files)].sort()
  if (checked.length === 0) throw new Error(`no files to check`)
  return checked
}

/**
 * Whether `block` is a `private-type-ref` finding on a dependency's type. `deno doc` prints the
 * referenced declaration as `<line> | <text>` without its file, so the type counts as a
 * dependency's only when `ours` says no file of this repository has `text` on that line. A block
 * whose referenced declaration cannot be read is kept.
 */
function dependencyTypeRef(block: string, ours: (line: number, text: string) => boolean): boolean {
  if (!block.startsWith("error[private-type-ref]:")) return false
  const ref = block.match(/^\s*(\d+) \| (.*)\n\s*\|\s+- this is the referenced type$/m)
  return ref !== null && !ours(Number(ref[1]), ref[2])
}

/**
 * Reads `deno doc --lint` output and returns its findings: each `error[…]` or `warning[…]` block
 * as `deno` printed it, and any text before the first block that is not blank, indented, or a
 * `Download`, `Check` or `Warning` line, since it may hide an error. The summary line, and what
 * follows it up to the next block, is dropped. A `private-type-ref` block on a type no repository
 * file declares is dropped too, since a dependency's type cannot be made public here; `ours` tells
 * whether a file of the repository has `text` on line `line`, and by default every type counts as
 * ours.
 */
export function lintFindings(
  output: string,
  ours: (line: number, text: string) => boolean = () => true,
): string[] {
  const errors: string[] = []
  const lines = output.split("\n")
  const starts = lines.flatMap((line, index) =>
    /^(error|warning)(\[[^\]]*\])?:/.test(line) ? [index] : []
  )
  // Deno's own progress and `Warning` lines, and their indented `at` lines, are no findings.
  const preamble = lines.slice(0, starts[0] ?? lines.length)
    .filter((line) => !/^(\s|$|Download |Check |Warning )/.test(line))
  if (preamble.length > 0) errors.push(preamble.join("\n"))
  for (const [i, start] of starts.entries()) {
    const blockLines = lines.slice(start, starts[i + 1] ?? lines.length)
    const end = blockLines.findIndex((line) =>
      /^error: Found \d+ documentation lint errors?\.?$/.test(line)
    )
    const block = blockLines.slice(0, end === -1 ? undefined : end).join("\n").trimEnd()
    if (block !== "" && !dependencyTypeRef(block, ours)) errors.push(block)
  }
  return errors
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

/** Every entry point and every file it re-exports from, at any depth, sorted. */
async function publicFiles(): Promise<string[]> {
  const seen = new Set<string>()
  const visit = async (file: string) => {
    if (seen.has(file)) return
    seen.add(file)
    for (const next of reexportedFiles(await Deno.readTextFile(file), file)) await visit(next)
  }
  for (const file of await entryFiles()) await visit(file)
  return [...seen].sort()
}

/** Runs `deno` with `args` and returns its exit code and everything it printed. */
async function runDeno(args: string[]): Promise<{ code: number; output: string }> {
  const { code, stdout, stderr } = await new Deno.Command("deno", {
    args,
    env: { NO_COLOR: "1" },
    stdin: "null",
  }).output()
  const decoder = new TextDecoder()
  return { code, output: decoder.decode(stdout) + decoder.decode(stderr) }
}

/** Type-checks the examples of every file in one run. */
async function examples(): Promise<number> {
  const files = filesToCheck([...await publicFiles(), ...await readmes()])
  const { code, output } = await runDeno(["check", "--doc-only", "--quiet", ...files])
  if (code !== 0) console.error(output)
  return code
}

/** Every line of every `.ts` file in the workspace members, as `<line number> | <text>`. */
async function sourceLines(): Promise<Set<string>> {
  const lines = new Set<string>()
  const visit = async (dir: string) => {
    for await (const entry of Deno.readDir(dir)) {
      const path = `${dir}/${entry.name}`
      if (entry.isDirectory) await visit(path)
      if (!entry.isFile || !path.endsWith(".ts")) continue
      const text = await Deno.readTextFile(path)
      text.split("\n").forEach((line, index) => lines.add(`${index + 1} | ${line}`))
    }
  }
  for (const dir of workspaceDirs(await Deno.readTextFile("deno.jsonc"))) await visit(dir)
  return lines
}

async function lint(): Promise<number> {
  const { code, output } = await runDeno(["doc", "--lint", ...await entryFiles()])
  const lines = await sourceLines()
  const errors = lintFindings(output, (line, text) => lines.has(`${line} | ${text}`))
  // A failed run whose every error is a dependency's type is fine; one with no error block is not.
  if (code !== 0 && errors.length === 0 && !/^error\[/m.test(output)) {
    console.error(output)
    return code
  }
  for (const error of errors) console.error(`${error}\n`)
  if (errors.length > 0) console.error(`${errors.length} documentation error(s).`)
  return errors.length === 0 ? 0 : 1
}

if (import.meta.main) {
  const mode = Deno.args[0]
  if (mode === "examples") Deno.exit(await examples())
  if (mode === "lint") Deno.exit(await lint())
  throw new Error(`usage: doc-check.ts examples|lint (got ${mode})`)
}
