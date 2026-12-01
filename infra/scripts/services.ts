/**
 * `deno task services:up|down|logs`: the integration services of this checkout, under a compose
 * project of its own (#1055).
 *
 * Every worktree gets its own project name, so `services:down` in one worktree never stops the
 * containers another worktree's run is using, and its own host ports: the compose file publishes
 * each port as a random loopback port, and `infra/scripts/test-integration.ts` reads them back
 * with `docker compose ps` and hands them to the tests through the `TS_LIBS_IT_*` variables.
 */

/** Overrides the compose project name this checkout derives from its folder. */
export const PROJECT_ENV = "TS_LIBS_IT_PROJECT"

/** The compose file, relative to the repository root, where `deno task` runs. */
export const COMPOSE_FILE = "infra/compose.integration.yml"

const CREDENTIAL = "integration-test-only"

/**
 * The compose project name for the checkout at `root`, or `override` when it is set. An override
 * must start with `ts-libs-it-`, since `services:down` removes the project's volumes.
 *
 * The name is `ts-libs-it-`, the folder's name and six hex characters of a hash of the whole path,
 * so two worktrees whose folders share a name still get two projects. Compose accepts lower-case
 * letters, digits, `-` and `_`, starting with a letter or digit; anything else becomes `-`.
 */
export async function projectName(root: string, override?: string): Promise<string> {
  const given = override?.trim()
  if (given) {
    // The prefix keeps `services:down` (`down -v`) from removing another project's containers
    // and volumes when the variable names one by mistake.
    if (!/^ts-libs-it-[a-z0-9_-]+$/.test(given)) {
      throw new RangeError(
        `${PROJECT_ENV} must start with "ts-libs-it-" and go on with lower-case letters, digits, "-" or "_", so it can never name another project, got ${
          JSON.stringify(given)
        }`,
      )
    }
    return given
  }
  const folder = root.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? ""
  const slug = folder.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+/, "")
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(root))
  const hash = Array.from(
    new Uint8Array(digest).slice(0, 3),
    (b) => b.toString(16).padStart(2, "0"),
  )
    .join("")
  return `ts-libs-it-${slug ? `${slug}-` : ""}${hash}`
}

/** The `docker compose` arguments that address this checkout's project. */
export function composeArgs(project: string, args: string[]): string[] {
  return ["compose", "-p", project, "-f", COMPOSE_FILE, ...args]
}

/** One published port, as `docker compose ps --format json` lists it. */
interface Publisher {
  TargetPort: number
  PublishedPort: number
}

/** One container, as `docker compose ps --format json` lists it. */
interface ComposeContainer {
  Service: string
  Publishers?: Publisher[] | null
}

/**
 * Each `TS_LIBS_IT_*` address variable a running service answers, given the output of
 * `docker compose ps --format json` (one JSON object per line, or one array).
 *
 * A service that is not running, or publishes no port, gives no variable; its tests then use the
 * harness's default address. They fail with the harness's "start the services" message, unless a
 * stack started before #1055 still holds those fixed ports, in which case they run against it.
 */
export function addressEnv(psOutput: string): Record<string, string> {
  const trimmed = psOutput.trim()
  const containers: ComposeContainer[] = trimmed === ""
    ? []
    : trimmed.startsWith("[")
    ? JSON.parse(trimmed)
    : trimmed.split("\n").map((line) => JSON.parse(line))
  const port = (service: string, target: number): number | undefined =>
    containers.find((c) => c.Service === service)?.Publishers?.find((p) =>
      p.TargetPort === target && p.PublishedPort > 0
    )?.PublishedPort
  const env: Record<string, string> = {}
  const set = (service: string, target: number, vars: (port: number) => Record<string, string>) => {
    const published = port(service, target)
    if (published !== undefined) Object.assign(env, vars(published))
  }
  const local = "127.0.0.1"
  set("postgres", 5432, (p) => ({
    TS_LIBS_IT_POSTGRES_URL: `postgres://${CREDENTIAL}:${CREDENTIAL}@${local}:${p}/${CREDENTIAL}`,
  }))
  set("minio", 9000, (p) => ({ TS_LIBS_IT_S3_ENDPOINT: `http://${local}:${p}` }))
  set("garage", 3900, (p) => ({ TS_LIBS_IT_GARAGE_ENDPOINT: `http://${local}:${p}` }))
  set("mailpit", 1025, (p) => ({ TS_LIBS_IT_SMTP_HOST: local, TS_LIBS_IT_SMTP_PORT: `${p}` }))
  set("mailpit", 8025, (p) => ({ TS_LIBS_IT_MAILPIT_URL: `http://${local}:${p}` }))
  set("redis", 6379, (p) => ({ TS_LIBS_IT_REDIS_HOST: local, TS_LIBS_IT_REDIS_PORT: `${p}` }))
  set("redis-auth", 6379, (p) => ({
    TS_LIBS_IT_REDIS_AUTH_HOST: local,
    TS_LIBS_IT_REDIS_AUTH_PORT: `${p}`,
  }))
  set("radicale", 5232, (p) => ({ TS_LIBS_IT_RADICALE_URL: `http://${local}:${p}` }))
  set("stalwart", 8080, (p) => ({ TS_LIBS_IT_STALWART_URL: `http://${local}:${p}` }))
  return env
}

/**
 * The variables from `found` that `current` does not set already (unset or blank), so an address
 * the caller or CI chose always wins over the one read from compose.
 */
export function unsetOnly(
  found: Record<string, string>,
  current: (name: string) => string | undefined,
): Record<string, string> {
  return Object.fromEntries(Object.entries(found).filter(([name]) => !current(name)?.trim()))
}

/** Every address variable `addressEnv` can set; CI sets all of them itself. */
export const ADDRESS_VARS = [
  "TS_LIBS_IT_POSTGRES_URL",
  "TS_LIBS_IT_S3_ENDPOINT",
  "TS_LIBS_IT_GARAGE_ENDPOINT",
  "TS_LIBS_IT_SMTP_HOST",
  "TS_LIBS_IT_SMTP_PORT",
  "TS_LIBS_IT_MAILPIT_URL",
  "TS_LIBS_IT_REDIS_HOST",
  "TS_LIBS_IT_REDIS_PORT",
  "TS_LIBS_IT_REDIS_AUTH_HOST",
  "TS_LIBS_IT_REDIS_AUTH_PORT",
  "TS_LIBS_IT_RADICALE_URL",
  "TS_LIBS_IT_STALWART_URL",
]

/** The compose project name of the checkout `deno task` runs in. */
export function currentProject(): Promise<string> {
  return projectName(Deno.cwd(), Deno.env.get(PROJECT_ENV))
}

const SUBCOMMANDS: Record<string, string[]> = {
  up: ["up", "-d", "--wait"],
  down: ["down", "-v", "--remove-orphans"],
  logs: ["logs"],
}

if (import.meta.main) {
  const [name, ...rest] = Deno.args
  const subcommand = SUBCOMMANDS[name ?? ""]
  if (!subcommand) throw new Error(`Usage: services.ts up|down|logs [compose arguments]`)
  const project = await currentProject()
  console.error(`compose project: ${project}`)
  const { code } = await new Deno.Command("docker", {
    args: composeArgs(project, [...subcommand, ...rest]),
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  }).spawn().status
  Deno.exit(code)
}
