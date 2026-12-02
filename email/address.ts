/**
 * Mailbox parsing for the `From` header and the recipient list.
 *
 * Both the parser and the formatter exist because a display name is attacker-
 * adjacent input the moment it reaches a header: `Name\r\nBcc: victim@…` is a
 * syntactically ordinary display name to a naive `slice` and a forged header to
 * every mail server. Nothing here interpolates a raw string into a header — the
 * caller gets a structured {@link EmailAddress} and the transport decides how to
 * encode it, which is also what makes a non-ASCII name come out as RFC 2047
 * instead of as mojibake.
 *
 * Deliberately stricter than RFC 5322 in two places, both documented at
 * {@link parseAddress}: control characters are rejected outright, and the domain
 * must carry at least one dot.
 *
 * A mailbox is validated at the boundary, and one bad entry in a recipient list
 * fails the whole message rather than dropping that entry:
 *
 * - An addr-spec must be a dot-atom local part at a **dotted domain**. The domain
 *   rule is stricter than RFC 5322 on purpose: `user@localhost` is legal and no relay
 *   outside a test container delivers it, so a bare-host address is nearly always a
 *   truncated value. Reject it loudly and the truncation is visible; accept it and it
 *   bounces.
 * - A control character is rejected outright, anywhere in a mailbox, subject or
 *   attachment filename/content type. `Name\r\nBcc: victim@example.com` is a
 *   plausible-looking display name and a forged header, so it never reaches a header.
 *   A mailbox is held to a stricter rule: the C1 range (NEL, U+0085, among them) and
 *   the Unicode line and paragraph separators U+2028 and U+2029 are refused there
 *   too. A subject, filename or content type keeps the C0-and-DEL rule, because a
 *   U+2028 from a word processor or a C1 character from mis-decoded Windows-1252 is
 *   common in a subject and nodemailer encodes it safely.
 * - An addr-spec longer than 254 characters is refused: it does not fit an SMTP
 *   path, and it would render a header line over the 998-character limit. The limit
 *   is exported as `MAX_ADDR_SPEC_LENGTH` from `@spy4x/email/address`; `isAddress`
 *   checks only the pattern, so a caller pairing it with a length check reads it there.
 * - A form field that must hold only an address goes through `parseBareAddress`: it
 *   trims and lowercases the value and returns `null` for anything but a bare
 *   addr-spec of at most 254 characters with a local part of at most 64. A display
 *   name is refused, so a caller's words never reach a `To:` line.
 * - `isExampleAddress` is true for an address on a domain reserved for examples
 *   (`example.com`, `.net`, `.org`, their subdomains and the `.example` top-level
 *   domain), which takes no mail. A sender skips them instead of bouncing, for
 *   example a demo's fake subscribers. `.test` stays mailable for tests.
 * - A display name containing a comma is accepted unquoted (`Doe, Jane <jane@example.com>`)
 *   and re-emitted quoted. Non-ASCII names travel to the transport as structured
 *   fields, so nodemailer encodes them per RFC 2047 instead of emitting mojibake.
 *
 * @module
 */

/** A parsed mailbox: the addr-spec, plus the display name that preceded it. */
export interface EmailAddress {
  /** The addr-spec, e.g. `jane@example.com`, never quoted and never wrapped in angle brackets. */
  address: string
  /** Display name with its surrounding quotes removed. Absent when the input carried none. */
  name?: string
}

/** The recipient list after parsing: deduplicated, with what was dropped recorded. */
export interface ParsedRecipients {
  /** Recipients in input order, first occurrence wins, compared case-insensitively. */
  addresses: EmailAddress[]
  /** Addresses dropped as duplicates, as they appeared after the first occurrence. */
  duplicates: string[]
}

/**
 * A dot-atom local part, then a dotted domain of at least two labels.
 *
 * The single-label domain rejection is the deliberate deviation from RFC 5322:
 * `user@localhost` is a valid addr-spec, and no SMTP relay outside a test
 * container will deliver it, so a bare-host address is nearly always a truncated
 * value. Failing it loudly at the boundary beats a silent bounce.
 */
const ADDRESS_PATTERN =
  /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/

/**
 * Characters that can terminate a header line, a header block, or the message
 * body: the C0 range and DEL. Matching the C0 range is the point, so
 * `no-control-regex` is suppressed rather than worked around with a `\p{Cc}`
 * property escape — the explicit range is what a reader needs to see here.
 */
// deno-lint-ignore no-control-regex
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/

/**
 * Characters refused in a mailbox on top of {@link CONTROL_CHARACTER_PATTERN}:
 * the C1 range (NEL, U+0085, among them) and the Unicode line and paragraph
 * separators U+2028 and U+2029.
 *
 * nodemailer encodes them inside a header, so they inject nothing there. They are
 * refused in a mailbox because no real address or display name carries one, and a
 * log line or a JSON consumer may read any of them as a line break. A subject or an
 * attachment filename keeps the C0-only rule: a U+2028 from a word processor or a
 * C1 character from mis-decoded Windows-1252 text is common there, and refusing it
 * would fail a send that has always worked.
 */
const MAILBOX_LINE_BREAK_PATTERN = /[\u0080-\u009f\u2028\u2029]/

/**
 * Longest addr-spec, in characters, that fits a `RCPT TO` path (RFC 5321 §4.5.3.1.3: 256 with the
 * angle brackets). {@link parseAddress} and {@link parseAddresses} refuse a longer one;
 * {@link isAddress} checks only the pattern, so a caller that pairs it with a length check reads
 * this rather than repeating 254.
 */
export const MAX_ADDR_SPEC_LENGTH = 254

/**
 * Characters that force a display name to be emitted as a quoted-string.
 *
 * A plain space is deliberately absent: `Jane Doe` is a legal unquoted phrase,
 * and quoting it would change nothing for the recipient while making the value
 * harder to read in a log. Whitespace at the edges and the control characters are
 * handled separately in {@link needsQuoting}, so this set stays the RFC 5322
 * `specials` list and nothing else.
 */
const QUOTING_TRIGGER_PATTERN = /[()<>@,;:\\"[\]]/

/**
 * Reject a value that carries a control character — CR and LF above all.
 *
 * A CRLF in a header value injects an arbitrary header: `"Jane\r\nBcc: victim@example.com"`
 * becomes two headers, and the second one is the attacker's. `NUL` and the rest
 * of the C0 set are rejected with it because no header field may contain them
 * either, and the check is on the parsed value rather than on the interpolated
 * header so it cannot be bypassed by a later refactor of the header layout.
 *
 * Only the C0 range and DEL are checked here; a mailbox is held to the stricter
 * rule in {@link parseAddress}.
 *
 * @throws {TypeError} when `value` contains a C0 control character or DEL.
 */
export function assertNoControlCharacters(value: string, what: string): void {
  if (CONTROL_CHARACTER_PATTERN.test(value)) {
    throw new TypeError(
      `${what} contains a control character (${
        locate(value, CONTROL_CHARACTER_PATTERN)
      }), which would inject a header`,
    )
  }
}

/**
 * Where `pattern` first matches `value`, as `U+000D at index 4`.
 *
 * Errors end up in logs, so they name the refused character and its place, never
 * the value: a mailbox is personal data, and a quoted value would also carry the
 * very line break it refused.
 */
function locate(value: string, pattern: RegExp): string {
  const at = value.search(pattern)
  const code = value.charCodeAt(at).toString(16).toUpperCase().padStart(4, "0")
  return `U+${code} at index ${at}`
}

/**
 * Parse `Name <addr>` or a bare addr-spec into its parts.
 *
 * Accepts the forms a caller actually has: `jane@example.com`,
 * `Jane Doe <jane@example.com>`, `"Doe, Jane" <jane@example.com>`, `Jörg <j@example.com>`.
 * A display name containing a comma is accepted unquoted — that is what a
 * hand-written config value looks like — but it is re-emitted
 * quoted by {@link formatAddress}, because a bare comma splits the header into
 * two mailboxes at the first server that parses it strictly.
 *
 * @throws {TypeError} on a C0 or C1 control character, DEL, U+2028 or U+2029, an
 * unbalanced `<`/`>`, a quote that does not wrap the whole name, trailing text
 * after `>`, an addr-spec longer than 254 characters, or an addr-spec that
 * {@link ADDRESS_PATTERN} rejects.
 */
export function parseAddress(value: string): EmailAddress {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(
      `Expected a non-empty mailbox, got ${
        typeof value === "string" ? "a blank string" : typeof value
      }`,
    )
  }
  assertNoControlCharacters(value, "Mailbox")
  if (MAILBOX_LINE_BREAK_PATTERN.test(value)) {
    throw new TypeError(
      `Mailbox contains a C1 control character or a line separator (${
        locate(value, MAILBOX_LINE_BREAK_PATTERN)
      }), which no address or display name carries`,
    )
  }

  const trimmed = value.trim()
  // A quoted display name may hold `<` and `>`; the addr-spec starts after it.
  const open = trimmed.indexOf("<", quotedPrefixEnd(trimmed))
  const close = trimmed.lastIndexOf(">")

  if (open === -1 && close === -1) {
    return { address: assertAddrSpec(trimmed) }
  }

  if (open === -1 || close === -1 || close < open || close !== trimmed.length - 1) {
    throw new TypeError(
      `Malformed mailbox, expected "Name <addr>" or a bare addr-spec: unbalanced "<" or ">", ` +
        `or text after ">"`,
    )
  }

  const rawName = trimmed.slice(0, open).trim()
  const address = assertAddrSpec(trimmed.slice(open + 1, close).trim())

  if (rawName === "") return { address }
  if (!rawName.startsWith('"') && rawName.includes("<")) {
    throw new TypeError(`Malformed display name: an unquoted name holds "<"`)
  }

  const name = unquoteDisplayName(rawName)
  return name === "" ? { address } : { address, name }
}

/**
 * Parse a recipient list, deduplicating case-insensitively.
 *
 * An address that fails to parse fails the whole list: the alternative is
 * sending to the subset that happened to be well-formed, which looks like a
 * successful send and silently drops a recipient. Nothing here decides what to
 * do about that — it throws, and the transport turns it into a failed
 * {@link SendResult} before any bytes leave the process.
 *
 * @throws {TypeError} on an empty list, or on the first unparsable entry.
 */
export function parseAddresses(values: string | readonly string[]): ParsedRecipients {
  const list = typeof values === "string" ? [values] : values
  if (list.length === 0) {
    throw new TypeError("At least one recipient is required")
  }

  const addresses: EmailAddress[] = []
  const duplicates: string[] = []
  const seen = new Set<string>()

  for (const value of list) {
    const parsed = parseAddress(value)
    const key = parsed.address.toLowerCase()
    if (seen.has(key)) {
      duplicates.push(parsed.address)
      continue
    }
    seen.add(key)
    addresses.push(parsed)
  }

  return { addresses, duplicates }
}

/**
 * Render a mailbox for a log line or a plain-text body.
 *
 * Quotes the display name when it contains a character that would otherwise end
 * it — the comma in `Doe, Jane` above all — and escapes the two characters a
 * quoted-string treats specially. Non-ASCII stays literal: this is for humans
 * reading a string, while the raw name travels to the transport as a separate
 * field so it can be RFC 2047 encoded there.
 */
export function formatAddress(address: EmailAddress): string {
  const name = address.name
  if (name === undefined || name === "") return address.address

  if (!needsQuoting(name)) return `${name} <${address.address}>`

  const escaped = name.replaceAll("\\", "\\\\").replaceAll('"', '\\"')
  return `"${escaped}" <${address.address}>`
}

/** True when `value` is an addr-spec this module will send to. */
export function isAddress(value: string): boolean {
  return ADDRESS_PATTERN.test(value)
}

/** The second-level domains RFC 2606 reserves for examples; none of them takes mail. */
const EXAMPLE_DOMAINS = ["example.com", "example.net", "example.org"]

/**
 * True when `address` is on a domain RFC 2606 reserves for examples: `example.com`, `example.net`,
 * `example.org`, a subdomain of one, or the `.example` top-level domain. No mail is delivered
 * there, so a sender that skips these addresses avoids a bounce per fake recipient, such as a
 * demo's seeded subscribers. `.test` is not one: tests and development may mail it.
 */
export function isExampleAddress(address: string): boolean {
  const host = address.slice(address.lastIndexOf("@") + 1).toLowerCase().replace(/\.$/, "")
  return host.endsWith(".example") ||
    EXAMPLE_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`))
}

/** Longest local part, in characters, that RFC 5321 §4.5.3.1.1 allows. */
const MAX_LOCAL_PART_LENGTH = 64

/**
 * The bare address a form field holds, trimmed and lowercased, or `null` when it holds anything
 * else.
 *
 * Use it at a trust boundary where only an addr-spec is wanted, such as a subscribe form. Unlike
 * {@link parseAddress} it never accepts a display name: `"Your account is locked" <victim@example.com>`
 * would otherwise carry the caller's words into a `To:` line. It also refuses a value that is not a
 * string, an address over {@link MAX_ADDR_SPEC_LENGTH} characters and a local part over 64, which
 * no relay delivers.
 *
 * The whole address is lowercased so one inbox is one entry in a list. RFC 5321 lets a server treat
 * the local part as case-sensitive, but no mainstream mailbox provider does, and a list that keeps
 * `Jane@` and `jane@` apart mails the same person twice.
 */
export function parseBareAddress(value: unknown): string | null {
  if (typeof value !== "string") return null
  const address = value.trim()
  if (address.length > MAX_ADDR_SPEC_LENGTH) return null
  if (address.indexOf("@") > MAX_LOCAL_PART_LENGTH) return null
  // Validate before lowercasing: a non-ASCII character such as U+212A KELVIN SIGN lowercases to
  // an ASCII letter and would turn a look-alike into a real mailbox.
  return isAddress(address) ? address.toLowerCase() : null
}

/**
 * Validate an addr-spec.
 *
 * The message names the rule, never the input: errors end up in logs, and an
 * address is personal data. A caller with several mailboxes names the field
 * (`to:`, `replyTo:`) around it.
 */
function assertAddrSpec(address: string): string {
  if (address.length > MAX_ADDR_SPEC_LENGTH) {
    throw new TypeError(
      `Email address is ${address.length} characters, over the ${MAX_ADDR_SPEC_LENGTH} limit`,
    )
  }
  if (!isAddress(address)) {
    throw new TypeError(
      "Invalid email address: expected a dot-atom local part at a dotted domain",
    )
  }
  return address
}

/**
 * Strip the quotes from a display name, rejecting a quote that does not wrap it.
 *
 * `"Doe, Jane"` becomes `Doe, Jane`, and `"a\"b"` becomes `a"b`. A quote inside an
 * unquoted phrase throws — `Doe "JJ" Smith` is exactly the shape a hand-rolled
 * header builder gets wrong, and guessing at the intent would put an unescaped `"`
 * in a header. The bare-quote scan runs before the escapes are resolved, so
 * `"a\"b"` survives while `"a"b"` still fails.
 */
/**
 * The index just past the closing quote when `value` opens with a quoted string,
 * else 0. A backslash escapes the next character, as in an RFC 5322 quoted-string.
 */
function quotedPrefixEnd(value: string): number {
  if (!value.startsWith('"')) return 0
  for (let at = 1; at < value.length; at++) {
    if (value[at] === "\\") at++
    else if (value[at] === '"') return at + 1
  }
  return 0
}

function unquoteDisplayName(rawName: string): string {
  const startsQuoted = rawName.startsWith('"')
  const endsQuoted = rawName.endsWith('"')

  if (!startsQuoted && !endsQuoted) {
    if (rawName.includes('"')) {
      throw new TypeError("Unbalanced quote in display name: a quote must wrap the whole name")
    }
    return rawName
  }

  if (!(startsQuoted && endsQuoted) || rawName.length < 2) {
    throw new TypeError("Unbalanced quote in display name: a quote must wrap the whole name")
  }

  const inner = rawName.slice(1, -1)
  let escaped = false
  for (const character of inner) {
    if (escaped) {
      escaped = false
      continue
    }
    if (character === "\\") {
      escaped = true
      continue
    }
    if (character === '"') {
      throw new TypeError('Unescaped quote in display name: escape it as \\"')
    }
  }

  return inner.replace(/\\(.)/g, "$1")
}

/**
 * True when a display name has to be emitted as a quoted-string.
 *
 * Three separate reasons, and collapsing them is how a header gets built wrong:
 * an RFC 5322 `specials` character would end the phrase early, leading or
 * trailing whitespace is not part of an unquoted phrase, and a control character
 * — which cannot arrive through {@link parseAddress} but can through a
 * hand-built {@link EmailAddress} — is never legal in a header.
 */
function needsQuoting(name: string): boolean {
  return QUOTING_TRIGGER_PATTERN.test(name) ||
    name !== name.trim() ||
    CONTROL_CHARACTER_PATTERN.test(name)
}
