// Tests for the stdio loop: a call runs while the next line is read, answers are whole lines, and
// the loop ends only after every call in flight has answered.

import { assertEquals, assertRejects } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import {
  createMcpServer,
  LEGACY_PROTOCOL_VERSIONS,
  META_CLIENT_CAPABILITIES,
  META_PROTOCOL_VERSION,
  serveMcpStdio,
} from "./mod.ts"

/** A server whose `slow` tool waits until the test calls `release`. */
function demoServer() {
  let release!: () => void
  const gate = new Promise<void>((resolve) => release = resolve)
  const server = createMcpServer<string>({ name: "demo", version: "1.0.0" })
  server.tool(
    { name: "echo", inputSchema: { type: "object" } },
    (args, user) => ({ ...args, user }),
  )
  server.tool({ name: "slow", inputSchema: { type: "object" } }, async () => {
    await gate
    return "slow done"
  })
  return { server, release }
}

/** A writable that collects each written line, parsed, and notes when one arrives. */
function collector() {
  const lines: { id?: unknown; result?: unknown; error?: { code: number } }[] = []
  let onLine = () => {}
  const decoder = new TextDecoder()
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      const text = decoder.decode(chunk)
      assertEquals(text.indexOf("\n"), text.length - 1, "one JSON per write, newline-terminated")
      lines.push(JSON.parse(text))
      onLine()
    },
  })
  const nextLine = () => new Promise<void>((resolve) => onLine = resolve)
  return { lines, writable, nextLine }
}

/** A readable the test feeds line by line, closing it when done. */
function feeder() {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const readable = new ReadableStream<Uint8Array>({ start: (c) => controller = c })
  const encoder = new TextEncoder()
  return {
    readable,
    send: (...messages: unknown[]) =>
      controller.enqueue(
        encoder.encode(
          messages.map((m) => typeof m === "string" ? m : JSON.stringify(m)).join("\n") + "\n",
        ),
      ),
    close: () => controller.close(),
  }
}

const meta = { [META_PROTOCOL_VERSION]: "2026-07-28", [META_CLIENT_CAPABILITIES]: {} }
const call = (id: number, name: string, extra: Record<string, unknown> = {}) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, _meta: meta, ...extra },
})

describe("serveMcpStdio", () => {
  it("lets a 2026-07-28 client list and call a tool with no handshake", async () => {
    const { server } = demoServer()
    const out = collector()
    const input = feeder()
    const done = serveMcpStdio(server, { ...input, writable: out.writable, context: "ann" })
    input.send(
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: meta } },
      call(2, "echo", { arguments: { a: 1 } }),
    )
    input.close()
    await done
    assertEquals((out.lines[0].result as { tools: unknown[] }).tools.length, 2)
    assertEquals(out.lines[1].result, {
      resultType: "complete",
      content: [{ type: "text", text: `{"a":1,"user":"ann"}` }],
    })
  })

  it("answers a second call while a slow first call is still running", async () => {
    const { server, release } = demoServer()
    const out = collector()
    const input = feeder()
    const done = serveMcpStdio(server, { ...input, writable: out.writable })
    const first = out.nextLine()
    input.send(call(1, "slow"), call(2, "echo"))
    await first
    assertEquals(out.lines.map((l) => l.id), [2])
    release()
    input.close()
    await done
    assertEquals(out.lines.map((l) => l.id), [2, 1])
  })

  it("writes the answer of a call in flight before resolving when input closes", async () => {
    const { server, release } = demoServer()
    const out = collector()
    const input = feeder()
    input.send(call(1, "slow"))
    input.close()
    let resolved = false
    const done = serveMcpStdio(server, { ...input, writable: out.writable }).then(() =>
      resolved = true
    )
    await new Promise((resolve) => setTimeout(resolve, 10))
    assertEquals([resolved, out.lines.length], [false, 0])
    release()
    await done
    assertEquals(out.lines[0].result, {
      resultType: "complete",
      content: [{ type: "text", text: `"slow done"` }],
    })
  })

  it("answers a bad JSON line with -32700, skips blank lines and keeps going", async () => {
    const { server } = demoServer()
    const out = collector()
    const input = feeder()
    const done = serveMcpStdio(server, { ...input, writable: out.writable })
    input.send("{oops", "", "   ", { jsonrpc: "2.0", id: 3, method: "ping" })
    input.close()
    await done
    assertEquals(out.lines.map((l) => l.error?.code ?? l.id), [-32700, 3])
  })

  it("releases its writer and rejects with the write error when a write fails mid-run", async () => {
    const { server } = demoServer()
    let failed!: () => void
    const writeFailed = new Promise<void>((resolve) => failed = resolve)
    const writable = new WritableStream<Uint8Array>({
      write() {
        failed()
        throw new Error("EPIPE")
      },
    })
    const input = feeder()
    const done = serveMcpStdio(server, { readable: input.readable, writable })
    input.send(call(1, "echo"))
    await writeFailed
    // The failed write settles while the input is still open, so nothing awaits it yet.
    await new Promise((resolve) => setTimeout(resolve, 0))
    input.send(call(2, "echo"))
    input.close()
    await assertRejects(() => done, Error, "EPIPE")
    assertEquals(writable.locked, false)
  })

  it("reads a last line that has no newline", async () => {
    const { server } = demoServer()
    const out = collector()
    const done = serveMcpStdio(server, {
      readable: ReadableStream.from([
        new TextEncoder().encode(`{"jsonrpc":"2.0","id":9,"method":"ping"}`),
      ]),
      writable: out.writable,
    })
    await done
    assertEquals(out.lines, [{ jsonrpc: "2.0", id: 9, result: {} } as never])
  })

  for (const version of LEGACY_PROTOCOL_VERSIONS) {
    const batches = version === "2025-03-26"
    it(`serves initialize ${version}, then list and call, with batches ${batches ? "answered" : "refused"}`, async () => {
      const { server } = demoServer()
      const out = collector()
      const input = feeder()
      const done = serveMcpStdio(server, { ...input, writable: out.writable })
      input.send(
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: version } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo" } },
        [{ jsonrpc: "2.0", id: 4, method: "ping" }, { jsonrpc: "2.0", id: 5, method: "ping" }],
      )
      input.close()
      await done
      // Answers arrive in the order they finish, so look each one up by its id.
      const byId = (id: number | null) => out.lines.find((l) => l.id === id)?.result
      assertEquals((byId(1) as { protocolVersion: string }).protocolVersion, version)
      assertEquals((byId(2) as { tools: unknown[] }).tools.length, 2)
      assertEquals(byId(3), { content: [{ type: "text", text: `{}` }] })
      const batch = out.lines.find((l) => Array.isArray(l) || l.id === null)
      if (batches) assertEquals((batch as unknown as { id: number }[]).map((a) => a.id), [4, 5])
      else assertEquals(batch?.error?.code, -32600)
    })
  }
})
