import { assert, assertEquals, assertStringIncludes } from "@std/assert"
import { FakeTime } from "@std/testing/time"
import {
  BLUESKY_MAX_VIDEO_BYTES,
  type BlueskyBlob,
  type BlueskySession,
  createBlueskySession,
  findBlueskyPostByLink,
  postBlueskyVideo,
  type PostBlueskyVideoOptions,
  uploadBlueskyVideo,
  type UploadBlueskyVideoOptions,
} from "./bluesky.ts"

const JWT = "eyJ.s3cr3t-ACCESS.jwt"
const LIMITS_TOKEN = "eyJ.s3cr3t-LIMITS.jwt"
const UPLOAD_TOKEN = "eyJ.s3cr3t-UPLOAD.jwt"
const DID = "did:plc:abc123"
const LINK = "https://example.com/blog/hello"
const POST_URI = `at://${DID}/app.bsky.feed.post/3kq2rkey`
const VIDEO_ORIGIN = "https://video.bsky.app"
const SESSION: BlueskySession = {
  service: "https://entry.example.com",
  did: DID,
  handle: "seed.example.com",
  accessJwt: JWT,
  pds: "https://pds.host.example.net",
}
const BLOB: BlueskyBlob = {
  $type: "blob",
  ref: { $link: "bafkrei-video" },
  mimeType: "video/mp4",
  size: 3,
}
/** Fields Bluesky does not document: one could carry a token, and the deep one breaks a clone. */
const EXTRA = JSON.parse(
  `{"debug":"${UPLOAD_TOKEN}","constructor":"${UPLOAD_TOKEN}","__proto__":"${UPLOAD_TOKEN}",` +
    `"deep":${"[".repeat(10_000)}${"]".repeat(10_000)}}`,
)
/** `BLOB` with those fields as own properties, which a plain spread keeps. */
const PADDED_BLOB: BlueskyBlob = { ...EXTRA, ...BLOB, ref: { ...EXTRA, ...BLOB.ref } }
const DATA = new Uint8Array([1, 2, 3])
const WEBM = { ...BLOB, mimeType: "video/webm" }

interface Call {
  url: URL
  /** The last part of the method's name, such as `uploadVideo`. */
  name: string
  method: string
  headers: Headers
  body: unknown
}

/** Answers the n-th call of one method. */
type Answer = (n: number) => Response | Promise<Response>

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })

const recorder = () => {
  const waits: number[] = []
  return { waits, sleep: (ms: number) => (waits.push(ms), Promise.resolve()) }
}

/** A flat job status, as the live video service answers. */
const job = (state: string, more: object = {}) => ({ jobId: "job-1", did: DID, state, ...more })

/** Plays the account's server and the video service; `answers` replaces the happy answers. */
const services = (answers: Record<string, Answer> = {}) => {
  const calls: Call[] = []
  const all: Record<string, Answer> = {
    getServiceAuth: (n) => json({ token: n === 1 ? LIMITS_TOKEN : UPLOAD_TOKEN }),
    getUploadLimits: () =>
      json({ canUpload: true, remainingDailyVideos: 25, remainingDailyBytes: 1_000_000_000 }),
    uploadVideo: () => json(job("JOB_STATE_CREATED")),
    getJobStatus: () => json({ jobStatus: job("JOB_STATE_COMPLETED", { blob: BLOB }) }),
    createRecord: () => json({ uri: POST_URI, cid: "bafyrei-cid" }),
    ...answers,
  }
  const fetcher = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const name = url.pathname.split(".").at(-1)!
    calls.push({
      url,
      name,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
    })
    return Promise.resolve(all[name](calls.filter((call) => call.name === name).length))
  }) as typeof fetch
  return { calls, fetcher, named: (name: string) => calls.filter((call) => call.name === name) }
}

/** Uploads against `answers`; no wait takes real time. */
const upload = async (
  answers: Record<string, Answer> = {},
  options: Partial<UploadBlueskyVideoOptions> = {},
) => {
  const server = services(answers)
  const { waits, sleep } = recorder()
  const result = await uploadBlueskyVideo({
    session: SESSION,
    data: DATA,
    fetch: server.fetcher,
    sleep,
    ...options,
  })
  return { ...server, waits, result }
}

const uploaded = { success: true, output: BLOB, error: "" } as const

// Sign-in

const signIn = (didDoc?: unknown) =>
  createBlueskySession({
    identifier: "seed.example.com",
    appPassword: "abcd-efgh-ijkl-mnop",
    fetch: (() =>
      Promise.resolve(
        json({ did: DID, handle: "seed.example.com", accessJwt: JWT, didDoc }),
      )) as typeof fetch,
  })

for (const id of ["#atproto_pds", `${DID}#atproto_pds`]) {
  Deno.test(`sign-in answers the account's own server from the ${id} entry`, async () => {
    const result = await signIn({
      service: [
        { id: "#other", serviceEndpoint: "https://other.example.com" },
        { id, serviceEndpoint: "https://pds.host.example.net/" },
      ],
    })
    assertEquals(result.output?.pds, "https://pds.host.example.net")
  })
}

const NO_PDS: Record<string, unknown> = {
  "no document": undefined,
  "a document of a wrong shape": { service: "https://pds.host.example.net" },
  "no entry for the account's server": {
    service: [{ id: "#other", serviceEndpoint: "https://other.example.com" }],
  },
  "an endpoint that is not https": {
    service: [{ id: "#atproto_pds", serviceEndpoint: "http://pds.host.example.net" }],
  },
  "an endpoint that is not a string": { service: [{ id: "#atproto_pds", serviceEndpoint: {} }] },
}
for (const [name, didDoc] of Object.entries(NO_PDS)) {
  Deno.test(`sign-in succeeds and leaves pds out with ${name}`, async () => {
    const result = await signIn(didDoc)
    assertEquals(result.success, true)
    assertEquals("pds" in result.output!, false)
  })
}

// Upload: options

class OversizedBytes extends Uint8Array<ArrayBuffer> {
  override get byteLength() {
    return BLUESKY_MAX_VIDEO_BYTES + 1
  }
}

const BAD_OPTIONS: Record<string, [Partial<UploadBlueskyVideoOptions>, string]> = {
  "a session of a wrong shape": [
    { session: {} as BlueskySession },
    "invalid options: session is not a Bluesky session",
  ],
  "a session whose pds is not https": [
    { session: { ...SESSION, pds: "http://pds.host.example.net" } },
    "invalid options: session.pds must be an https origin",
  ],
  "empty data": [
    { data: new Uint8Array() },
    "invalid options: data must be a non-empty Uint8Array",
  ],
  "data over the cap": [
    { data: new OversizedBytes(new ArrayBuffer(1)) },
    "invalid options: data is over 300000000 bytes",
  ],
  "an upload timeout of 0": [
    { uploadTimeoutMs: 0 },
    "invalid options: uploadTimeoutMs must be a positive number",
  ],
  "an upload timeout of NaN": [
    { uploadTimeoutMs: NaN },
    "invalid options: uploadTimeoutMs must be a positive number",
  ],
  "a processing timeout of 0": [
    { processingTimeoutMs: 0 },
    "invalid options: processingTimeoutMs must be a positive number",
  ],
  "a processing timeout of NaN": [
    { processingTimeoutMs: NaN },
    "invalid options: processingTimeoutMs must be a positive number",
  ],
}
for (const [name, [options, error]] of Object.entries(BAD_OPTIONS)) {
  Deno.test(`upload refuses ${name} and sends nothing`, async () => {
    const { result, calls } = await upload({}, options)
    assertEquals(result.error, error)
    assertEquals(calls.length, 0)
  })
}

Deno.test("upload and post refuse a private host without a caller's fetch", async () => {
  const { calls, fetcher } = services()
  const original = globalThis.fetch
  globalThis.fetch = fetcher
  try {
    const session = { ...SESSION, service: "https://127.0.0.1" }
    const error = "invalid options: session.service must be a public address"
    assertEquals((await uploadBlueskyVideo({ session, data: DATA })).error, error)
    const post = await postBlueskyVideo({ session, text: "Hi", video: { blob: BLOB } })
    assertEquals(post.error, error)
  } finally {
    globalThis.fetch = original
  }
  assertEquals(calls.length, 0)
})

// Upload: limits

Deno.test("upload goes from bytes to the blob when the limits allow it", async () => {
  const { result, calls, waits } = await upload()
  assertEquals(result, uploaded)
  assertEquals(calls.map((call) => `${call.method} ${call.name}`), [
    "GET getServiceAuth",
    "GET getUploadLimits",
    "GET getServiceAuth",
    "POST uploadVideo",
    "GET getJobStatus",
  ])
  assertEquals(waits, [])
  const sent = calls[3]
  assertEquals(sent.headers.get("content-type"), "video/mp4")
  assertEquals(sent.body, DATA)
  assertEquals(sent.url.searchParams.get("did"), DID)
  assert(/^[0-9a-f-]{36}\.mp4$/.test(sent.url.searchParams.get("name")!))
  assertEquals(calls[4].url.searchParams.get("jobId"), "job-1")
})

Deno.test("upload goes on when the limits name no counts", async () => {
  const { result } = await upload({ getUploadLimits: () => json({ canUpload: true }) })
  assertEquals(result, uploaded)
})

const REFUSED_LIMITS: Record<string, [Answer, string]> = {
  "a 200 that forbids uploads": [
    () => json({ canUpload: false, error: "unconfirmed_email", message: "Confirm your email" }),
    "bluesky refuses video uploads for this account: Confirm your email",
  ],
  "a 200 that forbids uploads without a reason": [
    () => json({ canUpload: false }),
    "bluesky refuses video uploads for this account",
  ],
  "a 401 that forbids uploads": [
    () => json({ canUpload: false, error: "missing_token" }, 401),
    "bluesky answered HTTP 401: missing_token",
  ],
  "a malformed limits answer": [
    () => json({ canUpload: "yes" }),
    "bluesky answer has no upload limits",
  ],
}
for (const [name, [getUploadLimits, error]] of Object.entries(REFUSED_LIMITS)) {
  Deno.test(`upload sends no video after ${name}`, async () => {
    const { result, named } = await upload({ getUploadLimits })
    assertEquals(result, { success: false, output: null, error })
    assertEquals(named("uploadVideo").length, 0)
  })
}

for (const counts of [{ remainingDailyVideos: 0 }, { remainingDailyBytes: 2 }]) {
  Deno.test(`upload recovers a duplicate despite ${JSON.stringify(counts)}`, async () => {
    const { result } = await upload({
      getUploadLimits: () => json({ canUpload: true, ...counts }),
      uploadVideo: () => json(job("", { error: "already_exists" }), 409),
    })
    assertEquals(result, uploaded)
  })
}

for (const reason of ["daily video limit reached", "invalid file"]) {
  Deno.test(`upload reports the service refusal despite zero videos left: ${reason}`, async () => {
    const { result } = await upload({
      getUploadLimits: () => json({ canUpload: true, remainingDailyVideos: 0 }),
      uploadVideo: () => json({ error: reason }, 400),
    })
    assertEquals(result.error, `bluesky answered HTTP 400: ${reason}`)
  })
}

// Upload: tokens

Deno.test("upload asks for a limits token and a 30-minute upload token for the pds", async () => {
  using _time = new FakeTime(1_800_000_000_999)
  const { named } = await upload()
  const [limits, video] = named("getServiceAuth")
  assertEquals(limits.url.origin, "https://entry.example.com")
  assertEquals(Object.fromEntries(limits.url.searchParams), {
    aud: "did:web:video.bsky.app",
    lxm: "app.bsky.video.getUploadLimits",
  })
  assertEquals(video.url.origin, "https://entry.example.com")
  assertEquals(Object.fromEntries(video.url.searchParams), {
    aud: "did:web:pds.host.example.net",
    lxm: "com.atproto.repo.uploadBlob",
    exp: "1800001800",
  })
})

Deno.test("upload names the session's service when the session has no pds", async () => {
  const { pds: _, ...session } = SESSION
  const { named } = await upload({}, { session })
  assertEquals(
    named("getServiceAuth")[1].url.searchParams.get("aud"),
    "did:web:entry.example.com",
  )
})

Deno.test("upload keeps each token on the host it is for, and polls without one", async () => {
  const { calls } = await upload()
  assertEquals(calls.map((call) => [call.url.origin, call.headers.get("authorization")]), [
    ["https://entry.example.com", `Bearer ${JWT}`],
    [VIDEO_ORIGIN, `Bearer ${LIMITS_TOKEN}`],
    ["https://entry.example.com", `Bearer ${JWT}`],
    [VIDEO_ORIGIN, `Bearer ${UPLOAD_TOKEN}`],
    [VIDEO_ORIGIN, null],
  ])
})

for (const bad of [1, 2]) {
  Deno.test(`upload fails when service token ${bad} is malformed`, async () => {
    const { result, named } = await upload({
      getServiceAuth: (n) => json({ token: n === bad ? "not a token" : LIMITS_TOKEN }),
    })
    assertEquals(result.error, "bluesky answer has no service token")
    assertEquals(named("getServiceAuth").length, bad)
    assertEquals(named("uploadVideo").length, 0)
  })
}

Deno.test("upload refuses a service token too long to redact", async () => {
  const { result, named } = await upload({
    getServiceAuth: (n) => json({ token: n === 2 ? "%".repeat(8_193) : LIMITS_TOKEN }),
  })
  assertEquals(result.error, "bluesky answer has no service token")
  assertEquals(named("uploadVideo").length, 0)
})

Deno.test("upload redacts the longest service token it takes", async () => {
  const token = "%".repeat(8_192)
  const { result } = await upload({
    getServiceAuth: () => json({ token }),
    getJobStatus: () => json(job("JOB_STATE_FAILED", { error: `echo ${token}` })),
  })
  assertEquals(result.error, "bluesky could not process the video: echo <REDACTED:TOKEN>")
})

// Upload: the upload answer

const BLOB_AT_ONCE: Record<string, Answer> = {
  "a flat answer": () => json(job("JOB_STATE_COMPLETED", { blob: BLOB })),
  "a nested answer": () => json({ jobStatus: job("JOB_STATE_COMPLETED", { blob: BLOB }) }),
  "a failed state": () => json(job("JOB_STATE_FAILED", { blob: BLOB, error: "already_exists" })),
  "an error status": () =>
    json(job("JOB_STATE_COMPLETED", { blob: BLOB, error: "already_exists" }), 409),
  "a nested error status": () =>
    json({ jobStatus: job("", { blob: BLOB, error: "already_exists" }) }, 409),
}
for (const [name, uploadVideo] of Object.entries(BLOB_AT_ONCE)) {
  Deno.test(`upload takes a blob from ${name} without polling`, async () => {
    const { result, named } = await upload({ uploadVideo })
    assertEquals(result, uploaded)
    assertEquals(named("getJobStatus").length, 0)
  })
}

Deno.test("upload answers only the documented fields of a blob", async () => {
  const { result } = await upload({
    uploadVideo: () => json(job("JOB_STATE_COMPLETED", { blob: PADDED_BLOB })),
  })
  assertEquals(result, uploaded)
})

const TOKEN_ANSWERS: Record<string, object> = {
  "job id": { jobId: `job-${UPLOAD_TOKEN}` },
  "blob's link": { blob: { ...BLOB, ref: { $link: UPLOAD_TOKEN } } },
  "blob's type": { blob: { ...BLOB, mimeType: `video/mp4;x=${UPLOAD_TOKEN}` } },
}
for (const [name, more] of Object.entries(TOKEN_ANSWERS)) {
  Deno.test(`upload takes no ${name} that holds a token`, async () => {
    const { result, named } = await upload({
      uploadVideo: () => json(job("JOB_STATE_CREATED", more)),
    })
    assertEquals(result.error, "bluesky answer has no video job")
    assertEquals(named("getJobStatus").length, 0)
  })
}

Deno.test("upload polls the job of a nested answer", async () => {
  const { result, named } = await upload({
    uploadVideo: () => json({ jobStatus: { ...job("JOB_STATE_CREATED"), jobId: "job-2" } }),
  })
  assertEquals(result, uploaded)
  assertEquals(named("getJobStatus")[0].url.searchParams.get("jobId"), "job-2")
})

for (const status of [200, 409]) {
  for (const field of ["error", "message"]) {
    Deno.test(`upload polls an already processed video, ${field} in a ${status}`, async () => {
      const { result, named } = await upload({
        uploadVideo: () => json(job("JOB_STATE_FAILED", { [field]: "already_exists" }), status),
      })
      assertEquals(result, uploaded)
      assertEquals(named("getJobStatus").length, 1)
    })
  }
}

const REFUSED_UPLOADS: Record<string, [Answer, string]> = {
  "a non-MP4 blob": [
    () => json({ blob: WEBM }),
    "bluesky answer has no video job",
  ],
  "a duplicate with a non-MP4 blob": [
    () => json(job("", { error: "already_exists", blob: WEBM }), 409),
    "bluesky answered HTTP 409",
  ],
  "a plain refusal": [
    () => json({ did: "", error: "missing token", jobId: "", state: "" }, 400),
    "bluesky answered HTTP 400: missing token",
  ],
  "a refusal that names another job": [
    () => json(job("", { error: "too_many_uploads", message: "Slow down" }), 400),
    "bluesky answered HTTP 400: Slow down",
  ],
  "a job that failed at once": [
    () => json(job("JOB_STATE_FAILED", { message: "Not a video" })),
    "bluesky could not process the video: Not a video",
  ],
  "an empty job id": [
    () => json({ did: "", jobId: "", state: "" }),
    "bluesky answer has no video job",
  ],
  "an empty job id with a reason": [
    () => json({ did: "", jobId: "", state: "", error: "bad video" }),
    "bluesky answer has no video job: bad video",
  ],
  "an answer of a wrong shape": [
    () => json({ jobId: 7 }),
    "bluesky answer has no video job",
  ],
}
for (const [name, [uploadVideo, error]] of Object.entries(REFUSED_UPLOADS)) {
  Deno.test(`upload fails without polling after ${name}`, async () => {
    const { result, named } = await upload({ uploadVideo })
    assertEquals(result, { success: false, output: null, error })
    assertEquals(named("uploadVideo").length, 1)
    assertEquals(named("getJobStatus").length, 0)
  })
}

Deno.test("upload keeps the 503 failure when the retry sleep rejects", async () => {
  const { result, named } = await upload(
    { uploadVideo: () => json({ error: "busy" }, 503) },
    { sleep: () => Promise.reject(new Error(UPLOAD_TOKEN)) },
  ).catch(() => {
    throw new Error("upload rejected instead of returning a failure")
  })
  assertEquals(result, { success: false, output: null, error: "bluesky answered HTTP 503: busy" })
  assertEquals(named("uploadVideo").length, 1)
})

Deno.test("upload sends the same video again after a 5xx", async () => {
  const { result, named } = await upload({
    uploadVideo: (n) => n === 1 ? json({ error: "oops" }, 502) : json(job("JOB_STATE_CREATED")),
  })
  assertEquals(result, uploaded)
  const [first, second] = named("uploadVideo")
  assertEquals(second.url.href, first.url.href)
  assertEquals(second.body, DATA)
})

Deno.test("upload is sent again when a failed attempt took longer than 90 seconds", async () => {
  using time = new FakeTime()
  const { result, named } = await upload({
    uploadVideo: (n) => {
      if (n > 1) return json(job("JOB_STATE_CREATED"))
      time.tick(120_000)
      return json({ error: "oops" }, 502)
    },
  })
  assertEquals(result, uploaded)
  assertEquals(named("uploadVideo").length, 2)
})

Deno.test("upload gives the video request uploadTimeoutMs, not requestTimeoutMs", async () => {
  // `FakeTime` puts its own `AbortSignal.timeout` in place, so it comes first.
  using _time = new FakeTime()
  const asked: number[] = []
  const original = AbortSignal.timeout
  AbortSignal.timeout = (ms) => (asked.push(ms), original.call(AbortSignal, ms))
  try {
    await upload({}, { uploadTimeoutMs: 240_000, requestTimeoutMs: 20_000 })
  } finally {
    AbortSignal.timeout = original
  }
  assertEquals(asked, [20_000, 20_000, 20_000, 240_000, 20_000])
})

// Upload: processing

Deno.test("upload polls every 2 seconds while the job runs, in any unknown state too", async () => {
  const states = ["JOB_STATE_ENCODING", "JOB_STATE_BRAND_NEW", ""]
  const { result, waits } = await upload({
    getJobStatus: (n) =>
      json(n <= 3 ? job(states[n - 1]) : job("JOB_STATE_COMPLETED", { blob: BLOB })),
  })
  assertEquals(result, uploaded)
  assertEquals(waits, [2_000, 2_000, 2_000])
})

Deno.test("upload keeps polling when an encoding job reports an error", async () => {
  const { result, named, waits } = await upload({
    getJobStatus: (n) =>
      json(n === 1 ? job("JOB_STATE_ENCODING", { error: "busy" }) : { blob: BLOB }),
  })
  assertEquals(result, uploaded)
  assertEquals(named("getJobStatus").length, 2)
  assertEquals(waits, [2_000])
})

Deno.test("upload returns a safe failure when the poll sleep rejects", async () => {
  const { result, named } = await upload(
    { getJobStatus: () => json(job("JOB_STATE_ENCODING")) },
    { sleep: () => Promise.reject(new Error(UPLOAD_TOKEN)) },
  ).catch(() => {
    throw new Error("upload rejected instead of returning a failure")
  })
  assertEquals(result, { success: false, output: null, error: "bluesky video wait failed" })
  assertEquals(named("getJobStatus").length, 1)
})

Deno.test("upload takes a blob from a job status with an error status", async () => {
  const { result } = await upload({
    getJobStatus: () => json(job("", { error: "already_exists", blob: BLOB }), 400),
  })
  assertEquals(result, uploaded)
})

const FAILED_JOBS: Record<string, [Answer, string]> = {
  "has an error without a state": [
    () => json({ error: `invalid jobId ${UPLOAD_TOKEN}` }),
    "bluesky could not process the video: invalid jobId <REDACTED:TOKEN>",
  ],
  "has a blank message and an error without a state": [
    () => json({ error: `invalid jobId ${UPLOAD_TOKEN}`, message: "   " }),
    "bluesky could not process the video: invalid jobId <REDACTED:TOKEN>",
  ],
  "has an error and an empty state": [
    () => json({ jobStatus: job("", { error: "bad_id", message: `invalid jobId ${JWT}` }) }),
    "bluesky could not process the video: invalid jobId <REDACTED:TOKEN>",
  ],
  "has a non-MP4 blob": [
    () => json(job("JOB_STATE_COMPLETED", { blob: WEBM })),
    "bluesky answer has no video job",
  ],
  "failed with a message": [
    () =>
      json(job("JOB_STATE_FAILED", {
        message: "Too long",
        error: "bad",
        failureCode: "validation_failure",
      })),
    "bluesky could not process the video: Too long",
  ],
  "failed with an error": [
    () => json(job("JOB_STATE_FAILED", { error: "bad", failureCode: "validation_failure" })),
    "bluesky could not process the video: bad",
  ],
  "failed with only a failure code": [
    () => json(job("JOB_STATE_FAILED", { failureCode: "encoding_failure" })),
    "bluesky could not process the video: encoding_failure",
  ],
  "completed without a blob": [
    () => json(job("JOB_STATE_COMPLETED")),
    "bluesky processed the video but answered no blob",
  ],
  "is unknown to the service": [
    () => json({ did: "", error: "invalid jobId", jobId: "", state: "" }, 400),
    "bluesky answered HTTP 400: invalid jobId",
  ],
  "has a status of a wrong shape": [
    () => json({ state: 7 }),
    "bluesky answer has no video job",
  ],
}
for (const [name, [getJobStatus, error]] of Object.entries(FAILED_JOBS)) {
  Deno.test(`upload stops polling when the job ${name}`, async () => {
    const { result, named } = await upload({ getJobStatus })
    assertEquals(result, { success: false, output: null, error })
    assertEquals(named("getJobStatus").length, 1)
  })
}

// A blank message must not hide the service's reason (#1508).
for (
  const [name, method, answer, prefix, requests] of [
    [
      "failed job",
      "getJobStatus",
      (fields: object) => json({ jobStatus: job("JOB_STATE_FAILED", fields) }),
      "bluesky could not process the video",
      5,
    ],
    [
      "poll refusal",
      "getJobStatus",
      (fields: object) => json(fields, 400),
      "bluesky answered HTTP 400",
      5,
    ],
    [
      "limits refusal",
      "getUploadLimits",
      (fields: object) => json({ canUpload: false, ...fields }),
      "bluesky refuses video uploads for this account",
      2,
    ],
    [
      "missing job ID",
      "uploadVideo",
      (fields: object) => json(fields),
      "bluesky answer has no video job",
      4,
    ],
  ] as const
) {
  Deno.test(`upload reports the first clean reason for a ${name}`, async () => {
    const error = ` bad\nvideo ${JWT} `
    const failureCode = `code ${JWT}`
    const fallback = name === "failed job" ? ": no reason given" : ""
    for (
      const [fields, suffix] of [
        [{ message: "   ", error, failureCode }, ": bad video <REDACTED:TOKEN>"],
        [{ message: ` retry ${JWT} `, error, failureCode }, ": retry <REDACTED:TOKEN>"],
        [
          { message: "\0", error: " \r", failureCode },
          method === "getUploadLimits" ? "" : ": code <REDACTED:TOKEN>",
        ],
        [{ message: " ", error: "\0", failureCode: "\t" }, fallback],
        [{}, fallback],
      ] as const
    ) {
      const { result, calls } = await upload({ [method]: () => answer(fields) })
      assertEquals(result, { success: false, output: null, error: prefix + suffix })
      assertEquals(calls.length, requests)
    }
  })
}

const STILL_PROCESSING = "bluesky was still processing the video after 60000 ms"

Deno.test("upload ends the wait by number of polls when sleeping takes no time", async () => {
  const { result, named } = await upload({
    getJobStatus: (n) => {
      if (n > 30) throw new Error("polled past the limit")
      return json(job("JOB_STATE_ENCODING"))
    },
  }, { processingTimeoutMs: 60_000 })
  assertEquals(result.error, STILL_PROCESSING)
  assertEquals(named("getJobStatus").length, 30)
})

Deno.test("upload ends the wait by the clock when the service is slow", async () => {
  using time = new FakeTime()
  const { result, named } = await upload({
    getJobStatus: () => {
      time.tick(25_000)
      return json(job("JOB_STATE_ENCODING"))
    },
  }, { processingTimeoutMs: 60_000 })
  assertEquals(result.error, STILL_PROCESSING)
  assertEquals(named("getJobStatus").length, 3)
})

Deno.test("upload reads a lost last poll as still processing", async () => {
  using time = new FakeTime()
  const { result } = await upload({
    getJobStatus: () => {
      time.tick(60_000)
      return Promise.reject(new TypeError("connection reset"))
    },
  }, { processingTimeoutMs: 60_000 })
  assertEquals(result.error, STILL_PROCESSING)
})

Deno.test("upload does not retry a failed poll past the processing time", async () => {
  const { result, named } = await upload(
    { getJobStatus: () => json({ error: "oops" }, 502) },
    { processingTimeoutMs: 100 },
  )
  assertEquals(result.error, "bluesky answered HTTP 502: oops")
  assertEquals(named("getJobStatus").length, 1)
})

// Upload: redaction

const REFUSAL = `echo ${JWT} ${LIMITS_TOKEN} ${UPLOAD_TOKEN}`
const ECHOES: Record<string, Record<string, Answer>> = {
  "the limits refusal": { getUploadLimits: () => json({ error: REFUSAL }, 401) },
  "the limits answer": { getUploadLimits: () => json({ canUpload: false, message: REFUSAL }) },
  "the upload refusal": { uploadVideo: () => json({ error: REFUSAL }, 400) },
  "the upload answer": { uploadVideo: () => json({ jobId: "", error: REFUSAL }) },
  "the job refusal": { getJobStatus: () => json({ error: REFUSAL }, 400) },
  "the job answer": { getJobStatus: () => json(job("JOB_STATE_FAILED", { message: REFUSAL })) },
}
for (const [name, answers] of Object.entries(ECHOES)) {
  Deno.test(`upload keeps every token it has used out of ${name}`, async () => {
    const { result, named } = await upload(answers)
    assertStringIncludes(result.error, "echo <REDACTED:TOKEN> <REDACTED:TOKEN>")
    const used = named("getServiceAuth").length === 1
      ? [JWT, LIMITS_TOKEN]
      : [JWT, LIMITS_TOKEN, UPLOAD_TOKEN]
    for (const token of used) assert(!result.error.includes(token), result.error)
  })
}

for (const failing of [1, 2]) {
  Deno.test(`upload keeps tokens out of a refusal of service token ${failing}`, async () => {
    const echo = failing === 1 ? JWT : `${JWT} ${LIMITS_TOKEN}`
    const { result } = await upload({
      getServiceAuth: (n) =>
        n === failing ? json({ error: `echo ${echo}` }, 400) : json({ token: LIMITS_TOKEN }),
    })
    assertEquals(
      result.error,
      `bluesky answered HTTP 400: echo ${echo.replace(/\S+/g, "<REDACTED:TOKEN>")}`,
    )
  })
}

// Post

const CREATED_AT = "2026-12-23T10:00:00.000Z"

const post = async (
  options: Partial<PostBlueskyVideoOptions> = {},
  createRecord: Answer = () => json({ uri: POST_URI, cid: "bafyrei-cid" }),
) => {
  const { calls, fetcher } = services({ createRecord })
  const { waits, sleep } = recorder()
  const result = await postBlueskyVideo({
    session: SESSION,
    text: "A new Short",
    video: { blob: BLOB },
    createdAt: CREATED_AT,
    fetch: fetcher,
    sleep,
    ...options,
  })
  return { result, calls, waits }
}

Deno.test("posts a video alone, with nothing the caller left out", async () => {
  const { result, calls } = await post()
  assertEquals(result, {
    success: true,
    output: {
      uri: POST_URI,
      cid: "bafyrei-cid",
      url: `https://bsky.app/profile/${DID}/post/3kq2rkey`,
    },
    error: "",
  })
  assertEquals(calls[0].url.href, "https://entry.example.com/xrpc/com.atproto.repo.createRecord")
  assertEquals(calls[0].headers.get("authorization"), `Bearer ${JWT}`)
  assertEquals(calls[0].body, {
    repo: DID,
    collection: "app.bsky.feed.post",
    record: {
      $type: "app.bsky.feed.post",
      text: "A new Short",
      createdAt: CREATED_AT,
      embed: { $type: "app.bsky.embed.video", video: BLOB },
    },
  })
})

Deno.test("posts only the documented fields of a video's blob", async () => {
  const { calls } = await post({ video: { blob: PADDED_BLOB } })
  const { record } = calls[0].body as { record: { embed: unknown } }
  assertEquals(record.embed, { $type: "app.bsky.embed.video", video: BLOB })
})

Deno.test("posts a video with alt, aspect ratio, langs and a facet in non-ASCII text", async () => {
  const text = `Привет 👋 — смотрите: ${LINK}`
  const { calls } = await post({
    text,
    video: { blob: BLOB, alt: "A demo", aspectRatio: { width: 9, height: 16 } },
    link: LINK,
    langs: ["ru"],
  })
  const { record } = calls[0].body as { record: unknown }
  assertEquals(record, {
    $type: "app.bsky.feed.post",
    text,
    createdAt: CREATED_AT,
    langs: ["ru"],
    facets: [{
      index: { byteStart: 40, byteEnd: 70 },
      features: [{ $type: "app.bsky.richtext.facet#link", uri: LINK }],
    }],
    embed: {
      $type: "app.bsky.embed.video",
      video: BLOB,
      alt: "A demo",
      aspectRatio: { width: 9, height: 16 },
    },
  })
})

Deno.test("posts a video without a facet when the link is not in the text", async () => {
  const { result, calls } = await post({ link: LINK })
  assertEquals(result.success, true)
  assertEquals("facets" in (calls[0].body as { record: object }).record, false)
})

Deno.test("finds a video post by the link in its text", async () => {
  const { calls } = await post({ text: `Watch ${LINK}`, link: LINK })
  const { record } = calls[0].body as { record: unknown }
  const author = { did: DID, handle: "seed.example.com" }
  const { fetcher } = services({
    getAuthorFeed: () => json({ feed: [{ post: { uri: POST_URI, cid: "c", author, record } }] }),
  })
  const found = await findBlueskyPostByLink({ actor: DID, uri: LINK, fetch: fetcher })
  assertEquals(found.output?.uri, POST_URI)
})

const BAD_POSTS: Record<string, [Partial<PostBlueskyVideoOptions>, string]> = {
  "a non-MP4 blob": [{ video: { blob: WEBM } }, "invalid video: blob.mimeType"],
  "an aspect ratio with a zero": [
    { video: { blob: BLOB, aspectRatio: { width: 0, height: 16 } } },
    "invalid video: aspectRatio.width",
  ],
  "an aspect ratio with a fraction": [
    { video: { blob: BLOB, aspectRatio: { width: 9, height: 1.5 } } },
    "invalid video: aspectRatio.height",
  ],
  "a blob of a wrong shape": [
    { video: { blob: { ...BLOB, ref: {} } as BlueskyBlob } },
    "invalid video: blob.ref.$link",
  ],
  "a link that is not a web address": [
    { link: "javascript:alert(1)" },
    "invalid post: link must be an http or https URL",
  ],
  "text over 300 graphemes": [{ text: "a".repeat(301) }, "over 300 graphemes"],
  "empty text": [{ text: " " }, "invalid post: text must be a non-empty string"],
  "a bad language tag": [{ langs: ["english"] }, "langs must be at most three language tags"],
  "a bad timestamp": [{ createdAt: "soon" }, "createdAt must be an ISO 8601 timestamp"],
}
for (const [name, [options, error]] of Object.entries(BAD_POSTS)) {
  Deno.test(`refuses a video post with ${name} and sends nothing`, async () => {
    const { result, calls } = await post(options)
    assertStringIncludes(result.error, error)
    assertEquals(calls.length, 0)
  })
}

const LOST: Record<string, Answer> = {
  "a 5xx": () => json({ error: "InternalServerError" }, 502),
  "a lost answer": () => Promise.reject(new TypeError("connection reset")),
}
for (const [name, createRecord] of Object.entries(LOST)) {
  Deno.test(`does not post a video again after ${name}, and says the post may exist`, async () => {
    const { result, calls } = await post({}, createRecord)
    assertEquals(calls.length, 1)
    assertStringIncludes(
      result.error,
      "the post may exist, look it up before posting again",
    )
  })
}

Deno.test("waits the Retry-After of a 429 before posting a video again", async () => {
  const { result, calls, waits } = await post(
    {},
    (n) =>
      n === 1
        ? json({ error: "RateLimitExceeded" }, 429, { "retry-after": "7" })
        : json({ uri: POST_URI, cid: "bafyrei-cid" }),
  )
  assertEquals(result.success, true)
  assertEquals(calls.length, 2)
  assertEquals(waits, [7_000])
})

Deno.test("keeps the access token out of a video post error", async () => {
  const { result } = await post({}, () => json({ error: `bad ${JWT}` }, 400))
  assertEquals(result.error, "bluesky answered HTTP 400: bad <REDACTED:TOKEN>")
})
