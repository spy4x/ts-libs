import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { withProperties } from "@integration-testing"
import {
  HealthchecksClient,
  healthchecksConfigFromEnv,
  HealthchecksOutcome,
} from "./healthchecks.ts"
import type { Sleeper } from "./retry.ts"
import type { NowFn } from "@spy4x/platform/universal/time"

const PING_URL = "https://hc-ping.example.invalid/00000000-0000-0000-0000-000000000000"

interface RecordedRequest {
  url: string
  method: string | undefined
  body: string | undefined
  redirect: RequestRedirect | undefined
}

interface FakeResponse {
  status: number
  headers?: Record<string, string>
  body?: string
}

const fakeTransport = (responses: FakeResponse[]) => {
  const requests: RecordedRequest[] = []
  let index = 0
  const fetcher: typeof fetch = (input, init) => {
    requests.push({
      url: String(input),
      method: init?.method,
      body: typeof init?.body === "string" ? init.body : undefined,
      redirect: init?.redirect,
    })
    const response = responses[Math.min(index, responses.length - 1)]
    index++
    return Promise.resolve(
      new Response(response.body ?? "", { status: response.status, headers: response.headers }),
    )
  }
  return { fetcher, requests }
}

const recordingTimer = () => {
  const delays: number[] = []
  let now = 0
  const clock: NowFn = () => now
  const sleep: Sleeper = (ms) => {
    delays.push(ms)
    now += ms
    return Promise.resolve()
  }
  return { delays, clock, sleep }
}

/**
 * An `Error` whose `name` is not a string at all, which the `string`
 * declaration on `Error.name` does not prevent — the property is writable. A
 * `Symbol` throws inside a template literal and so does a `toString`.
 */
const errorWithRawName = (value: unknown): Error => {
  const error = new Error("boom")
  Object.defineProperty(error, "name", { value })
  return error
}

const clientFor = (responses: FakeResponse[], overrides: { pingUrl?: string } = {}) => {
  const transport = fakeTransport(responses)
  const timer = recordingTimer()
  const client = new HealthchecksClient({ pingUrl: overrides.pingUrl ?? PING_URL }, {
    fetcher: transport.fetcher,
    sleep: timer.sleep,
    clock: timer.clock,
    // The shipped default now jitters (`jitterRatio: 0.2`). A midpoint draw
    // makes `(random() * 2 - 1) * span` exactly 0, so every exact-delay
    // assertion in this file keeps testing what it always tested; the
    // dedicated jitter tests below inject their own `random` instead.
    random: () => 0.5,
  })
  return { client, transport, timer }
}

describe("healthchecksConfigFromEnv", () => {
  it("reads the ping URL", () => {
    expect(
      healthchecksConfigFromEnv((
        name,
      ) => (name === "HEALTHCHECKS_PING_URL" ? PING_URL : undefined)),
    )
      .toEqual({ pingUrl: PING_URL })
  })

  it("returns null when the variable is absent or blank", () => {
    expect(healthchecksConfigFromEnv(() => undefined)).toBeNull()
    expect(healthchecksConfigFromEnv(() => "  ")).toBeNull()
  })

  it("reads process.env by default on a runtime without Deno", () => {
    const config = withProperties(
      globalThis as typeof globalThis & { process?: unknown },
      { Deno: undefined, process: { env: { HEALTHCHECKS_PING_URL: PING_URL } } },
      () => healthchecksConfigFromEnv(),
    )
    expect(config).toEqual({ pingUrl: PING_URL })
  })
})

describe("HealthchecksClient construction", () => {
  it("refuses an empty ping URL instead of retrying into nothing", () => {
    expect(() => new HealthchecksClient({ pingUrl: "" })).toThrow("pingUrl is empty")
  })

  it("refuses a URL the platform cannot parse, rather than pinging into nothing", () => {
    // Before the guard this constructed happily and the first ping reported
    // `{ ok: true, httpStatus: 200 }` from a stubbed transport, so a typo looked
    // like a healthy dead-man's switch.
    for (const pingUrl of ["hc-ping.example.invalid/abc", "not a url at all", "://missing-host"]) {
      let threw = false
      try {
        new HealthchecksClient({ pingUrl })
      } catch {
        threw = true
      }
      expect({ pingUrl, threw }).toEqual({ pingUrl, threw: true })
      expect({ pingUrl, parseable: URL.canParse(pingUrl) }).toEqual({ pingUrl, parseable: false })
    }
  })

  it("does not echo the capability key into the rejection it throws", () => {
    // The path is the credential, so the message must name the shape problem
    // and not the value.
    for (const bad of [`hcp.example.invalid/${"REALTOKENISH"}`, `://${"REALTOKENISH"}`]) {
      let message = "did not throw"
      try {
        new HealthchecksClient({ pingUrl: bad })
      } catch (cause) {
        message = cause instanceof Error ? cause.message : String(cause)
      }
      expect({ bad, leaks: message.includes("REALTOKENISH") }).toEqual({ bad, leaks: false })
      expect({ bad, useful: message.includes("not a valid absolute URL") }).toEqual({
        bad,
        useful: true,
      })
    }
  })

  it("still accepts a well-formed URL, so the guard is not unconditional", () => {
    expect(() => new HealthchecksClient({ pingUrl: PING_URL })).not.toThrow()
    expect(() => new HealthchecksClient({ pingUrl: `${PING_URL}/` })).not.toThrow()
  })
})

describe("HealthchecksClient.urlFor", () => {
  it("pings the base URL for success and the documented suffixes otherwise", () => {
    const { client } = clientFor([{ status: 200 }])
    expect(client.urlFor(HealthchecksOutcome.Success)).toBe(PING_URL)
    expect(client.urlFor(HealthchecksOutcome.Fail)).toBe(`${PING_URL}/fail`)
    expect(client.urlFor(HealthchecksOutcome.Start)).toBe(`${PING_URL}/start`)
  })

  it("strips a trailing slash before building a suffix path", () => {
    const { client } = clientFor([{ status: 200 }], { pingUrl: `${PING_URL}/` })
    expect(client.urlFor(HealthchecksOutcome.Fail)).toBe(`${PING_URL}/fail`)
  })

  it("keeps query parameters after the outcome suffix", () => {
    const slugUrl = "https://ping.example.com/key/slug?create=1"
    const { client } = clientFor([{ status: 200 }], { pingUrl: slugUrl })
    expect(client.urlFor(HealthchecksOutcome.Success)).toBe(slugUrl)
    expect(client.urlFor(HealthchecksOutcome.Fail)).toBe(
      "https://ping.example.com/key/slug/fail?create=1",
    )
    expect(client.urlFor(HealthchecksOutcome.Start)).toBe(
      "https://ping.example.com/key/slug/start?create=1",
    )
  })

  it("strips a trailing slash from the path before query parameters", () => {
    const { client } = clientFor([{ status: 200 }], {
      pingUrl: "https://ping.example.com/key/slug/?create=1",
    })
    expect(client.urlFor(HealthchecksOutcome.Success)).toBe(
      "https://ping.example.com/key/slug?create=1",
    )
    expect(client.urlFor(HealthchecksOutcome.Fail)).toBe(
      "https://ping.example.com/key/slug/fail?create=1",
    )
    expect(client.urlFor(HealthchecksOutcome.Start)).toBe(
      "https://ping.example.com/key/slug/start?create=1",
    )
  })

  it("preserves multiple query parameters and a trailing slash inside a query value", () => {
    const { client } = clientFor([{ status: 200 }], {
      pingUrl: "https://ping.example.com/key/slug?create=1&tag=a/",
    })
    expect(client.urlFor(HealthchecksOutcome.Success)).toBe(
      "https://ping.example.com/key/slug?create=1&tag=a/",
    )
    expect(client.urlFor(HealthchecksOutcome.Fail)).toBe(
      "https://ping.example.com/key/slug/fail?create=1&tag=a/",
    )
  })

  it("builds a clean suffix path for a root URL with query parameters", () => {
    const { client } = clientFor([{ status: 200 }], {
      pingUrl: "https://ping.example.com/?create=1",
    })
    expect(client.urlFor(HealthchecksOutcome.Success)).toBe("https://ping.example.com/?create=1")
    expect(client.urlFor(HealthchecksOutcome.Fail)).toBe("https://ping.example.com/fail?create=1")
    expect(client.urlFor(HealthchecksOutcome.Start)).toBe(
      "https://ping.example.com/start?create=1",
    )
  })
})

describe("HealthchecksClient.ping", () => {
  it("keeps query parameters when sending fail and start pings", async () => {
    const { client, transport } = clientFor([{ status: 200 }, { status: 200 }], {
      pingUrl: "https://ping.example.com/key/slug?create=1",
    })
    await client.ping({ outcome: HealthchecksOutcome.Fail, body: "job failed" })
    await client.ping({ outcome: HealthchecksOutcome.Start })
    expect(transport.requests[0].url).toBe("https://ping.example.com/key/slug/fail?create=1")
    expect(transport.requests[1].url).toBe("https://ping.example.com/key/slug/start?create=1")
  })
  it("posts a success ping without a suffix and reports the status", async () => {
    const { client, transport } = clientFor([{ status: 200 }])
    const result = await client.ping({ outcome: HealthchecksOutcome.Success, body: "job done" })
    expect(result).toEqual({
      ok: true,
      httpStatus: 200,
      attempts: 1,
      body: "job done",
      waitedMs: 0,
    })
    expect(transport.requests[0].url).toBe(PING_URL)
    expect(transport.requests[0].method).toBe("POST")
    expect(transport.requests[0].body).toBe("job done")
  })

  it("posts a failure ping to the /fail endpoint", async () => {
    const { client, transport } = clientFor([{ status: 200 }])
    await client.ping({ outcome: HealthchecksOutcome.Fail, body: "3 of 5 failed" })
    expect(transport.requests[0].url).toBe(`${PING_URL}/fail`)
  })

  it("posts a start ping to the /start endpoint", async () => {
    const { client, transport } = clientFor([{ status: 200 }])
    await client.ping({ outcome: HealthchecksOutcome.Start })
    expect(transport.requests[0].url).toBe(`${PING_URL}/start`)
    expect(transport.requests[0].body).toBe("")
  })

  it("retries a transient 500 ten times with 60s doubling, capped per wait", async () => {
    const { client, transport, timer } = clientFor([{ status: 500 }])
    const result = await client.ping({ outcome: HealthchecksOutcome.Success })
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.status).toBe(500)
    expect(result.ok === false && result.message).toBe("500")
    expect(result.ok === false && result.attempts).toBe(10)
    expect(transport.requests.length).toBe(10)
    // `healthchecks.ts` quotes a total. Assert it from the schedule itself so the
    // two cannot drift apart.
    const waitedMs = result.ok === false ? result.waitedMs : 0
    expect(waitedMs).toBe(2_220_000)
    expect(waitedMs / 60_000).toBe(37)
    expect(timer.delays).toEqual([
      60_000,
      120_000,
      240_000,
      300_000,
      300_000,
      300_000,
      300_000,
      300_000,
      300_000,
    ])
  })

  it("needs 65 minutes across 9 retries if the per-wait cap were 10 minutes", async () => {
    // The comparison figure quoted in `policy.ts`.
    // It was prose only; asserting it is what makes "both figures are asserted"
    // true rather than an overclaim about this suite's own coverage.
    const transport = fakeTransport([{ status: 500 }])
    const timer = recordingTimer()
    const client = new HealthchecksClient({ pingUrl: PING_URL }, {
      fetcher: transport.fetcher,
      sleep: timer.sleep,
      clock: timer.clock,
      retry: {
        maxAttempts: 10,
        baseDelayMs: 60_000,
        maxDelayMs: 600_000,
        totalBudgetMs: 4_500_000,
      },
      // This test is about the 10-minute-cap comparison figure, not jitter; a
      // midpoint draw keeps the delays exact (see `clientFor`'s comment above).
      random: () => 0.5,
    })
    const result = await client.ping({ outcome: HealthchecksOutcome.Success })
    const waitedMs = result.ok === false ? result.waitedMs : 0
    expect(timer.delays).toEqual([
      60_000,
      120_000,
      240_000,
      480_000,
      600_000,
      600_000,
      600_000,
      600_000,
      600_000,
    ])
    expect(waitedMs).toBe(3_900_000)
    expect(waitedMs / 60_000).toBe(65)
    expect(result.ok === false && result.attempts).toBe(10)
  })

  it("keeps the default policy when a retry override is undefined", async () => {
    const transport = fakeTransport([{ status: 500 }])
    const timer = recordingTimer()
    const client = new HealthchecksClient({ pingUrl: PING_URL }, {
      fetcher: transport.fetcher,
      sleep: timer.sleep,
      clock: timer.clock,
      random: () => 0.5,
      retry: { maxAttempts: undefined, baseDelayMs: undefined },
    })
    const result = await client.ping({ outcome: HealthchecksOutcome.Success })
    expect(result.ok === false && result.attempts).toBe(10)
    expect(timer.delays[0]).toBe(60_000)
  })

  it("recovers on the second attempt of a transient failure", async () => {
    const { client, transport, timer } = clientFor([{ status: 503 }, { status: 200 }])
    const result = await client.ping({ outcome: HealthchecksOutcome.Fail })
    expect(result).toEqual({ ok: true, httpStatus: 200, attempts: 2, body: "", waitedMs: 60_000 })
    expect(transport.requests.length).toBe(2)
    expect(timer.delays).toEqual([60_000])
  })

  it("honours Retry-After instead of the computed backoff", async () => {
    const { client, timer } = clientFor([
      { status: 429, headers: { "Retry-After": "30" } },
      { status: 200 },
    ])
    const result = await client.ping({ outcome: HealthchecksOutcome.Success })
    expect(result.ok).toBe(true)
    expect(timer.delays).toEqual([30_000])
  })

  it("stops at the total budget instead of retrying past it", async () => {
    const transport = fakeTransport([{ status: 500 }])
    const timer = recordingTimer()
    const client = new HealthchecksClient({ pingUrl: PING_URL }, {
      fetcher: transport.fetcher,
      sleep: timer.sleep,
      clock: timer.clock,
      retry: { maxAttempts: 10, baseDelayMs: 60_000, maxDelayMs: 600_000, totalBudgetMs: 100_000 },
      // This test is about the budget cutoff, not jitter; a midpoint draw
      // keeps the delay exact (see `clientFor`'s comment above).
      random: () => 0.5,
    })
    const result = await client.ping({ outcome: HealthchecksOutcome.Success })
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.attempts).toBe(2)
    expect(timer.delays).toEqual([60_000])
  })

  it("does not retry a 4xx that a retry cannot fix", async () => {
    const { client, transport } = clientFor([{ status: 404 }])
    const result = await client.ping({ outcome: HealthchecksOutcome.Success })
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.attempts).toBe(1)
    expect(transport.requests.length).toBe(1)
  })

  it("reports a transport throw as a network_error rather than swallowing it", async () => {
    const timer = recordingTimer()
    let calls = 0
    const client = new HealthchecksClient({ pingUrl: PING_URL }, {
      fetcher: () => {
        calls++
        // What a real transport failure looks like: the URL carries the check's
        // capability key in its path.
        return Promise.reject(new Error(`Invalid URL: '${PING_URL}/fail'`))
      },
      sleep: timer.sleep,
      clock: timer.clock,
      retry: { maxAttempts: 2, baseDelayMs: 10, maxDelayMs: 10, totalBudgetMs: 1000 },
      // This test is about the network_error path, not jitter; a midpoint draw
      // keeps `waitedMs` exact (see `clientFor`'s comment above). Without this,
      // the assertion below is flaky: half the possible jittered draws for
      // baseDelayMs === maxDelayMs clamp to exactly 10 and half do not.
      random: () => 0.5,
    })
    const result = await client.ping({ outcome: HealthchecksOutcome.Fail })
    expect(calls).toBe(2)
    expect(result).toEqual({
      ok: false,
      code: "network_error",
      message: "transport failure (url withheld)",
      attempts: 2,
      waitedMs: 10,
    })
  })

  /** What `fetch` rejects with when its `AbortSignal.timeout()` signal fires. */
  const timeoutFailure = (): Promise<Response> =>
    Promise.reject(new DOMException("The signal timed out", "TimeoutError"))

  it("reports a timed-out request with its own error code, not a generic network_error", async () => {
    const timer = recordingTimer()
    const client = new HealthchecksClient({ pingUrl: PING_URL }, {
      fetcher: timeoutFailure,
      sleep: timer.sleep,
      clock: timer.clock,
      retry: { maxAttempts: 1, totalBudgetMs: 5000 },
      requestTimeoutMs: 2000,
    })
    const result = await client.ping({ outcome: HealthchecksOutcome.Success })
    expect(result).toEqual({
      ok: false,
      code: "timeout",
      message: "healthchecks request timed out after 2000ms",
      attempts: 1,
      waitedMs: 0,
    })
  })

  it("clamps the per-request timeout to what remains of the total budget", async () => {
    // The budget, not the per-request default, is what must really bound the
    // operation: a generous per-request timeout cannot outrun a tight budget.
    const timer = recordingTimer()
    const client = new HealthchecksClient({ pingUrl: PING_URL }, {
      fetcher: timeoutFailure,
      sleep: timer.sleep,
      clock: timer.clock,
      retry: { maxAttempts: 1, totalBudgetMs: 800 },
      requestTimeoutMs: 5000,
    })
    const result = await client.ping({ outcome: HealthchecksOutcome.Success })
    expect(result.ok === false && result.message).toBe(
      "healthchecks request timed out after 800ms",
    )
  })

  it("releases the response body on a delivered ping instead of leaving it unconsumed", async () => {
    let captured: Response | undefined
    const client = new HealthchecksClient({ pingUrl: PING_URL }, {
      fetcher: () => {
        captured = new Response("ignored", { status: 200 })
        return Promise.resolve(captured)
      },
    })
    await client.ping({ outcome: HealthchecksOutcome.Success })
    expect(captured?.bodyUsed).toBe(true)
  })

  it("does not send a ping again when the body of its 2xx cannot be read", async () => {
    let calls = 0
    const client = new HealthchecksClient({ pingUrl: PING_URL }, {
      fetcher: () => {
        calls++
        const body = new ReadableStream<Uint8Array>({
          pull: (controller) => controller.error(new TypeError("connection reset")),
        })
        return Promise.resolve(new Response(body, { status: 200 }))
      },
      sleep: () => Promise.resolve(),
    })
    const result = await client.ping({ outcome: HealthchecksOutcome.Success })
    expect(result.ok && result.httpStatus).toBe(200)
    expect(calls).toBe(1)
  })

  it("does not send a ping again when releasing the rest of its 2xx body fails", async () => {
    let calls = 0
    const client = new HealthchecksClient({ pingUrl: PING_URL }, {
      fetcher: () => {
        calls++
        const body = new ReadableStream<Uint8Array>({
          start: (controller) => controller.enqueue(new TextEncoder().encode("x".repeat(100))),
          cancel: () => {
            throw new TypeError("connection reset")
          },
        })
        return Promise.resolve(new Response(body, { status: 200 }))
      },
      sleep: () => Promise.resolve(),
    })
    const result = await client.ping({ outcome: HealthchecksOutcome.Success })
    expect(result.ok && result.httpStatus).toBe(200)
    expect(calls).toBe(1)
  })

  it("releases the response body on an HTTP error too", async () => {
    let captured: Response | undefined
    const client = new HealthchecksClient({ pingUrl: PING_URL }, {
      fetcher: () => {
        captured = new Response("nope", { status: 400 })
        return Promise.resolve(captured)
      },
      retry: { maxAttempts: 1 },
    })
    await client.ping({ outcome: HealthchecksOutcome.Success })
    expect(captured?.bodyUsed).toBe(true)
  })

  it("gives two client instances different retry delays when jitter is enabled", async () => {
    // Proves the client actually threads its `random` option down to the
    // shared backoff, rather than only `createExponentialBackoff` itself
    // being capable of real randomness.
    const delayFor = async (random: () => number): Promise<number> => {
      const timer = recordingTimer()
      const client = new HealthchecksClient({ pingUrl: PING_URL }, {
        fetcher: fakeTransport([{ status: 500 }, { status: 200 }]).fetcher,
        sleep: timer.sleep,
        clock: timer.clock,
        retry: { maxAttempts: 2, baseDelayMs: 60_000, jitterRatio: 0.2 },
        random,
      })
      await client.ping({ outcome: HealthchecksOutcome.Success })
      return timer.delays[0]
    }
    expect(await delayFor(() => 0.1)).not.toBe(await delayFor(() => 0.9))
  })

  it("gives two default-configured clients different delays under the settings that ship", async () => {
    // No `retry` override and no injected `random`: exactly what a caller who
    // configures nothing gets. At least one retry test runs with the shipped
    // delay settings, and two processes do not get identical delays; it is what makes DEFAULT_RETRY_POLICY's
    // jitterRatio: 0.2 matter, rather than only the mechanism being capable of
    // randomness. `sleep`/`clock` are still injected so the test never waits
    // on wall-clock time; only the randomness is real.
    const delaysFor = async (): Promise<number[]> => {
      const timer = recordingTimer()
      const client = new HealthchecksClient({ pingUrl: PING_URL }, {
        fetcher: fakeTransport([{ status: 500 }]).fetcher,
        sleep: timer.sleep,
        clock: timer.clock,
      })
      await client.ping({ outcome: HealthchecksOutcome.Success })
      return timer.delays
    }
    const [processA, processB] = await Promise.all([delaysFor(), delaysFor()])
    // A byte-identical draw across two independent Math.random() sequences is
    // astronomically unlikely, not impossible — the same tolerance any test
    // of real randomness has to accept.
    expect(processA).not.toEqual(processB)
    // Documented bounds (see DEFAULT_RETRY_POLICY's JSDoc in policy.ts): the
    // first 3 delays stay inside their own clamped value +/-20%; the last 6
    // already clamp to maxDelayMs before jitter, so jitter can only pull them
    // down from it, never past it.
    const bounds: Array<[number, number]> = [
      [48_000, 72_000],
      [96_000, 144_000],
      [192_000, 288_000],
      [240_000, 300_000],
      [240_000, 300_000],
      [240_000, 300_000],
      [240_000, 300_000],
      [240_000, 300_000],
      [240_000, 300_000],
    ]
    for (const delays of [processA, processB]) {
      expect(delays.length).toBe(9)
      delays.forEach((delay, index) => {
        const [min, max] = bounds[index]
        expect(delay).toBeGreaterThanOrEqual(min)
        expect(delay).toBeLessThanOrEqual(max)
      })
    }
  })

  it("does not reject when a transport error's name is a Symbol", async () => {
    // The value was unvalidated even after the read was guarded: `${name}` on a
    // Symbol throws `TypeError: Cannot convert a Symbol value to a string`, so
    // `ping` rejected from inside its own description helper instead of
    // returning a `network_error`.
    const timer = recordingTimer()
    const client = new HealthchecksClient({ pingUrl: PING_URL }, {
      fetcher: () => Promise.reject(errorWithRawName(Symbol("not a string"))),
      sleep: timer.sleep,
      clock: timer.clock,
      retry: { maxAttempts: 1 },
    })
    const result = await client.ping({ outcome: HealthchecksOutcome.Fail })
    expect(result.ok === false && result.message).toBe("transport failure (url withheld)")
    expect(result.ok === false && result.code).toBe("network_error")
    expect(result.ok === false && result.attempts).toBe(1)
  })

  it("does not reject when a transport error's name has a throwing toString", async () => {
    // Interpolating this name runs the caller's `toString`, whose text would
    // then have reached a returned, loggable result.
    const timer = recordingTimer()
    const client = new HealthchecksClient({ pingUrl: PING_URL }, {
      fetcher: () =>
        Promise.reject(
          errorWithRawName({
            toString() {
              throw new Error("caller text")
            },
          }),
        ),
      sleep: timer.sleep,
      clock: timer.clock,
      retry: { maxAttempts: 1 },
    })
    const result = await client.ping({ outcome: HealthchecksOutcome.Fail })
    expect(result.ok === false && result.message).toBe("transport failure (url withheld)")
    expect(JSON.stringify(result)).not.toContain("caller text")
  })

  it("keeps a stringifiable but non-string transport name out of the result", async () => {
    // `null` and `42` stringify, so an unvalidated read interpolated them into
    // the message. A non-string is refused instead of coerced.
    const timer = recordingTimer()
    for (const rawName of [null, 42]) {
      const client = new HealthchecksClient({ pingUrl: PING_URL }, {
        fetcher: () => Promise.reject(errorWithRawName(rawName)),
        sleep: timer.sleep,
        clock: timer.clock,
        retry: { maxAttempts: 1 },
      })
      const result = await client.ping({ outcome: HealthchecksOutcome.Fail })
      expect(result.ok === false && result.message).toBe("transport failure (url withheld)")
    }
  })

  it("writes nothing to the console on success or failure", async () => {
    const messages: unknown[] = []
    const originalError = console.error
    const originalLog = console.log
    console.error = (...args: unknown[]) => void messages.push(args)
    console.log = (...args: unknown[]) => void messages.push(args)
    try {
      await clientFor([{ status: 200 }]).client.ping({ outcome: HealthchecksOutcome.Success })
      await clientFor([{ status: 404 }]).client.ping({ outcome: HealthchecksOutcome.Success })
    } finally {
      console.error = originalError
      console.log = originalLog
    }
    expect(messages).toEqual([])
  })
})

describe("HealthchecksClient.ping answer bodies", () => {
  // https://healthchecks.io/docs/http_api/ documents `200 OK (not found)` and
  // `200 OK (rate limited)` for the UUID success, /start and /fail endpoints.
  it('reports a 200 "OK (not found)" as check_not_found without retrying', async () => {
    const { client, transport } = clientFor([{ status: 200, body: "OK (not found)" }])
    const result = await client.ping({ outcome: HealthchecksOutcome.Fail, body: "disk full" })
    expect(result.ok === false && result.code).toBe("check_not_found")
    expect(result.ok === false && result.status).toBe(200)
    expect(result.attempts).toBe(1)
    expect(transport.requests.length).toBe(1)
  })

  it("reads the not-found body even with a trailing newline", async () => {
    const { client } = clientFor([{ status: 200, body: "OK (not found)\n" }])
    const result = await client.ping({ outcome: HealthchecksOutcome.Success })
    expect(result.ok === false && result.code).toBe("check_not_found")
  })

  it('retries a 200 "OK (rate limited)" and reports success once a ping lands', async () => {
    const { client, transport } = clientFor([
      { status: 200, body: "OK (rate limited)" },
      { status: 200, body: "OK" },
    ])
    const result = await client.ping({ outcome: HealthchecksOutcome.Success })
    expect(result.ok).toBe(true)
    expect(result.attempts).toBe(2)
    expect(transport.requests.length).toBe(2)
  })

  it("reports rate_limited when every attempt is rate limited", async () => {
    const transport = fakeTransport([{ status: 200, body: "OK (rate limited)" }])
    const timer = recordingTimer()
    const client = new HealthchecksClient({ pingUrl: PING_URL }, {
      fetcher: transport.fetcher,
      sleep: timer.sleep,
      clock: timer.clock,
      retry: { maxAttempts: 2 },
      random: () => 0.5,
    })
    const result = await client.ping({ outcome: HealthchecksOutcome.Success })
    expect(result.ok === false && result.code).toBe("rate_limited")
    expect(result.attempts).toBe(2)
  })

  for (const [status, body] of [[200, "OK"], [201, "Created"]] as const) {
    it(`still reports success for ${status} "${body}"`, async () => {
      const { client } = clientFor([{ status, body }])
      const result = await client.ping({ outcome: HealthchecksOutcome.Success })
      expect(result.ok && result.httpStatus).toBe(status)
    })
  }

  it("stops reading a large 200 body after a few bytes", async () => {
    let pulled = 0
    let cancelled = false
    const endless = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true
      },
      pull(controller) {
        pulled++
        if (pulled > 10_000) {
          controller.close()
          return
        }
        controller.enqueue(new Uint8Array(1024).fill(0x4f))
      },
    }, { highWaterMark: 0 })
    const client = new HealthchecksClient({ pingUrl: PING_URL }, {
      fetcher: () => Promise.resolve(new Response(endless, { status: 200 })),
    })
    const result = await client.ping({ outcome: HealthchecksOutcome.Success })
    expect(result.ok).toBe(true)
    expect(pulled).toBeLessThanOrEqual(2)
    expect(cancelled).toBe(true)
  })
})

describe("HealthchecksClient.ping redirects", () => {
  it("asks the platform not to follow redirects", async () => {
    const { client, transport } = clientFor([{ status: 200 }])
    await client.ping({ outcome: HealthchecksOutcome.Success })
    expect(transport.requests[0].redirect).toBe("manual")
  })

  for (const status of [301, 302, 303, 307, 308]) {
    it(`reports a ${status} as redirected, once, without the Location or the ping URL`, async () => {
      const location = "https://elsewhere.example.invalid/moved-secret-path"
      const { client, transport } = clientFor([{ status, headers: { Location: location } }])
      const result = await client.ping({ outcome: HealthchecksOutcome.Fail, body: "disk full" })
      expect(result.ok === false && result.code).toBe("redirected")
      expect(result.ok === false && result.status).toBe(status)
      expect(transport.requests.length).toBe(1)
      const message = result.ok ? "" : result.message
      expect(message).not.toContain("moved-secret-path")
      expect(message).not.toContain("00000000-0000")
    })
  }

  it("reports a browser's opaque redirect as redirected", async () => {
    const opaque = new Response(null, { status: 200 })
    Object.defineProperty(opaque, "type", { value: "opaqueredirect" })
    const timer = recordingTimer()
    const client = new HealthchecksClient({ pingUrl: PING_URL }, {
      fetcher: () => Promise.resolve(opaque),
      sleep: timer.sleep,
      clock: timer.clock,
      retry: { maxAttempts: 3 },
    })
    const result = await client.ping({ outcome: HealthchecksOutcome.Success })
    expect(result.ok === false && result.code).toBe("redirected")
    expect(result.attempts).toBe(1)
  })
})
