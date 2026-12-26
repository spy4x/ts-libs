import { encodeHex } from "@std/encoding/hex"
import { sha256Hex } from "@spy4x/platform/tokens"
import { StorageError } from "./errors.ts"
import { buildCanonicalQuery, encodeS3Path } from "./paths.ts"

/** Fallback URL lifetime, and the ceiling S3 itself enforces. */
export const DEFAULT_EXPIRES_IN_SECONDS = 3600
/** The longest lifetime S3 allows for a presigned URL: seven days, in seconds. */
export const MAX_PRESIGN_EXPIRES_IN_SECONDS = 604800

const ALGORITHM = "AWS4-HMAC-SHA256"
const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD"

const REGION_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/

/** Canned ACLs that are safe to sign, plus the one that is not the default. */
const CANNED_ACLS = new Set([
  "private",
  "public-read",
  "public-read-write",
  "authenticated-read",
  "aws-exec-read",
  "bucket-owner-read",
  "bucket-owner-full-control",
])

/** Credentials for one presign. `sessionToken` is required for STS-issued keys. */
export interface PresignCredentials {
  /** The access key id. */
  accessKeyId: string
  /** The secret access key, used to derive the signing key. */
  secretAccessKey: string
  /** The session token of temporary credentials. */
  sessionToken?: string
}

/** Everything SigV4 needs to describe the request being signed. */
export interface PresignRequest {
  /** The HTTP method the URL is good for. */
  method: "GET" | "PUT" | "POST" | "HEAD" | "DELETE"
  /**
   * Full endpoint origin, e.g. `https://s3.eu-central-1.amazonaws.com`, or
   * `https://bucket.s3.eu-central-1.amazonaws.com` for virtual-hosted addressing. Its host is the
   * single signed header. Must have no path, query or fragment (`invalid_config`).
   */
  endpoint: string
  /**
   * Canonical URI, relative and without a leading slash: the object key alone
   * for virtual-hosted addressing, `bucket/key` for path-style. It is what the
   * signature covers, so it must match the URL exactly.
   */
  key: string
  /** The region the signature is scoped to. */
  region: string
  /** The credentials that sign the request. */
  credentials: PresignCredentials
  /** Lifetime of the URL in seconds. */
  expiresIn: number
  /** `Date` of the signature. Injected so a test can pin the signature. */
  now: Date
  /** Canned ACL to sign. Omitted means the object stays private. */
  acl?: string
  /** Extra query parameters, e.g. `{"response-content-type": "image/png"}`. */
  query?: Record<string, string | undefined>
  /**
   * Headers to sign besides `host`, e.g. `{"content-type": "image/png"}`. The
   * request must then send each one with exactly this value, or the store
   * refuses it: this is how a presigned PUT fixes the type and the size.
   */
  headers?: Record<string, string>
}

/** A lowercase header name: what SigV4's canonical header list needs. */
const HEADER_NAME = /^[a-z0-9-]+$/

async function hmacSha256(key: Uint8Array | string, message: string): Promise<Uint8Array> {
  const raw = typeof key === "string" ? new TextEncoder().encode(key) : key
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(raw).slice(),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(message))
  return new Uint8Array(signature)
}

/** `YYYYMMDDTHHMMSSZ`, the only timestamp format SigV4 accepts. */
export function formatAmzDate(date: Date): string {
  if (!Number.isFinite(date.getTime())) {
    throw new StorageError("invalid_config", "Presign clock returned an invalid date")
  }
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "")
}

/**
 * Derive the SigV4 signing key: four chained HMAC-SHA256 rounds over the date,
 * region, service and the `aws4_request` terminator. Pure Web Crypto, so no AWS
 * SDK dependency is needed to presign.
 */
export async function deriveSigningKey(
  secretAccessKey: string,
  date: string,
  region: string,
  service: string,
): Promise<Uint8Array> {
  const dateKey = await hmacSha256(`AWS4${secretAccessKey}`, date)
  const regionKey = await hmacSha256(dateKey, region)
  const serviceKey = await hmacSha256(regionKey, service)
  return await hmacSha256(serviceKey, "aws4_request")
}

/** Replace everything up to the last `@` so embedded credentials never enter error messages. */
function scrubEndpointUserinfo(endpoint: string): string {
  return endpoint.replace(/^.*@/s, "<REDACTED>@")
}

/**
 * Parse and validate an S3 endpoint origin. Refuses unparseable URLs, embedded credentials
 * (userinfo), non-HTTP(S) schemes, and any path, query or fragment so callers never silently drop
 * a prefix or credentials when signing or addressing.
 */
export function assertS3Endpoint(endpoint: string): URL {
  let url: URL
  try {
    url = new URL(endpoint)
  } catch (error) {
    if (error instanceof TypeError) {
      throw new StorageError(
        "invalid_config",
        `Invalid endpoint URL: ${scrubEndpointUserinfo(endpoint)}`,
      )
    }
    throw error
  }
  if (url.username !== "" || url.password !== "") {
    throw new StorageError("invalid_config", "S3 endpoint must not include credentials")
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new StorageError(
      "invalid_config",
      `Endpoint must be http or https: ${scrubEndpointUserinfo(endpoint)}`,
    )
  }
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new StorageError(
      "invalid_config",
      `S3 endpoint must not include a path, query or fragment: ${scrubEndpointUserinfo(endpoint)}`,
    )
  }
  return url
}

function assertPresignRequest(request: PresignRequest): void {
  if (!REGION_PATTERN.test(request.region)) {
    throw new StorageError("invalid_config", `Invalid region: ${JSON.stringify(request.region)}`)
  }
  if (request.credentials.accessKeyId.length === 0) {
    throw new StorageError("invalid_config", "accessKeyId must not be empty")
  }
  if (request.credentials.secretAccessKey.length === 0) {
    throw new StorageError("invalid_config", "secretAccessKey must not be empty")
  }
  if (
    !Number.isInteger(request.expiresIn) || request.expiresIn < 1 ||
    request.expiresIn > MAX_PRESIGN_EXPIRES_IN_SECONDS
  ) {
    throw new StorageError(
      "invalid_expiry",
      `expiresIn must be an integer between 1 and ${MAX_PRESIGN_EXPIRES_IN_SECONDS}, got ${request.expiresIn}`,
    )
  }
  assertS3Endpoint(request.endpoint)
  for (const [name, value] of Object.entries(request.headers ?? {})) {
    if (!HEADER_NAME.test(name) || name === "host" || hasControlCharacter(value)) {
      throw new StorageError("invalid_config", `Invalid header to sign: ${JSON.stringify(name)}`)
    }
  }
}

/** True when `value` holds a control character, such as a line break. */
function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0)
    return code < 0x20 || code === 0x7f
  })
}

/**
 * The canonical header lines and the signed-header list, `host` plus any
 * extra headers, sorted by name. Values are trimmed and inner runs of spaces
 * collapsed, as SigV4 specifies.
 */
function canonicalHeaders(
  host: string,
  extra: Record<string, string> = {},
): { lines: string; names: string } {
  const entries = Object.entries({ ...extra, host })
    .map(([name, value]) => [name, value.trim().replace(/ +/g, " ")] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return {
    lines: entries.map(([name, value]) => `${name}:${value}\n`).join(""),
    names: entries.map(([name]) => name).join(";"),
  }
}

/**
 * Build a SigV4 query-string presigned URL for one S3 request.
 *
 * Zero dependencies: the signature is computed with Web Crypto. The request
 * always carries `UNSIGNED-PAYLOAD`, which is what every S3 presign uses. The
 * signed headers are `host` plus `request.headers`, and no ACL is signed unless
 * `acl` is set, so by default the returned URL grants no ACL at all.
 */
export async function signS3Request(request: PresignRequest): Promise<string> {
  assertPresignRequest(request)

  const endpoint = new URL(request.endpoint)
  const host = endpoint.host
  const service = "s3"
  const amzDate = formatAmzDate(request.now)
  const date = amzDate.slice(0, 8)
  const scope = `${date}/${request.region}/${service}/aws4_request`

  // The ACL rides the canonical query string. `host` is always signed; a
  // presigned PUT adds the headers that fix its type and size.
  const headers = canonicalHeaders(host, request.headers)
  const parameters: Record<string, string | undefined> = {
    ...request.query,
    "X-Amz-Algorithm": ALGORITHM,
    "X-Amz-Credential": `${request.credentials.accessKeyId}/${scope}`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(request.expiresIn),
    "X-Amz-SignedHeaders": headers.names,
  }
  if (request.acl !== undefined) {
    if (!CANNED_ACLS.has(request.acl)) {
      throw new StorageError(
        "invalid_acl",
        `Unsupported canned ACL: ${JSON.stringify(request.acl)}`,
      )
    }
    parameters["x-amz-acl"] = request.acl
  }
  if (request.credentials.sessionToken !== undefined) {
    parameters["X-Amz-Security-Token"] = request.credentials.sessionToken
  }

  const canonicalQuery = buildCanonicalQuery(parameters)
  const canonicalRequest = [
    request.method,
    `/${encodeS3Path(request.key)}`,
    canonicalQuery,
    headers.lines,
    headers.names,
    UNSIGNED_PAYLOAD,
  ].join("\n")

  const stringToSign = [
    ALGORITHM,
    amzDate,
    scope,
    await sha256Hex(canonicalRequest),
  ].join("\n")

  const signingKey = await deriveSigningKey(
    request.credentials.secretAccessKey,
    date,
    request.region,
    service,
  )
  const signature = encodeHex(await hmacSha256(signingKey, stringToSign))

  return `${endpoint.origin}/${
    encodeS3Path(request.key)
  }?${canonicalQuery}&X-Amz-Signature=${signature}`
}
