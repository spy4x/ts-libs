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

/** Resolves once `port` refuses a new request, so a shutdown or abort has taken effect. */
async function refusing(port: number): Promise<void> {
  const deadline = Date.now() + 5_000
  const taken = () =>
    fetch(`http://127.0.0.1:${port}/probe`).then((response) => response.body?.cancel()).then(
      () => true,
      () => false,
    )
  while (await taken()) {
    assert(Date.now() < deadline, "the server still took requests after 5 s")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** Calls `shutdown()` while a request is being handled, and returns the client's answer. */
async function shutDownMidRequest(host: ServeHost): Promise<unknown[]> {
  let port = 0
  let arrived = () => {}
  const handling = new Promise<void>((resolve) => arrived = resolve)
  let release = () => {}
  const held = new Promise<void>((resolve) => release = resolve)
  const server = await serveOver(host)(async (request) => {
    if (request.url.endsWith("/probe")) return new Response("open")
    arrived()
    await held
    return new Response("done")
  }, { hostname: "127.0.0.1", port: 0, onListen: (addr) => port = addr.port })
  try {
    const read = async (response: Response) => [response.status, await response.text()]
    const answer = fetch(`http://127.0.0.1:${port}/`).then(read)
    await handling
    answer.catch(() => {})
    const shutdown = server.shutdown()
    await refusing(port)
    release()
    await shutdown
    return await answer
  } finally {
    release()
    await server.shutdown()
  }
}

describe("serve's shutdown, over a real connection", () => {
  it("answers a request still being handled in full, on Deno's branch", async () => {
    const answer = await shutDownMidRequest({ Deno: currentServeHost().Deno })

    assertEquals(answer, [200, "done"])
  })

  it("answers a request still being handled in full, on Node's branch", async () => {
    const answer = await shutDownMidRequest({ process: {}, loadNode: currentServeHost().loadNode })

    assertEquals(answer, [200, "done"])
  })

  it("answers a request in full when signal aborts, on Deno's branch", async () => {
    const host: ServeHost = { Deno: currentServeHost().Deno }
    const controller = new AbortController()
    const order: string[] = []
    let port = 0
    let arrived = () => {}
    const handling = new Promise<void>((resolve) => arrived = resolve)
    let release = () => {}
    const held = new Promise<void>((resolve) => release = resolve)
    const server = await serveOver(host)(async (request) => {
      if (request.url.endsWith("/probe")) return new Response("open")
      arrived()
      await held
      order.push("answered")
      return new Response("done")
    }, {
      hostname: "127.0.0.1",
      port: 0,
      signal: controller.signal,
      onListen: (addr) => port = addr.port,
    })
    try {
      const finished = server.finished.then(() => order.push("finished"))
      const answer = fetch(`http://127.0.0.1:${port}/`).then(async (response) => {
        return [response.status, await response.text()]
      })
      await handling
      answer.catch(() => {})
      controller.abort()
      await refusing(port)
      release()
      const result = await answer
      await finished

      assertEquals(result, [200, "done"])
      assertEquals(order, ["answered", "finished"])
    } finally {
      release()
      await server.shutdown()
    }
  })

  it("stops immediately when signal is already aborted, on Deno's branch", async () => {
    const host: ServeHost = { Deno: currentServeHost().Deno }
    const controller = new AbortController()
    controller.abort()
    const server = await serveOver(host)(() => new Response("ok"), {
      hostname: "127.0.0.1",
      port: 0,
      signal: controller.signal,
      onListen: () => {},
    })
    let deadline: ReturnType<typeof setTimeout> | undefined
    try {
      const settled = await Promise.race([
        server.finished.then(() => true),
        new Promise<boolean>((resolve) => {
          deadline = setTimeout(() => resolve(false), 3000)
        }),
      ])
      assertEquals(settled, true)
    } finally {
      clearTimeout(deadline)
      await server.shutdown()
    }
  })
})

describe("serve on Node, over a real connection", () => {
  it("bounds shutdown with silent and partial requests while answering a valid one", async () => {
    const host = { process: {}, loadNode: currentServeHost().loadNode }
    const handling = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let port = 0
    const server = await serveOver(host)(async () => {
      handling.resolve()
      await release.promise
      return new Response("done")
    }, { hostname: "127.0.0.1", port: 0, onListen: (addr) => port = addr.port })
    let deadline: ReturnType<typeof setTimeout> | undefined
    try {
      const address = { hostname: "127.0.0.1", port }
      using _silent = await Deno.connect(address)
      using partial = await Deno.connect(address)
      await partial.write(new TextEncoder().encode("GET / HTTP/1.1\r\nHost: local"))
      const answer = fetch(`http://127.0.0.1:${port}/`).then((response) => response.text())
      await handling.promise
      const shutdown = server.shutdown()
      release.resolve()
      assertEquals(await answer, "done")
      await Promise.race([
        shutdown,
        new Promise((_, reject) => {
          deadline = setTimeout(() => reject(new Error("shutdown took over 5 s")), 5000)
        }),
      ])
      await server.finished
    } finally {
      clearTimeout(deadline)
      release.resolve()
      await server.shutdown()
    }
  })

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
