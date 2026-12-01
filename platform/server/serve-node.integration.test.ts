import { assert } from "@std/assert"
import { describe, it } from "@std/testing/bdd"

import { currentServeHost, serveOver, upgradeOver } from "./_serve-host.ts"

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
