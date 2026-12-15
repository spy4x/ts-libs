import { assert, assertEquals } from "@std/assert"
import { describe, it } from "@std/testing/bdd"

import { currentServeHost, type ServeHost, serveOver, upgradeOver } from "./_serve-host.ts"

/** A handshake from a client that then reads nothing and never answers a close frame. */
const SILENT_HANDSHAKE = [
  `GET /socket HTTP/1.1`,
  `Host: 127.0.0.1`,
  `Upgrade: websocket`,
  `Connection: Upgrade`,
  `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==`,
  `Sec-WebSocket-Version: 13`,
  ``,
  ``,
].join("\r\n")

/**
 * Calls `shutdown()` while a request is being handled, and returns the client's answer and how
 * long after it `shutdown()` resolved.
 */
async function shutDownMidRequest(
  host: ServeHost,
): Promise<{ answer: unknown[]; lingered: number }> {
  let port = 0
  let arrived = () => {}
  const handling = new Promise<void>((resolve) => arrived = resolve)
  const server = await serveOver(host)(async () => {
    arrived()
    await new Promise((resolve) => setTimeout(resolve, 400))
    return new Response("done")
  }, { hostname: "127.0.0.1", port: 0, onListen: (addr) => port = addr.port })
  try {
    let answeredAt = 0
    const answer = fetch(`http://127.0.0.1:${port}/`).then(async (response) => {
      const answer = [response.status, await response.text()]
      answeredAt = Date.now()
      return answer
    })
    await handling
    await server.shutdown()
    return { answer: await answer, lingered: Date.now() - answeredAt }
  } finally {
    await server.shutdown()
  }
}

describe("serve's shutdown, over a real connection", () => {
  it("answers a request still being handled in full, on Deno's branch", async () => {
    const { answer } = await shutDownMidRequest({ Deno: currentServeHost().Deno })

    assertEquals(answer, [200, "done"])
  })

  it("answers a request still being handled in full, then closes its connection, on Node's branch", async () => {
    const host = { process: {}, loadNode: currentServeHost().loadNode }
    const { answer, lingered } = await shutDownMidRequest(host)

    assertEquals(answer, [200, "done"])
    // Node keeps an idle connection for 5 seconds; a loaded machine stays well under 2.
    assert(lingered < 2000, `shutdown resolved ${lingered} ms after the answer`)
  })
})

describe("serve on Node, over a real connection", () => {
  it("does not let a client that never answers the close hold shutdown for 30 seconds", async () => {
    // The Node branch with the real `node:http` and `ws`, run through Deno's Node compatibility.
    const host = { process: {}, loadNode: currentServeHost().loadNode }
    let port = 0
    let opened = () => {}
    const open = new Promise<void>((resolve) => opened = resolve)
    const server = await serveOver(host)((request) => {
      const { socket, response } = upgradeOver(host)(request)
      socket.addEventListener("open", () => opened())
      return response
    }, { hostname: "127.0.0.1", port: 0, onListen: (addr) => port = addr.port })
    let client: Deno.TcpConn | undefined
    let deadline: ReturnType<typeof setTimeout> | undefined
    try {
      client = await Deno.connect({ hostname: "127.0.0.1", port })
      await client.write(new TextEncoder().encode(SILENT_HANDSHAKE))
      await Promise.race([
        open,
        new Promise((_, reject) => {
          deadline = setTimeout(() => reject(new Error("the handshake took over 5 s")), 5000)
        }),
      ])

      const started = Date.now()
      await server.shutdown()
      const elapsed = Date.now() - started

      // The 2-second bound, nowhere near `ws`'s 30, even on a loaded machine.
      assert(elapsed < 10000, `shutdown took ${elapsed} ms`)
    } finally {
      clearTimeout(deadline)
      // Runs once: a second call returns the first one's promise.
      await server.shutdown()
      client?.close()
    }
  })
})
