/**
 * Generates and checks the root `package.json` from `deno.jsonc` and every workspace member's
 * `<dir>/deno.json` `imports` map.
 *
 * ```bash
 * deno task package:sync   # writes package.json
 * deno task package:check  # exits 1 when package.json is missing or out of sync
 * ```
 *
 * @module
 */
import { workspaceDirs } from "./contract.ts"

export const DEV_DEPENDENCIES: Record<string, string> = {
  "@dprint/json": "0.28.4",
  "@dprint/markdown": "0.21.1",
  "@dprint/typescript": "0.96.1",
  "dprint": "0.67.2",
  "dprint-plugin-malva": "0.16.2",
  "dprint-plugin-markup": "0.28.0",
  "dprint-plugin-yaml": "0.6.0",
}

export interface GeneratedPackageJson {
  name: string
  private: boolean
  type: "module"
  scripts: Record<string, string>
  dependencies: Record<string, string>
  devDependencies: Record<string, string>
  packageManager: string
  trustedDependencies: string[]
}

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const NPM_SPEC = /^npm:(@[^/]+\/[^/@]+|[^/@]+)(?:@([^/]+))?(?:\/.*)?$/
const JSR_SPEC = /^jsr:@([^/]+)\/([^/@]+)(?:@([^/]+))?(\/.*)?$/

interface ImportConfig {
  imports?: Record<string, string>
}

/**
 * Parses a JSONC string by stripping `//` line comments, `/* *\/` block comments, and trailing
 * commas while preserving comment-like text and escapes inside double-quoted strings.
 */
export function parseJsonc(text: string): unknown {
  let out = ""
  let i = 0
  let inString = false

  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]

    if (inString) {
      out += ch
      if (ch === "\\" && i + 1 < text.length) {
        out += next
        i += 2
        continue
      }
      if (ch === '"') inString = false
      i++
      continue
    }

    if (ch === '"') {
      inString = true
      out += ch
      i++
      continue
    }

    if (ch === "/" && next === "/") {
      i += 2
      while (i < text.length && text[i] !== "\n") i++
      continue
    }

    if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2)
      if (end === -1) throw new Error("unterminated block comment in JSONC")
      i = end + 2
      continue
    }

    out += ch
    i++
  }

  // Strip trailing commas before `}` or `]` outside strings.
  let cleaned = ""
  inString = false
  for (let j = 0; j < out.length; j++) {
    const ch = out[j]
    if (inString) {
      cleaned += ch
      if (ch === "\\" && j + 1 < out.length) {
        cleaned += out[++j]
        continue
      }
      if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      cleaned += ch
      continue
    }
    if (ch === ",") {
      let k = j + 1
      while (k < out.length && /\s/.test(out[k])) k++
      if (out[k] === "}" || out[k] === "]") continue
    }
    cleaned += ch
  }

  return JSON.parse(cleaned)
}

function assertExactVersion(spec: string, version: string | undefined, source: string): string {
  if (!version || !EXACT_VERSION.test(version)) {
    throw new Error(`${source}: unpinned or missing version in "${spec}"`)
  }
  return version
}

function sortRecord(map: Map<string, string>): Record<string, string> {
  return Object.fromEntries(
    [...map.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
  )
}

function recordDep(
  deps: Map<string, string>,
  key: string,
  value: string,
  source: string,
): void {
  const existing = deps.get(key)
  if (existing !== undefined && existing !== value) {
    throw new Error(
      `${source}: conflicting version for "${key}" ("${existing}" vs "${value}")`,
    )
  }
  deps.set(key, value)
}

function addImports(
  deps: Map<string, string>,
  imports: Record<string, string> | undefined,
  source: string,
): void {
  if (!imports) return
  for (const [key, spec] of Object.entries(imports)) {
    if (spec.startsWith("./") || spec.startsWith("../")) continue

    if (spec.startsWith("npm:")) {
      const match = NPM_SPEC.exec(spec)
      if (!match) throw new Error(`${source}: invalid npm specifier "${spec}" for "${key}"`)
      const [, pkg, rawVersion] = match
      const version = assertExactVersion(spec, rawVersion, source)
      const hasSubpath = spec.slice("npm:".length + pkg.length + 1 + version.length).startsWith("/")
      const depKey = hasSubpath ? pkg : key
      const depValue = depKey === pkg ? version : `npm:${pkg}@${version}`
      recordDep(deps, depKey, depValue, source)
      continue
    }

    if (spec.startsWith("jsr:")) {
      const match = JSR_SPEC.exec(spec)
      if (!match) throw new Error(`${source}: invalid jsr specifier "${spec}" for "${key}"`)
      const [, scope, pkg, rawVersion, subpath] = match
      const version = assertExactVersion(spec, rawVersion, source)
      const depKey = subpath ? `@${scope}/${pkg}` : key
      const depValue = `npm:@jsr/${scope}__${pkg}@${version}`
      recordDep(deps, depKey, depValue, source)
      continue
    }

    throw new Error(`${source}: unsupported import scheme in "${spec}" for "${key}"`)
  }
}

/** Builds the deterministic `package.json` object from root and member Deno config texts. */
export function buildPackageJson(
  rootConfigText: string,
  memberConfigs: Map<string, string>,
): GeneratedPackageJson {
  const rootConfig = parseJsonc(rootConfigText) as ImportConfig
  const deps = new Map<string, string>()

  addImports(deps, rootConfig.imports, "deno.jsonc")
  for (const [dir, text] of memberConfigs) {
    const memberConfig = parseJsonc(text) as ImportConfig
    addImports(deps, memberConfig.imports, `${dir}/deno.json`)
  }

  return {
    name: "ts-libs",
    private: true,
    type: "module",
    scripts: {
      fmt: "dprint fmt",
      "fmt:check": "dprint check",
    },
    dependencies: sortRecord(deps),
    devDependencies: sortRecord(new Map(Object.entries(DEV_DEPENDENCIES))),
    packageManager: "bun@1.5.0",
    trustedDependencies: [],
  }
}

/** Serializes a `package.json` object with 2-space indent and a trailing newline. */
export function formatPackageJson(pkg: GeneratedPackageJson): string {
  return `${JSON.stringify(pkg, null, 2)}\n`
}

export interface PackageFiles {
  readTextFile(path: URL): Promise<string>
  writeTextFile(path: URL, text: string): Promise<void>
}

/** Reads `deno.jsonc` and member configs at `root` and returns `package.json` text. */
export async function generatePackageJsonText(
  root: URL = new URL("../../", import.meta.url),
  files: Pick<PackageFiles, "readTextFile"> = Deno,
): Promise<string> {
  const rootConfigText = await files.readTextFile(new URL("deno.jsonc", root))
  const dirs = workspaceDirs(rootConfigText)
  const memberConfigs = new Map<string, string>()
  for (const dir of dirs) {
    try {
      memberConfigs.set(dir, await files.readTextFile(new URL(`${dir}/deno.json`, root)))
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) continue
      throw error
    }
  }
  return formatPackageJson(buildPackageJson(rootConfigText, memberConfigs))
}

/** Compares `package.json` at `root` to generated output; throws on missing or mismatch. */
export async function checkPackageJson(
  root: URL = new URL("../../", import.meta.url),
  files: Pick<PackageFiles, "readTextFile"> = Deno,
): Promise<void> {
  const expected = await generatePackageJsonText(root, files)
  const target = new URL("package.json", root)
  let actual: string
  try {
    actual = await files.readTextFile(target)
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      throw new Error(`package.json is missing. Run "deno task package:sync" to generate it.`)
    }
    throw error
  }
  if (actual !== expected) {
    throw new Error(
      `package.json is out of sync with deno.jsonc and workspace members. ` +
        `Run "deno task package:sync" to regenerate it.`,
    )
  }
}

if (import.meta.main) {
  const mode = Deno.args[0]
  if (mode !== "--write" && mode !== "--check") {
    console.error("Usage: deno run infra/scripts/package-json.ts --write | --check")
    Deno.exit(1)
  }

  const root = new URL("../../", import.meta.url)

  if (mode === "--write") {
    await Deno.writeTextFile(new URL("package.json", root), await generatePackageJsonText(root))
  } else {
    try {
      await checkPackageJson(root)
    } catch (error) {
      console.error((error as Error).message)
      Deno.exit(1)
    }
  }
}
