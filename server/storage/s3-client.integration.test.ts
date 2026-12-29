/**
 * `S3Storage`'s browser-upload and object-management methods against real stores:
 * MinIO, and Garage, the store Seed bundles. `s3.test.ts` pins the URLs with a fake
 * `fetch`; only a store that checks the signature shows the signed headers are enforced.
 *
 * Isolation: every key carries a random prefix and is deleted in a `finally` through the
 * harness's own `deleteObject`, not through the code under test.
 */

import { assert, assertEquals, assertMatch, assertRejects } from "@std/assert"
import { describe, it } from "@std/testing/bdd"
import {
  deleteObject,
  ensureBucket,
  garageSettings,
  putPart,
  requireReachable,
  type S3Settings,
  s3Settings,
  uniqueKeyPrefix,
} from "@integration-testing"
import { StorageError } from "./errors.ts"
import { S3Storage } from "./s3.ts"

const STORES: [string, () => S3Settings][] = [["MinIO", s3Settings], ["Garage", garageSettings]]

/** Reach the store, make sure its bucket exists, and build a path-style provider. */
async function connect(settings: S3Settings): Promise<S3Storage> {
  await requireReachable(settings.address)
  await ensureBucket(settings)
  return new S3Storage({
    region: settings.region,
    accessKeyId: settings.accessKeyId,
    secretAccessKey: settings.secretAccessKey,
    endpoint: settings.endpoint,
    forcePathStyle: true,
  })
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])

for (const [name, settingsOf] of STORES) {
  describe(`S3Storage against ${name}`, () => {
    it("uploads through a presigned PUT, then heads, reads, lists and deletes the object", async () => {
      const settings = settingsOf()
      const storage = await connect(settings)
      const prefix = `${uniqueKeyPrefix("s3client")}/`
      const key = `${prefix}avatar.png`

      try {
        const put = await fetch(
          await storage.presignPut(settings.bucket, key, {
            contentType: "image/png",
            contentLength: PNG.length,
          }),
          { method: "PUT", body: PNG, headers: { "content-type": "image/png" } },
        )
        await put.body?.cancel()
        assertEquals(put.status, 200)

        const info = await storage.head(settings.bucket, key)
        assertEquals(info?.size, PNG.length)
        assertEquals(info?.contentType, "image/png")
        assert(info?.etag !== undefined && info.lastModified instanceof Date)

        assertEquals(await storage.getRange(settings.bucket, key, 0, 3), PNG.slice(0, 4))

        const get = await fetch(
          await storage.presignGet(settings.bucket, key, {
            responseContentType: "application/octet-stream",
            responseContentDisposition: `attachment; filename="avatar.png"`,
          }),
        )
        assertEquals(new Uint8Array(await get.arrayBuffer()), PNG)
        assertEquals(get.headers.get("content-type"), "application/octet-stream")
        assertEquals(get.headers.get("content-disposition"), `attachment; filename="avatar.png"`)

        const page = await storage.list(settings.bucket, prefix)
        assertEquals(page.objects.map((object) => [object.key, object.size]), [[key, PNG.length]])

        await storage.delete(settings.bucket, key)
        assertEquals(await storage.head(settings.bucket, key), null)
      } finally {
        await deleteObject(settings, key)
      }
    })

    it("refuses a presigned PUT whose type or size differs from the signed one", async () => {
      const settings = settingsOf()
      const storage = await connect(settings)
      const key = `${uniqueKeyPrefix("s3client")}/signed.png`

      try {
        const url = await storage.presignPut(settings.bucket, key, {
          contentType: "image/png",
          contentLength: PNG.length,
        })
        const otherType = await fetch(url, {
          method: "PUT",
          body: PNG,
          headers: { "content-type": "text/html" },
        })
        await otherType.body?.cancel()
        assertEquals(otherType.status, 403)

        const bigger = await fetch(url, {
          method: "PUT",
          body: new Uint8Array(PNG.length + 1),
          headers: { "content-type": "image/png" },
        })
        await bigger.body?.cancel()
        assertEquals(bigger.status, 403)

        assertEquals(await storage.head(settings.bucket, key), null)
      } finally {
        await deleteObject(settings, key)
      }
    })

    it("copies an object to a key the upload URL cannot reach", async () => {
      const settings = settingsOf()
      const storage = await connect(settings)
      const prefix = uniqueKeyPrefix("s3client")
      const staging = `${prefix}/tmp/a b.png`
      const final = `${prefix}/final.png`

      try {
        const url = await storage.presignPut(settings.bucket, staging, {
          contentType: "image/png",
          contentLength: PNG.length,
        })
        const upload = (body: Uint8Array<ArrayBuffer>) =>
          fetch(url, { method: "PUT", body, headers: { "content-type": "image/png" } })
            .then(async (response) => {
              await response.body?.cancel()
              return response.status
            })
        assertEquals(await upload(PNG), 200)

        await storage.copy(settings.bucket, staging, final)
        assertEquals(await upload(new Uint8Array(PNG.length)), 200)

        const info = await storage.head(settings.bucket, final)
        assertEquals([info?.size, info?.contentType], [PNG.length, "image/png"])
        assertEquals(await storage.getRange(settings.bucket, final, 0, PNG.length - 1), PNG)
        await assertRejects(() => storage.copy(settings.bucket, `${prefix}/gone`, final))
      } finally {
        await deleteObject(settings, staging)
        await deleteObject(settings, final)
      }
    })

    it("uploads a file in three presigned parts, lists them, completes and reads it back", async () => {
      const settings = settingsOf()
      const storage = await connect(settings)
      const key = `${uniqueKeyPrefix("s3client")}/video.mp4`
      // S3 refuses a part below 5 MiB unless it is the last one.
      const MIB = 1024 * 1024
      const parts = [5 * MIB, 5 * MIB, 123].map((size, index) =>
        new Uint8Array(size).fill(index + 1)
      )
      let uploadId: string | undefined
      let passed = false

      try {
        uploadId = await storage.createMultipartUpload(settings.bucket, key, {
          contentType: "video/mp4",
        })
        const etags: string[] = []
        for (const [index, body] of parts.entries()) {
          const url = await storage.presignUploadPart(settings.bucket, key, uploadId, index + 1)
          etags.push(await putPart(name, index + 1, url, body))
        }

        const listed = await storage.listParts(settings.bucket, key, uploadId)
        assertEquals(
          listed.map((part) => [part.partNumber, part.size]),
          parts.map((body, index) => [index + 1, body.length]),
        )
        assertEquals(listed.map((part) => part.etag), etags)

        await storage.completeMultipartUpload(
          settings.bucket,
          key,
          uploadId,
          listed.map(({ partNumber, etag }) => ({ partNumber, etag })).reverse(),
        )

        const info = await storage.head(settings.bucket, key)
        assertEquals([info?.size, info?.contentType], [10 * MIB + 123, "video/mp4"])
        const get = await fetch(await storage.presignGet(settings.bucket, key))
        const expected = new Uint8Array(10 * MIB + 123)
        parts.reduce((offset, body) => (expected.set(body, offset), offset + body.length), 0)
        // Digests, since a byte-by-byte diff of 10 MiB is slow and unreadable when it fails.
        const digest = async (bytes: BufferSource) =>
          new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
        assertEquals(await digest(await get.arrayBuffer()), await digest(expected))
        passed = true
      } finally {
        if (!passed && uploadId !== undefined) {
          await storage.abortMultipartUpload(settings.bucket, key, uploadId).catch(() => {})
        }
        const deletion = deleteObject(settings, key)
        if (passed) await deletion
        else await deletion.catch(() => {})
      }
    })

    it("aborts a multipart upload, after which its parts are gone", async () => {
      const settings = settingsOf()
      const storage = await connect(settings)
      const key = `${uniqueKeyPrefix("s3client")}/aborted.mp4`
      const uploadId = await storage.createMultipartUpload(settings.bucket, key)
      let aborted = false
      let passed = false

      try {
        const url = await storage.presignUploadPart(settings.bucket, key, uploadId, 1)
        await putPart(name, 1, url, new Uint8Array(10))
        assertEquals((await storage.listParts(settings.bucket, key, uploadId)).length, 1)

        await storage.abortMultipartUpload(settings.bucket, key, uploadId)
        const error = await assertRejects(
          () => storage.listParts(settings.bucket, key, uploadId),
          StorageError,
        )
        assertEquals(error.status, 404)
        assertMatch(error.message, / with HTTP 404: NoSuchUpload(?::|$)/)
        aborted = true
        assertEquals(await storage.head(settings.bucket, key), null)
        passed = true
      } finally {
        // Deleting the key leaves multipart parts behind. Preserve the original test failure.
        if (!aborted) {
          await storage.abortMultipartUpload(settings.bucket, key, uploadId).catch(() => {})
        }
        const deletion = deleteObject(settings, key)
        if (passed) await deletion
        else await deletion.catch(() => {})
      }
    })

    it("pages through a prefix with the continuation token", async () => {
      const settings = settingsOf()
      const storage = await connect(settings)
      const prefix = `${uniqueKeyPrefix("s3client")}/`
      const keys = [`${prefix}a.txt`, `${prefix}b.txt`]

      try {
        for (const key of keys) await storage.upload(settings.bucket, key, key)

        const first = await storage.list(settings.bucket, prefix, { maxKeys: 1 })
        assertEquals(first.objects.map((object) => object.key), [keys[0]])
        assert(first.continuationToken !== undefined)

        const second = await storage.list(settings.bucket, prefix, {
          maxKeys: 1,
          continuationToken: first.continuationToken,
        })
        assertEquals(second.objects.map((object) => object.key), [keys[1]])
        assertEquals(second.continuationToken, undefined)
      } finally {
        for (const key of keys) await deleteObject(settings, key)
      }
    })
  })
}
