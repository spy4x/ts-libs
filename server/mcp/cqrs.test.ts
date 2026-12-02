// Tests for registerCqrsTools: only listed messages are tools, the scope is checked first, the
// input schema next, and a valid call goes through the bus with its middlewares.

import { assertEquals, assertMatch, assertThrows } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import { type } from "arktype"
import { type Command, CommandBus, type Query, QueryBus } from "@spy4x/platform/cqrs"
import { createMcpServer, type JsonRpcResponse, registerCqrsTools } from "./mod.ts"

interface Caller {
  scopes: string[]
}

class AddNote implements Command<{ title: string }, { id: number; title: string }> {
  declare readonly __resultType?: { id: number; title: string }
  constructor(public data: { title: string }) {}
}

class DeleteNote implements Command<{ id: number }, { deleted: true }> {
  declare readonly __resultType?: { deleted: true }
  constructor(public data: { id: number }) {}
}

class GetNote implements Query<{ id: number }, { id: number; title: string }> {
  declare readonly __resultType?: { id: number; title: string }
  constructor(public data: { id: number }) {}
}

/** Buses with recording handlers and a middleware, and a server exposing AddNote and GetNote. */
function setup() {
  const handled: unknown[] = []
  const passed: string[] = []
  const commands = new CommandBus()
  const queries = new QueryBus()
  commands.use(async (message, next) => {
    passed.push(message.constructor.name)
    return await next()
  })
  commands.register(AddNote, (c) => {
    handled.push(c.data)
    return Promise.resolve({ id: 7, title: c.data.title })
  })
  commands.register(DeleteNote, (c) => {
    handled.push(c.data)
    return Promise.resolve({ deleted: true as const })
  })
  queries.register(GetNote, (q) => {
    handled.push(q.data)
    return Promise.resolve({ id: q.data.id, title: "found" })
  })
  const server = createMcpServer<Caller>({ name: "notes", version: "1.0.0" })
  registerCqrsTools(server, {
    commands,
    queries,
    scopes: (caller) => caller.scopes,
    tools: [
      {
        name: "add_note",
        description: "Add a note",
        input: type({ title: "string > 0" }),
        command: AddNote,
        scope: "notes:write",
      },
      {
        name: "get_note",
        description: "Read a note",
        input: type({ id: "string.integer.parse" }),
        query: GetNote,
      },
    ],
  })
  async function call(name: string, args: unknown, context?: Caller) {
    const answer = await server.handle(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      { context },
    ) as JsonRpcResponse
    return answer
  }
  return { server, handled, passed, call }
}

const writer: Caller = { scopes: ["notes:read", "notes:write"] }

function resultOf(answer: JsonRpcResponse) {
  const result = answer.result as { content: { text: string }[]; isError?: boolean }
  return { text: result.content[0].text, isError: result.isError ?? false }
}

describe("registerCqrsTools", () => {
  it("lists only the tools it was given, with the input schema as JSON Schema", async () => {
    const { server } = setup()
    const answer = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    const tools = (answer as JsonRpcResponse).result as { tools: Record<string, unknown>[] }
    assertEquals(tools.tools.map((t) => t.name), ["add_note", "get_note"])
    assertEquals((tools.tools[0].inputSchema as Record<string, unknown>).properties, {
      title: { type: "string", minLength: 1 },
    })
  })

  it("answers an unknown tool for a command the bus has but the list omits", async () => {
    const { call, handled } = setup()
    const answer = await call("delete_note", { id: 1 }, writer)
    assertEquals(answer.error?.message, "Unknown tool: delete_note")
    assertEquals(handled, [])
  })

  it("refuses invalid input before dispatch, naming the problem", async () => {
    const { call, handled, passed } = setup()
    const result = resultOf(await call("add_note", { title: "" }, writer))
    assertEquals(result.isError, true)
    assertMatch(result.text, /Invalid arguments: title must be non-empty/)
    assertEquals(handled, [])
    assertEquals(passed, [])
  })

  it("refuses a caller without the tool's scope before validation and dispatch", async () => {
    const { call, handled, passed } = setup()
    const result = resultOf(await call("add_note", { title: "" }, { scopes: ["notes:read"] }))
    assertEquals(result, {
      text: JSON.stringify({ error: "Missing scope: notes:write" }),
      isError: true,
    })
    assertEquals(handled, [])
    assertEquals(passed, [])
  })

  it("refuses a scoped tool when the transport passes no context", async () => {
    const { call, handled } = setup()
    const result = resultOf(await call("add_note", { title: "x" }))
    assertEquals(result.isError, true)
    assertEquals(handled, [])
  })

  it("refuses a grant that only starts with the tool's scope", async () => {
    const { call, handled } = setup()
    const result = resultOf(await call("add_note", { title: "x" }, { scopes: ["notes:write:all"] }))
    assertEquals(result.isError, true)
    assertEquals(handled, [])
  })

  it("refuses when the scopes function returns a string instead of a list", async () => {
    const { call, handled } = setup()
    // An app's untyped grant: a string has `includes` too, and would match by substring.
    const caller = { scopes: "notes:write:all" } as unknown as Caller
    const result = resultOf(await call("add_note", { title: "x" }, caller))
    assertEquals(result.isError, true)
    assertEquals(handled, [])
  })

  it("dispatches a valid command through the bus and its middlewares", async () => {
    const { call, handled, passed } = setup()
    const result = resultOf(await call("add_note", { title: "Milk" }, writer))
    assertEquals(result, { text: JSON.stringify({ id: 7, title: "Milk" }), isError: false })
    assertEquals(passed, ["AddNote"])
    assertEquals(handled, [{ title: "Milk" }])
  })

  it("runs an unscoped query without a context and passes the schema's output as data", async () => {
    const { call, handled } = setup()
    const result = resultOf(await call("get_note", { id: "3" }))
    assertEquals(result, { text: JSON.stringify({ id: 3, title: "found" }), isError: false })
    assertEquals(handled, [{ id: 3 }])
  })

  it("throws at registration on a misconfigured tool", () => {
    const tool = { name: "t", description: "d", input: type({ a: "string" }) }
    const reg = (options: Parameters<typeof registerCqrsTools<Caller>>[1]) =>
      registerCqrsTools(createMcpServer<Caller>({ name: "x", version: "1" }), options)
    const commands = new CommandBus()
    assertThrows(() => reg({ tools: [{ ...tool, command: AddNote }] }), Error, "no command bus")
    assertThrows(
      () => reg({ commands, tools: [{ ...tool, command: AddNote, scope: "s" }] }),
      Error,
      "no scopes function",
    )
    assertThrows(
      () => reg({ commands, tools: [{ ...tool, input: type("string"), command: AddNote }] }),
      Error,
      "must be an object type",
    )
    assertThrows(
      () => reg({ commands, tools: [{ ...tool, input: type({ d: "Date" }), command: AddNote }] }),
      Error,
      "no JSON Schema form",
    )
    const both = { ...tool, command: AddNote, query: GetNote } as never
    assertThrows(() => reg({ commands, tools: [both] }), Error, "exactly one of")
  })

  it("registers none of the list when a later tool is misconfigured", async () => {
    const server = createMcpServer<Caller>({ name: "x", version: "1" })
    const good = { name: "good", description: "d", input: type({ a: "string" }), command: AddNote }
    const bad = { ...good, name: "bad", input: type("string"), command: AddNote }
    assertThrows(
      () => registerCqrsTools(server, { commands: new CommandBus(), tools: [good, bad] }),
      Error,
      "must be an object type",
    )
    const answer = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    assertEquals(((answer as JsonRpcResponse).result as { tools: unknown[] }).tools, [])
  })

  it("registers none of the list when a name appears twice", async () => {
    const server = createMcpServer<Caller>({ name: "x", version: "1" })
    const good = { name: "good", description: "d", input: type({ a: "string" }), command: AddNote }
    assertThrows(
      () => registerCqrsTools(server, { commands: new CommandBus(), tools: [good, good] }),
      Error,
      "listed twice",
    )
    const answer = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    assertEquals(((answer as JsonRpcResponse).result as { tools: unknown[] }).tools, [])
  })
})
