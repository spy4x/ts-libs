import { describe, it } from "@std/testing/bdd"
import { expect } from "@std/expect"

import { filesToCheck, lintFindings } from "./doc-check.ts"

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

  it("rejects an error block without a location", () => {
    expect(() => lintFindings("error[broken]: no location here\n", root, [])).toThrow("location")
  })
})
