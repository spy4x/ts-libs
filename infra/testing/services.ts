/**
 * Where the integration tier's dependencies live, and the check every integration
 * test runs before it touches one.
 *
 * This module lives in `infra/` rather than in a package because it is repository
 * tooling: `infra/` is deliberately not a workspace member, so nothing here can be
 * published to JSR by accident or imported by a consumer of `@spy4x/*`.
 *
 * Every address has a default that matches `infra/compose.integration.yml`, and an
 * environment variable that overrides it. CI sets the variables to the Woodpecker
 * service host names; a developer sets none of them.
 */

import { connectTcp } from "@spy4x/platform/server/tcp"

/** Environment variables that point the integration tier at its dependencies. */
export enum IntegrationEnvName {
  PostgresUrl = "TS_LIBS_IT_POSTGRES_URL",
  S3Endpoint = "TS_LIBS_IT_S3_ENDPOINT",
  S3AccessKeyId = "TS_LIBS_IT_S3_ACCESS_KEY_ID",
  S3SecretAccessKey = "TS_LIBS_IT_S3_SECRET_ACCESS_KEY",
  S3Bucket = "TS_LIBS_IT_S3_BUCKET",
  S3Region = "TS_LIBS_IT_S3_REGION",
  GarageEndpoint = "TS_LIBS_IT_GARAGE_ENDPOINT",
  SmtpHost = "TS_LIBS_IT_SMTP_HOST",
  SmtpPort = "TS_LIBS_IT_SMTP_PORT",
  MailpitUrl = "TS_LIBS_IT_MAILPIT_URL",
  RedisHost = "TS_LIBS_IT_REDIS_HOST",
  RedisPort = "TS_LIBS_IT_REDIS_PORT",
  RedisAuthHost = "TS_LIBS_IT_REDIS_AUTH_HOST",
  RedisAuthPort = "TS_LIBS_IT_REDIS_AUTH_PORT",
  RadicaleUrl = "TS_LIBS_IT_RADICALE_URL",
  StalwartUrl = "TS_LIBS_IT_STALWART_URL",
}

/**
 * The credentials every container in `infra/compose.integration.yml` that takes one
 * is started with (the plain Redis takes none; the password-protected one takes this).
 * Deliberately one obviously fake literal: these containers are throw-away, listen on
 * the loopback interface only, and hold nothing worth reading.
 */
export const THROWAWAY_CREDENTIAL = "integration-test-only"

/**
 * The addresses used when neither a `TS_LIBS_IT_*` variable nor `docker compose ps` gives one.
 * `deno task services:up` publishes random host ports since #1055, which `test:integration`
 * passes on as those variables, so these are no longer where the services listen: they are the
 * fixed ports of the stacks before #1055, kept high and unusual so that a test without the
 * services fails with the "start the services" message instead of reaching some other server.
 */
export const LOCAL_DEFAULTS = {
  postgresUrl:
    `postgres://${THROWAWAY_CREDENTIAL}:${THROWAWAY_CREDENTIAL}@127.0.0.1:55432/${THROWAWAY_CREDENTIAL}`,
  s3Endpoint: "http://127.0.0.1:59000",
  s3Bucket: "ts-libs-integration",
  s3Region: "us-east-1",
  garageEndpoint: "http://127.0.0.1:53900",
  smtpHost: "127.0.0.1",
  smtpPort: 51025,
  mailpitUrl: "http://127.0.0.1:58025",
  redisHost: "127.0.0.1",
  redisPort: 56379,
  redisAuthHost: "127.0.0.1",
  redisAuthPort: 56380,
  radicaleUrl: "http://127.0.0.1:55232",
  stalwartUrl: "http://127.0.0.1:58080",
} as const

/** One TCP endpoint, named well enough for a failure message to be actionable. */
export interface ServiceAddress {
  /** Name a person recognises, e.g. `Postgres`. */
  service: string
  hostname: string
  port: number
  /** The environment variable that moves this service somewhere else. */
  envName: IntegrationEnvName
  /**
   * Bytes the service answers at once, so {@link requireReachable} can tell a running service
   * from a paused container, whose port still accepts the connection but never replies.
   */
  handshake?: Uint8Array
}

/** Postgres' `SSLRequest`: the server answers with one byte, `S` or `N`, before any login. */
const POSTGRES_HANDSHAKE = new Uint8Array([0, 0, 0, 8, 4, 210, 22, 47])
/** Redis answers `PING` with `+PONG`, or with `-NOAUTH` when it needs a password. */
const REDIS_HANDSHAKE = new TextEncoder().encode("PING\r\n")

/** Connection fields for `createSql` from `@spy4x/server/db`, plus the address to probe. */
export interface PostgresSettings {
  connection: {
    host: string
    port: number
    user: string
    password: string
    database: string
  }
  address: ServiceAddress
}

/** Everything `S3Storage` needs for the MinIO container, plus the address to probe. */
export interface S3Settings {
  endpoint: string
  region: string
  accessKeyId: string
  secretAccessKey: string
  bucket: string
  address: ServiceAddress
}

/** Everything `createSmtpSender` needs for the Mailpit container, plus the address. */
export interface SmtpSettings {
  host: string
  port: number
  user: string
  pass: string
  address: ServiceAddress
}

/** Mailpit's HTTP API — how a test reads back the mail it sent. */
export interface MailpitSettings {
  /** Origin with no trailing slash, e.g. `http://127.0.0.1:58025`. */
  baseUrl: string
  address: ServiceAddress
}

/** A CalDAV server container: its origin, plus the address to probe. */
export interface CalDavServerSettings {
  /** Origin with no trailing slash, e.g. `http://127.0.0.1:55232`. */
  baseUrl: string
  address: ServiceAddress
}

/** Connection fields for the password-protected Redis: the plain ones plus the password. */
export interface RedisAuthSettings extends RedisSettings {
  password: string
}

/** Connection fields for the Redis container, plus the address to probe. */
export interface RedisSettings {
  hostname: string
  port: number
  address: ServiceAddress
}

function readEnv(name: IntegrationEnvName): string | undefined {
  const value = Deno.env.get(name)
  return value === undefined || value.trim() === "" ? undefined : value.trim()
}

/**
 * Read a port from the environment, rejecting anything that is not a port.
 *
 * `Number("")` is `0` and `Number("nope")` is `NaN`; handing either to
 * `Deno.connect` produces a failure that names neither the variable nor the value.
 */
function readPort(name: IntegrationEnvName, fallback: number): number {
  const raw = readEnv(name)
  if (raw === undefined) return fallback
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(`${name} must be a port between 1 and 65535, got ${JSON.stringify(raw)}`)
  }
  return port
}

/**
 * Postgres connection settings, parsed from {@link IntegrationEnvName.PostgresUrl}.
 *
 * The URL form is what every Postgres tool already accepts, so CI and a developer
 * override one variable instead of five. A URL without a host, a user or a database
 * name throws here rather than producing a client that connects nowhere.
 */
export function postgresSettings(): PostgresSettings {
  const raw = readEnv(IntegrationEnvName.PostgresUrl) ?? LOCAL_DEFAULTS.postgresUrl
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new TypeError(
      `${IntegrationEnvName.PostgresUrl} must be a postgres:// URL, got ${JSON.stringify(raw)}`,
    )
  }
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""))
  if (url.hostname === "" || url.username === "" || database === "") {
    throw new TypeError(
      `${IntegrationEnvName.PostgresUrl} needs a host, a user and a database name`,
    )
  }
  const port = url.port === "" ? 5432 : Number(url.port)

  return {
    connection: {
      host: url.hostname,
      port,
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      database,
    },
    address: {
      service: "Postgres",
      hostname: url.hostname,
      port,
      envName: IntegrationEnvName.PostgresUrl,
      handshake: POSTGRES_HANDSHAKE,
    },
  }
}

/** S3 settings for the MinIO container. Path-style addressing is the caller's job. */
export function s3Settings(): S3Settings {
  const endpoint = readEnv(IntegrationEnvName.S3Endpoint) ?? LOCAL_DEFAULTS.s3Endpoint
  const url = new URL(endpoint)

  return {
    endpoint: url.origin,
    region: readEnv(IntegrationEnvName.S3Region) ?? LOCAL_DEFAULTS.s3Region,
    accessKeyId: readEnv(IntegrationEnvName.S3AccessKeyId) ?? THROWAWAY_CREDENTIAL,
    secretAccessKey: readEnv(IntegrationEnvName.S3SecretAccessKey) ?? THROWAWAY_CREDENTIAL,
    bucket: readEnv(IntegrationEnvName.S3Bucket) ?? LOCAL_DEFAULTS.s3Bucket,
    address: {
      service: "MinIO (S3)",
      hostname: url.hostname,
      port: url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port),
      envName: IntegrationEnvName.S3Endpoint,
    },
  }
}

/**
 * Garage's key: it must be `GK` and 24 hex digits, with a 64-hex secret, so it cannot be
 * {@link THROWAWAY_CREDENTIAL}. All zeros, just as throw-away. Garage creates the key and
 * the bucket at start (`--default-bucket` in `infra/compose.integration.yml`).
 */
export const GARAGE_CREDENTIALS = {
  accessKeyId: "GK000000000000000000000000",
  secretAccessKey: "0".repeat(64),
} as const

/** S3 settings for the Garage container, the store Seed bundles. Region `garage`. */
export function garageSettings(): S3Settings {
  const url = new URL(readEnv(IntegrationEnvName.GarageEndpoint) ?? LOCAL_DEFAULTS.garageEndpoint)
  return {
    endpoint: url.origin,
    region: "garage",
    ...GARAGE_CREDENTIALS,
    bucket: LOCAL_DEFAULTS.s3Bucket,
    address: {
      service: "Garage (S3)",
      hostname: url.hostname,
      port: url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port),
      envName: IntegrationEnvName.GarageEndpoint,
    },
  }
}

/**
 * SMTP settings for the Mailpit container.
 *
 * Mailpit is started with `MP_SMTP_AUTH_ACCEPT_ANY`, so any user and password are
 * accepted and the adapter's real AUTH exchange runs. It serves no STARTTLS without
 * a certificate, so a sender built from these settings must pass `requireTls: false`.
 */
export function smtpSettings(): SmtpSettings {
  const host = readEnv(IntegrationEnvName.SmtpHost) ?? LOCAL_DEFAULTS.smtpHost
  const port = readPort(IntegrationEnvName.SmtpPort, LOCAL_DEFAULTS.smtpPort)

  return {
    host,
    port,
    user: THROWAWAY_CREDENTIAL,
    pass: THROWAWAY_CREDENTIAL,
    address: {
      service: "Mailpit (SMTP)",
      hostname: host,
      port,
      envName: IntegrationEnvName.SmtpHost,
    },
  }
}

/** Mailpit's HTTP API, used to read back and delete the mail a test sent. */
export function mailpitSettings(): MailpitSettings {
  const url = new URL(readEnv(IntegrationEnvName.MailpitUrl) ?? LOCAL_DEFAULTS.mailpitUrl)

  return {
    baseUrl: url.origin,
    address: {
      service: "Mailpit (HTTP API)",
      hostname: url.hostname,
      port: url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port),
      envName: IntegrationEnvName.MailpitUrl,
    },
  }
}

/**
 * Redis connection settings, host and port only: the container takes no `requirepass`
 * (see `infra/compose.integration.yml`), so there is no credential to carry.
 */
export function redisSettings(): RedisSettings {
  const hostname = readEnv(IntegrationEnvName.RedisHost) ?? LOCAL_DEFAULTS.redisHost
  const port = readPort(IntegrationEnvName.RedisPort, LOCAL_DEFAULTS.redisPort)

  return {
    hostname,
    port,
    address: {
      service: "Redis",
      hostname,
      port,
      envName: IntegrationEnvName.RedisHost,
      handshake: REDIS_HANDSHAKE,
    },
  }
}

/**
 * Settings of the second Redis, the one started with `requirepass` (`redis-auth` in
 * `infra/compose.integration.yml`). Its password is {@link THROWAWAY_CREDENTIAL}.
 */
export function redisAuthSettings(): RedisAuthSettings {
  const hostname = readEnv(IntegrationEnvName.RedisAuthHost) ?? LOCAL_DEFAULTS.redisAuthHost
  const port = readPort(IntegrationEnvName.RedisAuthPort, LOCAL_DEFAULTS.redisAuthPort)

  return {
    hostname,
    port,
    password: THROWAWAY_CREDENTIAL,
    address: {
      service: "Redis (password-protected)",
      hostname,
      port,
      envName: IntegrationEnvName.RedisAuthHost,
      handshake: REDIS_HANDSHAKE,
    },
  }
}

/** Origin and probe address of an HTTP service whose URL comes from `envName`. */
function httpService(service: string, envName: IntegrationEnvName, fallback: string) {
  const url = new URL(readEnv(envName) ?? fallback)
  return {
    baseUrl: url.origin,
    address: {
      service,
      hostname: url.hostname,
      port: url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port),
      envName,
    },
  }
}

/**
 * The Radicale container. Its default config accepts any login and gives every username its own
 * principal at `/<username>/`, so a test isolates itself by picking a unique username.
 */
export function radicaleSettings(): CalDavServerSettings {
  return httpService(
    "Radicale (CalDAV)",
    IntegrationEnvName.RadicaleUrl,
    LOCAL_DEFAULTS.radicaleUrl,
  )
}

/**
 * The Stalwart container: DAV under `/dav/`, and JMAP for the recovery admin `admin`, whose
 * password is {@link THROWAWAY_CREDENTIAL}. Users are created per run, see `stalwart.ts`.
 */
export function stalwartSettings(): CalDavServerSettings {
  return httpService(
    "Stalwart (CalDAV)",
    IntegrationEnvName.StalwartUrl,
    LOCAL_DEFAULTS.stalwartUrl,
  )
}

/**
 * Fail the test unless the service accepts a TCP connection and, when its address has a
 * {@link ServiceAddress.handshake}, answers it.
 *
 * Call this first in every integration test. An integration test never skips: a
 * missing container is a failure with an address and the command that fixes it, not
 * a silent pass that makes the tier look green while it tested nothing.
 *
 * A service still starting (Garage in CI takes a few seconds) gets `waitMs`, by default
 * {@link REACHABLE_WAIT_MS}: a failed attempt is retried every {@link REACHABLE_RETRY_MS}
 * until then, and only the last failure is thrown. No attempt outlives that deadline, so an
 * address that never answers (a paused container, a dropped packet) fails as fast as a
 * stopped one instead of hanging the run.
 */
export async function requireReachable(
  address: ServiceAddress,
  waitMs = REACHABLE_WAIT_MS,
): Promise<void> {
  const giveUpAt = Date.now() + waitMs
  while (true) {
    try {
      await probe(address, giveUpAt)
      return
    } catch (cause) {
      if (Date.now() < giveUpAt) {
        await new Promise((resolve) => setTimeout(resolve, REACHABLE_RETRY_MS))
        continue
      }
      const reason = cause instanceof Error ? cause.message : String(cause)
      throw new Error(
        `${address.service} is not reachable at ${address.hostname}:${address.port} (${reason}). ` +
          `Start the integration services with \`deno task services:up\`, or point this test ` +
          `somewhere else with ${address.envName}.`,
        { cause },
      )
    }
  }
}

/**
 * One attempt of {@link requireReachable}: connect and, when the address has a handshake, send it
 * and read the first byte of the answer. Throws once `giveUpAt` passes.
 */
async function probe(address: ServiceAddress, giveUpAt: number): Promise<void> {
  const controller = new AbortController()
  const timedOut = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(new Error("no answer in time")))
  })
  // A connect aborted by the deadline rejects on its own; nothing awaits this one then.
  timedOut.catch(() => {})
  const timer = setTimeout(() => controller.abort(), Math.max(giveUpAt - Date.now(), 1))
  try {
    const connection = await connectTcp({
      hostname: address.hostname,
      port: address.port,
      signal: controller.signal,
    })
    try {
      if (address.handshake === undefined) return
      await Promise.race([connection.writable.getWriter().write(address.handshake), timedOut])
      const read = await Promise.race([connection.readable.getReader().read(), timedOut])
      if (read.done) throw new Error("the connection closed without an answer")
    } finally {
      connection.close()
    }
  } finally {
    clearTimeout(timer)
  }
}

/** How long {@link requireReachable} waits for a service by default. */
const REACHABLE_WAIT_MS = 10_000
/** Pause between two connection attempts of {@link requireReachable}. */
const REACHABLE_RETRY_MS = 250
