// Masking patterns of `error-reporter.ts` that its tests time on their own, past the 4,000-character
// cut of `scrubText`. Not an entry point of the package.

/**
 * The credentials of an address with a space in its password, up to the `@`:
 * `scheme://user:pa ss@`. At most three spaces, a user name of letters, digits and `.%~+-`, and no
 * `/`, `?`, `#`, `@`, quote, `,` or `;` in the password, so an address followed by text or by a
 * field keeps it. Each run of spaces ends in a word, so a long run of spaces takes linear time.
 */
export const SPACE_IN_PASSWORD =
  /([a-z][a-z\d+.-]{0,30}:\/\/)[\w.%~+-]*:[^\s/?#@"',;]*(?:[ \t]+[^\s/?#@"',;]+){1,3}@/gi

/**
 * The credentials of an address without a scheme, up to the `@`: `//app:pass@db/app`,
 * `app:pass@db.example.com:5432/app`. The user name holds none of the characters that may stand
 * before it, so `url=app:pass@db` keeps `url=` and a long run of them takes linear time. The
 * password holds no `:`, quote, bracket, `,` or `;`, so a field name before an address
 * (`url:postgres://…`) is no user name. A package specifier (`npm:`, `jsr:`, `node:`) and a
 * `mailto:` link are not credentials.
 */
export const SCHEMELESS_CREDENTIALS =
  /(^|[\s"'(<[{=,;])(\/\/)?(?!(?:npm|jsr|node|mailto):)[^\s:@/"'<>()[\]{}=,;]+:(?!\/\/)[^\s@:"'<>()[\]{},;]*@/gi
