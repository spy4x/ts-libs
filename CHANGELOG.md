# Changelog

Upgrade notes per release: what an app must do when it moves to that version. A change to any
`*_POSTGRES_*` export needs a bullet under `## Unreleased` > `### Upgrade` naming it
(`deno task schemas:check`).

## Unreleased

## 1.148.0

### Upgrade

- `SUBSCRIBERS_SEND_LOCKS_POSTGRES_SCHEMA` (from `@spy4x/server/subscribers/postgres`): the
  `subscriber_send_locks` table is new. An app that ran `SUBSCRIBERS_POSTGRES_SCHEMA` before 1.148.0
  runs `SUBSCRIBERS_SEND_LOCKS_POSTGRES_SCHEMA` as a new migration before upgrading. Without it
  every newsletter send fails with `relation "subscriber_send_locks" does not exist`.
