import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert"
import { encodeHex } from "@std/encoding/hex"
import { describe, it } from "@std/testing/bdd"
import { FakeTime } from "@std/testing/time"
import { withProperties } from "@integration-testing"
import { runtimeFileSystem } from "@spy4x/platform/server/runtime-fs"
import { sha256Hex } from "@spy4x/platform/tokens"
import { StorageError } from "./errors.ts"
import { S3Storage, type S3StorageConfig } from "./s3.ts"
import { deriveSigningKey, signS3Request } from "./sigv4.ts"

/** The AWS documentation's example credentials. */
const CREDENTIALS = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
}
const FIXED_NOW = new Date("2026-01-02T03:04:05Z")
const GARAGE_ENDPOINT = "http://garage.internal:3900"

/** A fetch double that records every call. Nothing in this file opens a socket. */
function fakeFetch(handler: (url: string, init?: RequestInit) => Response) {
  const calls: { url: string; init?: RequestInit }[] = []
  const impl = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input)
    calls.push({ url, init })
    return Promise.resolve(handler(url, init))
  }
  return { fetch: impl as typeof fetch, calls }
}

/** A path-style provider on a Garage-like endpoint, with a pinned clock. */
function garage(
  fetchImpl: typeof fetch = fakeFetch(() => new Response(null)).fetch,
  extra: Partial<S3StorageConfig> = {},
) {
  return new S3Storage({
    region: "garage",
    ...CREDENTIALS,
    endpoint: GARAGE_ENDPOINT,
    forcePathStyle: true,
    clock: () => FIXED_NOW,
    fetch: fetchImpl,
    ...extra,
  })
}

/** A fetch double for a store that accepts the connection and never answers. */
const silentFetch = (() => new Promise<Response>(() => {})) as typeof fetch

/** A body that sends its first bytes and then never ends. */
function stalledBody(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2]))
    },
  })
}

async function hmac(key: Uint8Array, message: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(key).slice(),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  return encodeHex(
    new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(message))),
  )
}

describe("SigV4 signing", () => {
  it("derives the signing key of the published AWS example", async () => {
    // https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html
    const key = await deriveSigningKey(
      "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      "20120215",
      "us-east-1",
      "iam",
    )
    assertEquals(
      encodeHex(key),
      "f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d",
    )
  })

  it("signs extra headers exactly as a canonical request written out by hand", async () => {
    const url = new URL(
      await signS3Request({
        method: "PUT",
        endpoint: "https://examplebucket.s3.amazonaws.com",
        key: "photo.png",
        region: "us-east-1",
        credentials: CREDENTIALS,
        expiresIn: 300,
        now: new Date("2013-05-24T00:00:00Z"),
        headers: { "content-type": " image/png ", "content-length": "1024" },
      }),
    )
    const query = "X-Amz-Algorithm=AWS4-HMAC-SHA256&" +
      "X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&" +
      "X-Amz-Date=20130524T000000Z&X-Amz-Expires=300&" +
      "X-Amz-SignedHeaders=content-length%3Bcontent-type%3Bhost"
    const canonicalRequest = [
      "PUT",
      "/photo.png",
      query,
      "content-length:1024",
      "content-type:image/png",
      "host:examplebucket.s3.amazonaws.com",
      "",
      "content-length;content-type;host",
      "UNSIGNED-PAYLOAD",
    ].join("\n")
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      "20130524T000000Z",
      "20130524/us-east-1/s3/aws4_request",
      await sha256Hex(canonicalRequest),
    ].join("\n")
    const key = await deriveSigningKey(CREDENTIALS.secretAccessKey, "20130524", "us-east-1", "s3")

    assertEquals(url.search, `?${query}&X-Amz-Signature=${await hmac(key, stringToSign)}`)
  })

  it("refuses to sign host again, an uppercase name or a value with a line break", async () => {
    const invalid: Record<string, string>[] = [
      { host: "evil" },
      { "Content-Type": "a" },
      { "x-a": "a\r\nb: c" },
    ]
    for (const headers of invalid) {
      await assertRejects(
        () =>
          signS3Request({
            method: "PUT",
            endpoint: GARAGE_ENDPOINT,
            key: "b/k",
            region: "garage",
            credentials: CREDENTIALS,
            expiresIn: 60,
            now: FIXED_NOW,
            headers,
          }),
        StorageError,
        "Invalid header to sign",
      )
    }
  })

  it("rejects an invalid endpoint or one with a path, query or fragment", async () => {
    const invalid = [
      "https://s3.example.com/prefix",
      "https://s3.example.com/a/b",
      "https://s3.example.com?a=1",
      "https://s3.example.com/#frag",
      "ftp://s3.example.com",
      "not-a-url",
    ]
    for (const endpoint of invalid) {
      const error = await assertRejects(
        () =>
          signS3Request({
            method: "GET",
            endpoint,
            key: "b/k",
            region: "us-east-1",
            credentials: CREDENTIALS,
            expiresIn: 60,
            now: FIXED_NOW,
          }),
        StorageError,
      )
      assertEquals(error.code, "invalid_config")
      assert(error.message.includes(endpoint), `${endpoint} missing from ${error.message}`)
    }
    for (const endpoint of ["https://s3.example.com", "https://s3.example.com/"]) {
      const signed = await signS3Request({
        method: "GET",
        endpoint,
        key: "b/k",
        region: "us-east-1",
        credentials: CREDENTIALS,
        expiresIn: 60,
        now: FIXED_NOW,
      })
      assert(signed.startsWith("https://s3.example.com/b/k?"), signed)
    }
  })
  it("rejects an endpoint with embedded credentials without echoing them", async () => {
    const cases: Array<[string, string[]]> = [
      ["https://u:secret@s3.example.com", ["u:", "secret"]],
      ["https://u:secret@s3.example.com/path", ["u:", "secret"]],
      ["https://u@s3.example.com", ["u@"]],
      ["https://:secret@s3.example.com", [":secret", "secret"]],
      ["ftp://u:secret@s3.example.com", ["u:", "secret"]],
      ["https://u:secret@s3.example.com:badport", ["u:", "secret"]],
      ["https://u:p@ss@s3.example.com:badport", ["u:", "p@ss"]],
      ["https://u:sec/ret@s3.example.com", ["u:", "sec", "ret"]],
      ["https://u:1/secret@s3.example.com", ["u:", "secret"]],
      ["https://AKID:wJalr/K7MD@s3.example.com:9000", ["AKID", "wJalr", "K7MD"]],
      ["u:secret@s3.example.com", ["u:", "secret"]],
      ["https:/u:secret@s3.example.com:bad", ["u:", "secret"]],
      ["https://u:sec ret@s3.example.com:bad", ["u:", "sec ret"]],
    ]
    for (const [endpoint, secrets] of cases) {
      const error = await assertRejects(
        () =>
          signS3Request({
            method: "GET",
            endpoint,
            key: "b/k",
            region: "us-east-1",
            credentials: CREDENTIALS,
            expiresIn: 60,
            now: FIXED_NOW,
          }),
        StorageError,
      )
      assertEquals(error.code, "invalid_config")
      for (const secret of secrets) {
        assert(!error.message.includes(secret), `${secret} leaked in ${error.message}`)
      }
    }
  })
})

describe("S3Storage.presignPut", () => {
  it("signs the content type and the exact length into the URL", async () => {
    const url = new URL(
      await garage().presignPut("uploads", "u1/avatar.png", {
        contentType: "image/png",
        contentLength: 2048,
        expiresIn: 300,
      }),
    )
    assertEquals(url.origin + url.pathname, `${GARAGE_ENDPOINT}/uploads/u1/avatar.png`)
    assertEquals(url.searchParams.get("X-Amz-SignedHeaders"), "content-length;content-type;host")
    assertEquals(url.searchParams.get("X-Amz-Expires"), "300")
    assertEquals(url.searchParams.get("x-amz-acl"), null)
  })

  it("gives a different signature for a different type or length", async () => {
    const sign = async (contentType: string, contentLength: number) =>
      new URL(await garage().presignPut("uploads", "a.png", { contentType, contentLength }))
        .searchParams.get("X-Amz-Signature")
    const base = await sign("image/png", 10)
    assert(base !== await sign("text/html", 10))
    assert(base !== await sign("image/png", 11))
  })

  it("rejects an empty type and a length that is not a whole non-negative number", async () => {
    for (
      const options of [
        { contentType: " ", contentLength: 1 },
        { contentType: "image/png", contentLength: -1 },
        { contentType: "image/png", contentLength: 1.5 },
        { contentType: "image/png", contentLength: Number.NaN },
      ]
    ) {
      await assertRejects(() => garage().presignPut("uploads", "a.png", options), StorageError)
    }
  })
})

describe("S3Storage.presignGet", () => {
  it("signs the response type and disposition the store must answer with", async () => {
    const url = new URL(
      await garage().presignGet("uploads", "u1/report.pdf", {
        responseContentType: "application/pdf",
        responseContentDisposition: `attachment; filename="report.pdf"`,
      }),
    )
    assertEquals(url.searchParams.get("response-content-type"), "application/pdf")
    assertEquals(
      url.searchParams.get("response-content-disposition"),
      `attachment; filename="report.pdf"`,
    )
    assertEquals(url.searchParams.get("X-Amz-SignedHeaders"), "host")
  })

  it("leaves both response parameters out when none is asked for", async () => {
    const url = new URL(await garage().presignGet("uploads", "a.txt"))
    assertEquals(url.searchParams.has("response-content-type"), false)
    assertEquals(url.searchParams.has("response-content-disposition"), false)
  })
})

describe("S3Storage.head", () => {
  it("reports size, type, entity tag and date from a HEAD request", async () => {
    const { fetch, calls } = fakeFetch(() =>
      new Response(null, {
        headers: {
          "content-length": "42",
          "content-type": "image/png",
          etag: `"abc"`,
          "last-modified": "Fri, 02 Jan 2026 03:04:05 GMT",
        },
      })
    )
    const info = await garage(fetch).head("uploads", "a.png")

    assertEquals(info, {
      size: 42,
      contentType: "image/png",
      etag: `"abc"`,
      lastModified: new Date("2026-01-02T03:04:05Z"),
    })
    assertEquals(calls[0].init?.method, "HEAD")
  })

  it("returns null for a missing object and throws for a denied one", async () => {
    const missing = fakeFetch(() => new Response(null, { status: 404 }))
    assertEquals(await garage(missing.fetch).head("uploads", "gone.png"), null)

    const denied = fakeFetch(() => new Response(null, { status: 403 }))
    const error = await assertRejects(() => garage(denied.fetch).head("uploads", "a.png"))
    assert(error instanceof StorageError)
    assertEquals(error.status, 403)
  })
})

describe("S3Storage.getRange", () => {
  it("asks for the inclusive byte range and returns those bytes", async () => {
    const { fetch, calls } = fakeFetch(() =>
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 206 })
    )
    const bytes = await garage(fetch).getRange("uploads", "a.png", 0, 3)

    assertEquals(bytes, new Uint8Array([0x89, 0x50, 0x4e, 0x47]))
    assertEquals(new Headers(calls[0].init?.headers).get("range"), "bytes=0-3")
  })

  it("keeps only the range when a store ignores Range and sends the whole object", async () => {
    let cancelled = false
    const whole = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0, 1, 2, 3]))
        controller.enqueue(new Uint8Array([4, 5, 6, 7]))
      },
      cancel() {
        cancelled = true
      },
    })
    const { fetch } = fakeFetch(() => new Response(whole, { status: 200 }))

    assertEquals(
      await garage(fetch).getRange("uploads", "a.bin", 2, 5),
      new Uint8Array([2, 3, 4, 5]),
    )
    assert(cancelled, "the rest of the body must not be read")
  })

  it("returns a small object's bytes for a range that ends far past it", async () => {
    const { fetch } = fakeFetch(() => new Response(new Uint8Array([7, 8, 9]), { status: 206 }))
    assertEquals(
      await garage(fetch).getRange("uploads", "a.bin", 0, Number.MAX_SAFE_INTEGER),
      new Uint8Array([7, 8, 9]),
    )
  })

  it("reads a range past the end of the object as no bytes", async () => {
    const { fetch } = fakeFetch(() => new Response(null, { status: 416 }))
    assertEquals(await garage(fetch).getRange("uploads", "empty", 0, 15), new Uint8Array(0))
  })

  it("rejects a range that ends before it starts", async () => {
    await assertRejects(
      () => garage().getRange("uploads", "a", 5, 4),
      StorageError,
      "range must be integers",
    )
  })
})

describe("S3Storage.delete", () => {
  it("sends a DELETE and accepts a missing object", async () => {
    const { fetch, calls } = fakeFetch(() => new Response(null, { status: 404 }))
    await garage(fetch).delete("uploads", "gone.png")

    assertEquals(calls[0].init?.method, "DELETE")
    assertEquals(new URL(calls[0].url).pathname, "/uploads/gone.png")
  })

  it("throws when the store refuses the delete", async () => {
    const { fetch } = fakeFetch(() => new Response(null, { status: 500 }))
    await assertRejects(() => garage(fetch).delete("uploads", "a.png"), StorageError, "HTTP 500")
  })

  it("throws on 404 NoSuchBucket and accepts other 404 responses", async () => {
    const missingBucket = fakeFetch(() =>
      new Response(
        `<Error><Code>NoSuchBucket</Code>` +
          `<Message>The specified bucket does not exist</Message></Error>`,
        { status: 404 },
      )
    )
    const error = await assertRejects(
      () => garage(missingBucket.fetch).delete("uploads", "a.png"),
      StorageError,
      "NoSuchBucket",
    )
    assertEquals(error.status, 404)

    for (
      const body of [
        `<Error><Code>NoSuchKey</Code><Message>The specified key does not exist</Message></Error>`,
        "",
        "not xml",
      ]
    ) {
      const ok404 = fakeFetch(() => new Response(body, { status: 404 }))
      await garage(ok404.fetch).delete("uploads", "gone.png")
    }
  })
  it("throws when reading a 404 response body fails", async () => {
    const broken = fakeFetch(() =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("connection reset"))
          },
        }),
        { status: 404 },
      )
    )
    const error = await assertRejects(
      () => garage(broken.fetch).delete("uploads", "a.png"),
      StorageError,
      "HTTP 404",
    )
    assertEquals(error.code, "request_failed")
    assertEquals(error.status, 404)
    assertEquals(error.operation, "delete")
  })
})

describe("S3Storage.copy", () => {
  it("sends a signed PUT to the target that names the encoded source", async () => {
    const { fetch, calls } = fakeFetch(() => new Response("<CopyObjectResult/>"))
    await garage(fetch).copy("uploads", "tmp/a b.png", "final/a.png")

    const url = new URL(calls[0].url)
    assertEquals(calls[0].init?.method, "PUT")
    assertEquals(url.pathname, "/uploads/final/a.png")
    assertEquals(url.searchParams.get("X-Amz-SignedHeaders"), "host;x-amz-copy-source")
    assertEquals(
      new Headers(calls[0].init?.headers).get("x-amz-copy-source"),
      "/uploads/tmp/a%20b.png",
    )
  })

  it("throws when the store refuses the copy or answers 200 with an error", async () => {
    const missing = fakeFetch(() => new Response(null, { status: 404 }))
    await assertRejects(
      () => garage(missing.fetch).copy("uploads", "gone.png", "b.png"),
      StorageError,
      "HTTP 404",
    )

    const failed = fakeFetch(() =>
      new Response("<Error><Code>InternalError</Code><Message>try again</Message></Error>")
    )
    await assertRejects(
      () => garage(failed.fetch).copy("uploads", "a.png", "b.png"),
      StorageError,
      "InternalError: try again",
    )
  })

  it("rejects a source path that climbs out of the bucket", async () => {
    await assertRejects(
      () => garage().copy("uploads", "../other/a.png", "b.png"),
      StorageError,
      "Object path must be relative",
    )
  })
})

describe("S3Storage.list", () => {
  const PAGE = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>uploads</Name><Prefix>u1/</Prefix><KeyCount>2</KeyCount><MaxKeys>2</MaxKeys>
  <IsTruncated>true</IsTruncated>
  <Contents><Key>u1/a&amp;b.png</Key><LastModified>2026-01-02T03:04:05.000Z</LastModified>
    <ETag>&quot;e1&quot;</ETag><Size>10</Size><StorageClass>STANDARD</StorageClass></Contents>
  <Contents><Key>u1/&#x444;.txt</Key><Size>0</Size></Contents>
  <NextContinuationToken>next&#43;page</NextContinuationToken>
</ListBucketResult>`

  it("lists one page under a prefix and returns the token for the next", async () => {
    const { fetch, calls } = fakeFetch(() => new Response(PAGE))
    const page = await garage(fetch).list("uploads", "u1/", { maxKeys: 2 })

    assertEquals(page, {
      objects: [
        {
          key: "u1/a&b.png",
          size: 10,
          etag: `"e1"`,
          lastModified: new Date("2026-01-02T03:04:05Z"),
        },
        { key: "u1/ф.txt", size: 0 },
      ],
      continuationToken: "next+page",
    })
    const url = new URL(calls[0].url)
    assertEquals(url.pathname, "/uploads")
    assertEquals(url.searchParams.get("list-type"), "2")
    assertEquals(url.searchParams.get("prefix"), "u1/")
    assertEquals(url.searchParams.get("max-keys"), "2")
  })

  it("sends the continuation token back and stops at the last page", async () => {
    const last = PAGE.replace("<IsTruncated>true</IsTruncated>", "<IsTruncated>false</IsTruncated>")
    const { fetch, calls } = fakeFetch(() => new Response(last))
    const page = await garage(fetch).list("uploads", "u1/", { continuationToken: "next+page" })

    assertEquals(page.continuationToken, undefined)
    assertEquals(new URL(calls[0].url).searchParams.get("continuation-token"), "next+page")
  })

  it("lists from the bucket host's root with virtual-hosted addressing", async () => {
    const { fetch, calls } = fakeFetch(() => new Response("<ListBucketResult/>"))
    const provider = new S3Storage({
      region: "eu-central-1",
      ...CREDENTIALS,
      clock: () => FIXED_NOW,
      fetch,
    })
    assertEquals(await provider.list("uploads", ""), { objects: [] })

    const url = new URL(calls[0].url)
    assertEquals(url.host, "uploads.s3.eu-central-1.amazonaws.com")
    assertEquals(url.pathname, "/")
  })

  it("rejects a page size outside 1 to 1000", async () => {
    for (const maxKeys of [0, 1001, 2.5]) {
      await assertRejects(() => garage().list("uploads", "", { maxKeys }), StorageError)
    }
  })
})

describe("S3Storage multipart upload", () => {
  /** One ListParts page with the given parts, truncated when `next` is set. */
  const partsPage = (parts: [number, string, number][], next?: number) =>
    `<?xml version="1.0" encoding="UTF-8"?><ListPartsResult><Bucket>uploads</Bucket>` +
    `<Key>v/a.mp4</Key><UploadId>u-1</UploadId><PartNumberMarker>0</PartNumberMarker>` +
    (next === undefined ? "" : `<NextPartNumberMarker>${next}</NextPartNumberMarker>`) +
    `<MaxParts>2</MaxParts><IsTruncated>${next !== undefined}</IsTruncated>` +
    parts.map(([number, etag, size]) =>
      `<Part><PartNumber>${number}</PartNumber><LastModified>2026-01-02T03:04:05.000Z` +
      `</LastModified><ETag>${etag}</ETag><Size>${size}</Size></Part>`
    ).join("") + `</ListPartsResult>`

  it("starts an upload with a signed POST to ?uploads and returns the upload id", async () => {
    const { fetch, calls } = fakeFetch(() =>
      new Response(
        `<InitiateMultipartUploadResult><Bucket>uploads</Bucket><Key>v/a.mp4</Key>` +
          `<UploadId>u&amp;1</UploadId></InitiateMultipartUploadResult>`,
      )
    )
    const uploadId = await garage(fetch).createMultipartUpload("uploads", "v/a.mp4", {
      contentType: "video/mp4",
    })

    assertEquals(uploadId, "u&1")
    const url = new URL(calls[0].url)
    assertEquals(calls[0].init?.method, "POST")
    assertEquals(url.pathname, "/uploads/v/a.mp4")
    assertEquals(url.searchParams.get("uploads"), "")
    assertEquals(url.searchParams.get("X-Amz-SignedHeaders"), "content-type;host")
    assertEquals(new Headers(calls[0].init?.headers).get("content-type"), "video/mp4")
  })

  it("throws when the store's reply to a start carries no upload id", async () => {
    const { fetch } = fakeFetch(() => new Response("<InitiateMultipartUploadResult/>"))
    await assertRejects(
      () => garage(fetch).createMultipartUpload("uploads", "v/a.mp4"),
      StorageError,
      "no UploadId",
    )
  })

  it("presigns a part PUT that names the part number and the upload id", async () => {
    const { fetch, calls } = fakeFetch(() => new Response(null))
    const url = new URL(
      await garage(fetch).presignUploadPart("uploads", "v/a.mp4", "u+1", 3, { expiresIn: 600 }),
    )

    assertEquals(calls.length, 0)
    assertEquals(url.pathname, "/uploads/v/a.mp4")
    assertEquals(url.searchParams.get("partNumber"), "3")
    assertEquals(url.searchParams.get("uploadId"), "u+1")
    assertEquals(url.searchParams.get("X-Amz-Expires"), "600")
  })

  it("lists the stored parts across truncated pages, sending the marker back", async () => {
    const pages = [
      partsPage([[1, "&quot;e1&quot;", 5242880], [2, "&quot;e2&quot;", 5242880]], 2),
      partsPage([[3, "&quot;e3&quot;", 7]]),
    ]
    const { fetch, calls } = fakeFetch(() => new Response(pages[calls.length - 1]))
    const parts = await garage(fetch).listParts("uploads", "v/a.mp4", "u-1")

    assertEquals(parts, [
      { partNumber: 1, etag: `"e1"`, size: 5242880 },
      { partNumber: 2, etag: `"e2"`, size: 5242880 },
      { partNumber: 3, etag: `"e3"`, size: 7 },
    ])
    const [first, second] = calls.map((call) => new URL(call.url))
    assertEquals(calls.map((call) => call.init?.method), ["GET", "GET"])
    assertEquals(first.searchParams.get("uploadId"), "u-1")
    assertEquals(first.searchParams.has("part-number-marker"), false)
    assertEquals(second.searchParams.get("part-number-marker"), "2")
  })

  it("throws instead of paging forever when a truncated page's marker does not move", async () => {
    const { fetch, calls } = fakeFetch(() => new Response(partsPage([[1, "e1", 1]], 0)))
    await assertRejects(
      () => garage(fetch).listParts("uploads", "v/a.mp4", "u-1"),
      StorageError,
      "NextPartNumberMarker",
    )
    assertEquals(calls.length, 1)
  })

  it("completes with the parts in number order and their ETags escaped", async () => {
    const { fetch, calls } = fakeFetch(() => new Response("<CompleteMultipartUploadResult/>"))
    await garage(fetch).completeMultipartUpload("uploads", "v/a.mp4", "u-1", [
      { partNumber: 2, etag: `"e2"` },
      { partNumber: 1, etag: `"a<b&c"` },
    ])

    const url = new URL(calls[0].url)
    assertEquals(calls[0].init?.method, "POST")
    assertEquals(url.pathname, "/uploads/v/a.mp4")
    assertEquals(url.searchParams.get("uploadId"), "u-1")
    assertEquals(
      calls[0].init?.body,
      `<CompleteMultipartUpload>` +
        `<Part><PartNumber>1</PartNumber><ETag>&quot;a&lt;b&amp;c&quot;</ETag></Part>` +
        `<Part><PartNumber>2</PartNumber><ETag>&quot;e2&quot;</ETag></Part>` +
        `</CompleteMultipartUpload>`,
    )
  })

  it("escapes a carriage return in an ETag and refuses one XML cannot carry", async () => {
    const { fetch, calls } = fakeFetch(() => new Response("<CompleteMultipartUploadResult/>"))
    const storage = garage(fetch)
    await storage.completeMultipartUpload("uploads", "v/a.mp4", "u-1", [
      { partNumber: 1, etag: "a\rb" },
    ])
    assertEquals(
      calls[0].init?.body,
      `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>a&#13;b</ETag></Part>` +
        `</CompleteMultipartUpload>`,
    )

    const error = await assertRejects(
      () =>
        storage.completeMultipartUpload("uploads", "v/a.mp4", "u-1", [
          { partNumber: 1, etag: "a\u0001b" },
        ]),
      StorageError,
      "U+0001",
    )
    assertEquals(error.code, "invalid_config")
    assertEquals(calls.length, 1)
  })

  it("throws when the store refuses the completion or answers 200 with an error", async () => {
    const refused = fakeFetch(() => new Response(null, { status: 404 }))
    await assertRejects(
      () =>
        garage(refused.fetch).completeMultipartUpload("uploads", "v/a.mp4", "u-1", [
          { partNumber: 1, etag: "e1" },
        ]),
      StorageError,
      "HTTP 404",
    )

    const failed = fakeFetch(() =>
      new Response("<Error><Code>InvalidPart</Code><Message>part 1 is missing</Message></Error>")
    )
    await assertRejects(
      () =>
        garage(failed.fetch).completeMultipartUpload("uploads", "v/a.mp4", "u-1", [
          { partNumber: 1, etag: "e1" },
        ]),
      StorageError,
      "InvalidPart: part 1 is missing",
    )
  })

  it("aborts with a DELETE that names the upload id and accepts an upload already gone", async () => {
    const { fetch, calls } = fakeFetch(() => new Response(null, { status: 404 }))
    await garage(fetch).abortMultipartUpload("uploads", "v/a.mp4", "u-1")

    const url = new URL(calls[0].url)
    assertEquals(calls[0].init?.method, "DELETE")
    assertEquals(url.pathname, "/uploads/v/a.mp4")
    assertEquals(url.searchParams.get("uploadId"), "u-1")

    const denied = fakeFetch(() => new Response(null, { status: 403 }))
    await assertRejects(
      () => garage(denied.fetch).abortMultipartUpload("uploads", "v/a.mp4", "u-1"),
      StorageError,
      "HTTP 403",
    )
  })

  it("throws on 404 NoSuchBucket when aborting and accepts other 404 responses", async () => {
    const missingBucket = fakeFetch(() =>
      new Response(
        `<Error><Code>NoSuchBucket</Code>` +
          `<Message>The specified bucket does not exist</Message></Error>`,
        { status: 404 },
      )
    )
    const error = await assertRejects(
      () => garage(missingBucket.fetch).abortMultipartUpload("uploads", "v/a.mp4", "u-1"),
      StorageError,
      "NoSuchBucket",
    )
    assertEquals(error.status, 404)

    for (
      const body of [
        `<Error><Code>NoSuchUpload</Code>` +
        `<Message>The specified upload does not exist</Message></Error>`,
        "",
        "not xml",
      ]
    ) {
      const ok404 = fakeFetch(() => new Response(body, { status: 404 }))
      await garage(ok404.fetch).abortMultipartUpload("uploads", "v/a.mp4", "u-1")
    }
  })

  it("throws when reading a 404 response body fails while aborting", async () => {
    const broken = fakeFetch(() =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("connection reset"))
          },
        }),
        { status: 404 },
      )
    )
    const error = await assertRejects(
      () => garage(broken.fetch).abortMultipartUpload("uploads", "v/a.mp4", "u-1"),
      StorageError,
      "HTTP 404",
    )
    assertEquals(error.code, "request_failed")
    assertEquals(error.status, 404)
    assertEquals(error.operation, "abortMultipartUpload")
  })

  it("refuses a part number outside 1 to 10000 before any request", async () => {
    const { fetch, calls } = fakeFetch(() => new Response(null))
    const storage = garage(fetch)
    for (const partNumber of [0, 10001, 1.5, Number.NaN]) {
      await assertRejects(
        () => storage.presignUploadPart("uploads", "v/a.mp4", "u-1", partNumber),
        StorageError,
        "partNumber",
      )
      await assertRejects(
        () =>
          storage.completeMultipartUpload("uploads", "v/a.mp4", "u-1", [{ partNumber, etag: "e" }]),
        StorageError,
        "partNumber",
      )
    }
    assertEquals(calls.length, 0)
  })

  it("refuses an empty or repeated part list and an empty upload id before any request", async () => {
    const { fetch, calls } = fakeFetch(() => new Response(null))
    const storage = garage(fetch)
    const part = { partNumber: 1, etag: "e" }
    await assertRejects(
      () => storage.completeMultipartUpload("uploads", "v/a.mp4", "u-1", []),
      StorageError,
      "parts must not be empty",
    )
    await assertRejects(
      () => storage.completeMultipartUpload("uploads", "v/a.mp4", "u-1", [part, part]),
      StorageError,
      "repeat",
    )
    const calling = [
      () => storage.presignUploadPart("uploads", "v/a.mp4", "", 1),
      () => storage.listParts("uploads", "v/a.mp4", ""),
      () => storage.completeMultipartUpload("uploads", "v/a.mp4", "", [part]),
      () => storage.abortMultipartUpload("uploads", "v/a.mp4", ""),
    ]
    for (const call of calling) await assertRejects(call, StorageError, "uploadId")
    await assertRejects(
      () => storage.createMultipartUpload("uploads", "v/a.mp4", { contentType: " " }),
      StorageError,
      "contentType",
    )
    await assertRejects(
      () => storage.createMultipartUpload("uploads", "../a.mp4"),
      StorageError,
      "Object path must be relative",
    )
    assertEquals(calls.length, 0)
  })
})

describe("S3Storage failure messages", () => {
  it("carry the store's error code and message, never the rest of its error body", async () => {
    const body = `<?xml version="1.0" encoding="UTF-8"?><Error><Code>SignatureDoesNotMatch</Code>` +
      `<Message>The request signature we calculated does not match</Message>` +
      `<AWSAccessKeyId>AKIAIOSFODNN7EXAMPLE</AWSAccessKeyId>` +
      `<StringToSign>AWS4-HMAC-SHA256 20260102T030405Z</StringToSign>` +
      `<SignatureProvided>0123abcd</SignatureProvided></Error>`
    const { fetch } = fakeFetch(() => new Response(body, { status: 403 }))
    const error = await assertRejects(() => garage(fetch).delete("uploads", "a.png"))

    assert(error instanceof StorageError)
    assertEquals(
      error.message,
      "delete failed for uploads/a.png with HTTP 403: SignatureDoesNotMatch: " +
        "The request signature we calculated does not match",
    )
  })

  it("carry the status and the start of a body that is not S3 XML", async () => {
    const { fetch } = fakeFetch(() =>
      new Response(`<html>\n  <body>502 Bad Gateway</body>\n</html>${"x".repeat(500)}`, {
        status: 502,
      })
    )
    const error = await assertRejects(() => garage(fetch).delete("uploads", "a.png"), StorageError)

    assertEquals(error.status, 502)
    assert(
      error.message.startsWith(
        "delete failed for uploads/a.png with HTTP 502: <html> <body>502 Bad Gateway</body>",
      ),
      error.message,
    )
    assert(error.message.length < 300, "the body excerpt is capped")
  })

  it("never carry credentials or signature parameters a non-XML body echoes", async () => {
    const secretSession = "session-token-value"
    // Short enough that every secret sits inside the 200-character excerpt.
    const echo = `proxy error ?X-Amz-Credential=${CREDENTIALS.accessKeyId}` +
      `&X-Amz-Signature=0123abcd&X-Amz-Security-Token=${secretSession} ` +
      `${CREDENTIALS.accessKeyId} ${CREDENTIALS.secretAccessKey} ` +
      `${encodeURIComponent(CREDENTIALS.secretAccessKey)}`
    const { fetch } = fakeFetch(() => new Response(echo, { status: 400 }))
    const error = await assertRejects(
      () => garage(fetch, { sessionToken: secretSession }).delete("uploads", "a.png"),
      StorageError,
    )

    const secrets = [
      CREDENTIALS.accessKeyId,
      CREDENTIALS.secretAccessKey,
      encodeURIComponent(CREDENTIALS.secretAccessKey),
      "0123abcd",
    ]
    for (const secret of secrets) {
      assert(!error.message.includes(secret), `${secret} leaked: ${error.message}`)
    }
    assert(!error.message.includes(secretSession), error.message)
    assert(error.message.includes("proxy error"), error.message)
  })

  it("give no excerpt of an S3 error body that lacks its code and message", async () => {
    const fields = `<StringToSign>AWS4-HMAC-SHA256</StringToSign>` +
      `<SignatureProvided>0123abcd</SignatureProvided>`
    const bodies = [
      `<Error>${fields}</Error>`,
      `<Error xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${fields}</Error>`,
    ]
    for (const body of bodies) {
      const { fetch } = fakeFetch(() => new Response(body, { status: 403 }))
      const error = await assertRejects(
        () => garage(fetch).delete("uploads", "a.png"),
        StorageError,
      )
      assertEquals(error.message, "delete failed for uploads/a.png with HTTP 403")
    }
  })

  it("mask signature parameters written percent-encoded or as character references", async () => {
    const lowerSecret = encodeURIComponent(CREDENTIALS.secretAccessKey)
      .replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase())
    const forms = [
      "X-Amz-Signature%3Dsig-upper-pct",
      "X-Amz-Signature%3dsig-lower-pct",
      "X-Amz-Signature&#61;sig-decimal-ref",
      "x-amz-signature&#x3d;sig-hex-ref",
      `secret ${lowerSecret}`,
    ]
    for (const form of forms) {
      const { fetch } = fakeFetch(() => new Response(`proxy error ${form} end`, { status: 400 }))
      const error = await assertRejects(
        () => garage(fetch).delete("uploads", "a.png"),
        StorageError,
      )
      assert(!/sig-|wJalr/.test(error.message), `${form} leaked: ${error.message}`)
      assert(error.message.includes("<REDACTED>"), error.message)
    }
  })

  it("mask signatures a proxy page encodes twice, escapes or quotes from the header", async () => {
    const mixedSecret = encodeURIComponent(CREDENTIALS.secretAccessKey)
      .replace("%2F", "%2f")
    const forms = [
      "X-Amz-Signature%253Dsig-double-upper",
      "X-Amz-Signature%253dsig-double-lower",
      "X-Amz-Signature&equals;sig-named-ref",
      "Authorization: AWS4-HMAC-SHA256 Credential=x/y, SignedHeaders=host, Signature=sig-header",
      "Signature%3Dsig-header-pct",
      "&lt;SignatureProvided&gt;sig-escaped&lt;/SignatureProvided&gt;",
      "&lt;CanonicalRequest&gt;GET /a sig-amp&amp;sig-amp-tail&lt;/CanonicalRequest&gt;",
      "&#60;StringToSign&#62;sig-numeric-ref&#60;/StringToSign&#62;",
      `secret ${mixedSecret}`,
    ]
    for (const form of forms) {
      const { fetch } = fakeFetch(() => new Response(`proxy error ${form} end`, { status: 400 }))
      const error = await assertRejects(
        () => garage(fetch).delete("uploads", "a.png"),
        StorageError,
      )
      assert(!/sig-|wJalr/.test(error.message), `${form} leaked: ${error.message}`)
      assert(error.message.includes("<REDACTED>"), error.message)
      assert(error.message.endsWith(" end"), error.message)
    }
  })

  it("mask a 64 KiB body of parameter prefixes in linear time", async () => {
    // Without a cap on the parameter name this body took about a second to mask.
    const body = "X-Amz-".repeat(Math.floor(64 * 1024 / 6))
    const { fetch } = fakeFetch(() => new Response(body, { status: 400 }))
    const started = performance.now()
    await assertRejects(() => garage(fetch).delete("uploads", "a.png"), StorageError)
    const elapsed = performance.now() - started
    assert(elapsed < 300, `masking took ${Math.round(elapsed)} ms`)
  })

  it("mask the signing fields of an S3 error that reaches the excerpt unrecognised", async () => {
    // A proxy page that quotes the store's XML without its `<Error>` root.
    const body = `upstream said <StringToSign>AWS4-HMAC-SHA256 secret-scope</StringToSign>` +
      `<SignatureProvided>0123abcd</SignatureProvided>`
    const { fetch } = fakeFetch(() => new Response(body, { status: 502 }))
    const error = await assertRejects(() => garage(fetch).delete("uploads", "a.png"), StorageError)
    assert(!/secret-scope|0123abcd/.test(error.message), error.message)
    assert(error.message.includes("upstream said"), error.message)
  })

  it("read at most 64 KiB of an error body that never ends", async () => {
    const endless = endlessBody()
    const { fetch } = fakeFetch(() => new Response(endless.body, { status: 500 }))
    const error = await assertRejects(() => garage(fetch).delete("uploads", "a.png"), StorageError)
    assert(error.message.startsWith("delete failed for uploads/a.png with HTTP 500"))
    assert(endless.sent <= 128 * 1024, `${endless.sent} bytes were read`)
    assertEquals(endless.cancelled, true)
  })
})

/** A body that sends 16 KiB chunks for as long as it is read, counting what it sent. */
function endlessBody() {
  const chunk = new Uint8Array(16 * 1024).fill(0x61)
  const state = { sent: 0, cancelled: false, body: new ReadableStream<Uint8Array>() }
  state.body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(chunk)
      state.sent += chunk.length
    },
    cancel() {
      state.cancelled = true
    },
  })
  return state
}

describe("S3Storage success replies", () => {
  it("refuse a reply past 16 MiB from every call that reads one, instead of reading on", async () => {
    const cap = 16 * 1024 * 1024
    const bodies: ReturnType<typeof endlessBody>[] = []
    const { fetch } = fakeFetch(() => {
      const endless = endlessBody()
      bodies.push(endless)
      return new Response(endless.body, { status: 200 })
    })
    const storage = garage(fetch)
    const calls: [string, () => Promise<unknown>][] = [
      ["copy", () => storage.copy("uploads", "a.png", "b.png")],
      ["list", () => storage.list("uploads", "")],
      ["createMultipartUpload", () => storage.createMultipartUpload("uploads", "a.png")],
      ["listParts", () => storage.listParts("uploads", "a.png", "u-1")],
      [
        "completeMultipartUpload",
        () =>
          storage.completeMultipartUpload("uploads", "a.png", "u-1", [{
            partNumber: 1,
            etag: "e",
          }]),
      ],
    ]
    for (const [operation, call] of calls) {
      const error = await assertRejects(call, StorageError, `${operation} failed for uploads/`)
      assert(error.message.endsWith(`: the reply is larger than ${cap} bytes`), error.message)
      const endless = bodies.at(-1)!
      assert(endless.sent <= cap + 64 * 1024, `${operation} read ${endless.sent} bytes`)
      assertEquals(endless.cancelled, true, `${operation} left the body open`)
    }
    assertEquals(bodies.length, calls.length)
  })
})

describe("S3Storage deadline timer", () => {
  it("is cleared once a call settles, so it never aborts a finished call's signal", async () => {
    using time = new FakeTime()
    const { fetch, calls } = fakeFetch(() => new Response(null, { status: 204 }))
    await garage(fetch, { timeoutMs: 20 }).delete("uploads", "a.png")
    time.tick(1_000)
    assertEquals(calls[0].init?.signal?.aborted, false)
  })
})

describe("S3Storage deadlines", () => {
  it("ends a call to a store that never answers with an error naming the operation", async () => {
    const error = await assertRejects(
      () => garage(silentFetch, { timeoutMs: 20 }).head("uploads", "a.png"),
      StorageError,
    )
    assertEquals(error.message, "head timed out after 20 ms for uploads/a.png")
    assertEquals(error.operation, "head")
  })

  it("keeps the body read under the same deadline", async () => {
    const { fetch } = fakeFetch(() => new Response(stalledBody(), { status: 206 }))
    await assertRejects(
      () => garage(fetch, { timeoutMs: 20 }).getRange("uploads", "a.bin", 0, 99),
      StorageError,
      "getRange timed out after 20 ms",
    )
  })

  it("passes the deadline's signal to fetch from every call, so a real request is cancelled", async () => {
    const { fetch, calls } = fakeFetch(() => new Response("", { status: 200 }))
    const storage = garage(fetch)
    const runs: Promise<unknown>[] = [
      storage.upload("uploads", "a.png", "x"),
      storage.doesExist("uploads", "a.png"),
      storage.head("uploads", "a.png"),
      storage.getRange("uploads", "a.png", 0, 1),
      storage.copy("uploads", "a.png", "b.png"),
      storage.delete("uploads", "a.png"),
      storage.list("uploads", ""),
      storage.createMultipartUpload("uploads", "a.png"),
      storage.listParts("uploads", "a.png", "u-1"),
      storage.completeMultipartUpload("uploads", "a.png", "u-1", [{ partNumber: 1, etag: "e" }]),
      storage.abortMultipartUpload("uploads", "a.png", "u-1"),
    ]
    await Promise.all(runs.map((run) => run.catch(() => {})))

    assertEquals(calls.length, runs.length)
    for (const call of calls) assert(call.init?.signal instanceof AbortSignal, call.url)
  })

  it("throws the caller's abort reason when the caller's signal aborts", async () => {
    const controller = new AbortController()
    const reason = new Error("caller gave up")
    const pending = garage(silentFetch).list("uploads", "", { signal: controller.signal })
    controller.abort(reason)
    assertEquals(await pending.catch((error: unknown) => error), reason)
  })

  it("throws at once for a signal that is already aborted, before any request", async () => {
    const { fetch, calls } = fakeFetch(() => new Response(null))
    const reason = new Error("already gone")
    const pending = garage(fetch).delete("uploads", "a.png", { signal: AbortSignal.abort(reason) })
    assertEquals(await pending.catch((error: unknown) => error), reason)
    assertEquals(calls.length, 0)
  })

  it("rejects a timeout that is not a whole number from 1 ms to a timer's limit", () => {
    for (const timeoutMs of [0, -1, 1.5, Number.NaN, 2 ** 31]) {
      assertThrows(() => garage(undefined, { timeoutMs }), StorageError, "timeoutMs")
    }
  })
})

describe("S3Storage endpoint validation", () => {
  it("rejects an invalid endpoint or one with a path, query or fragment", () => {
    const invalid = [
      "https://s3.example.com/prefix",
      "https://s3.example.com/a/b",
      "https://s3.example.com?a=1",
      "https://s3.example.com/#frag",
      "ftp://s3.example.com",
      "not-a-url",
    ]
    for (const endpoint of invalid) {
      const error = assertThrows(
        () => garage(undefined, { endpoint }),
        StorageError,
      )
      assertEquals(error.code, "invalid_config")
      assert(error.message.includes(endpoint), `${endpoint} missing from ${error.message}`)
    }
    for (const endpoint of ["https://s3.example.com", "https://s3.example.com/", undefined]) {
      garage(undefined, { endpoint })
    }
  })
  it("rejects an endpoint with embedded credentials without echoing them", () => {
    const cases: Array<[string, string[]]> = [
      ["https://u:secret@s3.example.com", ["u:", "secret"]],
      ["https://u:secret@s3.example.com/path", ["u:", "secret"]],
      ["https://u@s3.example.com", ["u@"]],
      ["https://:secret@s3.example.com", [":secret", "secret"]],
      ["ftp://u:secret@s3.example.com", ["u:", "secret"]],
      ["https://u:secret@s3.example.com:badport", ["u:", "secret"]],
      ["https://u:p@ss@s3.example.com:badport", ["u:", "p@ss"]],
      ["https://u:sec/ret@s3.example.com", ["u:", "sec", "ret"]],
      ["https://u:1/secret@s3.example.com", ["u:", "secret"]],
      ["https://AKID:wJalr/K7MD@s3.example.com:9000", ["AKID", "wJalr", "K7MD"]],
      ["u:secret@s3.example.com", ["u:", "secret"]],
      ["https:/u:secret@s3.example.com:bad", ["u:", "secret"]],
      ["https://u:sec ret@s3.example.com:bad", ["u:", "sec ret"]],
    ]
    for (const [endpoint, secrets] of cases) {
      const error = assertThrows(
        () => garage(undefined, { endpoint }),
        StorageError,
      )
      assertEquals(error.code, "invalid_config")
      for (const secret of secrets) {
        assert(!error.message.includes(secret), `${secret} leaked in ${error.message}`)
      }
    }
  })
})

describe("S3Storage without an fs", () => {
  it("downloads through the running runtime's file system, which works on Node and Bun too", async () => {
    const written: string[] = []
    const fakes: Pick<typeof runtimeFileSystem, "writeStream" | "sync" | "rename"> = {
      writeStream: async (path, source) => {
        written.push(path)
        return (await new Response(source).arrayBuffer()).byteLength
      },
      sync: (path) => {
        written.push(`sync ${path}`)
        return Promise.resolve()
      },
      rename: (from, to) => {
        written.push(`${from} -> ${to}`)
        return Promise.resolve()
      },
    }
    await withProperties(runtimeFileSystem, fakes, async () => {
      const { fetch } = fakeFetch(() => new Response(new Uint8Array([1, 2, 3])))
      // A bare file name has no parent folder to make, so `mkdirp` stays out of it.
      assertEquals(await garage(fetch).download("uploads", "a.png", "copy.png"), 3)
    })
    assertEquals(written, [written[0], `sync ${written[0]}`, `${written[0]} -> copy.png`, `sync .`])
  })
})
