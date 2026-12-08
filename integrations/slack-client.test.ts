import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert"
import { SlackClient, slackInstallUrl } from "./slack-client.ts"

const TOKEN = "xoxb-s3cr3t-BOT-token"
const CLIENT_SECRET = "s3cr3t-CLIENT-secret"
const CODE = "s3cr3t-AUTH-code"
const REDIRECT = "https://issues.example.com/slack/oauth"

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
  const fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      redirect: init?.redirect,
      body: typeof init?.body === "string" ? init.body : undefined,
    })
    return Promise.resolve(respond(calls.length))
  }) as typeof globalThis.fetch
  return { calls, fetch }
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

// https://docs.slack.dev/reference/methods/oauth.v2.access, the first success example
const OAUTH_SUCCESS = {
  ok: true as const,
  access_token: "xoxb-example-installed-bot-token",
  token_type: "bot" as const,
  scope: "commands,incoming-webhook",
  bot_user_id: "U0KRQLJ9H",
  app_id: "A0KRD7HC3",
  team: { name: "Slack Softball Team", id: "T9TK3CUKW" },
  enterprise: { name: "slack-sports", id: "E12345678" },
  authed_user: { id: "U1234", scope: "chat:write", access_token: "xoxp-1234", token_type: "user" },
}

// The same page's "Sign in with Slack" example: a user token only, no bot.
const SIGN_IN_ONLY = {
  ok: true as const,
  app_id: "A0118NQPZZC",
  authed_user: {
    id: "U065VRX1T0",
    scope: "identity.basic,identity.email,identity.avatar,identity.team",
    access_token: "xoxp-yoda-yoda-yoda",
    token_type: "user",
  },
  team: { id: "T024BE7LD" },
  enterprise: null,
  is_enterprise_install: false,
}

// https://docs.slack.dev/reference/methods/chat.postMessage, the success example
const POSTED = {
  ok: true as const,
  channel: "C123ABC456",
  ts: "1503435956.000247",
  message: {
    text: "Here's a message for you",
    username: "ecto1",
    bot_id: "B123ABC456",
    type: "message",
    subtype: "bot_message",
    ts: "1503435956.000247",
  },
}

const exchange = (fetch: typeof globalThis.fetch, extra: Record<string, unknown> = {}) =>
  SlackClient.oauthV2Access({
    clientId: "2141029472.691202649728",
    clientSecret: CLIENT_SECRET,
    code: CODE,
    redirectUri: REDIRECT,
    fetch,
    ...recorder(),
    ...extra,
  })

Deno.test("builds the install address with comma-separated bot and user scopes", () => {
  const url = new URL(slackInstallUrl({
    clientId: "2141029472.691202649728",
    scopes: ["chat:write", "channels:read"],
    userScopes: ["search:read"],
    redirectUri: REDIRECT,
    state: "state-1",
  }))
  assertEquals(url.origin + url.pathname, "https://slack.com/oauth/v2/authorize")
  assertEquals(Object.fromEntries(url.searchParams), {
    client_id: "2141029472.691202649728",
    scope: "chat:write,channels:read",
    user_scope: "search:read",
    redirect_uri: REDIRECT,
    state: "state-1",
  })
  const botOnly = new URL(slackInstallUrl({
    clientId: "c",
    scopes: ["chat:write"],
    redirectUri: REDIRECT,
    state: "s",
  }))
  assertEquals(botOnly.searchParams.has("user_scope"), false)
})

Deno.test("throws on an install address without state, with an http redirect or bad scopes", () => {
  const base = { clientId: "c", scopes: ["chat:write"], redirectUri: REDIRECT, state: "s" }
  for (
    const options of [
      { ...base, state: "" },
      { ...base, clientId: "has space" },
      { ...base, redirectUri: "http://issues.example.com/slack/oauth" },
      { ...base, redirectUri: "not a url" },
      { ...base, scopes: [] },
      { ...base, scopes: ["chat:write,admin"] },
      { ...base, userScopes: ["bad scope"] },
    ]
  ) {
    assertThrows(() => slackInstallUrl(options), TypeError, undefined, JSON.stringify(options))
  }
})

Deno.test("exchanges the code with HTTP Basic auth and returns Slack's documented answer", async () => {
  const { calls, fetch } = stub(() => json(OAUTH_SUCCESS))
  const result = await exchange(fetch)
  assertEquals(result, { ok: true, result: OAUTH_SUCCESS })
  assertEquals(calls.length, 1)
  const [call] = calls
  assertEquals(call.url, "https://slack.com/api/oauth.v2.access")
  assertEquals(call.method, "POST")
  assertEquals(call.redirect, "manual")
  assertEquals(call.headers.get("content-type"), "application/x-www-form-urlencoded")
  assertEquals(
    call.headers.get("authorization"),
    `Basic ${btoa(`2141029472.691202649728:${CLIENT_SECRET}`)}`,
  )
  assertEquals(Object.fromEntries(new URLSearchParams(call.body)), {
    code: CODE,
    redirect_uri: REDIRECT,
  })
})

Deno.test("maps Slack's ok:false to a failure with its error as the code", async () => {
  const { fetch } = stub(() => json({ ok: false, error: "invalid_code" }))
  const result = await exchange(fetch)
  assertEquals(result, {
    ok: false,
    code: "invalid_code",
    message: "slack oauth.v2.access failed: invalid_code",
    status: 200,
  })
})

Deno.test("never puts the client secret, the code or their encodings in a failure", async () => {
  const basic = btoa(`2141029472.691202649728:${CLIENT_SECRET}`)
  const echo = `${CLIENT_SECRET} ${encodeURIComponent(CODE)} ${basic}`
  for (
    const respond of [
      () => json({ ok: false, error: echo }),
      () => json({ ok: false, error: echo }, 400),
      () => Promise.reject(new TypeError(`connect failed for ${CODE} ${CLIENT_SECRET}`)),
    ]
  ) {
    const { fetch } = stub(respond)
    const result = await exchange(fetch)
    assert(!result.ok)
    const text = JSON.stringify(result)
    for (const secret of [CLIENT_SECRET, CODE, basic, encodeURIComponent(CODE)]) {
      assert(!text.includes(secret), `${secret} in ${text}`)
    }
  }
})

Deno.test("does not exchange a code again after a 5xx, since a code works once", async () => {
  const { calls, fetch } = stub(() => json({ ok: false, error: "fatal_error" }, 503))
  const result = await exchange(fetch)
  assertEquals(calls.length, 1)
  assert(!result.ok)
  assertEquals(result.code, "http_error")
  assertEquals(result.status, 503)
})

Deno.test("refuses an exchange that grants no bot token", async () => {
  for (
    const body of [
      SIGN_IN_ONLY,
      { ...OAUTH_SUCCESS, token_type: "user" },
      { ...OAUTH_SUCCESS, bot_user_id: undefined },
      { ...OAUTH_SUCCESS, access_token: "has space" },
    ]
  ) {
    const { fetch } = stub(() => json(body))
    const result = await exchange(fetch)
    assert(!result.ok)
    assertEquals(result.code, "invalid_response")
    assert(!JSON.stringify(result).includes("xox"), JSON.stringify(result))
  }
})

Deno.test("checks the exchange's options before sending anything", async () => {
  const { calls, fetch } = stub(() => json(OAUTH_SUCCESS))
  for (
    const extra of [
      { clientSecret: "" },
      { code: " " },
      { clientId: 7 },
      { redirectUri: "http://issues.example.com/cb" },
      { requestTimeoutMs: -1 },
    ]
  ) {
    const result = await exchange(fetch, extra)
    assert(!result.ok)
    assertEquals(result.code, "invalid_options", JSON.stringify(extra))
  }
  assertEquals(calls.length, 0)
})

Deno.test("refuses a malformed bot token when the client is made", () => {
  for (const token of ["", "has space", 7 as unknown as string]) {
    assertThrows(() => new SlackClient({ token }), TypeError)
  }
})

Deno.test("posts a message with Block Kit buttons as JSON with the bot token", async () => {
  const { calls, fetch } = stub(() => json(POSTED))
  const client = new SlackClient({ token: TOKEN }, { fetch })
  const blocks = [{
    type: "actions",
    block_id: "question-1",
    elements: [{
      type: "button",
      action_id: "answer",
      value: "yes",
      text: { type: "plain_text", text: "Yes" },
    }],
  }]
  const result = await client.chatPostMessage({ channel: "C123ABC456", text: "Ship it?", blocks })
  assertEquals(result, { ok: true, result: POSTED })
  const [call] = calls
  assertEquals(call.url, "https://slack.com/api/chat.postMessage")
  assertEquals(call.method, "POST")
  assertEquals(call.redirect, "manual")
  assertEquals(call.headers.get("authorization"), `Bearer ${TOKEN}`)
  assertEquals(call.headers.get("content-type"), "application/json; charset=utf-8")
  assertEquals(JSON.parse(call.body ?? ""), { channel: "C123ABC456", text: "Ship it?", blocks })
})

Deno.test("maps a 200 answer with ok:false to a failure, never to a success", async () => {
  const { fetch } = stub(() => json({ ok: false, error: "channel_not_found" }))
  const client = new SlackClient({ token: TOKEN }, { fetch })
  assertEquals(await client.chatPostMessage({ channel: "C0", text: "hi" }), {
    ok: false,
    code: "channel_not_found",
    message: "slack chat.postMessage failed: channel_not_found",
    status: 200,
  })
})

Deno.test("refuses a 200 answer that is not Slack's envelope", async () => {
  for (const body of [null, [], { ok: "yes" }, { ok: false }, { ok: true, channel: "C1" }]) {
    const { fetch } = stub(() => json(body))
    const client = new SlackClient({ token: TOKEN }, { fetch })
    const result = await client.chatPostMessage({ channel: "C1", text: "hi" })
    assert(!result.ok)
    assertEquals(result.code, "invalid_response", JSON.stringify(body))
  }
})

Deno.test("never posts a message again after a 5xx or a lost answer", async () => {
  for (
    const respond of [
      () => json({ ok: false, error: "internal_error" }, 500),
      () => Promise.reject(new TypeError("connection reset")),
    ]
  ) {
    const { calls, fetch } = stub(respond)
    const client = new SlackClient({ token: TOKEN }, { fetch, ...recorder() })
    const result = await client.chatPostMessage({ channel: "C1", text: "hi" })
    assertEquals(calls.length, 1)
    assert(!result.ok)
    assertStringIncludes(result.message, "the message may have been posted")
  }
})

Deno.test("waits for Retry-After on a 429, then sends again", async () => {
  const { calls, fetch } = stub((n) =>
    n === 1 ? json({ ok: false, error: "ratelimited" }, 429, { "Retry-After": "3" }) : json(POSTED)
  )
  const { waits, sleep } = recorder()
  const client = new SlackClient({ token: TOKEN }, { fetch, sleep })
  const result = await client.chatPostMessage({ channel: "C1", text: "hi" })
  assertEquals(result.ok, true)
  assertEquals(calls.length, 2)
  assertEquals(waits, [3000])
})

Deno.test("refuses a redirect instead of following it with the token", async () => {
  const { calls, fetch } = stub(() =>
    new Response(null, { status: 302, headers: { location: "https://evil.example/" } })
  )
  const client = new SlackClient({ token: TOKEN }, { fetch, ...recorder() })
  const result = await client.authTest()
  assertEquals(calls.length, 1)
  assert(!result.ok)
  assertEquals(result.code, "http_error")
  assertStringIncludes(result.message, "redirect")
})

Deno.test("never puts the bot token in a failure, also when Slack or fetch echo it", async () => {
  for (
    const respond of [
      () => json({ ok: false, error: `bad token ${TOKEN}` }),
      () => json({ ok: false, error: `bad token ${TOKEN}` }, 401),
      () => Promise.reject(new TypeError(`failed: Bearer ${TOKEN}`)),
    ]
  ) {
    const { fetch } = stub(respond)
    const client = new SlackClient({ token: TOKEN }, { fetch, ...recorder() })
    const result = await client.authTest()
    assert(!result.ok)
    assert(!JSON.stringify(result).includes(TOKEN), JSON.stringify(result))
  }
})

Deno.test("refuses an answer over 5 MiB", async () => {
  const big = JSON.stringify({ ok: true, channels: [], pad: "x".repeat(5 * 1024 * 1024) })
  const { fetch } = stub(() =>
    new Response(big, { headers: { "content-type": "application/json" } })
  )
  const client = new SlackClient({ token: TOKEN }, { fetch, ...recorder() })
  const result = await client.conversationsList()
  assert(!result.ok)
  assertEquals(result.code, "request_failed")
})

Deno.test("updates a message as JSON", async () => {
  const answer = { ok: true as const, channel: "C1", ts: "1401383885.000061", text: "Answered" }
  const { calls, fetch } = stub(() => json(answer))
  const client = new SlackClient({ token: TOKEN }, { fetch })
  const result = await client.chatUpdate({
    channel: "C1",
    ts: "1401383885.000061",
    text: "Answered",
  })
  assertEquals(result, { ok: true, result: answer })
  assertEquals(calls[0].url, "https://slack.com/api/chat.update")
  assertEquals(JSON.parse(calls[0].body ?? ""), {
    channel: "C1",
    ts: "1401383885.000061",
    text: "Answered",
  })
})

Deno.test("lists conversations form-encoded and passes the cursor through", async () => {
  const answer = {
    ok: true as const,
    channels: [{ id: "C012AB3CD", name: "general", is_channel: true, is_private: false }],
    response_metadata: { next_cursor: "dGVhbTpDMDYxRkE1UEI=" },
  }
  const { calls, fetch } = stub(() => json(answer))
  const client = new SlackClient({ token: TOKEN }, { fetch })
  const result = await client.conversationsList({
    cursor: "dGVhbTpDMDYxRkE1UEI=",
    limit: 200,
    types: "public_channel,private_channel",
    exclude_archived: true,
  })
  assertEquals(result, { ok: true, result: answer })
  assertEquals(calls[0].url, "https://slack.com/api/conversations.list")
  assertEquals(calls[0].headers.get("content-type"), "application/x-www-form-urlencoded")
  assertEquals(Object.fromEntries(new URLSearchParams(calls[0].body)), {
    cursor: "dGVhbTpDMDYxRkE1UEI=",
    limit: "200",
    types: "public_channel,private_channel",
    exclude_archived: "true",
  })
})

Deno.test("revokes the token form-encoded and reads whether it was revoked", async () => {
  const { calls, fetch } = stub(() => json({ ok: true, revoked: true }))
  const client = new SlackClient({ token: TOKEN }, { fetch })
  assertEquals(await client.authRevoke(), { ok: true, result: { ok: true, revoked: true } })
  assertEquals(calls[0].url, "https://slack.com/api/auth.revoke")
  assertEquals(calls[0].body, "")
  await client.authRevoke({ test: true })
  assertEquals(calls[1].body, "test=true")
})

Deno.test("reads who the bot is from auth.test", async () => {
  // https://docs.slack.dev/reference/methods/auth.test, the bot token example
  const answer = {
    ok: true as const,
    url: "https://subarachnoid.slack.com/",
    team: "Subarachnoid Workspace",
    user: "bot",
    team_id: "T0G9PQBBK",
    user_id: "W23456789",
    bot_id: "BZYBOTHED",
  }
  const { calls, fetch } = stub(() => json(answer))
  const client = new SlackClient({ token: TOKEN }, { fetch })
  assertEquals(await client.authTest(), { ok: true, result: answer })
  assertEquals(calls[0].url, "https://slack.com/api/auth.test")
})

Deno.test("calls any method form-encoded, with objects as JSON text", async () => {
  const { calls, fetch } = stub(() => json({ ok: true, message_ts: "1.2" }))
  const client = new SlackClient({ token: TOKEN }, { fetch })
  const result = await client.call("chat.postEphemeral", {
    channel: "C1",
    user: "U1",
    blocks: [{ type: "divider" }],
    skipped: undefined,
    also_skipped: null,
  })
  assertEquals(result, { ok: true, result: { ok: true, message_ts: "1.2" } })
  assertEquals(calls[0].url, "https://slack.com/api/chat.postEphemeral")
  assertEquals(Object.fromEntries(new URLSearchParams(calls[0].body)), {
    channel: "C1",
    user: "U1",
    blocks: `[{"type":"divider"}]`,
  })
})

Deno.test("refuses a method name that could leave the API path", async () => {
  const { calls, fetch } = stub(() => json({ ok: true }))
  const client = new SlackClient({ token: TOKEN }, { fetch })
  for (const method of ["", "../oauth", "chat.postMessage?x=1", "https://evil.example/a.b", "a"]) {
    const result = await client.call(method)
    assert(!result.ok)
    assertEquals(result.code, "invalid_options", method)
  }
  assertEquals(calls.length, 0)
})
