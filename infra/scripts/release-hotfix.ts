/** Push only the clean checkout's exact commit after every release check succeeds. */
export function releaseHotfix(
  args: string[],
  run: (command: string, ...args: string[]) => Pick<Deno.CommandOutput, "success" | "stdout">,
) {
  function checked(command: string, ...argv: string[]) {
    const { success, stdout } = run(command, ...argv)
    if (!success) throw new Error(`Failed: ${command} ${argv.join(" ")}`)
    return new TextDecoder().decode(stdout)
  }

  const [sha, tag] = args
  if (args.length !== 2 || !/^[0-9a-f]{40}$/.test(sha) || !tag.startsWith("v")) {
    throw new Error("Usage: deno task release:hotfix <full-merge-sha> v<version>")
  }
  if (checked("git", "rev-parse", "HEAD").trim() !== sha) throw new Error("HEAD differs from SHA")
  if (checked("git", "status", "--porcelain")) throw new Error("Dirty checkout")
  checked("git", "fetch", "--no-tags", "origin", "main")
  checked("git", "merge-base", "--is-ancestor", sha, "FETCH_HEAD")
  checked("deno", "task", "jsr:versions", tag)
  checked("deno", "task", "release:pass", sha)
  checked("git", "push", "origin", `${sha}:refs/tags/${tag}`)
}

if (import.meta.main) {
  releaseHotfix(
    Deno.args,
    (command, ...args) => new Deno.Command(command, { args, stderr: "inherit" }).outputSync(),
  )
}
