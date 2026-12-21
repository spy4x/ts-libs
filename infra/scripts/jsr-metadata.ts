/**
 * Applies `infra/jsr-metadata.json` to every `@spy4x/*` package on JSR through its package API
 * (`PATCH https://api.jsr.io/scopes/spy4x/packages/<package>`, see
 * https://api.jsr.io/.well-known/openapi, schema `UpdatePackageRequest`). That schema is a
 * `oneOf`: a single request body may set only `description`, only `githubRepository` or only
 * `runtimeCompat`, never more than one at a time — so this script sends three PATCH requests per
 * package, one per field.
 *
 * Run with `deno task jsr:metadata -- --dry-run` to print the requests without sending them (no
 * token needed), or `deno task jsr:metadata` to apply them for real, which requires the
 * `JSR_API_TOKEN` environment variable (a JSR personal access token with `package:update` scope
 * for the `spy4x` scope — see CONTRIBUTING.md "Maintaining" for where to create one). The token
 * is read once, used only in the `Authorization` header, and never logged or printed.
 *
 * `deno task jsr:metadata -- --check` sends nothing and needs no token: it reads every package
 * from the public API and fails, listing each field, when JSR differs from the file. A tag build
 * applies the file and then runs this check (`.woodpecker.yml`, `jsr-metadata`).
 */

interface RepositoryConfig {
  owner: string
  name: string
}

interface RuntimeCompat {
  browser?: boolean
  deno?: boolean
  node?: boolean
  workerd?: boolean
  bun?: boolean
}

interface PackageMetadata {
  description: string
  runtimeCompat: RuntimeCompat
}

interface MetadataFile {
  repository: RepositoryConfig
  packages: Record<string, PackageMetadata>
}

export interface PatchRequest {
  method: "PATCH"
  url: string
  body: { description: string } | { githubRepository: RepositoryConfig } | {
    runtimeCompat: RuntimeCompat
  }
}

const API_BASE = "https://api.jsr.io"
const SCOPE = "spy4x"

/** Reads and parses `infra/jsr-metadata.json`, relative to the repo root the script runs from. */
export async function loadMetadata(path: string): Promise<MetadataFile> {
  const text = await Deno.readTextFile(path)
  return JSON.parse(text) as MetadataFile
}

/**
 * Builds the three PATCH requests (description, githubRepository, runtimeCompat) for one
 * package, in the fixed order the report prints them.
 */
export function buildPackageRequests(
  packageName: string,
  metadata: PackageMetadata,
  repository: RepositoryConfig,
): PatchRequest[] {
  const url = `${API_BASE}/scopes/${SCOPE}/packages/${packageName}`
  return [
    { method: "PATCH", url, body: { description: metadata.description } },
    { method: "PATCH", url, body: { githubRepository: repository } },
    { method: "PATCH", url, body: { runtimeCompat: metadata.runtimeCompat } },
  ]
}

/** Builds every PATCH request for every package in the metadata file, in file order. */
export function buildAllRequests(metadata: MetadataFile): PatchRequest[] {
  const requests: PatchRequest[] = []
  for (const [packageName, packageMetadata] of Object.entries(metadata.packages)) {
    requests.push(...buildPackageRequests(packageName, packageMetadata, metadata.repository))
  }
  return requests
}

/** Reads `JSR_API_TOKEN` from the environment, throwing when it is missing or empty. */
export function requireApiToken(): string {
  const token = Deno.env.get("JSR_API_TOKEN")
  if (!token) {
    throw new Error(
      "JSR_API_TOKEN is not set. Create a JSR personal access token for the spy4x scope " +
        "(see CONTRIBUTING.md 'Maintaining') and export it before running this task.",
    )
  }
  return token
}

/** Sends one PATCH request with the given bearer token, throwing on a non-OK response. */
export async function sendRequest(request: PatchRequest, token: string): Promise<void> {
  const response = await fetch(request.url, {
    method: request.method,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(request.body),
  })
  if (!response.ok) {
    const text = await response.text()
    throw new Error(`${request.method} ${request.url} -> ${response.status}: ${text}`)
  }
}

/** The fields of JSR's `GET /scopes/{scope}/packages/{package}` answer this script compares. */
export interface LivePackage {
  description?: string
  runtimeCompat?: Record<string, boolean | null | undefined>
  githubRepository?: { owner: string; name: string } | null
}

/** Drops the runtimes JSR or the file leaves unknown (`null` or absent), so only flags compare. */
function knownRuntimes(compat: Record<string, boolean | null | undefined> = {}): string {
  const known = Object.entries(compat).filter(([, flag]) => typeof flag === `boolean`).sort()
  return JSON.stringify(Object.fromEntries(known))
}

/**
 * Lists, one line each, every field of one package whose live value on JSR differs from the
 * file: the description, the runtime flags (a runtime JSR marks `false` differs from one the file
 * leaves out) and the linked GitHub repository.
 */
export function packageDifferences(
  packageName: string,
  metadata: PackageMetadata,
  repository: RepositoryConfig,
  live: LivePackage,
): string[] {
  const differences: string[] = []
  if ((live.description ?? ``) !== metadata.description) {
    differences.push(
      `${packageName}: description is ${JSON.stringify(live.description ?? ``)}, ` +
        `the file has ${JSON.stringify(metadata.description)}`,
    )
  }
  const liveRuntimes = knownRuntimes(live.runtimeCompat)
  const fileRuntimes = knownRuntimes({ ...metadata.runtimeCompat })
  if (liveRuntimes !== fileRuntimes) {
    differences.push(
      `${packageName}: runtimeCompat is ${liveRuntimes}, the file has ${fileRuntimes}`,
    )
  }
  const linked = live.githubRepository
  if (linked?.owner !== repository.owner || linked?.name !== repository.name) {
    const shown = linked ? `${linked.owner}/${linked.name}` : `not linked`
    differences.push(
      `${packageName}: githubRepository is ${shown}, the file has ` +
        `${repository.owner}/${repository.name}`,
    )
  }
  return differences
}

/**
 * `--check` mode: reads every package from JSR's public API (no token) and returns 0 when all of
 * them match the file, else prints each difference, or the failed read, and returns 1.
 */
export async function runCheck(
  metadata: MetadataFile,
  log: (line: string) => void = console.log,
): Promise<number> {
  const problems: string[] = []
  for (const [packageName, packageMetadata] of Object.entries(metadata.packages)) {
    const url = `${API_BASE}/scopes/${SCOPE}/packages/${packageName}`
    const response = await fetch(url)
    if (!response.ok) {
      problems.push(`${packageName}: GET ${url} -> ${response.status}: ${await response.text()}`)
      continue
    }
    const live = await response.json() as LivePackage
    problems.push(...packageDifferences(packageName, packageMetadata, metadata.repository, live))
  }
  if (problems.length === 0) {
    log(
      `JSR matches infra/jsr-metadata.json for ${Object.keys(metadata.packages).length} packages.`,
    )
    return 0
  }
  log(`JSR differs from infra/jsr-metadata.json (apply it with \`deno task jsr:metadata\`):`)
  for (const problem of problems) log(`  ${problem}`)
  return 1
}

function printRequest(request: PatchRequest): void {
  console.log(`${request.method} ${request.url}`)
  console.log(`  ${JSON.stringify(request.body)}`)
}

if (import.meta.main) {
  const dryRun = Deno.args.includes("--dry-run")
  const metadata = await loadMetadata(
    new URL("../jsr-metadata.json", import.meta.url).pathname,
  )
  const requests = buildAllRequests(metadata)

  if (Deno.args.includes(`--check`)) {
    Deno.exit(await runCheck(metadata))
  } else if (dryRun) {
    console.log(`Dry run: ${requests.length} request(s), nothing sent.\n`)
    for (const request of requests) printRequest(request)
  } else {
    const token = requireApiToken()
    for (const request of requests) {
      printRequest(request)
      await sendRequest(request, token)
    }
    console.log(`\nApplied ${requests.length} request(s).`)
  }
}
