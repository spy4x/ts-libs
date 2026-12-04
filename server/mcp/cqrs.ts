import { ArkErrors, type Type } from "arktype"
import type {
  Command,
  CommandBus,
  CommandConstructor,
  Query,
  QueryBus,
  QueryConstructor,
} from "@spy4x/platform/cqrs"
import type { JsonSchemaObject, McpServer } from "./server.ts"

/** What every tool {@link registerCqrsTools} exposes has, whether it sends a command or a query. */
export interface McpCqrsToolBase {
  /** The tool's name in `tools/list` and `tools/call`. */
  name: string
  /** A human-readable name for clients that show one. */
  title?: string
  /** What the tool does, for the model. */
  description: string
  /**
   * Validates `arguments` before anything is dispatched. Its input side, as JSON Schema, is the
   * tool's `inputSchema`; its output becomes the message's `data`.
   */
  input: Type<unknown>
  /** A scope the caller must hold, or the call is refused before validation and dispatch. */
  scope?: string
  /** MCP tool annotations, such as `readOnlyHint`, passed through to `tools/list`. */
  annotations?: Record<string, unknown>
}

/** A tool that sends one command class through the command bus. */
export interface McpCommandTool extends McpCqrsToolBase {
  /** The command class the tool sends, built from the validated arguments. */
  command: CommandConstructor<Command<unknown, unknown>>
  /** Never set on a command tool. */
  query?: never
}

/** A tool that sends one query class through the query bus. */
export interface McpQueryTool extends McpCqrsToolBase {
  /** The query class the tool sends, built from the validated arguments. */
  query: QueryConstructor<Query<unknown, unknown>>
  /** Never set on a query tool. */
  command?: never
}

/** One tool: a name, a schema, and the one command or query class it sends. */
export type McpCqrsTool = McpCommandTool | McpQueryTool

/** Options for {@link registerCqrsTools}. */
export interface McpCqrsOptions<C> {
  /** Every tool to expose. Nothing else on the buses can be called. */
  tools: readonly McpCqrsTool[]
  /** Runs command tools. Required when a tool names a `command`. */
  commands?: Pick<CommandBus, "execute">
  /** Runs query tools. Required when a tool names a `query`. */
  queries?: Pick<QueryBus, "execute">
  /**
   * The scopes the caller holds, read from the context the transport passes, such as
   * `(c) => c.oauth.scope.split(" ")`. Required when a tool has a `scope`. Not called without a
   * context; no context, or anything but an array, grants nothing. A scope matches only an equal
   * entry, never a prefix. When it throws, its message reaches the caller as the error text.
   */
  scopes?: (context: C) => readonly string[] | undefined
}

/**
 * Expose chosen commands and queries of the CQRS buses as tools of `server`.
 *
 * Each call runs in this order: the server's own check of the arguments' shape against the
 * advertised schema, then the tool's `scope` against {@link McpCqrsOptions.scopes}, then the
 * `input` schema, then `bus.execute(new Message(data))`, so the bus's middlewares run as for any
 * other transport. A refusal or invalid input is a result with `isError: true`, and the handler
 * does not run. The handler's value is the result; its thrown error's message is the error text.
 *
 * @throws {Error} At registration, when a tool names both or neither of `command` and `query`, the
 * bus it needs or the `scopes` function is missing, its `input` has no JSON Schema object form
 * (a non-object type, or a `Date` or other value JSON cannot carry), or its name appears twice in
 * the list. These checks run on the whole list before any tool is registered, so such a tool
 * leaves the server without any of the list. A name the server already has is found only when it
 * is registered: the server then throws, and the tools before it in the list stay registered.
 */
export function registerCqrsTools<C>(server: McpServer<C>, options: McpCqrsOptions<C>): void {
  const names = new Set<string>()
  const checked = options.tools.map((tool) => {
    const { name, scope } = tool
    if (names.has(name)) throw new Error(`Tool ${name}: listed twice`)
    names.add(name)
    if ((tool.command === undefined) === (tool.query === undefined)) {
      throw new Error(`Tool ${name}: name exactly one of command and query`)
    }
    const bus = tool.command ? options.commands : options.queries
    if (!bus) throw new Error(`Tool ${name}: no ${tool.command ? "command" : "query"} bus given`)
    if (scope !== undefined && !options.scopes) {
      throw new Error(`Tool ${name}: has a scope, but no scopes function is given`)
    }
    return { tool, bus, inputSchema: inputSchemaOf(name, tool.input) }
  })
  const scopes = options.scopes
  for (const { tool, bus, inputSchema } of checked) {
    const { name, input, scope } = tool
    const Message = (tool.command ?? tool.query) as new (data: unknown) => Command<
      unknown,
      unknown
    >

    server.tool({
      name,
      ...(tool.title === undefined ? {} : { title: tool.title }),
      description: tool.description,
      inputSchema,
      ...(tool.annotations === undefined ? {} : { annotations: tool.annotations }),
    }, async (args, context) => {
      if (scope !== undefined) {
        const granted = context === undefined ? undefined : scopes!(context)
        if (!Array.isArray(granted) || !granted.includes(scope)) {
          return { error: `Missing scope: ${scope}` }
        }
      }
      const data = input(args)
      if (data instanceof ArkErrors) return { error: `Invalid arguments: ${data.summary}` }
      return await bus.execute(new Message(data))
    })
  }
}

/** The input side of `input` as an object JSON Schema, or a thrown error naming the tool. */
function inputSchemaOf(name: string, input: Type<unknown>): JsonSchemaObject {
  let schema: Record<string, unknown>
  try {
    schema = input.in.toJsonSchema() as Record<string, unknown>
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    throw new Error(`Tool ${name}: input has no JSON Schema form: ${reason}`)
  }
  if (schema.type !== "object") throw new Error(`Tool ${name}: input must be an object type`)
  return schema as JsonSchemaObject
}
