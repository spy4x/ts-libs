import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"
import { Hono } from "hono"
import { withProperties } from "@integration-testing"
import { requestLog } from "./log.ts"

function appWithLog(options: Parameters<typeof requestLog>[0] = {}) {
  const lines: string[] = []
  const app = new Hono()
  app.use(requestLog({ ...options, write: (line) => lines.push(line) }))
  app.get("/users", (c) => c.text("ok"))
  app.get("/boom", (c) => c.text("nope", 500))
  return { app, lines }
}

describe("requestLog", () => {
  it("logs incoming then outgoing, in the source's own arrow direction", async () => {
    const { app, lines } = appWithLog()

    await app.request("/users")

    expect(lines).toHaveLength(2)
    expect(lines[0]).toBe("<-- GET /users")
    expect(lines[1].startsWith("--> GET /users")).toBe(true)
    expect(lines[1]).toContain("200")
    expect(lines[1]).toMatch(/\dm?s$/)
  })

  it("writes a path with an encoded line break as one line each way, the break escaped", async () => {
    const lines: string[] = []
    const app = new Hono()
    app.use(requestLog({ write: (line) => lines.push(line) }))
    app.get("/api/:id", (c) => c.text("ok"))

    await app.request("/api/x%0Afake%20line")

    expect(lines).toHaveLength(2)
    expect(lines[0]).toBe(String.raw`<-- GET /api/x\nfake\x20line`)
    expect(lines[1].startsWith(String.raw`--> GET /api/x\nfake\x20line `)).toBe(true)
  })

  it("escapes every other control character of a path, the escape character included", async () => {
    const lines: string[] = []
    const app = new Hono()
    app.use(requestLog({ write: (line) => lines.push(line) }))
    app.get("/api/:id", (c) => c.text("ok"))

    await app.request("/api/a%0Db%09c%1B%5B2Jd%00e%7Ff%C2%85g%E2%80%A8h%E2%80%A9i")

    expect(lines[0]).toBe(
      String.raw`<-- GET /api/a\rb\tc\x1b[2Jd\x00e\x7ff\x85g\u2028h\u2029i`,
    )
  })

  it("reports the response status the handler actually returned", async () => {
    const { app, lines } = appWithLog()

    await app.request("/boom")

    expect(lines[1]).toContain("500")
  })

  it("logs status 0 without throwing when a handler returns Response.error()", async () => {
    const lines: string[] = []
    const app = new Hono()
    app.use(requestLog({ write: (line) => lines.push(line) }))
    app.get("/err", () => Response.error())

    await app.request("/err")

    expect(lines[1]).toContain("0")
  })

  it("logs a status outside every real HTTP class without throwing", async () => {
    const lines: string[] = []
    const app = new Hono()
    app.use(requestLog({ write: (line) => lines.push(line) }))
    // A handler that bypasses Hono's own return type and hands back an object that merely looks
    // like a Response — c.res.status is read as a plain property, so this reaches the logger too.
    app.get("/odd", () => ({ status: 700 }) as unknown as Response)

    await app.request("/odd")

    expect(lines[1]).toContain("700")
  })

  it("never logs the query string", async () => {
    const { app, lines } = appWithLog()

    await app.request("/users?token=super-secret-value")

    for (const line of lines) {
      expect(line).not.toContain("super-secret-value")
      expect(line).not.toContain("?")
    }
  })

  it("does not read or log any request header", async () => {
    const { app, lines } = appWithLog()

    await app.request("/users", { headers: { Authorization: "Bearer super-secret-token" } })

    for (const line of lines) {
      expect(line).not.toContain("super-secret-token")
    }
  })

  it("skips a configured path entirely, logging nothing", async () => {
    const { app, lines } = appWithLog({ skipPaths: ["/users"] })

    const response = await app.request("/users")

    expect(await response.text()).toBe("ok")
    expect(lines).toHaveLength(0)
  })

  it("still serves a request when no write function is given, logging to console.log", async () => {
    const lines: string[] = []
    const response = await withProperties(
      console,
      { log: (line: string) => lines.push(line) },
      () => {
        const app = new Hono()
        app.use(requestLog())
        app.get("/users", (c) => c.text("ok"))
        return app.request("/users")
      },
    )

    expect(response.status).toBe(200)
    expect(await response.text()).toBe("ok")
    expect(lines.length).toBe(2)
    expect(lines[0]).toBe("<-- GET /users")
  })
})

describe("requestLog with a clientIp callback", () => {
  /** Both lines of one request, the status color stripped, and how often `clientIp` ran. */
  async function logWithClientIp(clientIp: () => string | undefined, path = "/users") {
    const lines: string[] = []
    let calls = 0
    const app = new Hono()
    app.use(requestLog({
      write: (line) => lines.push(line),
      skipPaths: ["/health"],
      clientIp: () => {
        calls++
        return clientIp()
      },
    }))
    app.get("/users", (c) => c.text("ok"))
    app.get("/health", (c) => c.text("up"))
    const response = await app.request(path)
    // deno-lint-ignore no-control-regex
    const plain = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""))
    return { lines: plain, calls, response }
  }

  it("appends the address last on both lines, keeping the status as field 3", async () => {
    const { lines, calls } = await logWithClientIp(() => "203.0.113.5")

    expect(lines).toHaveLength(2)
    expect(lines[0]).toBe("<-- GET /users 203.0.113.5")
    expect(lines[1]).toMatch(/^--> GET \/users 200 \d+m?s 203\.0\.113\.5$/)
    expect(lines[1].split(" ")[3]).toBe("200")
    expect(calls).toBe(1)
  })

  for (const [name, value] of [["undefined", undefined], ["empty", ""], ["blank", "  "]]) {
    it(`writes - on both lines when the address is ${name}`, async () => {
      const { lines } = await logWithClientIp(() => value)

      expect(lines).toHaveLength(2)
      expect(lines[0]).toBe("<-- GET /users -")
      expect(lines[1]).toMatch(/^--> GET \/users 200 \d+m?s -$/)
    })
  }

  it("writes - and keeps the answer when the callback throws", async () => {
    const { lines, response } = await logWithClientIp(() => {
      throw new Error("no address")
    })

    expect(response.status).toBe(200)
    expect(await response.text()).toBe("ok")
    expect(lines).toHaveLength(2)
    expect(lines[0]).toBe("<-- GET /users -")
    expect(lines[1]).toMatch(/^--> GET \/users 200 \d+m?s -$/)
  })

  it("escapes a forged address, so it cannot start a line or fake a field", async () => {
    const { lines } = await logWithClientIp(() => "1.2.3.4\n--> GET /admin 200\x1b[2J x")

    expect(lines).toHaveLength(2)
    const forged = String.raw`1.2.3.4\n-->\x20GET\x20/admin\x20200\x1b[2J\x20x`
    expect(lines[0]).toBe(`<-- GET /users ${forged}`)
    expect(lines[1].endsWith(` ${forged}`)).toBe(true)
    expect(lines[1].split(" ")[3]).toBe("200")
    for (const line of lines) expect(line).not.toContain("\n")
  })

  it("truncates a 10 000-character address to 64 characters", async () => {
    const { lines } = await logWithClientIp(() => "a".repeat(10_000))

    expect(lines[0]).toBe(`<-- GET /users ${"a".repeat(64)}`)
    expect(lines[1].split(" ").at(-1)).toBe("a".repeat(64))
  })

  it("cuts the address to 64 characters after escaping it", async () => {
    const { lines } = await logWithClientIp(() => "a\n".repeat(50))

    expect(lines).toHaveLength(2)
    const field = `${String.raw`a\n`.repeat(21)}a`
    expect(field).toHaveLength(64)
    expect(lines[0]).toBe(`<-- GET /users ${field}`)
    expect(lines[1].split(" ").at(-1)).toBe(field)
    for (const line of lines) expect(line).not.toContain("\n")
  })

  it("neither logs nor calls the callback for a skipped path", async () => {
    const { lines, calls, response } = await logWithClientIp(() => "203.0.113.5", "/health")

    expect(await response.text()).toBe("up")
    expect(lines).toHaveLength(0)
    expect(calls).toBe(0)
  })
})

describe("requestLog with path text that fakes a log field", () => {
  /** The outgoing line of one request to a 404 path, with the status color stripped. */
  async function outgoingLine(path: string): Promise<string> {
    const lines: string[] = []
    const app = new Hono()
    app.use(requestLog({ write: (line) => lines.push(line) }))
    await app.request(path)
    expect(lines).toHaveLength(2)
    // deno-lint-ignore no-control-regex
    return lines[1].replace(/\x1b\[[0-9;]*m/g, "")
  }

  it("escapes a space, so a forged status cannot stand before the real one", async () => {
    const line = await outgoingLine("/admin%20200%2012ms")

    expect(line).toMatch(/^--> GET \/admin\\x20200\\x2012ms 404 \d+m?s$/)
    expect(line.split(" ")[3]).toBe("404")
  })

  it("escapes a backslash, so a real backslash and n differ from a line break", async () => {
    const line = await outgoingLine("/a%5Cn")

    expect(line).toMatch(/^--> GET \/a\\\\n 404 \d+m?s$/)
    expect(line.split(" ")[3]).toBe("404")
  })

  it("escapes a right-to-left override, so it cannot reorder the line", async () => {
    const line = await outgoingLine("/x%E2%80%AEtxt")

    expect(line).toMatch(/^--> GET \/x\\u202etxt 404 \d+m?s$/)
    expect(line.split(" ")[3]).toBe("404")
  })
})
