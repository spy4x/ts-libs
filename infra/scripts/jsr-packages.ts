/**
 * Checks the workspace packages against JSR (#914). Tags v1.119.0 to v1.122.0 never reached JSR
 * because a new package had never been created there, and only the tag build's `deno publish`
 * said so. Three modes:
 *
 * - `exists`: fails when a workspace member is unknown to JSR, so the PR that adds it fails, not a
 *   later tag build.
 * - `versions <tag>`: before a tag build's `publish` step, fails when any workspace member's
 *   `deno.json` version differs from `<tag>` (with one leading `v` stripped).
 * - `published <version>`: after a tag build's `publish` step, fails and notifies the owner through
 *   ntfy when a member does not list `<version>` on JSR within about five minutes.
 */
import { workspaceDirs } from "./contract.ts"

const SCOPE = "@spy4x"
const ATTEMPTS = 3
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000

/** What the checks need from the outside world, injected so tests run without network or sleep. */
export interface Deps {
  fetch: typeof fetch
  sleep: (ms: number) => Promise<void>
  /** Milliseconds since the epoch, like `Date.now`. */
  now: () => number
  log: (line: string) => void
  /** Per-request timeout for JSR and ntfy HTTP calls. Defaults to 15 seconds. */
  requestTimeoutMs?: number
}

/** One package's `meta.json` lookup: found with its version keys, missing (404) or unreachable. */
export type MetaResult =
  | { kind: "found"; versions: string[] }
  | { kind: "missing" }
  | { kind: "unreachable"; reason: string }

/**
 * Reads `https://jsr.io/@spy4x/<name>/meta.json`. A 404 is `missing` at once; any other non-2xx
 * answer or network error is retried, `unreachable` after the third attempt. The body is untrusted:
 * one that is not JSON or has no `versions` object reads as no versions.
 */
export async function fetchMeta(name: string, deps: Deps): Promise<MetaResult> {
  let reason = ""
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    if (attempt > 1) await deps.sleep(attempt * 1000)
    try {
      const response = await deps.fetch(`https://jsr.io/${SCOPE}/${name}/meta.json`, {
        signal: AbortSignal.timeout(deps.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
      })
      if (response.status === 404) {
        await response.body?.cancel()
        return { kind: "missing" }
      }
      if (response.ok) return { kind: "found", versions: versionsOf(await response.text()) }
      await response.body?.cancel()
      reason = `HTTP ${response.status}`
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error)
    }
  }
  return { kind: "unreachable", reason }
}

function versionsOf(body: string): string[] {
  try {
    const versions = JSON.parse(body)?.versions
    return typeof versions === "object" && versions !== null ? Object.keys(versions) : []
  } catch {
    return []
  }
}

/** `exists` mode: returns the exit code, 1 when a package is missing on JSR or JSR is unreachable. */
export async function runExists(names: string[], deps: Deps): Promise<number> {
  let code = 0
  for (const name of names) {
    const meta = await fetchMeta(name, deps)
    if (meta.kind === "missing") {
      deps.log(
        `${SCOPE}/${name} does not exist on JSR. Create it first at ` +
          `https://jsr.io/new?scope=spy4x&package=${name} (AGENTS.md, "Adding a package").`,
      )
      code = 1
    } else if (meta.kind === "unreachable") {
      deps.log(
        `Could not reach JSR for ${SCOPE}/${name} after ${ATTEMPTS} attempts: ${meta.reason}`,
      )
      code = 1
    }
  }
  if (code === 0) deps.log(`All ${names.length} packages exist on JSR.`)
  return code
}

/** How long `published` mode polls JSR, whose `meta.json` can lag a little behind a publish. */
export interface PollOptions {
  intervalMs: number
  timeoutMs: number
}

/**
 * Returns the packages whose `meta.json` still lacks `version` at the deadline, polling every
 * `intervalMs`. A package JSR does not know or cannot serve counts as lacking it.
 */
export async function missingVersions(
  names: string[],
  version: string,
  deps: Deps,
  poll: PollOptions,
): Promise<string[]> {
  const deadline = deps.now() + poll.timeoutMs
  let pending = names
  while (true) {
    const still: string[] = []
    for (const name of pending) {
      const meta = await fetchMeta(name, deps)
      if (meta.kind !== "found" || !meta.versions.includes(version)) still.push(name)
    }
    pending = still
    if (pending.length === 0 || deps.now() + poll.intervalMs > deadline) return pending
    await deps.sleep(poll.intervalMs)
  }
}

/**
 * `published` mode: returns 0 when every package lists `version` on JSR, else logs the missing
 * ones, sends one ntfy message and returns 1. The message is fail-open: no ntfy config or a failed
 * send logs a warning and leaves the exit code at 1.
 */
export async function runPublished(
  names: string[],
  version: string,
  deps: Deps,
  env: (key: string) => string | undefined,
  poll: PollOptions = { intervalMs: 20_000, timeoutMs: 300_000 },
): Promise<number> {
  const missing = await missingVersions(names, version, deps, poll)
  if (missing.length === 0) {
    deps.log(`All ${names.length} packages list ${version} on JSR.`)
    return 0
  }
  const list = missing.map((name) => `${SCOPE}/${name}`).join(", ")
  deps.log(`Not on JSR at ${version}: ${list}`)
  const url = env("NTFY_URL")?.replace(/\/$/, "")
  const topic = env("NTFY_TOPIC")
  const token = env("NTFY_TOKEN")
  if (!url || !topic || !token) {
    deps.log("Warning: NTFY_URL, NTFY_TOPIC or NTFY_TOKEN is not set, so no notification was sent.")
    return 1
  }
  const pipeline = env("CI_PIPELINE_URL")
  try {
    const response = await deps.fetch(`${url}/${topic}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, title: `ts-libs v${version}: not on JSR` },
      body: pipeline ? `${list}\n${pipeline}` : list,
      signal: AbortSignal.timeout(deps.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
    })
    await response.body?.cancel()
    if (!response.ok) {
      deps.log(`Warning: the ntfy notification failed with HTTP ${response.status}.`)
    }
  } catch (error) {
    deps.log(`Warning: the ntfy notification failed: ${error}`)
  }
  return 1
}

/** A workspace member's JSR name (without `@spy4x/`) and its `deno.json` version. */
export interface PackageVersion {
  name: string
  version: string | undefined
}

/**
 * `versions` mode: fails when the tag (with one leading `v` stripped) differs from any workspace
 * member's version, naming every package that differs.
 */
export function runCheckVersions(
  packages: PackageVersion[],
  tag: string,
  log: (line: string) => void,
): number {
  const expected = tag.startsWith("v") ? tag.slice(1) : tag
  if (!expected) {
    log(`Tag "${tag}" has no version.`)
    return 1
  }
  if (packages.length === 0) {
    log("No workspace packages found.")
    return 1
  }
  const mismatched = packages.filter((pkg) => pkg.version !== expected)
  if (mismatched.length > 0) {
    for (const pkg of mismatched) {
      log(
        `${SCOPE}/${pkg.name} is at version ${pkg.version ?? "missing"}, ` +
          `expected ${expected} from tag ${tag}.`,
      )
    }
    return 1
  }
  log(`All ${packages.length} packages match ${expected}.`)
  return 0
}

/** The JSR package names (without `@spy4x/`) and versions of the workspace members at `root`. */
export async function workspacePackageVersions(root = "."): Promise<PackageVersion[]> {
  const packages: PackageVersion[] = []
  for (const dir of workspaceDirs(await Deno.readTextFile(`${root}/deno.jsonc`))) {
    const config = JSON.parse(await Deno.readTextFile(`${root}/${dir}/deno.json`))
    const name = config.name
    if (typeof name !== "string" || !name.startsWith(`${SCOPE}/`)) {
      throw new Error(`${dir}/deno.json: name must start with ${SCOPE}/, got ${name}`)
    }
    packages.push({
      name: name.slice(SCOPE.length + 1),
      version: typeof config.version === "string" ? config.version : undefined,
    })
  }
  return packages
}

/** The JSR package names (without `@spy4x/`) of the workspace members at `root`. */
export async function workspacePackages(root = "."): Promise<string[]> {
  return (await workspacePackageVersions(root)).map((pkg) => pkg.name)
}

if (import.meta.main) {
  const deps: Deps = {
    fetch,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: Date.now,
    log: console.log,
  }
  const [mode, arg] = Deno.args
  if (mode === "versions" && Deno.args.length >= 2) {
    Deno.exit(runCheckVersions(await workspacePackageVersions(), arg, console.log))
  }
  const names = await workspacePackages()
  if (mode === "exists") Deno.exit(await runExists(names, deps))
  if (mode === "published" && arg) {
    Deno.exit(await runPublished(names, arg, deps, (key) => Deno.env.get(key)))
  }
  throw new Error("usage: jsr-packages.ts exists | versions <tag> | published <version>")
}
