/**
 * `serve`'s `maxWebSocketMessageBytes` over real connections. It needs no container and calls no
 * `Deno.*`, so `deno task test:runtimes` runs it on Node and Bun, besides the integration tier's
 * run on Deno.
 */

import { assert, assertEquals } from "@std/assert"
import { describe, it } from "@std/testing/bdd"

import { serve, type ServeOptions, type Server, upgradeWebSocket } from "./serve.ts"
import { connectTcp, type TcpConnection } from "./tcp.ts"

const LIMIT = 64 * 1024
const TEXT = 0x1
const CONTINUATION = 0x0

/** Rejects when `promise` takes over 20 s: room for a loaded machine. */
async function within<T>(what: string, promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took over 20 s`)), 20_000)
  })
  return await Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

const next = <E extends Event>(target: EventTarget, type: string): Promise<E> =>
  within(
    `the ${type} event`,
    new Promise((resolve) =>
      target.addEventListener(type, (event) => resolve(event as E), { once: true })
    ),
  )

interface TestServer {
  server: Server
  port: number
  /** The length of each message the app received. */
  received: number[]
  binary: ArrayBuffer[]
}

/** Answers a plain request with `plain`, and each socket message with its length. */
async function start(options: Partial<ServeOptions>): Promise<TestServer> {
  let port = 0
  const received: number[] = []
  const binary: ArrayBuffer[] = []
  const server = await serve((request) => {
    if (!request.headers.has("upgrade")) return new Response("plain")
    const { socket, response } = upgradeWebSocket(request, { protocol: "user.1" })
    socket.addEventListener("message", (event) => {
      const data = event.data
      if (data instanceof ArrayBuffer) binary.push(data)
      const length = typeof data === "string" ? data.length : data.byteLength
      received.push(length)
      socket.send(String(length))
    })
    return response
  }, { hostname: "127.0.0.1", port: 0, onListen: (addr) => port = addr.port, ...options })
  return { server, port, received, binary }
}

/** Opens a socket by hand, so a test can send a message and never finish it. */
async function rawSocket(port: number): Promise<TcpConnection> {
  const connection = await connectTcp({ hostname: "127.0.0.1", port })
  await write(connection, [
    new TextEncoder().encode([
      `GET / HTTP/1.1`,
      `Host: 127.0.0.1`,
      `Upgrade: websocket`,
      `Connection: Upgrade`,
      `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==`,
      `Sec-WebSocket-Version: 13`,
      `Sec-WebSocket-Protocol: user.1`,
      ``,
      ``,
    ].join("\r\n")),
  ])
  const reader = connection.readable.getReader()
  const { value } = await reader.read()
  reader.releaseLock()
  assert(new TextDecoder().decode(value).startsWith("HTTP/1.1 101"))
  return connection
}

/** A masked frame header without the "last piece" bit. The zero mask changes no payload byte. */
function unfinishedFrame(opcode: number, length: number): Uint8Array {
  const header = new Uint8Array(14)
  header.set([opcode, 0x80 | 127])
  new DataView(header.buffer).setBigUint64(2, BigInt(length))
  return header
}

/** Writes `chunks`, stopping when the server has hung up. */
async function write(connection: TcpConnection, chunks: Uint8Array[]): Promise<void> {
  const writer = connection.writable.getWriter()
  try {
    for (const chunk of chunks) await writer.write(chunk)
  } catch {
    // The caller waits for the server's end of the connection.
  } finally {
    writer.releaseLock()
  }
}

/** Settles once the server ends the connection, which the test itself never does. */
async function endedByServer(connection: TcpConnection): Promise<void> {
  const reader = connection.readable.getReader()
  try {
    while (!(await reader.read()).done);
  } catch {
    // Reset by the server: ended too.
  }
}

/** Closes the connection. Deno throws when it is closed already, as after the server ended it. */
function release(connection: TcpConnection): void {
  try {
    connection.close()
  } catch {
    // Closed already.
  }
}

it("delivers only the binary payload at the WebSocket message limit", async () => {
  const { server, port, binary } = await start({ maxWebSocketMessageBytes: 2 })
  const client = new WebSocket(`ws://127.0.0.1:${port}/`, "user.1")
  try {
    await next(client, "open")
    const answer = next<MessageEvent>(client, "message")
    client.send(new Uint8Array([0, 255]))
    await answer
    assertEquals(binary[0]?.byteLength, 2)
    assertEquals(new Uint8Array(binary[0]), new Uint8Array([0, 255]))
  } finally {
    client.close()
    await server.shutdown()
  }
})

describe("serve with maxWebSocketMessageBytes, over a real connection", () => {
  it("ends a socket once an unfinished message in pieces passes the limit", async () => {
    const { server, port, received } = await start({ maxWebSocketMessageBytes: LIMIT })
    const connection = await rawSocket(port)
    try {
      const ended = within("ending the socket", endedByServer(connection))
      const piece = new Uint8Array(16 * 1024).fill(97)
      const pieces = Array.from({ length: 64 }, (_, i) => [
        unfinishedFrame(i === 0 ? TEXT : CONTINUATION, piece.length),
        piece,
      ])
      await write(connection, pieces.flat())

      await ended
      assertEquals(received, [])
    } finally {
      release(connection)
      await server.shutdown()
    }
  })

  it("ends a socket on a frame that announces more than the limit, before its bytes", async () => {
    const { server, port, received } = await start({ maxWebSocketMessageBytes: LIMIT })
    const connection = await rawSocket(port)
    try {
      const ended = within("ending the socket", endedByServer(connection))
      await write(connection, [unfinishedFrame(TEXT, LIMIT + 1)])

      await ended
      assertEquals(received, [])
    } finally {
      release(connection)
      await server.shutdown()
    }
  })

  it("delivers a message of exactly the limit, and closes on one byte more", async () => {
    const { server, port, received } = await start({ maxWebSocketMessageBytes: LIMIT })
    const client = new WebSocket(`ws://127.0.0.1:${port}/`, "user.1")
    try {
      await next(client, "open")
      assertEquals(client.protocol, "user.1")

      const answer = next<MessageEvent>(client, "message")
      client.send("a".repeat(LIMIT))
      assertEquals((await answer).data, String(LIMIT))

      const closed = next<CloseEvent>(client, "close")
      client.send("a".repeat(LIMIT + 1))
      const { code } = await closed
      assertEquals(received, [LIMIT])
      assertEquals(code, 1009)
    } finally {
      client.close()
      await server.shutdown()
    }
  })

  it("runs beside a server without the limit, and one signal shuts both down", async () => {
    const controller = new AbortController()
    const { signal } = controller
    const http = await start({ signal })
    const sockets = await start({ signal, maxWebSocketMessageBytes: LIMIT })
    const client = new WebSocket(`ws://127.0.0.1:${sockets.port}/`, "user.1")
    try {
      await next(client, "open")
      const text = async (port: number) => await (await fetch(`http://127.0.0.1:${port}/`)).text()
      assertEquals([await text(http.port), await text(sockets.port)], ["plain", "plain"])

      const closed = next<CloseEvent>(client, "close")
      controller.abort()
      assertEquals((await closed).code, 1001)
      await within("the shutdown", Promise.all([http.server.finished, sockets.server.finished]))
    } finally {
      client.close()
      await Promise.all([http.server.shutdown(), sockets.server.shutdown()])
    }
  })
})
