/**
 * `requireReachable` against local listeners that behave like a running, paused, crashing or
 * stopped service. Needs no container, only the network permission of the integration tier.
 */

import { assertRejects, assertStringIncludes } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import { IntegrationEnvName, requireReachable, type ServiceAddress } from "./services.ts"

/** Short enough to keep the file fast, long enough for a loopback round trip under load. */
const WAIT_MS = 1_000
/** Slack on top of `WAIT_MS` before a failure counts as a hang. */
const SLACK_MS = 2_000

/** How a fake service treats each connection it accepts. */
type Behaviour = "answer" | "silent" | "close"

/** Runs `body` with a loopback listener that treats every connection as `behaviour` says. */
async function withListener(
  behaviour: Behaviour,
  body: (port: number) => Promise<void>,
): Promise<void> {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 })
  const open: Deno.Conn[] = []
  const serving = (async () => {
    for await (const connection of listener) {
      if (behaviour === "close") {
        connection.close()
        continue
      }
      open.push(connection)
      if (behaviour === "answer") await connection.write(new TextEncoder().encode("+PONG\r\n"))
    }
  })()
  try {
    await body(listener.addr.port)
  } finally {
    listener.close()
    await serving.catch(() => {})
    for (const connection of open) connection.close()
  }
}

function address(port: number, handshake?: Uint8Array): ServiceAddress {
  return {
    service: "Fake Redis",
    hostname: "127.0.0.1",
    port,
    envName: IntegrationEnvName.RedisHost,
    handshake,
  }
}

const PING = new TextEncoder().encode("PING\r\n")

/** Asserts `requireReachable` rejects within the deadline, naming the service and address. */
async function assertFailsInTime(target: ServiceAddress): Promise<Error> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const hung = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`still running after ${WAIT_MS + SLACK_MS} ms`)),
      WAIT_MS + SLACK_MS,
    )
  })
  let error: Error
  try {
    error = await assertRejects(
      () => Promise.race([requireReachable(target, WAIT_MS), hung]),
      Error,
    )
  } finally {
    clearTimeout(timer)
  }
  assertStringIncludes(error.message, `${target.service} is not reachable at`)
  assertStringIncludes(error.message, `${target.hostname}:${target.port}`)
  return error
}

describe("requireReachable", () => {
  it("passes a service that answers its handshake", async () => {
    await withListener("answer", (port) => requireReachable(address(port, PING), WAIT_MS))
  })

  it("passes a service without a handshake once it accepts the connection", async () => {
    await withListener("silent", (port) => requireReachable(address(port), WAIT_MS))
  })

  it("fails in time on a service that accepts but never answers (a paused container)", async () => {
    await withListener("silent", async (port) => {
      const error = await assertFailsInTime(address(port, PING))
      assertStringIncludes(error.message, "no answer in time")
    })
  })

  it("fails on a service that closes the connection without answering", async () => {
    // Depending on timing, the handshake's write fails or its read ends empty: both are a failure.
    await withListener("close", (port) => assertFailsInTime(address(port, PING)).then(() => {}))
  })

  it("fails on a port nothing listens on (a stopped container)", async () => {
    const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 })
    const port = listener.addr.port
    listener.close()
    await assertFailsInTime(address(port, PING))
  })

  it("fails in time on an address that never answers the connection", async () => {
    // 192.0.2.1 is TEST-NET-1 (RFC 5737): routed nowhere, so the connection attempt either
    // hangs until the deadline or fails at once with no route; neither may outlive WAIT_MS.
    await assertFailsInTime({ ...address(9, PING), hostname: "192.0.2.1" })
  })
})
