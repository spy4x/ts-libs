/**
 * An MCP server's protocol, with no dependency beyond web standards: tools, the stateless
 * 2026-07-28 revision, the `initialize` handshake for 2025-11-25, 2025-06-18, 2025-03-26 and
 * 2024-11-05, Streamable HTTP as a `Request` to `Response` function, and a stdio loop over Web
 * Streams.
 *
 * ```ts
 * import { createMcpHttpHandler, createMcpServer, serveMcpStdio } from "@spy4x/server/mcp"
 *
 * const server = createMcpServer({ name: "notes", version: "1.0.0" })
 * server.tool({
 *   name: "add",
 *   description: "Add two numbers",
 *   inputSchema: { type: "object", properties: { a: {}, b: {} }, required: ["a", "b"] },
 * }, ({ a, b }) => ({ sum: Number(a) + Number(b) }))
 *
 * Deno.serve(createMcpHttpHandler(server)) // or, for a local client:
 * await serveMcpStdio(server, { readable: Deno.stdin.readable, writable: Deno.stdout.writable })
 * ```
 *
 * A tool's thrown error or returned `{ error: string }` becomes a result with `isError: true`.
 * Before a tool runs, its `arguments` must be an object with every `required` key and no key outside
 * `properties` (unless `additionalProperties` is `true`); the values are the tool's own to check.
 * Authentication stays outside: wrap the HTTP function with `bearer-auth` or `mcp-oauth`.
 *
 * @module
 */

export {
  BATCH_PROTOCOL_VERSION,
  CACHE_SCOPE,
  CACHE_TTL_MS,
  createMcpServer,
  type JsonRpcError,
  type JsonRpcResponse,
  type JsonSchemaObject,
  LEGACY_PROTOCOL_VERSIONS,
  MAX_BATCH_SIZE,
  McpErrorCode,
  type McpHandleOptions,
  type McpServer,
  type McpServerInfo,
  type McpSession,
  type McpToolDefinition,
  type McpToolFn,
  META_CLIENT_CAPABILITIES,
  META_PROTOCOL_VERSION,
  MODERN_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "./server.ts"
export { createMcpHttpHandler, DEFAULT_MCP_MAX_BODY_BYTES, type McpHttpOptions } from "./http.ts"
export { type McpStdioOptions, serveMcpStdio } from "./stdio.ts"
