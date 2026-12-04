/**
 * An MCP server's protocol, with no dependency beyond web standards: tools, the stateless
 * 2026-07-28 revision, the `initialize` handshake for 2025-11-25, 2025-06-18, 2025-03-26 and
 * 2024-11-05, Streamable HTTP as a `Request` to `Response` function, and a stdio loop over Web
 * Streams.
 *
 * Over HTTP, for a remote client:
 *
 * ```ts
 * import { createMcpHttpHandler, createMcpServer } from "@spy4x/server/mcp"
 *
 * const server = createMcpServer({ name: "notes", version: "1.0.0" })
 * server.tool({
 *   name: "add",
 *   description: "Add two numbers",
 *   inputSchema: { type: "object", properties: { a: {}, b: {} }, required: ["a", "b"] },
 * }, ({ a, b }) => ({ sum: Number(a) + Number(b) }))
 *
 * Deno.serve(createMcpHttpHandler(server))
 * ```
 *
 * Over stdio, for a local client that starts the server as a process:
 *
 * ```ts
 * import { createMcpServer, serveMcpStdio } from "@spy4x/server/mcp"
 *
 * const server = createMcpServer({ name: "notes", version: "1.0.0" })
 * server.tool({ name: "ping", inputSchema: { type: "object" } }, () => "pong")
 *
 * await serveMcpStdio(server, { readable: Deno.stdin.readable, writable: Deno.stdout.writable })
 * ```
 *
 * A tool's thrown error or returned `{ error: string }` becomes a result with `isError: true`.
 * Before a tool runs, its `arguments` must be an object with every `required` key and no key outside
 * `properties` (unless `additionalProperties` is `true`); the values are the tool's own to check.
 * Authentication stays outside: wrap the HTTP function with `bearer-auth` or `mcp-oauth`.
 *
 * `registerCqrsTools` exposes chosen commands and queries of `@spy4x/platform/cqrs` as tools. Only
 * the listed classes become tools. Each call checks the tool's `scope` against what `scopes` reads
 * from the context, validates `arguments` with the arktype `input`, and only then runs
 * `bus.execute(new Message(data))`, so the bus's middlewares apply. Behind `mcp-oauth`, the
 * context is the guard's grant:
 *
 * ```ts
 * import { Hono } from "hono"
 * import { type } from "arktype"
 * import { createMcpHttpHandler, createMcpServer, registerCqrsTools } from "@spy4x/server/mcp"
 * import {
 *   type AccessTokenVerifier,
 *   createResourceServer,
 *   type ResourceGuardEnv,
 *   type VerifiedAccessToken,
 * } from "@spy4x/server/mcp-oauth"
 * import type { Command, CommandBus, Query, QueryBus } from "@spy4x/platform/cqrs"
 *
 * declare const commands: CommandBus, queries: QueryBus
 * declare const resource: string, issuer: string, verifier: AccessTokenVerifier
 * // The app's own message classes.
 * declare class AddNote implements Command<{ title: string }, string> {
 *   data: { title: string }
 *   constructor(data: { title: string })
 * }
 * declare class ListNotes implements Query<Record<string, never>, string[]> {
 *   data: Record<string, never>
 *   constructor(data: Record<string, never>)
 * }
 *
 * const server = createMcpServer<VerifiedAccessToken>({ name: "notes", version: "1.0.0" })
 * registerCqrsTools(server, {
 *   commands, // the app's CommandBus, with its session-gate middleware
 *   queries,
 *   scopes: (grant) => grant.scope.split(" "),
 *   tools: [
 *     { name: "add_note", description: "Add a note", input: type({ title: "string > 0" }),
 *       command: AddNote, scope: "notes:write" },
 *     { name: "list_notes", description: "List notes", input: type({}), query: ListNotes,
 *       scope: "notes:read" },
 *   ],
 * })
 *
 * const rs = createResourceServer({ resource, issuer, verifier })
 * const app = new Hono<ResourceGuardEnv>()
 * app.get(rs.metadataPath, rs.metadataHandler)
 * app.use("/mcp", rs.guard)
 * app.post("/mcp", (c) => createMcpHttpHandler(server, { context: () => c.var.oauth })(c.req.raw))
 * ```
 *
 * Behind `bearer-auth`, verify the token yourself and pass the scopes it grants as the context,
 * for example `context: (req) => scopesFor(bearerTokenFromHeaders(req.headers))` with
 * `scopes: (granted) => granted`, where `scopesFor` is the app's token lookup. Without a
 * context, or with no scopes, a tool with a `scope` refuses the call.
 *
 * Unknown top-level arguments are refused only when the input declares keys: an input of an index
 * signature alone (`{ "[string]": "string" }`) has no `properties`, so any key passes. And arktype
 * keeps undeclared keys inside nested objects,
 * so a handler that writes such an object to a database could store fields the caller should not
 * set. Declare those objects with `"+": "delete"` (drop unknown keys) or `"+": "reject"`.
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
export {
  type McpCommandTool,
  type McpCqrsOptions,
  type McpCqrsTool,
  type McpCqrsToolBase,
  type McpQueryTool,
  registerCqrsTools,
} from "./cqrs.ts"
