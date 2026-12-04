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
    expect(lintFindings(output, root, [], ours).errors).toEqual([])
  })

  it("drops a reference to an indented dependency declaration, its marker indented too", () => {
    const output = privateRef("a/x.ts", 280, "  namespace camel {", "  - this")
    expect(lintFindings(output, root, [], ours).errors).toEqual([])
  })

  it("keeps a reference to a type a repository file declares on that line", () => {
    const { errors } = lintFindings(privateRef("a/x.ts", 13, ownText), root, [], ours)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain("references private type")
  })

  it("keeps a reference whose referenced type cannot be read", () => {
    const output = privateRef("a/x.ts", 142, dependencyText).replace("142 | ", "")
    expect(lintFindings(output, root, [], ours).errors).toHaveLength(1)
  })

  it("keeps a missing-jsdoc error whatever the repository declares", () => {
    expect(lintFindings(block("a/x.ts", 4), root, [], () => false).errors).toHaveLength(1)
  })

  it("does not report a pending file with a finding on our type as passing", () => {
    const { errors, passing } = lintFindings(privateRef("a/x.ts", 13, ownText), root, [
      "a/x.ts",
    ], ours)
    expect(errors).toEqual([])
    expect(passing).toEqual([])
  })

  it("reports a pending file whose only findings are dependency types as passing", () => {
    const output = privateRef("a/x.ts", 142, dependencyText)
    expect(lintFindings(output, root, ["a/x.ts"], ours).passing).toEqual(["a/x.ts"])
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
