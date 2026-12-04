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
 * Every file is checked unless `doc-check-pending.ts` lists it, so a new file is covered from
 * its first commit. A listed file that passes fails its run until it leaves the list, so the list
 * only shrinks. Issue #1056 tracks emptying it.
 */

import { toFileUrl } from "@std/path"
import { loadEntries, reexportedFiles, resolveEntry, workspaceDirs } from "./contract.ts"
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

/** What {@link lintFindings} and {@link exampleFindings} make of a run. */
export interface DocFindings {
  /**
   * The error blocks in files that are not pending, as `deno` printed them, and any other message
   * the run printed that is no summary line, since it may hide an error.
   */
  errors: string[]
  /** Pending files with no error left: they must leave the list. */
  passing: string[]
}

/**
 * Splits `output` into blocks at each line `header` matches and keeps the blocks in files not
 * listed in `pending`. `location` finds a block's file; `root` is the absolute path or URL the
 * locations start with. A block with no location is kept as an error, since it cannot be told
 * apart from one in a file that is not pending, and so is any text before the first block that is
 * not blank, indented, or a `Download`, `Check` or `Warning` line. Lines `summary` matches, and
 * what follows them up to the next block, are dropped, and so is a block `ignore` accepts.
 */
function findings(
  output: string,
  { header, location, summary, root, pending, ignore = () => false }: {
    header: RegExp
    location: RegExp
    summary: RegExp
    root: string
    pending: string[]
    ignore?: (block: string) => boolean
  },
): DocFindings {
  const errors: string[] = []
  const failing = new Set<string>()
  const lines = output.split("\n")
  const starts = lines.flatMap((line, index) => header.test(line) ? [index] : [])
  // Deno's own progress and `Warning` lines, and their indented `at` lines, are no findings.
  const preamble = lines.slice(0, starts[0] ?? lines.length)
    .filter((line) => !/^(\s|$|Download |Check |Warning )/.test(line))
  if (preamble.length > 0) errors.push(preamble.join("\n"))
  for (const [i, start] of starts.entries()) {
    const blockLines = lines.slice(start, starts[i + 1] ?? lines.length)
    const end = blockLines.findIndex((line) => summary.test(line))
    const block = blockLines.slice(0, end === -1 ? undefined : end).join("\n").trimEnd()
    if (block === "" || ignore(block)) continue
    const found = block.match(location)
    if (found === null) {
      errors.push(block)
      continue
    }
    const file = found[1].startsWith(`${root}/`) ? found[1].slice(root.length + 1) : found[1]
    failing.add(file)
    if (!pending.includes(file)) errors.push(block)
  }
  return { errors, passing: pending.filter((file) => !failing.has(file)) }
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
 * Reads `deno doc --lint` output: its `error[…]` blocks, located by their `-->` line, and any
 * other message. `root` is the absolute path the output's file paths start with. A
 * `private-type-ref` block on a type no repository file declares is dropped, since a dependency's
 * type cannot be made public here; `ours` tells whether a file of the repository has `text` on
 * line `line`, and by default every type counts as ours.
 */
export function lintFindings(
  output: string,
  root: string,
  pending: string[],
  ours: (line: number, text: string) => boolean = () => true,
): DocFindings {
  return findings(output, {
    header: /^(error|warning)(\[[^\]]*\])?:/,
    location: /^\s*--> (.+):\d+:\d+$/m,
    summary: /^error: Found \d+ documentation lint errors?\.?$/,
    root,
    pending,
    ignore: (block) => dependencyTypeRef(block, ours),
  })
}

/**
 * Reads `deno check --doc-only` output: its `TS… [ERROR]` blocks, located by their `at` line
 * (`file:///…/x.ts#4-7.ts:2:7` for a code block of `x.ts`), and any other message. `rootUrl` is
 * the `file://` URL of the repository, without a trailing slash.
 */
export function exampleFindings(output: string, rootUrl: string, pending: string[]): DocFindings {
  return findings(output, {
    header: /^(TS\d+ \[ERROR\]|error:)/,
    location: /^\s+at (file:\/\/[^#\s]+?)(?:#\d+-\d+\.\w+)?:\d+:\d+$/m,
    summary: /^(Found \d+ errors?\.|error: Type checking failed\.)$/,
    root: rootUrl,
    pending,
  })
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

/** Prints the findings of a run and returns its exit code; `list` names the pending list. */
function report(code: number, output: string, found: DocFindings, list: string): number {
  // A failed run whose every error is in a pending file is fine; one with no error block is not.
  if (code !== 0 && found.errors.length === 0 && !/^(TS\d+ \[ERROR\]|error\[)/m.test(output)) {
    console.error(output)
    return code
  }
  for (const error of found.errors) console.error(`${error}\n`)
  if (found.errors.length > 0) console.error(`${found.errors.length} documentation error(s).`)
  if (found.passing.length > 0) {
    console.error(`These files pass now; remove them from ${list} in doc-check-pending.ts:`)
    for (const file of found.passing) console.error(`  ${file}`)
  }
  return found.errors.length === 0 && found.passing.length === 0 ? 0 : 1
}

/**
 * Type-checks the examples of `pending` and returns those that pass now. A syntax error stops
 * `deno check` before it type-checks anything, so the file that has one is set aside and the rest
 * checked again, until a run type-checks them all.
 */
async function pendingFindings(pending: string[], rootUrl: string): Promise<DocFindings> {
  const failing: string[] = []
  let left = pending
  while (left.length > 0) {
    const { code, output } = await runDeno(["check", "--doc-only", "--quiet", ...left])
    if (code === 0) break
    const found = exampleFindings(output, rootUrl, left)
    if (found.errors.length > 0 || found.passing.length === left.length) {
      return { errors: found.errors.length > 0 ? found.errors : [output], passing: [] }
    }
    failing.push(...left.filter((file) => !found.passing.includes(file)))
    if (!/^error: (?!Type checking failed\.)/m.test(output)) break
    left = found.passing
  }
  return { errors: [], passing: pending.filter((file) => !failing.includes(file)) }
}

/**
 * Type-checks the examples of every file that is not pending in one run, then the pending ones,
 * so a pending file that passes now is reported and the list only shrinks.
 */
async function examples(): Promise<number> {
  const files = filesToCheck([...await publicFiles(), ...await readmes()], PENDING_EXAMPLES)
  const { code, output } = await runDeno(["check", "--doc-only", "--quiet", ...files])
  if (code !== 0) {
    console.error(output)
    return code
  }
  const pending = await pendingFindings(PENDING_EXAMPLES, toFileUrl(Deno.cwd()).href)
  return report(0, "", pending, "PENDING_EXAMPLES")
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
  const found = lintFindings(
    output,
    Deno.cwd(),
    PENDING_LINT,
    (line, text) => lines.has(`${line} | ${text}`),
  )
  return report(code, output, found, "PENDING_LINT")
}

if (import.meta.main) {
  const mode = Deno.args[0]
  if (mode === "examples") Deno.exit(await examples())
  if (mode === "lint") Deno.exit(await lint())
  throw new Error(`usage: doc-check.ts examples|lint (got ${mode})`)
}
