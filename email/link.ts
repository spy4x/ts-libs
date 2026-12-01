/**
 * The one link check `html.ts` and `letter.ts` share. Not an entry point: both modules call it on
 * every link they render.
 *
 * @module
 */

/** Schemes a mail client may follow from a link in a message. */
export const LINKABLE_SCHEMES = ["https:", "http:", "mailto:"]
/** Schemes an image in a message may load from. */
export const IMAGE_SCHEMES = ["https:", "http:"]

/**
 * Throw a `TypeError` unless `value` is an absolute URL with one of `schemes` and holds only
 * printable ASCII.
 *
 * The scheme is read with `URL`, not with a prefix test: `\njavascript:alert(1)`,
 * `JaVaScript:alert(1)` and `java\0script:alert(1)` all parse to the same scheme that a string
 * comparison would miss. A relative URL has no meaning in a message that is read outside any
 * page, so it is refused too.
 *
 * `URL` strips or encodes a character outside printable ASCII, but the message prints the raw
 * string, and a newline or a Unicode line separator (U+2028, U+2029, U+0085) there shows a second
 * line wherever a caller also prints the link into a plain-text part. `new URL(link).href` is
 * always printable ASCII, so an international domain or path passes once serialised that way.
 */
export function assertLink(value: string, name: string, schemes = LINKABLE_SCHEMES): void {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new TypeError(`${name} must be an absolute URL, got ${JSON.stringify(value)}`)
  }
  if (!schemes.includes(parsed.protocol)) {
    throw new TypeError(
      `${name} must use ${schemes.join(", ")}, got ${JSON.stringify(parsed.protocol)}`,
    )
  }
  if (hasUnsafeLinkChar(value)) {
    throw new TypeError(
      `${name} must contain only printable ASCII; serialise it with new URL().href`,
    )
  }
}

function hasUnsafeLinkChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x20 || code >= 0x7f) return true
  }
  return false
}
