/**
 * `deno task schemas:check`: fails when a `*_POSTGRES_*` SQL export changed, was added or was
 * removed since the last release without an "Upgrade" note in `CHANGELOG.md`, because an app that
 * bumps the library must then run a migration (#1432). The baseline is
 * `infra/postgres-schemas.json`, the SQL as of the last release; only `release:bump` writes it.
 * The check never calls git.
 *
 * @module
 */
import { workspaceDirs } from "./contract.ts"

/** An exported string constant whose name holds `_POSTGRES_`, its name captured. */
const EXPORT_LINE = /^export const ([A-Z0-9_]*_POSTGRES_[A-Z0-9_]*) =/gm
/** Directories that hold no published code. */
const SKIPPED_DIR = /^(node_modules|testdata|(__)?fixtures(__)?|\..*)$/
const UNRELEASED = /^## Unreleased[ \t]*$/m

/** A module with the `*_POSTGRES_*` names its text exports and its loaded exports. */
export interface SchemaModule {
  file: string
  names: string[]
  module: Record<string, unknown>
}

/**
 * Export name to SQL text for the given modules.
 *
 * @throws When a name is exported by two modules or its value is not a string.
 */
export function collectSchemas(modules: SchemaModule[]): Map<string, string> {
  const schemas = new Map<string, string>()
  const files = new Map<string, string>()
  for (const { file, names, module } of modules) {
    for (const name of names) {
      const other = files.get(name)
      if (other !== undefined) throw new Error(`${name} is exported by both ${other} and ${file}`)
      files.set(name, file)
      const value = module[name]
      if (typeof value !== "string") throw new Error(`${name} in ${file} is not a string`)
      schemas.set(name, value)
    }
  }
  return schemas
}

/** Every `.ts` file under `dir` that is not a test, as paths relative to `root`. */
async function sourceFiles(root: URL, dir: string): Promise<string[]> {
  const files: string[] = []
  for await (const entry of Deno.readDir(new URL(`${dir}/`, root))) {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory) {
      if (!SKIPPED_DIR.test(entry.name)) files.push(...await sourceFiles(root, path))
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) files.push(path)
  }
  return files
}

/** The current SQL of every `*_POSTGRES_*` export in the workspace members' non-test modules. */
export async function discoverSchemas(root: URL): Promise<Map<string, string>> {
  const dirs = workspaceDirs(await Deno.readTextFile(new URL("deno.jsonc", root)))
  const modules: SchemaModule[] = []
  for (const dir of dirs) {
    let files: string[]
    try {
      files = await sourceFiles(root, dir)
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) continue
      throw error
    }
    for (const file of files.sort()) {
      const text = await Deno.readTextFile(new URL(file, root))
      const names = [...text.matchAll(EXPORT_LINE)].map((match) => match[1])
      if (names.length > 0) {
        modules.push({ file, names, module: await import(new URL(file, root).href) })
      }
    }
  }
  return collectSchemas(modules)
}

/**
 * Reads the text of `infra/postgres-schemas.json`.
 *
 * @throws When it is not a JSON object of strings.
 */
export function parseSnapshot(text: string): Map<string, string> {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error(`infra/postgres-schemas.json is not JSON`)
  }
  if (
    typeof value !== "object" || value === null || Array.isArray(value) ||
    !Object.values(value).every((sql) => typeof sql === "string")
  ) {
    throw new Error(`infra/postgres-schemas.json must be a JSON object of SQL strings`)
  }
  return new Map(Object.entries(value))
}

/** The snapshot file text for a schema map: keys sorted, two-space indent, final newline. */
export function snapshotText(schemas: Map<string, string>): string {
  const sorted = Object.fromEntries([...schemas].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  return `${JSON.stringify(sorted, null, 2)}\n`
}

/** The lines of the `### Upgrade` subsections inside `## Unreleased`, or `undefined` without it. */
function unreleasedUpgrade(changelog: string): string | undefined {
  const lines = changelog.split("\n")
  const start = lines.findIndex((line) => UNRELEASED.test(line))
  if (start === -1) return undefined
  const kept: string[] = []
  let inUpgrade = false
  for (const line of lines.slice(start + 1)) {
    if (/^## /.test(line)) break
    if (/^### /.test(line)) inUpgrade = /^### Upgrade[ \t]*$/.test(line)
    else if (inUpgrade) kept.push(line)
  }
  return kept.join("\n")
}

/**
 * The exports whose SQL changed, was added or was removed since the snapshot and that no line
 * under `## Unreleased`, `### Upgrade` names in backticks.
 *
 * @throws When something changed and the changelog has no `## Unreleased` heading.
 */
export function missingNotes(
  current: Map<string, string>,
  snapshot: Map<string, string>,
  changelog: string,
): string[] {
  const changed = [...new Set([...current.keys(), ...snapshot.keys()])].sort()
    .filter((name) => current.get(name) !== snapshot.get(name))
  if (changed.length === 0) return []
  const notes = unreleasedUpgrade(changelog)
  if (notes === undefined) throw new Error("CHANGELOG.md has no `## Unreleased` heading")
  return changed.filter((name) => !notes.includes(`\`${name}\``))
}

/**
 * The changelog after a release: `## Unreleased` becomes `## <version>` with a fresh empty
 * `## Unreleased` above it. Unchanged when Unreleased has no content or is missing.
 */
export function releaseChangelog(changelog: string, version: string): string {
  const lines = changelog.split("\n")
  const start = lines.findIndex((line) => UNRELEASED.test(line))
  if (start === -1) return changelog
  const end = lines.findIndex((line, i) => i > start && /^## /.test(line))
  const body = lines.slice(start + 1, end === -1 ? undefined : end).join("")
  if (body.trim() === "") return changelog
  return changelog.replace(UNRELEASED, `## Unreleased\n\n## ${version}`)
}

/** Fails with each export that lacks a note and where to add it. */
export function assertNotes(
  current: Map<string, string>,
  snapshot: Map<string, string>,
  changelog: string,
): void {
  const missing = missingNotes(current, snapshot, changelog)
  if (missing.length > 0) {
    throw new Error(
      `a schema export changed since the last release without an upgrade note. Add a line naming ` +
        `each in backticks under "## Unreleased" > "### Upgrade" in CHANGELOG.md, saying what an ` +
        `app must run:\n${missing.map((name) => `  \`${name}\``).join("\n")}`,
    )
  }
}

if (import.meta.main) {
  const root = new URL("../../", import.meta.url)
  try {
    assertNotes(
      await discoverSchemas(root),
      parseSnapshot(await Deno.readTextFile(new URL("infra/postgres-schemas.json", root))),
      await Deno.readTextFile(new URL("CHANGELOG.md", root)),
    )
  } catch (error) {
    console.error(`schemas:check failed: ${(error as Error).message}`)
    Deno.exit(1)
  }
}
