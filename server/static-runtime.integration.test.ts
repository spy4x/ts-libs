/**
 * `serveStatic` and `serveFile` over real HTTP/1.1 connections on Deno, Node and Bun.
 *
 * Uses raw TCP sockets instead of `fetch` so it sees the exact `Content-Length`,
 * `Transfer-Encoding` and duplicate headers the server puts on the wire.
 * Runs under `deno task test:runtimes` (Node and Bun) and `deno task test:integration` (Deno).
 */

import { assertEquals } from "@std/assert"
import { runtimeFileSystem } from "@spy4x/platform/server/runtime-fs"
import { serve, type Server } from "@spy4x/platform/server/serve"
import { connectTcp } from "@spy4x/platform/server/tcp"
import { uuidV7 } from "@spy4x/platform/universal/uuid"
import { serveFile, serveStatic } from "./static.ts"

const SAMPLE_TEXT = "0123456789abcdef"
const SAMPLE_BYTES = new TextEncoder().encode(SAMPLE_TEXT)

interface RawResponse {
  status: number
  headers: Map<string, string[]>
  body: Uint8Array
}

/** Creates a symlink on Deno, Node or Bun without pulling `@types/node` into Deno's check. */
async function createSymlink(target: string, path: string): Promise<void> {
  if ("Deno" in globalThis) {
    const deno = (globalThis as {
      Deno: { symlink(oldpath: string, newpath: string): Promise<void> }
    }).Deno
    await deno.symlink(target, path)
    return
  }
  const fs = await import(["node", "fs/promises"].join(":")) as {
    symlink(target: string, path: string): Promise<void>
  }
  await fs.symlink(target, path)
}

/** Rejects when `promise` takes over 15 s so a stalled socket fails loudly. */
async function within<T>(what: string, promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took over 15 s`)), 15_000)
  })
  return await Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

/** Finds the byte index of `\r\n\r\n`, or `-1` if absent. */
function findHeaderEnd(bytes: Uint8Array): number {
  for (let i = 0; i <= bytes.length - 4; i++) {
    if (
      bytes[i] === 13 && bytes[i + 1] === 10 &&
      bytes[i + 2] === 13 && bytes[i + 3] === 10
    ) {
      return i
    }
  }
  return -1
}

/** Joins an array of chunks into one contiguous `Uint8Array`. */
function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/** Sends one raw HTTP/1.1 request with `Connection: close` and parses the wire response. */
async function rawRequest(
  port: number,
  method: string,
  path: string,
  extraHeaders: Record<string, string> = {},
): Promise<RawResponse> {
  const conn = await connectTcp({ hostname: "127.0.0.1", port })
  try {
    const lines = [
      `${method} ${path} HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      `Connection: close`,
      ...Object.entries(extraHeaders).map(([name, value]) => `${name}: ${value}`),
      "",
      "",
    ]
    const writer = conn.writable.getWriter()
    await writer.write(new TextEncoder().encode(lines.join("\r\n")))
    writer.releaseLock()

    const reader = conn.readable.getReader()
    const chunks: Uint8Array[] = []
    await within(
      `${method} ${path}`,
      (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            chunks.push(value)
          }
        } catch {
          // Server reset after closing the response.
        }
      })(),
    )
    const raw = concat(chunks)
    const end = findHeaderEnd(raw)
    if (end === -1) throw new Error(`No HTTP header terminator in response for ${method} ${path}`)
    const head = new TextDecoder().decode(raw.subarray(0, end))
    const body = raw.subarray(end + 4)
    const [statusLine, ...headerLines] = head.split("\r\n")
    const statusMatch = /^HTTP\/1\.\d (\d{3})/.exec(statusLine)
    if (!statusMatch) throw new Error(`Invalid HTTP status line: ${statusLine}`)
    const headers = new Map<string, string[]>()
    for (const line of headerLines) {
      const colon = line.indexOf(":")
      if (colon === -1) continue
      const key = line.slice(0, colon).trim().toLowerCase()
      const value = line.slice(colon + 1).trim()
      const existing = headers.get(key)
      if (existing) existing.push(value)
      else headers.set(key, [value])
    }
    return { status: Number(statusMatch[1]), headers, body }
  } finally {
    try {
      conn.close()
    } catch {
      // Closed already by peer.
    }
  }
}

interface Fixture {
  dir: string
  root: string
  samplePath: string
  emptyPath: string
  missingPath: string
  port: number
  server: Server
  close(): Promise<void>
}

/** Creates scratch files and starts an HTTP server exposing `serveStatic` and `serveFile`. */
async function startFixture(): Promise<Fixture> {
  const dir = `.volumes/it/static-runtime-${uuidV7()}`
  const root = `${dir}/root`
  const samplePath = `${root}/sample.txt`
  const emptyPath = `${root}/empty.txt`
  const outsidePath = `${dir}/outside.txt`
  const escapeLink = `${root}/escape.txt`
  const missingPath = `${root}/missing.txt`

  await runtimeFileSystem.mkdirp(root)
  await runtimeFileSystem.writeBytes!(samplePath, SAMPLE_BYTES)
  await runtimeFileSystem.writeBytes!(emptyPath, new Uint8Array(0))
  await runtimeFileSystem.writeBytes!(outsidePath, new TextEncoder().encode("outside"))
  // Deno's `test:integration` grants path-scoped `--allow-write=.volumes`, which `Deno.symlink`
  // refuses. Create the symlink on Node and Bun where it runs without widening Deno's grant.
  if (!("Deno" in globalThis)) {
    const realOutside = await runtimeFileSystem.realPath!(outsidePath)
    await createSymlink(realOutside, escapeLink)
  }

  let port = 0
  const server = await serve(async (request) => {
    const url = new URL(request.url)
    if (url.pathname.startsWith("/static/")) {
      const rel = url.pathname.slice("/static".length)
      return await serveStatic(rel, { root, method: request.method }) ??
        new Response("not found", { status: 404 })
    }
    if (url.pathname === "/file/sample.txt") {
      return await serveFile(request, samplePath) ?? new Response("not found", { status: 404 })
    }
    if (url.pathname === "/file/empty.txt") {
      return await serveFile(request, emptyPath) ?? new Response("not found", { status: 404 })
    }
    if (url.pathname === "/file/missing.txt") {
      return await serveFile(request, missingPath) ?? new Response("not found", { status: 404 })
    }
    return new Response("not found", { status: 404 })
  }, { hostname: "127.0.0.1", port: 0, onListen: (addr) => port = addr.port })

  return {
    dir,
    root,
    samplePath,
    emptyPath,
    missingPath,
    port,
    server,
    async close() {
      await server.shutdown()
      await runtimeFileSystem.removeTree!(dir)
    },
  }
}

Deno.test("serveStatic over HTTP/1.1 keeps Content-Length and refuses bad paths", async () => {
  const fx = await startFixture()
  try {
    const get = await rawRequest(fx.port, "GET", "/static/sample.txt")
    assertEquals(get.status, 200)
    assertEquals(get.headers.get("content-length"), [String(SAMPLE_BYTES.byteLength)])
    assertEquals(get.headers.get("transfer-encoding"), undefined)
    assertEquals(get.body, SAMPLE_BYTES)

    const empty = await rawRequest(fx.port, "GET", "/static/empty.txt")
    assertEquals(empty.status, 200)
    assertEquals(empty.headers.get("content-length"), ["0"])
    assertEquals(empty.headers.get("transfer-encoding"), undefined)
    assertEquals(empty.body.byteLength, 0)

    const head = await rawRequest(fx.port, "HEAD", "/static/sample.txt")
    assertEquals(head.status, 200)
    assertEquals(head.headers.get("content-length"), [String(SAMPLE_BYTES.byteLength)])
    assertEquals(head.body.byteLength, 0)

    const missing = await rawRequest(fx.port, "GET", "/static/missing.txt")
    assertEquals(missing.status, 404)

    if (!("Deno" in globalThis)) {
      const escape = await rawRequest(fx.port, "GET", "/static/escape.txt")
      assertEquals(escape.status, 404)
    }
  } finally {
    await fx.close()
  }
})

Deno.test("serveFile over HTTP/1.1 keeps Content-Length for 200, HEAD and 206", async () => {
  const fx = await startFixture()
  try {
    const get = await rawRequest(fx.port, "GET", "/file/sample.txt")
    assertEquals(get.status, 200)
    assertEquals(get.headers.get("content-length"), [String(SAMPLE_BYTES.byteLength)])
    assertEquals(get.headers.get("transfer-encoding"), undefined)
    assertEquals(get.headers.get("accept-ranges"), ["bytes"])
    assertEquals(get.body, SAMPLE_BYTES)

    const empty = await rawRequest(fx.port, "GET", "/file/empty.txt")
    assertEquals(empty.status, 200)
    assertEquals(empty.headers.get("content-length"), ["0"])
    assertEquals(empty.headers.get("transfer-encoding"), undefined)
    assertEquals(empty.body.byteLength, 0)

    const head = await rawRequest(fx.port, "HEAD", "/file/sample.txt")
    assertEquals(head.status, 200)
    assertEquals(head.headers.get("content-length"), [String(SAMPLE_BYTES.byteLength)])
    assertEquals(head.body.byteLength, 0)

    const range = await rawRequest(fx.port, "GET", "/file/sample.txt", {
      Range: "bytes=2-7",
    })
    assertEquals(range.status, 206)
    assertEquals(range.headers.get("content-length"), ["6"])
    assertEquals(range.headers.get("transfer-encoding"), undefined)
    assertEquals(range.headers.get("content-range"), [`bytes 2-7/${SAMPLE_BYTES.byteLength}`])
    assertEquals(range.headers.get("accept-ranges"), ["bytes"])
    assertEquals(range.body, SAMPLE_BYTES.subarray(2, 8))

    const unsatisfiable = await rawRequest(fx.port, "GET", "/file/sample.txt", {
      Range: "bytes=999-",
    })
    assertEquals(unsatisfiable.status, 416)
    assertEquals(
      unsatisfiable.headers.get("content-range"),
      [`bytes */${SAMPLE_BYTES.byteLength}`],
    )
    // Node's HTTP server frames a header-only 416 as an empty chunk (`0\r\n\r\n`).
    const empty416 = unsatisfiable.headers.get("transfer-encoding")?.includes("chunked")
      ? new TextDecoder().decode(unsatisfiable.body) === "0\r\n\r\n"
      : unsatisfiable.body.byteLength === 0
    assertEquals(empty416, true)

    const oldIfRange = await rawRequest(fx.port, "GET", "/file/sample.txt", {
      Range: "bytes=0-1",
      "If-Range": "Thu, 01 Jan 1970 00:00:00 GMT",
    })
    assertEquals(oldIfRange.status, 200)
    assertEquals(oldIfRange.headers.get("content-length"), [String(SAMPLE_BYTES.byteLength)])
    assertEquals(oldIfRange.headers.get("transfer-encoding"), undefined)
    assertEquals(oldIfRange.headers.get("accept-ranges"), ["bytes"])
    assertEquals(oldIfRange.body, SAMPLE_BYTES)

    const multiRange = await rawRequest(fx.port, "GET", "/file/sample.txt", {
      Range: "bytes=0-1, 3-4",
    })
    assertEquals(multiRange.status, 200)
    assertEquals(multiRange.headers.get("content-length"), [String(SAMPLE_BYTES.byteLength)])
    assertEquals(multiRange.headers.get("transfer-encoding"), undefined)
    assertEquals(multiRange.headers.get("accept-ranges"), ["bytes"])
    assertEquals(multiRange.body, SAMPLE_BYTES)

    const missing = await rawRequest(fx.port, "GET", "/file/missing.txt")
    assertEquals(missing.status, 404)
  } finally {
    await fx.close()
  }
})
