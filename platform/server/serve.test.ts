import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import { FakeTime } from "@std/testing/time"
import { loggedErrors } from "@integration-testing"

import {
  BridgedSocket,
  type BunServeOptions,
  type BunServer,
  type BunSocket,
  type NodeIncoming,
  type NodeModules,
  type NodeOutgoing,
  type NodeRawSocket,
  type NodeWs,
  type ServeHost,
  serveOver,
  upgradeOver,
} from "./_serve-host.ts"
import { serve, type ServeHandler, type ServeInfo } from "./serve.ts"

const OPTIONS = { hostname: "127.0.0.1", port: 8000, onListen: () => {} }

/** Answers with the peer address the handler was given. */
const echoPeer: ServeHandler = (_request, info) => Response.json(info.remoteAddr)

function handshake(url = "http://app.test/socket"): Request {
  return new Request(url, {
    headers: {
      upgrade: "websocket",
      "sec-websocket-protocol": "user.1",
      "x-forwarded-for": "203.0.113.9",
    },
  })
}

function events(socket: EventTarget): string[] {
  const seen: string[] = []
  socket.addEventListener("open", () => seen.push("open"))
  socket.addEventListener(
    "message",
    (event) => seen.push(`message:${(event as MessageEvent).data}`),
  )
  socket.addEventListener("close", (event) => {
    const { code, wasClean } = event as CloseEvent
    seen.push(`close:${code}:${wasClean}`)
  })
  return seen
}

describe("serve on Deno", () => {
  it("hands the handler and options to Deno.serve, and upgrades with Deno.upgradeWebSocket", () => {
    const calls: unknown[] = []
    const response = new Response(null)
    const host: ServeHost = {
      Deno: {
        serve: (options, handler) => {
          calls.push(options, handler)
          return { finished: Promise.resolve(), shutdown: () => Promise.resolve() }
        },
        upgradeWebSocket: (request, options) => {
          calls.push(request.url, options)
          return { socket: new BridgedSocket(), response }
        },
      },
      process: {},
    }

    void serveOver(host)(echoPeer, { hostname: "0.0.0.0", port: 8000 })
    const upgraded = upgradeOver(host)(handshake(), { protocol: "user.1" })

    assertEquals(calls, [
      { hostname: "0.0.0.0", port: 8000 },
      echoPeer,
      "http://app.test/socket",
      { protocol: "user.1" },
    ])
    assertEquals(upgraded.response, response)
  })

  it("does not pass signal to Deno.serve and shuts down once on abort and shutdown", async () => {
    let givenOptions: object | undefined
    let shutdowns = 0
    const denoFinished = Promise.resolve()
    const host: ServeHost = {
      Deno: {
        serve: (options) => {
          givenOptions = options
          return {
            finished: denoFinished,
            shutdown: () => {
              shutdowns++
              return Promise.resolve()
            },
          }
        },
        upgradeWebSocket: () => ({ socket: new BridgedSocket(), response: new Response(null) }),
      },
      process: {},
    }
    const controller = new AbortController()
    const server = await serveOver(host)(echoPeer, {
      hostname: "0.0.0.0",
      port: 8000,
      signal: controller.signal,
    })

    controller.abort()
    await server.shutdown()
    await server.finished

    assertEquals("signal" in givenOptions!, false)
    assertEquals(server.finished, denoFinished)
    assertEquals(shutdowns, 1)
  })

  it("calls server.shutdown() immediately when signal is already aborted", async () => {
    let shutdowns = 0
    const host: ServeHost = {
      Deno: {
        serve: () => ({
          finished: Promise.resolve(),
          shutdown: () => {
            shutdowns++
            return Promise.resolve()
          },
        }),
        upgradeWebSocket: () => ({ socket: new BridgedSocket(), response: new Response(null) }),
      },
      process: {},
    }
    const controller = new AbortController()
    controller.abort()

    await serveOver(host)(echoPeer, {
      hostname: "0.0.0.0",
      port: 8000,
      signal: controller.signal,
    })

    assertEquals(shutdowns, 1)
  })
})

/**
 * A fake `Bun.serve`: keeps the options and answers as a server with this peer. A stop without
 * force settles with `drained`, as Bun's settles once the open connections end; a forced one at
 * once.
 */
function fakeBun(drained: Promise<void> = Promise.resolve()) {
  const upgrades: unknown[] = []
  const stops: unknown[] = []
  let options: BunServeOptions | undefined
  const server: BunServer = {
    requestIP: () => ({ address: "192.0.2.7", port: 40000 }),
    upgrade: (_request, upgrade) => {
      upgrades.push(upgrade.headers)
      return true
    },
    stop: (force) => {
      stops.push(force)
      return force ? undefined : drained
    },
  }
  const host: ServeHost = {
    Bun: {
      serve: (given) => {
        options = given
        return server
      },
    },
    process: {},
  }
  return {
    host,
    server,
    upgrades,
    forced: () => stops,
    options: () => options!,
    stops: () => stops.length,
  }
}

function fakeBunSocket(
  data: BridgedSocket,
  sendResult?: (data: string | ArrayBuffer | Uint8Array) => number,
) {
  const sent: unknown[] = []
  const closed: unknown[] = []
  const socket: BunSocket = {
    data,
    send: (frame) => {
      sent.push(frame)
      return sendResult
        ? sendResult(frame)
        : (typeof frame === "string" ? frame.length : frame.byteLength)
    },
    close: (...args) => void closed.push(args),
  }
  return { socket, sent, closed }
}

describe("serve on Bun", () => {
  it("gives the handler the peer address of the connection, not of a forwarding header", async () => {
    const bun = fakeBun()
    await serveOver(bun.host)(echoPeer, OPTIONS)

    const response = await bun.options().fetch(handshake(), bun.server)

    assertEquals(await response?.json(), { hostname: "192.0.2.7", port: 40000 })
  })

  it("upgrades with the chosen protocol and bridges the socket's frames", async () => {
    const bun = fakeBun()
    let socket: BridgedSocket | undefined
    await serveOver(bun.host)((request) => {
      const upgraded = upgradeOver(bun.host)(request, { protocol: "user.1" })
      socket = upgraded.socket as BridgedSocket
      return upgraded.response
    }, OPTIONS)

    const response = await bun.options().fetch(handshake(), bun.server)
    const seen = events(socket!)
    const ws = fakeBunSocket(socket!)
    bun.options().websocket.open(ws.socket)
    bun.options().websocket.message(ws.socket, "ping")
    socket!.send("pong")
    bun.options().websocket.close(ws.socket, 1000, "bye")

    assertEquals(response, undefined)
    assertEquals(bun.upgrades, [{ "sec-websocket-protocol": "user.1" }])
    assertEquals(ws.sent, ["pong"])
    assertEquals(seen, ["open", "message:ping", "close:1000:true"])
  })

  it("stops the server once, when the signal aborts and again on shutdown", async () => {
    const bun = fakeBun()
    const controller = new AbortController()
    const server = await serveOver(bun.host)(echoPeer, { ...OPTIONS, signal: controller.signal })

    controller.abort()
    await server.shutdown()
    await server.finished

    assertEquals(bun.stops(), 1)
  })

  it("closes open sockets with 1001 on shutdown and stops without dropping any", async () => {
    const bun = fakeBun()
    let socket: BridgedSocket | undefined
    const server = await serveOver(bun.host)((request) => {
      const upgraded = upgradeOver(bun.host)(request)
      socket = upgraded.socket as BridgedSocket
      return upgraded.response
    }, OPTIONS)
    await bun.options().fetch(handshake(), bun.server)
    const ws = fakeBunSocket(socket!)
    bun.options().websocket.open(ws.socket)

    await server.shutdown()

    assertEquals(ws.closed, [[1001, "server shutting down"]])
    assertEquals(bun.forced(), [undefined])
  })

  it("drops the connections still open 2 seconds into shutdown", async () => {
    const bun = fakeBun(new Promise(() => {}))
    const server = await serveOver(bun.host)(echoPeer, OPTIONS)

    using time = new FakeTime()
    let done = false
    const shutdown = server.shutdown().then(() => done = true)
    await time.tickAsync(1999)
    assertEquals([done, bun.forced()], [false, [undefined]])
    await time.tickAsync(1)

    assert(await shutdown)
    assertEquals(bun.forced(), [undefined, true])
  })

  it("drops no connection when they all end before the 2 seconds", async () => {
    const bun = fakeBun()
    const server = await serveOver(bun.host)(echoPeer, OPTIONS)

    using time = new FakeTime()
    await server.shutdown()
    // Past the 2 seconds: a timer left running would force the stop and hold the runtime open.
    await time.tickAsync(2100)

    assertEquals(bun.forced(), [undefined])
  })

  it("hands the message limit the app set to Bun", async () => {
    const bun = fakeBun()
    await serveOver(bun.host)(echoPeer, { ...OPTIONS, maxWebSocketMessageBytes: 1024 })

    assertEquals(bun.options().websocket.maxPayloadLength, 1024)
  })

  it("disables idleTimeout and sets explicit message and body limits", async () => {
    const bun = fakeBun()
    await serveOver(bun.host)(echoPeer, OPTIONS)

    const opts = bun.options()
    assertEquals(opts.idleTimeout, 0)
    assertEquals(opts.maxRequestBodySize, 128 * 1024 * 1024)
    assertEquals(opts.websocket.maxPayloadLength, 64 * 1024 * 1024)
  })

  it("closes the socket with 1011 when ws.send drops a non-empty message", async () => {
    for (const payload of ["hi", new Uint8Array([1, 2]), new ArrayBuffer(2)]) {
      const bun = fakeBun()
      let socket: BridgedSocket | undefined
      await serveOver(bun.host)((request) => {
        const upgraded = upgradeOver(bun.host)(request)
        socket = upgraded.socket as BridgedSocket
        return upgraded.response
      }, OPTIONS)
      await bun.options().fetch(handshake(), bun.server)
      const ws = fakeBunSocket(socket!, () => 0)
      bun.options().websocket.open(ws.socket)

      socket!.send(payload)

      assertEquals(ws.closed, [[1011, "send buffer full"]])
      assertEquals(socket!.readyState, 2)
    }
  })

  it("keeps the socket open when ws.send returns 0 for empty payloads", async () => {
    for (const payload of ["", new Uint8Array(0), new ArrayBuffer(0)]) {
      const bun = fakeBun()
      let socket: BridgedSocket | undefined
      await serveOver(bun.host)((request) => {
        const upgraded = upgradeOver(bun.host)(request)
        socket = upgraded.socket as BridgedSocket
        return upgraded.response
      }, OPTIONS)
      await bun.options().fetch(handshake(), bun.server)
      const ws = fakeBunSocket(socket!, () => 0)
      bun.options().websocket.open(ws.socket)

      socket!.send(payload)

      assertEquals(ws.closed, [])
      assertEquals(socket!.readyState, 1)
    }
  })

  it("keeps the socket open when ws.send returns -1 or a positive byte count", async () => {
    for (const result of [-1, 2]) {
      const bun = fakeBun()
      let socket: BridgedSocket | undefined
      await serveOver(bun.host)((request) => {
        const upgraded = upgradeOver(bun.host)(request)
        socket = upgraded.socket as BridgedSocket
        return upgraded.response
      }, OPTIONS)
      await bun.options().fetch(handshake(), bun.server)
      const ws = fakeBunSocket(socket!, () => result)
      bun.options().websocket.open(ws.socket)

      socket!.send("hi")

      assertEquals(ws.closed, [])
      assertEquals(socket!.readyState, 1)
    }
  })
})

describe("upgradeWebSocket on Node and Bun", () => {
  it("refuses a request that serve did not hand to the handler", () => {
    assertThrows(() => upgradeOver({ process: {} })(handshake()), TypeError, "did not come from")
    assertThrows(() => upgradeOver(fakeBun().host)(handshake()), TypeError, "did not come from")
  })

  it("refuses a plain request handed to the Bun handler", async () => {
    const bun = fakeBun()
    await serveOver(bun.host)((request) => {
      assertThrows(() => upgradeOver(bun.host)(request), TypeError, "not a WebSocket handshake")
      return new Response(null)
    }, OPTIONS)
    const response = await bun.options().fetch(new Request("http://app.test/"), bun.server)
    assertEquals(response?.status, 200)
  })
})

/** A fake `node:http`, `node:stream` and `ws`, driven by the test. */
/** A fake Node host; its server finishes closing once `closed` settles, at once without it. */
function fakeNode(closed?: Promise<void>) {
  const listeners = new Map<string, (...args: never[]) => unknown>()
  const handled: NodeWs[] = []
  const messageLimits: number[] = []
  let chooseProtocol: (req: NodeIncoming) => string | false = () => false
  let closes = 0
  let idleCloses = 0
  const modules: NodeModules = {
    createServer: () => ({
      on: (event: string, listener: (...args: never[]) => unknown) => {
        listeners.set(event, listener)
      },
      once: (event: string, listener: (...args: never[]) => unknown) => {
        listeners.set(event, listener)
      },
      off: () => {},
      listen: () => queueMicrotask(() => (listeners.get("listening") as () => void)()),
      address: () => ({ address: "127.0.0.1", port: 8000 }),
      close: (done) => {
        closes++
        if (closed) closed.then(done)
        else done()
      },
      closeIdleConnections: () => void idleCloses++,
    }),
    STATUS_CODES: { 403: "Forbidden" },
    toWeb: () => new ReadableStream(),
    pipeBody: (body, res, done) => {
      // Node's `pipeline` throws `ERR_STREAM_UNABLE_TO_PIPE` at once into a destroyed response.
      if (res.destroyed) throw new Error(`Cannot pipe to a closed or destroyed stream`)
      new Response(body).text().then((text) => {
        ;(res as FakeOutgoing).body = text
        done()
      })
    },
    createWss: (choose, maxPayload) => {
      chooseProtocol = choose
      messageLimits.push(maxPayload)
      return {
        handleUpgrade: (_req, _socket, _head, done) => handled[0] && done(handled[0]),
      }
    },
  }
  const host: ServeHost = { process: {}, loadNode: () => Promise.resolve(modules) }
  return {
    host,
    handled,
    messageLimits,
    closes: () => closes,
    idleCloses: () => idleCloses,
    connect: listeners.get.bind(listeners, "connection") as () => (socket: NodeRawSocket) => void,
    chooseProtocol: (req: NodeIncoming) => chooseProtocol(req),
    request: listeners.get.bind(listeners, "request") as () => (
      req: NodeIncoming,
      res: NodeOutgoing,
    ) => Promise<void>,
    upgrade: listeners.get.bind(listeners, "upgrade") as () => (
      req: NodeIncoming,
      socket: NodeRawSocket,
      head: Uint8Array,
    ) => Promise<void>,
  }
}

interface FakeOutgoing extends NodeOutgoing {
  statusCode?: number
  headers: string[]
  body?: string
  destroyed: boolean
  /** Fires the listener `serve` gave for "close", as Node does when the client hangs up. */
  hangUp(): void
  /** Fires the "close" listener once the response is written, as Node does. */
  finish(): void
}

function incoming(headers: Record<string, string>, url = "/socket"): NodeIncoming {
  return {
    method: "GET",
    url,
    headers,
    rawHeaders: Object.entries(headers).flat(),
    socket: { ...rawSocket().socket, remoteAddress: "192.0.2.7", remotePort: 40000 },
  }
}

/** A fake `ServerResponse`; like Node's, `writeHead` throws on a control character. */
function outgoing(): FakeOutgoing {
  let onClose = () => {}
  const res: FakeOutgoing = {
    writableFinished: false,
    headersSent: false,
    destroyed: false,
    headers: [],
    writeHead: (status, headers) => {
      if (headers.some((value) => [...value].some((c) => c < " " && c !== "\t"))) {
        throw new TypeError(`Invalid character in header content`)
      }
      Object.assign(res, { statusCode: status, headers, headersSent: true })
    },
    end: (body = "") => void (res.body = body),
    destroy: () => void (res.destroyed = true),
    on: (_event, listener) => void (onClose = listener),
    hangUp: () => {
      res.destroyed = true
      onClose()
    },
    finish: () => {
      Object.assign(res, { writableFinished: true })
      onClose()
    },
  }
  return res
}

function rawSocket() {
  const written: string[] = []
  const listeners = new Map<string, () => void>()
  const socket: NodeRawSocket = {
    on: (event, listener) => void listeners.set(event, listener),
    end: (data, done) => {
      written.push(new TextDecoder().decode(data))
      done()
    },
    destroy: () => void written.push("destroyed"),
  }
  return { socket, written, hangUp: () => listeners.get("close")?.() }
}

/**
 * A fake `ws` socket that keeps its listeners and what `close` was called with. Like a client
 * that never answers, `close` never ends it; `terminate` does, and settles `terminated`.
 */
function fakeWs() {
  const on = new Map<string, (...args: never[]) => void>()
  const sent: unknown[] = []
  const closed: unknown[] = []
  let ended = () => {}
  const terminated = new Promise<void>((resolve) => ended = resolve)
  const ws = {
    bufferedAmount: 0,
    send: (data) => void sent.push(data),
    close: (...args) => void closed.push(args),
    terminate: () => {
      ;(on.get("close") as ((code: number, reason: Uint8Array) => void) | undefined)?.(
        1006,
        new Uint8Array(),
      )
      ended()
    },
    on: (event: string, listener: (...args: never[]) => void) => void on.set(event, listener),
  } as NodeWs
  return { ws, on, sent, closed, terminated }
}

/** A handler that upgrades every request and hands its socket to `keep`. */
function upgrading(host: ServeHost, keep: (socket: BridgedSocket) => void): ServeHandler {
  return (request) => {
    const upgraded = upgradeOver(host)(request, { protocol: "user.1" })
    keep(upgraded.socket as BridgedSocket)
    return upgraded.response
  }
}

describe("serve on Node", () => {
  it("gives the handler the peer address of the connection, not of a forwarding header", async () => {
    const node = fakeNode()
    let info: ServeInfo | undefined
    await serveOver(node.host)((_request, given) => {
      info = given
      return new Response("hello")
    }, OPTIONS)

    await node.request()(
      incoming({ host: "app.test", "x-forwarded-for": "203.0.113.9" }),
      outgoing(),
    )

    assertEquals(info?.remoteAddr, { hostname: "192.0.2.7", port: 40000 })
  })

  it("writes each Set-Cookie header on its own line, then the body", async () => {
    const node = fakeNode()
    await serveOver(node.host)(() => {
      const headers = new Headers([["set-cookie", "a=1"], ["set-cookie", "b=2"]])
      return new Response("hello", { headers })
    }, OPTIONS)
    const res = outgoing()

    await node.request()(incoming({ host: "app.test" }), res)

    assertEquals(res.headers.filter((_, i) => res.headers[i - 1] === "set-cookie"), ["a=1", "b=2"])
    assertEquals(res.body, "hello")
  })

  it("refuses the upgrade and closes the app's socket when the handler upgrades, then answers 4xx", async () => {
    const node = fakeNode()
    const ws = fakeWs()
    node.handled.push(ws.ws)
    let socket: BridgedSocket | undefined
    await serveOver(node.host)((request) => {
      socket = upgradeOver(node.host)(request).socket as BridgedSocket
      return new Response("no", { status: 403 })
    }, OPTIONS)
    const raw = rawSocket()

    await node.upgrade()(
      incoming({ host: "app.test", upgrade: "websocket" }),
      raw.socket,
      new Uint8Array(),
    )

    assertEquals(raw.written.at(0)?.startsWith("HTTP/1.1 403 Forbidden\r\n"), true)
    assertEquals(socket?.readyState, 3)
  })

  it("refuses the upgrade and closes the app's socket on a 3xx after upgrading", async () => {
    const node = fakeNode()
    const ws = fakeWs()
    node.handled.push(ws.ws)
    let socket: BridgedSocket | undefined
    await serveOver(node.host)((request) => {
      socket = upgradeOver(node.host)(request).socket as BridgedSocket
      return new Response(null, { status: 302, headers: { location: "/sign-in" } })
    }, OPTIONS)
    const raw = rawSocket()

    await node.upgrade()(
      incoming({ host: "app.test", upgrade: "websocket" }),
      raw.socket,
      new Uint8Array(),
    )

    assertEquals(raw.written.at(0)?.startsWith("HTTP/1.1 302 "), true)
    assertEquals(raw.written.at(0)?.includes("location: /sign-in\r\n"), true)
    assertEquals(socket?.readyState, 3)
  })

  it("refuses a Host header that would move the path, without calling the handler", async () => {
    const node = fakeNode()
    let called = false
    await serveOver(node.host)(() => {
      called = true
      return new Response("ok")
    }, OPTIONS)
    const res = outgoing()

    await node.request()(incoming({ host: "evil.test/admin?" }, "/"), res)

    assertEquals([res.statusCode, called], [400, false])
  })

  it("writes the app's refusal of an upgrade to the raw socket", async () => {
    const node = fakeNode()
    await serveOver(node.host)(() => new Response("no", { status: 403 }), OPTIONS)
    const raw = rawSocket()

    await node.upgrade()(
      incoming({ host: "app.test", upgrade: "websocket" }),
      raw.socket,
      new Uint8Array(),
    )

    assertEquals(raw.written, [
      "HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain;charset=UTF-8\r\n" +
      "content-length: 2\r\nconnection: close\r\n\r\nno",
      "destroyed",
    ])
  })

  it("hands an accepted upgrade to ws with the chosen protocol and bridges its frames", async () => {
    const node = fakeNode()
    const on = new Map<string, (...args: never[]) => void>()
    const sent: unknown[] = []
    node.handled.push({
      bufferedAmount: 0,
      send: (data) => void sent.push(data),
      close: () => {},
      on: (event: string, listener: (...args: never[]) => void) => void on.set(event, listener),
    } as NodeWs)
    let socket: BridgedSocket | undefined
    await serveOver(node.host)((request) => {
      const upgraded = upgradeOver(node.host)(request, { protocol: "user.1" })
      socket = upgraded.socket as BridgedSocket
      return upgraded.response
    }, OPTIONS)
    const req = incoming({ host: "app.test", upgrade: "websocket" })
    const raw = rawSocket()

    await node.upgrade()(req, raw.socket, new Uint8Array())
    const seen = events(socket!)
    ;(on.get("message") as (data: Uint8Array, binary: boolean) => void)(
      new TextEncoder().encode("ping"),
      false,
    )
    socket!.send("pong")
    ;(on.get("close") as (code: number, reason: Uint8Array) => void)(1006, new Uint8Array())

    assertEquals(node.chooseProtocol(req), "user.1")
    assertEquals(raw.written, [])
    assertEquals(sent, ["pong"])
    assertEquals(seen, ["message:ping", "close:1006:false"])
  })

  it("aborts the request's signal and writes nothing when the client hangs up first", async () => {
    const node = fakeNode()
    const res = outgoing()
    let signal: AbortSignal | undefined
    await serveOver(node.host)((request) => {
      signal = request.signal
      res.hangUp()
      return new Response("late")
    }, OPTIONS)

    await node.request()(incoming({ host: "app.test" }, "/slow"), res)

    assertEquals([signal?.aborted, res.statusCode, res.body], [true, undefined, undefined])
  })

  it("answers 500, logs the refusal and keeps serving when Node refuses a response header", async () => {
    const node = fakeNode()
    // What Hono's `c.redirect(next)` answers for `?next=%2Fhome%01x`.
    const redirect = () => new Response(null, { status: 302, headers: { location: "/home\x01x" } })
    await serveOver(node.host)(redirect, OPTIONS)
    const res = outgoing()

    const logged = await loggedErrors(() =>
      node.request()(incoming({ host: "app.test" }, "/login"), res)
    )

    assertEquals([res.statusCode, res.body], [500, "Internal Server Error"])
    assertEquals(logged.map(([error]) => (error as Error).message), [
      "Invalid character in header content",
    ])
  })

  it("destroys the raw socket and logs why when a refused upgrade's response cannot be read", async () => {
    const node = fakeNode()
    const failing = new ReadableStream({ pull: (c) => c.error(new Error("body failed")) })
    await serveOver(node.host)(() => new Response(failing, { status: 403 }), OPTIONS)
    const raw = rawSocket()

    const logged = await loggedErrors(() =>
      node.upgrade()(
        incoming({ host: "app.test", upgrade: "websocket" }),
        raw.socket,
        new Uint8Array(),
      )
    )

    assertEquals(raw.written, ["destroyed"])
    assertEquals(logged.map(([error]) => (error as Error).message), ["body failed"])
  })

  it("closes the app's socket with 1006 when ws refuses the handshake", async () => {
    const node = fakeNode()
    let socket: BridgedSocket | undefined
    await serveOver(node.host)(upgrading(node.host, (given) => socket = given), OPTIONS)
    const raw = rawSocket()

    await node.upgrade()(
      incoming({ host: "app.test", upgrade: "websocket" }),
      raw.socket,
      new Uint8Array(),
    )
    const seen = events(socket!)
    raw.hangUp()

    assertEquals(seen, ["close:1006:false"])
  })

  it("closes open sockets with 1001 on shutdown", async () => {
    const node = fakeNode()
    const ws = fakeWs()
    node.handled.push(ws.ws)
    const server = await serveOver(node.host)(upgrading(node.host, () => {}), OPTIONS)
    await node.upgrade()(
      incoming({ host: "app.test", upgrade: "websocket" }),
      rawSocket().socket,
      new Uint8Array(),
    )

    await server.shutdown()

    assertEquals(ws.closed, [[1001, "server shutting down"]])
  })

  it("drops only connections still awaiting their first request after 2 seconds", async () => {
    const closed = Promise.withResolvers<void>()
    const node = fakeNode(closed.promise)
    const release = Promise.withResolvers<Response>()
    const server = await serveOver(node.host)(() => release.promise, OPTIONS)
    const pending = rawSocket()
    const active = rawSocket()
    const gone = rawSocket()
    node.connect()(pending.socket)
    node.connect()(active.socket)
    node.connect()(gone.socket)
    gone.hangUp()
    const req = { ...incoming({ host: "app.test" }), socket: active.socket }
    const request = node.request()(req, outgoing())

    using time = new FakeTime()
    const shutdown = server.shutdown()
    await time.tickAsync(1999)
    assertEquals(pending.written, [])
    await time.tickAsync(1)
    assertEquals(pending.written, ["destroyed"])
    assertEquals(active.written, [])
    assertEquals(gone.written, [])
    release.resolve(new Response(null))
    await request
    closed.resolve()
    await shutdown
  })

  it("drops a socket whose client never answers the close 2 seconds into shutdown", async () => {
    const ws = fakeWs()
    const node = fakeNode(ws.terminated)
    node.handled.push(ws.ws)
    const server = await serveOver(node.host)(upgrading(node.host, () => {}), OPTIONS)
    const raw = rawSocket()
    node.connect()(raw.socket)
    await node.upgrade()(
      incoming({ host: "app.test", upgrade: "websocket" }),
      raw.socket,
      new Uint8Array(),
    )

    using time = new FakeTime()
    let done = false
    const shutdown = server.shutdown().then(() => done = true)
    // Not before the 2 seconds, then at once rather than after `ws`'s 30. With nothing left to
    // fire, a shutdown that waits on would end the test with a pending promise.
    await time.tickAsync(1999)
    assertEquals([done, ws.closed], [false, [[1001, "server shutting down"]]])
    await time.tickAsync(1)

    assert(await shutdown)
    assertEquals(raw.written, [])
  })

  it("stops the shutdown timer once the server has closed", async () => {
    const ws = fakeWs()
    const node = fakeNode()
    node.handled.push(ws.ws)
    const server = await serveOver(node.host)(upgrading(node.host, () => {}), OPTIONS)
    await node.upgrade()(
      incoming({ host: "app.test", upgrade: "websocket" }),
      rawSocket().socket,
      new Uint8Array(),
    )

    using time = new FakeTime()
    await server.shutdown()
    let outcome = "left alone"
    ws.terminated.then(() => outcome = "terminated")
    // Past the 2 seconds: a timer left running would terminate the socket and hold Node open.
    await time.tickAsync(2100)

    assertEquals(outcome, "left alone")
  })

  it("closes a connection a response leaves idle during shutdown, not keeping it", async () => {
    let closeServer = () => {}
    const node = fakeNode(new Promise((resolve) => closeServer = resolve))
    let answer = (_response: Response) => {}
    const server = await serveOver(node.host)(
      () => new Promise((resolve) => answer = resolve),
      OPTIONS,
    )
    const res = outgoing()
    const request = node.request()(incoming({ host: "app.test" }, "/slow"), res)
    const shutdown = server.shutdown()
    const atShutdown = node.idleCloses()

    answer(new Response(null))
    await request
    res.finish()

    assertEquals([atShutdown, node.idleCloses()], [1, 2])
    closeServer()
    await shutdown
  })

  it("keeps a connection alive after its response while the server runs", async () => {
    const node = fakeNode(Promise.resolve())
    await serveOver(node.host)(() => new Response(null), OPTIONS)
    const res = outgoing()

    await node.request()(incoming({ host: "app.test" }, "/"), res)
    res.finish()

    assertEquals(node.idleCloses(), 0)
  })

  it("closes the server once, when the signal aborts and again on shutdown", async () => {
    const node = fakeNode()
    const controller = new AbortController()
    const server = await serveOver(node.host)(echoPeer, { ...OPTIONS, signal: controller.signal })

    controller.abort()
    await server.shutdown()
    await server.finished

    assertEquals(node.closes(), 1)
  })
})

describe("serve's message limit", () => {
  for (const runtime of ["Deno", "Node", "Bun"]) {
    it(`rejects a second upgrade during and after the handler on ${runtime}`, async () => {
      const node = fakeNode()
      const bun = fakeBun()
      const host = runtime === "Bun" ? bun.host : node.host
      if (runtime === "Deno") {
        host.Deno = {
          serve: () => {
            throw new Error("expected node:http")
          },
          upgradeWebSocket: () => ({ socket: new BridgedSocket(), response: new Response(null) }),
        }
      }
      const upgrade = upgradeOver(host)
      const requests: Request[] = []
      const errors: unknown[] = []
      await serveOver(host)((request) => {
        const { response } = upgrade(request)
        requests.push(request)
        try {
          upgrade(request)
        } catch (error) {
          errors.push(error)
        }
        return response
      }, { ...OPTIONS, maxWebSocketMessageBytes: 1024 })

      for (let i = 0; i < 2; i++) {
        if (runtime === "Bun") await bun.options().fetch(handshake(), bun.server)
        else {
          const req = incoming({ host: "app.test", upgrade: "websocket" })
          await node.upgrade()(req, rawSocket().socket, new Uint8Array())
        }
      }
      assertEquals(requests.length, 2)
      assertEquals(errors.map((error) => error instanceof TypeError), [true, true])
      for (const request of requests) assertThrows(() => upgrade(request), TypeError)
    })
  }

  it("is 64 MiB on Node when the app sets none, and otherwise the app's", async () => {
    const node = fakeNode()
    await serveOver(node.host)(echoPeer, OPTIONS)
    await serveOver(node.host)(echoPeer, { ...OPTIONS, maxWebSocketMessageBytes: 1024 })

    assertEquals(node.messageLimits, [64 * 1024 * 1024, 1024])
  })

  it("refuses a limit that ws would read as no limit at all", async () => {
    for (const maxWebSocketMessageBytes of [0, -1, 0.5, NaN, Infinity, 2 ** 31]) {
      const node = fakeNode()
      await assertRejects(
        () => serveOver(node.host)(echoPeer, { ...OPTIONS, maxWebSocketMessageBytes }),
        RangeError,
        "maxWebSocketMessageBytes must be a whole number",
      )
    }
  })

  it("loads node:http and ws on Deno only for a server that has one", async () => {
    let served = 0
    let loaded = 0
    const node = fakeNode()
    const host: ServeHost = {
      ...node.host,
      Deno: {
        serve: () => {
          served++
          return { finished: Promise.resolve(), shutdown: () => Promise.resolve() }
        },
        upgradeWebSocket: () => ({ socket: new BridgedSocket(), response: new Response(null) }),
      },
      loadNode: () => {
        loaded++
        return node.host.loadNode!()
      },
    }

    await serveOver(host)(echoPeer, OPTIONS)
    assertEquals([served, loaded], [1, 0])

    await serveOver(host)(echoPeer, { ...OPTIONS, maxWebSocketMessageBytes: 1024 })
    assertEquals([served, loaded], [1, 1])
  })
})

describe("BridgedSocket", () => {
  it("refuses to send before the handshake completes", () => {
    assertThrows(() => new BridgedSocket().send("early"), DOMException, "not open yet")
  })

  it("closes on open when the app closed it while connecting, and fires no open", () => {
    const socket = new BridgedSocket()
    const seen = events(socket)
    const closed: unknown[] = []
    socket.close(4000, "gone")

    socket.opened({
      send: () => {},
      close: (...args) => closed.push(args),
      bufferedAmount: () => 0,
    })

    assertEquals([closed, seen, socket.readyState], [[[4000, "gone"]], [], 2])
  })

  it("dispatches close with code, reason and wasClean when CloseEvent is unavailable", () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "CloseEvent")
    Object.defineProperty(globalThis, "CloseEvent", {
      value: undefined,
      configurable: true,
      writable: true,
    })
    try {
      const clean = new BridgedSocket()
      const cleanEvents: Array<{ code: number; reason: string; wasClean: boolean }> = []
      clean.addEventListener("close", (event) => {
        const { code, reason, wasClean } = event as CloseEvent
        cleanEvents.push({ code, reason, wasClean })
      })
      clean.closed(1000, "bye")
      clean.closed(1006, "ignored")

      const dropped = new BridgedSocket()
      const droppedEvents: Array<{ code: number; reason: string; wasClean: boolean }> = []
      dropped.addEventListener("close", (event) => {
        const { code, reason, wasClean } = event as CloseEvent
        droppedEvents.push({ code, reason, wasClean })
      })
      dropped.closed(1006, "")

      assertEquals(cleanEvents, [{ code: 1000, reason: "bye", wasClean: true }])
      assertEquals(droppedEvents, [{ code: 1006, reason: "", wasClean: false }])
    } finally {
      if (descriptor) Object.defineProperty(globalThis, "CloseEvent", descriptor)
      else delete (globalThis as { CloseEvent?: unknown }).CloseEvent
    }
  })
})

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

/** Whether this runtime may open a connection: Deno's unit tier runs without `--allow-net`. */
const NET = typeof Deno === "undefined" ||
  Deno.permissions.querySync({ name: "net", host: "127.0.0.1" }).state === "granted"

// Last in the file: Node's `fetch` finishes with its connection after the test ends, and the
// timers it sets then must not be the `FakeTime` of a later test, which have no `unref`.
describe("serve, over a real connection", () => {
  it({
    name: "answers a request still being handled at shutdown in full, then stops without lingering",
    // Deno's unit tier has no net permission; `serve-node.integration.test.ts` runs this check
    // on Deno's branch and Node's there. `deno task test:runtimes` runs it on Node and Bun.
    ignore: !NET,
    fn: async () => {
      let port = 0
      let arrived = () => {}
      const handling = new Promise<void>((resolve) => arrived = resolve)
      let release = () => {}
      const held = new Promise<void>((resolve) => release = resolve)
      const server = await serve(async (request) => {
        if (request.url.endsWith("/probe")) return new Response("open")
        arrived()
        await held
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
        answer.catch(() => {})
        const shutdown = server.shutdown()
        await refusing(port)
        release()
        await shutdown
        const stoppedAt = Date.now()

        assertEquals(await answer, [200, "done"])
        const lingered = stoppedAt - answeredAt
        // Node's keep-alive connection, left open, held a shutdown about 3 seconds past the
        // answer; closed, it takes milliseconds, so 2 seconds is slack for a loaded machine.
        assert(lingered < 2000, `shutdown resolved ${lingered} ms after the answer`)
      } finally {
        release()
        await server.shutdown()
      }
    },
  })
})
