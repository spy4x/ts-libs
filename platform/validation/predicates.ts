/**
 * Reusable arktype predicates for untrusted text: the two control-character refinements, the
 * honeypot field, and the time-zone probe.
 *
 * Control characters are what make CRLF/header injection possible: a value carrying LF can end the
 * header it is written into and start an attacker-authored one. Two different sets are needed
 * because the two destinations have different rules — a *header* value admits no control character
 * at all, while stored *free text* must keep accepting TAB, LF and CR or a multi-line note becomes
 * illegal. {@link hasHeaderControlCharacters} and {@link hasTextControlCharacters} are exactly that
 * asymmetry, and a value can be safe for one and unsafe for the other.
 *
 * {@link honeypotField} requires the honeypot field present *and* empty, since a filled one (a bot,
 * or an accessibility autofill) is the anti-bot signal the field exists for, and {@link isHoneypotFilled}
 * gives the caller the positive signal it can act on.
 *
 * A caveat on messages: arktype appends the offending value to a refinement message
 * (`must be empty (was "http://spam.example")`). That is the right copy for a form field, and it
 * means an arktype message must **never** be surfaced for a value holding secret material — the
 * recipient would read the secret straight out of the error. A secret needs a constant message
 * instead.
 *
 * Arktype predicates for untrusted text: `headerSafeString`, `textSafeString`, `honeypotField`,
 * `timeZoneName`, and `emailAddress` with its plain check `isEmailAddress`. The email check is
 * `isAddress` from `@spy4x/email/address` plus that module's exported 254-character limit,
 * `MAX_ADDR_SPEC_LENGTH`, not a second pattern or a second number, so a form and the sender agree on
 * what an address is; `platform` imports `email` and never the other way round.
 *
 * @module
 */

import { Type, type } from "arktype"
import { isValidTimeZone } from "@spy4x/time/tz"
import { parseBareAddress } from "@spy4x/email/address"

/** Highest ASCII control code point, inclusive: the C0 block. */
export const HEADER_MAX_CODE_POINT = 31

/** ASCII `DEL`. Still a control character, and not part of the contiguous C0 block. */
export const DEL_CODE_POINT = 127

/**
 * Control code points free text is allowed to keep: TAB, LF and CR.
 *
 * These three are what makes multi-line prose legal. Everything else in C0 has no legitimate place
 * in a note or a name.
 */
export const TEXT_ALLOWED_CODE_POINTS: readonly number[] = [9, 10, 13]

/**
 * Iterate `value` by code point and return the first character `isForbidden` rejects, if any.
 *
 * Iteration is by code point (`for...of`): an astral
 * character such as an emoji arrives as one code point above `0xFFFF`, never as its two surrogate
 * halves — so a surrogate (`>= 0xD800`) can not be mistaken for a control character. A code-unit
 * regex would be equivalent *only* because every code point in these ranges is in the BMP, which is
 * a property of the ranges and not something to rely on.
 */
function firstForbiddenCharacter(
  value: string,
  isForbidden: (codePoint: number) => boolean,
): string | undefined {
  for (const character of value) {
    const codePoint = character.codePointAt(0)
    if (codePoint !== undefined && isForbidden(codePoint)) return character
  }
  return undefined
}

/** Last C1 control code point, inclusive: the C1 block runs from just after `DEL` to `U+009F`. */
const C1_MAX_CODE_POINT = 0x9f

/** `U+2028 LINE SEPARATOR` and `U+2029 PARAGRAPH SEPARATOR`: line breaks to many parsers. */
const UNICODE_LINE_BREAKS: readonly number[] = [0x2028, 0x2029]

/**
 * True when `value` contains a code point ≤ 31, 127 to 159 (`DEL` and the C1 controls), or
 * U+2028/U+2029 — unsafe in any HTTP header.
 *
 * Deliberately stricter than {@link hasTextControlCharacters}: a header value has no legitimate
 * multi-line form, so TAB, LF and CR are rejected here even though free text keeps them. A C1
 * control reaches the wire as one raw byte (`Headers` sends code points below 256 as Latin-1), and
 * U+0085 (`NEL`) and the two Unicode separators end a line for some log readers and parsers.
 */
export function hasHeaderControlCharacters(value: string): boolean {
  return firstForbiddenCharacter(
    value,
    (codePoint) =>
      codePoint <= HEADER_MAX_CODE_POINT ||
      (codePoint >= DEL_CODE_POINT && codePoint <= C1_MAX_CODE_POINT) ||
      UNICODE_LINE_BREAKS.includes(codePoint),
  ) !== undefined
}

/**
 * True when `value` contains a code point ≤ 31 other than TAB/LF/CR, or 127 — unsafe in stored
 * free text.
 *
 * The exceptions are what keep multi-line notes legal; NUL and DEL stay forbidden, because a
 * truncating sink (C string, SQL parameter, log line) treats NUL as a terminator and DEL as
 * invisible noise.
 */
export function hasTextControlCharacters(value: string): boolean {
  return firstForbiddenCharacter(
    value,
    (codePoint) =>
      (codePoint <= HEADER_MAX_CODE_POINT && !TEXT_ALLOWED_CODE_POINTS.includes(codePoint)) ||
      codePoint === DEL_CODE_POINT,
  ) !== undefined
}

/**
 * True when a honeypot field was filled in, i.e. the submission is very likely automated.
 *
 * Any non-empty value counts, whitespace included: a bot that fills `" "` is still a bot, and
 * trimming first would turn that signal into a silent acceptance. The caller decides what to do with the signal (reject, or accept into a spam
 * queue); this predicate only reports it.
 */
export function isHoneypotFilled(value: string): boolean {
  return value !== ""
}

/**
 * True when `Intl.DateTimeFormat` accepts `value` as a time zone.
 *
 * A deprecated call-through to `@spy4x/time/tz`'s {@link isValidTimeZone}.
 *
 * @deprecated Use `isValidTimeZone` from `@spy4x/time/tz`.
 */
export function isValidTimeZoneName(value: string): boolean {
  return isValidTimeZone(value)
}

/**
 * True when `value` is a bare email address (`jane@example.com`, no display name) that
 * `@spy4x/email` would send to: a dot-atom local part and a dotted domain of at least two labels
 * (`user@localhost` is refused), a local part of at most 64 characters, and at most
 * `MAX_ADDR_SPEC_LENGTH` (254) characters in all, the limit
 * `@spy4x/email/address` exports.
 *
 * One rule, not two: this is `parseBareAddress` from `@spy4x/email/address`, so a form that accepts
 * an address here never meets a different verdict when the address reaches the sender. That
 * includes its 64-character limit on the local part, and the order of its checks: a look-alike such
 * as the Kelvin sign (U+212A), which lowercases to an ASCII `k`, is refused before any lowercasing.
 * The dependency runs `platform` to `email`, and `email` imports nothing from `platform`, so there
 * is no cycle. A `%` in the local part is accepted, as RFC 5322 does. `value` is checked as given,
 * so surrounding whitespace is refused; trim and lowercase it first, as a form would.
 */
export function isEmailAddress(value: string): boolean {
  return value === value.trim() && parseBareAddress(value) !== null
}

/**
 * `string` that is safe to place in a header value (no control characters at all).
 *
 * The message is pinned with `ctx.mustBe`: a bare second-argument message function is **ignored** by
 * arktype 2.2.3, and arktype's anonymous-predicate default says nothing a user can act on. A
 * `narrow` callback has to call `ctx.mustBe` itself — the context is arktype's internal state, not a
 * plain error factory that can be passed around.
 */
export const headerSafeString: Type<string> = type("string").narrow((value, ctx) =>
  !hasHeaderControlCharacters(value) || ctx.mustBe("contains a control character")
)

/** `string` that is safe as free text: TAB, LF and CR are allowed. */
export const textSafeString: Type<string> = type("string").narrow((value, ctx) =>
  !hasTextControlCharacters(value) || ctx.mustBe("contains a control character")
)

/**
 * The honeypot field: present and an empty string.
 *
 * The `value is ""` predicate is what makes the inferred type `""` rather than `string`, so a
 * caller holding a non-empty honeypot can not assign it to this schema's output.
 */
export const honeypotField: Type<""> = type("string").narrow(
  (value: string, ctx): value is "" => value === "" || ctx.mustBe("must be empty"),
)

/** A time zone name `Intl` accepts. */
export const timeZoneName: Type<string> = type("string").narrow((value, ctx) =>
  isValidTimeZone(value) || ctx.mustBe("must be a recognised IANA time zone name")
)

/** A bare email address {@link isEmailAddress} accepts. */
export const emailAddress: Type<string> = type("string").narrow((value, ctx) =>
  isEmailAddress(value) || ctx.mustBe("a valid email address")
)

/** A string `headerSafeString` accepts: no control characters, so safe in a header value. */
export type HeaderSafeString = typeof headerSafeString.infer
/** A string `textSafeString` accepts: safe as free text, with TAB, LF and CR allowed. */
export type TextSafeString = typeof textSafeString.infer
/** A form honeypot field's value `honeypotField` accepts: empty, as a person leaves it. */
export type HoneypotField = typeof honeypotField.infer
/** An IANA time zone name `timeZoneName` accepts, such as `Europe/Berlin`. */
export type TimeZoneName = typeof timeZoneName.infer
/** An email address `emailAddress` accepts. */
export type ValidEmailAddress = typeof emailAddress.infer
