import { assert, assertEquals } from "@std/assert"
import { encodeHex } from "@std/encoding"
import {
  parseSlackEvent,
  parseSlackInteraction,
  SlackClient,
  slackInstallUrl,
  verifySlackRequest,
} from "./slack.ts"

// One install and one button press, the way an app uses the entry point end to end.

const SIGNING_SECRET = "8f742231b10e8888abcd99yyyzzz85a5"
const REDIRECT = "https://issues.example.com/slack/oauth"

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })

const signLikeSlack = async (timestamp: string, body: string) => {
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(SIGNING_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`v0:${timestamp}:${body}`))
  return `v0=${encodeHex(new Uint8Array(mac))}`
}

Deno.test("installs, posts a question with a button and reads the press", async () => {
  const href = slackInstallUrl({
    clientId: "2141029472.691202649728",
    scopes: ["chat:write", "channels:read"],
    redirectUri: REDIRECT,
    state: "state-1",
  })
  assert(href.startsWith("https://slack.com/oauth/v2/authorize?client_id=2141029472."))

  const answers = [
    { ok: false, error: "invalid_code" },
    {
      ok: true,
      access_token: "xoxb-example-installed-bot-token",
      token_type: "bot",
      scope: "chat:write,channels:read",
      bot_user_id: "U0KRQLJ9H",
      app_id: "A0KRD7HC3",
      team: { name: "Slack Softball Team", id: "T9TK3CUKW" },
      enterprise: null,
    },
    { ok: true, channel: "C123ABC456", ts: "1503435956.000247" },
  ]
  const fetch = (() => Promise.resolve(json(answers.shift()))) as typeof globalThis.fetch
  const exchange = { clientId: "2141029472.691202649728", clientSecret: "s", redirectUri: REDIRECT }

  const refused = await SlackClient.oauthV2Access({ ...exchange, code: "used-code", fetch })
  assertEquals(refused.ok ? "" : refused.code, "invalid_code")
  const install = await SlackClient.oauthV2Access({ ...exchange, code: "fresh-code", fetch })
  assert(install.ok)
  assertEquals(install.result.team?.id, "T9TK3CUKW")

  const slack = new SlackClient({ token: install.result.access_token }, { fetch })
  const posted = await slack.chatPostMessage({
    channel: "C123ABC456",
    text: "Ship it?",
    blocks: [{
      type: "actions",
      block_id: "question-1",
      elements: [{
        type: "button",
        action_id: "answer",
        value: "yes",
        text: { type: "plain_text", text: "Yes" },
      }],
    }],
  })
  assert(posted.ok)

  const payload = {
    type: "block_actions",
    team: { id: "T9TK3CUKW", domain: "example" },
    user: { id: "UA8RXUSPL", username: "jtorrance", team_id: "T9TK3CUKW" },
    api_app_id: "A0KRD7HC3",
    container: { type: "message", message_ts: posted.result.ts, channel_id: "C123ABC456" },
    trigger_id: "12321423423.333649436676.d8c1bb837935619ccad0f624c448ffb3",
    channel: { id: "C123ABC456", name: "review-updates" },
    message: { type: "message", ts: posted.result.ts },
    response_url: "https://hooks.slack.com/actions/A0KRD7HC3/1232321423432/D09sSasdasdAS9091209",
    actions: [{ action_id: "answer", block_id: "question-1", value: "yes", type: "button" }],
  }
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString()
  const timestamp = "1700000000"
  const headers = new Headers({
    "X-Slack-Signature": await signLikeSlack(timestamp, body),
    "X-Slack-Request-Timestamp": timestamp,
  })
  const verified = await verifySlackRequest(new TextEncoder().encode(body), headers, {
    signingSecret: SIGNING_SECRET,
    now: () => 1_700_000_030_000,
  })
  assert(verified.ok)
  const press = parseSlackInteraction(verified.body)
  assert(press.ok)
  assertEquals(press.interaction.messageTs, "1503435956.000247")
  assertEquals(press.interaction.actions, [
    { actionId: "answer", blockId: "question-1", type: "button", value: "yes" },
  ])

  const uninstalled = parseSlackEvent({
    token: "XXYYZZ",
    team_id: "T9TK3CUKW",
    api_app_id: "A0KRD7HC3",
    event: { type: "app_uninstalled" },
    type: "event_callback",
    event_id: "Ev123ABC456",
    event_time: 123456789,
  })
  assertEquals(uninstalled.ok && uninstalled.event.type, "app_uninstalled")
})
