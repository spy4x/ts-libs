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
  it("sorts the files once each", () => {
    expect(filesToCheck(["b.ts", "a.ts", "b.ts"])).toEqual(["a.ts", "b.ts"])
  })

  it("rejects a run with nothing to check", () => {
    expect(() => filesToCheck([])).toThrow("no files to check")
  })
})

describe("lintFindings", () => {
  it("keeps every error block and drops the summary", () => {
    const output = `${block("a/x.ts", 4)}${
      block("a/y.ts", 9)
    }error: Found 2 documentation lint errors.\n`
    const errors = lintFindings(output)
    expect(errors).toHaveLength(2)
    expect(errors[0]).toContain(`${root}/a/x.ts:4:3`)
    expect(errors[1]).toContain(`${root}/a/y.ts:9:3`)
    expect(errors.join("\n")).not.toContain("Found 2")
  })

  it("keeps text before the first block that is no Download, Check or Warning line", () => {
    const output = `Download https://jsr.io/x\nsomething broke\n${block("a/x.ts", 4)}`
    const errors = lintFindings(output)
    expect(errors).toHaveLength(2)
    expect(errors[0]).toEqual("something broke")
  })

  it("keeps an error block without a location as an error", () => {
    expect(lintFindings("error[broken]: no location here\n")).toEqual([
      "error[broken]: no location here",
    ])
  })

  it("keeps a block that does not start with error[ as an error, and drops a Warning line", () => {
    const warning = "Warning Failed resolving types.\n    at file:///cache/x.d.mts:48:46\n\n"
    const output = `${warning}${block("a/x.ts", 4)}warning[new-rule]: something new\n` +
      `error: Found 1 documentation lint error.\n`
    const errors = lintFindings(output)
    expect(errors).toHaveLength(2)
    expect(errors[0]).toMatch(/^error\[missing-jsdoc\]/)
    expect(errors[1]).toEqual("warning[new-rule]: something new")
  })
})

describe("lintFindings on private-type-ref", () => {
  /** A `private-type-ref` block whose referenced type is `text` on line `line` of its file. */
  const privateRef = (file: string, line: number, text: string, marker = "- this") =>
    [
      "error[private-type-ref]: public type 'x' references private type 'Type'",
      `   --> ${root}/${file}:4:14`,
      "    | ",
      "  4 | export const x: Type<X> = type({",
      "    |              ^",
      "    = hint: make the referenced type public or remove the reference",
      "    | ",
      `${line} | ${text}`,
      `    | ${marker} is the referenced type`,
      "    | ",
      "",
      "  info: to ensure documentation is complete all types that are exposed in the public API " +
      "must be public",
      "",
      "",
    ].join("\n")
  const ownText = "interface Base {"
  /** Our repository: only `ownText` on line 13 is ours. */
  const ours = (line: number, text: string) => line === 13 && text === ownText
  const dependencyText = "export type Type<t = unknown, $ = {}> = instantiateType<t, $>;"

  it("drops a reference to a type no repository file declares, a dependency type", () => {
    const output = privateRef("a/x.ts", 142, dependencyText)
    expect(lintFindings(output, ours)).toEqual([])
  })

  it("drops a reference to an indented dependency declaration, its marker indented too", () => {
    const output = privateRef("a/x.ts", 280, "  namespace camel {", "  - this")
    expect(lintFindings(output, ours)).toEqual([])
  })

  it("keeps a reference to a type a repository file declares on that line", () => {
    const errors = lintFindings(privateRef("a/x.ts", 13, ownText), ours)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain("references private type")
  })

  it("keeps a reference whose referenced type cannot be read", () => {
    const output = privateRef("a/x.ts", 142, dependencyText).replace("142 | ", "")
    expect(lintFindings(output, ours)).toHaveLength(1)
  })

  it("keeps a missing-jsdoc error whatever the repository declares", () => {
    expect(lintFindings(block("a/x.ts", 4), () => false)).toHaveLength(1)
  })
})
