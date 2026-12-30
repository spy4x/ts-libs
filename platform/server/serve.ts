/**
 * Serve a fetch handler, such as a Hono app's `app.fetch`, and upgrade its requests to WebSockets,
 * on Deno, Node and Bun.
 *
 * - Deno: `Deno.serve` and `Deno.upgradeWebSocket`.
 * - Bun: `Bun.serve`, and `server.upgrade` for a WebSocket.
 * - Node: `node:http`, and the `ws` package for a WebSocket.
 *
 * The handler gets the connection's address as `info.remoteAddr` on every runtime, the way
 * `Deno.serve` passes it, so `serveRemoteAddr` from `@spy4x/platform/rate-limit/hono` reads the
 * peer's IP from the connection itself, never from a header.
 *
 * A server that upgrades sockets sets `maxWebSocketMessageBytes`. On Deno such a server runs on
 * `node:http` and `ws` instead of `Deno.serve`, and answers plain requests more slowly, so an app
 * with much HTTP traffic gives its sockets a port of their own in the same process (the second
 * example). Deno then also needs permission to read two environment variables of `ws`,
 * `--allow-env=WS_NO_BUFFER_UTIL,WS_NO_UTF_8_VALIDATE`, and what is said about Node below holds for
 * that server. Without the option `ws` is never run on Deno.
 *
 * On Deno with `maxWebSocketMessageBytes`:
 *
 * - `ws` sends no automatic pings. Use an application heartbeat to detect and close dead sockets.
 * - Request headers over about 16 KiB get a 431. An absolute URL in the request line gets a 400.
 * - Separate `Cookie` headers reach the handler joined with a comma and a space.
 * - Plain HTTP responses get no automatic `Content-Length`. Idle HTTP keep-alive connections
 *   close after about six seconds.
 *
 * Rare differences between the runtimes:
 *
 * - A handler that upgrades and then answers with a 3xx, 4xx or 5xx status refuses the upgrade on
 *   Deno and Node. Node sends the handler's response; Deno sends the client nothing. On Bun the
 *   upgrade has already gone through by then, and the response is dropped. A 2xx response other
 *   than the one `upgradeWebSocket` returned refuses the upgrade on Deno only; Node and Bun
 *   upgrade.
 * - On Node, the response to any request with an `Upgrade` header, such as `Upgrade: h2c`, is
 *   buffered in full before it is written, and the connection closes after it. Only a WebSocket
 *   handshake can be upgraded.
 * - On Node and on Deno with `maxWebSocketMessageBytes`, `shutdown()` drops connections still
 *   waiting for their first complete request headers after 2 seconds. Requests already being
 *   handled can finish. It gives open WebSockets 2 seconds to finish closing, then drops the
 *   connections still open, so a client that never answers the closing handshake holds it no
 *   longer than that. A large message still on its way to a slow client can lose its tail then.
 *   A socket still in its handshake is not closed by `shutdown()`; it ends when its connection
 *   does.
 * - On Bun, `shutdown()` gives every open connection 2 seconds, then drops those still open, a
 *   request still being answered included. Native Deno's
 *   `shutdown()` closes open WebSockets (`1001`) and waits for every pending request.
 * - On Bun, `idleTimeout` is disabled (`0`) so slow handlers and quiet event streams are not cut;
 *   incoming HTTP request bodies are capped at 128 MiB on Bun (whereas Deno and Node leave body
 *   limits to the handler).
 * - Without `maxWebSocketMessageBytes`, Node and Bun cap a WebSocket message at 64 MiB, and Deno
 *   keeps its built-in behaviour, which has no setting for the size of a whole message. With it, a
 *   client whose message is too large sees its socket close with `1009`, and the server's end of
 *   that socket fires `close` with `1006`.
 * - On Bun, if `ws.send` drops a non-empty message (returns `0`), the server closes the socket
 *   (`1011`) so the client reconnects and catches up.
 *
 * @example
 * ```ts
 * import { Hono } from "hono"
 *
 * const app = new Hono()
 * app.get("/socket", (c) => {
 *   const { socket, response } = upgradeWebSocket(c.req.raw)
 *   socket.addEventListener("message", (event) => socket.send(String(event.data)))
 *   return response
 * })
 * const server = await serve(app.fetch, { hostname: "0.0.0.0", port: 8000 })
 * await server.finished
 * ```
 *
 * @example Sockets on a port of their own, closed by the same signal
 * ```ts
 * const app = (_request: Request) => new Response("hello")
 * const sockets = (request: Request) => {
 *   if (request.headers.get("upgrade") !== "websocket") return new Response(null, { status: 426 })
 *   const { socket, response } = upgradeWebSocket(request)
 *   socket.addEventListener("message", (event) => socket.send(String(event.data)))
 *   return response
 * }
 * const { signal } = new AbortController()
 * const servers = await Promise.all([
 *   serve(app, { hostname: "0.0.0.0", port: 8000, signal }),
 *   serve(sockets, {
 *     hostname: "0.0.0.0",
 *     port: 8001,
 *     signal,
 *     maxWebSocketMessageBytes: 128 * 1024,
 *   }),
 * ])
 * await Promise.all(servers.map((server) => server.finished))
 * ```
 *
 * @module
 */

import { currentServeHost, serveOver, upgradeOver } from "./_serve-host.ts"

/** The connection a request came in on. */
export interface ServeInfo {
  /** The peer's address: its IP and port, taken from the connection. */
  remoteAddr: { hostname: string; port: number }
}

/** A fetch handler: Hono's `app.fetch` is one. */
export type ServeHandler = (request: Request, info: ServeInfo) => Response | Promise<Response>

/** Options for {@link serve}. */
export interface ServeOptions {
  /** The address to listen on, such as `0.0.0.0` or `127.0.0.1`. */
  hostname: string
  /** The port to listen on; `0` picks a free one, which `onListen` reports. */
  port: number
  /** Aborting it shuts the server down, as {@link Server.shutdown} does. */
  signal?: AbortSignal
  /** Called once the server listens. Defaults to logging the address, as `Deno.serve` does. */
  onListen?: (addr: { hostname: string; port: number }) => void
  /**
   * The largest WebSocket message a client may send, in bytes, enforced while the message is still
   * arriving, in one frame or in pieces. A larger one closes its socket. A whole number from 1 to
   * 2147483647; `serve` rejects anything else.
   *
   * Set it on every server that upgrades sockets, somewhat above the limit the app checks itself,
   * such as `maxMessageBytes` of `ConnectionRegistry` in `@spy4x/realtime` (64 KiB), so the app
   * still sees and reports a message slightly over its own limit.
   *
   * On Deno, a server with this option runs on `node:http` and the `ws` package, which answer
   * plain requests more slowly than `Deno.serve`. See the module documentation for serving the
   * sockets on a port of their own.
   */
  maxWebSocketMessageBytes?: number
}

/** A running server. */
export interface Server {
  /** Settles once the server has shut down. */
  finished: Promise<void>
  /** Stops accepting connections, lets pending requests finish, and resolves when it has. */
  shutdown(): Promise<void>
}

/**
 * Listens on `options.hostname` and `options.port` and answers every request with `handler`.
 * Resolves once the server listens, and rejects when it cannot, such as on a port in use.
 */
export function serve(handler: ServeHandler, options: ServeOptions): Promise<Server> {
  return serveOver(currentServeHost())(handler, options)
}

/** Options for {@link upgradeWebSocket}. */
export interface UpgradeWebSocketOptions {
  /** The subprotocol to accept, out of those the client offered in `Sec-WebSocket-Protocol`. */
  protocol?: string
}

/**
 * The server's end of a WebSocket: the members of a standard `WebSocket` it needs. On Deno without
 * a message limit it is Deno's own `WebSocket`. It fires `open`, `message` (text as a string,
 * binary as an `ArrayBuffer`), `close` and `error` events.
 */
export interface ServerWebSocket extends EventTarget {
  /** `0` connecting, `1` open, `2` closing, `3` closed, as `WebSocket.readyState`. */
  readonly readyState: number
  /** Bytes queued by `send` and not yet written to the network. */
  readonly bufferedAmount: number
  /** Sends a frame. Throws while connecting; does nothing once closing or closed. */
  send(data: string | ArrayBuffer | Uint8Array): void
  /** Starts the closing handshake. */
  close(code?: number, reason?: string): void
  /** Listens for `open`, `message`, `close` or `error`, typed by the event name. */
  addEventListener<K extends keyof WebSocketEventMap>(
    type: K,
    listener: (event: WebSocketEventMap[K]) => void,
    options?: boolean | AddEventListenerOptions,
  ): void
  /** Listens for any event by name. */
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void
  /** Removes a listener added for `open`, `message`, `close` or `error`. */
  removeEventListener<K extends keyof WebSocketEventMap>(
    type: K,
    listener: (event: WebSocketEventMap[K]) => void,
    options?: boolean | EventListenerOptions,
  ): void
  /** Removes a listener added for any event by name. */
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void
}

/** What {@link upgradeWebSocket} returns: the socket, and the response the handler must return. */
export interface WebSocketUpgrade {
  /** The socket, connecting until the handler returns `response`. */
  socket: ServerWebSocket
  /** The `101 Switching Protocols` response the handler must return. */
  response: Response
}

/**
 * Upgrades a request that {@link serve} handed to the handler, the way `Deno.upgradeWebSocket`
 * does: the handler returns `response`, and `socket` opens once the handshake completes.
 *
 * Throws when the request is not a WebSocket handshake or has already been upgraded, and on Node
 * and Bun when it did not come from {@link serve}.
 */
export function upgradeWebSocket(
  request: Request,
  options: UpgradeWebSocketOptions = {},
): WebSocketUpgrade {
  return upgradeOver(currentServeHost())(request, options)
}
