/**
 * Sets one new version in every workspace member's `deno.json` and in the header of `llms.txt`,
 * the first step of a release (`AGENTS.md`, "Releasing"). It writes nothing when any file refuses
 * the version. The background lead runs it from `.ringmaster/release.json`.
 *
 * ```bash
 * deno task release:bump 1.131.0
 * ```
 *
 * @module
 */
import { workspaceDirs } from "./contract.ts"
import { header } from "./llms.ts"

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
 * Swaps the header of `llms.txt` from version `current` to `next`, leaving every other byte as it
 * was: a version bump changes nothing else in the file, its fingerprint included.
 *
 * @throws When the text does not start with the header at `current`, so `llms.txt` is stale.
 */
export function bumpLlmsHeader(text: string, current: string, next: string): string {
  const old = header(current).join("\n") + "\n"
  if (!text.startsWith(old)) {
    throw new Error(
      `llms.txt: the header is not at ${current}; run \`deno task llms\` first, then bump`,
    )
  }
  return header(next).join("\n") + "\n" + text.slice(old.length)
}

if (import.meta.main) {
  if (Deno.args.length !== 1) {
    console.error("Usage: deno task release:bump <X.Y.Z>")
    Deno.exit(1)
  }
  const version = Deno.args[0]
  const root = new URL("../../", import.meta.url)
  const dirs = workspaceDirs(await Deno.readTextFile(new URL("deno.jsonc", root)))
  const configs = new Map<string, string>()
  for (const dir of dirs) {
    configs.set(dir, await Deno.readTextFile(new URL(`${dir}/deno.json`, root)))
  }
  const llmsUrl = new URL("llms.txt", root)
  let planned: Map<string, string>
  let llms: string
  try {
    planned = planBumps(version, configs)
    const current = currentVersion([...configs.values()][0])
    llms = bumpLlmsHeader(await Deno.readTextFile(llmsUrl), current, version)
  } catch (error) {
    console.error(`Version bump refused: ${(error as Error).message}`)
    Deno.exit(1)
  }
  for (const [dir, text] of planned) {
    await Deno.writeTextFile(new URL(`${dir}/deno.json`, root), text)
  }
  await Deno.writeTextFile(llmsUrl, llms)
  console.log(`Set ${version} in all ${planned.size} packages and in the llms.txt header.`)
}
