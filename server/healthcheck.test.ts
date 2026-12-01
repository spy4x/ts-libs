import { assertEquals, assertRejects, assertStrictEquals, assertThrows } from "@std/assert"
import {
  DEFAULT_PORT,
  DEFAULT_TIMEOUT_MS,
  denoConnector,
  healthcheckExitCode,
  HealthcheckTimeoutError,
  LOOPBACK_HOSTS,
  nodeConnector,
  type ProbeConnection,
  type ProbeConnector,
  type ProbeFetcher,
  probeLoopback,
  resolveHealthcheckPort,
  runHealthcheck,
  runtimeConnector,
  withDeadline,
} from "./healthcheck.ts"

/** A socket that connects successfully, recording whether it was closed. */
function closableSocket() {
  let closed = false
  const connection: ProbeConnection = {
    close: () => {
      closed = true
    },
  }
  return {
    connection,
    get closed() {
      return closed
    },
  }
}

/** A connector that hands out one prepared socket. */
function staticConnector(connection: ProbeConnection): ProbeConnector {
  return { connect: () => Promise.resolve(connection) }
}

/** A connector whose connect never settles, for the deadline path. */
const hangingConnector: ProbeConnector = {
  connect: () => new Promise<ProbeConnection>(() => {}),
}

/**
 * A timer the test fires by hand, so no test waits on the wall clock.
 *
 * The deadline is armed *inside* the probe's promise chain, so `fire()` first
 * waits until a handler is registered. Firing immediately would trigger the
 * previous step's (already cleared) handler and the test would assert the wrong
 * failure. Handlers are fired oldest-first, which is also the only order in which
 * a cleared handler cannot be mistaken for a live one.
 */
function manualTimer() {
  const handlers: Array<() => void> = []
  const cleared: number[] = []
  let armed = 0
  return {
    timer: {
      setTimer: (handler: () => void) => {
        handlers.push(handler)
        armed = handlers.length
        return handlers.length - 1
      },
      clearTimer: (handle: number) => {
        cleared.push(handle)
      },
    },
    cleared,
    /** Number of deadlines armed so far. */
    get armed() {
      return armed
    },
    /** Wait until `expected` deadlines have been armed, then fire the newest one. */
    fire: async (expected = 1) => {
      for (let attempt = 0; armed < expected && attempt < 100; attempt++) {
        await Promise.resolve()
      }
      const handler = handlers[handlers.length - 1]
      if (!handler) throw new Error(`no deadline armed (expected ${expected})`)
      handler()
    },
  }
}

Deno.test("healthcheck: a loopback socket that connects is healthy", async () => {
  const socket = closableSocket()
  const result = await probeLoopback({ port: 3000, connector: staticConnector(socket.connection) })
  assertEquals(result, { healthy: true })
})

Deno.test("healthcheck: the probe connects to loopback by default", async () => {
  const targets: Array<{ hostname: string; port: number }> = []
  const connector: ProbeConnector = {
    connect: (options) => {
      targets.push(options)
      return Promise.resolve(closableSocket().connection)
    },
  }
  await probeLoopback({ port: 8080, connector })
  assertEquals(targets, [{ hostname: "127.0.0.1", port: 8080 }])
})

Deno.test("healthcheck: an explicit host is used when given", async () => {
  const targets: Array<{ hostname: string; port: number }> = []
  const connector: ProbeConnector = {
    connect: (options) => {
      targets.push(options)
      return Promise.resolve(closableSocket().connection)
    },
  }
  await probeLoopback({ port: 8080, hostname: "::1", connector })
  assertEquals(targets, [{ hostname: "::1", port: 8080 }])
})

Deno.test("healthcheck: a successful connect is always closed", async () => {
  const socket = closableSocket()
  await probeLoopback({ port: 3000, connector: staticConnector(socket.connection) })
  assertEquals(socket.closed, true)
})

Deno.test("healthcheck: a refused connection is reported as connect_failed", async () => {
  const connector: ProbeConnector = {
    connect: () => Promise.reject(new Error("connection refused")),
  }
  const result = await probeLoopback({ port: 3000, connector })
  assertEquals(result, { healthy: false, reason: "connect_failed" })
})

Deno.test("healthcheck: a failure reason never carries network text", async () => {
  const connector: ProbeConnector = {
    connect: () => Promise.reject(new Error("connect to 198.51.100.7:3000 failed: EHOSTUNREACH")),
  }
  const result = await probeLoopback({ port: 3000, connector })
  const serialised = JSON.stringify(result)
  assertStrictEquals(
    serialised.includes("198.51.100.7"),
    false,
    "reason leaked an internal address",
  )
  assertStrictEquals(serialised.includes("EHOSTUNREACH"), false, "reason leaked an errno")
})

Deno.test("healthcheck: a hanging connect fails when the deadline fires", async () => {
  const manual = manualTimer()
  const pending = probeLoopback({
    port: 3000,
    connector: hangingConnector,
    timeoutMs: 50,
    timer: manual.timer,
  })
  await manual.fire()
  assertEquals(await pending, { healthy: false, reason: "connect_failed" })
  assertEquals(manual.cleared.length, 1, "the deadline timer was not cleared")
})

Deno.test("healthcheck: a socket that opens after the deadline fired is closed", async () => {
  const manual = manualTimer()
  const socket = closableSocket()
  let open: (connection: ProbeConnection) => void = () => {}
  const connector: ProbeConnector = {
    connect: () => new Promise<ProbeConnection>((resolve) => open = resolve),
  }
  const pending = probeLoopback({ port: 3000, connector, timeoutMs: 50, timer: manual.timer })
  await manual.fire()
  assertEquals(await pending, { healthy: false, reason: "connect_failed" })
  open(socket.connection)
  await Promise.resolve()
  assertEquals(socket.closed, true, "the late socket was left open")
})

Deno.test("healthcheck: a zero timeout disables the deadline", async () => {
  const socket = closableSocket()
  const manual = manualTimer()
  const result = await probeLoopback({
    port: 3000,
    connector: staticConnector(socket.connection),
    timeoutMs: 0,
    timer: manual.timer,
  })
  assertEquals(result, { healthy: true })
  assertEquals(manual.cleared.length, 0)
})

Deno.test("healthcheck: an out-of-range port throws instead of reporting unhealthy", async () => {
  for (const port of [0, -1, 65536, 1.5, Number.NaN]) {
    await assertRejects(
      () => probeLoopback({ port, connector: hangingConnector }),
      RangeError,
    )
  }
})

Deno.test("healthcheck: withDeadline returns a fast result and clears its timer", async () => {
  const manual = manualTimer()
  const value = await withDeadline(Promise.resolve(7), 1000, () => {}, manual.timer)
  assertEquals(value, 7)
  assertEquals(manual.cleared.length, 1)
})

Deno.test("healthcheck: withDeadline runs its cleanup and throws on expiry", async () => {
  const manual = manualTimer()
  let cleanedUp = false
  const pending = withDeadline(
    new Promise<number>(() => {}),
    1000,
    () => {
      cleanedUp = true
    },
    manual.timer,
  )
  await manual.fire()
  await assertRejects(() => pending, HealthcheckTimeoutError)
  assertEquals(cleanedUp, true, "the timed-out step's cleanup did not run")
})

Deno.test("healthcheck: a timeout propagates the operation's own rejection", async () => {
  const manual = manualTimer()
  const failing = withDeadline(Promise.reject(new Error("boom")), 1000, () => {}, manual.timer)
  await assertRejects(() => failing, Error, "boom")
  assertEquals(manual.cleared.length, 1)
})

Deno.test("healthcheck: a non-loopback hostname is refused, not probed", async () => {
  // Without this, `hostname` is a free-text field that the doc comment promised
  // was loopback-only. A probe must never leave the box.
  for (const hostname of ["198.51.100.7", "example.com", "169.254.169.254", "", "LOCALHOST"]) {
    await assertRejects(
      () => probeLoopback({ port: 3000, hostname, connector: hangingConnector }),
      RangeError,
      "must be one of",
    )
  }
})

Deno.test("healthcheck: every allow-listed loopback host is accepted", async () => {
  for (const hostname of LOOPBACK_HOSTS) {
    const socket = closableSocket()
    assertEquals(
      await probeLoopback({ port: 3000, hostname, connector: staticConnector(socket.connection) }),
      { healthy: true },
    )
  }
})

Deno.test("healthcheck: a negative or non-integer deadline is refused", async () => {
  const socket = closableSocket()
  for (const timeoutMs of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assertRejects(
      () =>
        probeLoopback({
          port: 3000,
          timeoutMs,
          connector: staticConnector(socket.connection),
        }),
      RangeError,
      "timeoutMs",
    )
  }
})

Deno.test("healthcheck: a port in a non-decimal notation is refused", () => {
  // `Number()` accepts all of these; a decimal port string is bare digits.
  for (const raw of ["0x1f90", "1e3", "+8080", "8080.0", " 80 80 ", "8080abc"]) {
    assertThrows(
      () => resolveHealthcheckPort({ get: (name) => (name === "PORT" ? raw : undefined) }),
      RangeError,
      "decimal integer",
    )
  }
})

Deno.test("healthcheck: a valid decimal port is accepted after trimming", () => {
  assertEquals(resolveHealthcheckPort({ get: () => "8080" }), 8080)
  assertEquals(resolveHealthcheckPort({ get: () => " 8080 " }), 8080)
})

Deno.test("healthcheck: the exit code is 0 for a healthy service", async () => {
  const socket = closableSocket()
  const code = await healthcheckExitCode({
    port: 3000,
    connector: staticConnector(socket.connection),
  })
  assertEquals(code, 0)
})

Deno.test("healthcheck: the exit code is 1 for a dead service", async () => {
  const connector: ProbeConnector = {
    connect: () => Promise.reject(new Error("connection refused")),
  }
  assertEquals(await healthcheckExitCode({ port: 3000, connector }), 1)
})

Deno.test("healthcheck: runHealthcheck passes the exit code to the process exit", async () => {
  const exits: number[] = []
  const socket = closableSocket()
  await runHealthcheck({
    port: 3000,
    connector: staticConnector(socket.connection),
    exit: (code: number): never => {
      exits.push(code)
      throw new Error("process exit")
    },
  }).catch(() => undefined)
  assertEquals(exits, [0])

  const failing: ProbeConnector = {
    connect: () => Promise.reject(new Error("connection refused")),
  }
  await runHealthcheck({
    port: 3000,
    connector: failing,
    exit: (code: number): never => {
      exits.push(code)
      throw new Error("process exit")
    },
  }).catch(() => undefined)
  assertEquals(exits, [0, 1])
})

/**
 * Runs `fn` with the named properties of `target` replaced, `undefined` removing one, and restores
 * every one after `fn` settles, even when it throws.
 */
async function withProperties<T>(
  target: object,
  values: Record<string, unknown>,
  fn: () => T | Promise<T>,
): Promise<T> {
  const saved = Object.keys(values).map((name) =>
    [name, Object.getOwnPropertyDescriptor(target, name)] as const
  )
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete (target as Record<string, unknown>)[name]
    else Object.defineProperty(target, name, { value, configurable: true, writable: true })
  }
  try {
    return await fn()
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(target, name, descriptor)
    }
  }
}

Deno.test("healthcheck: runHealthcheck exits through Deno.exit by default on Deno", async () => {
  const exits: number[] = []
  const socket = closableSocket()
  await withProperties(
    Deno,
    { exit: (code: number) => void exits.push(code) },
    () =>
      runHealthcheck({ port: 3000, connector: staticConnector(socket.connection), timeoutMs: 0 }),
  )
  assertEquals(exits, [0])
})

Deno.test("healthcheck: runHealthcheck exits through process.exit by default without Deno", async () => {
  const exits: number[] = []
  const socket = closableSocket()
  const process = { exit: (code: number) => void exits.push(code) }
  await withProperties(
    globalThis,
    { Deno: undefined, process },
    () =>
      runHealthcheck({ port: 3000, connector: staticConnector(socket.connection), timeoutMs: 0 }),
  )
  assertEquals(exits, [0])
})

/** Replaces the connect of both runtime connectors, recording which one the call reached. */
function recordConnectors(fn: () => Promise<unknown>) {
  const reached: string[] = []
  const fake = (name: string) => () => {
    reached.push(name)
    return Promise.resolve(closableSocket().connection)
  }
  return withProperties(
    denoConnector,
    { connect: fake("deno") },
    () => withProperties(nodeConnector, { connect: fake("node") }, fn),
  ).then(() => reached)
}

Deno.test("healthcheck: runtimeConnector connects through Deno.connect on Deno", async () => {
  const reached = await recordConnectors(() =>
    runtimeConnector.connect({ hostname: "127.0.0.1", port: 3000 })
  )
  assertEquals(reached, ["deno"])
})

Deno.test("healthcheck: runtimeConnector connects through node:net without Deno", async () => {
  const reached = await recordConnectors(() =>
    withProperties(
      globalThis,
      { Deno: undefined },
      () => runtimeConnector.connect({ hostname: "127.0.0.1", port: 3000 }),
    )
  )
  assertEquals(reached, ["node"])
})

Deno.test("healthcheck: the probe port comes from HEALTHCHECK_PORT, then PORT", () => {
  assertEquals(
    resolveHealthcheckPort({ get: (name) => ({ HEALTHCHECK_PORT: "8080" })[name] }),
    8080,
  )
  assertEquals(resolveHealthcheckPort({ get: (name) => ({ PORT: "9000" })[name] }), 9000)
  assertEquals(
    resolveHealthcheckPort({
      get: (name) => ({ PORT: "9000", HEALTHCHECK_PORT: "8080" })[name],
    }),
    8080,
    "HEALTHCHECK_PORT must win over PORT",
  )
})

Deno.test("healthcheck: the port falls back to a default when nothing is set", () => {
  assertEquals(resolveHealthcheckPort({ get: () => undefined }), DEFAULT_PORT)
  assertEquals(resolveHealthcheckPort({ get: () => "" }), DEFAULT_PORT)
  assertEquals(resolveHealthcheckPort({ get: () => "   " }), DEFAULT_PORT)
})

Deno.test("healthcheck: an invalid port variable throws instead of probing the default", () => {
  assertThrows(() =>
    resolveHealthcheckPort({ get: (name) => (name === "PORT" ? "abc" : undefined) })
  )
  assertThrows(() =>
    resolveHealthcheckPort({ get: (name) => (name === "PORT" ? "70000" : undefined) })
  )
  assertThrows(() => resolveHealthcheckPort({ get: (name) => (name === "PORT" ? "0" : undefined) }))
})

Deno.test("healthcheck: the default deadline is short enough for a container probe", () => {
  assertStrictEquals(DEFAULT_TIMEOUT_MS <= 5000, true)
  assertStrictEquals(DEFAULT_TIMEOUT_MS > 0, true)
})

/** A fetcher that records each request and answers with `status`, tracking whether the body was read or cancelled. */
function recordingFetcher(status: number) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  let cancelled = false
  const fetcher: ProbeFetcher = {
    fetch: (url, init) => {
      calls.push({ url, init })
      const body = new ReadableStream({
        cancel: () => {
          cancelled = true
        },
      })
      return Promise.resolve(new Response(status === 204 ? null : body, { status }))
    },
  }
  return {
    fetcher,
    calls,
    get cancelled() {
      return cancelled
    },
  }
}

/** A connector that fails the test if the HTTP probe ever opens a raw socket. */
const forbiddenConnector: ProbeConnector = {
  connect: () => Promise.reject(new Error("the HTTP probe must not use the TCP connector")),
}

Deno.test("healthcheck: an HTTP probe that gets 200 from its path is healthy", async () => {
  const http = recordingFetcher(200)
  const result = await probeLoopback({
    port: 8080,
    path: "/api/health",
    fetcher: http.fetcher,
    connector: forbiddenConnector,
  })
  assertEquals(result, { healthy: true })
  assertEquals(http.calls.map((call) => [call.url, call.init.method]), [
    ["http://127.0.0.1:8080/api/health", "GET"],
  ])
})

Deno.test("healthcheck: an HTTP probe that gets another status is unhealthy", async () => {
  const http = recordingFetcher(503)
  const result = await probeLoopback({ port: 8080, path: "/api/health", fetcher: http.fetcher })
  assertEquals(result, { healthy: false, reason: "unexpected_status" })
})

Deno.test("healthcheck: an HTTP probe honours a non-default expected status", async () => {
  const noContent = recordingFetcher(204)
  assertEquals(
    await probeLoopback({
      port: 8080,
      path: "/up",
      expectedStatus: 204,
      fetcher: noContent.fetcher,
    }),
    { healthy: true },
  )
  const ok = recordingFetcher(200)
  assertEquals(
    await probeLoopback({ port: 8080, path: "/up", expectedStatus: 204, fetcher: ok.fetcher }),
    { healthy: false, reason: "unexpected_status" },
  )
})

Deno.test("healthcheck: an HTTP probe does not follow a redirect", async () => {
  const http = recordingFetcher(302)
  const result = await probeLoopback({ port: 8080, path: "/api/health", fetcher: http.fetcher })
  assertEquals(result, { healthy: false, reason: "unexpected_status" })
  assertEquals(http.calls[0]?.init.redirect, "manual")
})

Deno.test("healthcheck: an HTTP probe releases the answer's body unread", async () => {
  const http = recordingFetcher(200)
  await probeLoopback({ port: 8080, path: "/api/health", fetcher: http.fetcher })
  assertEquals(http.cancelled, true, "the response body was left open")
})

Deno.test("healthcheck: a failed HTTP request is reported as request_failed", async () => {
  const fetcher: ProbeFetcher = {
    fetch: () =>
      Promise.reject(new TypeError("error sending request for url (http://198.51.100.7)")),
  }
  const result = await probeLoopback({ port: 8080, path: "/api/health", fetcher })
  assertEquals(result, { healthy: false, reason: "request_failed" })
})

Deno.test("healthcheck: a hanging HTTP request is aborted when the deadline fires", async () => {
  const manual = manualTimer()
  let signal: AbortSignal | null | undefined
  const fetcher: ProbeFetcher = {
    fetch: (_url, init) => {
      signal = init.signal
      return new Promise<Response>(() => {})
    },
  }
  const pending = probeLoopback({
    port: 8080,
    path: "/api/health",
    fetcher,
    timeoutMs: 50,
    timer: manual.timer,
  })
  await manual.fire()
  assertEquals(await pending, { healthy: false, reason: "request_failed" })
  assertEquals(signal?.aborted, true, "the timed-out request was not aborted")
  assertEquals(manual.cleared.length, 1, "the deadline timer was not cleared")
})

Deno.test("healthcheck: a body whose cancel never settles still ends at the deadline", async () => {
  const cases = [
    { status: 200, expected: { healthy: true } },
    { status: 503, expected: { healthy: false, reason: "unexpected_status" } },
  ]
  for (const { status, expected } of cases) {
    const manual = manualTimer()
    let cancelling = false
    const fetcher: ProbeFetcher = {
      fetch: () => {
        const body = new ReadableStream({
          cancel: () => {
            cancelling = true
            return new Promise<void>(() => {})
          },
        })
        return Promise.resolve(new Response(body, { status }))
      },
    }
    const pending = probeLoopback({
      port: 8080,
      path: "/api/health",
      fetcher,
      timeoutMs: 50,
      timer: manual.timer,
    })
    // Fire the deadline only once the cancel is under way, so it is the cancel that is stuck.
    for (let attempt = 0; !cancelling && attempt < 100; attempt++) await Promise.resolve()
    assertEquals(cancelling, true, "the probe never cancelled the body")
    await manual.fire()
    assertEquals(await pending, expected, "the status, not the stuck cancel, decides the result")
    assertEquals(manual.armed, 1, "the cancel got a deadline of its own")
    assertEquals(manual.cleared.length, 1, "the deadline timer was not cleared")
  }
})

Deno.test("healthcheck: localhost and 0.0.0.0 connect to 127.0.0.1, not the resolver", async () => {
  for (const hostname of ["localhost", "0.0.0.0"]) {
    const targets: string[] = []
    const connector: ProbeConnector = {
      connect: (options) => {
        targets.push(options.hostname)
        return Promise.resolve(closableSocket().connection)
      },
    }
    await probeLoopback({ port: 8080, hostname, connector })
    const http = recordingFetcher(200)
    await probeLoopback({ port: 8080, hostname, path: "/api/health", fetcher: http.fetcher })
    assertEquals(targets, ["127.0.0.1"], `the TCP probe for ${hostname}`)
    assertEquals(http.calls[0]?.url, "http://127.0.0.1:8080/api/health", `HTTP for ${hostname}`)
  }
})

Deno.test("healthcheck: localhost falls back to ::1 when 127.0.0.1 refuses", async () => {
  const targets: string[] = []
  const connector: ProbeConnector = {
    connect: (options) => {
      targets.push(options.hostname)
      return options.hostname === "::1"
        ? Promise.resolve(closableSocket().connection)
        : Promise.reject(new Error("connection refused"))
    },
  }
  assertEquals(await probeLoopback({ port: 8080, hostname: "localhost", connector }), {
    healthy: true,
  })
  assertEquals(targets, ["127.0.0.1", "::1"])

  const urls: string[] = []
  const fetcher: ProbeFetcher = {
    fetch: (url) => {
      urls.push(url)
      return url.includes("[::1]")
        ? Promise.resolve(new Response(null, { status: 200 }))
        : Promise.reject(new TypeError("connection refused"))
    },
  }
  assertEquals(
    await probeLoopback({ port: 8080, hostname: "localhost", path: "/up", fetcher }),
    { healthy: true },
  )
  assertEquals(urls, ["http://127.0.0.1:8080/up", "http://[::1]:8080/up"])
})

Deno.test("healthcheck: no further address is tried once the deadline fired", async () => {
  const manual = manualTimer()
  const targets: string[] = []
  let refuse: (error: Error) => void = () => {}
  const connector: ProbeConnector = {
    connect: (options) => {
      targets.push(options.hostname)
      return new Promise<ProbeConnection>((_, reject) => refuse = reject)
    },
  }
  const pending = probeLoopback({
    port: 8080,
    hostname: "localhost",
    connector,
    timeoutMs: 50,
    timer: manual.timer,
  })
  await manual.fire()
  assertEquals(await pending, { healthy: false, reason: "connect_failed" })
  // 127.0.0.1 refuses only after the deadline: ::1 must not get a connect nobody waits for.
  refuse(new Error("connection refused"))
  for (let tick = 0; tick < 10; tick++) await Promise.resolve()
  assertEquals(targets, ["127.0.0.1"])
})

Deno.test("healthcheck: an HTTP answer that arrives after the deadline has its body cancelled", async () => {
  const manual = manualTimer()
  let cancelled = false
  let answer: (response: Response) => void = () => {}
  // A fetcher that ignores the abort signal, as a stuck runtime fetch can.
  const fetcher: ProbeFetcher = {
    fetch: () => new Promise<Response>((resolve) => answer = resolve),
  }
  const pending = probeLoopback({
    port: 8080,
    path: "/api/health",
    fetcher,
    timeoutMs: 50,
    timer: manual.timer,
  })
  await manual.fire()
  assertEquals(await pending, { healthy: false, reason: "request_failed" })
  const body = new ReadableStream({
    cancel: () => {
      cancelled = true
    },
  })
  answer(new Response(body, { status: 200 }))
  for (let tick = 0; tick < 10 && !cancelled; tick++) await Promise.resolve()
  assertEquals(cancelled, true, "the late answer's body was left open")
})

Deno.test("healthcheck: an HTTP probe brackets an IPv6 loopback host", async () => {
  const http = recordingFetcher(200)
  await probeLoopback({ port: 8080, hostname: "::1", path: "/api/health", fetcher: http.fetcher })
  assertEquals(http.calls[0]?.url, "http://[::1]:8080/api/health")
})

Deno.test("healthcheck: an HTTP probe path cannot leave the loopback host", async () => {
  const http = recordingFetcher(200)
  await probeLoopback({ port: 8080, path: "//example.com/", fetcher: http.fetcher })
  assertEquals(new URL(http.calls[0]?.url ?? "").host, "127.0.0.1:8080")
  for (const path of ["", "api/health", "http://example.com/", "@example.com/"]) {
    await assertRejects(
      () => probeLoopback({ port: 8080, path, fetcher: http.fetcher }),
      RangeError,
    )
  }
  assertEquals(http.calls.length, 1, "a refused path was still requested")
})

Deno.test("healthcheck: an out-of-range expected status throws", async () => {
  const http = recordingFetcher(200)
  for (const expectedStatus of [0, 99, 600, 200.5, Number.NaN]) {
    await assertRejects(
      () => probeLoopback({ port: 8080, path: "/up", expectedStatus, fetcher: http.fetcher }),
      RangeError,
    )
  }
  assertEquals(http.calls.length, 0)
})
