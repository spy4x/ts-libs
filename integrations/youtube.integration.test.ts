/**
 * Integration tier: `resumeYoutubeUpload` over a real connection that drops. A fake `fetch` cannot
 * show it: Deno's own `fetch` sends a request again when a reused connection breaks.
 */

import { assertEquals } from "@std/assert"
import { resumeYoutubeUpload } from "./youtube.ts"

const PART = 256 * 1024

Deno.test("asks for the status after a dropped connection before resending", async () => {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 })
  const ranges: string[] = []
  /** Reads one request up to the end of its headers and records its `Content-Range`. */
  const readHead = async (conn: Deno.Conn) => {
    let head = ""
    const buffer = new Uint8Array(4096)
    while (!head.includes("\r\n\r\n")) {
      const length = await conn.read(buffer)
      if (length === null) return
      head += new TextDecoder().decode(buffer.subarray(0, length))
    }
    ranges.push(/^content-range: (.*)\r$/im.exec(head)?.[1] ?? "none")
  }
  const answer = (conn: Deno.Conn, status: string, body = "") =>
    conn.write(
      new TextEncoder().encode(
        `HTTP/1.1 ${status}\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
      ),
    )
  let first: Deno.Conn | undefined
  const serving = (async () => {
    // The first connection answers the status question, then breaks during the part.
    first = await listener.accept()
    await readHead(first)
    await answer(first, "308 Resume Incomplete")
    await readHead(first)
    first[Symbol.dispose]()
    using second = await listener.accept()
    await readHead(second)
    await answer(second, "201 Created", JSON.stringify({ id: "video1" }))
  })()
  try {
    const result = await resumeYoutubeUpload({
      accessToken: "token",
      uploadUrl: "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=1",
      size: PART,
      read: () => new Uint8Array(PART),
      requestTimeoutMs: 5_000,
      sleep: () => Promise.resolve(),
      fetch: (_url, init) => fetch(`http://127.0.0.1:${listener.addr.port}`, init),
    })
    assertEquals(ranges, [`bytes */${PART}`, `bytes 0-${PART - 1}/${PART}`, `bytes */${PART}`])
    assertEquals(result.success && result.output.id, "video1")
  } finally {
    listener.close()
    // An upload that stops early leaves the first connection open, and the server waiting on it.
    first?.[Symbol.dispose]()
    await serving.catch(() => undefined)
  }
})
