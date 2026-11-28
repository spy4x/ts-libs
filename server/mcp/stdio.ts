/**
 * The stdio transport for an {@link McpServer}, over Web Streams.
 *
 * @module
 */

import { McpErrorCode, type McpServer, type McpSession, rpcError } from "./server.ts"

/** Options for {@link serveMcpStdio}. */
export interface McpStdioOptions<C> {
  /** Newline-delimited JSON-RPC messages from the client, such as standard input. */
  readable: ReadableStream<Uint8Array>
  /** Where answers go, one JSON per line, such as standard output. Nothing else is written. */
  writable: WritableStream<Uint8Array>
  /** Handed to every tool function. */
  context?: C
}

/**
 * Serve an MCP server over newline-delimited stdio. The next line is read while a tool call still
 * runs, so a slow call does not hold up the rest; answers are written whole, one per line, in the
 * order they finish. Blank lines are skipped and a line that is not JSON answers -32700. Resolves
 * once the input ends and every call in flight has answered.
 */
export async function serveMcpStdio<C>(
  server: McpServer<C>,
  { readable, writable, context }: McpStdioOptions<C>,
): Promise<void> {
  const session: McpSession = {}
  const writer = writable.getWriter()
  const encoder = new TextEncoder()
  let writes = Promise.resolve()
  const inFlight = new Set<Promise<void>>()

  const write = (answer: unknown) => {
    writes = writes.then(() => writer.write(encoder.encode(`${JSON.stringify(answer)}\n`)))
    return writes
  }

  const run = (line: string) => {
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      return write(rpcError(null, McpErrorCode.ParseError, "Parse error"))
    }
    return server.handle(message, { context, session }).then((answer) =>
      answer === undefined ? undefined : write(answer)
    )
  }

  const dispatch = (line: string) => {
    if (line.trim() === "") return
    const call = run(line).finally(() => inFlight.delete(call))
    inFlight.add(call)
  }

  const decoder = new TextDecoder()
  let buffer = ""
  for await (const chunk of readable) {
    buffer += decoder.decode(chunk, { stream: true })
    let newline: number
    while ((newline = buffer.indexOf("\n")) !== -1) {
      dispatch(buffer.slice(0, newline))
      buffer = buffer.slice(newline + 1)
    }
  }
  dispatch(buffer + decoder.decode())
  await Promise.all(inFlight)
  await writes
  writer.releaseLock()
}
