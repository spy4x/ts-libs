/**
 * The transport-free MCP protocol core: tools, both protocol eras, and JSON-RPC framing.
 *
 * @module
 */

/** The current, stateless protocol revision. */
export const MODERN_PROTOCOL_VERSION = "2026-07-28"

/** Revisions served through the `initialize` handshake, newest first. */
export const LEGACY_PROTOCOL_VERSIONS: readonly string[] = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]

/** Every revision this handler speaks, newest first. */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [
  MODERN_PROTOCOL_VERSION,
  ...LEGACY_PROTOCOL_VERSIONS,
]

/**
 * The one revision with JSON-RPC batches: added in 2025-03-26, removed in 2025-06-18.
 *
 * @deprecated Removed in 2.0; internal.
 */
export const BATCH_PROTOCOL_VERSION = "2025-03-26"

/**
 * Most messages one batch may hold; a larger batch is refused whole, before any is run.
 *
 * @deprecated Removed in 2.0; internal.
 */
export const MAX_BATCH_SIZE = 20

/** The `_meta` key a 2026-07-28 request names its revision with. */
export const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion"
/** The `_meta` key a 2026-07-28 request carries the client's capabilities in. */
export const META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities"
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo"

/**
 * How long a client may cache `server/discover` and `tools/list`. Zero, because a deploy can change
 * the tool list at any time and the list call is cheap.
 *
 * @deprecated Removed in 2.0; internal.
 */
export const CACHE_TTL_MS = 0
/**
 * `private`, because a tool list may depend on who is asking.
 *
 * @deprecated Removed in 2.0; internal.
 */
export const CACHE_SCOPE = "private"

/** JSON-RPC and MCP error codes this handler answers with. */
export enum McpErrorCode {
  ParseError = -32700,
  InvalidRequest = -32600,
  MethodNotFound = -32601,
  InvalidParams = -32602,
  InternalError = -32603,
  /** A Streamable HTTP header is missing or disagrees with the body. */
  HeaderMismatch = -32020,
  UnsupportedProtocolVersion = -32022,
}

/** A JSON-RPC error object. */
export interface JsonRpcError {
  /** The JSON-RPC error code, such as `-32602` for invalid params. */
  code: number
  /** A short description of the error. */
  message: string
  /** Further detail, such as validation problems. */
  data?: unknown
}

/** A JSON-RPC response: `result` on success, `error` on failure. */
export interface JsonRpcResponse {
  /** Always `"2.0"`. */
  jsonrpc: "2.0"
  /** The id of the request this answers; null when it could not be read. */
  id: string | number | null
  /** The answer, on success. */
  result?: unknown
  /** The error, on failure. */
  error?: JsonRpcError
}

/** A JSON Schema describing an object, as MCP requires for `inputSchema` and `outputSchema`. */
export interface JsonSchemaObject {
  /** Always `"object"`. */
  type: "object"
  /** The schema of each property. */
  properties?: Record<string, unknown>
  /** The properties that must be present. */
  required?: string[]
  /** Whether, or how, other properties are allowed. */
  additionalProperties?: unknown
  /** Any other JSON Schema keyword. */
  [keyword: string]: unknown
}

/** A tool as `tools/list` shows it. */
export interface McpToolDefinition {
  /** The tool's name in `tools/list` and `tools/call`. */
  name: string
  /** A human-readable name for clients that show one. */
  title?: string
  /** What the tool does, for the model. */
  description?: string
  /** The schema the call's `arguments` must match. */
  inputSchema: JsonSchemaObject
  /** When set, a successful call also returns its value as `structuredContent`. */
  outputSchema?: JsonSchemaObject
  /** MCP tool annotations, such as `readOnlyHint`. */
  annotations?: Record<string, unknown>
}

/**
 * A tool's function. Its return value becomes the result text as JSON; a thrown error or a returned
 * `{ error: string }` becomes a result with `isError: true`.
 */
export type McpToolFn<C> = (args: Record<string, unknown>, context: C) => unknown

/** Who the server says it is. */
export interface McpServerInfo {
  /** The server's name. */
  name: string
  /** The server's version. */
  version: string
  /** Shown to the model by clients that support it. */
  instructions?: string
}

/**
 * Legacy state: the revision `initialize` negotiated. The caller owns it, one per connection; the
 * stdio loop keeps one per process, and the HTTP handler builds one per request from its headers.
 */
export interface McpSession {
  /** The protocol revision `initialize` agreed on, unset before it ran. */
  protocolVersion?: string
}

/** What `handle` passes along with a message. */
export interface McpHandleOptions<C> {
  /** Handed to every tool function, such as the authenticated principal. */
  context?: C
  /** The connection's legacy state, which `initialize` writes and later messages read. */
  session?: McpSession
}

/** A protocol server: register tools, then hand it parsed JSON-RPC messages. */
export interface McpServer<C> {
  /** Add a tool. Tools are listed in registration order; a second tool with the same name throws. */
  tool(definition: McpToolDefinition, fn: McpToolFn<C>): void
  /**
   * Answer one parsed JSON-RPC message or batch. Resolves to `undefined` when nothing is to be
   * sent: a notification, a client's response, or a batch of only those.
   */
  handle(
    message: unknown,
    options?: McpHandleOptions<C>,
  ): Promise<JsonRpcResponse | JsonRpcResponse[] | undefined>
}

/** Thrown inside the handler to answer with a JSON-RPC error. */
class RpcFailure extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message)
  }
}

/** A parsed JSON object. */
interface Json {
  [key: string]: unknown
}

/** 2026-07-28 has no batches, so an item that names that revision is refused inside one. */
const MODERN_IN_BATCH = "A 2026-07-28 request cannot be part of a batch"

/** True for a message whose `params._meta` names its revision: a 2026-07-28 request. */
function isModern(message: unknown): message is Json & { params: { _meta: Json } } {
  return isObject(message) && isObject(message.params) && isObject(message.params._meta) &&
    META_PROTOCOL_VERSION in message.params._meta
}

/**
 * Create an MCP server that speaks 2026-07-28 statelessly and the `initialize` handshake of the
 * older revisions.
 */
export function createMcpServer<C = undefined>(info: McpServerInfo): McpServer<C> {
  const tools = new Map<string, { definition: McpToolDefinition; fn: McpToolFn<C> }>()

  async function callTool(params: Json, context: C): Promise<Json> {
    if (typeof params.name !== "string") {
      throw new RpcFailure(McpErrorCode.InvalidParams, "Missing tool name")
    }
    const tool = tools.get(params.name)
    if (!tool) throw new RpcFailure(McpErrorCode.InvalidParams, `Unknown tool: ${params.name}`)
    const args = params.arguments === undefined ? {} : params.arguments
    const problem = checkArguments(args, tool.definition.inputSchema)
    if (problem) return { content: [text(problem)], isError: true }
    try {
      const value = await tool.fn(args as Json, context)
      const failed = isObject(value) && typeof value.error === "string"
      const serialized = JSON.stringify(value)
      const result: Json = { content: [text(serialized ?? "null")] }
      if (failed) result.isError = true
      else if (tool.definition.outputSchema) {
        // MCP wants an object here. Judged on the JSON the client gets, so an array, `null`, a
        // scalar or a `Date` (sent as a string) stays in the text only.
        const sent = serialized === undefined ? undefined : JSON.parse(serialized)
        if (isObject(sent)) result.structuredContent = sent
      }
      return result
    } catch (err) {
      return { content: [text(err instanceof Error ? err.message : String(err))], isError: true }
    }
  }

  const listTools = () => [...tools.values()].map((t) => t.definition)

  async function modern(method: string, params: Json, meta: Json, context: C): Promise<Json> {
    const requested = meta[META_PROTOCOL_VERSION]
    if (requested !== MODERN_PROTOCOL_VERSION) {
      throw new RpcFailure(
        McpErrorCode.UnsupportedProtocolVersion,
        "Unsupported protocol version",
        { supported: SUPPORTED_PROTOCOL_VERSIONS, requested },
      )
    }
    if (!isObject(meta[META_CLIENT_CAPABILITIES])) {
      throw new RpcFailure(McpErrorCode.InvalidParams, `Missing _meta ${META_CLIENT_CAPABILITIES}`)
    }
    const cache = { ttlMs: CACHE_TTL_MS, cacheScope: CACHE_SCOPE }
    switch (method) {
      case "server/discover":
        return {
          resultType: "complete",
          supportedVersions: SUPPORTED_PROTOCOL_VERSIONS,
          capabilities: { tools: {} },
          ...(info.instructions === undefined ? {} : { instructions: info.instructions }),
          _meta: { [META_SERVER_INFO]: { name: info.name, version: info.version } },
          ...cache,
        }
      case "tools/list":
        return { resultType: "complete", tools: listTools(), ...cache }
      case "tools/call":
        return { resultType: "complete", ...(await callTool(params, context)) }
    }
    throw new RpcFailure(McpErrorCode.MethodNotFound, `Method not found: ${method}`)
  }

  async function legacy(method: string, params: Json, context: C, session?: McpSession) {
    switch (method) {
      case "initialize": {
        const requested = params.protocolVersion
        const protocolVersion = typeof requested === "string" &&
            LEGACY_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : LEGACY_PROTOCOL_VERSIONS[0]
        if (session) session.protocolVersion = protocolVersion
        return {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: info.name, version: info.version },
          ...(info.instructions === undefined ? {} : { instructions: info.instructions }),
        }
      }
      case "ping":
        return {}
      case "tools/list":
        return { tools: listTools() }
      case "tools/call":
        return await callTool(params, context)
    }
    throw new RpcFailure(McpErrorCode.MethodNotFound, `Method not found: ${method}`)
  }

  async function handleOne(
    message: unknown,
    context: C,
    session?: McpSession,
  ): Promise<JsonRpcResponse | undefined> {
    if (!isObject(message)) return rpcError(null, McpErrorCode.InvalidRequest, "Invalid Request")
    // A client's answer to a server request: this server sends none, so there is nothing to do.
    if (message.method === undefined && ("result" in message || "error" in message)) return
    const notification = !("id" in message)
    if (notification) return
    const id = message.id
    if (typeof message.method !== "string" || !isId(id)) {
      return rpcError(null, McpErrorCode.InvalidRequest, "Invalid Request")
    }
    const params = isObject(message.params) ? message.params : {}
    try {
      const result = isModern(message)
        ? await modern(message.method, params, params._meta as Json, context)
        : await legacy(message.method, params, context, session)
      return { jsonrpc: "2.0", id, result }
    } catch (err) {
      if (err instanceof RpcFailure) return rpcError(id, err.code, err.message, err.data)
      const reason = err instanceof Error ? err.message : String(err)
      return rpcError(id, McpErrorCode.InternalError, `Internal error: ${reason}`)
    }
  }

  return {
    tool(definition, fn) {
      if (tools.has(definition.name)) throw new Error(`Tool already registered: ${definition.name}`)
      tools.set(definition.name, { definition, fn })
    },

    async handle(message, { context, session } = {}) {
      if (!Array.isArray(message)) return await handleOne(message, context as C, session)
      if (session?.protocolVersion !== BATCH_PROTOCOL_VERSION) {
        return rpcError(null, McpErrorCode.InvalidRequest, "Batches need protocol 2025-03-26")
      }
      if (message.length === 0 || message.length > MAX_BATCH_SIZE) {
        return rpcError(null, McpErrorCode.InvalidRequest, `A batch holds 1 to ${MAX_BATCH_SIZE}`)
      }
      const answers: JsonRpcResponse[] = []
      for (const item of message) {
        // A notification is never answered, so only a request of that revision gets the error.
        const answer = isModern(item) && "id" in item
          ? rpcError(isId(item.id) ? item.id : null, McpErrorCode.InvalidRequest, MODERN_IN_BATCH)
          : await handleOne(item, context as C, session)
        if (answer) answers.push(answer)
      }
      return answers.length > 0 ? answers : undefined
    },
  }
}

/**
 * Check `arguments` against the parts of `inputSchema` the handler owns: an object, no unknown key
 * unless `additionalProperties` is `true`, and every required key present. Returns the problem, or
 * `undefined`. Values are the tool's own to validate.
 */
function checkArguments(args: unknown, schema: JsonSchemaObject): string | undefined {
  if (!isObject(args)) return "arguments must be an object"
  if (schema.properties && schema.additionalProperties !== true) {
    const unknown = Object.keys(args).find((key) => !Object.hasOwn(schema.properties!, key))
    if (unknown !== undefined) return `Unknown argument: ${unknown}`
  }
  const missing = schema.required?.find((key) => !Object.hasOwn(args, key))
  if (missing !== undefined) return `Missing required argument: ${missing}`
}

/** Build a JSON-RPC error response. */
export function rpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  }
}

function text(value: string) {
  return { type: "text", text: value }
}

/** True for a plain JSON object: not `null`, not an array. */
export function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** True for a valid JSON-RPC id here: a string or an integer, never `null`. */
export function isId(id: unknown): id is string | number {
  return typeof id === "string" || Number.isInteger(id)
}
