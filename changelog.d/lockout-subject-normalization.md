- `@spy4x/server/lockout`: `createLockout` accepts an optional `normalizeSubject` option applied
  before validation, store access, and device-token binding. The sign-in example now normalises
  addresses with `normalizeEmail` from `@spy4x/server/auth` before calling `begin`. Callers keyed
  by user-supplied strings should pass the normalised subject (or configure `normalizeSubject`)
  and reject empty or overlong inputs before `begin`, which throws `TypeError` for empty strings,
  strings over 255 characters, or non-safe integers.
