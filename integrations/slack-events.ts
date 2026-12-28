/**
 * What Slack sends an app: a button press (`block_actions`, from Interactivity) and the Events
 * API's URL check, uninstall and token revocation, each checked with arktype. Verify the request
 * with `verifySlackRequest` first; these functions trust nothing, but they cannot tell a forgery.
 *
 * @module
 */

import { type } from "arktype"
import { webUrl } from "./_json-request.ts"

/** The largest form body {@link parseSlackInteraction} reads, in UTF-16 code units: 1 MiB. */
export const SLACK_MAX_INTERACTION_CHARS = 1024 * 1024

/** One element a person used, such as a button. */
export interface SlackAction {
  /** The `action_id` the app gave the element. */
  actionId: string
  /** The `block_id` of the block holding it. */
  blockId: string
  /** The element's type, such as `button` or `static_select`. */
  type: string
  /** The button's `value`; absent when the element has none. */
  value?: string
}

/** A button press or another interactive element used in a message, modal or Home tab. */
export interface SlackBlockActions {
  /** Always `block_actions`. */
  type: "block_actions"
  /** Who pressed it. */
  userId: string
  /** The workspace: the payload's team, or the user's when the team is null. */
  teamId: string
  /** The app the payload is for, `api_app_id`. */
  appId?: string
  /** The conversation, when the element was in a message. */
  channelId?: string
  /** The message's `ts`, which `chat.update` takes, when the element was in a message. */
  messageTs?: string
  /** Where to post a reply or replace the message, for 30 minutes; an `https` URL. */
  responseUrl?: string
  /** Opens a modal, within 3 seconds. */
  triggerId: string
  /** What was used; at least one. */
  actions: SlackAction[]
}

/** Why {@link parseSlackInteraction} refused a body. */
export type SlackInteractionReason =
  | "too_large"
  | "missing_payload"
  | "malformed_json"
  | "unsupported_type"
  | "malformed_payload"

/** What {@link parseSlackInteraction} answers. */
export type SlackInteractionResult =
  | { ok: true; interaction: SlackBlockActions }
  | { ok: false; reason: SlackInteractionReason }

/** An Events API delivery this module reads, or one it saw and leaves alone. */
export type SlackEvent =
  | {
    /** Slack checks the Request URL: answer `200` with `challenge` as the body. */
    type: "url_verification"
    /** The value to answer with. */
    challenge: string
  }
  | {
    /** The app was removed from a workspace; its tokens no longer work. */
    type: "app_uninstalled"
    /** The workspace. */
    teamId: string
    /** The app, `api_app_id`. */
    appId?: string
    /** Unique per event: Slack sends an unanswered event again, so skip one already seen. */
    eventId: string
    /**
     * Epoch seconds when Slack dispatched the event; compare it with when the install was stored,
     * to skip an event older than the install.
     */
    eventTime?: number
  }
  | {
    /** Some of the app's tokens in a workspace were revoked. */
    type: "tokens_revoked"
    /** The workspace. */
    teamId: string
    /** The app, `api_app_id`. */
    appId?: string
    /** Unique per event: Slack sends an unanswered event again, so skip one already seen. */
    eventId: string
    /**
     * Epoch seconds when Slack dispatched the event; compare it with when the install was stored,
     * to skip an event older than the install.
     */
    eventTime?: number
    /** Ids of the users whose user tokens were revoked. */
    oauth: string[]
    /** Ids of the bot users whose bot tokens were revoked. */
    bot: string[]
  }
  | {
    /** A well-formed delivery of a type this module does not read: answer `200` and drop it. */
    type: "ignored"
    /** The inner event's type for an `event_callback`, else the outer `type`. */
    eventType: string
  }

/** What {@link parseSlackEvent} answers. */
export type SlackEventResult =
  | { ok: true; event: SlackEvent }
  | { ok: false; reason: "malformed_event" }

const Id = "0 < string <= 255"

const BlockActions = type({
  type: "'block_actions'",
  "team?": type({ id: Id }).or("null"),
  user: { id: Id, "team_id?": Id },
  "api_app_id?": Id,
  "container?": { "channel_id?": Id, "message_ts?": Id },
  "channel?": type({ id: Id }).or("null"),
  "message?": type({ ts: Id }).or("null"),
  "response_url?": "string",
  trigger_id: Id,
  actions: type({ action_id: Id, block_id: Id, type: Id, "value?": "string" }).array()
    .atLeastLength(1),
})

const Typed = type({ type: "string > 0" })

const UrlVerification = type({ type: "'url_verification'", challenge: "string > 0" })

const Callback = type({
  type: "'event_callback'",
  team_id: Id,
  "api_app_id?": Id,
  event_id: Id,
  "event_time?": "number.integer >= 0",
  event: { type: "string > 0" },
})

const TokensRevoked = type({
  tokens: { "oauth?": type(Id).array(), "bot?": type(Id).array() },
})

const refuse = (reason: SlackInteractionReason): SlackInteractionResult => ({ ok: false, reason })

/**
 * Reads a button press from the form Slack posts to the Interactivity Request URL: one `payload`
 * field holding JSON. Only `block_actions` is accepted; a modal submission, a shortcut or a
 * legacy attachment button is `unsupported_type`. A body over {@link SLACK_MAX_INTERACTION_CHARS}
 * is refused before it is parsed. Never throws.
 *
 * @example
 * ```ts
 * declare const body: string // verified by verifySlackRequest
 *
 * const press = parseSlackInteraction(body)
 * if (press.ok) console.log(press.interaction.actions[0].actionId)
 * ```
 */
export const parseSlackInteraction = (
  formBody: string | URLSearchParams,
): SlackInteractionResult => {
  let raw: string | null
  if (typeof formBody === "string") {
    if (formBody.length > SLACK_MAX_INTERACTION_CHARS) return refuse("too_large")
    raw = new URLSearchParams(formBody).get("payload")
  } else if (formBody instanceof URLSearchParams) {
    raw = formBody.get("payload")
  } else {
    return refuse("missing_payload")
  }
  if (raw === null || raw === "") return refuse("missing_payload")
  if (raw.length > SLACK_MAX_INTERACTION_CHARS) return refuse("too_large")
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return refuse("malformed_json")
  }
  const typed = Typed(json)
  if (typed instanceof type.errors) return refuse("malformed_payload")
  if (typed.type !== "block_actions") return refuse("unsupported_type")
  const payload = BlockActions(json)
  if (payload instanceof type.errors) return refuse("malformed_payload")
  const teamId = payload.team?.id ?? payload.user.team_id
  if (teamId === undefined) return refuse("malformed_payload")
  const responseUrl = payload.response_url
  if (responseUrl !== undefined && webUrl(responseUrl)?.protocol !== "https:") {
    return refuse("malformed_payload")
  }
  const channelId = payload.channel?.id ?? payload.container?.channel_id
  const messageTs = payload.message?.ts ?? payload.container?.message_ts
  return {
    ok: true,
    interaction: {
      type: "block_actions",
      userId: payload.user.id,
      teamId,
      ...(payload.api_app_id === undefined ? {} : { appId: payload.api_app_id }),
      ...(channelId === undefined ? {} : { channelId }),
      ...(messageTs === undefined ? {} : { messageTs }),
      ...(responseUrl === undefined ? {} : { responseUrl }),
      triggerId: payload.trigger_id,
      actions: payload.actions.map((action) => ({
        actionId: action.action_id,
        blockId: action.block_id,
        type: action.type,
        ...(action.value === undefined ? {} : { value: action.value }),
      })),
    },
  }
}

/**
 * Reads an Events API delivery, already parsed from JSON: the URL check, and an `event_callback`
 * carrying `app_uninstalled` or `tokens_revoked`. Any other well-formed delivery is
 * `{ type: "ignored" }`, so the app answers it `200` instead of making Slack retry it; a value
 * that is not an object with a `type`, or that misses what its type needs, is refused. Never
 * throws.
 *
 * @example
 * ```ts
 * declare const json: unknown // the verified body, parsed
 *
 * const delivery = parseSlackEvent(json)
 * if (delivery.ok && delivery.event.type === "url_verification") {
 *   console.log(delivery.event.challenge)
 * }
 * ```
 */
export const parseSlackEvent = (json: unknown): SlackEventResult => {
  const malformed = { ok: false, reason: "malformed_event" } as const
  const typed = Typed(json)
  if (typed instanceof type.errors) return malformed
  if (typed.type === "url_verification") {
    const check = UrlVerification(json)
    if (check instanceof type.errors) return malformed
    return { ok: true, event: { type: "url_verification", challenge: check.challenge } }
  }
  if (typed.type !== "event_callback") {
    return { ok: true, event: { type: "ignored", eventType: typed.type } }
  }
  const callback = Callback(json)
  if (callback instanceof type.errors) return malformed
  const base = {
    teamId: callback.team_id,
    ...(callback.api_app_id === undefined ? {} : { appId: callback.api_app_id }),
    eventId: callback.event_id,
    ...(callback.event_time === undefined ? {} : { eventTime: callback.event_time }),
  }
  switch (callback.event.type) {
    case "app_uninstalled":
      return { ok: true, event: { type: "app_uninstalled", ...base } }
    case "tokens_revoked": {
      const revoked = TokensRevoked(callback.event)
      if (revoked instanceof type.errors) return malformed
      return {
        ok: true,
        event: {
          type: "tokens_revoked",
          ...base,
          oauth: revoked.tokens.oauth ?? [],
          bot: revoked.tokens.bot ?? [],
        },
      }
    }
    default:
      return { ok: true, event: { type: "ignored", eventType: callback.event.type } }
  }
}
