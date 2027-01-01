- `TelegramBot` from `@spy4x/integrations/telegram` routes voice notes and photos with `.voice()`
  and `.photo()`, and `TelegramClient.downloadFile` downloads their files under a size limit you
  set.
- `TelegramErrorCode` has a new code, `too_large`, which only `downloadFile` returns: a `switch`
  that must cover every code needs a case for it.
- `parseTelegramUpdate`, the webhook handler and polling now refuse an update whose `voice`,
  `photo`, `caption` or `media_group_id` has the wrong shape.
