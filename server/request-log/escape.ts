/**
 * Escaping for text that goes into a log line. Not an export of the package: the request log and
 * the base middleware share it.
 */

/**
 * What can end, redraw or fake a field of a log line: the C0 block, the space, the backslash,
 * `DEL`, the C1 block (which holds `NEL`), the direction controls (U+200E, U+200F,
 * U+202A–U+202E, U+2066–U+2069), and the Unicode line and paragraph separators.
 */
const ESCAPED =
  // deno-lint-ignore no-control-regex
  /[\x00-\x20\\\x7f-\x9f\u{200e}\u{200f}\u{202a}-\u{202e}\u{2066}-\u{2069}\u{2028}\u{2029}]/gu

const NAMED: Readonly<Record<string, string>> = {
  "\n": String.raw`\n`,
  "\r": String.raw`\r`,
  "\t": String.raw`\t`,
  "\\": String.raw`\\`,
}

/**
 * Make `text` safe to place in one log line as one field: a line break, a space, a direction
 * control or any other control character is written as visible text (`\n`, `\r`, `\t`, `\x20`,
 * `\x1b`, `\u202e`, `\u2028`), and a backslash as `\\`. So a caller-chosen value such as a
 * decoded request path can neither start a second line, nor push a forged status in front of the
 * real one, nor reorder what a terminal shows, nor pass a real backslash and `n` off as an escaped
 * line break. Every other character is kept as it is.
 */
export function escapeLogText(text: string): string {
  return text.replace(ESCAPED, (character) => {
    const named = NAMED[character]
    if (named !== undefined) return named
    const code = character.charCodeAt(0)
    return code <= 0xff
      ? `\\x${code.toString(16).padStart(2, `0`)}`
      : `\\u${code.toString(16).padStart(4, `0`)}`
  })
}
