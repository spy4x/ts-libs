# Changelog

Upgrade notes per release: what an app must do when it moves to that version. A new note goes in
its own file, `changelog.d/<slug>.md`, never by hand in this file: only `deno task release:bump`
writes it. A change to any `*_POSTGRES_*` export needs a note naming it (`deno task schemas:check`).

## Unreleased

## 1.186.1

### Upgrade

- `@spy4x/server/auth/oauth-google`: `readGoogleProfile` now sets `emailVerified: true` only when
  `email_verified` is boolean `true`, `email` is a valid address, and either the address ends in
  `@gmail.com` or `@googlemail.com` or `hd` is a non-empty string. `email` is still returned when
  present, and existing links matched by `sub` continue to sign in.
- `@spy4x/server/lockout`: `createLockout` accepts an optional `normalizeSubject` option applied
  before validation, store access, and device-token binding. The sign-in example now normalises
  addresses with `normalizeEmail` from `@spy4x/server/auth` before calling `begin`. Callers keyed
  by user-supplied strings should pass the normalised subject (or configure `normalizeSubject`)
  and reject empty or overlong inputs before `begin`, which throws `TypeError` for empty strings,
  strings over 255 characters, or non-safe integers.

## 1.181.0

### Upgrade

- `TelegramBot` from `@spy4x/integrations/telegram` routes voice notes and photos with `.voice()`
  and `.photo()`, and `TelegramClient.downloadFile` downloads their files under a size limit you
  set.
- `TelegramErrorCode` has a new code, `too_large`, which only `downloadFile` returns: a `switch`
  that must cover every code needs a case for it.
- `parseTelegramUpdate`, the webhook handler and polling now refuse an update whose `voice`,
  `photo`, `caption` or `media_group_id` has the wrong shape.

## 1.180.0

### Upgrade

- `@spy4x/integrations/llm`: a `user` message takes `images` (JPEG, PNG or WebP, 10 MiB
  together). A spend guard must count the new `SpendRequest.imageBytes`.
- `@spy4x/bank-statements/entry`: `readReceipt` reads a receipt photo into the same draft as
  `readEntry`.

## 1.179.0

### Upgrade

- `createLogger` now ignores an error's own `toJSON()`, so extra fields it added, or a message it
  redacted, no longer apply: log the fields you need by name.

## 1.178.0

### Upgrade

- `discoverMigrations` and `runMigrations` from `@spy4x/server/db` now order migration files by
  naming era: other names, then `t_YYYY_MM_DD_HHMMSS_`, then `YYYY_MM_DD_HHMMSS_`. A folder that
  uses only one naming style keeps its order. A folder that already mixes `YYYY_MM_DD_HHMMSS_` names
  with others, or `t_` names with names that sort after `t_`, can run them in a new order on a fresh
  database, so check it. Applied migrations are never rerun.

## 1.168.0

### Upgrade

- `serve` from `@spy4x/platform/server/serve` has a new option, `maxWebSocketMessageBytes`: the
  largest WebSocket message a client may send, enforced while the message arrives. Set it on every
  server that upgrades sockets, such as `128 * 1024` for an app that keeps `ConnectionRegistry`'s
  default `maxMessageBytes` of 64 KiB. On Deno that server runs on `node:http` and `ws`, needs
  `--allow-env=WS_NO_BUFFER_UTIL,WS_NO_UTF_8_VALIDATE`, and answers plain requests more slowly than
  `Deno.serve`, so give the sockets a port of their own (the module's second example). An app that
  does not set it runs as before.
- `parseZenmoney` in `@spy4x/bank-statements/app-exports` now sets `foreignAmount` on a transfer
  between two accounts of one currency when the amount that arrived is not the amount sent. An app
  that ignores `foreignAmount` when `foreignCurrency` equals `currency` must credit it to the
  receiving account.
- `parseYnab` in `@spy4x/bank-statements/app-exports` now also reads the tab-separated
  `Register.tsv` that YNAB writes for a currency with a decimal comma, alone or in the zip. An app
  that checks file endings must accept `.tsv`.

## 1.165.0

### Upgrade

- `BillingEvent` from `@spy4x/billing` now includes `RefundEvent`. Add a case for
  `BillingEventType.PaymentRefunded` to exhaustive switches. If your handler assumes every event
  without a subscription or a purchase has a payment, narrow with `"payment" in event` before
  reading `event.payment`. To receive it, subscribe the webhook endpoint to `charge.refunded`.

## 1.164.0

### Upgrade

- `SUBSCRIBERS_POSTGRES_SCHEMA` now includes `subscriber_send_failures`. Before upgrading existing
  newsletter workers, run `SUBSCRIBERS_SEND_FAILURES_POSTGRES_SCHEMA` from
  `@spy4x/server/subscribers/postgres` as a new migration. Upgrade workers together so that older
  workers cannot retry permanent refusals.
- Upgrade newsletter workers that share a file log together. An older worker reads a refusal in
  the journal as a delivery and skips that address for the rest of the issue.

## 1.160.1

### Upgrade

- `SUBSCRIBERS_SEND_RECIPIENTS_POSTGRES_SCHEMA` (from `@spy4x/server/subscribers/postgres`): the
  `subscriber_send_recipients` table is new and included in `SUBSCRIBERS_POSTGRES_SCHEMA`. An app
  that already ran `SUBSCRIBERS_POSTGRES_SCHEMA` must run
  `SUBSCRIBERS_SEND_RECIPIENTS_POSTGRES_SCHEMA` as a new migration before upgrading. Without it
  newsletter sends fail with `relation "subscriber_send_recipients" does not exist`. Sends started
  before the upgrade still honour marks stored in `subscriber_sends.recipients`.
- `QuotaPolicy.name` now prefixes counter keys. If your policy already has a `name` field for
  another purpose, rename that field before upgrading to keep using the existing counters.
- `S3Storage` and `signS3Request` (from `@spy4x/server/storage`) now refuse an `endpoint` /
  `S3_ENDPOINT` carrying a path, query, or fragment (`StorageError` with `invalid_config`). Remove
  any path, query, or fragment from `S3_ENDPOINT` or `endpoint` before upgrading.
- `S3Storage.delete` and `S3Storage.abortMultipartUpload` (from `@spy4x/server/storage`) now throw
  `StorageError` (`request_failed`) on a 404 `NoSuchBucket` instead of succeeding.

## 1.159.0

### Upgrade

- `sendUmamiEvent` and `submitIndexNow` now send `redirect: "manual"` and report HTTP redirects
  (including `307` and `308`, and `opaqueredirect`) as failures instead of following them.
- `parseFireflyIii` in `@spy4x/bank-statements/app-exports` now reads withdrawals to a liability
  account and deposits from a liability account (between asset or liability accounts) as transfers
  instead of entries.

## 1.157.0

### Upgrade

- `@spy4x/server/mcp-oauth` accepts clients with a secret: return them from your
  `ClientMetadataSource` with `secretHash` and set `confidentialClients: true`. Without the option
  such clients are refused. Stores need no migration. With the option on, a `clientId` need not be
  a URL, so code that calls `new URL(grant.clientId)` must stop.
- A server with one resource now uses it when an authorization request has no `resource`, where it
  answered `invalid_target` before.
- A revoked grant's marker now stays in the store for `grantTtlMs` (90 days by default) when that is
  longer than the token lifetimes. It was 30 days by default.
- To draw the error pages of `/authorize` yourself, pass `renderError`. Without it they stay plain
  text. For your own font or logo on these pages and the consent page, set `ownOriginAssets: true`.
- The issuer and a resource may now be plain `http:` on a name under `.localhost`, for local
  tests. Redirect URIs may not.

## 1.154.0

### Upgrade

- To use `PostgresOAuthStore`, run `MCP_OAUTH_POSTGRES_SCHEMA` from
  `@spy4x/server/mcp-oauth/postgres-store` once in the application's schema.

## 1.151.0

### Upgrade

- `BillingEvent` from `@spy4x/billing` now includes `PurchaseEvent`. Add a case for
  `BillingEventType.PurchaseCompleted` to exhaustive switches. If your handler assumes every
  event without a subscription has a payment, narrow with `"payment" in event` before reading
  `event.payment`.

## 1.147.0

### Upgrade

- `SUBSCRIBERS_SEND_LOCKS_POSTGRES_SCHEMA` (from `@spy4x/server/subscribers/postgres`): the
  `subscriber_send_locks` table is new. An app that ran `SUBSCRIBERS_POSTGRES_SCHEMA` before 1.147.0
  runs `SUBSCRIBERS_SEND_LOCKS_POSTGRES_SCHEMA` as a new migration before upgrading. Without it
  every newsletter send fails with `relation "subscriber_send_locks" does not exist`.
