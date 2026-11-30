// Tests for the transport-free protocol core: both eras, tool results, the arguments check and
// JSON-RPC framing. One test per row of the issue's table of states.

import { assertEquals, assertThrows } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import {
  createMcpServer,
  type JsonRpcResponse,
  LEGACY_PROTOCOL_VERSIONS,
  type McpSession,
  META_CLIENT_CAPABILITIES,
  META_PROTOCOL_VERSION,
  MODERN_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "./mod.ts"

interface Principal {
  user: string
}

/** A server with one tool per outcome the tests need. */
function demoServer() {
  const server = createMcpServer<Principal>({ name: "demo", version: "1.2.3", instructions: "Hi" })
  const schema = {
    type: "object" as const,
    properties: { text: { type: "string" } },
    required: ["text"],
  }
  server.tool({ name: "echo", inputSchema: schema }, (args, ctx) => ({ ...args, by: ctx?.user }))
  server.tool({ name: "throws", inputSchema: { type: "object" } }, () => {
    throw new Error("boom")
  })
  server.tool({ name: "soft-fail", inputSchema: { type: "object" } }, () => ({ error: "x" }))
  server.tool({
    name: "typed",
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
    outputSchema: { type: "object", properties: { n: { type: "number" } } },
  }, (args) => ({ n: Object.keys(args).length }))
  return server
}

const META = {
  [META_PROTOCOL_VERSION]: MODERN_PROTOCOL_VERSION,
  [META_CLIENT_CAPABILITIES]: {},
}

/** A 2026-07-28 request with valid `_meta`. */
function modern(method: string, params: Record<string, unknown> = {}, meta: object = META) {
  return { jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: meta } }
}

function legacy(method: string, params: Record<string, unknown> = {}, id: unknown = 1) {
  return { jsonrpc: "2.0", id, method, params }
}

async function one(message: unknown, session?: McpSession): Promise<JsonRpcResponse> {
  const answer = await demoServer().handle(message, { context: { user: "ann" }, session })
  if (answer === undefined || Array.isArray(answer)) throw new Error("expected one answer")
  return answer
}

async function result(message: unknown): Promise<Record<string, unknown>> {
  return (await one(message)).result as Record<string, unknown>
}

describe("2026-07-28 requests", () => {
  it("lists tools in registration order with resultType, ttlMs and cacheScope", async () => {
    const r = await result(modern("tools/list"))
    assertEquals(r.resultType, "complete")
    assertEquals((r.tools as { name: string }[]).map((t) => t.name), [
      "echo",
      "throws",
      "soft-fail",
      "typed",
    ])
    assertEquals([r.ttlMs, r.cacheScope], [0, "private"])
  })

  it("calls a tool and returns its value as text, with the context, and no ttlMs", async () => {
    const r = await result(modern("tools/call", { name: "echo", arguments: { text: "hi" } }))
    assertEquals(r, {
      resultType: "complete",
      content: [{ type: "text", text: `{"text":"hi","by":"ann"}` }],
    })
  })

  it("returns structuredContent when the tool has an outputSchema", async () => {
    const r = await result(modern("tools/call", { name: "typed", arguments: { a: 1, b: 2 } }))
    assertEquals(r.structuredContent, { n: 2 })
  })

  for (const value of [[1, 2], null, "text", new Date(0)]) {
    it(`leaves out structuredContent when the tool returns ${JSON.stringify(value)}`, async () => {
      const server = createMcpServer({ name: "n", version: "1" })
      const outputSchema = { type: "object" as const }
      server.tool({ name: "odd", inputSchema: { type: "object" }, outputSchema }, () => value)
      const answer = await server.handle(modern("tools/call", { name: "odd" }))
      const r = (answer as JsonRpcResponse).result as Record<string, unknown>
      assertEquals(r.content, [{ type: "text", text: JSON.stringify(value) }])
      assertEquals("structuredContent" in r, false)
    })
  }

  it("turns a thrown tool error into an isError result with its message", async () => {
    const r = await result(modern("tools/call", { name: "throws" }))
    assertEquals([r.isError, r.content], [true, [{ type: "text", text: "boom" }]])
  })

  it("turns a returned { error } into an isError result", async () => {
    const r = await result(modern("tools/call", { name: "soft-fail" }))
    assertEquals([r.isError, r.content], [true, [{ type: "text", text: `{"error":"x"}` }]])
  })

  it("answers an unknown tool with -32602", async () => {
    const answer = await one(modern("tools/call", { name: "nope" }))
    assertEquals(answer.error?.code, -32602)
  })

  it("refuses non-object arguments as an isError result", async () => {
    for (const args of [[], "text", null]) {
      const r = await result(modern("tools/call", { name: "echo", arguments: args }))
      assertEquals(r.isError, true)
      assertEquals(r.content, [{ type: "text", text: "arguments must be an object" }])
    }
  })

  it("refuses an unknown argument key, naming it", async () => {
    const r = await result(modern("tools/call", { name: "echo", arguments: { text: "a", x: 1 } }))
    assertEquals([r.isError, r.content], [true, [{ type: "text", text: "Unknown argument: x" }]])
  })

  it("accepts any key when additionalProperties is true", async () => {
    const r = await result(modern("tools/call", { name: "typed", arguments: { anything: 1 } }))
    assertEquals(r.isError, undefined)
  })

  it("refuses a missing required argument, naming it", async () => {
    const r = await result(modern("tools/call", { name: "echo" }))
    assertEquals(r.content, [{ type: "text", text: "Missing required argument: text" }])
  })

  it("answers server/discover with versions, serverInfo in _meta, ttlMs and cacheScope", async () => {
    assertEquals(await result(modern("server/discover")), {
      resultType: "complete",
      supportedVersions: SUPPORTED_PROTOCOL_VERSIONS,
      capabilities: { tools: {} },
      instructions: "Hi",
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "demo", version: "1.2.3" } },
      ttlMs: 0,
      cacheScope: "private",
    })
  })

  it("answers an unsupported version with -32022, the supported list and the request", async () => {
    const meta = { ...META, [META_PROTOCOL_VERSION]: "2099-01-01" }
    const answer = await one(modern("tools/list", {}, meta))
    assertEquals(answer.error, {
      code: -32022,
      message: "Unsupported protocol version",
      data: { supported: SUPPORTED_PROTOCOL_VERSIONS, requested: "2099-01-01" },
    })
  })

  it("answers _meta without clientCapabilities with -32602", async () => {
    const answer = await one(modern("tools/list", {}, { [META_PROTOCOL_VERSION]: "2026-07-28" }))
    assertEquals(answer.error?.code, -32602)
  })

  it("answers ping, removed in 2026-07-28, with -32601", async () => {
    assertEquals((await one(modern("ping"))).error?.code, -32601)
  })
})

describe("the initialize handshake", () => {
  for (const version of LEGACY_PROTOCOL_VERSIONS) {
    it(`echoes ${version}, then lists and calls a tool`, async () => {
      const server = demoServer()
      const session: McpSession = {}
      const init = await server.handle(legacy("initialize", { protocolVersion: version }), {
        session,
      }) as JsonRpcResponse
      assertEquals(init.result, {
        protocolVersion: version,
        capabilities: { tools: {} },
        serverInfo: { name: "demo", version: "1.2.3" },
        instructions: "Hi",
      })
      assertEquals(session.protocolVersion, version)
      const list = await server.handle(legacy("tools/list"), { session }) as JsonRpcResponse
      assertEquals((list.result as { tools: unknown[] }).tools.length, 4)
      const call = await server.handle(
        legacy("tools/call", { name: "echo", arguments: { text: "a" } }),
        { session, context: { user: "bo" } },
      ) as JsonRpcResponse
      assertEquals(call.result, { content: [{ type: "text", text: `{"text":"a","by":"bo"}` }] })
    })
  }

  it("answers an unknown version with 2025-11-25", async () => {
    const r = await result(legacy("initialize", { protocolVersion: "2030-01-01" }))
    assertEquals(r.protocolVersion, "2025-11-25")
  })

  it("answers legacy ping with {}", async () => {
    assertEquals(await result(legacy("ping")), {})
  })
})

describe("batches", () => {
  const batch = [legacy("ping", {}, 1), legacy("ping", {}, 2)]

  it("answers each item under 2025-03-26", async () => {
    const answer = await demoServer().handle(batch, { session: { protocolVersion: "2025-03-26" } })
    assertEquals(answer, [
      { jsonrpc: "2.0", id: 1, result: {} },
      { jsonrpc: "2.0", id: 2, result: {} },
    ])
  })

  for (const version of ["2025-06-18", "2024-11-05", "2025-11-25", undefined]) {
    it(`refuses a batch with -32600 under ${version ?? "no handshake"}`, async () => {
      assertEquals((await one(batch, { protocolVersion: version })).error?.code, -32600)
    })
  }

  it("refuses a 2026-07-28 item inside a batch with -32600, answering the others", async () => {
    let calls = 0
    const server = createMcpServer({ name: "n", version: "1" })
    server.tool({ name: "count", inputSchema: { type: "object" } }, () => ++calls)
    const mixed = [legacy("ping", {}, 1), modern("tools/call", { name: "count" })]
    mixed[1].id = 2
    const answer = await server.handle(mixed, { session: { protocolVersion: "2025-03-26" } })
    const [ping, refused] = answer as JsonRpcResponse[]
    assertEquals([ping.result, refused.id, refused.error?.code, calls], [{}, 2, -32600, 0])
  })

  it("answers a batch of exactly 20", async () => {
    const twenty = Array.from({ length: 20 }, (_, i) => legacy("ping", {}, i))
    const answer = await demoServer().handle(twenty, { session: { protocolVersion: "2025-03-26" } })
    assertEquals((answer as JsonRpcResponse[]).length, 20)
  })

  it("refuses a batch of more than 20 whole, running none", async () => {
    let calls = 0
    const server = createMcpServer({ name: "n", version: "1" })
    server.tool({ name: "count", inputSchema: { type: "object" } }, () => ++calls)
    const big = Array.from({ length: 21 }, (_, i) => legacy("tools/call", { name: "count" }, i))
    const answer = await server.handle(big, { session: { protocolVersion: "2025-03-26" } })
    assertEquals([(answer as JsonRpcResponse).error?.code, calls], [-32600, 0])
  })
})

describe("JSON-RPC framing", () => {
  it("never answers a notification, in either era", async () => {
    const server = demoServer()
    const { id: _, ...note } = modern("notifications/cancelled")
    assertEquals(await server.handle(note), undefined)
    assertEquals(
      await server.handle({ jsonrpc: "2.0", method: "notifications/initialized" }),
      undefined,
    )
  })

  it("ignores a client's response to a server request", async () => {
    assertEquals(await demoServer().handle({ jsonrpc: "2.0", id: 5, result: {} }), undefined)
  })

  it("answers an id that is null, an object or a fraction with -32600", async () => {
    for (const id of [null, {}, 1.5]) {
      assertEquals((await one(legacy("ping", {}, id))).error, {
        code: -32600,
        message: "Invalid Request",
      })
    }
  })

  it("answers a message that is not an object with -32600", async () => {
    for (const message of ["ping", 42, null]) {
      assertEquals((await one(message)).error?.code, -32600)
    }
  })

  it("throws when a tool name is registered twice", () => {
    const server = demoServer()
    assertThrows(() => server.tool({ name: "echo", inputSchema: { type: "object" } }, () => 1))
  })
})
