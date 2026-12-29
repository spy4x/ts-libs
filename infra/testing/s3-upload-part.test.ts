import { assertEquals, assertRejects } from "@std/assert"
import { putPart } from "./s3-upload-part.ts"

const url = "https://example.com/upload?signature=private"
const body = new Uint8Array([1, 2])

const cases = [
  { store: "Garage", statuses: [503, 200] },
  { store: "Garage", statuses: [200] },
  { store: "Garage", statuses: [503, 503, 503], failure: "HTTP 503" },
  { store: "Garage", statuses: [500], failure: "HTTP 500" },
  { store: "MinIO", statuses: [503], failure: "HTTP 503" },
  { store: "Garage", statuses: [0], failure: "request failed" },
]

for (const { store, statuses, failure } of cases) {
  const outcome = failure ? `fails with ${failure}` : "returns the successful ETag"
  const attempts = statuses.length === 1 ? "1 PUT" : `${statuses.length} PUTs`
  Deno.test(`${store} UploadPart ${outcome} after ${attempts}`, async () => {
    const calls: unknown[] = []
    const responses: Response[] = []
    const delays: number[] = []
    const upload = () =>
      putPart(store, 2, url, body, (input, init) => {
        const status = statuses[calls.length]
        calls.push([input, init.method, init.body])
        if (!status) return Promise.reject(new Error(`network failure at ${url}`))
        const response = new Response(url, { status, headers: { etag: `tag-${status}` } })
        responses.push(response)
        return Promise.resolve(response)
      }, (ms) => {
        delays.push(ms)
        return Promise.resolve()
      })
    if (failure) {
      const error = await assertRejects(upload, Error)
      assertEquals(error.message, `${store} UploadPart 2 attempt ${statuses.length}: ${failure}`)
      assertEquals(error.cause, undefined)
    } else {
      assertEquals(await upload(), "tag-200")
    }
    assertEquals(calls, statuses.map(() => [url, "PUT", body]))
    assertEquals(delays, statuses.slice(1).map(() => 100))
    for (const response of responses) assertEquals(response.bodyUsed, true)
  })
}
