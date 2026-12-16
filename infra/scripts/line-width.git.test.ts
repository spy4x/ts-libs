import { afterEach, beforeEach, describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"
import { join } from "@std/path"

import { longAddedLines, readDiff } from "./line-width.ts"

const long = "x".repeat(101)
const limit = "x".repeat(100)

async function git(dir: string, ...args: string[]): Promise<void> {
  const config = [
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=t",
    "-c",
    "commit.gpgsign=false",
  ]
  const { code, stderr } = await new Deno.Command("git", {
    args: [...config, ...args],
    cwd: dir,
    stdin: "null",
    stdout: "null",
    stderr: "piped",
  }).output()
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${new TextDecoder().decode(stderr)}`)
}

describe("readDiff in a repository", () => {
  let dir: string

  beforeEach(async () => {
    dir = await Deno.makeTempDir({ prefix: "line-width-" })
    await git(dir, "init", "-q", "-b", "main")
    await git(dir, "commit", "-q", "--allow-empty", "-m", "base")
    await git(dir, "update-ref", "refs/remotes/origin/main", "HEAD")
  })

  afterEach(async () => {
    await Deno.remove(dir, { recursive: true })
  })

  it("reports a long line of a file git does not track yet", async () => {
    await Deno.writeTextFile(join(dir, "new.ts"), `short\n${long}\n`)
    expect(longAddedLines(await readDiff(dir))).toEqual([{ path: "new.ts", line: 2, columns: 101 }])
  })

  it("reports a long line of a committed file whose name git quotes", async () => {
    await Deno.writeTextFile(join(dir, `q"t.ts`), `${long}\n`)
    await git(dir, "add", ".")
    await git(dir, "commit", "-q", "-m", "add")
    expect(longAddedLines(await readDiff(dir))).toEqual([{ path: `q"t.ts`, line: 1, columns: 101 }])
  })

  it("accepts a 100 column line in a CRLF file", async () => {
    await Deno.writeTextFile(join(dir, "crlf.ts"), `${limit}\r\n`)
    await git(dir, "add", ".")
    await git(dir, "commit", "-q", "-m", "add")
    expect(longAddedLines(await readDiff(dir))).toEqual([])
  })

  it("leaves out an untracked file that .gitignore ignores", async () => {
    await Deno.writeTextFile(join(dir, ".gitignore"), "ignored.ts\n")
    await Deno.writeTextFile(join(dir, "ignored.ts"), `${long}\n`)
    expect(await readDiff(dir)).not.toContain("ignored.ts")
  })
})
