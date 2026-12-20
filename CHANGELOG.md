# Changelog

Upgrade notes per release: what an app must do when it moves to that version. A change to any
`*_POSTGRES_*` export needs a bullet under `## Unreleased` > `### Upgrade` naming it
(`deno task schemas:check`).

## Unreleased

### Added

- `readTurnstileSetup` (from `@spy4x/server/http/turnstile`) takes `{ production: true }` as a
  second argument and then throws on one of Cloudflare's testing keys, which pass every token.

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
