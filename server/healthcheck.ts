/**
 * Loopback healthcheck for containers with no shell and no HTTP client.
 *
 * A distroless image has no `curl`, no `wget` and no `/bin/sh`, so a
 * `HEALTHCHECK` that tries to run one can never work. The compiled binary is the
 * only executable in the image, so it has to probe itself: TCP-connect to the
 * loopback port it is listening on and close the socket again, exiting `0` when
 * the connection succeeds and `1` otherwise. The probe writes nothing: a web
 * server never echoes a raw TCP byte, it answers HTTP or nothing.
 *
 * A port that accepts connections says nothing about whether the service behind
 * it works: an API that lost its database still listens. Given a `path`, the
 * probe sends a real HTTP `GET` to that loopback path instead and is healthy
 * only when the answer has the expected status (default `200`), so a health
 * route that checks the database turns the container unhealthy when the
 * database goes away.
 *
 * It is a `server/` subpath, not a package of its own: a loopback probe of an
 * HTTP server is a server concern.
 *
 * The probe is separate from the process wrapper ({@link runHealthcheck}) so the
 * decision logic is unit-testable without a socket: `deno test` runs with
 * `--allow-read --allow-env` only, so the connector, the fetcher **and** the timer
 * are injected and neither a real socket nor a real deadline is exercised by a
 * unit test.
 *

 * `probeLoopback`, `healthcheckExitCode`, `runHealthcheck`, `resolveHealthcheckPort`, `denoConnector`,
 * `LOOPBACK_HOSTS`, `DEFAULT_TIMEOUT_MS`, `DEFAULT_PORT`.
 *
 * The probe connects to the loopback port and closes the socket again: `{ healthy: true }` when the
 * connect succeeds, `{ healthy: false, reason: "connect_failed" }` when it is refused or misses its
 * deadline. A server that accepts connections but never answers one still reads healthy under
 * connect-and-close; pass a `path` for a real HTTP check.
 *
 * Given a `path`, the probe sends a real HTTP `GET` to that loopback path instead and is healthy only
 * when the answer has `expectedStatus` (default `200`). Point it at a health route that checks the
 * database, and a container whose service still listens but lost its database turns unhealthy. The
 * failure reasons are `request_failed` (no answer before the deadline, or the connection refused) and
 * `unexpected_status`. The path is appended to the loopback origin, never resolved against it, so it
 * cannot name another host; redirects are not followed; the body is cancelled unread; and the
 * deadline aborts the request. `ProbeFetcher` is injected the way `ProbeConnector` is, so the unit
 * tier needs no socket.
 *
 * The default fetcher is the platform `fetch`, which honours `HTTP_PROXY` and `NO_PROXY`. With a proxy
 * set in the container's environment, the probe's request goes to the proxy rather than to loopback,
 * and its answer decides the result. An operator who sets a proxy must list `127.0.0.1` and `::1` in
 * `NO_PROXY`. The TCP probe opens its socket directly and is not affected.
 *
 * One deadline covers the HTTP answer's headers and the cancel of its body: a body whose cancel
 * never settles cannot hold the probe past `timeoutMs`, and the status, once in, decides the
 * result.
 *
 * `hostname` must be a `LOOPBACK_HOSTS` entry, so a probe cannot be aimed at a public bind. Neither
 * probe sends `localhost` or `0.0.0.0` through the resolver: `localhost` tries `127.0.0.1`, then
 * `::1`, within the one deadline, healthy when either answers, and `0.0.0.0` connects to
 * `127.0.0.1`. A probe reaches only `127.0.0.1` or `::1`, whatever `/etc/hosts` says. `timeoutMs`
 * must be a non-negative integer; `path` must start with `/`; `expectedStatus` must be an integer
 * in 100-599; and `HEALTHCHECK_PORT`/`PORT` must be bare decimal digits
 * (`0x1f90`, `1e3`, `+8080` are refused rather than parsed), the same rule this package applies to
 * `content-length`.
 *
 * The probe is separated from the exit so the decision is a return value a test can assert with
 * `--allow-read --allow-env` and no socket.
 *
 * @module
 */

import { exitProcess } from "@spy4x/platform/server/process"
import { nodeTcpConnect } from "@spy4x/platform/server/tcp"

/** A connected socket, narrowed to what a probe needs: closing it again. */
export interface ProbeConnection {
  /** Release the socket. Must not escape; always called by the probe. */
  close: () => void
}

/** Opens a socket. Injected so the probe is testable without `--allow-net`. */
export interface ProbeConnector {
  /** Connect to `hostname:port`, or reject. */
  connect: (options: { hostname: string; port: number }) => Promise<ProbeConnection>
}

/** Sends the HTTP request of an HTTP probe. Injected so the probe is testable without `--allow-net`. */
export interface ProbeFetcher {
  /** Send `init` to `url`, or reject. Called with `redirect: "manual"` and an abort signal. */
  fetch: (url: string, init: RequestInit) => Promise<Response>
}

/**
 * Timer used for deadlines. Injected so a test never waits on the wall clock.
 *
 * Not an alias of `TimerPort` from `@spy4x/platform/universal/time` because its members are named
 * `setTimer`/`clearTimer`, not `set`/`clear`; 2.0 (#1215) replaces it with `TimerPort`.
 */
export interface ProbeTimer {
  /** Calls `handler` once after `ms` milliseconds and returns a handle for `clearTimer`. */
  setTimer: (handler: () => void, ms: number) => ReturnType<typeof setTimeout>
  /** Cancels a timer `setTimer` started. */
  clearTimer: (handle: ReturnType<typeof setTimeout>) => void
}

/** Default per-step deadline: short enough for a container probe, long enough for a busy loop. */
export const DEFAULT_TIMEOUT_MS = 2000

/** Default service port when neither `PORT` nor `HEALTHCHECK_PORT` is set. */
export const DEFAULT_PORT = 3000

/**
 * The only hosts a probe accepts. A healthcheck has no business leaving the box. `localhost` and
 * `0.0.0.0` are accepted as input but never go through the resolver: `localhost` tries
 * `127.0.0.1`, then `::1`, within one deadline, and `0.0.0.0` connects to `127.0.0.1`, so a probe
 * only ever reaches `127.0.0.1` or `::1`.
 */
export const LOOPBACK_HOSTS: readonly string[] = [
  "127.0.0.1",
  "::1",
  "localhost",
  "0.0.0.0",
]

/**
 * Why a probe failed: a TCP connect that was refused or timed out
 * (`connect_failed`), an HTTP request that got no answer in time
 * (`request_failed`), or an HTTP answer with another status than the expected
 * one (`unexpected_status`).
 */
export type ProbeFailure = "connect_failed" | "request_failed" | "unexpected_status"

/** Probe outcome, kept as data so the caller — not the probe — decides what to do. */
export interface ProbeResult {
  /** True only when the socket connected or, with a `path`, the HTTP answer had the expected status. */
  healthy: boolean
  /** Why the probe failed. Absent when healthy. */
  reason?: ProbeFailure
}

/** Everything {@link probeLoopback} needs. */
export interface HealthcheckOptions {
  /** Port to probe. */
  port: number
  /**
   * Host to probe. Defaults to `127.0.0.1`. Must be a loopback address —
   * {@link LOOPBACK_HOSTS} are the only accepted values, so a probe can never be
   * pointed at a public bind by a typo or by a caller that forwards an env value
   * straight through.
   */
  hostname?: string
  /** Connector for the TCP probe. Defaults to {@link runtimeConnector}. */
  connector?: ProbeConnector
  /**
   * Path to `GET` on the loopback host, starting with `/`, such as
   * `/api/health`. Set, the probe makes an HTTP request instead of only
   * connecting. Absent, it connects and closes again.
   */
  path?: string
  /**
   * HTTP status that counts as healthy when `path` is set. Defaults to `200`.
   * Redirects are not followed, so a `3xx` is unhealthy unless it is expected.
   */
  expectedStatus?: number
  /**
   * Fetcher for the HTTP probe. Defaults to the platform `fetch`, which honours
   * `HTTP_PROXY` and `NO_PROXY`.
   */
  fetcher?: ProbeFetcher
  /**
   * Deadline for the connect, or for the HTTP answer's headers and body cancel, in milliseconds.
   * Defaults to {@link DEFAULT_TIMEOUT_MS}. `0` disables it; a negative or non-finite value
   * is rejected, because a negative deadline silently disables the probe's only
   * bound and `NaN` would fire immediately.
   */
  timeoutMs?: number
  /** Timer for the deadline. Defaults to the platform timers. */
  timer?: ProbeTimer
}

/** Deadline exceeded. A distinct class so the probe can tell it from a real network error. */
export class HealthcheckTimeoutError extends Error {
  /** An error naming the deadline, `timeoutMs`, that a step exceeded. */
  constructor(timeoutMs: number) {
    super(`healthcheck step exceeded ${timeoutMs}ms`)
    this.name = "HealthcheckTimeoutError"
  }
}

const platformTimer: ProbeTimer = {
  setTimer: (handler, ms) => setTimeout(handler, ms),
  clearTimer: (handle) => clearTimeout(handle),
}

/**
 * Race a step against a deadline, clearing the timer on every path.
 *
 * The losing promise is **not** awaited: a `Deno.connect` to a black-holed
 * address can stay pending past the deadline, and awaiting it would hang the very
 * process that exists to report the hang. A timeout rejects with
 * {@link HealthcheckTimeoutError}. `onTimeout` runs when the deadline fires, so the
 * caller can abort the step or mark it lost; a step marked lost closes what it opens late.
 *
 * @throws {HealthcheckTimeoutError} When the deadline fires first.
 */
export async function withDeadline<T>(
  operation: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
  timer: ProbeTimer = platformTimer,
): Promise<T> {
  if (timeoutMs <= 0) return await operation
  let handle: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        handle = timer.setTimer(() => {
          onTimeout()
          reject(new HealthcheckTimeoutError(timeoutMs))
        }, timeoutMs)
      }),
    ])
  } finally {
    if (handle !== null) timer.clearTimer(handle)
  }
}

/**
 * Probe a loopback port: connect and close again, or, with a `path`, `GET` that
 * path and compare the status.
 *
 * @returns `{ healthy: true }` when the connect succeeds or the answer has the
 * expected status. Otherwise `{ healthy: false, reason }`: `connect_failed` when
 * the connect is refused or misses its deadline, `request_failed` when the HTTP
 * request gets no answer in time, `unexpected_status` for any other status.
 * Never a message from the network stack, which could name an internal address.
 * @throws {RangeError} When `port` is not an integer in 1-65535, when `hostname`
 * is not a {@link LOOPBACK_HOSTS} entry, when `timeoutMs` is negative or not an
 * integer, when `path` does not start with `/`, or when `expectedStatus` is
 * not an integer in 100-599. All are configuration errors rather than an
 * unhealthy service, and must not exit `1` next to a real outage.
 */
export async function probeLoopback(options: HealthcheckOptions): Promise<ProbeResult> {
  const { port, hostname = "127.0.0.1" } = options
  const connector = options.connector ?? runtimeConnector
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const timer = options.timer ?? platformTimer

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(`healthcheck port must be 1-65535, got ${port}`)
  }
  if (!LOOPBACK_HOSTS.includes(hostname)) {
    throw new RangeError(
      `healthcheck hostname must be one of ${LOOPBACK_HOSTS.join(", ")}, got "${hostname}"`,
    )
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0) {
    throw new RangeError(`healthcheck timeoutMs must be a non-negative integer, got ${timeoutMs}`)
  }
  if (options.path !== undefined) {
    return await probeHttp({ ...options, path: options.path, hostname, timeoutMs, timer })
  }

  let connection: ProbeConnection
  let timedOut = false
  try {
    connection = await withDeadline(
      firstAnswer(
        loopbackAddresses(hostname),
        // A socket that opens after the deadline fired has lost the race: nobody else closes it.
        (address) =>
          connector.connect({ hostname: address, port }).then((connection) => {
            if (timedOut) connection.close()
            return connection
          }),
        () => timedOut,
      ),
      timeoutMs,
      () => {
        timedOut = true
      },
      timer,
    )
  } catch {
    return { healthy: false, reason: "connect_failed" }
  }

  // A leaked probe socket every 30 seconds is a file-descriptor leak in a
  // container that has no way to report it.
  connection.close()
  return { healthy: true }
}

/**
 * The HTTP half of {@link probeLoopback}: `GET` the path on the loopback origin.
 *
 * The URL is the loopback origin with the path appended, never the path
 * resolved against it, so a path like `//example.com/` stays a path on the
 * loopback host, and redirects are not followed. The default fetcher is the
 * platform `fetch`, which honours `HTTP_PROXY` and `NO_PROXY`: with a proxy set,
 * the request goes to the proxy unless `NO_PROXY` lists `127.0.0.1` and `::1`.
 * The body is cancelled unread, so the socket is released, within the same
 * deadline as the headers.
 */
async function probeHttp(
  options: HealthcheckOptions & {
    path: string
    hostname: string
    timeoutMs: number
    timer: ProbeTimer
  },
): Promise<ProbeResult> {
  const { path, hostname, port, timeoutMs, timer } = options
  const expectedStatus = options.expectedStatus ?? 200
  const fetcher = options.fetcher ?? platformFetcher

  if (!path.startsWith("/")) {
    throw new RangeError(`healthcheck path must start with "/", got "${path}"`)
  }
  if (!Number.isInteger(expectedStatus) || expectedStatus < 100 || expectedStatus > 599) {
    throw new RangeError(
      `healthcheck expectedStatus must be an integer in 100-599, got ${expectedStatus}`,
    )
  }

  const urlFor = (address: string) =>
    `http://${address.includes(":") ? `[${address}]` : address}:${port}${path}`
  const controller = new AbortController()
  // One deadline covers the headers and the body's cancel, so a cancel that never settles cannot
  // hold the probe past `timeoutMs`. Once the status is in, it decides the result.
  let status: number | undefined
  try {
    await withDeadline(
      (async () => {
        const response = await firstAnswer(
          loopbackAddresses(hostname),
          (address) =>
            fetcher.fetch(urlFor(address), {
              method: "GET",
              redirect: "manual",
              signal: controller.signal,
            }),
          () => controller.signal.aborted,
        )
        status = response.status
        await response.body?.cancel().catch(() => {})
      })(),
      timeoutMs,
      () => controller.abort(),
      timer,
    )
  } catch {
    // A deadline that fires during the cancel leaves the status already decided.
  }

  if (status === undefined) return { healthy: false, reason: "request_failed" }
  if (status !== expectedStatus) return { healthy: false, reason: "unexpected_status" }
  return { healthy: true }
}

/**
 * The addresses a probe tries, in order, for an accepted `hostname`. `localhost` resolves through
 * `/etc/hosts`, which can point anywhere, so it is tried as `127.0.0.1`, then `::1`: a server that
 * listens on `localhost` binds one of the two, depending on which the resolver lists first.
 * `0.0.0.0` as a destination means whatever the OS makes of it, so it is `127.0.0.1`.
 */
function loopbackAddresses(hostname: string): string[] {
  if (hostname === "localhost") return ["127.0.0.1", "::1"]
  if (hostname === "0.0.0.0") return ["127.0.0.1"]
  return [hostname]
}

/**
 * Run `attempt` on each address in turn and return the first that resolves; rethrow the last
 * rejection when none does. `stopped` ends the loop early, once the deadline has fired.
 */
async function firstAnswer<T>(
  addresses: string[],
  attempt: (address: string) => Promise<T>,
  stopped: () => boolean,
): Promise<T> {
  let lastError: unknown = new Error("no loopback address to try")
  for (const address of addresses) {
    if (stopped()) break
    try {
      return await attempt(address)
    } catch (error) {
      lastError = error
    }
  }
  throw lastError
}

const platformFetcher: ProbeFetcher = { fetch: (url, init) => fetch(url, init) }

/**
 * Exit code for the probe: `0` healthy, `1` unhealthy.
 *
 * Separate from the process exit so the whole decision is a value a test can
 * assert — `runHealthcheck` is then the one line that cannot be tested without
 * ending the test runner.
 *
 * @throws {RangeError} Forwarded from {@link probeLoopback} for an invalid port.
 */
export async function healthcheckExitCode(options: HealthcheckOptions): Promise<0 | 1> {
  const result = await probeLoopback(options)
  return result.healthy ? 0 : 1
}

/** Process surface used to exit; injected so a test never ends the test runner. */
export interface ExitAdapter {
  /** Terminate the process with `code`. Never returns. */
  exit: (code: number) => never
}

/**
 * Compute the exit code and terminate the process.
 *
 * The exit happens after the probe has closed its socket. `exit` defaults to `exitProcess` of
 * `@spy4x/platform/server/process`: `Deno.exit` on Deno, `process.exit` on Node and Bun.
 *
 * @throws {RangeError} Forwarded from {@link probeLoopback} for an invalid port.
 */
export async function runHealthcheck(
  options: HealthcheckOptions & { exit?: ExitAdapter["exit"] },
): Promise<void> {
  const exit = options.exit ?? exitProcess
  exit(await healthcheckExitCode(options))
}

/**
 * Port the healthcheck should probe, from the process environment.
 *
 * `HEALTHCHECK_PORT` wins over `PORT`, so a container can be probed on a port the
 * app does not serve without changing the app.
 *
 * The value must be bare decimal digits, matching the rule this package applies
 * to `content-length`: `Number()` alone also accepts `1e3`, `0x1f90`, `+8080`
 * and `" 8080"`, none of which are valid decimal port strings, and a port parsed
 * from a value like that probes something the operator never wrote down.
 *
 * @throws {RangeError} When a set value is not a decimal integer in 1-65535. A
 * healthcheck that silently probes the default reports a healthy service as dead,
 * which is worse than failing to start.
 */
export function resolveHealthcheckPort(
  env: { get: (name: string) => string | undefined },
): number {
  for (const name of ["HEALTHCHECK_PORT", "PORT"]) {
    const raw = env.get(name)
    if (raw === undefined || raw.trim() === "") continue
    if (!/^\d+$/.test(raw.trim())) {
      throw new RangeError(`${name} must be a decimal integer in 1-65535, got "${raw}"`)
    }
    const port = Number(raw.trim())
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
      throw new RangeError(`${name} must be an integer in 1-65535, got "${raw}"`)
    }
    return port
  }
  return DEFAULT_PORT
}

/** Adapter over `Deno.connect`. Deno only; {@link runtimeConnector} picks it on Deno. */
export const denoConnector: ProbeConnector = {
  connect: async (options) => {
    const connection = await Deno.connect(options)
    return { close: () => connection.close() }
  },
}

/**
 * Adapter over `node:net`, for Node and Bun, through `@spy4x/platform/server/tcp`'s
 * `nodeTcpConnect`. A socket that fails is destroyed before the promise rejects.
 */
export const nodeConnector: ProbeConnector = {
  connect: async (options) => {
    const connection = await nodeTcpConnect()(options)
    return { close: () => connection.close() }
  },
}

/**
 * The connector for the running runtime, used when none is injected: {@link denoConnector} on Deno,
 * {@link nodeConnector} on Node and Bun. The runtime is checked on each connect, not at import.
 */
export const runtimeConnector: ProbeConnector = {
  connect: (options) => ("Deno" in globalThis ? denoConnector : nodeConnector).connect(options),
}
