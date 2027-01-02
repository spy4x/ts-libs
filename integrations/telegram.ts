/**
 * Telegram bots: the Bot API client, a router for commands, button presses, voice notes and photos,
 * file downloads, conversations kept in a store the caller passes in, a webhook handler and a
 * long-polling loop.
 *
 * ```ts
 * declare const token: string, secretToken: string, signal: AbortSignal
 * declare const store: TelegramConversationStore, menu: TelegramInlineKeyboard
 * declare function onError(error: unknown): void
 *
 * const client = new TelegramClient({ token })
 * const bot = new TelegramBot({ client, conversations: { store } }) // store: get, set with TTL, del
 *   .command(`start`, (ctx) => ctx.reply(`Hi`, { reply_markup: menu }))
 *   .callback(`menu`, (ctx) => ctx.reply(`You chose ${ctx.args}`)) // data `menu:<args>`
 *   .command(`rename`, async (ctx) => {
 *     await ctx.conversation.start(`rename`)
 *     await ctx.reply(`New name?`)
 *   })
 *   .conversation(`rename`, {
 *     name: (ctx) => ({ step: `confirm`, data: { name: ctx.text } }),
 *     confirm: (ctx, data) => ({ done: true }),
 *   })
 *   .voice(async (ctx) => {
 *     const { file_id } = ctx.update.message!.voice!
 *     const file = await client.downloadFile(file_id, { maxBytes: 5_000_000, type: `audio/ogg` })
 *     await ctx.reply(file.ok ? `Got ${file.result.size} bytes` : `I could not read that`)
 *   })
 *
 * // Production: a webhook. Development: long polling until the signal aborts.
 * const webhook = createTelegramWebhookHandler({
 *   secretToken,
 *   onUpdate: (u) => bot.handleUpdate(u),
 *   onError,
 * })
 * await pollTelegramUpdates({ client, signal, onUpdate: (u) => bot.handleUpdate(u), onError })
 * ```
 *
 * - **Client.** Typed `getMe`, `sendMessage`, `editMessageText`, `deleteMessage`,
 *   `answerCallbackQuery`, `setWebhook`, `deleteWebhook` and `setMyCommands`, with parameters named
 *   as in the Bot API; `call(method, params)` reaches any other method. A result is
 *   `{ ok: true, result, attempts }` or `{ ok: false, code, message, status?, attempts }`, where
 *   `message` is Telegram's `description` when it sent one; a failed file download gives only its
 *   status. Redirects are refused, Bot API answers are read under a 5 MiB cap, and the token never
 *   appears in a result.
 * - **Retries.** 3 attempts, 1s doubling up to 30s, 60s in all; a 429's `retry_after` is honoured up to 30s.
 *   Telegram has no idempotency key, so a retry after a timeout can send a message twice: pass
 *   `retry: { maxAttempts: 1 }` where that is worse than losing it.
 * - **Files.** `downloadFile(fileId, { maxBytes, type })` returns a `Blob`, or `too_large` for a
 *   file over `maxBytes`. Telegram lets a bot download up to 20 MB. A Bot API server in local mode
 *   (`--local`) is not supported: it answers with a path on its own disk, which is refused.
 * - **Webhook.** 405 for anything but `POST`; 401 when `X-Telegram-Bot-Api-Secret-Token` is missing
 *   or wrong, compared in constant time before the body is read; 413 over 1 MiB; 400 for a body
 *   arktype does not accept as an update. A handler that throws goes to `onError` and the answer is
 *   still 200, because any other status makes Telegram send the update again.
 * - **Routing.** A registered command wins (`/cancel` can always end a conversation), then a
 *   callback route by `prefix` or `prefix:`, then a running conversation, then the `text` handler.
 *   With `username` set, `/start@other_bot` reaches no handler, not even a conversation or the
 *   `text` handler. A button press the handler did not answer is answered after it, also when the
 *   handler threw, so its spinner stops; a press the bot cannot route to a chat (inline mode) gets
 *   an empty answer. A new voice note or photo goes only to the `voice` or `photo` handler, in a
 *   conversation or not, and leaves the conversation's step as it is. A caption is never a command.
 * - **Conversations.** State is `{ name, step, data }` as JSON in the store passed in, one per person
 *   per chat, expiring after `ttlSec` (900 by default), so a restart or a second instance continues
 *   where the person left off. A step returns the next step, `{ done: true }`, or nothing to stay. A
 *   saved step that no longer exists is dropped.
 * - **Polling.** For development only. A failed call waits 1s, doubling up to 60s; an update whose
 *   handler threw still counts as read. Telegram refuses polling while a webhook is set, so call
 *   `deleteWebhook` first.
 * - **Not here.** Linking a Telegram account to a user, and any product's commands: those belong to
 *   the app.
 *
 * @module
 */

export {
  parseTelegramUpdate,
  TELEGRAM_API_BASE_URL,
  TELEGRAM_RETRY_POLICY,
  TelegramClient,
} from "./telegram-client.ts"
export type {
  TelegramAnswerCallbackQuery,
  TelegramBotCommand,
  TelegramCallbackQuery,
  TelegramCallOptions,
  TelegramChat,
  TelegramClientConfig,
  TelegramClientOptions,
  TelegramDownloadOptions,
  TelegramEditMessageText,
  TelegramErrorCode,
  TelegramFailure,
  TelegramInlineButton,
  TelegramInlineKeyboard,
  TelegramMessage,
  TelegramPhotoSize,
  TelegramResult,
  TelegramSendMessage,
  TelegramSetWebhook,
  TelegramSuccess,
  TelegramUpdate,
  TelegramUser,
  TelegramVoice,
} from "./telegram-client.ts"

export {
  claimTelegramUpdateId,
  createTelegramWebhookHandler,
  pollTelegramUpdates,
  TelegramBot,
} from "./telegram-bot.ts"
export type {
  TelegramBotOptions,
  TelegramContext,
  TelegramConversationControl,
  TelegramConversationData,
  TelegramConversationStore,
  TelegramHandler,
  TelegramPollingOptions,
  TelegramStepHandler,
  TelegramStepResult,
  TelegramUpdateIdClaim,
  TelegramUpdateIdOptions,
  TelegramUpdateStore,
  TelegramWebhookOptions,
} from "./telegram-bot.ts"
