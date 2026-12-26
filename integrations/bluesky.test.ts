import { assert, assertEquals, assertStringIncludes } from "@std/assert"
import {
  type BlueskyBlob,
  type BlueskySession,
  createBlueskySession,
  findBlueskyPostByLink,
  postBlueskyLink,
  readBlueskyPostResults,
  resolveBlueskyHandle,
  uploadBlueskyBlob,
} from "./bluesky.ts"

const PASSWORD = "abcd-efgh-ijkl-mnop"
const JWT = "eyJ.s3cr3t-ACCESS.jwt"
const DID = "did:plc:abc123"
const LINK = "https://example.com/blog/hello"
const POST_URI = `at://${DID}/app.bsky.feed.post/3kq2rkey`
const SESSION: BlueskySession = {
  service: "https://pds.example.com",
  did: DID,
  handle: "seed.example.com",
  accessJwt: JWT,
}

interface Call {
  url: string
  method: string
  headers: Headers
  redirect: RequestRedirect | undefined
  body: unknown
}

/** A fetch stub that records every call and answers the n-th call with `respond(n, url)`. */
const stub = (respond: (n: number, url: string) => Response | Promise<Response>) => {
  const calls: Call[] = []
  const fetcher = ((input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      redirect: init?.redirect,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
    })
    return Promise.resolve(respond(calls.length, String(input)))
  }) as typeof fetch
  return { calls, fetcher }
}

const recorder = () => {
  const waits: number[] = []
  return { waits, sleep: (ms: number) => (waits.push(ms), Promise.resolve()) }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })

const created = () => json({ uri: POST_URI, cid: "bafyrei-cid" })

const CARD = { uri: LINK, title: "Hello", description: "An intro" }
const CREATED_AT = "2026-11-06T10:00:00.000Z"

Deno.test("signs in with the app password and answers did, handle and token", async () => {
  const { calls, fetcher } = stub(() =>
    json({ did: DID, handle: "seed.example.com", accessJwt: JWT, refreshJwt: "r" })
  )
  const result = await createBlueskySession({
    identifier: "seed.example.com",
    appPassword: PASSWORD,
    fetch: fetcher,
  })
  assertEquals(result, {
    success: true,
    output: {
      service: "https://bsky.social",
      did: DID,
      handle: "seed.example.com",
      accessJwt: JWT,
    },
    error: "",
  })
  assertEquals(calls[0].url, "https://bsky.social/xrpc/com.atproto.server.createSession")
  assertEquals(calls[0].method, "POST")
  assertEquals(calls[0].redirect, "manual")
  assertEquals(calls[0].body, { identifier: "seed.example.com", password: PASSWORD })
})

Deno.test("keeps the app password out of a sign-in error", async () => {
  const { fetcher } = stub(() =>
    json({ error: "AuthenticationRequired", message: `Invalid password ${PASSWORD}` }, 401)
  )
  const result = await createBlueskySession({
    identifier: "seed.example.com",
    appPassword: PASSWORD,
    fetch: fetcher,
  })
  assertEquals(result.success, false)
  assertStringIncludes(result.error, "HTTP 401: AuthenticationRequired: Invalid password")
  assert(!result.error.includes(PASSWORD))
})

Deno.test("fails a sign-in answer without a token", async () => {
  const { fetcher } = stub(() => json({ did: DID, handle: "seed.example.com" }))
  const result = await createBlueskySession({
    identifier: "seed.example.com",
    appPassword: PASSWORD,
    fetch: fetcher,
  })
  assertEquals(result.error, "bluesky sign-in answer has no did and token")
})

Deno.test("posts a link card with a facet at UTF-8 byte offsets in non-ASCII text", async () => {
  const { calls, fetcher } = stub(created)
  const text = `Привет 👋 — читайте: ${LINK}`
  const result = await postBlueskyLink({
    session: SESSION,
    text,
    link: CARD,
    langs: ["ru"],
    createdAt: CREATED_AT,
    fetch: fetcher,
  })
  assertEquals(result, {
    success: true,
    output: {
      uri: POST_URI,
      cid: "bafyrei-cid",
      url: `https://bsky.app/profile/${DID}/post/3kq2rkey`,
    },
    error: "",
  })
  assertEquals(calls[0].url, "https://pds.example.com/xrpc/com.atproto.repo.createRecord")
  assertEquals(calls[0].headers.get("authorization"), `Bearer ${JWT}`)
  assertEquals(calls[0].redirect, "manual")
  assertEquals(calls[0].body, {
    repo: DID,
    collection: "app.bsky.feed.post",
    record: {
      $type: "app.bsky.feed.post",
      text,
      createdAt: CREATED_AT,
      langs: ["ru"],
      facets: [{
        index: { byteStart: 38, byteEnd: 68 },
        features: [{ $type: "app.bsky.richtext.facet#link", uri: LINK }],
      }],
      embed: {
        $type: "app.bsky.embed.external",
        external: { uri: LINK, title: "Hello", description: "An intro" },
      },
    },
  })
})

Deno.test("adds no facet when the link is not in the text, and puts the thumb on the card", async () => {
  const { calls, fetcher } = stub(created)
  const thumb: BlueskyBlob = {
    $type: "blob",
    ref: { $link: "bafkrei-img" },
    mimeType: "image/png",
    size: 1200,
  }
  await postBlueskyLink({
    session: SESSION,
    text: "A new post",
    link: { ...CARD, thumbBlob: thumb },
    createdAt: CREATED_AT,
    fetch: fetcher,
  })
  const record = (calls[0].body as { record: Record<string, unknown> }).record
  assertEquals("facets" in record, false)
  assertEquals("langs" in record, false)
  assertEquals((record.embed as { external: { thumb: unknown } }).external.thumb, thumb)
})

Deno.test("puts the facet on the whole link, not on a longer URL that starts with it", async () => {
  const { calls, fetcher } = stub(created)
  const text = `See ${LINK}-world and ${LINK}.`
  await postBlueskyLink({
    session: SESSION,
    text,
    link: CARD,
    createdAt: CREATED_AT,
    fetch: fetcher,
  })
  const record = (calls[0].body as { record: { facets: { index: unknown }[] } }).record
  const byteStart = text.lastIndexOf(LINK)
  assertEquals(record.facets[0].index, { byteStart, byteEnd: byteStart + LINK.length })
})

Deno.test("adds no facet when the link is the tail of a longer URL", async () => {
  const { calls, fetcher } = stub(created)
  await postBlueskyLink({
    session: SESSION,
    text: `See https://evil.example/r?to=${LINK}`,
    link: CARD,
    createdAt: CREATED_AT,
    fetch: fetcher,
  })
  assertEquals("facets" in (calls[0].body as { record: object }).record, false)
})

/** The facets of a post whose text is `text`. */
const facetsOf = async (text: string) => {
  const { calls, fetcher } = stub(created)
  await postBlueskyLink({
    session: SESSION,
    text,
    link: CARD,
    createdAt: CREATED_AT,
    fetch: fetcher,
  })
  return (calls[0].body as { record: { facets?: { index: unknown; features?: unknown }[] } })
    .record.facets
}

for (const after of [">", "…", "🎉", "!🎉"]) {
  Deno.test(`puts the facet on a link followed by ${JSON.stringify(after)}`, async () => {
    assertEquals(await facetsOf(`See ${LINK}${after} now`), [{
      index: { byteStart: 4, byteEnd: 4 + LINK.length },
      features: [{ $type: "app.bsky.richtext.facet#link", uri: LINK }],
    }])
  })
}

for (const opener of ["(", `"`, "'"]) {
  Deno.test(`adds no facet when the link follows ${opener} inside a longer URL`, async () => {
    assertEquals(await facetsOf(`See https://evil.example/r?to=${opener}${LINK}`), undefined)
  })
}

Deno.test("puts the facet on a link in brackets after a space", async () => {
  const facets = await facetsOf(`See (${LINK}) now`)
  assertEquals(facets?.[0].index, { byteStart: 5, byteEnd: 5 + LINK.length })
})

for (const before of ["見て(", "docs:(", "see (["]) {
  Deno.test(`puts the facet on a link right after ${JSON.stringify(before)}`, async () => {
    const facets = await facetsOf(`${before}${LINK}) now`)
    const byteStart = new TextEncoder().encode(before).byteLength
    assertEquals(facets?.[0].index, { byteStart, byteEnd: byteStart + LINK.length })
  })
}

Deno.test("adds no facet when the link follows ( glued to a longer URL", async () => {
  assertEquals(await facetsOf(`See https://evil.example/a(${LINK}`), undefined)
  assertEquals(await facetsOf(`See https://evil.example/a:(${LINK}`), undefined)
})

Deno.test("adds no facet when the link appears only inside a longer URL", async () => {
  const { calls, fetcher } = stub(created)
  await postBlueskyLink({
    session: SESSION,
    text: `See ${LINK}/part-2`,
    link: CARD,
    createdAt: CREATED_AT,
    fetch: fetcher,
  })
  assertEquals("facets" in (calls[0].body as { record: object }).record, false)
})

Deno.test("retries a sign-in after a 5xx, since a second session is harmless", async () => {
  const { calls, fetcher } = stub((n) =>
    n === 1 ? json({ error: "InternalServerError" }, 502) : json({
      did: DID,
      handle: "seed.example.com",
      accessJwt: JWT,
    })
  )
  const result = await createBlueskySession({
    identifier: "seed.example.com",
    appPassword: PASSWORD,
    fetch: fetcher,
    sleep: recorder().sleep,
  })
  assertEquals(result.success, true)
  assertEquals(calls.length, 2)
})

Deno.test("does not post again after an unreadable 2xx answer, and says the post may exist", async () => {
  const { calls, fetcher } = stub(() => new Response("<html>ok</html>", { status: 200 }))
  const result = await postBlueskyLink({
    session: SESSION,
    text: "Hi",
    link: CARD,
    fetch: fetcher,
    sleep: recorder().sleep,
  })
  assertEquals(calls.length, 1)
  assertStringIncludes(result.error, "bluesky answer unreadable (not JSON)")
  assertStringIncludes(result.error, "the post may exist")
})

Deno.test("an uploaded file and a link picture keep only a blob's documented fields", async () => {
  const blob = {
    $type: "blob",
    ref: { $link: "bafkrei-x" },
    mimeType: "image/png",
    size: 1,
  } as const
  const extra = JSON.parse(`{"debug":"${JWT}","constructor":"${JWT}","__proto__":"${JWT}"}`)
  const padded: BlueskyBlob = { ...extra, ...blob, ref: { ...extra, ...blob.ref } }
  const uploaded = await uploadBlueskyBlob({
    session: SESSION,
    data: new Uint8Array([1]),
    mimeType: "image/png",
    fetch: stub(() => json({ blob: padded })).fetcher,
  })
  const { calls, fetcher } = stub(created)
  const link = { ...CARD, thumbBlob: padded }
  await postBlueskyLink({ session: SESSION, text: "Hi", link, fetch: fetcher })
  const { record } = calls[0].body as { record: { embed: { external: { thumb: unknown } } } }
  assertEquals([uploaded.output, record.embed.external.thumb], [blob, blob])
})

Deno.test("keeps the access token out of an upload error", async () => {
  const { fetcher } = stub(() => json({ error: "ExpiredToken", message: `bad ${JWT}` }, 400))
  const result = await uploadBlueskyBlob({
    session: SESSION,
    data: new Uint8Array([1]),
    mimeType: "image/png",
    fetch: fetcher,
  })
  assertStringIncludes(result.error, "HTTP 400: ExpiredToken: bad <REDACTED:TOKEN>")
  assert(!result.error.includes(JWT))
})

Deno.test("accepts 300 graphemes and refuses 301, counting a combined letter as one", async () => {
  const { calls, fetcher } = stub(created)
  const letter = "é" // two code points, one grapheme
  const ok = await postBlueskyLink({
    session: SESSION,
    text: letter.repeat(300),
    link: CARD,
    fetch: fetcher,
  })
  assertEquals(ok.success, true)
  const tooLong = await postBlueskyLink({
    session: SESSION,
    text: letter.repeat(301),
    link: CARD,
    fetch: fetcher,
  })
  assertStringIncludes(tooLong.error, "over 300 graphemes")
  assertEquals(calls.length, 1)
})

Deno.test("does not post again after a 5xx, and says the post may exist", async () => {
  const { calls, fetcher } = stub(() => json({ error: "InternalServerError" }, 502))
  const result = await postBlueskyLink({
    session: SESSION,
    text: "Hi",
    link: CARD,
    fetch: fetcher,
    sleep: recorder().sleep,
  })
  assertEquals(calls.length, 1)
  assertStringIncludes(result.error, "the post may exist, look it up before posting again")
})

Deno.test("does not post again after a timeout", async () => {
  let n = 0
  const fetcher =
    (() => (n++, Promise.reject(new DOMException("t", "TimeoutError")))) as typeof fetch
  const result = await postBlueskyLink({
    session: SESSION,
    text: "Hi",
    link: CARD,
    fetch: fetcher,
    sleep: recorder().sleep,
  })
  assertEquals(n, 1)
  assertStringIncludes(result.error, "may exist")
})

Deno.test("waits the Retry-After of a 429 before posting again", async () => {
  const { calls, fetcher } = stub((n) =>
    n === 1 ? json({ error: "RateLimitExceeded" }, 429, { "Retry-After": "2" }) : created()
  )
  const { waits, sleep } = recorder()
  const result = await postBlueskyLink({
    session: SESSION,
    text: "Hi",
    link: CARD,
    fetch: fetcher,
    sleep,
  })
  assertEquals(result.success, true)
  assertEquals(calls.length, 2)
  assertEquals(waits, [2000])
})

Deno.test("keeps the access token out of a post error", async () => {
  const { fetcher } = stub(() => json({ error: "ExpiredToken", message: `bad ${JWT}` }, 400))
  const result = await postBlueskyLink({ session: SESSION, text: "Hi", link: CARD, fetch: fetcher })
  assertStringIncludes(result.error, "HTTP 400: ExpiredToken")
  assertStringIncludes(result.error, "<REDACTED:TOKEN>")
  assert(!result.error.includes(JWT))
})

Deno.test("refuses a redirect instead of following it", async () => {
  const { calls, fetcher } = stub(() =>
    new Response(null, { status: 302, headers: { location: "https://evil.example.net/" } })
  )
  const result = await postBlueskyLink({ session: SESSION, text: "Hi", link: CARD, fetch: fetcher })
  assertEquals(calls.length, 1)
  assertStringIncludes(result.error, "redirect (302)")
})

Deno.test("fails an answer without an at:// post uri", async () => {
  const { fetcher } = stub(() => json({ uri: "https://bsky.app/x", cid: "c" }))
  const result = await postBlueskyLink({ session: SESSION, text: "Hi", link: CARD, fetch: fetcher })
  assertStringIncludes(result.error, "no post uri and cid; the post may exist")
})

Deno.test("refuses a session whose service is not https, without a request", async () => {
  const { calls, fetcher } = stub(created)
  const result = await postBlueskyLink({
    session: { ...SESSION, service: "http://pds.example.com" },
    text: "Hi",
    link: CARD,
    fetch: fetcher,
  })
  assertStringIncludes(result.error, "session.service must be an https origin")
  assertEquals(calls.length, 0)
})

Deno.test("uploads a card image with its type and answers the blob", async () => {
  const blob: BlueskyBlob = {
    $type: "blob",
    ref: { $link: "bafkrei-img" },
    mimeType: "image/png",
    size: 3,
  }
  const { calls, fetcher } = stub(() => json({ blob }))
  const data = new Uint8Array([1, 2, 3])
  const result = await uploadBlueskyBlob({
    session: SESSION,
    data,
    mimeType: "image/png",
    fetch: fetcher,
  })
  assertEquals(result, { success: true, output: blob, error: "" })
  assertEquals(calls[0].url, "https://pds.example.com/xrpc/com.atproto.repo.uploadBlob")
  assertEquals(calls[0].headers.get("content-type"), "image/png")
  assertEquals(calls[0].headers.get("authorization"), `Bearer ${JWT}`)
  assertEquals(calls[0].body, data)
})

/** A feed item as `getAuthorFeed` answers it. */
const item = (rkey: string, record: unknown, author = DID) => ({
  post: {
    uri: `at://${author}/app.bsky.feed.post/${rkey}`,
    cid: `cid-${rkey}`,
    author: { did: author, handle: author === DID ? "seed.example.com" : "other.example.com" },
    record,
  },
})
const plain = { $type: "app.bsky.feed.post", text: "hi" }
const carded = (uri: string) => ({
  ...plain,
  embed: { $type: "app.bsky.embed.external", external: { uri, title: "", description: "" } },
})

Deno.test("finds the author's post by its card on a later page, without a token", async () => {
  const { calls, fetcher } = stub((n) =>
    n === 1
      ? json({
        cursor: "c1",
        feed: [item("a", plain), item("b", carded("https://other.example/"))],
      })
      : json({ feed: [item("c", carded(LINK))] })
  )
  const result = await findBlueskyPostByLink({ actor: DID, uri: LINK, fetch: fetcher })
  assertEquals(result, {
    success: true,
    output: {
      uri: `at://${DID}/app.bsky.feed.post/c`,
      cid: "cid-c",
      url: `https://bsky.app/profile/${DID}/post/c`,
    },
    error: "",
  })
  assertEquals(
    calls.map((call) => call.url),
    [
      `https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=${
        encodeURIComponent(DID)
      }&limit=100`,
      `https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=${
        encodeURIComponent(DID)
      }&limit=100&cursor=c1`,
    ],
  )
  assertEquals(calls[0].headers.get("authorization"), null)
})

Deno.test("finds a post by its link facet", async () => {
  const record = {
    ...plain,
    facets: [{
      index: { byteStart: 0, byteEnd: 5 },
      features: [{ $type: "app.bsky.richtext.facet#link", uri: LINK }],
    }],
  }
  const { fetcher } = stub(() => json({ feed: [item("f", record)] }))
  const result = await findBlueskyPostByLink({ actor: DID, uri: LINK, fetch: fetcher })
  assertEquals(result.output?.cid, "cid-f")
})

Deno.test("skips another author's post that the actor reposted", async () => {
  const { fetcher } = stub(() => json({ feed: [item("r", carded(LINK), "did:plc:other")] }))
  const result = await findBlueskyPostByLink({ actor: DID, uri: LINK, fetch: fetcher })
  assertEquals(result, { success: true, output: null, error: "" })
})

Deno.test("stops after maxPages and answers not found", async () => {
  const { calls, fetcher } = stub(() => json({ cursor: "next", feed: [item("a", plain)] }))
  const result = await findBlueskyPostByLink({ actor: DID, uri: LINK, maxPages: 2, fetch: fetcher })
  assertEquals(result, { success: true, output: null, error: "" })
  assertEquals(calls.length, 2)
})

Deno.test("keeps paging past an empty feed page when a cursor is present", async () => {
  const { calls, fetcher } = stub((n) =>
    n === 1 ? json({ cursor: "c1", feed: [] }) : json({ feed: [item("c", carded(LINK))] })
  )
  const result = await findBlueskyPostByLink({ actor: DID, uri: LINK, fetch: fetcher })
  assertEquals(result, {
    success: true,
    output: {
      uri: `at://${DID}/app.bsky.feed.post/c`,
      cid: "cid-c",
      url: `https://bsky.app/profile/${DID}/post/c`,
    },
    error: "",
  })
  assertEquals(calls.length, 2)
  assertEquals(
    calls[1].url,
    `https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=${
      encodeURIComponent(DID)
    }&limit=100&cursor=c1`,
  )
})

Deno.test("stops on an empty feed page when cursor is absent or empty", async () => {
  const absent = stub(() => json({ feed: [] }))
  assertEquals(await findBlueskyPostByLink({ actor: DID, uri: LINK, fetch: absent.fetcher }), {
    success: true,
    output: null,
    error: "",
  })
  assertEquals(absent.calls.length, 1)

  const empty = stub(() => json({ cursor: "", feed: [] }))
  assertEquals(await findBlueskyPostByLink({ actor: DID, uri: LINK, fetch: empty.fetcher }), {
    success: true,
    output: null,
    error: "",
  })
  assertEquals(empty.calls.length, 1)
})

Deno.test("stops after maxPages of empty feed pages with cursors", async () => {
  const { calls, fetcher } = stub(() => json({ cursor: "next", feed: [] }))
  const result = await findBlueskyPostByLink({ actor: DID, uri: LINK, maxPages: 2, fetch: fetcher })
  assertEquals(result, { success: true, output: null, error: "" })
  assertEquals(calls.length, 2)
})

Deno.test("fails the lookup on a malformed page rather than answering not found", async () => {
  const { fetcher } = stub(() => json({ feed: [{ post: { uri: 1 } }] }))
  const result = await findBlueskyPostByLink({ actor: DID, uri: LINK, fetch: fetcher })
  assertEquals(result, { success: false, output: null, error: "bluesky feed page 1 is malformed" })
})

Deno.test("reads likes as reactions and replies as comments, keeping reposts and quotes", async () => {
  const { calls, fetcher } = stub(() =>
    json({
      posts: [{ uri: POST_URI, likeCount: 9, replyCount: 4, repostCount: 2, quoteCount: 1 }],
    })
  )
  const result = await readBlueskyPostResults({ uri: POST_URI, fetch: fetcher })
  assertEquals(result, {
    success: true,
    output: { views: null, reactions: 9, comments: 4, score: null, reposts: 2, quotes: 1 },
    error: "",
  })
  assertEquals(
    calls[0].url,
    `https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts?uris=${encodeURIComponent(POST_URI)}`,
  )
  assertEquals(calls[0].headers.get("authorization"), null)
})

Deno.test("fails the results of a post the AppView no longer has", async () => {
  const { fetcher } = stub(() => json({ posts: [] }))
  const result = await readBlueskyPostResults({ uri: POST_URI, fetch: fetcher })
  assertStringIncludes(result.error, "not found")
})

Deno.test("retries a 5xx on a read", async () => {
  const { calls, fetcher } = stub((n) =>
    n === 1 ? json({}, 503) : json({ posts: [{ uri: POST_URI, likeCount: 1 }] })
  )
  const result = await readBlueskyPostResults({
    uri: POST_URI,
    fetch: fetcher,
    sleep: recorder().sleep,
  })
  assertEquals(result.output?.reactions, 1)
  assertEquals(calls.length, 2)
})

const HANDLE_URI = "at://Seed.Example.com/app.bsky.feed.post/3kq2rkey"
const RESOLVE_URL =
  "https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=seed.example.com"
const GET_POSTS_URL = `https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts?uris=${
  encodeURIComponent(POST_URI)
}`

Deno.test("reads the same numbers for a post addressed by handle as by DID", async () => {
  const posts = json({ posts: [{ uri: POST_URI, likeCount: 9, replyCount: 4 }] })
  const byDid = stub(() => posts.clone())
  const byHandle = stub((_, url) =>
    url.includes("resolveHandle") ? json({ did: DID }) : posts.clone()
  )
  const fromDid = await readBlueskyPostResults({ uri: POST_URI, fetch: byDid.fetcher })
  const fromHandle = await readBlueskyPostResults({ uri: HANDLE_URI, fetch: byHandle.fetcher })
  assertEquals(fromHandle, fromDid)
  assertEquals(fromHandle.output?.reactions, 9)
  assertEquals(byDid.calls.map((call) => call.url), [GET_POSTS_URL])
  assertEquals(byHandle.calls.map((call) => call.url), [RESOLVE_URL, GET_POSTS_URL])
  assertEquals(byHandle.calls[0].headers.get("authorization"), null)
})

Deno.test("fails the read without asking for posts when the handle does not resolve", async () => {
  const { calls, fetcher } = stub(() =>
    json({ error: "InvalidRequest", message: "Unable to resolve handle" }, 400)
  )
  const result = await readBlueskyPostResults({ uri: HANDLE_URI, fetch: fetcher })
  assertEquals(result.success, false)
  assertStringIncludes(result.error, "bluesky handle seed.example.com did not resolve")
  assertStringIncludes(result.error, "400")
  assertEquals(calls.map((call) => call.url), [RESOLVE_URL])
})

Deno.test("fails the read when the handle answer has no valid DID", async () => {
  const { calls, fetcher } = stub(() => json({ did: "not-a-did" }))
  const result = await readBlueskyPostResults({ uri: HANDLE_URI, fetch: fetcher })
  assertEquals(result, {
    success: false,
    output: null,
    error: "bluesky answer for seed.example.com has no did",
  })
  assertEquals(calls.length, 1)
})

Deno.test("refuses an address with an invalid handle, without a request", async () => {
  const { calls, fetcher } = stub(() => json({ did: DID }))
  const result = await readBlueskyPostResults({
    uri: "at://bad_handle!/app.bsky.feed.post/3kq2rkey",
    fetch: fetcher,
  })
  assertEquals(result.error, "invalid options: uri must be an at:// post address")
  const direct = await resolveBlueskyHandle({ handle: "bad handle", fetch: fetcher })
  assertStringIncludes(direct.error, "invalid options: handle")
  assertEquals(calls.length, 0)
})

Deno.test("resolves a handle to its DID in lower case, without a token", async () => {
  const { calls, fetcher } = stub(() => json({ did: DID }))
  const result = await resolveBlueskyHandle({ handle: "Seed.Example.com", fetch: fetcher })
  assertEquals(result, { success: true, output: DID, error: "" })
  assertEquals(calls.map((call) => call.url), [RESOLVE_URL])
  assertEquals(calls[0].headers.get("authorization"), null)
})

/** Runs `body` with `globalThis.fetch` replaced by `fetcher`, then puts the original back. */
const withGlobalFetch = async (fetcher: typeof fetch, body: () => Promise<void>) => {
  const original = globalThis.fetch
  globalThis.fetch = fetcher
  try {
    await body()
  } finally {
    globalThis.fetch = original
  }
}

Deno.test("refuses a private host without a caller's fetch, and sends nothing", async () => {
  const { calls, fetcher } = stub(() => json({}))
  const data = new Uint8Array([1])
  const link = { uri: LINK, title: "Hello", description: "A post" }
  await withGlobalFetch(fetcher, async () => {
    for (const host of ["https://127.0.0.1", "https://10.0.0.7", "https://[::1]"]) {
      const session = { ...SESSION, service: host }
      const signIn = await createBlueskySession({
        service: host,
        identifier: "seed.example.com",
        appPassword: PASSWORD,
      })
      assertEquals(signIn.error, "invalid options: service must be a public address", host)
      const upload = await uploadBlueskyBlob({ session, data, mimeType: "image/png" })
      assertEquals(upload.error, "invalid options: session.service must be a public address", host)
      const post = await postBlueskyLink({ session, text: "New post", link })
      assertEquals(post.error, "invalid options: session.service must be a public address", host)
      const find = await findBlueskyPostByLink({ appView: host, actor: DID, uri: LINK })
      assertEquals(find.error, "invalid options: appView must be a public address", host)
      const handle = await resolveBlueskyHandle({ appView: host, handle: "seed.example.com" })
      assertEquals(handle.error, "invalid options: appView must be a public address", host)
      const read = await readBlueskyPostResults({ appView: host, uri: POST_URI })
      assertEquals(read.error, "invalid options: appView must be a public address", host)
    }
  })
  assertEquals(calls.length, 0)
})

Deno.test("reports an invalid post before it checks the host", async () => {
  const { calls, fetcher } = stub(() => json({}))
  await withGlobalFetch(fetcher, async () => {
    const post = await postBlueskyLink({
      session: { ...SESSION, service: "https://127.0.0.1" },
      text: "",
      link: { uri: LINK, title: "Hello", description: "A post" },
    })
    assertEquals(post.error, "invalid post: text must be a non-empty string")
  })
  assertEquals(calls.length, 0)
})

Deno.test("signs in and reads on public hosts through the global fetch by default", async () => {
  const { calls, fetcher } = stub((_, url) =>
    url.includes("createSession")
      ? json({ did: DID, handle: "seed.example.com", accessJwt: JWT })
      : json({ did: DID })
  )
  await withGlobalFetch(fetcher, async () => {
    const signIn = await createBlueskySession({
      service: "https://1.1.1.1",
      identifier: "seed.example.com",
      appPassword: PASSWORD,
    })
    assertEquals(signIn.output?.service, "https://1.1.1.1")
    const handle = await resolveBlueskyHandle({
      appView: "https://8.8.8.8",
      handle: "seed.example.com",
    })
    assertEquals(handle.output, DID)
  })
  assertEquals(calls.map((call) => call.url), [
    "https://1.1.1.1/xrpc/com.atproto.server.createSession",
    "https://8.8.8.8/xrpc/com.atproto.identity.resolveHandle?handle=seed.example.com",
  ])
})
