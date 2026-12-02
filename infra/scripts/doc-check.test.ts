import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"

import { exampleFindings, filesToCheck, lintFindings } from "./doc-check.ts"

const root = "/repo"

/** One error block as `deno doc --lint` prints it. */
function block(file: string, line: number): string {
  return [
    "error[missing-jsdoc]: exported symbol is missing JSDoc documentation",
    `  --> ${root}/${file}:${line}:3`,
    "   | ",
    `${line} |   id: string`,
    "   |   ^",
    "",
    "",
  ].join("\n")
}

describe("filesToCheck", () => {
  it("leaves out pending files and sorts the rest once each", () => {
    expect(filesToCheck(["b.ts", "a.ts", "b.ts", "c.ts"], ["c.ts"])).toEqual(["a.ts", "b.ts"])
  })

  it("rejects a pending file that is not among the files", () => {
    expect(() => filesToCheck(["a.ts"], ["gone.ts"])).toThrow("gone.ts")
  })

  it("rejects a run with nothing left to check", () => {
    expect(() => filesToCheck(["a.ts"], ["a.ts"])).toThrow("no files left")
  })
})

describe("lintFindings", () => {
  it("keeps errors in files that are not pending", () => {
    const output = `${block("a/x.ts", 4)}${
      block("a/y.ts", 9)
    }error: Found 2 documentation lint errors.\n`
    const { errors, passing } = lintFindings(output, root, ["a/y.ts"])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain(`${root}/a/x.ts:4:3`)
    expect(passing).toEqual([])
  })

  it("reports a pending file with no error left as passing", () => {
    const output = `${block("a/x.ts", 4)}error: Found 1 documentation lint error.\n`
    expect(lintFindings(output, root, ["a/x.ts", "a/fixed.ts"]).passing).toEqual(["a/fixed.ts"])
  })

  it("keeps an error block without a location as an error", () => {
    const { errors } = lintFindings("error[broken]: no location here\n", root, [])
    expect(errors).toEqual(["error[broken]: no location here"])
  })

  it("keeps a block that does not start with error[ as an error, and drops the summary", () => {
    const warning = "Warning Failed resolving types.\n    at file:///cache/x.d.mts:48:46\n\n"
    const output = `${warning}${block("a/x.ts", 4)}warning[new-rule]: something new\n` +
      `error: Found 1 documentation lint error.\n`
    const { errors } = lintFindings(output, root, ["a/x.ts"])
    expect(errors).toEqual(["warning[new-rule]: something new"])
  })
})

describe("exampleFindings", () => {
  const rootUrl = `file://${root}`
  /** One error as `deno check --doc-only` prints it, in a code block of `file`. */
  const diagnostic = (file: string, block = "4-7.ts") =>
    [
      "TS2322 [ERROR]: Type 'string' is not assignable to type 'number'.",
      `const n: number = "x";`,
      "      ^",
      `    at ${rootUrl}/${file}#${block}:2:7`,
      "",
      "",
    ].join("\n")

  it("keeps errors in files that are not pending and reports a pending file that passes", () => {
    const output = `${diagnostic("a/x.ts")}${diagnostic("b/README.md", "5-12.tsx")}` +
      `Found 2 errors.\n\n` +
      `error: Type checking failed.\n`
    const { errors, passing } = exampleFindings(output, rootUrl, ["b/README.md", "c/fixed.ts"])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain(`${rootUrl}/a/x.ts#4-7.ts:2:7`)
    expect(passing).toEqual(["c/fixed.ts"])
  })

  it("keeps a message that is no type error as an error", () => {
    const output = `error: Import 'file:///repo/x/README.md' failed, not found.\n`
    expect(exampleFindings(output, rootUrl, ["x/README.md"]).errors).toEqual([output.trimEnd()])
  })
})
