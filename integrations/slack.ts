/**
 * Slack apps: the install link and OAuth v2 code exchange, a Web API client for the bot token,
 * the request signature check, and readers for button presses and the Events API.
 *
 * ```ts
 * declare const clientId: string, clientSecret: string, signingSecret: string, state: string
 * declare const code: string, botToken: string, request: Request, raw: Uint8Array
 *
 * const redirectUri = "https://app.example.com/slack/oauth"
 * // 1. Send a workspace admin here; check `state` on the way back.
 * const href = slackInstallUrl({ clientId, scopes: ["chat:write"], redirectUri, state })
 * // 2. The callback trades its code for the bot token.
 * const install = await SlackClient.oauthV2Access({ clientId, clientSecret, code, redirectUri })
 * if (!install.ok) console.warn(install.code) // `invalid_code`, `bad_redirect_uri`, …
 *
 * // 3. Post a question with a button.
 * const slack = new SlackClient({ token: botToken })
 * await slack.chatPostMessage({
 *   channel: "C123ABC456",
 *   text: "Ship it?",
 *   blocks: [{
 *     type: "actions",
 *     elements: [{
 *       type: "button",
 *       action_id: "ship",
 *       value: "yes",
 *       text: { type: "plain_text", text: "Ship" },
 *     }],
 *   }],
 * })
 *
 * // 4. The Interactivity Request URL: verify, then read the press.
 * const verified = await verifySlackRequest(raw, request.headers, { signingSecret })
 * if (verified.ok) {
 *   const press = parseSlackInteraction(verified.body)
 *   if (press.ok) console.log(press.interaction.userId, press.interaction.actions[0].value)
 * }
 * ```
 *
 * - **Client.** `SlackClient.oauthV2Access` and, with a bot token, `chatPostMessage`,
 *   `chatUpdate`, `conversationsList`, `authRevoke` and `authTest`, with parameters and answers
 *   named as in Slack's docs; `call(method, params)` reaches any other method, form-encoded. A
 *   result is `{ ok: true, result }` or `{ ok: false, code, message, status? }`. Slack answers most
 *   failures with HTTP 200 and `ok: false`: `code` is then Slack's own `error`.
 * - **Retries.** A `429` waits for `Retry-After` (up to 30 s), three attempts and 90 s in all. A
 *   `5xx`, a timeout or a dropped connection is retried only for calls that are safe to repeat
 *   (`chatUpdate`, `conversationsList`, `authTest`). `chatPostMessage`, `call`, `authRevoke` and
 *   the code exchange are sent once, since Slack has no idempotency key: the failure says the
 *   message may have been posted.
 * - **Secrets.** The token goes only in the `Authorization` header, the client id and secret in an
 *   HTTP Basic header. Redirects are refused, answers are read under a 5 MiB cap, and no result
 *   carries the token, the client secret or the code.
 * - **Verification.** `verifySlackRequest` checks `X-Slack-Signature` (`v0=` and the hex
 *   HMAC-SHA256 of `v0:<timestamp>:<raw body>`) with `crypto.subtle.verify`, refuses a timestamp
 *   more than 5 minutes off either way, and refuses an empty or blank secret. It never throws and
 *   returns the body as text only once it passed. Read the body under a cap first.
 * - **Inbound.** `parseSlackInteraction` reads a `block_actions` form (1 MiB at most) and refuses
 *   every other interaction type. `parseSlackEvent` reads `url_verification`, `app_uninstalled`
 *   and `tokens_revoked`, and marks any other well-formed delivery `ignored`, so the app can
 *   answer it `200`.
 * - **Not here.** Storing tokens, linking Slack users to the app's users, and Block Kit content:
 *   those belong to the app.
 *
 * @module
 */

export { SLACK_API_BASE_URL, SlackClient, slackInstallUrl } from "./slack-client.ts"
export type {
  SlackAuthTest,
  SlackClientConfig,
  SlackClientOptions,
  SlackConversation,
  SlackConversationsList,
  SlackConversationsListParams,
  SlackFailure,
  SlackInstallUrlOptions,
  SlackOAuthV2Access,
  SlackOAuthV2AccessOptions,
  SlackPostedMessage,
  SlackPostMessage,
  SlackResult,
  SlackRevoked,
  SlackSuccess,
  SlackUpdatedMessage,
  SlackUpdateMessage,
} from "./slack-client.ts"

export { verifySlackRequest } from "./slack-verify.ts"
export type { SlackVerifyOptions, SlackVerifyReason, SlackVerifyResult } from "./slack-verify.ts"

export {
  parseSlackEvent,
  parseSlackInteraction,
  SLACK_MAX_INTERACTION_CHARS,
} from "./slack-events.ts"
export type {
  SlackAction,
  SlackBlockActions,
  SlackEvent,
  SlackEventResult,
  SlackInteractionReason,
  SlackInteractionResult,
} from "./slack-events.ts"
