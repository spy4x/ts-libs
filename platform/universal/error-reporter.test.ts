import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import { assertLinearGrowth } from "@integration-testing"
import {
  createErrorReporter,
  type ErrorReporterOptions,
  parseDsn,
  scrubCommand,
  scrubText,
  scrubUrl,
} from "./error-reporter.ts"
import { SCHEMELESS_CREDENTIALS, SPACE_IN_PASSWORD } from "./error-reporter-patterns.ts"

const DSN = "https://abc123@errors.example.com/7"

interface Sent {
  url: string
  init: RequestInit
}

/** A reporter whose `fetch` records every call; `status` is what the tracker answers. */
function setup(options: Partial<ErrorReporterOptions> = {}, status = 200) {
  const sent: Sent[] = []
  const fetcher = ((url: string, init: RequestInit) => {
    sent.push({ url, init })
    return Promise.resolve(new Response("{}", { status }))
  }) as unknown as typeof fetch
  const reporter = createErrorReporter({ dsn: DSN, fetch: fetcher, ...options })
  return { sent, reporter }
}

/** The event of the single envelope sent: the third line of Sentry's envelope format. */
// deno-lint-ignore no-explicit-any
function eventOf(sent: Sent): Record<string, any> {
  return JSON.parse(String(sent.init.body).split("\n")[2])
}

describe("parseDsn", () => {
  it("builds the envelope endpoint and keeps the public key", () => {
    expect(parseDsn(DSN)).toEqual({
      endpoint: "https://errors.example.com/api/7/envelope/",
      publicKey: "abc123",
    })
  })

  it("keeps a path prefix of the DSN", () => {
    expect(parseDsn("https://k@example.com/glitch/3")?.endpoint).toBe(
      "https://example.com/glitch/api/3/envelope/",
    )
  })

  it("refuses an empty, keyless, projectless or malformed DSN", () => {
    for (const bad of [undefined, "", "not a url", "https://errors.example.com/7", "https://k@h"]) {
      expect(parseDsn(bad), String(bad)).toBeNull()
    }
  })
})

describe("an error reporter without a DSN", () => {
  it("makes no request when reporting or when an event fires", async () => {
    const calls: unknown[] = []
    const target = new EventTarget()
    for (const dsn of [undefined, "", "garbage"]) {
      const reporter = createErrorReporter({
        dsn,
        fetch: ((...args: unknown[]) => {
          calls.push(args)
          return Promise.resolve(new Response())
        }) as typeof fetch,
      })
      reporter.install(target)

      expect(reporter.enabled).toBe(false)
      expect(await reporter.report(new Error("boom"))).toBe(false)
    }
    target.dispatchEvent(Object.assign(new Event("error"), { error: new Error("boom") }))
    await Promise.resolve()

    expect(calls).toEqual([])
  })
})

describe("an error report", () => {
  it("posts a Sentry envelope with the exception, its type and a stack trace", async () => {
    const { sent, reporter } = setup({ environment: "prod", release: "r1", now: () => 5000 })

    const ok = await reporter.report(new TypeError("x is undefined"))

    expect(ok).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0].url).toBe(
      "https://errors.example.com/api/7/envelope/?sentry_version=7&sentry_key=abc123",
    )
    const [header, item] = String(sent[0].init.body).split("\n").map((l) => JSON.parse(l))
    const event = eventOf(sent[0])
    expect(header.event_id).toBe(event.event_id)
    expect(item).toEqual({ type: "event" })
    // A UUID version 7 without its hyphens: 32 hex digits, version digit 7, standard variant.
    expect(event.event_id).toMatch(/^[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}$/)
    expect(event.timestamp).toBe(5)
    expect(event.environment).toBe("prod")
    expect(event.release).toBe("r1")
    expect(event.exception.values[0].type).toBe("TypeError")
    expect(event.exception.values[0].value).toBe("x is undefined")
    expect(event.exception.values[0].stacktrace.frames.length).toBeGreaterThan(0)
    expect(event.exception.values[0].stacktrace.frames[0].lineno).toBeGreaterThan(0)
  })

  it("reads V8 and Firefox stack lines, oldest call first", async () => {
    const { sent, reporter } = setup()
    const error = new Error("x")
    error.stack = "Error: x\n    at inner (https://app.example.com/a.js?v=secret:10:5)\n" +
      "    at https://app.example.com/b.js:20:7\nouter@https://app.example.com/c.js:30:9"

    await reporter.report(error)

    const frames = eventOf(sent[0]).exception.values[0].stacktrace.frames
    expect(frames.map((f: { lineno: number }) => f.lineno)).toEqual([30, 20, 10])
    expect(frames[2]).toEqual({
      filename: "https://app.example.com/a.js?<REDACTED>",
      function: "inner",
      lineno: 10,
      colno: 5,
    })
  })

  it("never carries a query string, a fragment, a cookie, a token or a password", async () => {
    const { sent, reporter } = setup({
      pageUrl: () => "https://app.example.com/reset-password?token=TOKEN123#frag",
      redactPathAfter: ["invite"],
    })
    const error = new Error(
      "failed GET https://app.example.com/api/x?session=SESS456&a=1 with password=hunter2, " +
        "Cookie: sid=COOKIE789 and Bearer BEARER000 token: 'TOK555'",
    )
    error.stack = "Error: x\n    at f (https://app.example.com/main.js?t=STACKQ:1:1)"

    await reporter.report(error, {
      tags: { request_id: "rid1", note: "api_key=KEY999" },
      request: { method: "POST", path: "/api/invite/INVITESECRET" },
    })

    const body = String(sent[0].init.body)
    for (
      const secret of [
        "TOKEN123",
        "frag",
        "SESS456",
        "hunter2",
        "COOKIE789",
        "BEARER000",
        "TOK555",
        "STACKQ",
        "KEY999",
        "INVITESECRET",
      ]
    ) {
      expect(body, secret).not.toContain(secret)
    }
    expect(eventOf(sent[0]).tags.request_id).toBe("rid1")
    expect(sent[0].init.credentials).toBe("omit")
    expect(sent[0].init.headers).toEqual({ "Content-Type": "text/plain;charset=UTF-8" })
  })

  it(
    "carries the page address with its query masked, and a server request as method and path",
    async () => {
      const a = setup({ pageUrl: () => "https://app.example.com/notes/1?x=1" })
      await a.reporter.report(new Error("x"))
      expect(eventOf(a.sent[0]).request).toEqual({
        url: "https://app.example.com/notes/1?<REDACTED>",
      })

      const b = setup()
      await b.reporter.report(new Error("x"), {
        request: { method: "GET", path: "/api/notes" },
        tags: { request_id: "r9" },
      })
      expect(eventOf(b.sent[0]).request).toEqual({ method: "GET", url: "/api/notes" })
    },
  )

  it("turns a thrown string or object into a report", async () => {
    const { sent, reporter } = setup()

    await reporter.report("plain text")
    await reporter.report({ not: "an error" })

    expect(eventOf(sent[0]).exception.values[0].value).toBe("plain text")
    expect(eventOf(sent[1]).exception.values[0].value).toContain("Non-error thrown")
  })
})

describe("a report's free text", () => {
  it("masks what a header line, a relative path, a websocket URL or a bare token carries", async () => {
    const { sent, reporter } = setup()
    const error = new Error(
      [
        "Authorization: Basic BASICX",
        "Cookie: a=1; b=COOKIEX",
        "Set-Cookie: sid=SETX; Path=/",
        "GET /reset?code=RELX",
        "url=/next?code=EQX next:/next?code=COLONX [/next?code=BRACKETX]",
        "request to /api/auth/magic?key=RELKEYX failed",
        "wss://app.example.com/socket?ticket=WSSX",
        "ws://h/s#FRAGX",
        "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJKV1RYIn0.SIGX",
      ].join("\n"),
    )
    error.stack = "Error: x\n    at handle token=FNSECRETX (https://app.example.com/a.js:1:1)"

    await reporter.report(error)

    const event = eventOf(sent[0])
    const body = String(sent[0].init.body)
    for (
      const secret of [
        "BASICX",
        "COOKIEX",
        "SETX",
        "RELX",
        "EQX",
        "COLONX",
        "BRACKETX",
        "RELKEYX",
        "WSSX",
        "FRAGX",
        "SIGX",
      ]
    ) {
      expect(body, secret).not.toContain(secret)
    }
    expect(body).not.toContain("FNSECRETX")
    expect(event.exception.values[0].value).toContain("GET /reset?<REDACTED>")
    expect(event.exception.values[0].value).toContain("wss://app.example.com/socket?<REDACTED>")
    expect(event.exception.values[0].value).toContain("ws://h/s#<REDACTED>")
  })

  it("masks a lone Bearer value, a URL's credentials and a secret path segment", async () => {
    const { sent, reporter } = setup({ redactPathAfter: ["invite"] })
    const error = new Error(
      [
        "Bearer BEARERX",
        "GET https://user:PASSX@app.example.com/x failed",
        "open https://app.example.com/invite/INVX failed",
        "connect postgres://app:PGX@db:5432/app failed",
      ].join("\n"),
    )

    await reporter.report(error)

    const body = String(sent[0].init.body)
    for (const secret of ["BEARERX", "PASSX", "INVX", "PGX"]) {
      expect(body, secret).not.toContain(secret)
    }
    expect(eventOf(sent[0]).exception.values[0].value).toContain("postgres://db:5432/app")
  })

  it("keeps the scheme of a server's stack frame", async () => {
    const { sent, reporter } = setup()
    const error = new Error("x")
    error.stack = "Error: x\n    at f (file:///app/main.ts:3:5)\n" +
      "    at node:internal/process/task_queues:95:5"

    await reporter.report(error)

    const frames = eventOf(sent[0]).exception.values[0].stacktrace.frames
    expect(frames.map((f: { filename: string }) => f.filename)).toEqual([
      "node:internal/process/task_queues",
      "file:///app/main.ts",
    ])
  })

  it("sends nothing of a password with a slash in a message line that reads as a stack frame", async () => {
    const { sent, reporter } = setup()

    await reporter.report(new Error("boom\n    at f (postgres://app:12/REST@db:5432/app:1:1)"))

    const body = String(sent[0].init.body)
    expect(body).toContain("postgres://<REDACTED>")
    expect(body).not.toContain("REST")
  })

  it("sends nothing of a password in a message line read as a Firefox frame", async () => {
    for (const line of ["postgres://app:12/REST@db/app:1:2", "app:12/REST@db/app:1:2"]) {
      const { sent, reporter } = setup()

      await reporter.report(new Error(`boom\n${line}`))

      expect(String(sent[0].init.body)).not.toContain("REST")
    }
  })

  it("masks a secret in the name of the thrown error type", async () => {
    const { sent, reporter } = setup()
    const error = new Error("x")
    error.name = "Failed token=TYPEX"

    await reporter.report(error)

    expect(String(sent[0].init.body)).not.toContain("TYPEX")
  })

  it("masks a 100,000-character message in linear time, cut to a fixed length", async () => {
    const reportOf = async (size: number) => {
      const { sent, reporter } = setup()
      const error = new Error("a-".repeat(size / 2))
      error.stack = `Error: x\n    at ${"b-".repeat(400)} (https://app.example.com/a.js:1:1)`
      await reporter.report(error)
      return sent
    }
    await assertLinearGrowth(reportOf, { small: 10_000, large: 100_000 })

    const sent = await reportOf(100_000)
    const value = eventOf(sent[0]).exception.values[0]
    expect(value.value.length).toBeLessThanOrEqual(4000)
    expect(value.stacktrace.frames[0].function.length).toBeLessThanOrEqual(200)
  })

  it("reads a stack in linear time, keeping at most 50 frames", async () => {
    await assertLinearGrowth(async (size) => {
      const slow = new Error("x")
      slow.stack = "@:".repeat(size / 2)
      await setup().reporter.report(slow)
    }, { small: 40_000, large: 400_000 })

    const { sent, reporter } = setup()
    const deep = new Error("y")
    deep.stack = `Error: y\n${"    at f (https://app.example.com/a.js:1:1)\n".repeat(80)}`
    await reporter.report(deep)

    expect(eventOf(sent[0]).exception.values[0].stacktrace.frames.length).toBe(50)
  })
})

describe("sampling and the session cap", () => {
  it("sends nothing at sample rate 0 and everything at 1", async () => {
    const off = setup({ sampleRate: 0, random: () => 0 })
    const on = setup({ sampleRate: 1, random: () => 0.999 })

    expect(await off.reporter.report(new Error("x"))).toBe(false)
    expect(await on.reporter.report(new Error("x"))).toBe(true)
    expect(off.sent).toHaveLength(0)
    expect(on.sent).toHaveLength(1)
  })

  it("keeps an error when the dice roll below the rate and drops it above", async () => {
    const roll = [0.1, 0.9]
    const { sent, reporter } = setup({ sampleRate: 0.5, random: () => roll.shift()! })

    await reporter.report(new Error("kept"))
    await reporter.report(new Error("dropped"))

    expect(sent).toHaveLength(1)
    expect(eventOf(sent[0]).exception.values[0].value).toBe("kept")
  })

  it("stops after the cap", async () => {
    const { sent, reporter } = setup({ maxPerSession: 2 })

    const results = [
      await reporter.report(new Error("1")),
      await reporter.report(new Error("2")),
      await reporter.report(new Error("3")),
    ]

    expect(results).toEqual([true, true, false])
    expect(sent).toHaveLength(2)
  })
})

describe("a cap with a window", () => {
  it("counts again when the window has passed, so a long-running process keeps reporting", async () => {
    let clock = 0
    const { sent, reporter } = setup({ maxPerSession: 2, windowMs: 1000, now: () => clock })

    const first = [
      await reporter.report(new Error("1")),
      await reporter.report(new Error("2")),
      await reporter.report(new Error("3")),
    ]
    clock = 999
    const stillCapped = await reporter.report(new Error("4"))
    clock = 1000
    const later = [await reporter.report(new Error("5")), await reporter.report(new Error("6"))]
    const cappedAgain = await reporter.report(new Error("7"))

    expect(first).toEqual([true, true, false])
    expect(stillCapped).toBe(false)
    expect(later).toEqual([true, true])
    expect(cappedAgain).toBe(false)
    expect(sent).toHaveLength(4)
  })
})

describe("a tracker that is down", () => {
  it("never throws or rejects when fetch fails", async () => {
    const reporter = createErrorReporter({
      dsn: DSN,
      fetch: (() => Promise.reject(new TypeError("Failed to fetch"))) as typeof fetch,
    })

    expect(await reporter.report(new Error("x"))).toBe(false)
  })

  it("never throws when fetch throws at once, and reports false for a 500", async () => {
    const throwing = createErrorReporter({
      dsn: DSN,
      fetch: (() => {
        throw new Error("sync")
      }) as typeof fetch,
    })
    const { reporter } = setup({}, 500)

    expect(await throwing.report(new Error("x"))).toBe(false)
    expect(await reporter.report(new Error("x"))).toBe(false)
  })

  it("gives up on a tracker that never answers once timeoutMs passes", async () => {
    const signals: AbortSignal[] = []
    // Settles only when the reporter aborts it, like a collector that accepts and never answers.
    const hanging = ((_url: string, init: RequestInit) => {
      const signal = init.signal as AbortSignal | undefined
      if (signal) signals.push(signal)
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason))
      })
    }) as unknown as typeof fetch
    const withOption = createErrorReporter({ dsn: DSN, fetch: hanging, timeoutMs: 20 })
    const withDefault = createErrorReporter({ dsn: DSN, fetch: hanging })

    let guard: number | undefined
    const outcome = await Promise.race([
      withOption.report(new Error("x")),
      new Promise((resolve) => guard = setTimeout(() => resolve(`still waiting`), 1_000)),
    ])
    clearTimeout(guard)
    expect(outcome).toBe(false)
    void withDefault.report(new Error("x"))
    expect(signals).toHaveLength(2)
    expect(signals[1].aborted).toBe(false)
    // Settles the default's pending report. Its timer keeps running but holds no process open.
    signals[1].dispatchEvent(new Event("abort"))
  })
})

describe("install", () => {
  it("reports an error event and an unhandled rejection", async () => {
    const { sent, reporter } = setup()
    const target = new EventTarget()
    reporter.install(target)

    target.dispatchEvent(Object.assign(new Event("error"), { error: new Error("from error") }))
    target.dispatchEvent(
      Object.assign(new Event("unhandledrejection"), { reason: new Error("from promise") }),
    )
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(sent.map((s) => eventOf(s).exception.values[0].value).sort()).toEqual([
      "from error",
      "from promise",
    ])
  })
})

describe("scrubUrl", () => {
  it("drops the credentials of an address that does not parse", () => {
    expect(scrubUrl("postgres://user:PASSX@host:port/db")).toBe("postgres://host:port/db")
    expect(scrubUrl("postgres://user:pa/SSX@host/db")).toBe("postgres://host/db")
    expect(scrubUrl("https://user:p#HASHX@host/x")).toBe("https://host/x")
  })

  it("shows nothing of an address whose password holds a slash or a backslash", () => {
    expect(scrubUrl("postgres://app:12/REST@db:5432/app")).toBe("postgres://<REDACTED>")
    expect(scrubUrl("https://u:12\\REST@h/p")).toBe("https://<REDACTED>")
    expect(scrubUrl("postgres://ap/p:12@db/app")).toBe("postgres://<REDACTED>")
  })

  it("keeps an address with an at sign in its path and no colon before it", () => {
    expect(scrubUrl("https://jsr.io/@std/http/1.0.0/server.ts")).toBe(
      "https://jsr.io/@std/http/1.0.0/server.ts",
    )
  })

  it("masks the query and fragment of a relative or malformed address with a marker", () => {
    expect(scrubUrl("/assets/a.js?v=SECRETX")).toBe("/assets/a.js?<REDACTED>")
    expect(scrubUrl("a.js#SECRETX")).toBe("a.js#<REDACTED>")
    expect(scrubUrl("/assets/a.js?v=SECRETX#FRAGX")).toBe("/assets/a.js?<REDACTED>#<REDACTED>")
    expect(scrubUrl("a.js#FRAGX?v=SECRETX")).toBe("a.js#<REDACTED>")
    expect(scrubUrl("postgres://user:PASSX@host:port/db?ssl=1#top")).toBe(
      "postgres://host:port/db?<REDACTED>#<REDACTED>",
    )
    expect(scrubUrl("/a?")).toBe("/a")
    expect(scrubUrl("/a?#d")).toBe("/a#<REDACTED>")
    expect(scrubUrl("/a?b=c#")).toBe("/a?<REDACTED>")
  })

  it("masks the query and fragment of a parsed address with a marker (#1159)", () => {
    expect(scrubUrl("https://example.com/a?b=c")).toBe("https://example.com/a?<REDACTED>")
    expect(scrubUrl("https://example.com/a#d")).toBe("https://example.com/a#<REDACTED>")
    expect(scrubUrl("https://example.com/a?b=c#d")).toBe(
      "https://example.com/a?<REDACTED>#<REDACTED>",
    )
    expect(scrubUrl("https://example.com/a#d?b=c")).toBe("https://example.com/a#<REDACTED>")
    expect(scrubUrl("https://example.com/a?")).toBe("https://example.com/a")
    expect(scrubUrl("https://example.com/a?#d")).toBe("https://example.com/a#<REDACTED>")
    expect(scrubUrl("https://example.com/a?b=c#")).toBe("https://example.com/a?<REDACTED>")
  })

  it("keeps a Vite dev address whose path starts with an at sign after the port", () => {
    expect(scrubUrl("http://localhost:5173/@fs/app/src/main.ts")).toBe(
      "http://localhost:5173/@fs/app/src/main.ts",
    )
    expect(scrubUrl("http://localhost:5173/node_modules/.pnpm/react@18.3.1/index.js")).toBe(
      "http://localhost:5173/node_modules/.pnpm/react@18.3.1/index.js",
    )
  })

  it("keeps the origin and path of an address with a colon and an at sign in its query", () => {
    expect(scrubUrl("https://app.example.com/page?t=12:30&u=bob@x.com")).toBe(
      "https://app.example.com/page?<REDACTED>",
    )
    expect(scrubUrl("http://host/x?a=1:2@b")).toBe("http://host/x?<REDACTED>")
  })

  it("shows nothing of a password with a question mark or an at sign before a slash", () => {
    expect(scrubUrl("https://app:12?REST@db/app")).toBe("https://<REDACTED>")
    expect(scrubUrl("https://app:12@RE/ST@db/app")).toBe("https://<REDACTED>")
  })

  it("shows nothing of a non-web address whose at sign stands in a later segment", () => {
    for (
      const url of [
        "postgres://app:12/x/REST@db/app",
        "postgres://app:12//REST@db/app",
        "postgres://app:12/REST/@db",
        "postgres://app:12/@REST@db",
        "postgres://a/b/c:REST@db",
      ]
    ) expect(scrubUrl(url)).toBe("postgres://<REDACTED>")
  })

  // The price of keeping Vite addresses: the platform reads this as host, port and path.
  it("keeps an https address with a port and an at sign in a later segment", () => {
    expect(scrubUrl("https://app:12/x/REST@db/app")).toBe("https://app:12/x/REST@db/app")
  })

  it("checks colons and slashes in linear time", async () => {
    for (const scheme of ["a", "https"]) {
      const shapes = [
        (size: number) => `${scheme}://${":".repeat(size)}`,
        (size: number) => `${scheme}://x/${":".repeat(size)}`,
        (size: number) => `${scheme}://x:${"/".repeat(size)}`,
        (size: number) => `${scheme}://x:1/${"@".repeat(size)}`,
      ]
      for (const shape of shapes) {
        await assertLinearGrowth((size) => scrubUrl(shape(size)), {
          small: 10_000,
          large: 100_000,
          label: shape(4),
        })
      }
    }
  })
})

describe("scrubText", () => {
  // Every password here is made up. Before the character comes a valid port number, so that the
  // platform reads the text up to a `/`, `?` or `#` as a host and its port (`postgres://app:12`).
  const unsure: [string, string][] = [
    ["a slash", "12/REST"],
    ["a question mark", "12?REST"],
    ["a hash", "12#REST"],
    ["an ampersand", "12&REST"],
    ["an equals sign", "12=REST"],
    ["a comma", "12,REST"],
    ["a semicolon", "12;REST"],
    ["a backslash", "12\\REST"],
    ["a double quote", '12"REST'],
    ["a single quote", "12'REST"],
    ["an opening angle bracket", "12<REST"],
    ["a closing angle bracket", "12>REST"],
    ["an opening parenthesis", "12(REST"],
    ["a closing parenthesis", "12)REST"],
    ["an opening square bracket", "12[REST"],
    ["a closing square bracket", "12]REST"],
    ["an opening brace", "12{REST"],
    ["a closing brace", "12}REST"],
    ["a raw at sign and a slash", "p@ss/W0RD"],
  ]

  for (const [name, password] of unsure) {
    it(`shows nothing of an address whose password holds ${name}`, () => {
      const text = `connect postgres://app:${password}@db.example.com:5432/app failed`

      expect(scrubText(text)).toBe("connect postgres://<REDACTED> failed")
    })
  }

  const leaking: [string, string][] = [
    ["an authorization value after an equals sign", "authorization=Basic abc,REST"],
    ["a password with a space in a URL", "connect postgres://app:pa ssREST@db/app failed"],
    ["a quoted password whose quote never closes", 'password="a REST'],
    ["a single-quoted password whose quote never closes", "password='a REST"],
    ["an address that starts with two slashes", "connect //app:REST@db/app failed"],
    ["an address without a scheme", "connect app:REST@db.example.com:5432/app failed"],
    ["an address whose scheme follows an underscore", "x _postgres://app:REST@db/app"],
    ["an address whose scheme follows a digit", "x 1postgres://app:REST@db/app"],
    ["a password named after an address", "postgres://host,password: REST"],
  ]
  for (const [name, text] of leaking) {
    it(`shows nothing of ${name}`, () => {
      expect(scrubText(text)).not.toContain("REST")
    })
  }

  it("keeps the host of an address without a scheme, and package specifiers", () => {
    expect(scrubText("connect app:REST@db.example.com:5432/app failed")).toBe(
      "connect <REDACTED>@db.example.com:5432/app failed",
    )
    expect(scrubText("cannot load npm:react@18.3.1 or jsr:@std/assert@1.0.0")).toBe(
      "cannot load npm:react@18.3.1 or jsr:@std/assert@1.0.0",
    )
    expect(scrubText("load node:fs@x or write to mailto:bob@example.com")).toBe(
      "load node:fs@x or write to mailto:bob@example.com",
    )
  })

  it("keeps the field name before an address without a scheme", () => {
    expect(scrubText("url=app:REST@db")).toBe("url=<REDACTED>@db")
  })

  for (const [name, space] of [["spaces", " "], ["tabs", "\t"]]) {
    it(`masks an address followed by ${name} in linear time`, async () => {
      await assertLinearGrowth(
        (size) => scrubText(`invalid redirect a://a:${space.repeat(size)}`),
        {
          small: 400,
          large: 4000,
        },
      )
    })
  }

  it("matches the worst shapes with each new pattern in linear time", async () => {
    const inputs = [
      ...`=,;:"'({ \t`.split("").map((c) => (size: number) => c.repeat(size)),
      ...["a:", "a=", "=a:", "a://a: ", "a://a:\t", "_a://", "//a:", " a:/"].map(
        (unit) => (size: number) => unit.repeat(size / unit.length),
      ),
      (size: number) => `a://a:${" ".repeat(size)}`,
    ]
    for (const pattern of [SPACE_IN_PASSWORD, SCHEMELESS_CREDENTIALS]) {
      for (const input of inputs) {
        await assertLinearGrowth((size) => input(size).replace(pattern, ""), {
          small: 10_000,
          large: 100_000,
          label: `${pattern.source} on ${JSON.stringify(input(8))}`,
        })
      }
    }
  })

  it("masks the new shapes, cut to 4,000 characters, in linear time", async () => {
    for (const unit of ["a:", "a://a: ", 'password="', "_a://", "a ", "//a:"]) {
      await assertLinearGrowth((size) => scrubText(unit.repeat(size / unit.length)), {
        small: 10_000,
        large: 100_000,
        label: unit,
      })
    }
  })

  it("masks repeated secret names in linear time", async () => {
    await assertLinearGrowth((size) => scrubText("otp-".repeat(size)), { small: 100, large: 1000 })
  })

  it("masks a secret value whose name holds more than 40 characters before the secret word", () => {
    expect(scrubText(`${"A".repeat(41)}_PASSWORD=hunter2 next`)).toBe(
      `${"A".repeat(41)}_PASSWORD=<REDACTED> next`,
    )
  })

  for (const separator of [",", ";", "&", "}", '"', "'"]) {
    it(`masks an unquoted secret value to the end of its word, past a ${separator}`, () => {
      expect(scrubText(`host=db password=a${separator}REST dbname=app`)).toBe(
        "host=db password=<REDACTED> dbname=app",
      )
    })
  }

  it("masks an unquoted secret value that holds a semicolon, at the end of the text", () => {
    expect(scrubText("PGPASSWORD=a;REST")).toBe("PGPASSWORD=<REDACTED>")
  })

  it("masks a quoted secret value past its escaped quotes, and stops at its closing quote", () => {
    expect(scrubText(String.raw`{"password":"a\"REST"}`)).toBe(`{"password":<REDACTED>}`)
    expect(scrubText(String.raw`{'password':'a\'REST'}`)).toBe(`{'password':<REDACTED>}`)
    expect(scrubText(`{"password":"x","user":"bob"}`)).toBe(`{"password":<REDACTED>,"user":"bob"}`)
  })

  it("masks a plain JSON secret with spaces and keeps sibling fields", () => {
    expect(scrubText(`{"password":"example value","user":"bob"}`)).toBe(
      `{"password":<REDACTED>,"user":"bob"}`,
    )
  })

  it("masks once-, twice- and thrice-escaped JSON secrets and keeps sibling fields", () => {
    const once = JSON.stringify({
      body: JSON.stringify({ password: "example value", user: "bob" }),
    })
    expect(scrubText(once)).toBe(String.raw`{"body":"{\"password\":<REDACTED>,\"user\":\"bob\"}"}`)

    const twice = JSON.stringify({ outer: once })
    expect(scrubText(twice)).toBe(
      String.raw`{"outer":"{\"body\":\"{\\\"password\\\":<REDACTED>,\\\"user\\\":\\\"bob\\\"}\"}"}`,
    )

    const thrice = JSON.stringify({ top: twice })
    expect(scrubText(thrice)).toContain(String.raw`\\\\\\\"password\\\\\\\":<REDACTED>`)
    expect(scrubText(thrice)).toContain(String.raw`\\\\\\\"user\\\\\\\":\\\\\\\"bob\\\\\\\"`)
    expect(scrubText(thrice)).not.toContain("example value")
  })

  it("masks once- and twice-escaped single-quoted secrets and keeps sibling fields", () => {
    expect(scrubText(String.raw`{\'password\':\'example value\',\'user\':\'bob\'}`)).toBe(
      String.raw`{\'password\':<REDACTED>,\'user\':\'bob\'}`,
    )
    expect(
      scrubText(String.raw`{\\\'password\\\':\\\'example value\\\',\\\'user\\\':\\\'bob\\\'}`),
    ).toBe(String.raw`{\\\'password\\\':<REDACTED>,\\\'user\\\':\\\'bob\\\'}`)
  })

  it("masks escaped quotes and trailing backslashes inside nested JSON secret values", () => {
    const onceQuote = JSON.stringify({
      body: JSON.stringify({ password: `a"b`, user: "bob" }),
    })
    expect(scrubText(onceQuote)).toBe(
      String.raw`{"body":"{\"password\":<REDACTED>,\"user\":\"bob\"}"}`,
    )

    const twiceQuote = JSON.stringify({ outer: onceQuote })
    expect(scrubText(twiceQuote)).toBe(
      String.raw`{"outer":"{\"body\":\"{\\\"password\\\":<REDACTED>,\\\"user\\\":\\\"bob\\\"}\"}"}`,
    )

    const onceTrailingSlash = JSON.stringify({
      body: JSON.stringify({ password: `a\\`, user: "bob" }),
    })
    expect(scrubText(onceTrailingSlash)).toBe(
      String.raw`{"body":"{\"password\":<REDACTED>,\"user\":\"bob\"}"}`,
    )
  })

  it("masks twice-escaped JSON secret values containing shorter backslash escapes", () => {
    expect(
      scrubText(
        String.raw`{\"body\":\"{\\\"password\\\":\\\"a\\nb\\\",\\\"user\\\":\\\"bob\\\"}\"}`,
      ),
    ).toBe(String.raw`{\"body\":\"{\\\"password\\\":<REDACTED>,\\\"user\\\":\\\"bob\\\"}\"}`)
    expect(
      scrubText(
        String.raw`{\"body\":\"{\\\"password\\\":\\\"a\nb\\\",\\\"user\\\":\\\"bob\\\"}\"}`,
      ),
    ).toBe(String.raw`{\"body\":\"{\\\"password\\\":<REDACTED>,\\\"user\\\":\\\"bob\\\"}\"}`)
  })

  it("masks an unclosed escaped-quoted secret to the end of its line", () => {
    expect(scrubText(String.raw`\"password\":\"example value`)).toBe(
      String.raw`\"password\":<REDACTED>`,
    )
    expect(scrubText(String.raw`\\\"password\\\":\\\"example value`)).toBe(
      String.raw`\\\"password\\\":<REDACTED>`,
    )
    expect(scrubText(String.raw`\"password\":\"example value` + "\nnext=kept")).toBe(
      String.raw`\"password\":<REDACTED>` + "\nnext=kept",
    )
  })

  it("masks quoted and nested JSON authorization values and keeps sibling fields", () => {
    expect(scrubText(`{"authorization":"Basic abc123","user":"bob"}`)).toBe(
      `{"authorization":<REDACTED>,"user":"bob"}`,
    )

    const once = JSON.stringify({
      body: JSON.stringify({ authorization: "Basic abc123", user: "bob" }),
    })
    expect(scrubText(once)).toBe(
      String.raw`{"body":"{\"authorization\":<REDACTED>,\"user\":\"bob\"}"}`,
    )

    const twice = JSON.stringify({ outer: once })
    expect(scrubText(twice)).toBe(
      String.raw`{"outer":"{\"body\":\"{\\\"authorization\\\":<REDACTED>,` +
        String.raw`\\\"user\\\":\\\"bob\\\"}\"}"}`,
    )
  })

  for (
    const [header, value] of [
      ["proxy-authorization", "Basic abc123"],
      ["cookie", "a=1; b=2"],
      ["set-cookie", "sid=abc; Path=/"],
    ]
  ) {
    it(`masks once- and twice-escaped JSON ${header} values and keeps sibling fields`, () => {
      const once = JSON.stringify({
        body: JSON.stringify({ [header]: value, user: "bob" }),
      })
      expect(scrubText(once)).toBe(
        `{"body":"{\\"${header}\\":<REDACTED>,\\"user\\":\\"bob\\"}"}`,
      )

      const twice = JSON.stringify({ outer: once })
      expect(scrubText(twice)).toBe(
        `{"outer":"{\\"body\\":\\"{\\\\\\"${header}\\\\\\":<REDACTED>,` +
          `\\\\\\"user\\\\\\":\\\\\\"bob\\\\\\"}\\"}"}`,
      )
    })
  }

  it("masks escaped and quoted headers with unquoted values to the end of the line", () => {
    for (
      const [header, value] of [
        ["authorization", "Basic abc123"],
        ["proxy-authorization", "Basic abc123"],
        ["cookie", "a=1; b=2"],
        ["set-cookie", "sid=abc; Path=/"],
      ]
    ) {
      expect(scrubText(`\\"${header}\\": ${value}`)).toBe(`\\"${header}\\": <REDACTED>`)
    }
    expect(scrubText(`"authorization": Basic abc123`)).toBe(`"authorization": <REDACTED>`)
    expect(scrubText(`Authorization: "Basic abc" extra`)).toBe(`Authorization: <REDACTED>`)
  })

  it("masks quoted and escaped-quoted headers separated by a newline from a quoted secret", () => {
    for (
      const [header, value] of [
        ["authorization", "Basic abc123"],
        ["proxy-authorization", "Basic abc123"],
        ["cookie", "a=1; b=2"],
        ["set-cookie", "sid=abc; Path=/"],
      ]
    ) {
      for (const sep of ["\n", "\r\n"]) {
        expect(scrubText(`"${header}":${sep}"${value}"`)).toBe(`"${header}":${sep}<REDACTED>`)
        expect(scrubText(`\\"${header}\\":${sep}\\"${value}\\"`)).toBe(
          `\\"${header}\\":${sep}<REDACTED>`,
        )
      }
    }
    expect(scrubText(String.raw`\"authorization\":` + `\n"next"`)).toBe(
      String.raw`\"authorization\":` + `\n<REDACTED>`,
    )
  })

  it("masks adversarial backslash and escaped-header inputs in linear time", async () => {
    const shapes: [string, (size: number) => string][] = [
      ["backslashes", (size) => "\\".repeat(size)],
      ["escaped quotes", (size) => String.raw`\"`.repeat(size / 2)],
      ["twice-escaped quotes", (size) => String.raw`\\\"`.repeat(Math.floor(size / 4))],
      ["password with backslashes", (size) => String.raw`password=\"` + "\\".repeat(size - 10)],
      [
        "password with 2x escaped backslashes",
        (size) => String.raw`password=\\\"` + "\\".repeat(size - 12),
      ],
      [
        "password with inner escaped quotes",
        (size) => String.raw`password=\"` + String.raw`\\\"`.repeat(Math.floor((size - 10) / 4)),
      ],
      [
        "escaped authorization keys",
        (size) => String.raw`\"authorization\":`.repeat(Math.floor(size / 17)),
      ],
      [
        "escaped authorization with backslashes",
        (size) => String.raw`\"authorization\":` + "\\".repeat(size - 17),
      ],
    ]
    for (const [label, build] of shapes) {
      await assertLinearGrowth((size) => scrubText(build(size)), {
        small: 390,
        large: 3_900,
        label,
      })
    }
  })

  it("shows nothing of an unsure address that follows the name of a secret", () => {
    expect(scrubText("token: postgres://app:12/a,REST@db/app")).toBe("token: <REDACTED>")
    expect(scrubText("auth_url: postgres://app:12/a&REST@db/app")).toBe("auth_url: <REDACTED>")
    expect(scrubText(`"password": "postgres://app:12"REST@db.example.com"`)).toBe(
      `"password": <REDACTED>://<REDACTED>`,
    )
  })

  it("shows nothing of an unsure address in the query of a relative path", () => {
    expect(scrubText(`GET /x?u=postgres://app:12/a"REST@h failed`)).toBe("GET /x?<REDACTED> failed")
  })

  it("leaves a visible marker when masking a query or fragment (#1159)", () => {
    expect(scrubText(`mountAt("/notes?sort=title&dir=desc")`)).toBe(
      `mountAt("/notes?<REDACTED>")`,
    )
    expect(scrubText(`mountAt("/cb#section-2")`)).toBe(`mountAt("/cb#<REDACTED>")`)
    expect(scrubText(`mountAt("/notes?sort=title#top")`)).toBe(
      `mountAt("/notes?<REDACTED>#<REDACTED>")`,
    )
    expect(scrubText(`mountAt("/cb#top?sort=title")`)).toBe(`mountAt("/cb#<REDACTED>")`)
    expect(scrubText("GET /reset?token=SECRET")).toBe("GET /reset?<REDACTED>")
    expect(scrubText("GET /cb#access_token=SECRET")).toBe("GET /cb#<REDACTED>")
    expect(scrubText("GET /login?next=/notes?page=2#top")).toBe(
      "GET /login?<REDACTED>#<REDACTED>",
    )
    expect(scrubText("GET /login?next=/notes?secret=123#top")).toBe("GET /login?<REDACTED>")
    expect(scrubText("see https://example.com/a?b=c#d")).toBe(
      "see https://example.com/a?<REDACTED>#<REDACTED>",
    )
    expect(scrubText("see https://example.com/a?b=c: password=SECRET")).toBe(
      "see https://example.com/a?<REDACTED>: password=<REDACTED>",
    )
    expect(scrubText("Is it /notes?")).toBe("Is it /notes?")
  })

  it("shows nothing of the address in the issue, with a slash in its password", () => {
    expect(scrubText("postgres://app:12/rest@db.example.com:5432/app")).toBe(
      "postgres://<REDACTED>",
    )
  })

  // In an `https` address the platform reads a backslash as a slash.
  it("shows nothing of an https address whose password holds a backslash", () => {
    expect(scrubText("connect https://app:12\\REST@db.example.com/app failed")).toBe(
      "connect https://<REDACTED> failed",
    )
  })

  const hosts: [string, string][] = [
    ["ends its word", "db"],
    ["has a path", "db/app"],
    ["has a query", "db?ssl=1"],
    ["has a fragment", "db#main"],
    ["has a port", "db:5432"],
    ["has a port and a path", "db:5432/app"],
    ["is an IPv6 address", "[::FFFF:10.0.0.1]:5432/app"],
    ["is not in ASCII", "бд.example.com/app"],
    ["holds a hyphen, an underscore, a tilde and an encoded character", "my-db_1~a%2Db/app"],
    ["is followed by a comma", "db,"],
    ["is followed by a semicolon", "db;"],
    ["is followed by a colon", "db:"],
    ["is followed by a full stop", "db."],
    ["is followed by a double quote", 'db"'],
    ["is followed by a single quote", "db'"],
    ["is followed by a tag", "db<br>"],
    ["is followed by a closing angle bracket", "db>"],
    ["is followed by a closing parenthesis", "db)"],
    ["is followed by a closing square bracket", "db]"],
    ["is followed by a closing brace", "db}"],
    ["is followed by an ampersand", "db&retries=3"],
    ["is followed by an exclamation mark", "db!"],
    ["is followed by an opening parenthesis", "db(primary)"],
    ["is followed by a vertical bar", "db|replica"],
    ["has a port and is followed by a colon", "db:5432:"],
    ["has a port and is followed by a full stop", "db:5432."],
  ]

  for (const [name, host] of hosts) {
    it(`shows nothing of a password with a slash when the host ${name}`, () => {
      expect(scrubText(`connect postgres://app:12/REST@${host} failed`)).toBe(
        "connect postgres://<REDACTED> failed",
      )
    })
  }

  const clean: [string, string][] = [
    ["a colon", "12:REST"],
    ["an encoded at sign", "12%40REST"],
    ["a raw at sign", "p@ssW0RD"],
  ]

  for (const [name, password] of clean) {
    it(`drops a password that holds ${name} and keeps the rest of the address`, () => {
      const text = `connect postgres://app:${password}@db.example.com:5432/app failed`

      expect(scrubText(text)).toBe("connect postgres://db.example.com:5432/app failed")
    })
  }

  it("leaves a URL without credentials as it was", () => {
    const text = "connect postgres://db.example.com:5432/app and https://example.com/a/b failed"

    expect(scrubText(text)).toBe(text)
  })

  it("leaves a URL as it was when e-mail addresses stand in other words", () => {
    const text = "mail a@example.com about https://example.com/a/b, then b@example.com"

    expect(scrubText(text)).toBe(text)
  })

  it("leaves a URL as it was when the only at sign of its word comes before it", () => {
    const text = "from=a@example.com&url=https://app.example.com/x"

    expect(scrubText(text)).toBe(text)
  })

  it("keeps the other words around an address it masks", () => {
    expect(scrubText("a@example.com saw redis://:12/REST@cache:6379/0, then b@example.com")).toBe(
      "a@example.com saw redis://<REDACTED> then b@example.com",
    )
  })

  it("shows nothing of a password with a slash when an e-mail address comes first in its word", () => {
    const text = "owner=ops@corp.example,dsn=postgres://app:12/REST@db.example.com:5432/app"

    expect(scrubText(text)).toBe("owner=ops@corp.example,dsn=postgres://<REDACTED>")
  })

  it("shows nothing of a password with a slash when the query holds an at sign too", () => {
    const text = "postgres://app:12/REST@db.example.com:5432/app?sslkey=a@b&code=77"

    expect(scrubText(text)).toBe("postgres://<REDACTED>")
  })

  it("shows nothing of a password with a question mark when a comma follows the host", () => {
    expect(scrubText("postgres://app:12?REST@db, retrying")).toBe("postgres://<REDACTED> retrying")
  })

  // The field after the address holds an `@`, so the platform reads the text before it as the
  // address's credentials and the rest of the field's value as its host.
  it("shows nothing of a secret field that follows an address in a JSON body", () => {
    expect(scrubText('{"url":"https://db.example.com/","password":"p@ssw0rd"}')).toBe(
      '{"url":"https://<REDACTED>',
    )
    expect(
      scrubText(
        '{"callbackUrl":"https://app.example.com/cb","user":"app","password":"S3cr@tTAIL"}',
      ),
    ).toBe('{"callbackUrl":"https://<REDACTED>')
    expect(scrubText('{"host":"https://api.example.com","api_key":"ab@cdEFG"}')).toBe(
      '{"host":"https://<REDACTED>',
    )
  })

  for (const separator of ["&", ";", ","]) {
    it(`shows nothing of a password field that follows an address after "${separator}"`, () => {
      expect(scrubText(`url=https://a.example/x${separator}password=p@ssTAIL`)).toBe(
        "url=https://<REDACTED>",
      )
      expect(scrubText(`url=https://a.example${separator}password=p@ssTAIL`)).toBe(
        "url=https://<REDACTED>",
      )
    })
  }

  it("shows nothing of a key that follows an address in braces", () => {
    expect(scrubText("{host:https://api.example.com}{api_key:ab@cdEFG}")).toBe(
      "{host:https://<REDACTED>",
    )
  })

  // One character alone stands between the host and a value that holds an `@`.
  for (const separator of ["&", "=", ",", ";", "(", "[", "]", "{", "}"]) {
    it(`shows nothing of a value with an at sign that follows a host after "${separator}"`, () => {
      expect(scrubText(`see https://a.example${separator}ab@cdEFG now`)).toBe(
        "see https://<REDACTED> now",
      )
    })
  }

  // The mask comes after the secret names and `Bearer` values are masked: the name of the secret sits in the masked text, and
  // its value in the next word.
  it("masks a secret whose name sits in the text that an address mask covers", () => {
    expect(scrubText("see https://a.example/x@b.example/password: VALUE")).toBe(
      "see https://<REDACTED> <REDACTED>",
    )
    expect(
      scrubText('connect postgres://app:12/REST@db.example.com,"password": "p@ssTAIL" failed'),
    ).toBe("connect postgres://<REDACTED> <REDACTED> failed")
    expect(scrubText("GET https://a.example/x@h.example/,Bearer abc123def failed")).toBe(
      "GET https://<REDACTED> <REDACTED> failed",
    )
  })

  // An e-mail address in a link reads like the end of a password, so nothing of the link is kept.
  const links: [string, string][] = [
    ["a query that holds an at sign before a code", "/reset?email=user@example.com&code=123456"],
    ["a fragment that holds an at sign before a code", "/reset#email=user@example.com&code=123456"],
    [
      "a query with an encoded parameter that holds an at sign before a code",
      "/reset?email=user@example.com&next=%2Fhome&code=123456",
    ],
    ["a query that ends in an e-mail address", "/reset?code=123456&email=user@example.com"],
    [
      "no path and a query that holds an at sign before a code",
      "?email=user@example.com&code=123456",
    ],
  ]

  for (const [name, link] of links) {
    it(`shows nothing of a link with ${name}`, () => {
      expect(scrubText(`GET https://app.example.com${link} failed`)).toBe(
        "GET https://<REDACTED> failed",
      )
    })
  }

  it("shows nothing of a reset code when its link shares a word with another address", () => {
    expect(
      scrubText(
        '{"a":"https://a.example/x","link":"https://b.example/reset?email=u@e.com&code=123456"}',
      ),
    ).toBe('{"a":"https://<REDACTED>')
    expect(
      scrubText(
        'config: {"a":"https://a.example/x","link":"https://b.example/reset?email=u@e.com&code=123456"}',
      ),
    ).toBe('config: {"a":"https://<REDACTED>')
    expect(
      scrubText(
        '<a href="https://a.example/reset?email=u@e.com&code=123456">https://a.example/reset?email=u@e.com&code=123456</a>',
      ),
    ).toBe('<a href="https://<REDACTED>')
    expect(scrubText('["https://a.example/x","/reset?email=u@e.com&code=123456"]')).toBe(
      '["https://<REDACTED>',
    )
  })

  // Either a password with a slash and a question mark, or a query with an at sign in it: the two
  // cannot be told apart, so nothing of the address is kept.
  it("masks the whole address when an at sign stands in its query", () => {
    expect(scrubText("connect postgres://app:12/RE?ST@db.example.com:5432/app failed")).toBe(
      "connect postgres://<REDACTED> failed",
    )
    expect(scrubText("https://app.example.com?next=a@b.example/SECRET")).toBe("https://<REDACTED>")
  })

  it("masks the whole address when a secret path segment holds an at sign", () => {
    expect(scrubText("https://app.example.com/invite/abc@def", ["invite"])).toBe(
      "https://<REDACTED>",
    )
    expect(scrubText("(https://a.example/x)(https://b.example/invite/abc@def)", ["invite"])).toBe(
      "(https://<REDACTED>",
    )
  })

  // The price of the rule: such an address reads like one with a slash in its password.
  it("masks the whole address of a module with an at sign after a slash", () => {
    expect(scrubText("import https://jsr.io/@std/expect/1.0.0/mod.ts failed")).toBe(
      "import https://<REDACTED> failed",
    )
  })

  it("keeps a regular expression whose slash and question mark look like a path's query", () => {
    // The source line `/\\/${name.replace(/[.*+?^${}()|[\]\\/]/g, `\\$&`)}$/` in backticks.
    const line = "`/\\\\/${name.replace(/[.*+?^${}()|[\\]\\\\/]/g, `\\\\$&`)}$/`"
    expect(scrubText(line)).toBe(line)
  })

  // What follows the `?` or `#` decides: only a space, the end or regular-expression syntax
  // keeps it.
  const queries: [string, string, string][] = [
    ["a letter", "GET /reset?code=x", "GET /reset?<REDACTED>"],
    ["a letter after a hash", "GET /cb#state=x", "GET /cb#<REDACTED>"],
    ["a digit", "GET /a?1=x", "GET /a?<REDACTED>"],
    ["a percent sign", "GET /a?%41=x", "GET /a?<REDACTED>"],
    ["an ampersand", "GET /a?&page=x", "GET /a?<REDACTED>"],
    ["an equals sign", "GET /a?=x", "GET /a?<REDACTED>"],
    ["a slash: a hash route", "GET /#/reset?code=x", "GET /#<REDACTED>"],
    ["an exclamation mark: a hash route", "GET /app#!/verify?code=x", "GET /app#<REDACTED>"],
    ["a bracket", "GET /a?[0]=x", "GET /a?<REDACTED>"],
    ["a non-ASCII letter", "GET /a?é=x", "GET /a?<REDACTED>"],
    ["a caret", "/[.*+?^x", "/[.*+?^x"],
    ["a dollar sign and a letter: an OData query", "GET /me?$select=id", "GET /me?<REDACTED>"],
    ["a dollar sign and a letter after a hash", "GET /a?b=1#$x", "GET /a?<REDACTED>#<REDACTED>"],
    ["a dollar sign", "/a?$/", "/a?$/"],
    ["a dollar sign and a brace", "`/a?${b}`", "`/a?${b}`"],
    ["an opening parenthesis", "/a?(x", "/a?(x"],
    ["an opening parenthesis after a hash", "/a#(x", "/a#(x"],
    ["an opening parenthesis after a query's hash", "GET /a?b=1#(x", "GET /a?<REDACTED>#(x"],
    ["an opening brace", "/a?{x", "/a?{x"],
    ["a space", "GET /a? now", "GET /a? now"],
    ["the end of the text", "/a?", "/a?"],
  ]

  for (const [name, text, scrubbed] of queries) {
    const verb = scrubbed === text ? `keeps` : `masks`
    it(`${verb} a path's question mark or hash before ${name}`, () => {
      expect(scrubText(text)).toBe(scrubbed)
    })
  }

  // The name of a secret masks these first; the query goes all the same.
  it("masks a path's query or fragment that names a secret", () => {
    expect(scrubText("GET /cb#access_token=x")).toBe("GET /cb#<REDACTED>")
    expect(scrubText("GET /a?&token=x")).toBe("GET /a?<REDACTED>")
  })
})

describe("scrubText on generated messages", () => {
  /** Path names whose next segment is a secret in the generated messages. */
  const REDACT_AFTER = ["invite"]
  /** One word per secret position, in lower case: the platform lower-cases a host name. */
  const MARKERS = [
    "40917",
    "zqpwhead",
    "zqpwtail",
    "zqpwplain",
    "zqinva",
    "zqinvb",
    "zqcode",
    "zqmail",
    "zqdom",
    "zqtoken",
    "zqfa",
    "zqfb",
  ]
  const SCHEMES = ["postgres://", "https://"]
  /** What a password may hold without being encoded. */
  const IN_PASSWORD = [
    "/",
    "?",
    "#",
    "&",
    "=",
    ",",
    ";",
    "@",
    " ",
    ":",
    "%40",
    "\\",
    "(",
    ")",
    "[",
    '"',
    "'",
    "<",
  ]
  const CREDENTIALS = [
    "",
    "app:zqpwplain@",
    // Digits first: before a `/`, `?` or `#` the platform reads `app:40917` as a host and its port.
    ...IN_PASSWORD.map((c) => `app:40917${c}zqpwtail@`),
    ...["/", "?", "#"].map((c) => `app:zqpwhead${c}zqpwtail@`),
  ]
  const HOSTS = ["db.example.com", "db.example.com:5432"]
  const PATHS = ["", "/app", "/invite/zqinva@zqinvb"]
  const QUERIES = [
    "",
    "?email=zqmail@zqdom.example&code=zqcode",
    "?code=zqcode&email=zqmail@zqdom.example",
    "?token=zqtoken",
    "#email=zqmail@zqdom.example&code=zqcode",
  ]
  /** A field after the address, as in a logged body, a form or a `key: value` line. */
  const FOLLOWING = [
    "",
    ',"password":"zqfa@zqfb"',
    ',"password": "zqfa@zqfb"',
    "&password=zqfa@zqfb",
    ", password: zqfa@zqfb",
    "&retries=3",
  ]
  const AROUND = [
    ["", ""],
    ['"', '"'],
    ["'", "'"],
    ["(", ")"],
    ["[", "]"],
    ["<", ">"],
    ['{"url":"', '"'],
    ["{url:", "}"],
    ["", ":"],
  ]
  /** What may stand between two addresses. */
  const BETWEEN = [" ", "\n", " and ", ",", ";", "&", "=", "|", '","', ")(", "][", "><"]
  /** The addresses put side by side, each with each. */
  const PAIRED = [
    "postgres://db.example.com",
    "postgres://app:zqpwplain@db.example.com:5432/app",
    "postgres://app:40917/zqpwtail@db.example.com:5432/app",
    "postgres://app:40917?zqpwtail@db.example.com",
    'https://app:40917"zqpwtail@db.example.com/app',
    "https://db.example.com/reset?email=zqmail@zqdom.example&code=zqcode",
    "https://db.example.com/invite/zqinva@zqinvb",
    "https://db.example.com:5432/app?token=zqtoken",
  ]

  /** Every generated message: each address alone, in each surrounding, and each pair. */
  function generatedMessages(): string[] {
    const messages: string[] = []
    for (const scheme of SCHEMES) {
      for (const credentials of CREDENTIALS) {
        const start = `${scheme}${credentials}`
        for (const host of HOSTS) {
          for (const path of PATHS) {
            for (const query of QUERIES) {
              messages.push(`connect ${start}${host}${path}${query} failed`)
            }
          }
        }
        const tails = [HOSTS[0], `${HOSTS[1]}${PATHS[1]}`, `${HOSTS[0]}${PATHS[2]}${QUERIES[1]}`]
        for (const tail of tails) {
          for (const following of FOLLOWING) {
            for (const [open, close] of AROUND) {
              messages.push(`connect ${open}${start}${tail}${close}${following} failed`)
            }
          }
        }
      }
    }
    for (const first of PAIRED) {
      for (const second of PAIRED) {
        for (const between of BETWEEN) messages.push(`${first}${between}${second}`)
      }
    }
    return messages
  }

  /**
   * The shapes in which a marker is shown, on `main` as well as here. `shape` is matched against
   * the message, and `shows` lists the markers that message may show. None is left: a space in the
   * password, the last one, is masked since #982.
   */
  const STILL_SHOWN: { why: string; shape: RegExp; shows: string[] }[] = []

  it("shows no marker of a secret position, but in the shapes listed as still shown", () => {
    const messages = generatedMessages()
    const shown: string[] = []
    const used = new Set<string>()
    for (const message of messages) {
      const output = scrubText(message, REDACT_AFTER).toLowerCase()
      for (const marker of MARKERS) {
        if (!message.includes(marker) || !output.includes(marker)) continue
        const known = STILL_SHOWN.find((s) => s.shape.test(message) && s.shows.includes(marker))
        if (known) used.add(known.why)
        else shown.push(`${marker} in ${JSON.stringify(output)} from ${JSON.stringify(message)}`)
      }
    }

    expect(messages.length).toBe(9600)
    expect({ count: shown.length, first: shown.slice(0, 5) }).toEqual({ count: 0, first: [] })
    expect(STILL_SHOWN.filter((s) => !used.has(s.why)).map((s) => s.why)).toEqual([])
  })
})

// Every secret below is made up; each holds "S3CR" so a test can look for any part left.
describe("secrets known by their shape", () => {
  // Prefix and rest are joined at run time, so no whole token stands in the source for a secret
  // scanner to refuse.
  /** `n` token characters, letters and digits only, starting with "S3CR". */
  const rest = (n: number) => `S3CR${"a0".repeat(n)}`.slice(0, n)
  const tokens: [string, string, string][] = [
    ["a GitHub token", "ghp_", rest(36)],
    ["a GitHub fine-grained token", "github_pat_", `${rest(22)}_${rest(59)}`],
    ["a GitLab token", "glpat-", rest(20)],
    ["an Anthropic key", "sk-", `ant-api03-${rest(60)}`],
    ["an OpenAI key", "sk-", rest(48)],
    ["an OpenAI project key", "sk-proj-", rest(60)],
    ["a Stripe live key", "sk_live_", rest(24)],
    ["a Slack token", "xoxb-", "123-S3CRabcdef"],
    ["an npm token", "npm_", rest(36)],
    ["an AWS access key id", "AKIA", "S3CRABCDEFGHIJKL"],
    ["an age secret key", "AGE-SECRET-KEY-1", "S3CRQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ"],
  ]
  for (const [name, prefix, rest] of tokens) {
    const token = prefix + rest
    it(`masks ${name} in free text`, () => {
      expect(scrubText(`failed with ${token} here`)).toBe(`failed with <REDACTED> here`)
    })
  }

  it("masks a Stripe key behind a bare key= and an npm token after _authToken", () => {
    expect(scrubText(`key=${"sk_live_"}${rest(24)}`)).not.toContain("S3CR")
    expect(scrubText(`npm config set //registry.npmjs.org/:_authToken ${"npm_"}${rest(36)}`))
      .not.toContain("S3CR")
  })

  it("masks a PEM private key block to its end line, and one cut short to the end", () => {
    const kind = "OPENSSH PRIVATE"
    const pem = `-----BEGIN ${kind} KEY-----\nS3CRabc\nS3CRdef\n-----END ${kind} KEY-----`
    expect(scrubText(`echo '${pem}' > k`)).toBe(`echo '<REDACTED>' > k`)
    expect(scrubText(`x -----BEGIN ${"RSA PRIVATE"} KEY-----\nS3CRabc`)).toBe("x <REDACTED>")
  })

  it("masks a PGP private key block to its end line", () => {
    const kind = "PGP PRIVATE"
    const block =
      `-----BEGIN ${kind} KEY BLOCK-----\n\nS3CRabc\n=S3CR\n-----END ${kind} KEY BLOCK-----`
    expect(scrubText(`echo '${block}' > k`)).toBe(`echo '<REDACTED>' > k`)
  })

  it("masks a PEM key whose end line adds BLOCK to the end of the text", () => {
    const kind = "RSA PRIVATE"
    const pem = `-----BEGIN ${kind} KEY-----\nS3CRabc\n-----END ${kind} KEY BLOCK-----\nS3CRdef`
    expect(scrubText(`x ${pem}`)).toBe("x <REDACTED>")
  })

  it("keeps words that only look like a prefix", () => {
    const text = "task-runner ask_live_x ghp_short sk-learn AKIA"
    expect(scrubText(text)).toBe(text)
  })

  it("keeps identifiers and paths that start like a token", () => {
    const text = [
      "missing npm_config_user_agent in env",
      "module ghs_internal_helper_module_v2 failed",
      "failed: sk-learn-classifier-model not found",
      "ENOENT: open /tmp/npm_cache_directory_abcdefghij/x",
      `${"AKIA"}${"A".repeat(18)} is not a valid id`,
    ].join("\n")
    expect(scrubText(text)).toBe(text)
  })

  it("drops a short word the 4,000-character cut splits, and keeps a long one", () => {
    const padded = `${" ".repeat(3990)}${"ghp_"}${rest(36)}`
    expect(scrubText(padded)).not.toContain("ghp_")
    expect(scrubText("a-".repeat(50_000))).toHaveLength(4000)
  })
})

describe("scrubCommand", () => {
  for (
    const literal of [
      "/^## Tasks/",
      "`https://example.com`",
      "sessions === null",
      "https://${DOMAIN}",
    ]
  ) {
    it("keeps " + literal + " in source text (#1740)", () => {
      const command = ("const value = " + literal + " ").repeat(2)
      expect(scrubCommand(command)).toBe(command)
    })
  }

  it("masks password values starting with equals beside a comparison (#1740)", () => {
    expect(scrubCommand("password=sample password==sample password===sample sessions === null"))
      .toBe("password=<REDACTED> password=<REDACTED> password=<REDACTED> sessions === null")
  })

  it("drops credentials and masks both URL suffixes beside literals (#1740)", () => {
    expect(scrubCommand("/^## Tasks/ https://u:sample@example.com/p?q=sample#sample"))
      .toBe("/^## Tasks/ https://example.com/p?<REDACTED>#<REDACTED>")
    expect(scrubCommand("https://${DOMAIN}?q=sample#sample")).toBe(
      "https://${domain}/?<REDACTED>#<REDACTED>",
    )
  })

  it("masks ambiguous assignments, queries and fragments near source syntax (#1740)", () => {
    expect(scrubCommand("/^?sample## Tasks/")).toBe("/^?<REDACTED>#<REDACTED> Tasks/")
    expect(scrubCommand("password ===sample null")).toBe("password =<REDACTED> null")
    expect(scrubCommand("/^## Tasks")).toBe("/^#<REDACTED> Tasks")
    expect(scrubCommand("`https://example.com?q=sample#sample`")).toBe(
      "`https://example.com/?<REDACTED>#<REDACTED>",
    )
  })

  for (
    const path of [
      '"https://example.com/a b?code=sample"',
      "'https://example.com/a b?code=sample'",
      '"https://example.com/a b#sample"',
      "https://example.com/a\\ b?code=sample",
      "https://example.com/a\\ b\\ c#sample",
      '{"url":"https://example.com/a b?code=sample","keep":1}',
      '"https://example.com",a?code=sample',
      '"https://example.com"]a?code=sample',
      '"https://example.com/a b"',
      "https://example.com/a\\ b",
    ]
  ) {
    it("keeps the path and masks any URL suffix in " + path + " (#1713)", () => {
      const command = "curl " + path + " -I"
      expect(scrubCommand(command)).toBe(command.replace(/(?:code=)?sample/, "<REDACTED>"))
    })
  }

  it("ends a bare URL at unescaped whitespace (#1713)", () => {
    const command = "curl https://example.com/a b?code=sample -I"
    expect(scrubCommand(command)).toBe(command)
  })

  it("masks a query after a space in an unfinished quote (#1713)", () => {
    expect(scrubCommand('curl "https://example.com/a b?code=sample')).toBe(
      'curl "https://example.com/a b?<REDACTED>',
    )
  })

  const payload = String.raw`curl -d "{\"url\":\"https://example.com/p\",\"n\":1}"`
  for (
    const [name, command, expected] of [
      [
        "escaped JSON before a header and password",
        `${payload} -H "Referer: https://example.com/p?x=1" --password "two words" -I`,
        `${payload} -H "Referer: https://example.com/p?<REDACTED>" --password <REDACTED> -I`,
      ],
      [
        "escaped quotes inside ssh",
        'ssh host "curl -s \\"https://example.com/p?x=1\\"" && echo next',
        'ssh host "curl -s \\"https://example.com/p?<REDACTED>\\"" && echo next',
      ],
      [
        "a comment before a header and password",
        '# don\'t\ncurl -H "Referer: https://example.com/p?x=1" --password "two words"',
        '# don\'t\ncurl -H "Referer: https://example.com/p?<REDACTED>" --password <REDACTED>',
      ],
      [
        "a JSON key",
        "'{\"https://example.com/p?x=1\":42}'",
        "'{\"https://example.com/p?<REDACTED>\":42}'",
      ],
      [
        "a closing backtick",
        "`curl 'https://example.com/p?x=1'`",
        "`curl 'https://example.com/p?<REDACTED>'`",
      ],
    ]
  ) {
    it(`preserves command structure around ${name} (#1707)`, () => {
      expect(scrubCommand(command)).toBe(expected)
    })
  }

  for (const quote of ["'", '"']) {
    const origin = `${quote}https://example.com${quote}`
    for (
      const [suffix, masked] of [
        ["?code=sample", "?<REDACTED>"],
        ["#sample", "#<REDACTED>"],
        ["?code=sample#part", "?<REDACTED>#<REDACTED>"],
        ['?code="two words"\\&code=again#part', "?<REDACTED>#<REDACTED>"],
        ["?token=sample", "?<REDACTED>"],
        ["?code=<REDACTED>", "?<REDACTED>"],
        ["?#part", "#<REDACTED>"],
        ["?", "?"],
        ["#", "#"],
      ]
    ) {
      it(`masks ${origin}${suffix} and keeps the next argument (#1707)`, () => {
        expect(scrubCommand(`curl ${origin}${suffix} -I`)).toBe(`curl ${origin}${masked} -I`)
      })
    }

    it(`keeps separate suffixes and non-URLs beside ${origin} (#1707)`, () => {
      const command = `echo ${origin} ?code=sample #part ${quote}file${quote}?code=sample`
      expect(scrubCommand(command)).toBe(command)
      expect(scrubText(`${origin}?code=sample`)).toBe(
        `${quote}https://example.com/${quote}?code=sample`,
      )
    })
  }

  for (
    const [input, masked] of [
      ['"https://example.com"?a=one&code=private&&echo', '"https://example.com"?<REDACTED>&&echo'],
      ['"https://example.com""?code=private"', '"https://example.com"?<REDACTED>'],
      ['https://example.com"?code=private"', "https://example.com/?<REDACTED>"],
      ['"https://example.com?code="private', '"https://example.com/?<REDACTED>"'],
      ['"https://example.com/a b"?code=private', '"https://example.com/a b"?<REDACTED>'],
      [
        "curl '--url=https://example.com'#priv -I",
        "curl '--url=https://example.com/'#<REDACTED> -I",
      ],
      [
        'curl -H "Referer: https://example.com"?code=priv -I https://example.com',
        'curl -H "Referer: https://example.com/"?<REDACTED> -I https://example.com/',
      ],
      [
        '{"url":"https://example.com/p?x=1","name":"bob"}',
        '{"url":"https://example.com/p?<REDACTED>","name":"bob"}',
      ],
      [
        'fetch("https://example.com/p?x=1", opts)',
        'fetch("https://example.com/p?<REDACTED>", opts)',
      ],
      ["['https://example.com/p?x=1','bob']", "['https://example.com/p?<REDACTED>','bob']"],
      ['"https://example.com"\\?code=priv', '"https://example.com"?<REDACTED>'],
      ['"https://example.com"\\#priv', '"https://example.com"#<REDACTED>'],
      ['"https://example.com"?x=1"&code=priv"', '"https://example.com"?<REDACTED>'],
      ['"https://example.com?x=1""&code=priv"', '"https://example.com/?<REDACTED>"'],
      ['"https://example.com":8080?x=1', '"https://example.com":8080?<REDACTED>'],
      ['"https://example.com/"p?code=priv', '"https://example.com/"p?<REDACTED>'],
      ['"https://example.com""?"', '"https://example.com""?"'],
      [
        '{"url":"https://example.com","next":"https://example.com/p?x=1"}',
        '{"url":"https://example.com","next":"https://example.com/p?<REDACTED>"}',
      ],
      ['"https://example.com/""a b"?code=priv', '"https://example.com/""a b"?<REDACTED>'],
      ['https://example.com/p?code="priv"', "https://example.com/p?<REDACTED>"],
      [
        `bash -c "curl 'https://example.com'?code=private" && echo`,
        `bash -c "curl 'https://example.com'?<REDACTED>" && echo`,
      ],
    ]
  ) {
    it(`masks the whole query in ${input} and keeps the next word (#1707)`, () => {
      expect(scrubCommand(`${input} next`)).toBe(`${masked} next`)
    })
  }

  it("masks the URL after a header in a shell group (#1707)", () => {
    expect(scrubCommand('{ curl -H Accept: "https://example.com":8080?code=sample -I; }')).toBe(
      '{ curl -H Accept: "https://example.com":8080?<REDACTED> -I; }',
    )
  })

  for (const prefix of ["curl -H Accept:", "echo a,", "echo [{x:1}],", "call(x):"]) {
    it(`masks attached URL values after ${prefix} (#1707)`, () => {
      for (const quote of ["'", '"']) {
        const origin = `${prefix} ${quote}https://example.com`
        for (
          const [suffix, expected] of [
            [`${quote}:8080?code=sample`, `${quote}:8080?<REDACTED>`],
            [`${quote}:8080#sample`, `${quote}:8080#<REDACTED>`],
            [`/p?code=one${quote},two`, `/p?<REDACTED>${quote}`],
            [`/p#one${quote}:two`, `/p#<REDACTED>${quote}`],
          ]
        ) {
          expect(scrubCommand(`${origin}${suffix} -I`)).toBe(`${origin}${expected} -I`)
        }
      }
    })
  }

  for (
    const input of [
      '{"a":1, "https://example.com/p?x=1": [ "https://example.com/p?x=1",2]}',
      'call(x, [1, "https://example.com/p?x=1"], "https://example.com/p?x=1", opts)',
      'call(\n  {"url":\n    "https://example.com/p?x=1"},\n  "https://example.com/p?x=1", opts)',
      'curl -d \'{"nested": { "url": "https://example.com/p?x=1","n":1}}\' -I',
      'curl -d \'{\n  "url":"https://example.com/p?x=1"}\' -I',
      'curl -d \'{\n  "url":"https://example.com/p?x=1","n":1\n}\' -I',
      'curl -d \'{"n":"]","url":"https://example.com/p?x=1","ok":1}\' -I',
      String.raw`curl -d "{\"s\":\"[\",\"url\": \"https://example.com/p?x=1\",\"n\":1}" -I`,
    ]
  ) {
    it(`preserves nested delimiters in ${input} (#1707)`, () => {
      expect(scrubCommand(input)).toBe(input.replaceAll("x=1", "<REDACTED>"))
    })
  }

  for (const mark of [",", ":", "]", "}"]) {
    it(`masks a URL continuation after ${mark} in a shell word (#1707)`, () => {
      expect(scrubCommand(`curl "https://example.com/p?code=one"${mark}two -I`)).toBe(
        'curl "https://example.com/p?<REDACTED>" -I',
      )
      expect(scrubCommand(`curl "https://example.com/p#one"${mark}two?code=sample -I`)).toBe(
        'curl "https://example.com/p#<REDACTED>" -I',
      )
    })

    it(`keeps ${mark} before a path and masks its query in a shell word (#1707)`, () => {
      expect(scrubCommand(`curl "https://example.com"${mark}/p?code=sample#part -I`)).toBe(
        `curl "https://example.com"${mark}/p?<REDACTED>#<REDACTED> -I`,
      )
    })
  }

  it("keeps a separately quoted path before its query (#1707)", () => {
    expect(scrubCommand(`curl "https://example.com"'/p?code=sample' -I`)).toBe(
      `curl "https://example.com"'/p'?<REDACTED> -I`,
    )
  })

  it("keeps the closing brace after a masked JSON value (#1707)", () => {
    expect(scrubCommand('{"url": "https://example.com/p?x=1"}')).toBe(
      '{"url": "https://example.com/p?<REDACTED>"}',
    )
  })

  it("masks a quoted suffix cut before its closing quote (#1707)", () => {
    expect(scrubCommand('"https://example.com"?code=\'unfinished -I')).toBe(
      '"https://example.com"?<REDACTED>',
    )
  })

  it("masks a fragment after a quoted URL with a masked query (#1707)", () => {
    expect(scrubCommand('"https://example.com/a?code=one"#two')).toBe(
      '"https://example.com/a?<REDACTED>"#<REDACTED>',
    )
  })

  it("masks suffixes on quoted paths on both sides of a shell separator (#1707)", () => {
    expect(scrubCommand('curl "https://example.com/a"?code=one;curl "https://example.com"#two'))
      .toBe(
        'curl "https://example.com/a"?<REDACTED>;curl "https://example.com"#<REDACTED>',
      )
  })

  for (
    const [name, command] of [
      ["a glob character class", "85:const GLOB = /[*?[]/"],
      ["a smaller glob character class", "const glob = /[?[]/"],
      ["a noncapturing group", "/\\b(?:email|url|current-password|new-password)\\b/"],
      ["a quoted origin", '6:    "url": "https://app.example.com",'],
      ["an explicit slash", "curl 'https://example.com/'"],
      ["empty input", ""],
      ["repeated literals", "/[*?[]/ /\\b(?:a|b)\\b/ 'https://example.com' ".repeat(85)],
    ]
  ) {
    it("keeps " + name + " in source text (#1704)", () => {
      expect(scrubCommand(command)).toBe(command)
    })
  }

  const leaks: [string, string, string][] = [
    [
      "an absolute URL flag and fragment",
      "curl 'https://example.com/?debug#x'",
      "curl 'https://example.com/?<REDACTED>#<REDACTED>'",
    ],
    ["a relative flag and fragment", "curl /x?debug#x", "curl /x?<REDACTED>#<REDACTED>"],
    ["a bracket query", "curl /[*?[0]=x", "curl /[*?<REDACTED>"],
    ["a colon query", "curl /\\b(?:value", "curl /\\b(?<REDACTED>"],
    ["quoted credentials", "curl 'https://u:p@example.com'", "curl 'https://example.com/'"],
    ["unsure credentials", "curl https://u:12/x@example.com", "curl https://<REDACTED>"],
    [
      "credentials with a bad port",
      "curl https://u:p@example.com:bad",
      "curl https://example.com:bad",
    ],
    ["an env assignment", "GH_TOKEN=S3CR1 gh api x", "GH_TOKEN=<REDACTED> gh api x"],
    ["a quoted assignment", `DB_PASS="S3CR 2" psql`, "DB_PASS=<REDACTED> psql"],
    ["a bare KEY name", "NTFY_KEY=S3CR3 curl x", "NTFY_KEY=<REDACTED> curl x"],
    ["a secret flag and its value", "gh api --token S3CR4 x", "gh api --token <REDACTED> x"],
    ["a secret flag with =", "deno task x --api-key=S3CR5 y", "deno task x --api-key=<REDACTED> y"],
    ["curl's -u user:password", "curl -u admin:S3CR6 h", "curl -u <REDACTED> h"],
    ["curl's --user=user:password", "curl --user=admin:S3CR7 h", "curl --user=<REDACTED> h"],
    ["MySQL's attached -p", "mysql -u app -pS3CR8 db", "mysql -u app -p<REDACTED> db"],
    ["docker login's -p", "docker login -u a -p S3CR9 r", "docker login -u a -p <REDACTED> r"],
    ["sshpass's -p", "sshpass -p 'S3CR 10' ssh h", "sshpass -p <REDACTED> ssh h"],
    ["a name that is only KEY", "KEY=S3CR11 x", "KEY=<REDACTED> x"],
    ["a name that is only CREDENTIALS", "CREDENTIALS=S3CR12 x", "CREDENTIALS=<REDACTED> x"],
    ["curl's attached -uuser:password", "curl -uadmin:S3CR13 h", "curl -u<REDACTED> h"],
    ["sshpass's attached -p", "sshpass -pS3CR14 ssh h", "sshpass -p<REDACTED> ssh h"],
    [
      "the secret aws configure set writes",
      "aws configure set aws_secret_access_key S3CR15",
      "aws configure set aws_secret_access_key <REDACTED>",
    ],
    ["-u user:password right after a double quote", `sh -c "-u a:S3CR16"`, `sh -c "-u <REDACTED>`],
    ["-u user:password right after a single quote", "echo 'x'-u a:S3CR17", "echo 'x'-u <REDACTED>"],
    [
      "a secret flag after a flag that takes no value",
      "x --password-stdin --token S3CR18",
      "x --password-stdin --token <REDACTED>",
    ],
    [
      "a value attached to a stdin flag",
      "x --password-stdin=S3CR19",
      "x --password-stdin=<REDACTED>",
    ],
    [
      "an Authentication setting that is no yes or no",
      "x PasswordAuthentication=S3CR20",
      "x PasswordAuthentication=<REDACTED>",
    ],
    ["a secret name whose value is no", "DB_PASS=no x", "DB_PASS=<REDACTED> x"],
    ["curl's numeric user:password", "curl -u 1000:31337 h", "curl -u <REDACTED> h"],
    [
      "curl's numeric user:password run by docker",
      "docker run i curl -u 1:31337 h",
      "docker run i curl -u <REDACTED> h",
    ],
    [
      "curl's numeric user:password after a file named docker",
      "curl -o docker.tgz -u 1000:31337 https://h/",
      "curl -o docker.tgz -u <REDACTED> https://h/",
    ],
    [
      "curl's numeric user:password after an address naming docker",
      "curl https://download.docker.com/x.tgz -u 1000:31337",
      "curl https://download.docker.com/x.tgz -u <REDACTED>",
    ],
    [
      "curl's numeric user:password after a header naming docker",
      "curl -H 'X-Tool: docker' -u 1000:31337 h",
      "curl -H 'X-Tool: docker' -u <REDACTED> h",
    ],
    [
      "curl's numeric user:password after a docker substitution",
      "curl $(docker inspect x) -u 1000:31337 h",
      "curl $(docker inspect x) -u <REDACTED> h",
    ],
    [
      "a numeric user:password of another tool run by docker",
      "docker run i ftp -u 1:31337 h",
      "docker run i ftp -u <REDACTED> h",
    ],
    [
      "curl's numeric user:password in a container whose entry point is curl",
      "docker run --entrypoint=curl i -u 1:31337 h && docker run --entrypoint=curl -u 1:31337 i h",
      "docker run --entrypoint=curl i -u <REDACTED> h && docker run --entrypoint=curl -u <REDACTED> i h",
    ],
    [
      "a numeric user:password of a tool whose arguments name docker run",
      "upload --via docker run -u 1:31337 h",
      "upload --via docker run -u <REDACTED> h",
    ],
  ]
  for (const [name, command, masked] of leaks) {
    it(`masks ${name}`, () => {
      expect(scrubCommand(command)).toBe(masked)
    })
  }

  it("keeps the flags and values that hold no secret", () => {
    const command =
      "git push -u origin main && mkdir -p d && docker run -p 8080:80 x && mysql -P 3306"
    expect(scrubCommand(command)).toBe(command)
  })

  it("keeps the word after --password-stdin and --with-token, which take no value", () => {
    const command =
      "echo x | docker login -u a --password-stdin r && gh auth login --with-token < t"
    expect(scrubCommand(command)).toBe(command)
  })

  it("keeps the yes or no of an ssh Authentication option", () => {
    const command = `ssh -o PasswordAuthentication=no -o "PubkeyAuthentication=yes" h`
    expect(scrubCommand(command)).toBe(command)
  })

  it("keeps the uid:gid of docker's and podman's -u and --user", () => {
    const command = "docker run -u 1000:1000 i && podman exec --user 0:0 c ls"
    expect(scrubCommand(command)).toBe(command)
    const prefixed = "sudo DOCKER_HOST=x docker run --rm -it -u 1000:1000 i"
    expect(scrubCommand(prefixed)).toBe(prefixed)
  })

  it("keeps a visible marker when masking a query or fragment in a command (#1159)", () => {
    expect(scrubCommand(`mountAt("/notes?sort=title&dir=desc")`)).toBe(
      `mountAt("/notes?<REDACTED>")`,
    )
    expect(scrubCommand("curl https://example.com/a?b=c#d")).toBe(
      "curl https://example.com/a?<REDACTED>#<REDACTED>",
    )
  })

  it("matches a secret flag only at the start of a word", () => {
    expect(scrubCommand("echo x-secret-y > k")).toBe("echo x-secret-y > k")
  })

  it("masks secrets inside nested JSON in a command", () => {
    expect(scrubCommand(String.raw`curl -d '{"body":"{\"password\":\"example value\"}"}'`)).toBe(
      String.raw`curl -d '{"body":"{\"password\":<REDACTED>}"}'`,
    )
  })

  it("masks repeated flags, names and nested URLs in linear time", async () => {
    // Sizes in characters, below the 4,000 that `scrubText` cuts to: past the cut, a quadratic
    // pattern would look capped.
    const shapes = [
      (size: number) => "--token-".repeat(size / 8),
      (size: number) => "/^## Tasks/ sessions === null https://${DOMAIN} ".repeat(size / 50),
      (size: number) => '"https://a/p q?x=1" '.repeat(size / 20),
      (size: number) => 'f(["https://a/p?x=1"],x) '.repeat(size / 25),
      (size: number) => "a_key_".repeat(size / 6),
      (size: number) => `mysql ${" -x".repeat(size / 3)}`,
    ]
    for (const shape of shapes) {
      await assertLinearGrowth((size) => scrubCommand(shape(size)), {
        small: 390,
        large: 3_900,
        label: shape(8),
      })
    }
  })
})
