/**
 * Sets one new version in every workspace member's `deno.json` and regenerates `llms.txt` at that
 * version, the first step of a release (`AGENTS.md`, "Releasing"). The release PR is the only one
 * that rewrites `llms.txt`, `infra/postgres-schemas.json` (the SQL of every `*_POSTGRES_*` export
 * as released) and `CHANGELOG.md` (the notes of `changelog.d/` are folded in, then
 * `## Unreleased` becomes the version). The folded note files are deleted last. It writes and
 * deletes nothing when a config refuses the version, a note file is malformed, a changed schema
 * export has no upgrade note (`postgres-schemas.ts`), or `llms.txt` cannot be built. The
 * background lead runs it from `.ringmaster/release.json`.
 *
 * ```bash
 * deno task release:bump 1.131.0
 * ```
 *
 * @module
 */
import { workspaceDirs } from "./contract.ts"
import { buildLlms } from "./llms.ts"
import { buildPackageJson, formatPackageJson } from "./package-json.ts"
import {
  assertNotes,
  discoverSchemas,
  type ReadFiles,
  readSchemaState,
  releaseChangelog,
  snapshotText,
} from "./postgres-schemas.ts"

const SNAPSHOT = "infra/postgres-schemas.json"

/** A plain `X.Y.Z` version: no prefix, pre-release or build part, no leading zeros. */
const PLAIN_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
/** A config's `"version"` line, its value captured. */
const VERSION_LINE = /^(\s*"version"\s*:\s*")([^"]*)(")/gm

/** Throws unless `version` is a plain `X.Y.Z`. */
function assertPlainVersion(version: string): void {
  if (!PLAIN_VERSION.test(version)) {
    throw new Error(`"${version}" is not a plain X.Y.Z version, e.g. 1.131.0`)
  }
}

/** Whether plain version `a` is greater than plain version `b`, compared part by part. */
export function isGreater(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number))
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] > y[i]
  }
  return false
}

/**
 * The value of a config's one `"version"` line.
 *
 * @throws When the text has no `"version"` line or more than one.
 */
export function currentVersion(text: string): string {
  const lines = [...text.matchAll(VERSION_LINE)]
  if (lines.length !== 1) {
    throw new Error(`expected one "version" line, found ${lines.length}`)
  }
  return lines[0][2]
}

/**
 * Rewrites the one `"version"` line of a config's text, leaving every other byte as it was.
 *
 * @throws When the version is not a plain `X.Y.Z`, the text has no `"version"` line or more than
 *   one, or the new version is not greater than the current one.
 */
export function setVersion(text: string, version: string): string {
  assertPlainVersion(version)
  const current = currentVersion(text)
  assertPlainVersion(current)
  if (!isGreater(version, current)) {
    throw new Error(`${version} is not greater than the current version ${current}`)
  }
  return text.replace(VERSION_LINE, (_, start, _old, end) => `${start}${version}${end}`)
}

/**
 * The new text of every member's config for a version, without writing anything.
 *
 * @param version The new version, a plain `X.Y.Z`.
 * @param configs Each member directory with the current text of its `deno.json`.
 * @returns Each member directory with its new config text.
 * @throws When the version is malformed, the members do not all carry one current version, or a
 *   config refuses the version (see {@link setVersion}), naming its directory.
 */
export function planBumps(version: string, configs: Map<string, string>): Map<string, string> {
  assertPlainVersion(version)
  if (configs.size === 0) throw new Error("the workspace has no members")
  const currents = new Map<string, string>()
  for (const [dir, text] of configs) {
    try {
      currents.set(dir, currentVersion(text))
    } catch (error) {
      throw new Error(`${dir}/: ${(error as Error).message}`)
    }
  }
  const distinct = new Set(currents.values())
  if (distinct.size > 1) {
    const list = [...currents].map(([dir, v]) => `${dir} ${v}`).join(", ")
    throw new Error(`members carry different versions: ${list}`)
  }
  const planned = new Map<string, string>()
  for (const [dir, text] of configs) {
    try {
      planned.set(dir, setVersion(text, version))
    } catch (error) {
      throw new Error(`${dir}/: ${(error as Error).message}`)
    }
  }
  return planned
}

/**
 * Everything a release bump writes: each member's new config text, the new `llms.txt`, the new
 * `infra/postgres-schemas.json` and the new `CHANGELOG.md`.
 */
export interface ReleasePlan {
  configs: Map<string, string>
  packageJson?: string
  llms: string
  snapshot: string
  changelog: string
}

/** The schema state a release is checked against, see `postgres-schemas.ts`. */
export interface SchemaState {
  current: Map<string, string>
  snapshot: Map<string, string>
  changelog: string
}

/**
 * Plans a release bump without writing anything: first the new configs, which refuses a bad
 * version before the slow render, then the upgrade notes, then `llms.txt` rendered at the new
 * version.
 *
 * @param render Builds the text of `llms.txt` for a version (`buildLlms`).
 * @throws When `planBumps` refuses the version, a changed `*_POSTGRES_*` export has no upgrade
 *   note, or the render fails; then there is no plan to write.
 */
export async function planRelease(
  version: string,
  configs: Map<string, string>,
  render: (version: string) => Promise<string>,
  { current, snapshot, changelog }: SchemaState,
  rootConfigText?: string,
): Promise<ReleasePlan> {
  const planned = planBumps(version, configs)
  assertNotes(current, snapshot, changelog)
  return {
    configs: planned,
    ...(rootConfigText !== undefined
      ? { packageJson: formatPackageJson(buildPackageJson(rootConfigText, planned)) }
      : {}),
    llms: await render(version),
    snapshot: snapshotText(current),
    changelog: releaseChangelog(changelog, version),
  }
}

/** The files a release bump reads, writes and deletes; `Deno` is one. */
export interface ReleaseFiles extends ReadFiles {
  writeTextFile(path: URL, text: string): Promise<void>
  remove(path: URL): Promise<void>
}

/** A planned release and the note files it folded in. */
export interface Release {
  plan: ReleasePlan
  fragments: Map<string, string>
}

/**
 * Reads the repository at `root` and plans its release, see {@link planRelease}.
 *
 * @param current The current SQL of every schema export (`discoverSchemas`).
 * @throws When `planRelease` or a note file refuses the release.
 */
export async function readRelease(
  root: URL,
  version: string,
  render: (version: string) => Promise<string>,
  current: Map<string, string>,
  files: ReadFiles = Deno,
): Promise<Release> {
  const rootConfigText = await files.readTextFile(new URL("deno.jsonc", root))
  const configs = new Map<string, string>()
  for (const dir of workspaceDirs(rootConfigText)) {
    configs.set(dir, await files.readTextFile(new URL(`${dir}/deno.json`, root)))
  }
  const state = await readSchemaState(root, current, files)
  const plan = await planRelease(version, configs, render, state, rootConfigText)
  return { plan, fragments: state.fragments }
}

/** Writes a release, then deletes its note files, so an interrupted run loses no note. */
export async function writeRelease(
  root: URL,
  { plan, fragments }: Release,
  files: ReleaseFiles = Deno,
): Promise<void> {
  for (const [dir, text] of plan.configs) {
    await files.writeTextFile(new URL(`${dir}/deno.json`, root), text)
  }
  if (plan.packageJson !== undefined) {
    await files.writeTextFile(new URL("package.json", root), plan.packageJson)
  }
  await files.writeTextFile(new URL("llms.txt", root), plan.llms)
  await files.writeTextFile(new URL(SNAPSHOT, root), plan.snapshot)
  await files.writeTextFile(new URL("CHANGELOG.md", root), plan.changelog)
  for (const name of fragments.keys()) {
    await files.remove(new URL(`changelog.d/${name}`, root))
  }
}

if (import.meta.main) {
  if (Deno.args.length !== 1) {
    console.error("Usage: deno task release:bump <X.Y.Z>")
    Deno.exit(1)
  }
  const version = Deno.args[0]
  const root = new URL("../../", import.meta.url)
  let release: Release
  try {
    release = await readRelease(root, version, buildLlms, await discoverSchemas(root))
  } catch (error) {
    console.error(`Version bump refused: ${(error as Error).message}`)
    Deno.exit(1)
  }
  await writeRelease(root, release)
  console.log(
    `Set ${version} in all ${release.plan.configs.size} packages and regenerated package.json, ` +
      `llms.txt, ${SNAPSHOT} and CHANGELOG.md.`,
  )
}
