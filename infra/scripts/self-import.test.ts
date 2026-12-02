// A package that imports itself by its own name (`@spy4x/server/sign-in` inside `server/`)
// resolves locally through the workspace, so `deno task publish:dry` passes. JSR resolves the
// same specifier against the registry, where the version being published does not exist yet,
// and the real publish fails. That broke the first 1.0.0 publish of `@spy4x/server`. Inside a
// package, sibling files are imported by relative path; the package name is for other packages.

import { assert, assertEquals } from "@std/assert"
import { fromFileUrl, join, relative } from "@std/path"

const root = fromFileUrl(new URL("../../", import.meta.url))

/** Every `.ts` file under `dir`, skipping tests, which are never published. */
async function* publishedSources(dir: string): AsyncGenerator<string> {
  for await (const entry of Deno.readDir(dir)) {
    const path = join(dir, entry.name)
    if (entry.isDirectory) yield* publishedSources(path)
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) yield path
  }
}

/** The `workspace` members named in the root `deno.jsonc`, as directory names. */
async function workspaceMembers(): Promise<string[]> {
  const text = await Deno.readTextFile(join(root, "deno.jsonc"))
  const list = text.match(/"workspace"\s*:\s*\[([^\]]*)\]/)
  assert(list, "the root deno.jsonc has no workspace list: is `root` the repository root?")
  return [...list[1].matchAll(/"\.\/([^"]+)"/g)].map((match) => match[1])
}

/** A member's package name, or `undefined` when the member's directory does not exist yet. */
async function packageName(member: string): Promise<string | undefined> {
  try {
    const config = JSON.parse(await Deno.readTextFile(join(root, member, "deno.json")))
    return config.name
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined
    throw error
  }
}

/**
 * The lines of `source` that import the package `name` by name, counted from 1.
 *
 * It finds `from "…"`, a side-effect `import "…"` and a dynamic `import("…")`: `deno publish`
 * rewrites all three, so all three fail on JSR the same way. It reads the whole text, not line by
 * line, so a dynamic import split across lines is seen too, and takes a backtick only after
 * `import(`, since doc comments quote package names in backticks. Block comments, JSDoc among
 * them, are blanked first, keeping their line breaks: a usage example in a doc imports by package
 * name, as a caller does, and `deno publish` never rewrites comments.
 */
function selfImportLines(source: string, name: string): number[] {
  const ownName = new RegExp(
    `(?:(?:from|import)\\s*["']|import\\s*\\(\\s*["'\`])${name}["'\`/]`,
    "g",
  )
  const text = source.replace(
    /^[ \t]*\/\*[\s\S]*?\*\//gm,
    (comment) => comment.replace(/[^\n]/g, " "),
  )
  return [...text.matchAll(ownName)].map((match) => text.slice(0, match.index).split("\n").length)
}

Deno.test("an import by the package's own name in a JSDoc example is not a self-import", () => {
  const source = [
    `import { join } from "@std/path"`,
    `/**`,
    ` * @example`,
    " * ```ts",
    ` * import { serve } from "@spy4x/server/serve"`,
    ` * const kv = await import("@spy4x/server/kv")`,
    " * ```",
    ` */`,
    `export const a = 1`,
  ].join("\n")
  assertEquals(selfImportLines(source, "@spy4x/server"), [])
})

Deno.test("a real import by the package's own name is a self-import, after a JSDoc example", () => {
  const source = [
    `/** Example: \`import { serve } from "@spy4x/server/serve"\` */`,
    `import { serve } from "@spy4x/server/serve"`,
    `import "@spy4x/server"`,
    `const kv = await import(`,
    `  "@spy4x/server/kv"`,
    `)`,
  ].join("\n")
  assertEquals(selfImportLines(source, "@spy4x/server"), [2, 3, 4])
})

Deno.test("no published file imports its own package by name", async () => {
  const offenders: string[] = []
  const members = await workspaceMembers()
  let scanned = 0
  for (const member of members) {
    const name = await packageName(member)
    if (name === undefined) continue
    scanned++
    for await (const file of publishedSources(join(root, member))) {
      for (const line of selfImportLines(await Deno.readTextFile(file), name)) {
        offenders.push(`${relative(root, file)}:${line}`)
      }
    }
  }
  // A wrong `root` or a member the list parser dropped must not pass by scanning less: every
  // member whose directory exists is scanned, and that is at least the eight on JSR today.
  const existing = members.filter((member) => {
    try {
      return Deno.statSync(join(root, member)).isDirectory
    } catch {
      return false
    }
  })
  assertEquals(scanned, existing.length)
  assert(scanned >= 8, `scanned ${scanned} packages, expected at least 8`)
  assertEquals(offenders, [])
})
