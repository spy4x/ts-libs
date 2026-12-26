import { assertEquals } from "@std/assert"
import {
  parseSlackEvent,
  parseSlackInteraction,
  type SlackInteractionReason,
  type SlackInteractionResult,
} from "./slack-events.ts"

// https://docs.slack.dev/reference/interaction-payloads/block_actions-payload, first example
const BLOCK_ACTIONS = {
  type: "block_actions",
  team: { id: "T9TK3CUKW", domain: "example" },
  user: { id: "UA8RXUSPL", username: "jtorrance", team_id: "T9TK3CUKW" },
  api_app_id: "AABA1ABCD",
  token: "9s8d9as89d8as9d8as989",
  container: {
    type: "message_attachment",
    message_ts: "1548261231.000200",
    attachment_id: 1,
    channel_id: "CBR2V3XEX",
    is_ephemeral: false,
    is_app_unfurl: false,
  },
  trigger_id: "12321423423.333649436676.d8c1bb837935619ccad0f624c448ffb3",
  channel: { id: "CBR2V3XEX", name: "review-updates" },
  message: {
    bot_id: "BAH5CA16Z",
    type: "message",
    text: "This content can't be displayed.",
    user: "UAJ2RU415",
    ts: "1548261231.000200",
  },
  response_url: "https://hooks.slack.com/actions/AABA1ABCD/1232321423432/D09sSasdasdAS9091209",
  actions: [
    {
      action_id: "WaXA",
      block_id: "=qXel",
      text: { type: "plain_text", text: "View", emoji: true },
      value: "click_me_123",
      type: "button",
      action_ts: "1548426417.840180",
    },
  ],
}

// The same page's second example: a button on the Home tab, with no channel, message or value.
const HOME_TAB_ACTIONS = {
  type: "block_actions",
  team: { id: "T9TK3CUKW", domain: "example" },
  user: { id: "UA8RXUSPL", username: "jtorrance", name: "jtorrance", team_id: "T9TK3CUKW" },
  api_app_id: "AABA1ABCD",
  token: "9s8d9as89d8as9d8as989",
  container: { type: "view", view_id: "V0PKB1ZFV" },
  trigger_id: "24571818370.22717085937.b9c7ca14b87be6b44ff5864edba8306f",
  view: { id: "V0PKB1ZFV", team_id: "T9TK3CUKW", type: "home", blocks: [] },
  actions: [
    {
      type: "button",
      block_id: "7fhg",
      action_id: "XRX",
      text: { type: "plain_text", text: "Action A", emoji: true },
      action_ts: "1571318425.267782",
    },
  ],
}

// https://docs.slack.dev/reference/events/app_uninstalled. The page's example has a trailing comma
// inside `authorizations`, which is not JSON; it is left out here.
const APP_UNINSTALLED = {
  token: "XXYYZZ",
  team_id: "T123ABC456",
  api_app_id: "A123ABC456",
  event: { type: "app_uninstalled" },
  type: "event_callback",
  authorizations: [
    { team_id: "T123ABC456", user_id: "U123ABC456", is_bot: false, is_enterprise_install: false },
  ],
  event_id: "Ev123ABC456",
  event_time: 123456789,
}

// https://docs.slack.dev/reference/events/tokens_revoked
const TOKENS_REVOKED = {
  token: "XXYYZZ",
  team_id: "TXXXXXXXX",
  api_app_id: "AXXXXXXXXX",
  event: { type: "tokens_revoked", tokens: { oauth: ["UXXXXXXXX"], bot: ["UXXXXXXXX"] } },
  type: "event_callback",
  event_id: "EvXXXXXXXX",
  event_time: 1234567890,
}

// https://docs.slack.dev/reference/events/url_verification
const URL_VERIFICATION = {
  token: "Jhj5dZrVaK7ZwHHjRyZWjbDl",
  challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P",
  type: "url_verification",
}

const form = (payload: unknown) =>
  new URLSearchParams({ payload: typeof payload === "string" ? payload : JSON.stringify(payload) })

Deno.test("reads a button press in a message from Slack's documented payload", () => {
  const expected: SlackInteractionResult = {
    ok: true,
    interaction: {
      type: "block_actions",
      userId: "UA8RXUSPL",
      teamId: "T9TK3CUKW",
      appId: "AABA1ABCD",
      channelId: "CBR2V3XEX",
      messageTs: "1548261231.000200",
      responseUrl: BLOCK_ACTIONS.response_url,
      triggerId: BLOCK_ACTIONS.trigger_id,
      actions: [{ actionId: "WaXA", blockId: "=qXel", type: "button", value: "click_me_123" }],
    },
  }
  assertEquals(parseSlackInteraction(form(BLOCK_ACTIONS).toString()), expected)
  assertEquals(parseSlackInteraction(form(BLOCK_ACTIONS)), expected)
})

Deno.test("reads a Home tab button press, which has no channel, message or value", () => {
  assertEquals(parseSlackInteraction(form(HOME_TAB_ACTIONS)), {
    ok: true,
    interaction: {
      type: "block_actions",
      userId: "UA8RXUSPL",
      teamId: "T9TK3CUKW",
      appId: "AABA1ABCD",
      triggerId: HOME_TAB_ACTIONS.trigger_id,
      actions: [{ actionId: "XRX", blockId: "7fhg", type: "button" }],
    },
  })
})

Deno.test("takes the team from the user when the payload's team is null", () => {
  const result = parseSlackInteraction(form({ ...BLOCK_ACTIONS, team: null }))
  assertEquals(result.ok && result.interaction.teamId, "T9TK3CUKW")
})

Deno.test("refuses every interaction type other than block_actions", () => {
  for (const type of ["view_submission", "shortcut", "message_action", "interactive_message"]) {
    assertEquals(
      parseSlackInteraction(form({ ...BLOCK_ACTIONS, type })),
      { ok: false, reason: "unsupported_type" },
      type,
    )
  }
})

Deno.test("refuses a form without a payload, a payload that is not JSON, or a bad shape", () => {
  const cases: Array<[string | URLSearchParams, SlackInteractionReason]> = [
    ["", "missing_payload"],
    ["text=hello", "missing_payload"],
    [form("{not json"), "malformed_json"],
    [form("null"), "malformed_payload"],
    [form([]), "malformed_payload"],
    [form({ ...BLOCK_ACTIONS, user: undefined }), "malformed_payload"],
    [form({ ...BLOCK_ACTIONS, actions: [] }), "malformed_payload"],
    [form({ ...BLOCK_ACTIONS, actions: [{ type: "button" }] }), "malformed_payload"],
    [form({ ...BLOCK_ACTIONS, trigger_id: 7 }), "malformed_payload"],
    [form({ ...BLOCK_ACTIONS, response_url: "http://hooks.slack.com/x" }), "malformed_payload"],
    [form({ ...BLOCK_ACTIONS, response_url: "javascript:alert(1)" }), "malformed_payload"],
    [form({ ...BLOCK_ACTIONS, team: null, user: { id: "U1" } }), "malformed_payload"],
    [42 as unknown as string, "missing_payload"],
  ]
  for (const [body, reason] of cases) {
    assertEquals(parseSlackInteraction(body), { ok: false, reason }, String(body).slice(0, 80))
  }
})

Deno.test("refuses a form body over 1 MiB before parsing it", () => {
  const padded = { ...BLOCK_ACTIONS, padding: "x".repeat(1024 * 1024) }
  assertEquals(parseSlackInteraction(form(padded).toString()), { ok: false, reason: "too_large" })
  assertEquals(parseSlackInteraction(form(padded)), { ok: false, reason: "too_large" })
})

Deno.test("answers Slack's URL check with its challenge", () => {
  assertEquals(parseSlackEvent(URL_VERIFICATION), {
    ok: true,
    event: { type: "url_verification", challenge: URL_VERIFICATION.challenge },
  })
})

Deno.test("reads app_uninstalled from Slack's documented event", () => {
  assertEquals(parseSlackEvent(APP_UNINSTALLED), {
    ok: true,
    event: {
      type: "app_uninstalled",
      teamId: "T123ABC456",
      appId: "A123ABC456",
      eventId: "Ev123ABC456",
      eventTime: 123456789,
    },
  })
})

Deno.test("reads tokens_revoked with both user id lists, empty when Slack leaves one out", () => {
  assertEquals(parseSlackEvent(TOKENS_REVOKED), {
    ok: true,
    event: {
      type: "tokens_revoked",
      teamId: "TXXXXXXXX",
      appId: "AXXXXXXXXX",
      eventId: "EvXXXXXXXX",
      eventTime: 1234567890,
      oauth: ["UXXXXXXXX"],
      bot: ["UXXXXXXXX"],
    },
  })
  const botOnly = {
    ...TOKENS_REVOKED,
    event: { type: "tokens_revoked", tokens: { bot: ["U1"] } },
  }
  const result = parseSlackEvent(botOnly)
  assertEquals(result.ok && result.event, {
    type: "tokens_revoked",
    teamId: "TXXXXXXXX",
    appId: "AXXXXXXXXX",
    eventId: "EvXXXXXXXX",
    eventTime: 1234567890,
    oauth: [],
    bot: ["U1"],
  })
})

Deno.test("reads an event_time of 0 as 0", () => {
  for (const delivery of [APP_UNINSTALLED, TOKENS_REVOKED]) {
    const result = parseSlackEvent({ ...delivery, event_time: 0 })
    assertEquals(result.ok && "eventTime" in result.event && result.event.eventTime, 0)
  }
})

Deno.test("leaves eventTime out when Slack sends no event_time", () => {
  const { event_time: _uninstalled, ...uninstalled } = APP_UNINSTALLED
  const { event_time: _revoked, ...revoked } = TOKENS_REVOKED
  assertEquals(parseSlackEvent(uninstalled), {
    ok: true,
    event: {
      type: "app_uninstalled",
      teamId: "T123ABC456",
      appId: "A123ABC456",
      eventId: "Ev123ABC456",
    },
  })
  assertEquals(parseSlackEvent(revoked), {
    ok: true,
    event: {
      type: "tokens_revoked",
      teamId: "TXXXXXXXX",
      appId: "AXXXXXXXXX",
      eventId: "EvXXXXXXXX",
      oauth: ["UXXXXXXXX"],
      bot: ["UXXXXXXXX"],
    },
  })
})

Deno.test("refuses an event_time that is not a non-negative integer", () => {
  const ignored = { ...APP_UNINSTALLED, event: { type: "message" } }
  for (const delivery of [APP_UNINSTALLED, TOKENS_REVOKED, ignored]) {
    for (const event_time of ["1234567890", -1, 1.5, null, NaN, Infinity]) {
      assertEquals(
        parseSlackEvent({ ...delivery, event_time }),
        { ok: false, reason: "malformed_event" },
        `${delivery.event.type} with event_time ${String(event_time)}`,
      )
    }
  }
})

Deno.test("marks a well-formed event it does not read as ignored", () => {
  const message = { ...APP_UNINSTALLED, event: { type: "message", text: "hi" } }
  assertEquals(parseSlackEvent(message), {
    ok: true,
    event: { type: "ignored", eventType: "message" },
  })
  assertEquals(parseSlackEvent({ type: "app_rate_limited", team_id: "T1" }), {
    ok: true,
    event: { type: "ignored", eventType: "app_rate_limited" },
  })
})

Deno.test("refuses an event that is not an object or misses what its type needs", () => {
  const cases: unknown[] = [
    null,
    "event_callback",
    [],
    {},
    { type: 7 },
    { type: "url_verification" },
    { type: "url_verification", challenge: "" },
    { ...APP_UNINSTALLED, team_id: undefined },
    { ...APP_UNINSTALLED, event_id: undefined },
    { ...APP_UNINSTALLED, event: undefined },
    { ...APP_UNINSTALLED, event: { type: 1 } },
    { ...TOKENS_REVOKED, event: { type: "tokens_revoked" } },
    { ...TOKENS_REVOKED, event: { type: "tokens_revoked", tokens: { bot: [1] } } },
  ]
  for (const json of cases) {
    assertEquals(parseSlackEvent(json), { ok: false, reason: "malformed_event" }, String(json))
  }
})
