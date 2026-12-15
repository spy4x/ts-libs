import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert"
import {
  exchangeYoutubeCode,
  readYoutubeChannel,
  refreshYoutubeAccessToken,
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
