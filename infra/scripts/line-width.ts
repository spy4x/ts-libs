/**
 * `deno task lines:check`: fails when a line this change adds is longer than 100 columns.
 *
 * `deno fmt` wraps code at 100 columns but leaves long strings, comments and Markdown prose alone,
 * so the limit needs its own check. Only added lines count, so an old long line is wrapped when
 * someone touches it, and a PR never has to rewrap its neighbours.
 *
 * "Added" means the diff from the merge base with `origin/main` to the working tree, staged and
 * unstaged changes included. With `LINE_WIDTH_DIFF` set, the script reads that unified diff file
 * instead of running git: CI's Deno image has no git, so the `added-lines` step writes the diff.
 * No base and no diff file is a failure, never a pass.
 */

/** The column limit, the `lineWidth` of `deno fmt` in the root `deno.jsonc`. */
export const LINE_WIDTH = 100

/**
 * Files the check reads: what `deno fmt` formats with prose that it does not wrap. The generated
 * `llms.txt` and config such as `deno.jsonc` (task commands, image digests) are not among them.
 */
const CHECKED = /\.(ts|tsx|js|mjs|md)$/

/** Fixtures, recorded byte for byte: `__fixtures__/`, `fixtures/`, `*-fixtures/`, `testdata/`. */
const EXCLUDED = /(^|\/)(__fixtures__|[\w-]*fixtures|testdata)\//

/** A Markdown table row: `deno fmt` aligns its columns, so it cannot be wrapped. */
const TABLE_ROW = /^\s*\|/

/** An added line over the limit. */
export interface LongLine {
  path: string
  line: number
  columns: number
}

/** Whether lines added to `path` are held to the limit. */
export function isChecked(path: string): boolean {
  return CHECKED.test(path) && !EXCLUDED.test(path)
}

/**
 * The added lines over {@link LINE_WIDTH} in a unified diff, as `git diff` prints it. Columns are
 * code points, so a non-ASCII character counts once.
 */
export function longAddedLines(diff: string): LongLine[] {
  const found: LongLine[] = []
  let path: string | undefined
  let line = 0
  let oldLeft = 0
  let newLeft = 0
  for (const text of diff.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      if (text.startsWith("+")) {
        const content = text.slice(1)
        const columns = [...content].length
        const table = path?.endsWith(".md") && TABLE_ROW.test(content)
        if (path !== undefined && columns > LINE_WIDTH && !table) {
          found.push({ path, line, columns })
        }
        line++
        newLeft--
      } else if (text.startsWith("-")) {
        oldLeft--
      } else if (text.startsWith(" ")) {
        line++
        oldLeft--
        newLeft--
      }
      continue
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text)
    if (hunk) {
      oldLeft = Number(hunk[1] ?? 1)
      line = Number(hunk[2])
      newLeft = Number(hunk[3] ?? 1)
    } else if (text.startsWith("+++ ")) {
      const name = text.slice(4).replace(/\t$/, "")
      path = name.startsWith("b/") && isChecked(name.slice(2)) ? name.slice(2) : undefined
    }
  }
  return found
}

async function git(...args: string[]): Promise<string> {
  const { code, stdout, stderr } = await new Deno.Command("git", { args, stdin: "null" }).output()
  const decoder = new TextDecoder()
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${decoder.decode(stderr).trim()}`)
  return decoder.decode(stdout)
}

async function readDiff(): Promise<string> {
  const file = Deno.env.get("LINE_WIDTH_DIFF")
  if (file) return await Deno.readTextFile(file)
  const base = (await git("merge-base", "origin/main", "HEAD")).trim()
  return await git(
    "-c",
    "core.quotePath=false",
    "diff",
    "--no-color",
    "--no-ext-diff",
    "-M",
    "-U0",
    base,
  )
}

if (import.meta.main) {
  let diff: string
  try {
    diff = await readDiff()
  } catch (error) {
    console.error(`Cannot find the added lines: ${error instanceof Error ? error.message : error}`)
    console.error("Run `git fetch origin main`, or set LINE_WIDTH_DIFF to a unified diff file.")
    Deno.exit(1)
  }
  const long = longAddedLines(diff)
  for (const { path, line, columns } of long) {
    console.log(`${path}:${line}: ${columns} columns, over ${LINE_WIDTH}`)
  }
  if (long.length > 0) {
    console.log(`${long.length} added line(s) over ${LINE_WIDTH} columns; wrap them.`)
  }
  Deno.exit(long.length === 0 ? 0 : 1)
}
