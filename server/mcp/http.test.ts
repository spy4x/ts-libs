// Tests for the Streamable HTTP transport. Each HTTP rule of the issue gets a test that fails when
// the rule is removed, plus a 2026-07-28 client with no handshake and a client of each older
// revision.

import { assertEquals } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import {
  createMcpHttpHandler,
  createMcpServer,
  LEGACY_PROTOCOL_VERSIONS,
  META_CLIENT_CAPABILITIES,
  META_PROTOCOL_VERSION,
  MODERN_PROTOCOL_VERSION,
} from "./mod.ts"

const URL = "https://mcp.example.com/mcp"

function demoHandler(options: { allowedOrigins?: string[]; maxBodyBytes?: number } = {}) {
  const server = createMcpServer<string>({ name: "demo", version: "1.0.0" })
  server.tool(
    { name: "echo", inputSchema: { type: "object", properties: { text: {} } } },
    (args, user) => ({ ...args, user }),
  )
  server.tool({ name: "größe", inputSchema: { type: "object" } }, () => "ok")
  return createMcpHttpHandler(server, { ...options, context: (req) => req.headers.get("x-user")! })
}

/** A 2026-07-28 request body. */
function modern(method: string, params: Record<string, unknown> = {}, version = "2026-07-28") {
  return {
    jsonrpc: "2.0",
    id: 7,
    method,
    params: {
      ...params,
      _meta: { [META_PROTOCOL_VERSION]: version, [META_CLIENT_CAPABILITIES]: {} },
    },
  }
}

/** The headers a 2026-07-28 client sends with `body`. */
function modernHeaders(body: ReturnType<typeof modern>): Record<string, string> {
  const headers: Record<string, string> = {
    "MCP-Protocol-Version": body.params._meta[META_PROTOCOL_VERSION],
    "Mcp-Method": body.method,
  }
  const name = (body.params as Record<string, unknown>).name
  if (typeof name === "string") headers["Mcp-Name"] = name
  return headers
}

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-user": "ann", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  })
}

/** Send a 2026-07-28 request with matching headers, overridden by `headers`. */
function postModern(body: ReturnType<typeof modern>, headers: Record<string, string> = {}) {
  return demoHandler()(post(body, { ...modernHeaders(body), ...headers }))
}

async function errorCode(res: Response): Promise<number | undefined> {
  return (await res.json()).error?.code
}

describe("a 2026-07-28 client with no handshake", () => {
  it("lists and calls a tool, with the context from the request", async () => {
    const list = await postModern(modern("tools/list"))
    assertEquals(list.status, 200)
    assertEquals(list.headers.get("content-type"), "application/json")
    assertEquals((await list.json()).result.tools.map((t: { name: string }) => t.name), [
      "echo",
      "größe",
    ])
    const call = await postModern(modern("tools/call", { name: "echo", arguments: { text: "a" } }))
    assertEquals(call.status, 200)
    assertEquals((await call.json()).result, {
      resultType: "complete",
      content: [{ type: "text", text: `{"text":"a","user":"ann"}` }],
    })
  })
})

describe("clients of the older revisions", () => {
  for (const version of LEGACY_PROTOCOL_VERSIONS) {
    it(`serve ${version}: initialize, then list and call`, async () => {
      const handler = demoHandler()
      const init = await handler(post({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: version },
      }))
      assertEquals((await init.json()).result.protocolVersion, version)
      assertEquals(init.headers.get("mcp-session-id"), null)
      const headers = { "MCP-Protocol-Version": version }
      const list = await handler(post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, headers))
      assertEquals((await list.json()).result.tools.length, 2)
      const call = await handler(post({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "echo" },
      }, headers))
      assertEquals((await call.json()).result.content[0].text, `{"user":"ann"}`)
    })
  }
})

describe("the Origin check", () => {
  it("refuses a browser origin it does not allow with 403", async () => {
    const res = await demoHandler({ allowedOrigins: ["https://ok.example"] })(
      post(modern("tools/list"), { Origin: "https://evil.example" }),
    )
    assertEquals(res.status, 403)
  })

  it("serves an allowed origin and a request with no origin", async () => {
    const handler = demoHandler({ allowedOrigins: ["https://ok.example"] })
    const body = modern("tools/list")
    const allowed = await handler(
      post(body, { ...modernHeaders(body), Origin: "https://ok.example" }),
    )
    assertEquals(allowed.status, 200)
    assertEquals((await handler(post(body, modernHeaders(body)))).status, 200)
  })
})

describe("the body cap", () => {
  it("answers a body over maxBodyBytes with 413", async () => {
    const body = modern("tools/call", { name: "echo", arguments: { text: "x".repeat(2000) } })
    const res = await demoHandler({ maxBodyBytes: 1000 })(post(body, modernHeaders(body)))
    assertEquals(res.status, 413)
  })
})

describe("the 2026-07-28 headers", () => {
  it("answers a missing or different MCP-Protocol-Version with 400 and -32020", async () => {
    const body = modern("tools/list")
    const handler = demoHandler()
    const missing = await handler(post(body, { "Mcp-Method": "tools/list" }))
    assertEquals([missing.status, await errorCode(missing)], [400, -32020])
    const different = await postModern(body, { "MCP-Protocol-Version": "2025-11-25" })
    assertEquals([different.status, await errorCode(different)], [400, -32020])
  })

  it("answers a missing or mismatched Mcp-Method with 400 and -32020", async () => {
    const body = modern("tools/list")
    const handler = demoHandler()
    const missing = await handler(post(body, { "MCP-Protocol-Version": "2026-07-28" }))
    assertEquals([missing.status, await errorCode(missing)], [400, -32020])
    const mismatch = await postModern(body, { "Mcp-Method": "tools/call" })
    assertEquals([mismatch.status, await errorCode(mismatch)], [400, -32020])
  })

  it("checks Mcp-Name on tools/call: missing 400, mismatch 400, base64 match 200", async () => {
    const body = modern("tools/call", { name: "größe" })
    const handler = demoHandler()
    const { "Mcp-Name": _, ...withoutName } = modernHeaders(body)
    const missing = await handler(post(body, withoutName))
    assertEquals([missing.status, await errorCode(missing)], [400, -32020])
    const mismatch = await postModern(body, { "Mcp-Name": "echo" })
    assertEquals([mismatch.status, await errorCode(mismatch)], [400, -32020])
    const b64 = btoa(String.fromCharCode(...new TextEncoder().encode("größe")))
    const encoded = await postModern(body, { "Mcp-Name": `=?base64?${b64}?=` })
    assertEquals(encoded.status, 200)
    assertEquals((await encoded.json()).result.content[0].text, `"ok"`)
  })

  it("answers a body with no _meta under the 2026-07-28 header with 400 and -32020", async () => {
    const res = await demoHandler()(
      post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, {
        "MCP-Protocol-Version": "2026-07-28",
      }),
    )
    assertEquals([res.status, await errorCode(res)], [400, -32020])
  })
})

describe("2026-07-28 answers", () => {
  it("answers an unknown method with 404 and -32601", async () => {
    const res = await postModern(modern("ping"))
    assertEquals([res.status, await errorCode(res)], [404, -32601])
  })

  it("answers an unsupported version with 400 and -32022", async () => {
    const res = await postModern(modern("tools/list", {}, "2099-01-01"))
    assertEquals([res.status, await errorCode(res)], [400, -32022])
  })

  it("accepts a notification with 202 and no body", async () => {
    const { id: _, ...note } = modern("notifications/cancelled")
    const res = await postModern(note as ReturnType<typeof modern>)
    assertEquals([res.status, await res.text()], [202, ""])
  })

  it("refuses a batch with 400 and -32600", async () => {
    const res = await demoHandler()(
      post([modern("tools/list")], { "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION }),
    )
    assertEquals([res.status, await errorCode(res)], [400, -32600])
  })
})

describe("methods other than POST", () => {
  for (const method of ["GET", "DELETE", "PUT"]) {
    it(`answer ${method} with 405 and Allow: POST`, async () => {
      const res = await demoHandler()(new Request(URL, { method }))
      assertEquals([res.status, res.headers.get("allow")], [405, "POST"])
    })
  }
})

describe("legacy requests", () => {
  const batch = [
    { jsonrpc: "2.0", id: 1, method: "ping" },
    { jsonrpc: "2.0", id: 2, method: "ping" },
  ]

  it("serve a batch as 2025-03-26 when the header is missing", async () => {
    const res = await demoHandler()(post(batch))
    assertEquals(res.status, 200)
    assertEquals((await res.json()).map((a: { id: number }) => a.id), [1, 2])
  })

  it("refuse a batch under the 2025-06-18 header with -32600", async () => {
    const res = await demoHandler()(post(batch, { "MCP-Protocol-Version": "2025-06-18" }))
    assertEquals([res.status, await errorCode(res)], [200, -32600])
  })

  it("answer an unknown header version with 400 and -32022", async () => {
    const res = await demoHandler()(post(batch[0], { "MCP-Protocol-Version": "1999-01-01" }))
    assertEquals([res.status, await errorCode(res)], [400, -32022])
  })

  const callEcho = { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo" } }

  for (const version of [...LEGACY_PROTOCOL_VERSIONS, undefined]) {
    const era: Record<string, string> = version === undefined
      ? {}
      : { "MCP-Protocol-Version": version }
    it(`refuse an Mcp-Name that names another tool with 400 under ${version ?? "no header"}`, async () => {
      const res = await demoHandler()(post(callEcho, { ...era, "Mcp-Name": "other" }))
      assertEquals([res.status, await errorCode(res)], [400, -32020])
    })
  }

  it("refuse an Mcp-Method that disagrees with the body with 400", async () => {
    const res = await demoHandler()(post(callEcho, { "Mcp-Method": "tools/list" }))
    assertEquals([res.status, await errorCode(res)], [400, -32020])
  })

  it("refuse a batch whose item disagrees with Mcp-Method or Mcp-Name with 400", async () => {
    const methods = await demoHandler()(post(batch, { "Mcp-Method": "tools/list" }))
    assertEquals([methods.status, await errorCode(methods)], [400, -32020])
    const names = await demoHandler()(post([batch[0], callEcho], { "Mcp-Name": "other" }))
    assertEquals([names.status, await errorCode(names)], [400, -32020])
  })

  it("serve a call whose Mcp-Method and Mcp-Name match the body", async () => {
    const headers = { "Mcp-Method": "tools/call", "Mcp-Name": "echo" }
    const res = await demoHandler()(post(callEcho, headers))
    assertEquals([res.status, (await res.json()).result.isError], [200, undefined])
  })

  it("accept a notification with 202", async () => {
    const res = await demoHandler()(post({ jsonrpc: "2.0", method: "notifications/initialized" }))
    assertEquals(res.status, 202)
  })
})

describe("hostile bodies", () => {
  it("answers deeply nested JSON under the cap without crashing", async () => {
    const depth = 200_000
    const res = await demoHandler()(post("[".repeat(depth) + "]".repeat(depth)))
    assertEquals([res.status, (await res.json())[0].error.code], [200, -32600])
  })
})

describe("invalid JSON", () => {
  it("is answered with 400 and -32700", async () => {
    const res = await demoHandler()(post("{not json"))
    assertEquals([res.status, await errorCode(res)], [400, -32700])
  })
})
