import { escapeXml } from "@spy4x/platform/universal/xml"
import { StorageError } from "./errors.ts"
import { createObjectFs } from "./fs.ts"
import { assertBucket, assertDestinationPath, encodeS3Path, resolveObjectKey } from "./paths.ts"
import type { FileStorage, ObjectFs, PresignOptions, UploadBody } from "./ports.ts"
import {
  assertS3Endpoint,
  DEFAULT_EXPIRES_IN_SECONDS,
  MAX_PRESIGN_EXPIRES_IN_SECONDS,
  type PresignRequest,
  signS3Request,
} from "./sigv4.ts"

/** Default AWS region; overridden by configuration, never read from the environment here. */
export const DEFAULT_S3_REGION = "us-east-1"

/**
 * AWS's regional S3 endpoint, used when `config.endpoint` is not set.
 *
 * Not checked against a real AWS endpoint in this repository — no third-party
 * network call is made from here — so this is pinned only as a URL-shape unit
 * test, against the documented `s3.<region>.amazonaws.com` pattern.
 */
export function defaultS3Endpoint(region: string): string {
  return `https://s3.${region}.amazonaws.com`
}

/** Loopback hosts where a bucket as subdomain cannot resolve, e.g. the MinIO default. */
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)$/

/** Options of `S3Storage.presignPut`: the one type and the one size the upload may have. */
export interface PresignPutOptions {
  /** `Content-Type` the upload must send, e.g. `image/png`. Signed, so it cannot change. */
  contentType: string
  /** Exact size in bytes the upload must have. Signed, so a bigger body is refused. */
  contentLength: number
  /** Lifetime of the URL in seconds. Defaults to the provider's `expiresIn`. */
  expiresIn?: number
}

/** Options of `S3Storage.presignGet`: how the store labels the file it sends back. */
export interface PresignGetOptions {
  /** `Content-Type` of the response, overriding the stored one. */
  responseContentType?: string
  /** `Content-Disposition` of the response, e.g. `attachment; filename="report.pdf"`. */
  responseContentDisposition?: string
  /** Lifetime of the URL in seconds. Defaults to the provider's `expiresIn`. */
  expiresIn?: number
}

/** What `S3Storage.head` reports about one object. */
export interface S3ObjectInfo {
  /** Size in bytes. */
  size: number
  /** Stored `Content-Type`, when the store reports one. */
  contentType?: string
  /** Entity tag, quotes included, as the store sends it. */
  etag?: string
  /** When the object was last written, when the store reports it. */
  lastModified?: Date
}

/** One object in a `S3Storage.list` page. */
export interface S3ListedObject {
  /** Object key, relative to the bucket. */
  key: string
  /** Size in bytes. */
  size: number
  /** Entity tag, quotes included, as the store sends it. */
  etag?: string
  /** When the object was last written, when the store reports it. */
  lastModified?: Date
}

/** One page of `S3Storage.list`. */
export interface S3ListPage {
  /** The objects of this page, in the store's key order. */
  objects: S3ListedObject[]
  /** Pass to the next `list` call to read the next page; absent on the last page. */
  continuationToken?: string
}

/** Per-call options of every `S3Storage` method that talks to the store. */
export interface S3CallOptions {
  /**
   * Cancels the call. It joins the client's `timeoutMs` deadline: whichever ends first stops
   * the request and the read of its body, and an abort rejects with the signal's reason.
   */
  signal?: AbortSignal
}

/** Options of `S3Storage.list`. */
export interface S3ListOptions extends S3CallOptions {
  /** At most this many keys per page, 1 to 1000. The store's default is 1000. */
  maxKeys?: number
  /** `continuationToken` of the previous page. */
  continuationToken?: string
}

/** Options of `S3Storage.createMultipartUpload`. */
export interface CreateMultipartUploadOptions extends S3CallOptions {
  /** `Content-Type` the finished object is stored with, e.g. `video/mp4`. */
  contentType?: string
}

/** Options of `S3Storage.presignUploadPart`. */
export interface PresignUploadPartOptions {
  /** Lifetime of the URL in seconds. Defaults to the provider's `expiresIn`. */
  expiresIn?: number
}

/** One part of a multipart upload, as `S3Storage.listParts` reports it. */
export interface S3UploadedPart {
  /** Part number, 1 to 10000. */
  partNumber: number
  /** Entity tag, quotes included, as the store sends it; pass it back to complete the upload. */
  etag: string
  /** Size in bytes. */
  size: number
}

/** Deadline of one call when `S3StorageConfig.timeoutMs` is not set. */
const DEFAULT_TIMEOUT_MS = 30_000

/** At most this many characters of an error body that is not S3 XML reach a message. */
const ERROR_EXCERPT_LENGTH = 200

/**
 * The most bytes of a success reply (a listing, a part list, an upload id) read into memory. A
 * full ListObjectsV2 page of 1000 keys of the longest length S3 allows stays under 2 MiB.
 */
const MAX_REPLY_BYTES = 16 * 1024 * 1024

/** The most bytes of an error reply read for its code, its message or an excerpt. */
const MAX_ERROR_BODY_BYTES = 64 * 1024

/** The highest part number S3 accepts in one multipart upload. */
const MAX_PART_NUMBER = 10000

type SignedMethod = "GET" | "PUT" | "POST" | "HEAD" | "DELETE"

/** Configuration of {@link S3Storage}: the region, the credentials and the injectable parts. */
export interface S3StorageConfig {
  /** The region requests are signed for, such as `eu-central-1`. Must not be empty. */
  region: string
  /** The access key id of the credentials. */
  accessKeyId: string
  /** The secret access key of the credentials. */
  secretAccessKey: string
  /** The session token of temporary credentials, when there is one. */
  sessionToken?: string
  /**
   * Custom endpoint, e.g. `http://127.0.0.1:9000` for MinIO. Must be an HTTP(S) origin with no
   * path, query or fragment (passing one throws `StorageError` with `invalid_config`).
   */
  endpoint?: string
  /** Force `endpoint/bucket/key` addressing instead of `bucket.endpoint/key`. */
  forcePathStyle?: boolean
  /** Presign lifetime in seconds. Defaults to 3600. */
  expiresIn?: number
  /** Clock used for the signature date. Injected so tests pin the signature. */
  clock?: () => Date
  /** Fetch used for data transfer. Injected so tests never touch the network. */
  fetch?: typeof fetch
  /**
   * Deadline of one whole call in milliseconds, the read of the reply's body included, so a
   * store that never answers cannot hang the caller. Defaults to 30000. Raise it for a
   * `download` or `upload` of a file too large to move in that time, and for a `copy` or
   * `completeMultipartUpload` of a large object, which a store can take minutes to finish.
   */
  timeoutMs?: number
  /**
   * Filesystem destination for `download`. Defaults to the running runtime's files: Deno, Node or
   * Bun.
   */
  fs?: ObjectFs
}

/**
 * S3-compatible provider and client: presigned PUT and GET URLs for browsers,
 * head, ranged read, copy, delete, list and multipart upload, for AWS, MinIO and Garage.
 *
 * Presigning is pure computation over Web Crypto (`signS3Request`), so the
 * package needs no AWS SDK: only the methods that talk to the store call
 * `fetch`, and that is injectable. The default presign
 * carries no ACL — objects stay private unless a caller passes
 * `{ acl: "public-read" }` explicitly.
 */
export class S3Storage implements FileStorage {
  private readonly config: S3StorageConfig
  private readonly fetcher: typeof fetch
  private readonly clock: () => Date
  private readonly fs: ObjectFs
  private readonly expiresIn: number
  private readonly timeoutMs: number

  /**
   * Checks `config` and keeps it.
   *
   * @throws StorageError `invalid_config` when the region or the credentials are empty, `endpoint`
   *   is invalid or carries a path, query or fragment, or `timeoutMs` is out of range, and
   *   `invalid_expiry` when `expiresIn` is out of range.
   */
  constructor(config: S3StorageConfig) {
    if (config.region.length === 0) {
      throw new StorageError("invalid_config", "region is required for the s3 provider")
    }
    if (config.accessKeyId.length === 0 || config.secretAccessKey.length === 0) {
      throw new StorageError("invalid_config", "S3 credentials are required for the s3 provider")
    }
    if (config.endpoint !== undefined) assertS3Endpoint(config.endpoint)
    const expiresIn = config.expiresIn ?? DEFAULT_EXPIRES_IN_SECONDS
    if (
      !Number.isInteger(expiresIn) || expiresIn < 1 ||
      expiresIn > MAX_PRESIGN_EXPIRES_IN_SECONDS
    ) {
      throw new StorageError(
        "invalid_expiry",
        `expiresIn must be an integer between 1 and ${MAX_PRESIGN_EXPIRES_IN_SECONDS}`,
      )
    }
    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
    // A timer longer than 2^31 - 1 ms fires at once on every runtime.
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2 ** 31 - 1) {
      throw new StorageError("invalid_config", "timeoutMs must be an integer between 1 and 2^31-1")
    }
    this.timeoutMs = timeoutMs
    this.config = config
    this.fetcher = config.fetch ?? fetch
    this.clock = config.clock ?? (() => new Date())
    this.fs = config.fs ?? createObjectFs()
    this.expiresIn = expiresIn
  }

  /**
   * Presign a PUT. The default result carries no ACL; passing
   * `{ acl: "public-read" }` is the only way to get one, and it makes every
   * object uploaded through the URL world-readable.
   */
  async getUploadURL(bucket: string, path: string, options?: PresignOptions): Promise<string> {
    // `await` so an invalid bucket or key rejects rather than throwing
    // synchronously out of an `async` method's caller.
    const address = await Promise.resolve().then(() => this.addressFor(bucket, path))
    return await this.presign("PUT", address, options)
  }

  /** Presign a GET. `options.acl` is never applied to a download. */
  async getDownloadURL(bucket: string, path: string, options?: PresignOptions): Promise<string> {
    const address = await Promise.resolve().then(() => this.addressFor(bucket, path))
    return await this.presign("GET", address, { expiresIn: options?.expiresIn })
  }

  /** Writes `body` to `path` in `bucket` with one PUT. */
  async upload(
    bucket: string,
    path: string,
    body: UploadBody,
    options?: S3CallOptions,
  ): Promise<void> {
    await this.withDeadline("upload", bucket, path, options, async (signal) => {
      const url = await this.getUploadURL(bucket, path)
      const payload = body instanceof Uint8Array ? body : new TextEncoder().encode(body)
      const response = await this.fetchOrFail(
        url,
        { method: "PUT", body: new Uint8Array(payload).slice(), signal },
        "upload",
        bucket,
        path,
      )
      if (!response.ok) {
        throw await this.failure("upload", response, bucket, path)
      }
      await response.body?.cancel().catch(() => {})
    })
  }

  /**
   * Stream the object into `toPath` and return the byte count written.
   *
   * `toPath` is the caller's file rather than an object key, so a relative
   * destination is accepted and resolves against the process working
   * directory; what is rejected is a `..` segment or a NUL byte, because a
   * filename that can climb is still a filename that can climb.
   */
  async download(
    bucket: string,
    fromPath: string,
    toPath: string,
    options?: S3CallOptions,
  ): Promise<number> {
    const destination = assertDestinationPath(toPath)
    return await this.withDeadline("download", bucket, fromPath, options, async (signal) => {
      const url = await this.getDownloadURL(bucket, fromPath)
      const response = await this.fetchOrFail(
        url,
        { method: "GET", signal },
        "download",
        bucket,
        fromPath,
      )
      if (!response.ok || response.body === null) {
        throw await this.failure("download", response, bucket, fromPath)
      }
      return await this.fs.writeObject(destination, response.body)
    })
  }

  /**
   * `false` for a 404, and a thrown `StorageError` for every other failure.
   *
   * Signed for `HEAD` on its own presign, not by reusing `getDownloadURL`'s
   * `GET` signature with the method swapped on the request: a signature covers
   * the method, so a HEAD sent against a GET-signed URL is rejected by a real
   * bucket even though nothing in this package's own tests noticed.
   */
  async doesExist(bucket: string, path: string, options?: S3CallOptions): Promise<boolean> {
    const operation = "doesExist"
    return await this.withDeadline(operation, bucket, path, options, async (signal) => {
      const address = this.addressFor(bucket, path)
      const url = await this.presign("HEAD", address)
      const response = await this.fetchOrFail(
        url,
        { method: "HEAD", signal },
        operation,
        bucket,
        path,
      )
      if (response.ok) return true
      if (response.status === 404) return false
      throw await this.failure(operation, response, bucket, path)
    })
  }

  /**
   * Presign a browser upload of one exact file: the URL accepts a PUT only with
   * this `Content-Type` and a body of exactly `contentLength` bytes, because
   * both headers are signed. No ACL is signed, so the object stays private.
   */
  async presignPut(bucket: string, path: string, options: PresignPutOptions): Promise<string> {
    const address = await Promise.resolve().then(() => this.addressFor(bucket, path))
    const { contentType, contentLength } = options
    if (contentType.trim() === "") {
      throw new StorageError("invalid_config", "contentType must not be empty")
    }
    if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
      throw new StorageError("invalid_config", "contentLength must be a non-negative integer")
    }
    return await this.presign("PUT", address, {
      expiresIn: options.expiresIn,
      headers: { "content-type": contentType, "content-length": String(contentLength) },
    })
  }

  /**
   * Presign a download, optionally telling the store which `Content-Type` and
   * `Content-Disposition` to answer with, so a browser saves the file under its
   * own name, or never renders an upload as a page of this origin.
   */
  async presignGet(bucket: string, path: string, options: PresignGetOptions = {}): Promise<string> {
    const address = await Promise.resolve().then(() => this.addressFor(bucket, path))
    return await this.presign("GET", address, {
      expiresIn: options.expiresIn,
      query: {
        "response-content-type": options.responseContentType,
        "response-content-disposition": options.responseContentDisposition,
      },
    })
  }

  /** Size, type, entity tag and date of one object, or `null` when it does not exist. */
  async head(bucket: string, path: string, options?: S3CallOptions): Promise<S3ObjectInfo | null> {
    return await this.withDeadline("head", bucket, path, options, async (signal) => {
      const address = this.addressFor(bucket, path)
      const url = await this.presign("HEAD", address)
      const response = await this.fetchOrFail(url, { method: "HEAD", signal }, "head", bucket, path)
      if (response.status === 404) return null
      if (!response.ok) throw await this.failure("head", response, bucket, path)
      const info: S3ObjectInfo = { size: Number(response.headers.get("content-length") ?? "0") }
      const contentType = response.headers.get("content-type")
      const etag = response.headers.get("etag")
      const lastModified = response.headers.get("last-modified")
      if (contentType !== null) info.contentType = contentType
      if (etag !== null) info.etag = etag
      if (lastModified !== null) info.lastModified = new Date(lastModified)
      return info
    })
  }

  /**
   * Read bytes `start` to `end` of one object, both inclusive: the first bytes
   * of an upload are enough to check what the file really is. A range that
   * starts past the end of the object reads as no bytes, and never more than
   * the range is kept, even from a store that ignores `Range`.
   */
  async getRange(
    bucket: string,
    path: string,
    start: number,
    end: number,
    options?: S3CallOptions,
  ): Promise<Uint8Array> {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
      throw new StorageError("invalid_config", "range must be integers with 0 <= start <= end")
    }
    return await this.withDeadline("getRange", bucket, path, options, async (signal) => {
      const address = this.addressFor(bucket, path)
      const url = await this.presign("GET", address)
      const response = await this.fetchOrFail(
        url,
        { method: "GET", headers: { range: `bytes=${start}-${end}` }, signal },
        "getRange",
        bucket,
        path,
      )
      if (response.status === 416) {
        await response.body?.cancel().catch(() => {})
        return new Uint8Array(0)
      }
      if (!response.ok || response.body === null) {
        throw await this.failure("getRange", response, bucket, path)
      }
      const skip = response.status === 206 ? 0 : start
      return await readBounded(response.body, skip, end - start + 1)
    })
  }

  /**
   * Copy one object to another key of the same bucket inside the store (CopyObject), with its
   * type and metadata, without the bytes passing through this process. A missing source throws.
   * S3 can answer a failed copy with HTTP 200 and an `<Error>` body, so the body is read too.
   */
  async copy(
    bucket: string,
    fromPath: string,
    toPath: string,
    options?: S3CallOptions,
  ): Promise<void> {
    await this.withDeadline("copy", bucket, fromPath, options, async (signal) => {
      const source = resolveObjectKey(bucket, fromPath)
      const address = this.addressFor(bucket, toPath)
      const copySource = `/${encodeS3Path(source)}`
      const headers = { "x-amz-copy-source": copySource }
      const url = await this.presign("PUT", address, { headers })
      const response = await this.fetchOrFail(
        url,
        { method: "PUT", headers, signal },
        "copy",
        bucket,
        fromPath,
      )
      if (!response.ok) throw await this.failure("copy", response, bucket, fromPath)
      const body = await this.replyText(response, "copy", bucket, fromPath)
      if (isS3Error(body)) {
        throw await this.failure("copy", new Response(body, { status: 200 }), bucket, fromPath)
      }
    })
  }

  /** Delete one object. Deleting an object that is not there succeeds; a missing bucket throws. */
  async delete(bucket: string, path: string, options?: S3CallOptions): Promise<void> {
    await this.withDeadline("delete", bucket, path, options, async (signal) => {
      const address = this.addressFor(bucket, path)
      const url = await this.presign("DELETE", address)
      const response = await this.fetchOrFail(
        url,
        { method: "DELETE", signal },
        "delete",
        bucket,
        path,
      )
      await this.ensureDeleted("delete", response, bucket, path)
    })
  }

  /**
   * One page of the objects whose key starts with `prefix`, in key order
   * (ListObjectsV2). Pass the page's `continuationToken` back to read the next.
   */
  async list(bucket: string, prefix: string, options: S3ListOptions = {}): Promise<S3ListPage> {
    return await this.withDeadline("list", bucket, prefix, options, async (signal) => {
      const address = this.bucketAddress(bucket)
      const { maxKeys } = options
      if (maxKeys !== undefined && (!Number.isInteger(maxKeys) || maxKeys < 1 || maxKeys > 1000)) {
        throw new StorageError("invalid_config", "maxKeys must be an integer between 1 and 1000")
      }
      const url = await this.presign("GET", address, {
        query: {
          "list-type": "2",
          prefix,
          "max-keys": maxKeys === undefined ? undefined : String(maxKeys),
          "continuation-token": options.continuationToken,
        },
      })
      const response = await this.fetchOrFail(
        url,
        { method: "GET", signal },
        "list",
        bucket,
        prefix,
      )
      if (!response.ok) throw await this.failure("list", response, bucket, prefix)
      return parseListPage(await this.replyText(response, "list", bucket, prefix))
    })
  }

  /**
   * Start a multipart upload of one object (CreateMultipartUpload) and return its upload id.
   * The parts then go up through `presignUploadPart` URLs, and `completeMultipartUpload` joins
   * them; an upload that is never completed keeps its parts until `abortMultipartUpload`.
   */
  async createMultipartUpload(
    bucket: string,
    path: string,
    options: CreateMultipartUploadOptions = {},
  ): Promise<string> {
    const operation = "createMultipartUpload"
    return await this.withDeadline(operation, bucket, path, options, async (signal) => {
      const address = this.addressFor(bucket, path)
      const { contentType } = options
      if (contentType !== undefined && contentType.trim() === "") {
        throw new StorageError("invalid_config", "contentType must not be empty")
      }
      const headers = contentType === undefined ? undefined : { "content-type": contentType }
      const url = await this.presign("POST", address, { query: { uploads: "" }, headers })
      const response = await this.fetchOrFail(
        url,
        { method: "POST", headers, signal },
        operation,
        bucket,
        path,
      )
      if (!response.ok) throw await this.failure(operation, response, bucket, path)
      const reply = await this.replyText(response, operation, bucket, path)
      const uploadId = xmlField(reply, "UploadId")
      if (uploadId === undefined || uploadId === "") {
        throw new StorageError(
          "request_failed",
          `${operation} failed for ${bucket}/${path}: the reply carries no UploadId`,
          { operation, status: response.status },
        )
      }
      return uploadId
    })
  }

  /**
   * Presign a PUT of one part of a multipart upload, so a client sends the bytes straight to
   * the store. Every part but the last must be at least 5 MiB. A part sent again under the same
   * number replaces the first.
   */
  async presignUploadPart(
    bucket: string,
    path: string,
    uploadId: string,
    partNumber: number,
    options: PresignUploadPartOptions = {},
  ): Promise<string> {
    const address = this.addressFor(bucket, path)
    assertUploadId(uploadId)
    assertPartNumber(partNumber)
    return await this.presign("PUT", address, {
      expiresIn: options.expiresIn,
      query: { partNumber: String(partNumber), uploadId },
    })
  }

  /**
   * Every part already stored for a multipart upload, in part-number order (ListParts), so a
   * client that lost its connection uploads only what is missing. Reads every page.
   */
  async listParts(
    bucket: string,
    path: string,
    uploadId: string,
    options?: S3CallOptions,
  ): Promise<S3UploadedPart[]> {
    const operation = "listParts"
    return await this.withDeadline(operation, bucket, path, options, async (signal) => {
      const address = this.addressFor(bucket, path)
      assertUploadId(uploadId)
      const parts: S3UploadedPart[] = []
      let marker: number | undefined
      while (true) {
        const url = await this.presign("GET", address, {
          query: { uploadId, "part-number-marker": marker === undefined ? undefined : `${marker}` },
        })
        const response = await this.fetchOrFail(
          url,
          { method: "GET", signal },
          operation,
          bucket,
          path,
        )
        if (!response.ok) throw await this.failure(operation, response, bucket, path)
        const xml = await this.replyText(response, operation, bucket, path)
        parts.push(...parsePartBlocks(xml))
        if (xmlField(xml, "IsTruncated") !== "true") return parts
        // A marker that does not move forward would page forever; part numbers end at 10000.
        const next = Number(xmlField(xml, "NextPartNumberMarker"))
        if (!Number.isInteger(next) || next <= (marker ?? 0) || next >= MAX_PART_NUMBER) {
          throw new StorageError(
            "request_failed",
            `${operation} failed for ${bucket}/${path}: a truncated page carries no usable NextPartNumberMarker`,
            { operation, status: response.status },
          )
        }
        marker = next
      }
    })
  }

  /**
   * Join the uploaded parts into the object (CompleteMultipartUpload). `parts` names each part
   * with the ETag its PUT returned or `listParts` reports; they are sent in part-number order.
   * S3 can answer a failed completion with HTTP 200 and an `<Error>` body, so the body is read.
   */
  async completeMultipartUpload(
    bucket: string,
    path: string,
    uploadId: string,
    parts: { partNumber: number; etag: string }[],
    options?: S3CallOptions,
  ): Promise<void> {
    const operation = "completeMultipartUpload"
    const address = this.addressFor(bucket, path)
    assertUploadId(uploadId)
    if (parts.length === 0) {
      throw new StorageError("invalid_config", "parts must not be empty")
    }
    for (const part of parts) assertPartNumber(part.partNumber)
    const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber)
    if (
      sorted.some((part, index) => index > 0 && part.partNumber === sorted[index - 1].partNumber)
    ) {
      throw new StorageError("invalid_config", "parts must not repeat a part number")
    }
    let body: string
    try {
      body = `<CompleteMultipartUpload>${
        sorted.map((part) =>
          `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${
            escapeXml(part.etag)
          }</ETag></Part>`
        ).join("")
      }</CompleteMultipartUpload>`
    } catch (error) {
      // escapeXml throws RangeError for a character XML cannot carry (U+0001, a lone surrogate).
      if (!(error instanceof RangeError)) throw error
      throw new StorageError("invalid_config", `etag: ${error.message}`, {
        operation,
        cause: error,
      })
    }
    await this.withDeadline(operation, bucket, path, options, async (signal) => {
      const url = await this.presign("POST", address, { query: { uploadId } })
      const response = await this.fetchOrFail(
        url,
        { method: "POST", body, headers: { "content-type": "application/xml" }, signal },
        operation,
        bucket,
        path,
      )
      if (!response.ok) throw await this.failure(operation, response, bucket, path)
      const reply = await this.replyText(response, operation, bucket, path)
      if (isS3Error(reply)) {
        throw await this.failure(operation, new Response(reply, { status: 200 }), bucket, path)
      }
    })
  }

  /**
   * Stop a multipart upload and free its stored parts (AbortMultipartUpload). Aborting an
   * upload that is already gone succeeds, so a retried abort does no harm; a missing bucket throws.
   */
  async abortMultipartUpload(
    bucket: string,
    path: string,
    uploadId: string,
    options?: S3CallOptions,
  ): Promise<void> {
    const operation = "abortMultipartUpload"
    const address = this.addressFor(bucket, path)
    assertUploadId(uploadId)
    await this.withDeadline(operation, bucket, path, options, async (signal) => {
      const url = await this.presign("DELETE", address, { query: { uploadId } })
      const response = await this.fetchOrFail(
        url,
        { method: "DELETE", signal },
        operation,
        bucket,
        path,
      )
      await this.ensureDeleted(operation, response, bucket, path)
    })
  }

  /**
   * Resolve the endpoint origin and the canonical URI for one object.
   *
   * Path-style addressing (selected for a loopback endpoint such as MinIO's
   * default, or forced by configuration) puts the bucket in the path, so the
   * canonical URI — the string the signature covers — carries `bucket/key`.
   * Virtual-hosted style puts the bucket in the host, so the canonical URI is
   * the key alone. The two are returned together because deriving them
   * separately is how a signature silently stops covering the request it signs.
   */
  private addressFor(bucket: string, path: string): { origin: string; key: string } {
    const endpoint = new URL(this.config.endpoint ?? defaultS3Endpoint(this.config.region))
    const objectKey = resolveObjectKey(bucket, path)
    const pathStyle = this.config.forcePathStyle ?? LOOPBACK_HOST.test(endpoint.hostname)
    return pathStyle
      ? { origin: endpoint.origin, key: objectKey }
      : { origin: `${endpoint.protocol}//${bucket}.${endpoint.host}`, key: path }
  }

  /** The same as `addressFor`, for a request on the bucket itself, such as a listing. */
  private bucketAddress(bucket: string): { origin: string; key: string } {
    const endpoint = new URL(this.config.endpoint ?? defaultS3Endpoint(this.config.region))
    assertBucket(bucket)
    const pathStyle = this.config.forcePathStyle ?? LOOPBACK_HOST.test(endpoint.hostname)
    return pathStyle
      ? { origin: endpoint.origin, key: bucket }
      : { origin: `${endpoint.protocol}//${bucket}.${endpoint.host}`, key: "" }
  }

  /**
   * Sign one request. `key` is the canonical URI for the addressing style in
   * use, and `options.acl` is forwarded verbatim: when it is absent the
   * canonical request carries no ACL at all.
   */
  private presign(
    method: SignedMethod,
    address: { origin: string; key: string },
    options?: PresignOptions & Pick<PresignRequest, "headers" | "query">,
  ): Promise<string> {
    return signS3Request({
      method,
      endpoint: address.origin,
      key: address.key,
      region: this.config.region,
      credentials: {
        accessKeyId: this.config.accessKeyId,
        secretAccessKey: this.config.secretAccessKey,
        ...(this.config.sessionToken !== undefined
          ? { sessionToken: this.config.sessionToken }
          : {}),
      },
      expiresIn: options?.expiresIn ?? this.expiresIn,
      now: this.clock(),
      ...(options?.acl !== undefined ? { acl: options.acl } : {}),
      ...(options?.headers !== undefined ? { headers: options.headers } : {}),
      ...(options?.query !== undefined ? { query: options.query } : {}),
    })
  }

  /**
   * Run one call under the client's `timeoutMs` deadline joined with the caller's signal.
   *
   * `call` gets the joined signal for its `fetch`, which also cancels a real reply's body. The
   * race against that signal ends the call even when an injected `fetch` or a body ignores it.
   * A timeout rejects with a `StorageError` naming the operation; the caller's abort rejects with
   * the signal's reason. The timer and the listener go when the call settles.
   */
  private async withDeadline<T>(
    operation: string,
    bucket: string,
    path: string,
    options: S3CallOptions | undefined,
    call: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const caller = options?.signal
    if (caller?.aborted) throw caller.reason
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(), this.timeoutMs)
    const signal = caller === undefined
      ? deadline.signal
      : AbortSignal.any([caller, deadline.signal])
    let onAbort = () => {}
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () =>
        reject(
          caller?.aborted ? caller.reason : new StorageError(
            "request_failed",
            `${operation} timed out after ${this.timeoutMs} ms for ${bucket}/${path}`,
            { operation },
          ),
        )
    })
    signal.addEventListener("abort", onAbort, { once: true })
    try {
      return await Promise.race([call(signal), aborted])
    } finally {
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
    }
  }

  /**
   * Call `fetcher` and turn a network failure into a `StorageError`.
   *
   * The original error is not kept as the message or the `cause`: on Deno 2.9.7
   * a failed `fetch` reports the request URL in its `cause`, and the request
   * URL here is a presigned S3 URL carrying the access key id and the
   * signature — forwarding that error, including through `console.error`,
   * would leak both.
   */
  private async fetchOrFail(
    url: string,
    init: RequestInit,
    operation: string,
    bucket: string,
    path: string,
  ): Promise<Response> {
    try {
      return await this.fetcher(url, init)
    } catch {
      throw new StorageError(
        "request_failed",
        `${operation} failed for ${bucket}/${path}: the request could not be sent`,
        { operation },
      )
    }
  }

  /**
   * Accept a 2xx reply or a 404 whose body is not `NoSuchBucket` (e.g. `NoSuchKey`, `NoSuchUpload`,
   * empty or non-XML), and throw a `StorageError` for every other failure including a missing
   * bucket or a 404 whose response body cannot be read.
   */
  private async ensureDeleted(
    operation: string,
    response: Response,
    bucket: string,
    path: string,
  ): Promise<void> {
    if (response.ok) {
      await response.body?.cancel().catch(() => {})
      return
    }
    if (response.status === 404) {
      let bytes: Uint8Array
      try {
        bytes = await readBody(response, MAX_ERROR_BODY_BYTES)
      } catch {
        throw new StorageError(
          "request_failed",
          `${operation} failed for ${bucket}/${path} with HTTP 404: ` +
            "the error response body could not be read",
          { operation, status: 404 },
        )
      }
      const body = new TextDecoder().decode(bytes)
      if (xmlField(body, "Code") === "NoSuchBucket") {
        throw this.failureFromBody(operation, response.status, body, bucket, path)
      }
      return
    }
    throw await this.failure(operation, response, bucket, path)
  }

  /**
   * Read the response body once and turn a non-2xx reply into a `StorageError`.
   *
   * Only the S3 error `<Code>` and `<Message>` reach the message: the rest of
   * an error body can echo the access key id, the string to sign and the
   * signature (`SignatureDoesNotMatch` does), which a log must not carry. A
   * body without them (a proxy's HTML page, a plain-text error) gives its first
   * characters instead, with every credential and `X-Amz-*` parameter masked. At most
   * `MAX_ERROR_BODY_BYTES` of the body are read.
   */
  private async failure(
    operation: string,
    response: Response,
    bucket: string,
    path: string,
  ): Promise<StorageError> {
    const bytes = await readBody(response, MAX_ERROR_BODY_BYTES).catch(() => new Uint8Array(0))
    const body = new TextDecoder().decode(bytes)
    return this.failureFromBody(operation, response.status, body, bucket, path)
  }

  /** Build a `StorageError` from an already-read error response body. */
  private failureFromBody(
    operation: string,
    status: number,
    body: string,
    bucket: string,
    path: string,
  ): StorageError {
    const fields = [xmlField(body, "Code"), xmlField(body, "Message")]
      .filter((part) => part !== undefined)
    // An S3 `<Error>` without the two fields still carries the string to sign: no excerpt of it.
    const detail = fields.length > 0 ? fields.join(": ") : isS3Error(body) ? "" : this.excerpt(body)
    const suffix = detail === "" ? "" : `: ${detail.slice(0, ERROR_EXCERPT_LENGTH)}`
    return new StorageError(
      "request_failed",
      `${operation} failed for ${bucket}/${path} with HTTP ${status}${suffix}`,
      { operation, status },
    )
  }

  /**
   * The start of an error body for a message: whitespace collapsed, every `X-Amz-*` query
   * parameter's value, the signing fields of an S3 error and each configured credential replaced
   * by `<REDACTED>`, so a body that echoes the presigned URL or the keys cannot carry them into a
   * log. A parameter, and the `Signature` of an echoed `Authorization` header, counts with its `=`
   * written raw, percent-encoded once or twice (`%3D`, `%253d`) or as an HTML character reference
   * (`&#61;`, `&#x3d;`, `&equals;`), as a proxy page that quotes the URL writes it. A signing
   * field counts with its tags HTML-escaped too, and a credential with its percent escapes in any
   * mix of cases.
   */
  private excerpt(body: string): string {
    // Masked before the cut, so a secret split by the length cap cannot leave a readable half.
    let text = body.replace(/\s+/g, " ").trim()
      .replace(SIGNED_PARAMETERS, "$1<REDACTED>")
      .replace(SIGNING_FIELDS, "$1<REDACTED>")
      .replace(ESCAPED_SIGNING_FIELDS, "$1<REDACTED>")
    const { accessKeyId, secretAccessKey, sessionToken } = this.config
    for (const secret of [accessKeyId, secretAccessKey, sessionToken]) {
      if (secret === undefined || secret === "") continue
      // A secret echoed from a URL arrives percent-encoded (`/` and `+` in a secret key), each
      // escape's hex digits in either case.
      const encoded = escapeRegExp(encodeURIComponent(secret))
        .replace(
          /%([0-9A-F])([0-9A-F])/g,
          (_, high: string, low: string) =>
            `%[${high}${high.toLowerCase()}][${low}${low.toLowerCase()}]`,
        )
      text = text.replaceAll(secret, "<REDACTED>").replace(new RegExp(encoded, "g"), "<REDACTED>")
    }
    return text
  }

  /**
   * A success reply's body as text, read through {@link readBounded} so a store that keeps
   * streaming cannot fill memory. A body past `MAX_REPLY_BYTES` throws instead of being cut: a
   * cut listing would read as a shorter, complete one.
   */
  private async replyText(
    response: Response,
    operation: string,
    bucket: string,
    path: string,
  ): Promise<string> {
    const bytes = await readBody(response, MAX_REPLY_BYTES + 1)
    if (bytes.length > MAX_REPLY_BYTES) {
      throw new StorageError(
        "request_failed",
        `${operation} failed for ${bucket}/${path}: the reply is larger than ${MAX_REPLY_BYTES} bytes`,
        { operation, status: response.status },
      )
    }
    return new TextDecoder().decode(bytes)
  }
}

/** The fields of an S3 signature error that echo what was signed, with the opening tag kept. */
const SIGNING_FIELDS =
  /(<(?:StringToSign|StringToSignBytes|SignatureProvided|CanonicalRequest|CanonicalRequestBytes|AWSAccessKeyId)>)[^<]*/gi

/**
 * An `X-Amz-*` query parameter or an `Authorization` header's `Signature`, with its `=` raw,
 * percent-encoded once or twice, or a character reference. The value runs to the next `&`, `,`,
 * quote, space or tag. The name is capped at 64 characters, far past the longest `X-Amz-*`
 * name, so a body of `X-Amz-` repeated costs linear time instead of a rescan per position.
 */
const SIGNED_PARAMETERS =
  /((?:X-Amz-[A-Za-z-]{1,64}|\bSignature)(?:=|%3D|%253D|&#0*61;|&#x0*3D;|&equals;))[^&\s"'<>,]*/gi

/**
 * The signing fields of {@link SIGNING_FIELDS} quoted with their tags HTML-escaped, as a proxy
 * page shows the store's XML. The value runs to the next escaped or raw `<`, so an `&amp;` inside
 * it does not end the mask early.
 */
const ESCAPED_SIGNING_FIELDS = new RegExp(
  "((?:&lt;|&#0*60;|&#x0*3c;)" +
    "(?:StringToSign|StringToSignBytes|SignatureProvided|CanonicalRequest|CanonicalRequestBytes|" +
    "AWSAccessKeyId)(?:&gt;|&#0*62;|&#x0*3e;))(?:[^<&]|&(?!lt;|#0*60;|#x0*3c;))*",
  "gi",
)

/** `text` with every character a regular expression treats as syntax escaped. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** Whether `body` is an S3 `<Error>` document, with or without attributes on its root. */
function isS3Error(body: string): boolean {
  return /<Error[\s>]/.test(body)
}

/** At most `limit` bytes of `response`'s body, the rest cancelled; none for a body-less reply. */
async function readBody(response: Response, limit: number): Promise<Uint8Array> {
  return response.body === null ? new Uint8Array(0) : await readBounded(response.body, 0, limit)
}

/** Undo the five XML entities and numeric character references. */
function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, entity: string) => {
    const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }
    if (entity[0] !== "#") return named[entity.toLowerCase()]
    const hex = entity[1] === "x" || entity[1] === "X"
    return String.fromCodePoint(parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10))
  })
}

/** Text of the first `<name>` element in `xml`, decoded, or `undefined`. */
function xmlField(xml: string, name: string): string | undefined {
  const match = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)
  return match === null ? undefined : decodeXml(match[1])
}

/**
 * Read a ListObjectsV2 reply. S3's listing is flat and regular, so each
 * `<Contents>` block is read field by field instead of pulling in an XML parser.
 */
function parseListPage(xml: string): S3ListPage {
  const objects: S3ListedObject[] = []
  for (const [, block] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const key = xmlField(block, "Key")
    if (key === undefined) continue
    const etag = xmlField(block, "ETag")
    const lastModified = xmlField(block, "LastModified")
    objects.push({
      key,
      size: Number(xmlField(block, "Size") ?? "0"),
      ...(etag === undefined ? {} : { etag }),
      ...(lastModified === undefined ? {} : { lastModified: new Date(lastModified) }),
    })
  }
  const truncated = xmlField(xml, "IsTruncated") === "true"
  const token = xmlField(xml, "NextContinuationToken")
  return truncated && token !== undefined ? { objects, continuationToken: token } : { objects }
}

/**
 * Read the `<Part>` blocks of a ListParts reply field by field, as `parseListPage` does. A block
 * without a part number from 1 to 10000 or an ETag is skipped: the caller re-sends that part.
 * Split on the tags rather than matched with a lazy pattern, so a reply full of unclosed
 * `<Part>` tags costs linear time, not a scan to the end of the body per tag.
 */
function parsePartBlocks(xml: string): S3UploadedPart[] {
  const parts: S3UploadedPart[] = []
  for (const block of xml.split("<Part>").slice(1).map((rest) => rest.split("</Part>")[0])) {
    const partNumber = Number(xmlField(block, "PartNumber"))
    const etag = xmlField(block, "ETag")
    if (!isPartNumber(partNumber) || etag === undefined) continue
    parts.push({ partNumber, etag, size: Number(xmlField(block, "Size") ?? "0") })
  }
  return parts
}

function isPartNumber(partNumber: number): boolean {
  return Number.isInteger(partNumber) && partNumber >= 1 && partNumber <= MAX_PART_NUMBER
}

function assertPartNumber(partNumber: number): void {
  if (!isPartNumber(partNumber)) {
    throw new StorageError(
      "invalid_config",
      `partNumber must be an integer between 1 and ${MAX_PART_NUMBER}`,
    )
  }
}

function assertUploadId(uploadId: string): void {
  if (uploadId === "") throw new StorageError("invalid_config", "uploadId must not be empty")
}

/**
 * Read `length` bytes of `body` after skipping `skip`, then cancel the rest,
 * so a store that ignores `Range` cannot make the caller download a whole file.
 * `length` is a limit, not an allocation: memory grows with the bytes that
 * arrive, so a range ending far past a small object costs only that object.
 */
async function readBounded(
  body: ReadableStream<Uint8Array>,
  skip: number,
  length: number,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let offset = 0
  let skipped = 0
  const reader = body.getReader()
  try {
    while (offset < length) {
      const { done, value } = await reader.read()
      if (done) break
      let chunk = value
      if (skipped < skip) {
        const drop = Math.min(skip - skipped, chunk.length)
        skipped += drop
        chunk = chunk.subarray(drop)
      }
      const take = Math.min(length - offset, chunk.length)
      if (take > 0) chunks.push(chunk.subarray(0, take))
      offset += take
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  const out = new Uint8Array(offset)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.length
  }
  return out
}
