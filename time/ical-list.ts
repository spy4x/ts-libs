/** Split a raw list value on commas that are not escaped with a backslash. */
export function splitList(value: string): string[] {
  const parts: string[] = []
  let start = 0
  for (let index = 0; index < value.length; index++) {
    if (value[index] === "\\") index++
    else if (value[index] === ",") {
      parts.push(value.slice(start, index))
      start = index + 1
    }
  }
  parts.push(value.slice(start))
  return parts
}
