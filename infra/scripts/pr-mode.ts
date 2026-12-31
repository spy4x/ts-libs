const docs = /^(README|CONTRIBUTING|CHANGELOG|docs\/testing)\.md$/
const source = /^(time|search|tasks)\/(README\.md|[a-z][a-z0-9_-]*(\.test)?\.ts)$/
const sensitive =
  /migrat|schema|pay|bill|auth|(sign|log)[-_]?in|token|session|credential|password|config/i

/** Read git diff --no-renames --name-only -z. Require a complete, nonempty allowlisted diff. */
export function prMode(paths: string) {
  if (!paths.endsWith("\0")) return "full"
  const ordinary = paths.slice(0, -1).split("\0").every((path) =>
    docs.test(path) || (source.test(path) && !sensitive.test(path))
  )
  return ordinary ? "quick" : "full"
}

if (import.meta.main) {
  console.log(prMode(await Deno.readTextFile(Deno.args[0])))
}
