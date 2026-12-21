import { expect } from "@std/expect"
import { describe, it } from "@std/testing/bdd"
import {
  collectSchemas,
  discoverSchemas,
  missingNotes,
  parseSnapshot,
  releaseChangelog,
  snapshotText,
} from "./postgres-schemas.ts"

const root = new URL("../../", import.meta.url)

/** A changelog with an Unreleased section holding `unreleased`, and an older 1.148.0 section. */
function changelog(unreleased: string): string {
  return `# Changelog\n\n## Unreleased\n${unreleased}\n${OLD}`
}
const OLD = `## 1.148.0\n\n### Upgrade\n\n- \`A_POSTGRES_SCHEMA\`\n`
const NOTED = changelog(`\n### Upgrade\n\n- \`A_POSTGRES_SCHEMA\`: run it.\n`)
const snapshot = new Map([["A_POSTGRES_SCHEMA", "one"], ["B_POSTGRES_SCHEMA", "two"]])

describe("missingNotes", () => {
  it("passes when every export equals the snapshot and Unreleased is empty", () => {
    expect(missingNotes(snapshot, snapshot, changelog(""))).toEqual([])
  })

  it("passes when a changed export is named under Unreleased, Upgrade", () => {
    const current = new Map([...snapshot, ["A_POSTGRES_SCHEMA", "changed"]])
    expect(missingNotes(current, snapshot, NOTED)).toEqual([])
  })

  it("fails naming a changed export that has no note", () => {
    const current = new Map([...snapshot, ["B_POSTGRES_SCHEMA", "changed"]])
    expect(missingNotes(current, snapshot, NOTED)).toEqual(["B_POSTGRES_SCHEMA"])
  })

  it("fails when the only note sits under an older section", () => {
    const current = new Map([...snapshot, ["A_POSTGRES_SCHEMA", "changed"]])
    expect(missingNotes(current, snapshot, changelog(""))).toEqual(["A_POSTGRES_SCHEMA"])
  })

  it("fails when the note is under Unreleased but outside an Upgrade subsection", () => {
    const current = new Map([...snapshot, ["A_POSTGRES_SCHEMA", "changed"]])
    const text = changelog(`\n### Added\n\n- \`A_POSTGRES_SCHEMA\`\n`)
    expect(missingNotes(current, snapshot, text)).toEqual(["A_POSTGRES_SCHEMA"])
  })

  it("fails on a new export that is not in the snapshot and has no note", () => {
    const current = new Map([...snapshot, ["C_POSTGRES_SCHEMA", "new"]])
    expect(missingNotes(current, snapshot, changelog(""))).toEqual(["C_POSTGRES_SCHEMA"])
  })

  it("fails on an export in the snapshot that is gone from the code", () => {
    const current = new Map([["A_POSTGRES_SCHEMA", "one"]])
    expect(missingNotes(current, snapshot, changelog(""))).toEqual(["B_POSTGRES_SCHEMA"])
  })

  it("passes when a note names an export that did not change", () => {
    expect(missingNotes(snapshot, snapshot, NOTED)).toEqual([])
  })

  it("counts a whitespace-only difference as a change", () => {
    const current = new Map([...snapshot, ["A_POSTGRES_SCHEMA", "one "]])
    expect(missingNotes(current, snapshot, changelog(""))).toEqual(["A_POSTGRES_SCHEMA"])
  })

  it("passes without an Unreleased heading when nothing changed", () => {
    expect(missingNotes(snapshot, snapshot, "# Changelog\n")).toEqual([])
  })

  it("fails saying the heading is missing when something changed and there is none", () => {
    const current = new Map([...snapshot, ["A_POSTGRES_SCHEMA", "changed"]])
    expect(() => missingNotes(current, snapshot, "# Changelog\n")).toThrow("## Unreleased")
  })
})

describe("parseSnapshot", () => {
  it("reads a JSON object of strings", () => {
    expect(parseSnapshot(`{"A": "x"}`)).toEqual(new Map([["A", "x"]]))
  })

  it("rejects text that is not JSON, not an object, or holds a non-string", () => {
    for (const text of [``, `nope`, `[]`, `null`, `{"A": 1}`]) {
      expect(() => parseSnapshot(text)).toThrow("postgres-schemas.json")
    }
  })
})

describe("collectSchemas", () => {
  it("fails when the same export name is in two modules", () => {
    const module = { A_POSTGRES_SCHEMA: "x" }
    expect(() =>
      collectSchemas([
        { file: "a/x.ts", names: ["A_POSTGRES_SCHEMA"], module },
        { file: "b/y.ts", names: ["A_POSTGRES_SCHEMA"], module },
      ])
    ).toThrow("A_POSTGRES_SCHEMA")
  })

  it("fails when an export is not a string", () => {
    expect(() =>
      collectSchemas([{
        file: "a/x.ts",
        names: ["A_POSTGRES_SCHEMA"],
        module: { A_POSTGRES_SCHEMA: 1 },
      }])
    ).toThrow("A_POSTGRES_SCHEMA")
  })
})

describe("releaseChangelog", () => {
  it("renames Unreleased to the version and puts a fresh empty Unreleased above it", () => {
    expect(releaseChangelog(NOTED, "1.149.0")).toBe(
      `# Changelog\n\n## Unreleased\n\n## 1.149.0\n\n### Upgrade\n\n` +
        `- \`A_POSTGRES_SCHEMA\`: run it.\n\n${OLD}`,
    )
  })

  it("leaves the changelog as it is when Unreleased has no content", () => {
    expect(releaseChangelog(changelog(""), "1.149.0")).toBe(changelog(""))
  })
})

describe("the repository as committed", () => {
  it("has a snapshot and changelog that cover the current schemas", async () => {
    const current = await discoverSchemas(root)
    const committed = parseSnapshot(
      await Deno.readTextFile(new URL("infra/postgres-schemas.json", root)),
    )
    const text = await Deno.readTextFile(new URL("CHANGELOG.md", root))
    expect(current.size).toBeGreaterThanOrEqual(7)
    expect(missingNotes(current, committed, text)).toEqual([])
    expect(snapshotText(committed)).toBe(
      await Deno.readTextFile(new URL("infra/postgres-schemas.json", root)),
    )
  })
})
