import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"

import { type Deps, runExists, runPublished } from "./jsr-packages.ts"

type Answer = Response | Error

interface Call {
  url: string
  init?: RequestInit
}

/**
 * Fake deps: `answers` maps a package name (or a full URL) to the answers JSR gives in turn; the
 * last answer repeats. The clock advances by every sleep, so polling ends without real waiting.
 */
function fakeDeps(answers: Record<string, Answer[]>) {
  const calls: Call[] = []
  const lines: string[] = []
  const served = new Map<string, number>()
  let clock = 0
  const deps: Deps = {
    fetch: (input, init) => {
      const url = String(input)
      calls.push({ url, init })
      const key = url.match(/^https:\/\/jsr\.io\/@spy4x\/([^/]+)\/meta\.json$/)?.[1] ?? url
      const list = answers[key]
      if (list === undefined) throw new Error(`unexpected fetch ${url}`)
      const index = served.get(key) ?? 0
      served.set(key, index + 1)
      const answer = list[Math.min(index, list.length - 1)]
      if (answer instanceof Error) return Promise.reject(answer)
      return Promise.resolve(answer.clone())
    },
    sleep: (ms) => {
      clock += ms
      return Promise.resolve()
    },
    now: () => clock,
    log: (line) => lines.push(line),
  }
  return { deps, calls, lines }
}

const meta = (...versions: string[]) =>
  new Response(JSON.stringify({ versions: Object.fromEntries(versions.map((v) => [v, {}])) }))
const status = (code: number) => new Response("nope", { status: code })
const poll = { intervalMs: 20_000, timeoutMs: 300_000 }
const ntfyEnv = (key: string) =>
  ({
    NTFY_URL: "https://ntfy.example.com/",
    NTFY_TOPIC: "releases",
    NTFY_TOKEN: "tk_fake",
    CI_PIPELINE_URL: "https://ci.example.com/repos/10/pipeline/7",
  })[key]
const NTFY = "https://ntfy.example.com/releases"

describe("runExists", () => {
  it("passes when JSR knows every package", async () => {
    const { deps, lines } = fakeDeps({ net: [meta("1.0.0")], time: [meta("1.0.0")] })
    expect(await runExists(["net", "time"], deps)).toBe(0)
    expect(lines).toEqual(["All 2 packages exist on JSR."])
  })

  it("fails with the create link when a package is missing", async () => {
    const { deps, lines } = fakeDeps({ net: [meta("1.0.0")], fresh: [status(404)] })
    expect(await runExists(["net", "fresh"], deps)).toBe(1)
    expect(lines).toEqual([
      `@spy4x/fresh does not exist on JSR. Create it first at ` +
      `https://jsr.io/new?scope=spy4x&package=fresh (AGENTS.md, "Adding a package").`,
    ])
  })

  it("passes after a server error is retried", async () => {
    const { deps, calls } = fakeDeps({ net: [status(500), meta("1.0.0")] })
    expect(await runExists(["net"], deps)).toBe(0)
    expect(calls.length).toBe(2)
  })

  it("retries a network error", async () => {
    const { deps, calls } = fakeDeps({ net: [new TypeError("connection reset"), meta("1.0.0")] })
    expect(await runExists(["net"], deps)).toBe(0)
    expect(calls.length).toBe(2)
  })

  it("reports JSR as unreachable, not the package as missing, after three server errors", async () => {
    const { deps, calls, lines } = fakeDeps({ net: [status(500)] })
    expect(await runExists(["net"], deps)).toBe(1)
    expect(calls.length).toBe(3)
    expect(lines).toEqual(["Could not reach JSR for @spy4x/net after 3 attempts: HTTP 500"])
  })
})

describe("runPublished", () => {
  it("passes without a notification when every package lists the version", async () => {
    const { deps, calls } = fakeDeps({ net: [meta("1.0.0", "1.1.0")], time: [meta("1.1.0")] })
    expect(await runPublished(["net", "time"], "1.1.0", deps, ntfyEnv, poll)).toBe(0)
    expect(calls.some((call) => call.url === NTFY)).toBe(false)
  })

  it("passes when a lagging package lists the version at a later poll", async () => {
    const { deps, calls } = fakeDeps({ net: [meta("1.0.0"), meta("1.0.0"), meta("1.1.0")] })
    expect(await runPublished(["net"], "1.1.0", deps, ntfyEnv, poll)).toBe(0)
    expect(calls.length).toBe(3)
  })

  it("notifies ntfy and fails when a package still lacks the version at the deadline", async () => {
    const { deps, calls, lines } = fakeDeps({
      net: [meta("1.1.0")],
      time: [meta("1.0.0")],
      [NTFY]: [new Response("ok")],
    })
    expect(await runPublished(["net", "time"], "1.1.0", deps, ntfyEnv, poll)).toBe(1)
    expect(lines).toContain("Not on JSR at 1.1.0: @spy4x/time")
    const sent = calls.filter((call) => call.url === NTFY)
    expect(sent.length).toBe(1)
    expect(sent[0].init?.method).toBe("POST")
    expect(sent[0].init?.headers).toEqual({
      authorization: "Bearer tk_fake",
      title: "ts-libs v1.1.0: not on JSR",
    })
    expect(sent[0].init?.body).toBe("@spy4x/time\nhttps://ci.example.com/repos/10/pipeline/7")
    // 300 s at one poll per 20 s: the first poll and 15 more.
    expect(calls.filter((call) => call.url.includes("/time/")).length).toBe(16)
  })

  it("still fails with a warning when the ntfy send fails", async () => {
    const { deps, lines } = fakeDeps({ net: [meta("1.0.0")], [NTFY]: [status(500)] })
    expect(await runPublished(["net"], "1.1.0", deps, ntfyEnv, poll)).toBe(1)
    expect(lines).toContain("Warning: the ntfy notification failed with HTTP 500.")
  })

  it("still fails with a warning when ntfy is not configured", async () => {
    const { deps, calls, lines } = fakeDeps({ net: [meta("1.0.0")] })
    expect(await runPublished(["net"], "1.1.0", deps, () => undefined, poll)).toBe(1)
    expect(calls.every((call) => call.url.startsWith("https://jsr.io/"))).toBe(true)
    expect(lines).toContain(
      "Warning: NTFY_URL, NTFY_TOPIC or NTFY_TOKEN is not set, so no notification was sent.",
    )
  })

  it("counts a package JSR does not know as missing", async () => {
    const { deps, lines } = fakeDeps({ fresh: [status(404)], [NTFY]: [new Response("ok")] })
    expect(await runPublished(["fresh"], "1.1.0", deps, ntfyEnv, poll)).toBe(1)
    expect(lines).toContain("Not on JSR at 1.1.0: @spy4x/fresh")
  })

  it("counts a meta.json body that is not a JSON object with versions as missing", async () => {
    const { deps, lines } = fakeDeps({
      html: [new Response("<html>")],
      array: [new Response("[1]")],
      nul: [new Response("null")],
      text: [new Response(JSON.stringify({ versions: "1.1.0" }))],
      [NTFY]: [new Response("ok")],
    })
    expect(await runPublished(["html", "array", "nul", "text"], "1.1.0", deps, ntfyEnv, poll))
      .toBe(1)
    expect(lines).toContain(
      "Not on JSR at 1.1.0: @spy4x/html, @spy4x/array, @spy4x/nul, @spy4x/text",
    )
  })
})
