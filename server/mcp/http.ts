/**
 * The Streamable HTTP transport for an {@link McpServer}: a function from `Request` to `Response`.
 *
 * @module
 */

import {
  BodyReadTimeoutError,
  PayloadTooLargeError,
  readBoundedText,
} from "@spy4x/net/bounded-body"
import {
  isId,
  isObject,
  type JsonRpcResponse,
  LEGACY_PROTOCOL_VERSIONS,
  McpErrorCode,
  type McpServer,
  type McpSession,
  META_PROTOCOL_VERSION,
  MODERN_PROTOCOL_VERSION,
  rpcError,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "./server.ts"

/** Options for {@link createMcpHttpHandler}. */
export interface McpHttpOptions<C> {
  /** Browser origins allowed to call; a request with any other `Origin` gets 403. Default: none. */
  allowedOrigins?: string[]
  /** Largest request body read, in bytes; a larger one gets 413. Default: 1 MiB. */
  maxBodyBytes?: number
  /** Builds the context handed to tool functions, such as the principal an auth layer resolved. */
  context?: (req: Request) => C | Promise<C>
}

/** The default body cap: far above any tool call, far below what would strain memory. */
export const DEFAULT_MCP_MAX_BODY_BYTES = 1024 * 1024

/**
 * Serve an MCP endpoint over Streamable HTTP: POST only, one JSON answer per request, no sessions.
 * A 2026-07-28 request must carry `MCP-Protocol-Version` equal to its `_meta` revision, `Mcp-Method`
 * equal to its method, and on `tools/call` `Mcp-Name` equal to the tool name. An older request may
 * leave `Mcp-Method` and `Mcp-Name` out, but one that sends them must match the body, every item of
 * a batch included. An older client without the version header is served as 2025-03-26, so its
 * batches work. Authentication stays outside:
 * wrap the returned function with `bearer-auth` or `mcp-oauth`.
 */
export function createMcpHttpHandler<C>(
  server: McpServer<C>,
  options: McpHttpOptions<C> = {},
): (req: Request) => Promise<Response> {
  const allowedOrigins = new Set(options.allowedOrigins ?? [])
  const maxBytes = options.maxBodyBytes ?? DEFAULT_MCP_MAX_BODY_BYTES

  return async (req) => {
    const origin = req.headers.get("origin")
    if (origin !== null && !allowedOrigins.has(origin)) {
      return reply(403, rpcError(null, McpErrorCode.InvalidRequest, "Forbidden origin"))
    }
    if (req.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST" } })
    }

    let body: string
    try {
      body = await readBoundedText(req, { maxBytes })
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        return reply(413, rpcError(null, McpErrorCode.InvalidRequest, "Request body too large"))
      }
      if (err instanceof BodyReadTimeoutError) {
        return reply(408, rpcError(null, McpErrorCode.InvalidRequest, "Request body timed out"))
      }
      throw err
    }
    let message: unknown
    try {
      message = JSON.parse(body)
    } catch {
      return reply(400, rpcError(null, McpErrorCode.ParseError, "Parse error"))
    }

    const header = req.headers.get("mcp-protocol-version")
    const id = isObject(message) && isId(message.id) ? message.id : null
    const metaVersion = isObject(message) && isObject(message.params) &&
        isObject(message.params._meta) && META_PROTOCOL_VERSION in message.params._meta
      ? message.params._meta[META_PROTOCOL_VERSION]
      : undefined
    const context = await options.context?.(req)

    if (metaVersion !== undefined) {
      const mismatch = modernHeaderProblem(req.headers, message as Record<string, unknown>)
      if (mismatch) return reply(400, rpcError(id, McpErrorCode.HeaderMismatch, mismatch))
      const answer = await server.handle(message, { context })
      return answer === undefined ? accepted() : reply(modernStatus(answer), answer)
    }

    if (header === MODERN_PROTOCOL_VERSION) {
      const problem = Array.isArray(message)
        ? rpcError(null, McpErrorCode.InvalidRequest, "Batches need protocol 2025-03-26")
        : rpcError(
          id,
          McpErrorCode.HeaderMismatch,
          `The body has no _meta ${META_PROTOCOL_VERSION}`,
        )
      return reply(400, problem)
    }
    if (header !== null && !LEGACY_PROTOCOL_VERSIONS.includes(header)) {
      return reply(
        400,
        rpcError(id, McpErrorCode.UnsupportedProtocolVersion, "Unsupported protocol version", {
          supported: SUPPORTED_PROTOCOL_VERSIONS,
          requested: header,
        }),
      )
    }
    const items = Array.isArray(message) ? message : [message]
    const naming = items.map((item) => namingHeaderProblem(req.headers, item, false)).find(Boolean)
    if (naming) return reply(400, rpcError(id, McpErrorCode.HeaderMismatch, naming))
    // A legacy client without the header is served as 2025-03-26, as the 2025 revisions allow.
    const session: McpSession = { protocolVersion: header ?? "2025-03-26" }
    const answer = await server.handle(message, { context, session })
    return answer === undefined ? accepted() : reply(200, answer)
  }
}

/** What is wrong with a 2026-07-28 request's headers, or `undefined` when they match the body. */
function modernHeaderProblem(headers: Headers, message: Record<string, unknown>) {
  const params = message.params as Record<string, unknown>
  const meta = params._meta as Record<string, unknown>
  if (headers.get("mcp-protocol-version") !== meta[META_PROTOCOL_VERSION]) {
    return "MCP-Protocol-Version header does not match _meta"
  }
  return namingHeaderProblem(headers, message, true)
}

/**
 * What is wrong with `Mcp-Method` and, on `tools/call`, `Mcp-Name` against one message, or
 * `undefined` when they match. A 2026-07-28 request must send both (`required`); on an older
 * request each is checked only when present, so a gateway that authorises by these headers cannot
 * be shown one tool while the body calls another.
 */
function namingHeaderProblem(headers: Headers, message: unknown, required: boolean) {
  if (!isObject(message) || message.method === undefined) return
  const method = headers.get("mcp-method")
  if ((required || method !== null) && method !== message.method) {
    return "Mcp-Method header does not match the method"
  }
  const name = headers.get("mcp-name")
  const params = isObject(message.params) ? message.params : {}
  if (
    message.method === "tools/call" && (required || name !== null) &&
    decodeName(name) !== params.name
  ) {
    return "Mcp-Name header does not match the tool name"
  }
}

/** Decode an `Mcp-Name` header, which may arrive as `=?base64?<base64 of UTF-8>?=`. */
function decodeName(value: string | null): string | null {
  const encoded = value?.match(/^=\?base64\?([A-Za-z0-9+/=]*)\?=$/)?.[1]
  if (encoded === undefined) return value
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0)),
    )
  } catch {
    return null
  }
}

/** A 2026-07-28 error maps to an HTTP status; a result, including a failed tool, is 200. */
function modernStatus(answer: JsonRpcResponse | JsonRpcResponse[]): number {
  const code = Array.isArray(answer) ? undefined : answer.error?.code
  if (code === undefined) return 200
  if (code === McpErrorCode.MethodNotFound) return 404
  if (code === McpErrorCode.InternalError) return 500
  return 400
}

function accepted(): Response {
  return new Response(null, { status: 202 })
}

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}
