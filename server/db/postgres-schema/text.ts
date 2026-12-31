/**
 * Text helpers shared by the renderers: ordering, file names and statements.
 *
 * Identifiers and literals are quoted by the server (`quote_ident`, `quote_literal`) while the
 * catalog is read, so nothing here quotes SQL.
 *
 * @module
 */

/** Order by UTF-16 code unit, so no database collation or locale decides the text. */
export function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** A sorted copy of `items`, ordered by `key` with {@link compare}. */
export function sorted<T>(items: readonly T[], key: (item: T) => string): T[] {
  return [...items].sort((a, b) => compare(key(a), key(b)))
}

/**
 * A name as one file-name segment. Keeps `[a-z0-9_-]` and percent-encodes every other UTF-8 byte,
 * upper case too, so two names cannot collide on a case-insensitive disk or leave the folder.
 */
export function pathSegment(name: string): string {
  return Array.from(new TextEncoder().encode(name), (byte) => {
    const char = String.fromCharCode(byte)
    return /[a-z0-9_-]/.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`
  }).join("")
}

/** Keep a name or definition on one line of a `--` comment or of the index. */
export function oneLine(text: string): string {
  return text.replaceAll("\r", "\\r").replaceAll("\n", "\\n")
}

/** `COMMENT ON <target>`, or nothing when the object has none. `literal` is already quoted. */
export function comment(target: string, literal: string | null): string[] {
  return literal === null ? [] : [`COMMENT ON ${target} IS ${literal};`]
}

/** A file's text: one statement per line, a blank line between non-empty sections. */
export function fileText(sections: string[][]): string {
  const filled = sections.filter((lines) => lines.length > 0)
  return filled.map((lines) => lines.join("\n")).join("\n\n") + "\n"
}
