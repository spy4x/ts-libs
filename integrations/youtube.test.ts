import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert"
import {
  exchangeYoutubeCode,
  readYoutubeChannel,
  readYoutubeVideoAnalytics,
  readYoutubeVideos,
  refreshYoutubeAccessToken,
  resumeYoutubeUpload,
  type ResumeYoutubeUploadOptions,
  setYoutubeThumbnail,
  startYoutubeUpload,
  uploadYoutubeCaptions,
  YOUTUBE_DEFAULT_SCOPES,
  youtubeAuthorizeUrl,
} from "./youtube.ts"

const SECRET = "s3cr3t-CLIENT-secret"
const CODE = "s3cr3t-AUTH-code"
const ACCESS = "s3cr3t-ACCESS-token"
const REFRESH = "s3cr3t-REFRESH-token"
const CHANNEL_ID = "UCabcdefghijklmnopqrstuv"
const REDIRECT = "https://seedsaas.com/auth/youtube"
const NOW = Date.UTC(2026, 11, 15)

interface Call {
  url: string
  method: string
  headers: Headers
  redirect: RequestRedirect | undefined
  body: string | undefined
}

/** A fetch stub that records every call and answers the n-th call with `respond(n)`. */
const stub = (respond: (n: number) => Response | Promise<Response>) => {
  const calls: Call[] = []
  const fetcher = ((input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      redirect: init?.redirect,
      body: typeof init?.body === "string" ? init.body : undefined,
    })
    return Promise.resolve().then(() => respond(calls.length))
  }) as typeof fetch
  return { calls, fetcher }
}

/** A sleeper that records each wait instead of waiting. */
const recorder = () => {
  const waits: number[] = []
  return { waits, sleep: (ms: number) => (waits.push(ms), Promise.resolve()) }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })

/**
 * The secrets each call sends, as Google could echo them back, so a redaction gap shows in the
 * error text. A call cannot redact a secret it was never given, and Google cannot echo one either.
 */
const echo = `${SECRET} ${CODE} ${encodeURIComponent(SECRET)}`
const echoRefresh = `${SECRET} ${REFRESH}`

/** Fails when any secret appears anywhere in `result`. */
const assertNoSecrets = (result: unknown) => {
  const text = JSON.stringify(result)
  for (const secret of [SECRET, CODE, ACCESS, REFRESH]) {
    assert(!text.includes(secret), `${secret} leaked: ${text}`)
  }
}

const exchange = (fetcher: typeof fetch, sleep = recorder().sleep) =>
  exchangeYoutubeCode({
    clientId: "client-1",
    clientSecret: SECRET,
    redirectUri: REDIRECT,
    code: CODE,
    fetch: fetcher,
    sleep,
    clock: () => NOW,
  })

const refresh = (fetcher: typeof fetch, sleep = recorder().sleep) =>
  refreshYoutubeAccessToken({
    clientId: "client-1",
    clientSecret: SECRET,
    refreshToken: REFRESH,
    fetch: fetcher,
    sleep,
    clock: () => NOW,
  })

const tokens = { access_token: ACCESS, expires_in: 3599, token_type: "Bearer" }

Deno.test("builds the consent address with offline access and the default scopes", () => {
  const url = new URL(youtubeAuthorizeUrl({
    clientId: "client-1",
    redirectUri: REDIRECT,
    state: "state-1",
  }))
  assertEquals(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth")
  assertEquals(Object.fromEntries(url.searchParams), {
    response_type: "code",
    client_id: "client-1",
    redirect_uri: REDIRECT,
    state: "state-1",
    scope: [
      "https://www.googleapis.com/auth/youtube.upload",
      "https://www.googleapis.com/auth/youtube.force-ssl",
      "https://www.googleapis.com/auth/yt-analytics.readonly",
    ].join(" "),
    access_type: "offline",
    prompt: "consent",
  })
  assertEquals(url.searchParams.get("scope"), YOUTUBE_DEFAULT_SCOPES.join(" "))
})

Deno.test("asks for the scopes the caller picks", () => {
  const url = new URL(youtubeAuthorizeUrl({
    clientId: "client-1",
    redirectUri: REDIRECT,
    state: "state-1",
    scopes: ["https://www.googleapis.com/auth/youtube.readonly"],
  }))
  assertEquals(url.searchParams.get("scope"), "https://www.googleapis.com/auth/youtube.readonly")
})

Deno.test("throws on an empty client id or state, a non-http redirect or a bad scope", () => {
  const base = { clientId: "c", redirectUri: "https://a.example/cb", state: "s" }
  for (
    const options of [
      { ...base, clientId: "" },
      { ...base, redirectUri: "javascript:alert(1)" },
      { ...base, state: "" },
      { ...base, scopes: [] },
      { ...base, scopes: ["youtube&x=1"] },
    ]
  ) {
    assertThrows(() => youtubeAuthorizeUrl(options), TypeError)
  }
})

Deno.test("exchanges the code with a form POST carrying the secret only in the body", async () => {
  const { calls, fetcher } = stub(() => json({ ...tokens, refresh_token: REFRESH }))
  const result = await exchange(fetcher)
  assertEquals(result, {
    success: true,
    output: { refreshToken: REFRESH, accessToken: ACCESS, expiresAt: "2026-12-15T00:59:59.000Z" },
    error: "",
  })
  assertEquals(calls.length, 1)
  assertEquals(calls[0].url, "https://oauth2.googleapis.com/token")
  assertEquals(calls[0].method, "POST")
  assertEquals(calls[0].redirect, "manual")
  assertEquals(calls[0].headers.get("content-type"), "application/x-www-form-urlencoded")
  assertEquals(calls[0].headers.has("authorization"), false)
  assert(![...calls[0].headers.values()].some((value) => value.includes(SECRET)))
  assertEquals(Object.fromEntries(new URLSearchParams(calls[0].body)), {
    grant_type: "authorization_code",
    code: CODE,
    client_id: "client-1",
    client_secret: SECRET,
    redirect_uri: REDIRECT,
  })
})

Deno.test("fails without a refresh token, saying to remove the app's access", async () => {
  const { fetcher } = stub(() => json(tokens))
  const result = await exchange(fetcher)
  assertEquals(result.success, false)
  assertStringIncludes(result.error, "no refresh token")
  assertStringIncludes(result.error, "remove the app's access")
  assertNoSecrets(result)
})

Deno.test("reports invalid_grant on an exchange without sending the code again", async () => {
  const { calls, fetcher } = stub(() =>
    json({ error: "invalid_grant", error_description: `Bad code ${echo}` }, 400)
  )
  const result = await exchange(fetcher)
  assertEquals(result.success, false)
  assertStringIncludes(result.error, "HTTP 400: invalid_grant")
  assertEquals(calls.length, 1)
  assertNoSecrets(result)
})

Deno.test("does not send the code again after a 5xx", async () => {
  const { calls, fetcher } = stub(() => json({ error: `boom ${echo}` }, 500))
  const result = await exchange(fetcher)
  assertEquals(result.success, false)
  assertStringIncludes(result.error, "HTTP 500")
  assertEquals(calls.length, 1)
  assertNoSecrets(result)
})

Deno.test("fails an exchange whose answer is not JSON", async () => {
  const { fetcher } = stub(() => new Response(`<html>${echo}</html>`, { status: 200 }))
  const result = await exchange(fetcher)
  assertEquals(result.success, false)
  assertStringIncludes(result.error, "not JSON")
  assertNoSecrets(result)
})

Deno.test("fails an exchange whose answer is over the 64 KiB cap", async () => {
  const big = { ...tokens, refresh_token: REFRESH, pad: "x".repeat(64 * 1024) }
  const { fetcher } = stub(() => json(big))
  const result = await exchange(fetcher)
  assertEquals(result.success, false)
  assertStringIncludes(result.error, "answer unreadable")
  assertNoSecrets(result)
})

Deno.test("refuses a redirect on the token request without naming its Location", async () => {
  const { calls, fetcher } = stub(() =>
    new Response(null, { status: 302, headers: { location: `https://evil.example/?${echo}` } })
  )
  const result = await exchange(fetcher)
  assertEquals(result.success, false)
  assertStringIncludes(result.error, "redirect (302)")
  assertEquals(calls.length, 1)
  assertNoSecrets(result)
})

Deno.test("reports only the error class of a transport failure", async () => {
  const { fetcher } = stub(() => Promise.reject(new TypeError(`connect failed ${echo}`)))
  const result = await exchange(fetcher)
  assertEquals(result.success, false)
  assertStringIncludes(result.error, "TypeError")
  assert(!result.error.includes("connect failed"), result.error)
  assertNoSecrets(result)
})

Deno.test("refreshes the access token with a form POST", async () => {
  const { calls, fetcher } = stub(() => json(tokens))
  const result = await refresh(fetcher)
  assertEquals(result, {
    success: true,
    output: { accessToken: ACCESS, expiresAt: "2026-12-15T00:59:59.000Z" },
    error: "",
  })
  assertEquals(calls[0].url, "https://oauth2.googleapis.com/token")
  assertEquals(calls[0].method, "POST")
  assertEquals(calls[0].redirect, "manual")
  assertEquals(calls[0].headers.has("authorization"), false)
  assertEquals(Object.fromEntries(new URLSearchParams(calls[0].body)), {
    grant_type: "refresh_token",
    refresh_token: REFRESH,
    client_id: "client-1",
    client_secret: SECRET,
  })
})

Deno.test("marks a revoked or expired refresh token with the invalid_grant code", async () => {
  const { calls, fetcher } = stub(() =>
    json({
      error: "invalid_grant",
      error_description: `Token has been expired or revoked. ${echoRefresh}`,
    }, 400)
  )
  const result = await refresh(fetcher)
  assertEquals(result.success, false)
  assertEquals(result.success ? undefined : result.code, "invalid_grant")
  assertStringIncludes(result.error, "sign in again")
  assertEquals(calls.length, 1)
  assertNoSecrets(result)
})

Deno.test("marks any other refresh failure with the generic code", async () => {
  const { fetcher } = stub(() => json({ error: "invalid_client" }, 401))
  const result = await refresh(fetcher)
  assertEquals(result.success ? undefined : result.code, "failed")
  assertNoSecrets(result)
})

Deno.test("retries a refresh after a 429 waiting exactly Retry-After", async () => {
  const { calls, fetcher } = stub((n) =>
    n === 1 ? json({ error: "rate_limited" }, 429, { "retry-after": "2" }) : json(tokens)
  )
  const { waits, sleep } = recorder()
  const result = await refresh(fetcher, sleep)
  assertEquals(result.success, true)
  assertEquals(calls.length, 2)
  assertEquals(waits, [2000])
})

Deno.test("retries a refresh after a 5xx, at most three attempts", async () => {
  const { calls, fetcher } = stub(() => json({ error: `backend ${echoRefresh}` }, 503))
  const result = await refresh(fetcher)
  assertEquals(result.success, false)
  assertEquals(result.success ? undefined : result.code, "failed")
  assertEquals(calls.length, 3)
  assertNoSecrets(result)
})

Deno.test("reads the signed-in channel's id, title and address", async () => {
  const { calls, fetcher } = stub(() =>
    json({ items: [{ id: CHANNEL_ID, snippet: { title: "Anton's channel" } }] })
  )
  const result = await readYoutubeChannel({ accessToken: ACCESS, fetch: fetcher })
  assertEquals(result, {
    success: true,
    output: {
      id: CHANNEL_ID,
      title: "Anton's channel",
      url: `https://www.youtube.com/channel/${CHANNEL_ID}`,
    },
    error: "",
  })
  assertEquals(
    calls[0].url,
    "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true",
  )
  assertEquals(calls[0].method, "GET")
  assertEquals(calls[0].redirect, "manual")
  assertEquals(calls[0].headers.get("authorization"), `Bearer ${ACCESS}`)
})

Deno.test("fails when the Google account has no YouTube channel", async () => {
  for (const body of [{ items: [] }, { pageInfo: { totalResults: 0 } }]) {
    const { fetcher } = stub(() => json(body))
    const result = await readYoutubeChannel({ accessToken: ACCESS, fetch: fetcher })
    assertEquals(result.success, false)
    assertStringIncludes(result.error, "has no YouTube channel")
  }
})

Deno.test("rejects a channel whose id is not UC followed by 22 characters", async () => {
  for (
    const id of [
      "",
      "UCshort",
      `XX${CHANNEL_ID.slice(2)}`,
      `${CHANNEL_ID}x`,
      "UC/../../abcdefghijklmnop",
    ]
  ) {
    const { fetcher } = stub(() => json({ items: [{ id, snippet: { title: "t" } }] }))
    const result = await readYoutubeChannel({ accessToken: ACCESS, fetch: fetcher })
    assertEquals(result.success, false, id)
    assertStringIncludes(result.error, "malformed")
  }
})

Deno.test("tells the owner to sign in again after a 401 on the channel read", async () => {
  const { fetcher } = stub(() =>
    json({ error: { code: 401, message: `Invalid Credentials ${ACCESS}` } }, 401)
  )
  const result = await readYoutubeChannel({ accessToken: ACCESS, fetch: fetcher })
  assertEquals(result.success, false)
  assertStringIncludes(result.error, "HTTP 401: Invalid Credentials")
  assertStringIncludes(result.error, "sign in again")
  assertNoSecrets(result)
})

const UPLOAD_ID = "s3cr3t/UPLOAD+id-1"
/** The id as the address holds it: `%2D` is an escape `encodeURIComponent` never writes. */
const RAW_UPLOAD_ID = "s3cr3t%2FUPLOAD%2Bid%2D1"
const UPLOAD_URL = "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable" +
  `&upload_id=${RAW_UPLOAD_ID}`
const PART = 256 * 1024
const VIDEO = { id: "dQw4w9WgXcQ" }
const VIDEO_URL = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"

const details = {
  title: "A tour",
  description: "What the app does",
  privacyStatus: "private" as const,
  selfDeclaredMadeForKids: false,
  containsSyntheticMedia: true,
}

const start = (fetcher: typeof fetch, changes: Record<string, unknown> = {}) =>
  startYoutubeUpload({
    accessToken: ACCESS,
    video: details,
    size: 1000,
    mimeType: "video/mp4",
    fetch: fetcher,
    sleep: recorder().sleep,
    ...changes,
  })

const opened = (location = UPLOAD_URL) => new Response(null, { status: 200, headers: { location } })

Deno.test("opens an upload session with the video's metadata and answers its address", async () => {
  const { calls, fetcher } = stub(() => opened())
  const result = await start(fetcher, {
    video: { ...details, tags: ["demo"], publishAt: "2027-01-02T10:00:00+07:00" },
  })
  assertEquals(result, { success: true, output: { uploadUrl: UPLOAD_URL }, error: "" })
  assertEquals(calls.length, 1)
  assertEquals(
    calls[0].url,
    "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
  )
  assertEquals(calls[0].method, "POST")
  assertEquals(calls[0].redirect, "manual")
  assertEquals(calls[0].headers.get("authorization"), `Bearer ${ACCESS}`)
  assertEquals(calls[0].headers.get("x-upload-content-length"), "1000")
  assertEquals(calls[0].headers.get("x-upload-content-type"), "video/mp4")
  assertEquals(JSON.parse(calls[0].body ?? ""), {
    snippet: { title: "A tour", description: "What the app does", tags: ["demo"] },
    status: {
      privacyStatus: "private",
      publishAt: "2027-01-02T03:00:00.000Z",
      selfDeclaredMadeForKids: false,
      containsSyntheticMedia: true,
    },
  })
})

Deno.test("accepts a title of 100 characters and a description of 5,000", async () => {
  const { fetcher } = stub(() => opened())
  const video = { ...details, title: "é".repeat(100), description: "é".repeat(5_000) }
  assertEquals((await start(fetcher, { video })).success, true)
  const generic = { mimeType: "application/octet-stream" }
  assertEquals((await start(fetcher, generic)).success, true)
})

Deno.test("refuses a video YouTube would refuse, before any request", async () => {
  const cases: [string, Record<string, unknown>][] = [
    ["title", { video: { ...details, title: " " } }],
    ["title", { video: { ...details, title: "x".repeat(101) } }],
    ["description", { video: { ...details, description: "x".repeat(5_001) } }],
    ["< or >", { video: { ...details, title: "a < b" } }],
    ["< or >", { video: { ...details, description: "a > b" } }],
    ["publishAt needs", {
      video: { ...details, privacyStatus: "public", publishAt: "2027-01-02T10:00:00Z" },
    }],
    ["publishAt", { video: { ...details, publishAt: "soon" } }],
    ["publishAt", { video: { ...details, publishAt: "2027-02-30T10:00:00Z" } }],
    ["publishAt", { video: { ...details, publishAt: "2027-01-02T10:00:00" } }],
    ["privacyStatus", { video: { ...details, privacyStatus: "secret" } }],
    ["selfDeclaredMadeForKids", { video: { ...details, selfDeclaredMadeForKids: undefined } }],
    ["invalid video", { video: null }],
    ["size", { size: 0 }],
    ["size", { size: 1.5 }],
    ["size", { size: 2 ** 53 }],
    ["mimeType", { mimeType: "image/png" }],
    ["mimeType", { mimeType: "video/mp4\r\nX-Evil: 1" }],
    ["accessToken", { accessToken: `${ACCESS}\n` }],
    ["requestTimeoutMs", { requestTimeoutMs: 0 }],
  ]
  for (const [reason, changes] of cases) {
    const { calls, fetcher } = stub(() => opened())
    const result = await start(fetcher, changes)
    assertEquals(result.success, false, JSON.stringify(changes))
    assertStringIncludes(result.error, reason)
    assertEquals(calls.length, 0)
    assertNoSecrets(result)
  }
})

Deno.test("opens the session again after a 5xx, since no video exists yet", async () => {
  const { calls, fetcher } = stub((n) => n === 1 ? json({}, 503) : opened())
  assertEquals((await start(fetcher)).success, true)
  assertEquals(calls.length, 2)
})

Deno.test("reports Google's reason for refusing a session without the token", async () => {
  const { calls, fetcher } = stub(() =>
    json({ error: { code: 403, message: `Quota exceeded ${ACCESS}` } }, 403)
  )
  const result = await start(fetcher)
  assertEquals(result.success, false)
  assertStringIncludes(result.error, "HTTP 403: Quota exceeded")
  assertEquals(calls.length, 1)
  assertNoSecrets(result)
})

const FOREIGN_ADDRESSES = [
  "https://evil.example/upload/youtube/v3/videos?upload_id=x1y2z3",
  "https://www.googleapis.com.evil.example/upload/youtube/v3/videos?upload_id=x1y2z3",
  "http://www.googleapis.com/upload/youtube/v3/videos?upload_id=x1y2z3",
  "https://www.googleapis.com:8443/upload/youtube/v3/videos?upload_id=x1y2z3",
  "https://www.googleapis.com/upload/drive/v3/files?upload_id=x1y2z3",
  "https://user:pw@www.googleapis.com/upload/youtube/v3/videos?upload_id=x1y2z3",
  "/upload/youtube/v3/videos?upload_id=x1y2z3",
]

Deno.test("refuses, and never prints, a session address outside the upload endpoint", async () => {
  for (const address of FOREIGN_ADDRESSES) {
    const { fetcher } = stub(() => opened(address))
    const result = await start(fetcher)
    assertEquals(result.success, false, address)
    assert(!result.error.includes("x1y2z3") && !result.error.includes("evil"), result.error)
  }
  const { fetcher } = stub(() => new Response(null, { status: 200 }))
  assertStringIncludes((await start(fetcher)).error, "without a usable upload address")
})

/** A file of `size` bytes where neighbouring parts differ, so a wrong offset shows. */
const fileOf = (size: number) => Uint8Array.from({ length: size }, (_, i) => (i * 31 + (i >> 8)))

/**
 * Runs an upload of `file` against `answers`, one per request, and records what was sent. A request
 * past the last answer fails the test.
 */
const upload = async (
  file: Uint8Array,
  answers: (() => Response | Promise<Response>)[],
  changes: Partial<ResumeYoutubeUploadOptions> = {},
) => {
  const sent: { range: string | null; bytes: Uint8Array | null }[] = []
  const reads: [number, number][] = []
  const { waits, sleep } = recorder()
  let extra = 0
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    assertEquals(String(input), UPLOAD_URL)
    assertEquals(init?.method, "PUT")
    assertEquals(init?.redirect, "manual")
    assertEquals(headers.get("authorization"), `Bearer ${ACCESS}`)
    sent.push({
      range: headers.get("content-range"),
      bytes: init?.body == null ? null : await new Response(init.body).bytes(),
    })
    const answer = answers[sent.length - 1]
    if (answer === undefined) extra++
    return answer?.() ?? new Response(null, { status: 400 })
  }) as typeof fetch
  const result = await resumeYoutubeUpload({
    accessToken: ACCESS,
    uploadUrl: UPLOAD_URL,
    size: file.length,
    read: (start, end) => {
      reads.push([start, end])
      return file.slice(start, end + 1)
    },
    partSize: PART,
    fetch: fetcher,
    sleep,
    ...changes,
  })
  assertEquals(extra, 0, "sent more requests than the test answers")
  const text = JSON.stringify(result)
  for (const secret of [UPLOAD_ID, RAW_UPLOAD_ID, UPLOAD_URL]) {
    assert(!text.includes(secret) && !text.includes(encodeURIComponent(secret)), text)
  }
  assertNoSecrets(result)
  return {
    result,
    code: result.success ? undefined : result.code,
    ranges: sent.map(({ range }) => range),
    sent,
    reads,
    waits,
  }
}

const incomplete = (range?: string, headers: Record<string, string> = {}) => () =>
  new Response(null, {
    status: 308,
    headers: range === undefined ? headers : { range, ...headers },
  })
const done = () => json(VIDEO, 201)
const broken = (status: number, headers: Record<string, string> = {}) => () =>
  json({ error: { message: `backend ${ACCESS} ${UPLOAD_URL}` } }, status, headers)
const lost = () => Promise.reject(new TypeError(`connect failed ${UPLOAD_URL}`))

Deno.test("sends the whole file from 0 in parts, the last one short", async () => {
  const file = fileOf(2 * PART + 100)
  const run = await upload(file, [
    incomplete(),
    incomplete(`bytes=0-${PART - 1}`),
    incomplete(`0-${2 * PART - 1}`),
    done,
  ])
  assertEquals(run.result, {
    success: true,
    output: { id: VIDEO.id, url: VIDEO_URL },
    error: "",
  })
  assertEquals(run.ranges, [
    "bytes */524388",
    "bytes 0-262143/524388",
    "bytes 262144-524287/524388",
    "bytes 524288-524387/524388",
  ])
  assertEquals(run.sent[0].bytes, null)
  assertEquals(run.sent[1].bytes, file.slice(0, PART))
  assertEquals(run.sent[2].bytes, file.slice(PART, 2 * PART))
  assertEquals(run.sent[3].bytes, file.slice(2 * PART))
  assertEquals(run.waits, [])
})

Deno.test("sends a file smaller than one part, and one of exactly two parts", async () => {
  const small = await upload(fileOf(10), [incomplete(), done], { partSize: undefined })
  assertEquals(small.ranges, ["bytes */10", "bytes 0-9/10"])
  const exact = await upload(fileOf(2 * PART), [
    incomplete(),
    incomplete(`bytes=0-${PART - 1}`),
    done,
  ])
  assertEquals(exact.ranges, [
    "bytes */524288",
    "bytes 0-262143/524288",
    "bytes 262144-524287/524288",
  ])
})

Deno.test("sends 8 MiB at a time by default", async () => {
  const file = new Uint8Array(8 * 1024 * 1024 + 1)
  const run = await upload(file, [incomplete(), incomplete("bytes=0-8388607"), done], {
    partSize: undefined,
  })
  assertEquals(run.reads, [[0, 8388607], [8388608, 8388608]])
})

Deno.test("answers a finished upload's video without reading the file", async () => {
  for (const status of [200, 201]) {
    const video = {
      ...VIDEO,
      snippet: { title: "A tour" },
      status: { uploadStatus: "uploaded", privacyStatus: "private" },
    }
    const run = await upload(fileOf(PART), [() => json(video, status)])
    assertEquals(run.result.output, {
      id: VIDEO.id,
      url: VIDEO_URL,
      title: "A tour",
      privacyStatus: "private",
      uploadStatus: "uploaded",
    })
    assertEquals(run.reads, [])
  }
})

Deno.test("reads a finished upload's answer when it is over 64 KiB", async () => {
  const video = { ...VIDEO, snippet: { description: "x".repeat(200 * 1024) } }
  const run = await upload(fileOf(10), [() => json(video)])
  assertEquals(run.result.success, true)
})

Deno.test("asks the status again when the answer to the last byte is unreadable", async () => {
  for (
    const answer of [
      () => new Response("<html>", { status: 200 }),
      () => json({ id: "a/b" }),
      () => json({}, 201),
    ]
  ) {
    const run = await upload(fileOf(10), [incomplete(), answer, done])
    assertEquals(run.result.success, true)
    assertEquals(run.ranges, ["bytes */10", "bytes 0-9/10", "bytes */10"])
    assertEquals(run.waits.length, 1)
  }
})

Deno.test("continues from the byte YouTube reports, also inside the part just sent", async () => {
  const file = fileOf(2 * PART)
  const run = await upload(file, [incomplete("bytes=0-99"), incomplete("bytes=0-149"), done], {
    partSize: 2 * PART,
  })
  assertEquals(run.ranges, [
    "bytes */524288",
    "bytes 100-524287/524288",
    "bytes 150-524287/524288",
  ])
  assertEquals(run.sent[2].bytes, file.slice(150))
})

Deno.test("fails on a Range that makes no sense and sends no more bytes", async () => {
  for (
    const range of ["bytes=5-9", "bytes=0-", "0-x", "bytes=0-10", "bytes=0-1,3-4", "", "bytes=0--1"]
  ) {
    const run = await upload(fileOf(10), [incomplete(range)])
    assertEquals(run.code, "failed", range)
    assertStringIncludes(run.result.error, "malformed Range")
    assertEquals(run.reads, [])
  }
})

Deno.test("asks the status again when YouTube has every byte but answers no video", async () => {
  const run = await upload(fileOf(10), [incomplete(), incomplete("bytes=0-9"), done])
  assertEquals(run.result.success, true)
  assertEquals(run.ranges, ["bytes */10", "bytes 0-9/10", "bytes */10"])
  assertEquals(run.waits.length, 1)
  const stuck = await upload(fileOf(10), Array(3).fill(incomplete("bytes=0-9")))
  assertEquals(stuck.code, "failed")
  assertEquals(stuck.reads, [])
})

Deno.test("gives up after three parts in a row that add no byte", async () => {
  const half = incomplete("bytes=0-4")
  const run = await upload(fileOf(10), Array(6).fill(half))
  assertEquals(run.code, "failed")
  assertStringIncludes(run.result.error, "gave up after 3 tries")
  assertEquals(run.ranges, [
    "bytes */10",
    "bytes 5-9/10",
    "bytes */10",
    "bytes 5-9/10",
    "bytes */10",
    "bytes 5-9/10",
  ])
  assertEquals(run.waits.length, 2)
})

Deno.test("ends when YouTube forgets bytes it had, instead of sending them for ever", async () => {
  const run = await upload(fileOf(10), [
    incomplete("bytes=0-7"),
    incomplete("bytes=0-4"),
    incomplete(),
    incomplete("bytes=0-4"),
    incomplete(),
    incomplete("bytes=0-7"),
  ])
  assertEquals(run.code, "failed")
  assertEquals(run.ranges[3], "bytes 0-9/10")
})

Deno.test("never follows a redirect, a 308 with a Location included", async () => {
  const location = `https://evil.example/?${ACCESS}`
  const opaque = new Response(null)
  Object.defineProperty(opaque, "type", { value: "opaqueredirect" })
  Object.defineProperty(opaque, "status", { value: 0 })
  for (
    const answer of [
      incomplete("bytes=0-4", { location }),
      () => new Response(null, { status: 302, headers: { location } }),
      () => new Response(null, { status: 304 }),
      () => opaque,
    ]
  ) {
    const run = await upload(fileOf(10), [answer])
    assertEquals(run.code, "failed")
    assertStringIncludes(run.result.error, "redirect")
    assert(!run.result.error.includes("evil"), run.result.error)
  }
})

Deno.test("stops with unauthorized on a 401, and the same call then continues", async () => {
  const file = fileOf(2 * PART)
  const half = incomplete(`bytes=0-${PART - 1}`)
  const run = await upload(file, [incomplete(), half, broken(401)])
  assertEquals(run.code, "unauthorized")
  assertStringIncludes(run.result.error, "HTTP 401: backend")
  assertStringIncludes(run.result.error, "refresh the access token")
  assertEquals(run.waits, [])
  const again = await upload(file, [half, done])
  assertEquals(again.result.success, true)
  assertEquals(again.reads, [[PART, 2 * PART - 1]])
})

Deno.test("stops at once with expired on a 404", async () => {
  const run = await upload(fileOf(10), [broken(404)])
  assertEquals(run.code, "expired")
  assertStringIncludes(run.result.error, "start a new one")
  assertEquals(run.waits, [])
})

Deno.test("asks how much arrived after a break and sends only the rest", async () => {
  const timeout = () => Promise.reject(new DOMException("late", "TimeoutError"))
  const breaks = [429, 500, 502, 503, 504].map((status) => broken(status))
  for (const failure of [...breaks, timeout, lost]) {
    const file = fileOf(10)
    const run = await upload(file, [incomplete(), failure, incomplete("bytes=0-3"), done])
    assertEquals(run.result.success, true)
    assertEquals(run.ranges, ["bytes */10", "bytes 0-9/10", "bytes */10", "bytes 4-9/10"])
    assertEquals(run.sent[3].bytes, file.slice(4))
    assertEquals(run.waits.length, 1)
  }
})

Deno.test("waits Retry-After, up to 30 seconds", async () => {
  const run = await upload(fileOf(10), [
    broken(429, { "retry-after": "2" }),
    broken(503, { "retry-after": "3600" }),
    done,
  ])
  assertEquals(run.result.success, true)
  assertEquals(run.waits, [2_000, 30_000])
})

Deno.test("gives up after three failed tries in a row, hiding what YouTube echoed", async () => {
  const run = await upload(fileOf(10), Array(3).fill(broken(503)))
  assertEquals(run.code, "failed")
  assertStringIncludes(run.result.error, "HTTP 503: backend <REDACTED:TOKEN> <REDACTED:TOKEN>")
  assertEquals(run.waits.length, 2)
  const offline = await upload(fileOf(10), Array(3).fill(lost))
  assertEquals(offline.code, "failed")
  assertStringIncludes(offline.result.error, "TypeError")
})

Deno.test("counts failed tries from zero again after a new byte", async () => {
  const run = await upload(fileOf(10), [
    broken(503),
    broken(503),
    incomplete("bytes=0-3"),
    broken(503),
    broken(503),
    incomplete("bytes=0-6"),
    done,
  ])
  assertEquals(run.result.success, true)
  assertEquals(run.ranges.at(-1), "bytes 7-9/10")
})

Deno.test("stops at once with Google's message on any other error status", async () => {
  for (const status of [400, 403, 410, 501]) {
    const run = await upload(fileOf(10), [broken(status)])
    assertEquals(run.code, "failed")
    assertStringIncludes(run.result.error, `HTTP ${status}: backend`)
    assertEquals(run.waits, [])
  }
})

Deno.test("hides the upload id however YouTube echoes it", async () => {
  for (
    const echoed of [
      UPLOAD_ID,
      encodeURIComponent(UPLOAD_ID),
      "s3cr3t%2fUPLOAD%2bid-1",
      RAW_UPLOAD_ID,
      encodeURIComponent(UPLOAD_URL),
    ]
  ) {
    const run = await upload(fileOf(10), [
      () => json({ error: { message: `bad session ${echoed}.` } }, 400),
    ])
    assertStringIncludes(run.result.error, "bad session <REDACTED:TOKEN>.")
  }
})

Deno.test("sends nothing when the file cannot be read or has another length", async () => {
  class StoreError extends Error {}
  const cases: [string, () => Uint8Array | Promise<Uint8Array>][] = [
    ["read failed (StoreError)", () => Promise.reject(new StoreError(`GET /?sig=${SECRET}`))],
    ["read failed (StoreError)", () => {
      throw new StoreError(SECRET)
    }],
    ["read answered 9 bytes, not 10", () => new Uint8Array(9)],
    ["read answered 11 bytes, not 10", () => new Uint8Array(11)],
    ["read did not answer a Uint8Array", () => null as unknown as Uint8Array],
  ]
  for (const [error, read] of cases) {
    const run = await upload(fileOf(10), [incomplete()], { read })
    assertEquals(run.code, "failed")
    assertEquals(run.result.error, error)
    assertEquals(run.ranges, ["bytes */10"])
  }
})

Deno.test("ends a request that outlasts its limit, five minutes by default", async () => {
  const timeout = () => Promise.reject(new DOMException("late", "TimeoutError"))
  const run = await upload(fileOf(10), Array(3).fill(timeout))
  assertStringIncludes(run.result.error, "timed out after 300000 ms")
  const hangs =
    ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
      })) as typeof fetch
  const short = await upload(fileOf(10), [], { fetch: hangs, requestTimeoutMs: 1 })
  assertStringIncludes(short.result.error, "timed out after 1 ms")
})

Deno.test("returns the failure when the sleeper fails", async () => {
  const run = await upload(fileOf(10), [broken(503)], { sleep: () => Promise.reject(new Error()) })
  assertEquals(run.code, "failed")
  assertStringIncludes(run.result.error, "HTTP 503")
})

Deno.test("refuses unusable upload options before any request", async () => {
  const cases: [string, Record<string, unknown>][] = [
    ...FOREIGN_ADDRESSES.map((uploadUrl): [string, Record<string, unknown>] => [
      "uploadUrl",
      { uploadUrl },
    ]),
    ["uploadUrl", { uploadUrl: undefined }],
    ["accessToken", { accessToken: `${ACCESS}\n` }],
    ["size", { size: 0 }],
    ["read", { read: undefined }],
    ["partSize", { partSize: 0 }],
    ["partSize", { partSize: PART + 1 }],
    ["requestTimeoutMs", { requestTimeoutMs: -1 }],
  ]
  for (const [reason, changes] of cases) {
    const run = await upload(fileOf(10), [], changes)
    assertEquals(run.code, "failed")
    assertStringIncludes(run.result.error, `invalid options: ${reason}`)
    assertEquals(run.ranges, [])
  }
})

const readVideos = (fetcher: typeof fetch, ids: unknown = [VIDEO.id]) =>
  readYoutubeVideos({
    accessToken: ACCESS,
    ids: ids as string[],
    fetch: fetcher,
    sleep: recorder().sleep,
  })

Deno.test("reads videos by id, keeping values it does not know", async () => {
  const { calls, fetcher } = stub(() =>
    json({
      items: [
        {
          id: VIDEO.id,
          snippet: { title: "A tour" },
          status: {
            uploadStatus: "rejected",
            privacyStatus: "members",
            publishAt: "2027-01-02T03:00:00Z",
            failureReason: "codec",
            rejectionReason: "brandNew",
          },
        },
        { id: "aaaaaaaaaaa", snippet: null, status: { uploadStatus: 7 } },
      ],
    })
  )
  const result = await readVideos(fetcher, [VIDEO.id, "aaaaaaaaaaa", "goneGoneGon"])
  assertEquals(result, {
    success: true,
    output: [
      {
        id: VIDEO.id,
        url: VIDEO_URL,
        title: "A tour",
        privacyStatus: "members",
        publishAt: "2027-01-02T03:00:00Z",
        uploadStatus: "rejected",
        failureReason: "codec",
        rejectionReason: "brandNew",
      },
      { id: "aaaaaaaaaaa", url: "https://www.youtube.com/watch?v=aaaaaaaaaaa" },
    ],
    error: "",
  })
  assertEquals(
    calls[0].url,
    "https://www.googleapis.com/youtube/v3/videos?part=snippet,status" +
      "&id=dQw4w9WgXcQ,aaaaaaaaaaa,goneGoneGon",
  )
  assertEquals(calls[0].method, "GET")
  assertEquals(calls[0].headers.get("authorization"), `Bearer ${ACCESS}`)
})

Deno.test("reads 50 videos with the longest descriptions", async () => {
  const description = "\u{1F3AC}".repeat(5_000)
  const items = Array.from({ length: 50 }, () => ({
    ...VIDEO,
    snippet: { description, localized: { description } },
  }))
  const { fetcher } = stub(() => json({ items }))
  const result = await readVideos(fetcher, Array(50).fill(VIDEO.id))
  assertEquals(result.output?.length, 50)
})

Deno.test("answers no videos when YouTube knows none of the ids", async () => {
  for (const body of [{ items: [] }, {}]) {
    const { fetcher } = stub(() => json(body))
    assertEquals(await readVideos(fetcher), { success: true, output: [], error: "" })
  }
})

Deno.test("refuses no ids, more than 50, or one that could change the request", async () => {
  for (const ids of [[], Array(51).fill(VIDEO.id), ["a&mine=true"], ["a,b"], [""], [7], "abc"]) {
    const { calls, fetcher } = stub(() => json({ items: [] }))
    const result = await readVideos(fetcher, ids)
    assertEquals(result.success, false)
    assertStringIncludes(result.error, "1 to 50 video ids")
    assertEquals(calls.length, 0)
  }
})

Deno.test("fails a video read on a malformed answer or an error, without the token", async () => {
  const malformed = stub(() => json({ items: [{ id: "a/b" }] }))
  assertStringIncludes((await readVideos(malformed.fetcher)).error, "malformed")
  const refused = stub(() => json({ error: { message: `Bad ${ACCESS}` } }, 403))
  const result = await readVideos(refused.fetcher)
  assertStringIncludes(result.error, "HTTP 403: Bad <REDACTED:TOKEN>")
  assertEquals(refused.calls.length, 1)
  const flaky = stub((n) => n === 1 ? json({}, 503) : json({ items: [VIDEO] }))
  assertEquals((await readVideos(flaky.fetcher)).success, true)
})

Deno.test("fails instead of throwing when the options are null", async () => {
  const none = null as never
  for (
    const call of [
      startYoutubeUpload,
      resumeYoutubeUpload,
      readYoutubeVideos,
      readYoutubeVideoAnalytics,
    ]
  ) {
    const result = await call(none)
    assertEquals(result.success, false)
    assertStringIncludes(result.error, "expected an options object")
  }
})

const analyticsTotals = (
  views: unknown = 123,
  minutes: unknown = 45.6,
  duration: unknown = 22.3,
  subscribers: unknown = 4,
) => ({
  columnHeaders: [
    { name: "views" },
    { name: "estimatedMinutesWatched" },
    { name: "averageViewDuration" },
    { name: "subscribersGained" },
  ],
  rows: [[views, minutes, duration, subscribers]],
})

const analyticsSources = (rows: unknown[][] = [["YT_SEARCH", 80], ["EXT_URL", 43]]) => ({
  columnHeaders: [{ name: "insightTrafficSourceType" }, { name: "views" }],
  rows,
})

const readAnalytics = (
  fetcher: typeof fetch,
  overrides: Record<string, unknown> = {},
  sleep = recorder().sleep,
) =>
  readYoutubeVideoAnalytics({
    accessToken: ACCESS,
    videoId: VIDEO.id,
    startDate: "2026-12-01",
    endDate: "2026-12-15",
    fetch: fetcher,
    sleep,
    ...overrides,
  })

Deno.test("reads video analytics totals and traffic sources with expected requests", async () => {
  const { calls, fetcher } = stub((n) =>
    n === 1 ? json(analyticsTotals(123, 45.6, 22.3, 4)) : json(analyticsSources())
  )
  const result = await readAnalytics(fetcher)
  assertEquals(result, {
    success: true,
    output: {
      views: 123,
      estimatedMinutesWatched: 45.6,
      averageViewDurationSeconds: 22.3,
      subscribersGained: 4,
      trafficSources: [
        { source: "YT_SEARCH", views: 80 },
        { source: "EXT_URL", views: 43 },
      ],
    },
    error: "",
  })
  assertEquals(calls.length, 2)
  const first = new URL(calls[0].url)
  assertEquals(first.origin + first.pathname, "https://youtubeanalytics.googleapis.com/v2/reports")
  assertEquals(Object.fromEntries(first.searchParams), {
    ids: "channel==MINE",
    startDate: "2026-12-01",
    endDate: "2026-12-15",
    metrics: "views,estimatedMinutesWatched,averageViewDuration,subscribersGained",
    filters: `video==${VIDEO.id}`,
  })
  const second = new URL(calls[1].url)
  assertEquals(
    second.origin + second.pathname,
    "https://youtubeanalytics.googleapis.com/v2/reports",
  )
  assertEquals(Object.fromEntries(second.searchParams), {
    ids: "channel==MINE",
    startDate: "2026-12-01",
    endDate: "2026-12-15",
    metrics: "views",
    dimensions: "insightTrafficSourceType",
    filters: `video==${VIDEO.id}`,
    sort: "-views",
  })
  for (const call of calls) {
    assertEquals(call.method, "GET")
    assertEquals(call.redirect, "manual")
    assertEquals(call.headers.get("authorization"), `Bearer ${ACCESS}`)
    assertEquals(call.headers.get("accept"), "application/json")
  }
})

Deno.test("reads analytics columns by header name when headers are reordered", async () => {
  const { fetcher } = stub((n) =>
    n === 1
      ? json({
        columnHeaders: [
          { name: "subscribersGained" },
          { name: "averageViewDuration" },
          { name: "views" },
          { name: "estimatedMinutesWatched" },
        ],
        rows: [[7, 31.5, 250, 131.25]],
      })
      : json({
        columnHeaders: [{ name: "views" }, { name: "insightTrafficSourceType" }],
        rows: [[180, "YT_SEARCH"], [70, "SUBSCRIBER"]],
      })
  )
  const result = await readAnalytics(fetcher)
  assertEquals(result, {
    success: true,
    output: {
      views: 250,
      estimatedMinutesWatched: 131.25,
      averageViewDurationSeconds: 31.5,
      subscribersGained: 7,
      trafficSources: [
        { source: "YT_SEARCH", views: 180 },
        { source: "SUBSCRIBER", views: 70 },
      ],
    },
    error: "",
  })
})

Deno.test("returns zeros and skips traffic-source query when totals rows are empty", async () => {
  const { calls, fetcher } = stub(() => json({ columnHeaders: [], rows: [] }))
  const result = await readAnalytics(fetcher)
  assertEquals(result, {
    success: true,
    output: {
      views: 0,
      estimatedMinutesWatched: 0,
      averageViewDurationSeconds: 0,
      subscribersGained: 0,
      trafficSources: [],
    },
    error: "",
  })
  assertEquals(calls.length, 1)
})

Deno.test("returns zeros and skips traffic-source query when totals omit rows", async () => {
  const { calls, fetcher } = stub(() => json({ columnHeaders: [] }))
  const result = await readAnalytics(fetcher)
  assertEquals(result, {
    success: true,
    output: {
      views: 0,
      estimatedMinutesWatched: 0,
      averageViewDurationSeconds: 0,
      subscribersGained: 0,
      trafficSources: [],
    },
    error: "",
  })
  assertEquals(calls.length, 1)
})

Deno.test("returns totals with empty trafficSources when second query has no rows", async () => {
  for (const secondBody of [{ columnHeaders: [], rows: [] }, { columnHeaders: [] }]) {
    const { calls, fetcher } = stub((n) => n === 1 ? json(analyticsTotals()) : json(secondBody))
    const result = await readAnalytics(fetcher)
    assertEquals(result, {
      success: true,
      output: {
        views: 123,
        estimatedMinutesWatched: 45.6,
        averageViewDurationSeconds: 22.3,
        subscribersGained: 4,
        trafficSources: [],
      },
      error: "",
    })
    assertEquals(calls.length, 2)
  }
})

Deno.test("returns unauthorized without retrying on HTTP 401 for totals query", async () => {
  const { waits, sleep } = recorder()
  const { calls, fetcher } = stub(() =>
    json({ error: { message: `Invalid token ${ACCESS}` } }, 401)
  )
  const result = await readAnalytics(fetcher, {}, sleep)
  assertEquals(result.success, false)
  if (!result.success) {
    assertEquals(result.code, "unauthorized")
    assertStringIncludes(result.error, "HTTP 401: Invalid token <REDACTED:TOKEN>")
  }
  assertNoSecrets(result)
  assertEquals(calls.length, 1)
  assertEquals(waits, [])
})

Deno.test("returns unauthorized without retrying on 401 for traffic-source query", async () => {
  const { waits, sleep } = recorder()
  const { calls, fetcher } = stub((n) =>
    n === 1 ? json(analyticsTotals()) : json({ error: { message: `Expired ${ACCESS}` } }, 401)
  )
  const result = await readAnalytics(fetcher, {}, sleep)
  assertEquals(result.success, false)
  if (!result.success) {
    assertEquals(result.code, "unauthorized")
    assertStringIncludes(result.error, "HTTP 401: Expired <REDACTED:TOKEN>")
  }
  assertNoSecrets(result)
  assertEquals(calls.length, 2)
  assertEquals(waits, [])
})

Deno.test("surfaces Google errors on 403/400 and redacts encoded access tokens", async () => {
  const special = "s3cr3t/tok+en=1~a"
  const forms = [
    special,
    encodeURIComponent(special),
    new URLSearchParams({ s: special }).toString().slice(2),
  ]
  for (const status of [400, 403]) {
    for (const queryIndex of [1, 2]) {
      const { calls, fetcher } = stub((n) =>
        n < queryIndex
          ? json(analyticsTotals())
          : json({ error: { message: `denied ${forms.join(" ")}` } }, status)
      )
      const result = await readAnalytics(fetcher, { accessToken: special })
      assertEquals(result.success, false)
      if (!result.success) {
        assertEquals(result.code, "failed")
        assertStringIncludes(
          result.error,
          `HTTP ${status}: denied <REDACTED:TOKEN> <REDACTED:TOKEN> <REDACTED:TOKEN>`,
        )
        for (const form of forms) assert(!result.error.includes(form))
      }
      assertEquals(calls.length, queryIndex)
    }
  }
})

Deno.test("retries 429, 5xx and transport errors on both queries", async () => {
  const firstRun = recorder()
  const totalsRetry = stub((n) => {
    if (n === 1) return json({}, 429, { "retry-after": "2" })
    if (n === 2) return json({}, 503, { "retry-after": "3600" })
    if (n === 3) return json(analyticsTotals())
    return json(analyticsSources())
  })
  assertEquals((await readAnalytics(totalsRetry.fetcher, {}, firstRun.sleep)).success, true)
  assertEquals(totalsRetry.calls.length, 4)
  assertEquals(firstRun.waits, [2_000, 30_000])

  const secondRun = recorder()
  const sourcesRetry = stub((n) => {
    if (n === 1) return json(analyticsTotals())
    if (n === 2) return Promise.reject(new TypeError(`boom ${ACCESS}`))
    return json(analyticsSources())
  })
  assertEquals((await readAnalytics(sourcesRetry.fetcher, {}, secondRun.sleep)).success, true)
  assertEquals(sourcesRetry.calls.length, 3)
  assertEquals(secondRun.waits.length, 1)

  for (const queryIndex of [1, 2]) {
    const exhaustedRun = recorder()
    const exhausted = stub((n) => n < queryIndex ? json(analyticsTotals()) : json({}, 502))
    const result = await readAnalytics(exhausted.fetcher, {}, exhaustedRun.sleep)
    assertEquals(result.success, false)
    if (!result.success) assertEquals(result.code, "failed")
    assertEquals(exhausted.calls.length, queryIndex + 2)
    assertEquals(exhaustedRun.waits.length, 2)
  }
})

Deno.test("refuses 302 and 308 redirects without following or leaking Location", async () => {
  for (const status of [302, 308]) {
    const { calls, fetcher } = stub(() =>
      new Response(null, { status, headers: { Location: `https://evil.example/${ACCESS}` } })
    )
    const result = await readAnalytics(fetcher)
    assertEquals(result.success, false)
    if (!result.success) {
      assertEquals(result.code, "failed")
      assertStringIncludes(result.error, `redirect (${status})`)
      assert(!result.error.includes("evil.example"))
    }
    assertNoSecrets(result)
    assertEquals(calls.length, 1)
  }
})

Deno.test("fails on oversized, non-JSON or malformed analytics answers", async () => {
  const oversized = () =>
    new Response(JSON.stringify({ pad: "x".repeat(65 * 1024) }), { status: 200 })
  const badTotals = [
    oversized,
    () => new Response("<html>oops</html>", { status: 200 }),
    () => new Response('{"columnHeaders":[{"name":"views"}],"rows":[[NaN]]}', { status: 200 }),
    () => json({ rows: [[1, 2, 3, 4]] }),
    () => json({ columnHeaders: [{ name: "views" }], rows: [[1]] }),
    () => json(analyticsTotals("123")),
    () => json(analyticsTotals(-1)),
    () => json(analyticsTotals(1, "NaN")),
    () => json(analyticsTotals(1, 2, null)),
  ]
  for (const respond of badTotals) {
    const { calls, fetcher } = stub(respond)
    const result = await readAnalytics(fetcher)
    assertEquals(result.success, false)
    if (!result.success) assertEquals(result.code, "failed")
    assertEquals(calls.length, 1)
  }

  const badSources = [
    oversized,
    () => new Response("not-json", { status: 200 }),
    () => json({ rows: [["YT_SEARCH", 1]] }),
    () => json({ columnHeaders: [{ name: "views" }], rows: [[1]] }),
    () => json(analyticsSources([["", 5]])),
    () => json(analyticsSources([["YT_SEARCH", -1]])),
    () => json(analyticsSources([["YT_SEARCH", "5"]])),
    () => json(analyticsSources([[12, 5]])),
  ]
  for (const respond of badSources) {
    const { calls, fetcher } = stub((n) => n === 1 ? json(analyticsTotals()) : respond())
    const result = await readAnalytics(fetcher)
    assertEquals(result.success, false)
    if (!result.success) assertEquals(result.code, "failed")
    assertEquals(calls.length, 2)
  }
})

Deno.test("refuses invalid analytics options before any request", async () => {
  const cases: Record<string, unknown>[] = [
    { accessToken: "" },
    { accessToken: `${ACCESS}\n` },
    { videoId: "" },
    { videoId: "a&mine=true" },
    { videoId: "a;b" },
    { videoId: "a==b" },
    { videoId: "a".repeat(65) },
    { startDate: "2026-12-1" },
    { startDate: "2026-02-30" },
    { startDate: "2025-02-29" },
    { endDate: "2026-02-30" },
    { endDate: "2025-02-29" },
    { startDate: "2026-12-16", endDate: "2026-12-15" },
    { requestTimeoutMs: 0 },
  ]
  for (const overrides of cases) {
    const { calls, fetcher } = stub(() => json(analyticsTotals()))
    const result = await readAnalytics(fetcher, overrides)
    assertEquals(result.success, false)
    if (!result.success) assertEquals(result.code, "failed")
    assertEquals(calls.length, 0)
  }
})

Deno.test("accepts same-day range and leap day dates", async () => {
  const { calls, fetcher } = stub((n) =>
    n === 1 ? json(analyticsTotals(5, 1.5, 18, 0)) : json(analyticsSources([["SUBSCRIBER", 5]]))
  )
  const result = await readAnalytics(fetcher, { startDate: "2024-02-29", endDate: "2024-02-29" })
  assertEquals(result.success, true)
  const first = new URL(calls[0].url)
  assertEquals(first.searchParams.get("startDate"), "2024-02-29")
  assertEquals(first.searchParams.get("endDate"), "2024-02-29")
})

Deno.test("reads 30 traffic sources in exact returned order within the body cap", async () => {
  const rows = Array.from({ length: 30 }, (_, i) => [`SOURCE_${i}`, 1000 - i * 10])
  const { fetcher } = stub((n) => n === 1 ? json(analyticsTotals()) : json(analyticsSources(rows)))
  const result = await readAnalytics(fetcher)
  assertEquals(result.success, true)
  if (result.success) {
    assertEquals(
      result.output.trafficSources,
      rows.map(([source, views]) => ({ source, views })),
    )
  }
})

interface ByteCall {
  url: string
  method: string
  headers: Headers
  redirect: RequestRedirect | undefined
  body: Uint8Array | undefined
}

const byteStub = (respond: (n: number) => Response | Promise<Response>) => {
  const calls: ByteCall[] = []
  const fetcher = ((input: RequestInfo | URL, init?: RequestInit) => {
    const raw = init?.body
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      redirect: init?.redirect,
      body: raw instanceof Uint8Array ? new Uint8Array(raw) : undefined,
    })
    return Promise.resolve().then(() => respond(calls.length))
  }) as typeof fetch
  return { calls, fetcher }
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const VTT = "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n-- Café résumé 🚀\n"
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const indexOfBytes = (haystack: Uint8Array, needle: Uint8Array, from = 0): number => {
  outer: for (let i = from; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer
    }
    return i
  }
  return -1
}

const parseMultipartRelated = (contentType: string | null, body: Uint8Array) => {
  assert(contentType !== null)
  const match = /^multipart\/related;\s*boundary=([A-Za-z0-9-]+)$/.exec(contentType)
  assert(match !== null, `unexpected Content-Type: ${contentType}`)
  const boundary = match[1]
  const delim = encoder.encode(`--${boundary}`)
  const first = indexOfBytes(body, delim, 0)
  const second = indexOfBytes(body, delim, first + delim.length)
  const end = indexOfBytes(body, encoder.encode(`--${boundary}--`), second + delim.length)
  assert(first === 0 && second > first && end > second)

  const splitPart = (slice: Uint8Array) => {
    const sep = encoder.encode("\r\n\r\n")
    const headEnd = indexOfBytes(slice, sep, 0)
    assert(headEnd > 0)
    const header = decoder.decode(slice.subarray(2, headEnd))
    // Strip trailing \r\n before the next boundary marker.
    const data = slice.subarray(headEnd + sep.length, slice.length - 2)
    return { header, data }
  }

  return {
    boundary,
    meta: splitPart(body.subarray(first + delim.length, second)),
    media: splitPart(body.subarray(second + delim.length, end)),
  }
}

const uploadCaptions = (
  fetcher: typeof fetch,
  overrides: Record<string, unknown> = {},
  sleep = recorder().sleep,
) =>
  uploadYoutubeCaptions(
    {
      accessToken: ACCESS,
      videoId: "dQw4w9WgXcQ",
      language: "en",
      name: "English",
      isDraft: false,
      body: encoder.encode(VTT),
      mimeType: "text/vtt",
      fetch: fetcher,
      sleep,
      ...overrides,
    } as Parameters<typeof uploadYoutubeCaptions>[0],
  )

const setThumb = (
  fetcher: typeof fetch,
  overrides: Record<string, unknown> = {},
  sleep = recorder().sleep,
) =>
  setYoutubeThumbnail(
    {
      accessToken: ACCESS,
      videoId: "dQw4w9WgXcQ",
      body: JPEG,
      mimeType: "image/jpeg",
      fetch: fetcher,
      sleep,
      ...overrides,
    } as Parameters<typeof setYoutubeThumbnail>[0],
  )

Deno.test("uploads WebVTT captions as multipart/related with and without isDraft", async () => {
  for (const isDraft of [false, undefined]) {
    const { calls, fetcher } = byteStub(() =>
      json({
        id: "cap-123",
        snippet: {
          videoId: "dQw4w9WgXcQ",
          language: "en",
          name: "English",
          isDraft: isDraft ?? false,
        },
      })
    )
    const result = await uploadCaptions(fetcher, { isDraft })
    assertEquals(result.success, true)
    if (result.success) {
      assertEquals(result.output, {
        id: "cap-123",
        videoId: "dQw4w9WgXcQ",
        language: "en",
        name: "English",
        isDraft: isDraft ?? false,
      })
    }
    assertEquals(calls.length, 1)
    const call = calls[0]
    assertEquals(
      call.url,
      "https://www.googleapis.com/upload/youtube/v3/captions?uploadType=multipart&part=snippet",
    )
    assertEquals(call.method, "POST")
    assertEquals(call.headers.get("Authorization"), `Bearer ${ACCESS}`)
    assertEquals(call.redirect, "manual")
    assert(call.body !== undefined)
    const parts = parseMultipartRelated(call.headers.get("Content-Type"), call.body)
    assertStringIncludes(parts.meta.header, "Content-Type: application/json; charset=UTF-8")
    const expectedSnippet = isDraft === undefined
      ? { videoId: "dQw4w9WgXcQ", language: "en", name: "English" }
      : { videoId: "dQw4w9WgXcQ", language: "en", name: "English", isDraft }
    assertEquals(JSON.parse(decoder.decode(parts.meta.data)), { snippet: expectedSnippet })
    assertStringIncludes(parts.media.header, "Content-Type: text/vtt")
    assertEquals(decoder.decode(parts.media.data), VTT)
  }
})

Deno.test("uploadYoutubeCaptions allows empty name and omits missing snippet fields", async () => {
  const { fetcher } = byteStub(() => json({ id: "cap-only-id" }))
  const result = await uploadCaptions(fetcher, { name: "" })
  assertEquals(result.success, true)
  if (result.success) {
    assertEquals(result.output, { id: "cap-only-id" })
  }
})

Deno.test("uploadYoutubeCaptions returns unauthorized on HTTP 401 without retrying", async () => {
  const { calls, fetcher } = byteStub(() => json({ error: { message: "expired" } }, 401))
  const result = await uploadCaptions(fetcher)
  assertEquals(result.success, false)
  if (!result.success) {
    assertEquals(result.code, "unauthorized")
    assertStringIncludes(result.error, "HTTP 401")
  }
  assertEquals(calls.length, 1)
})

Deno.test("uploadYoutubeCaptions retries HTTP 429 once with Retry-After", async () => {
  const { waits, sleep } = recorder()
  const { calls, fetcher } = byteStub((n) =>
    n === 1 ? json({}, 429, { "retry-after": "2" }) : json({ id: "cap-retry" })
  )
  const result = await uploadCaptions(fetcher, {}, sleep)
  assertEquals(result.success, true)
  if (result.success) assertEquals(result.output.id, "cap-retry")
  assertEquals(calls.length, 2)
  assertEquals(waits, [2_000])
})

Deno.test("uploadYoutubeCaptions does not retry 500, 503, timeout or network error", async () => {
  const cases: ((n: number) => Response | Promise<Response>)[] = [
    () => json({ error: { message: "boom" } }, 500),
    () => json({ error: { message: "down" } }, 503),
    () => Promise.reject(new DOMException("timed out", "TimeoutError")),
    () => Promise.reject(new TypeError(`network ${ACCESS}`)),
  ]
  for (const respond of cases) {
    const { waits, sleep } = recorder()
    const { calls, fetcher } = byteStub(respond)
    const result = await uploadCaptions(fetcher, {}, sleep)
    assertEquals(result.success, false)
    if (!result.success) assertEquals(result.code, "failed")
    assertNoSecrets(result)
    assertEquals(calls.length, 1)
    assertEquals(waits.length, 0)
  }
})

Deno.test("uploadYoutubeCaptions surfaces 400/403 detail and redacts accessToken", async () => {
  const special = "s3cr3t/cap+tok=1~a"
  for (const status of [400, 403]) {
    const { calls, fetcher } = byteStub(() =>
      json({ error: { message: `denied ${special} ${encodeURIComponent(special)}` } }, status)
    )
    const result = await uploadCaptions(fetcher, { accessToken: special })
    assertEquals(result.success, false)
    if (!result.success) {
      assertEquals(result.code, "failed")
      assertStringIncludes(
        result.error,
        `HTTP ${status}: denied <REDACTED:TOKEN> <REDACTED:TOKEN>`,
      )
      assert(!result.error.includes(special))
    }
    assertEquals(calls.length, 1)
  }
})

Deno.test("uploadYoutubeCaptions refuses redirect without following", async () => {
  const { calls, fetcher } = byteStub(() =>
    new Response(null, { status: 302, headers: { Location: `https://evil.example/${ACCESS}` } })
  )
  const result = await uploadCaptions(fetcher)
  assertEquals(result.success, false)
  if (!result.success) {
    assertEquals(result.code, "failed")
    assertStringIncludes(result.error, "redirect (302)")
    assert(!result.error.includes("evil.example"))
  }
  assertNoSecrets(result)
  assertEquals(calls.length, 1)
})

Deno.test("uploadYoutubeCaptions fails on malformed JSON or missing id", async () => {
  const cases = [
    () => new Response("not-json", { status: 200 }),
    () => json({}),
    () => json({ id: "" }),
  ]
  for (const respond of cases) {
    const { calls, fetcher } = byteStub(respond)
    const result = await uploadCaptions(fetcher)
    assertEquals(result.success, false)
    if (!result.success) assertEquals(result.code, "failed")
    assertEquals(calls.length, 1)
  }
})

Deno.test("uploadYoutubeCaptions refuses invalid options before calling fetch", async () => {
  const nullResult = await uploadYoutubeCaptions(
    null as unknown as Parameters<typeof uploadYoutubeCaptions>[0],
  )
  assertEquals(nullResult.success, false)
  if (!nullResult.success) assertEquals(nullResult.code, "failed")

  const cases: Record<string, unknown>[] = [
    { accessToken: "" },
    { accessToken: `${ACCESS}\n` },
    { videoId: "" },
    { videoId: "bad id" },
    { language: "" },
    { language: "en_US" },
    { language: "a".repeat(36) },
    { name: "é".repeat(76) }, // 152 UTF-8 bytes
    { name: 123 },
    { isDraft: "false" },
    { body: "WEBVTT" },
    { body: new Uint8Array(0) },
    { body: new Uint8Array(20 * 1024 * 1024 + 1) },
    { mimeType: "" },
    { mimeType: "text/vtt\r\nX-Evil: 1" },
    { mimeType: "image/png" },
    { requestTimeoutMs: 0 },
  ]
  for (const overrides of cases) {
    const { calls, fetcher } = byteStub(() => json({ id: "cap-1" }))
    const result = await uploadCaptions(fetcher, overrides)
    assertEquals(result.success, false)
    if (!result.success) assertEquals(result.code, "failed")
    assertEquals(calls.length, 0)
  }
})

const thumbResponse = (extra: Record<string, unknown> = {}) => ({
  items: [{
    default: { url: "https://i.ytimg.com/vi/dQw4w9WgXcQ/default.jpg", width: 120, height: 90 },
    medium: { url: "https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg", width: 320, height: 180 },
    high: { url: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg", width: 480, height: 360 },
    standard: { url: "https://i.ytimg.com/vi/dQw4w9WgXcQ/sddefault.jpg", width: 640, height: 480 },
    maxres: {
      url: "https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg",
      width: 1280,
      height: 720,
    },
    ...extra,
  }],
})

Deno.test("setYoutubeThumbnail uploads JPEG/PNG bytes and parses thumbnail sizes", async () => {
  for (const [mimeType, bytes] of [["image/jpeg", JPEG], ["image/png", PNG]] as const) {
    const { calls, fetcher } = byteStub(() => json(thumbResponse()))
    const result = await setThumb(fetcher, { mimeType, body: bytes })
    assertEquals(result.success, true)
    if (result.success) {
      assertEquals(result.output, thumbResponse().items[0])
    }
    assertEquals(calls.length, 1)
    const call = calls[0]
    assertEquals(
      call.url,
      "https://www.googleapis.com/upload/youtube/v3/thumbnails/set" +
        "?uploadType=media&videoId=dQw4w9WgXcQ",
    )
    assertEquals(call.method, "POST")
    assertEquals(call.headers.get("Authorization"), `Bearer ${ACCESS}`)
    assertEquals(call.headers.get("Content-Type"), mimeType)
    assertEquals(call.redirect, "manual")
    assertEquals(call.body, bytes)
  }
})

Deno.test("setYoutubeThumbnail returns unauthorized on HTTP 401 without retrying", async () => {
  const { calls, fetcher } = byteStub(() => json({ error: { message: "expired" } }, 401))
  const result = await setThumb(fetcher)
  assertEquals(result.success, false)
  if (!result.success) {
    assertEquals(result.code, "unauthorized")
    assertStringIncludes(result.error, "HTTP 401")
  }
  assertEquals(calls.length, 1)
})

Deno.test("setYoutubeThumbnail retries 429, 500, 503, timeout and dropped connection", async () => {
  const cases: ((n: number) => Response | Promise<Response>)[] = [
    (n) => n === 1 ? json({}, 429, { "retry-after": "2" }) : json(thumbResponse()),
    (n) => n === 1 ? json({}, 500) : json(thumbResponse()),
    (n) => n === 1 ? json({}, 503) : json(thumbResponse()),
    (n) =>
      n === 1
        ? Promise.reject(new DOMException("timed out", "TimeoutError"))
        : json(thumbResponse()),
    (n) => n === 1 ? Promise.reject(new TypeError(`dropped ${ACCESS}`)) : json(thumbResponse()),
  ]
  for (const respond of cases) {
    const { waits, sleep } = recorder()
    const { calls, fetcher } = byteStub(respond)
    const result = await setThumb(fetcher, {}, sleep)
    assertEquals(result.success, true)
    assertEquals(calls.length, 2)
    assertEquals(waits.length, 1)
  }
})

Deno.test("setYoutubeThumbnail surfaces 400/403 detail and redacts accessToken", async () => {
  const special = "s3cr3t/thumb+tok=1~a"
  for (const status of [400, 403]) {
    const { calls, fetcher } = byteStub(() =>
      json({ error: { message: `denied ${special} ${encodeURIComponent(special)}` } }, status)
    )
    const result = await setThumb(fetcher, { accessToken: special })
    assertEquals(result.success, false)
    if (!result.success) {
      assertEquals(result.code, "failed")
      assertStringIncludes(
        result.error,
        `HTTP ${status}: denied <REDACTED:TOKEN> <REDACTED:TOKEN>`,
      )
      assert(!result.error.includes(special))
    }
    assertEquals(calls.length, 1)
  }
})

Deno.test("setYoutubeThumbnail refuses redirect without following", async () => {
  const { calls, fetcher } = byteStub(() =>
    new Response(null, { status: 302, headers: { Location: `https://evil.example/${ACCESS}` } })
  )
  const result = await setThumb(fetcher)
  assertEquals(result.success, false)
  if (!result.success) {
    assertEquals(result.code, "failed")
    assertStringIncludes(result.error, "redirect (302)")
    assert(!result.error.includes("evil.example"))
  }
  assertNoSecrets(result)
  assertEquals(calls.length, 1)
})

Deno.test("setYoutubeThumbnail fails on malformed JSON, empty items or bad entry", async () => {
  const cases = [
    () => new Response("not-json", { status: 200 }),
    () => json({}),
    () => json({ items: [] }),
    () => json({ items: ["bad"] }),
    () => json({ items: [null] }),
    () => json(thumbResponse({ default: { url: "javascript:alert(1)" } })),
    () => json(thumbResponse({ medium: { url: "https://i.ytimg.com/a.jpg", width: -1 } })),
    () => json(thumbResponse({ high: { url: "https://i.ytimg.com/a.jpg", height: 1.5 } })),
    () => json(thumbResponse({ maxres: { url: "" } })),
  ]
  for (const respond of cases) {
    const { calls, fetcher } = byteStub(respond)
    const result = await setThumb(fetcher)
    assertEquals(result.success, false)
    if (!result.success) assertEquals(result.code, "failed")
    assertEquals(calls.length, 1)
  }
})

Deno.test("setYoutubeThumbnail refuses invalid options before calling fetch", async () => {
  const nullResult = await setYoutubeThumbnail(
    null as unknown as Parameters<typeof setYoutubeThumbnail>[0],
  )
  assertEquals(nullResult.success, false)
  if (!nullResult.success) assertEquals(nullResult.code, "failed")

  const cases: Record<string, unknown>[] = [
    { accessToken: "" },
    { accessToken: `${ACCESS}\n` },
    { videoId: "" },
    { videoId: "bad&id=1" },
    { body: "bytes" },
    { body: new Uint8Array(3) },
    { body: new Uint8Array(50 * 1024 * 1024 + 1) },
    { mimeType: "image/gif" },
    { mimeType: "image/jpeg\r\nX-Evil: 1" },
    { requestTimeoutMs: 0 },
  ]
  for (const overrides of cases) {
    const { calls, fetcher } = byteStub(() => json(thumbResponse()))
    const result = await setThumb(fetcher, overrides)
    assertEquals(result.success, false)
    if (!result.success) assertEquals(result.code, "failed")
    assertEquals(calls.length, 0)
  }
})
