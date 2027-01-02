- `@spy4x/server/auth/oauth-google`: `readGoogleProfile` now sets `emailVerified: true` only when
  `email_verified` is boolean `true`, `email` is a valid address, and either the address ends in
  `@gmail.com` or `@googlemail.com` or `hd` is a non-empty string. `email` is still returned when
  present, and existing links matched by `sub` continue to sign in.
