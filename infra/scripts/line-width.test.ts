import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"

import {
  diffArgs,
  isChecked,
  longAddedLines,
  newFileDiff,
  readDiff,
  summary,
} from "./line-width.ts"

const long = "x".repeat(101)
const limit = "x".repeat(100)

/** A `git diff -U0` of one file, with the given hunks. */
function diffOf(path: string, ...hunks: string[]): string {
  return [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, ...hunks, ""]
    .join("\n")
}

describe("longAddedLines", () => {
  it("reports an added line over 100 columns with its new line number", () => {
    const diff = diffOf("net/ip.ts", "@@ -10,0 +11,2 @@", "+short", `+${long}`)
    expect(longAddedLines(diff)).toEqual([{ path: "net/ip.ts", line: 12, columns: 101 }])
  })

  it("accepts an added line of exactly 100 columns", () => {
    expect(longAddedLines(diffOf("net/ip.ts", "@@ -0,0 +1 @@", `+${limit}`))).toEqual([])
  })

  it("ignores a removed line over 100 columns", () => {
    expect(longAddedLines(diffOf("net/ip.ts", "@@ -3 +2,0 @@", `-${long}`))).toEqual([])
  })

  it("counts a character outside the Basic Multilingual Plane as one column", () => {
    const diff = diffOf("time/README.md", "@@ -0,0 +1 @@", `+${"𝑥".repeat(100)}`)
    expect(longAddedLines(diff)).toEqual([])
  })

  it("ignores a Markdown table row, which deno fmt aligns", () => {
    const diff = diffOf("README.md", "@@ -0,0 +1 @@", `+| ${long} |`)
    expect(longAddedLines(diff)).toEqual([])
  })

  it("still checks a line starting with a pipe in a TypeScript file", () => {
    const diff = diffOf("net/ip.ts", "@@ -0,0 +1 @@", `+| ${long}`)
    expect(longAddedLines(diff)).toHaveLength(1)
  })

  it("ignores llms.txt, fixtures and files deno fmt does not format", () => {
    const diff = [
      diffOf("llms.txt", "@@ -0,0 +1 @@", `+${long}`),
      diffOf("server/__fixtures__/a.ts", "@@ -0,0 +1 @@", `+${long}`),
      diffOf("deno.jsonc", "@@ -0,0 +1 @@", `+${long}`),
    ].join("")
    expect(longAddedLines(diff)).toEqual([])
  })

  it("reads an added line that looks like a file header as content", () => {
    const diff = diffOf("net/ip.ts", "@@ -0,0 +1,2 @@", "+++ b/llms.txt", `+${long}`)
    expect(longAddedLines(diff)).toEqual([{ path: "net/ip.ts", line: 2, columns: 101 }])
  })

  it("reports a file whose name git quotes, under its real name", () => {
    const diff = [
      `+++ "b/q\\"t.ts"`,
      "@@ -0,0 +1 @@",
      `+${long}`,
      `+++ "b/tab\\tt.ts"`,
      "@@ -0,0 +1 @@",
      `+${long}`,
      `+++ "b/back\\\\s\\303\\251.ts"`,
      "@@ -0,0 +1 @@",
      `+${long}`,
      "",
    ].join("\n")
    expect(longAddedLines(diff).map((found) => found.path)).toEqual([
      `q"t.ts`,
      "tab\tt.ts",
      "back\\sé.ts",
    ])
  })

  it("ignores a quoted file name that is not a checked type", () => {
    const diff = [`+++ "b/a\\"b.txt"`, "@@ -0,0 +1 @@", `+${long}`, ""].join("\n")
    expect(longAddedLines(diff)).toEqual([])
  })

  it("does not count the carriage return of a CRLF line as a column", () => {
    const diff = diffOf("net/ip.ts", "@@ -0,0 +1 @@", `+${limit}\r`)
    expect(longAddedLines(diff)).toEqual([])
  })

  it("reports a CRLF line over 100 columns with its real width", () => {
    const diff = diffOf("net/ip.ts", "@@ -0,0 +1 @@", `+${long}\r`)
    expect(longAddedLines(diff)).toEqual([{ path: "net/ip.ts", line: 1, columns: 101 }])
  })

  it("ignores a deleted file", () => {
    const diff = ["--- a/net/ip.ts", "+++ /dev/null", "@@ -1 +0,0 @@", `-${long}`, ""].join("\n")
    expect(longAddedLines(diff)).toEqual([])
  })
})

describe("isChecked", () => {
  it("checks TypeScript and Markdown outside fixtures", () => {
    expect(isChecked("net/ip.ts")).toBe(true)
    expect(isChecked("CONTRIBUTING.md")).toBe(true)
  })

  it("skips llms.txt, every fixtures and testdata directory, and other file types", () => {
    for (
      const path of ["llms.txt", "email/fixtures/a.ts", "infra/scripts/contract-fixtures/a.ts"]
    ) {
      expect(isChecked(path)).toBe(false)
    }
    expect(isChecked("platform/universal/testdata/a.md")).toBe(false)
    expect(isChecked(".woodpecker.yml")).toBe(false)
    expect(isChecked("server/__fixtures__/a.ts")).toBe(false)
  })

  it("checks a directory that only ends in fixtures", () => {
    expect(isChecked("net/myfixtures/a.ts")).toBe(true)
    expect(isChecked("net/_fixtures/a.ts")).toBe(true)
  })
})

describe("summary", () => {
  const found = [{ path: "a.ts", line: 1, columns: 101 }]

  it("tells to fetch origin/main when the lines came from git", () => {
    expect(summary(found, true).join("\n")).toContain("git fetch origin main")
  })

  it("does not blame origin/main for a diff file", () => {
    expect(summary(found, false).join("\n")).not.toContain("git fetch")
  })

  it("prints nothing when no line is long", () => {
    expect(summary([], true)).toEqual([])
  })
})

describe("newFileDiff", () => {
  it("reads every line of a file git does not track yet as added", () => {
    const diff = newFileDiff("net/new.ts", `short\n${long}\n`)
    expect(longAddedLines(diff)).toEqual([{ path: "net/new.ts", line: 2, columns: 101 }])
  })

  it("reads a last line with no newline after it", () => {
    expect(longAddedLines(newFileDiff("net/new.ts", `short\n${long}`))).toHaveLength(1)
  })

  it("does not count the carriage return of a CRLF file as a column", () => {
    const diff = newFileDiff("net/new.ts", `${limit}\r\n${limit}\r\n`)
    expect(longAddedLines(diff)).toEqual([])
  })

  it("reports nothing for an empty file", () => {
    expect(longAddedLines(newFileDiff("net/new.ts", ""))).toEqual([])
  })
})

describe("diffArgs", () => {
  it("asks for the a/ and b/ prefixes, whatever diff.noprefix says", () => {
    expect(diffArgs("abc")).toContain("--default-prefix")
  })
})

describe("readDiff", () => {
  /**
   * A git that answers the three commands `readDiff` runs, in order, with what real git prints,
   * and fails on any other. `read` serves `files`, and fails on a file not in it.
   */
  function fakes(diff: string, untracked: string[], files: Record<string, string> = {}) {
    const asked: string[] = []
    const answers: Array<[string, string]> = [
      ["merge-base origin/main HEAD", "abc123\n"],
      [diffArgs("abc123").join(" "), diff],
      ["ls-files --others --exclude-standard -z", untracked.map((path) => `${path}\0`).join("")],
    ]
    const git = (...args: string[]) => {
      const command = args.join(" ")
      const [expected, output] = answers[asked.length] ?? ["nothing more", ""]
      asked.push(command)
      if (command !== expected) {
        return Promise.reject(new Error(`unexpected git ${command}, wanted ${expected}`))
      }
      return Promise.resolve(output)
    }
    const read = (path: string) =>
      path in files ? Promise.resolve(files[path]) : Promise.reject(new Error(`read ${path}`))
    return { git, read, asked }
  }

  async function longIn(diff: string, untracked: string[] = [], files = {}) {
    const { git, read, asked } = fakes(diff, untracked, files)
    const found = longAddedLines(await readDiff(git, read))
    return { found, asked }
  }

  it("asks git for the merge base, the diff, then the untracked files", async () => {
    const { asked } = await longIn("")
    expect(asked).toEqual([
      "merge-base origin/main HEAD",
      diffArgs("abc123").join(" "),
      "ls-files --others --exclude-standard -z",
    ])
  })

  it("reports a long line of a file git does not track yet", async () => {
    const { found } = await longIn("", ["net/new.ts"], { "net/new.ts": `${long}\n` })
    expect(found).toEqual([{ path: "net/new.ts", line: 1, columns: 101 }])
  })

  it("does not read an untracked file of a type the check skips", async () => {
    const { found } = await longIn("", ["notes.txt"])
    expect(found).toEqual([])
  })

  it("reports a file whose name git quotes, under its real name", async () => {
    const diff = [
      `diff --git "a/q\\"t.ts" "b/q\\"t.ts"`,
      `--- "a/q\\"t.ts"`,
      `+++ "b/q\\"t.ts"`,
      "@@ -0,0 +1 @@",
      `+${long}`,
      "",
    ].join("\n")
    const { found } = await longIn(diff)
    expect(found).toEqual([{ path: `q"t.ts`, line: 1, columns: 101 }])
  })

  it("accepts a 100 column line of a committed CRLF file and reports 101", async () => {
    const ok = await longIn(diffOf("net/ip.ts", "@@ -0,0 +1 @@", `+${limit}\r`))
    expect(ok.found).toEqual([])
    const over = await longIn(diffOf("net/ip.ts", "@@ -0,0 +1 @@", `+${long}\r`))
    expect(over.found).toEqual([{ path: "net/ip.ts", line: 1, columns: 101 }])
  })

  it("accepts a 100 column line of an untracked CRLF file", async () => {
    const { found } = await longIn("", ["net/new.ts"], { "net/new.ts": `${limit}\r\n` })
    expect(found).toEqual([])
  })

  it("fails when git cannot find the merge base, never passes silently", async () => {
    const git = () => Promise.reject(new Error("git merge-base: no origin/main"))
    await expect(readDiff(git, () => Promise.resolve(""))).rejects.toThrow("merge-base")
  })
})
