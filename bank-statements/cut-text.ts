/**
 * The first `max` UTF-16 code units of `text`, one fewer when the last would be the first half of
 * an emoji or other surrogate pair. Half a character is not well-formed text, and stores such as
 * Postgres `jsonb` refuse it.
 */
export function cutText(text: string, max: number): string {
  const cut = text.slice(0, max)
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut
}
